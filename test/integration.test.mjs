// End-to-end round trip: push from HOME A into an in-memory fake GitHub repo,
// then pull into HOME B and verify every partition landed.
// No network, no real profile, no writes outside the temp directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

import { SyncEngine } from '../lib/orchestrator.mjs'
import { StateStore } from '../lib/state.mjs'
import { createHash } from 'node:crypto'
import { sha256 } from '../lib/util.mjs'

function put(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function makeFakeCloud() {
  const files = new Map() // path -> Buffer
  const commits = []
  let commitSha = null
  let seq = 0
  const snapshot = () => {
    const map = new Map()
    // GitHub 树里的 blob sha 是 SHA-1，真实 CloudRepo 就返回这个；用 sha256 会造成
    // 「与真实实现不一致」的假绿。
    for (const [path, buf] of files) {
      map.set(path, { path, sha: createHash('sha1').update(buf).digest('hex'), size: buf.length })
    }
    return { empty: files.size === 0, commitSha, treeSha: commitSha, files: map, map }
  }
  return {
    files,
    commits,
    async state() {
      return snapshot()
    },
    async readJson(path) {
      const buf = files.get(path)
      if (!buf) return null
      try {
        return JSON.parse(buf.toString('utf8'))
      } catch {
        return null
      }
    },
    async readText(path) {
      const buf = files.get(path)
      return buf ? buf.toString('utf8') : null
    },
    async readFile(pathOrEntry) {
      const path = typeof pathOrEntry === 'string' ? pathOrEntry : pathOrEntry?.path
      const buf = files.get(path)
      if (!buf) throw new Error(`fake cloud: missing ${path}`)
      return buf
    },
    async commit({ writes = [], deletes = [], message }) {
      for (const item of writes) {
        const buf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content ?? ''), 'utf8')
        files.set(item.path, buf)
      }
      for (const path of deletes) files.delete(path)
      seq += 1
      commitSha = sha256(Buffer.from(`commit-${seq}`)).slice(0, 40)
      commits.push({ sha: commitSha, message, writes: writes.length, deletes: deletes.length })
      return { commitSha, firstCommit: commits.length === 1, files: writes.length }
    },
  }
}

function makePluginManager({ bundles = [], plugins = [], calls = [] } = {}) {
  let bundleList = [...bundles]
  let pluginList = [...plugins]
  return {
    calls,
    async listBundles() {
      return bundleList
    },
    async listPlugins() {
      return pluginList
    },
    async installBundle(spec, options) {
      calls.push({ method: 'installBundle', spec, options })
      bundleList = [...bundleList, { name: spec.split('@')[0], version: spec.split('@')[1] ?? '', enabled: options?.enabled !== false, installed: true, installTarget: { spec } }]
      return { changed: true, application: 'applied' }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ method: 'setBundleEnabled', name, enabled })
      bundleList = bundleList.map((b) => (b.name === name ? { ...b, enabled } : b))
      return { changed: true, application: 'applied' }
    },
    async setPluginEnabled(id, enabled) {
      calls.push({ method: 'setPluginEnabled', id, enabled })
      pluginList = pluginList.map((p) => (p.entryId === id ? { ...p, enabled } : p))
      return { changed: true, application: 'applied' }
    },
  }
}

function makeConfigEditor({ rows = [], calls = [] } = {}) {
  return {
    calls,
    async configuration() {
      return rows
    },
    async entries() {
      return rows.map((row) => row.entry)
    },
    async edit(entry, change) {
      const row = rows.find((candidate) => candidate.entry?.id === entry?.id)
      const next = change(row?.override ?? {}, row?.inherited ?? {})
      calls.push({ entryId: entry?.id, next })
      if (row) row.override = next
      return undefined
    },
  }
}

function makeSvc({ pluginManager, configEditor, workspaces = [] } = {}) {
  return {
    credentials: { resolve: async () => ({ value: 'fake-token' }) },
    pluginManager,
    configEditor,
    workspaceRegistry: { list: () => workspaces },
  }
}

test('push from home A, pull into home B, plugins/settings/skills round-trip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'one-pack-it-'))
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = homeA
    process.env.DSH_PROFILE = 'it'
    mkdirSync(join(homeA, 'one-pack'), { recursive: true })
    put(join(homeA, 'skills', 'demo', 'SKILL.md'), '# demo skill\n')
    put(join(homeA, 'skills', 'demo', 'notes.md'), 'skill notes\n')
    const storeA = new StateStore()
    storeA.update((current) => ({
      ...current,
      repo: 'octo/one-pack-test',
      branch: 'main',
      sections: { plugins: true, settings: true, skills: true, sessions: false },
    }))

    const devA = storeA.read().device.id
    const dirA = `devices/${devA}/`
    const settingsEntry = { id: 'ui-settings', name: 'ui-settings' }
    const configA = makeConfigEditor({
      rows: [{ entry: settingsEntry, inherited: { theme: 'light' }, override: { theme: 'dark', apiKey: 'plain-secret' } }],
    })
    const pluginsA = makePluginManager({
      bundles: [
        { name: 'dsh-ops', version: '0.5.2', enabled: true, installed: true, installTarget: { spec: 'dsh-ops@0.5.2', version: '0.5.2' } },
        // Neither of these can be installed on another machine: One Pack is not
        // published yet, and link installs point at a local directory.
        { name: 'dsh-one-pack', version: '0.2.2', enabled: true, installed: true, source: 'link:D:/work/one-pack', installTarget: { spec: 'link:D:/work/one-pack', version: '0.2.2' } },
        { name: '@local/demo', version: '0.0.0', enabled: true, installed: true, source: 'link:D:/work/demo', installTarget: { spec: 'link:D:/work/demo' } },
      ],
      plugins: [{ entryId: 'include:settings', enabled: true }],
    })
    const cloud = makeFakeCloud()
    const engineA = new SyncEngine({ store: storeA, svc: makeSvc({ pluginManager: pluginsA, configEditor: configA }), cloudFactory: () => cloud })

    const previewPush = await engineA.preview('push')
    assert.ok(previewPush.token, 'preview must return a token')
    const pushPaths = previewPush.items.map((item) => item.path)
    assert.ok(pushPaths.includes(dirA + 'skills/demo/SKILL.md'), 'push items must be namespaced under devices/<id>/')
    assert.ok(pushPaths.includes(dirA + 'settings/config.json'))
    assert.ok(!pushPaths.some((path) => path.startsWith(dirA + 'files/')), 'workspace files must not be uploaded')

    const pushed = await engineA.execute('push', { token: previewPush.token })
    assert.equal(pushed.direction, 'push')
    assert.ok(pushed.commitSha)
    // A successful push records a push backup so "recent backups" refreshes
    // even though pushing never changes local files.
    assert.ok(pushed.backupId, 'push result must carry backupId')
    const pushBackupsA = engineA.listBackups()
    assert.equal(pushBackupsA.length, 1, 'first push must create one backup')
    assert.equal(pushBackupsA[0].id, pushed.backupId)
    assert.equal(pushBackupsA[0].reason, 'push')
    assert.equal(pushBackupsA[0].status, 'ok')
    assert.equal(pushBackupsA[0].restorable, true)
    assert.equal(pushBackupsA[0].direction, 'push', '备份视图应携带方向，供面板关联历史')
    assert.equal(pushBackupsA[0].commitSha, pushed.commitSha, '备份视图应携带推送 commit，供面板关联历史')
    assert.match(pushBackupsA[0].label, /^push /)
    assert.ok(pushBackupsA[0].snapshots.includes('settings.json'), 'push backup must snapshot settings')
    assert.ok(pushBackupsA[0].snapshots.includes('plugins.json'), 'push backup must snapshot plugins')

    // remote layout: section data lives in devices/<id>/ namespaces; index + README stay at root
    for (const expected of ['one-pack.json', 'README.md']) {
      assert.ok(cloud.files.has(expected), `remote must contain ${expected}`)
    }
    for (const expected of ['plugins/bundles.json', 'settings/config.json', 'skills/_index.json']) {
      assert.ok(cloud.files.has(dirA + expected), `remote must contain ${dirA}${expected}`)
    }
    assert.equal([...cloud.files.keys()].some((path) => path.startsWith(dirA + 'files/')), false, 'remote must not contain workspace files')
    assert.ok(![...cloud.files.keys()].some((path) => path.includes('.env')), '.env must not be uploaded')

    // Unreproducible bundles (link installs, One Pack itself) must not be asked
    // for on another machine; they are reported as a warning instead.
    const remoteBundles = await cloud.readJson(dirA + 'plugins/bundles.json')
    assert.deepEqual(remoteBundles.bundles.map((bundle) => bundle.name), ['dsh-ops'])

    // A second push with no local change is a no-op: section payloads carry no
    // volatile timestamps, so unchanged files stay unchanged and execute
    // refuses to create an empty commit.
    const previewAgain = await engineA.preview('push')
    assert.equal(previewAgain.summary.totals.added, 0)
    assert.equal(previewAgain.summary.totals.changed, 0)
    assert.ok(previewAgain.summary.totals.unchanged >= 2, 'unchanged files must be counted')
    await assert.rejects(
      () => engineA.execute('push', { token: previewAgain.token }),
      (err) => err && err.code === 'NOTHING_TO_SYNC',
      'a no-op push must not create a commit',
    )
    assert.equal(engineA.listBackups().length, 1, 'a no-op push must not create another backup')

    const index = await cloud.readJson('one-pack.json')
    assert.equal(index.schema, 2)
    assert.equal(index.devices[devA].manifest, dirA + 'one-pack.json')
    const manifest = await cloud.readJson(dirA + 'one-pack.json')
    assert.equal(manifest.schema, 2)
    assert.equal(manifest.device.id, devA)
    assert.ok(Object.keys(manifest.files).includes(dirA + 'skills/demo/SKILL.md'))
    assert.equal(manifest.files[dirA + 'skills/demo/SKILL.md'], sha256(Buffer.from('# demo skill\n')))

    const remoteSettings = await cloud.readJson(dirA + 'settings/config.json')
    assert.equal(remoteSettings.entries['ui-settings'].override.theme, 'dark')
    assert.equal(remoteSettings.entries['ui-settings'].override.apiKey, '***', 'apiKey must be masked on the remote')
    assert.deepEqual(remoteSettings.redacted, [['apiKey']])

    // ---- pull side ----
    delete process.env.DSH_HOME
    process.env.DSH_HOME = homeB
    mkdirSync(join(homeB, 'one-pack'), { recursive: true })

    const storeB = new StateStore()
    storeB.update((current) => ({
      ...current,
      repo: 'octo/one-pack-test',
      branch: 'main',
      sections: { plugins: true, settings: true, skills: true, sessions: false },
    }))

    const pluginCalls = []
    const pluginsB = makePluginManager({ bundles: [], plugins: [{ entryId: 'include:settings', enabled: false }], calls: pluginCalls })
    const configCalls = []
    const configB = makeConfigEditor({
      rows: [{ entry: settingsEntry, inherited: { theme: 'light' }, override: { theme: 'light', apiKey: 'plain-secret' } }],
      calls: configCalls,
    })
    const engineB = new SyncEngine({ store: storeB, svc: makeSvc({ pluginManager: pluginsB, configEditor: configB }), cloudFactory: () => cloud })

    const devB = storeB.read().device.id
    assert.notEqual(devB, devA, 'each DSH_HOME must get its own device id')
    // default 'self' must not silently pull another device's backup
    const previewSelf = await engineB.preview('pull')
    assert.equal(previewSelf.summary.noData, true, 'pull with no own backup must preview as no-data')
    const previewPull = await engineB.preview('pull', { sourceDevice: 'latest' })
    assert.equal(previewPull.sourceDeviceId, devA)
    const kinds = previewPull.items.map((item) => item.kind)
    assert.ok(kinds.includes('install'), 'pull must plan bundle installs')
    assert.ok(kinds.includes('update'), 'pull must plan settings updates')
    const pullWarnings = previewPull.warnings.map((item) => item.code)
    assert.ok(!pullWarnings.includes('SECTION_FAILED'), `unexpected section failures: ${JSON.stringify(previewPull.warnings)}`)

    const pulled = await engineB.execute('pull', { token: previewPull.token })
    assert.equal(pulled.direction, 'pull')
    assert.deepEqual(pulled.summary.failed, [])
    assert.equal(readFileSync(join(homeB, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# demo skill\n')
    assert.equal(readFileSync(join(homeB, 'skills', 'demo', 'notes.md'), 'utf8'), 'skill notes\n')
    // plugins applied through pluginManager, not by editing profile files
    const install = pluginCalls.find((call) => call.method === 'installBundle')
    assert.ok(install, 'installBundle must be called')
    assert.equal(install.spec, 'dsh-ops@0.5.2')
    assert.equal(install.options.saveExact, true)
    assert.ok(pluginCalls.some((call) => call.method === 'setPluginEnabled' && call.id === 'include:settings' && call.enabled === true))

    // Device B pushes its own backup: A's namespace must survive untouched.
    const dirB = `devices/${devB}/`
    const skillAContent = cloud.files.get(dirA + 'skills/demo/SKILL.md').toString('utf8')
    const previewPushB = await engineB.preview('push')
    const pushedB = await engineB.execute('push', { token: previewPushB.token })
    assert.equal(pushedB.device.id, devB)
    assert.ok(pushedB.backupId, 'B push result must carry backupId')
    const pushBackupB = engineB.listBackups().find((item) => item.id === pushedB.backupId)
    assert.ok(pushBackupB, 'B push must record a backup')
    assert.equal(pushBackupB.reason, 'push')
    assert.equal(pushBackupB.status, 'ok')
    assert.equal(pushBackupB.restorable, true)
    assert.equal(pushBackupB.direction, 'push')
    assert.equal(pushBackupB.commitSha, pushedB.commitSha)
    const restorePushPreview = await engineB.restoreBackup({ backupId: pushedB.backupId, dryRun: true })
    assert.equal(restorePushPreview.dryRun, true)
    assert.equal(restorePushPreview.backupId, pushedB.backupId)
    assert.ok(cloud.files.has(dirB + 'settings/config.json'), 'B namespace must exist')
    assert.equal(cloud.files.get(dirA + 'skills/demo/SKILL.md').toString('utf8'), skillAContent, "A's files must not be overwritten by B's push")
    const indexAfterB = await cloud.readJson('one-pack.json')
    assert.ok(indexAfterB.devices[devA] && indexAfterB.devices[devB], 'root index must list both devices')

    // settings applied exactly once, masked secret kept local
    assert.equal(configCalls.length, 1)
    assert.equal(configCalls[0].entryId, 'ui-settings')
    assert.equal(configCalls[0].next.theme, 'dark')
    assert.equal(configCalls[0].next.apiKey, 'plain-secret')

    // backup exists before overwrite
    const backupRoots = readdirSync(join(homeB, 'one-pack', 'backups'))
    assert.ok(backupRoots.includes(pushedB.backupId), 'recent backups must include the push backup')

    // pull recorded in history + state
    const stateAfter = storeB.read()
    assert.equal(stateAfter.lastSync.direction, 'push')
    assert.equal(stateAfter.lastSync.device.id, devB)
    const history = storeB.history(5)
    assert.equal(history[0].direction, 'push')
    assert.equal(history[0].device.id, devB)
    assert.equal(history[0].backupId, pushedB.backupId, 'push 历史应记录本次推送备份 id，供面板双向关联')
    assert.equal(history[1].direction, 'pull')
    assert.equal(history[1].ok, true)
    assert.equal(history[1].sourceDevice.id, devA, 'pull history row must record the source device')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy single-device remote is migrated into devices/ namespaces on first multi-device push', async () => {
  const root = mkdtempSync(join(tmpdir(), 'one-pack-legacy-'))
  const homeA = join(root, 'homeA')
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = homeA
    process.env.DSH_PROFILE = 'it'
    mkdirSync(join(homeA, 'one-pack'), { recursive: true })
    put(join(homeA, 'skills', 'demo', 'SKILL.md'), '# new machine skill\n')

    const legacyId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const legacySkill = '# old machine skill\n'
    const legacyIndexFile = JSON.stringify({
      schema: 1,
      device: null,
      files: { 'demo/SKILL.md': { sha256: sha256(Buffer.from(legacySkill)), size: Buffer.byteLength(legacySkill) } },
    })
    const cloud = makeFakeCloud()
    const legacyManifest = {
      schema: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      device: { id: legacyId, name: 'OldBox', platform: 'win32' },
      sections: { skills: {} },
      files: {
        'one-pack.json': 'x',
        'README.md': 'x',
        'skills/_index.json': sha256(Buffer.from(legacyIndexFile)),
        'skills/demo/SKILL.md': sha256(Buffer.from(legacySkill)),
      },
    }
    cloud.files.set('one-pack.json', Buffer.from(JSON.stringify(legacyManifest), 'utf8'))
    cloud.files.set('README.md', Buffer.from('# old readme\n', 'utf8'))
    cloud.files.set('skills/_index.json', Buffer.from(legacyIndexFile, 'utf8'))
    cloud.files.set('skills/demo/SKILL.md', Buffer.from(legacySkill, 'utf8'))

    const storeA = new StateStore()
    storeA.update((current) => ({
      ...current,
      repo: 'octo/one-pack-test',
      branch: 'main',
      sections: { plugins: false, settings: false, skills: true, sessions: false },
    }))
    const engineA = new SyncEngine({ store: storeA, svc: makeSvc({}), cloudFactory: () => cloud })
    const devA = storeA.read().device.id

    const preview = await engineA.preview('push')
    assert.ok(preview.warnings.some((item) => item.code === 'LEGACY_LAYOUT'), 'legacy layout must be warned')

    const pushed = await engineA.execute('push', { token: preview.token })
    assert.equal(pushed.summary.migrated, 'OldBox')
    assert.ok(cloud.files.has(`devices/${legacyId}/skills/demo/SKILL.md`), 'old device data must be copied into its own namespace')
    assert.ok(cloud.files.has(`devices/${legacyId}/one-pack.json`))
    assert.ok(!cloud.files.has('skills/demo/SKILL.md'), 'root-level legacy section files must be deleted')
    const index = await cloud.readJson('one-pack.json')
    assert.equal(index.schema, 2)
    assert.equal(index.devices[legacyId].name, 'OldBox')
    assert.ok(index.devices[devA], 'own namespace entry must exist')

    // pull from the migrated legacy device
    const previewPull = await engineA.preview('pull', { sourceDevice: legacyId })
    assert.equal(previewPull.sourceDeviceId, legacyId)
    const pulled = await engineA.execute('pull', { token: previewPull.token })
    assert.equal(pulled.source.id, legacyId)
    assert.equal(readFileSync(join(homeA, 'skills', 'demo', 'SKILL.md'), 'utf8'), legacySkill, 'pull from the legacy device restores its content')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    rmSync(root, { recursive: true, force: true })
  }
})

test('pull from an empty or unmatched remote previews no-data instead of crashing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'one-pack-empty-'))
  const homeC = join(root, 'homeC')
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = homeC
    process.env.DSH_PROFILE = 'it'
    mkdirSync(join(homeC, 'one-pack'), { recursive: true })
    const storeC = new StateStore()
    storeC.update((current) => ({
      ...current,
      repo: 'octo/one-pack-test',
      branch: 'main',
      sections: { plugins: false, settings: true, skills: false, sessions: false },
    }))
    const cloud = makeFakeCloud()
    const engineC = new SyncEngine({
      store: storeC,
      svc: makeSvc({ pluginManager: makePluginManager(), configEditor: makeConfigEditor({ rows: [] }) }),
      cloudFactory: () => cloud,
    })
    const devC = storeC.read().device.id

    const previewEmpty = await engineC.preview('pull')
    assert.equal(previewEmpty.summary.noData, true)
    assert.deepEqual(previewEmpty.summary.devices, [])
    assert.ok(previewEmpty.warnings.some((item) => item.code === 'EMPTY_REMOTE'))
    // 拉取没有强制覆盖：预览与执行都忽略 force（只有 push 需要强制确认）
    const previewForced = await engineC.preview('pull', { force: true })
    assert.equal(previewForced.force, false, 'pull must ignore force at preview time')
    await assert.rejects(
      () => engineC.execute('pull', { token: previewForced.token, force: true }),
      (err) => err && err.code === 'EMPTY_REMOTE',
      'pull must ignore force at execute time',
    )
    await assert.rejects(
      () => engineC.execute('pull', { token: previewEmpty.token }),
      (err) => err && err.code === 'EMPTY_REMOTE',
      'executing an empty pull must fail loudly',
    )

    // remote has another device's data only: 'self' stays no-data, 'latest' resolves
    const otherId = 'ffffffff-0000-0000-0000-000000000000'
    cloud.files.set(
      'one-pack.json',
      Buffer.from(
        JSON.stringify({
          schema: 2,
          updatedAt: '2026-01-02T00:00:00.000Z',
          devices: { [otherId]: { name: 'Other', platform: 'linux', updatedAt: '2026-01-02T00:00:00.000Z', manifest: `devices/${otherId}/one-pack.json` } },
        }),
        'utf8',
      ),
    )
    const previewNoMine = await engineC.preview('pull')
    assert.equal(previewNoMine.summary.noData, true)
    assert.equal(previewNoMine.summary.devices.length, 1)
    const previewLatest = await engineC.preview('pull', { sourceDevice: 'latest' })
    assert.equal(previewLatest.sourceDeviceId, otherId)
    assert.notEqual(devC, otherId)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    rmSync(root, { recursive: true, force: true })
  }
})

// 追加：应用阶段失败必须整体回滚（settings 第 2 条写入失败），备份根不可写时拒绝拉取且不写本机。
async function setupSettingsPull(t, { rows, remoteTheme = 'dark' }) {
  const root = mkdtempSync(join(tmpdir(), 'one-pack-pull-safety-'))
  const home = join(root, 'home')
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    rmSync(root, { recursive: true, force: true })
  })
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'it'
  mkdirSync(join(home, 'one-pack'), { recursive: true })
  const store = new StateStore()
  store.update((current) => ({
    ...current,
    repo: 'octo/one-pack-safety',
    branch: 'main',
    sections: { plugins: false, settings: true, skills: false, sessions: false },
  }))
  const device = store.read().device.id
  const dir = `devices/${device}/`
  const cloud = makeFakeCloud()
  cloud.files.set(
    'one-pack.json',
    Buffer.from(
      JSON.stringify({
        schema: 2,
        updatedAt: '2026-01-02T00:00:00.000Z',
        devices: {
          [device]: {
            name: store.read().device.name,
            platform: store.read().device.platform,
            updatedAt: '2026-01-02T00:00:00.000Z',
            manifest: dir + 'one-pack.json',
          },
        },
      }),
      'utf8',
    ),
  )
  const remoteEntries = {}
  for (const row of rows) {
    const id = row.entry.id
    remoteEntries[id] = { name: row.entry.name, override: { ...row.override, theme: remoteTheme } }
  }
  const configText = JSON.stringify({ entries: remoteEntries, redacted: [] })
  cloud.files.set(
    dir + 'one-pack.json',
    Buffer.from(
      JSON.stringify({
        schema: 2,
        device: { id: device, name: store.read().device.name },
        files: { [dir + 'settings/config.json']: { sha256: sha256(Buffer.from(configText)), size: Buffer.byteLength(configText) } },
      }),
      'utf8',
    ),
  )
  cloud.files.set(dir + 'settings/config.json', Buffer.from(configText, 'utf8'))
  await cloud.commit({ message: 'seed remote' })
  return { root, home, store, cloud, dir, device }
}

test('pull 应用阶段 settings 第 2 次写入失败：整体回滚、备份标记 failed、基线与 lastSync 不变', async (t) => {
  const rows = [
    { entry: { id: 'e1', name: 'E1' }, inherited: {}, override: { theme: 'light', apiKey: 'local-1' } },
    { entry: { id: 'e2', name: 'E2' }, inherited: {}, override: { theme: 'light', apiKey: 'local-2' } },
  ]
  const { store, cloud, home } = await setupSettingsPull(t, { rows })
  const baseCfg = makeConfigEditor({ rows })
  let edits = 0
  const cfg = {
    configuration: () => baseCfg.configuration(),
    entries: () => baseCfg.entries(),
    async edit(entry, change) {
      edits += 1
      if (edits === 2) throw new Error('boom-second-edit')
      return baseCfg.edit(entry, change)
    },
  }
  const engine = new SyncEngine({ store, svc: makeSvc({ configEditor: cfg }), cloudFactory: () => cloud })
  const beforeBaseline = engine.baselines.read()
  const preview = await engine.preview('pull', { sections: ['settings'] })
  assert.equal(preview.conflictsTotal, 0)
  await assert.rejects(
    () => engine.execute('pull', { token: preview.token }),
    (err) => {
      assert.equal(err.code, 'PULL_FAILED_ROLLED_BACK')
      assert.ok(err.detail?.backupId, '错误详情带备份 id')
      return true
    },
  )
  assert.equal(edits, 4, '2 次 apply 写入 + 2 次回滚写入')
  assert.equal(rows[0].override.theme, 'light', '第 1 条已回滚')
  assert.equal(rows[0].override.apiKey, 'local-1')
  assert.equal(rows[1].override.theme, 'light')
  assert.equal(rows[1].override.apiKey, 'local-2')
  assert.equal(engine.baselines.read().revision, beforeBaseline.revision, '失败不更新基线')
  assert.equal(store.read().lastSync, null, '失败不更新 lastSync')
  const backups = engine.listBackups()
  assert.equal(backups.length, 1)
  assert.equal(backups[0].status, 'failed')
  assert.equal(backups[0].restorable, true)
  assert.ok(existsSync(join(home, 'one-pack', 'backups', backups[0].id, 'settings.json')))
})

test('pull 备份根不可写：返回 BACKUP_FAILED，不写本机、不更新基线/状态', async (t) => {
  const rows = [{ entry: { id: 'e1', name: 'E1' }, inherited: {}, override: { theme: 'light', apiKey: 'local-1' } }]
  const { store, cloud, home } = await setupSettingsPull(t, { rows })
  const cfg = makeConfigEditor({ rows })
  const engine = new SyncEngine({ store, svc: makeSvc({ configEditor: cfg }), cloudFactory: () => cloud })
  const preview = await engine.preview('pull', { sections: ['settings'] })
  const beforeReview = engine.listBackups()
  assert.equal(beforeReview.length, 0)
  // 用同名文件占住备份根，模拟备份目录不可创建
  writeFileSync(join(home, 'one-pack', 'backups'), 'blocked')
  await assert.rejects(
    () => engine.execute('pull', { token: preview.token }),
    (err) => err.code === 'BACKUP_FAILED',
  )
  assert.equal(rows[0].override.theme, 'light', '备份失败不能先改本机')
  assert.equal(cfg.calls.length, 0, '备份失败不能进入 apply')
  assert.equal(engine.baselines.read().revision, 0)
  assert.equal(store.read().lastSync, null)
})

test('push 备份根不可写：推送仍成功，返回 BACKUP_FAILED 警告且 backupId 为空', async (t) => {
  const rows = [{ entry: { id: 'e1', name: 'E1' }, inherited: {}, override: { theme: 'light' } }]
  const { store, cloud, home, dir } = await setupSettingsPull(t, { rows })
  const cfg = makeConfigEditor({ rows })
  const engine = new SyncEngine({ store, svc: makeSvc({ configEditor: cfg }), cloudFactory: () => cloud })
  const preview = await engine.preview('push')
  // 用同名文件占住备份根，模拟推送备份创建失败
  writeFileSync(join(home, 'one-pack', 'backups'), 'blocked')
  const result = await engine.execute('push', { token: preview.token })
  assert.equal(result.direction, 'push')
  assert.ok(result.commitSha, 'push must still commit')
  assert.equal(result.backupId, null, 'failed push backup must not report active backupId')
  assert.ok(
    result.warnings.some((warning) => warning.code === 'BACKUP_FAILED'),
    'push backup failure must surface as BACKUP_FAILED warning',
  )
  assert.equal(store.read().lastSync.direction, 'push', 'push state must still be updated')
  const history = store.history(1)[0]
  assert.equal(history.direction, 'push')
  assert.equal(history.ok, true)
  assert.equal(history.backupId, undefined)
  assert.match(cloud.files.get(dir + 'settings/config.json').toString('utf8'), /"theme":\s*"light"/)
  assert.equal(engine.listBackups().length, 0)
})

test('推送备份只快照普通字段：真实 DSH 行/插件的 toJSON 代理不会让备份失败', async (t) => {
  const rows = [{ entry: { id: 'e1', name: 'E1' }, inherited: {}, override: { theme: 'light' } }]
  const nested = { value: 1 }
  Object.defineProperty(nested, 'toJSON', {
    get() {
      throw new Error('cannot get property "toJSON" without inject')
    },
  })
  // 模拟真实 DSH 服务对象：访问 toJSON 会抛 "without inject"
  Object.defineProperty(rows[0], 'toJSON', {
    enumerable: true,
    get() {
      throw new Error('cannot get property "toJSON" without inject')
    },
  })
  const bundle = {
    name: 'dsh-test',
    version: '1.2.3',
    installed: true,
    enabled: true,
    spec: 'dsh-test@1.2.3',
    installTarget: { spec: 'dsh-test@1.2.3', version: '1.2.3' },
  }
  Object.defineProperty(bundle, 'toJSON', {
    enumerable: true,
    get() {
      throw new Error('cannot get property "toJSON" without inject')
    },
  })
  const plugin = { entryId: 'include:test', moduleName: 'dsh-test', enabled: true }
  Object.defineProperty(plugin, 'toJSON', {
    enumerable: true,
    get() {
      throw new Error('cannot get property "toJSON" without inject')
    },
  })
  const { store, cloud, home } = await setupSettingsPull(t, { rows })
  // 本机 override 里也放一个带 toJSON 代理的嵌套值：快照不能直接 JSON.stringify 原始 override。
  rows[0].override.nested = nested
  const cfg = makeConfigEditor({ rows })
  const pm = makePluginManager({ bundles: [bundle], plugins: [plugin] })
  const engine = new SyncEngine({ store, svc: makeSvc({ configEditor: cfg, pluginManager: pm }), cloudFactory: () => cloud })
  const preview = await engine.preview('push')
  const result = await engine.execute('push', { token: preview.token })
  assert.equal(result.direction, 'push')
  assert.ok(result.backupId, 'push backup must succeed with proxied service rows')
  const backup = engine.listBackups().find((item) => item.id === result.backupId)
  assert.ok(backup)
  assert.equal(backup.status, 'ok')
  assert.ok(backup.snapshots.includes('settings.json'))
  assert.ok(backup.snapshots.includes('plugins.json'))
  const settings = JSON.parse(readFileSync(join(home, 'one-pack', 'backups', result.backupId, 'settings.json'), 'utf8'))
  assert.deepEqual(settings, [{ entry: { id: 'e1', name: 'E1' }, override: { theme: 'light', nested: { value: 1 } } }])
  const plugins = JSON.parse(readFileSync(join(home, 'one-pack', 'backups', result.backupId, 'plugins.json'), 'utf8'))
  assert.deepEqual(plugins, {
    bundles: [{ name: 'dsh-test', version: '1.2.3', spec: 'dsh-test@1.2.3', enabled: true }],
    plugins: [{ id: 'include:test', name: 'dsh-test', enabled: true }],
  })
  const restorePreview = await engine.restoreBackup({ backupId: result.backupId, dryRun: true })
  assert.equal(restorePreview.dryRun, true)
  const restored = await engine.restoreBackup({ backupId: result.backupId })
  assert.equal(restored.dryRun, false)
  assert.ok(restored.restored.includes('settings'), 'push backup must restore the settings snapshot')
  assert.ok(restored.restored.includes('plugins'), 'push backup must restore the plugins snapshot')
  assert.deepEqual(restored.errors, [])
})
