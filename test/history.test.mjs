// 按远端历史版本恢复（targetId 语义）的编排层测试：完全离线。
// 覆盖 listRemoteVersions 的形状/排序/isCurrent/空仓库、previewPull(ref) / executePull(ref)
// 的定点读取与 ref 一次性校验，以及 index.js 侧工具/HTTP 的接线。
// 假 cloud：state({ref}) 返回历史快照，不传 ref 返回 HEAD 快照。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SyncEngine, SECTION_MODULES, OnePackError } from '../lib/orchestrator.mjs'
import { apply } from '../index.js'

const REF = 'deadbeefcafe1234567890abcdef1234567890ab'

// ---------- 假 store / state ----------

function makeState(over = {}) {
  return {
    schema: 1,
    device: { id: 'dev-h', name: 'H', platform: 'win32' },
    repo: 'octo/history-test',
    branch: 'main',
    sections: { plugins: false, settings: true, skills: false, sessions: false },
    schedule: { enabled: false, time: '18:00', direction: 'push' },
    lastSync: null,
    remote: { commitSha: 'head-commit', at: '2026-01-03T00:00:00.000Z' },
    ...over,
  }
}

function makeStore(state) {
  return {
    read: () => state,
    update: (fn) => Object.assign(state, fn(state)),
    addHistory: () => {},
  }
}

const svcWithToken = { credentials: { async resolve() { return { value: 'tok' } } } }

// ---------- 假 cloud：state({ref}) 返回历史快照 ----------

function makeSnapshot(commitSha, store) {
  const files = new Map()
  for (const path of Object.keys(store)) {
    files.set(path, { path, sha: `blob-${commitSha}-${path}`, size: 1 })
  }
  return { empty: false, commitSha, treeSha: `tree-${commitSha}`, files, store }
}

function indexStore() {
  return {
    schema: 2,
    updatedAt: '2026-01-02T00:00:00.000Z',
    devices: {
      'dev-h': { name: 'H', platform: 'win32', updatedAt: '2026-01-02T00:00:00.000Z', manifest: 'devices/dev-h/one-pack.json' },
    },
  }
}

function makeRefCloud() {
  const head = makeSnapshot('head-commit', {
    'one-pack.json': indexStore(),
    'devices/dev-h/one-pack.json': { schema: 2, marker: 'HEAD', device: { id: 'dev-h' }, files: {} },
  })
  const hist = makeSnapshot(REF, {
    'one-pack.json': indexStore(),
    'devices/dev-h/one-pack.json': { schema: 2, marker: 'REF', device: { id: 'dev-h' }, files: {} },
  })
  const stateCalls = []
  return {
    head,
    hist,
    stateCalls,
    async state(opts = {}) {
      stateCalls.push(opts && opts.ref ? opts.ref : 'HEAD')
      return opts && opts.ref ? hist : head
    },
    async readJson(path, snapshot) {
      const obj = snapshot && snapshot.store ? snapshot.store[path] ?? null : null
      return obj
    },
    async readText() { return null },
    async readFile() { return null },
    async commit() { return { commitSha: 'after-push', files: 0, firstCommit: false } },
  }
}

// 分区替身：读带前缀的 one-pack.json（= devices/<id>/one-pack.json）并记录 marker，
// 证明计划/落地拿到的确实是历史那一份设备清单。
function stubSettings(markers) {
  return {
    async planPull(_ctx, remote) {
      const manifest = await remote.readJson('one-pack.json')
      markers.push(`plan:${manifest && manifest.marker ? manifest.marker : '?'}`)
      return { actions: [{ kind: 'update', title: 'entry-a' }], summary: { marker: manifest && manifest.marker }, warnings: [] }
    },
    async applyPull(_ctx, remote) {
      const manifest = await remote.readJson('one-pack.json')
      markers.push(`apply:${manifest && manifest.marker ? manifest.marker : '?'}`)
      return { applied: { entries: 1 }, warnings: [] }
    },
    async export() { return { files: [], warnings: [], summary: {} } },
  }
}

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'one-pack-hist-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

// ---------- listRemoteVersions ----------

test('listRemoteVersions：按时间倒序 + shortSha + isCurrent 对比 state.remote.commitSha', async () => {
  const cloud = {
    async state() { return { empty: false, commitSha: 'HEAD1', files: new Map() } },
    async listCommits() {
      return [
        { sha: 'a'.repeat(40), message: 'one-pack: push H [settings]', date: '2026-01-01T00:00:00Z', authorName: 'u' },
        { sha: 'HEAD1', message: 'one-pack: push H [plugins]\n\nbody ignored', date: '2026-01-03T00:00:00Z', authorName: 'u' },
        { sha: 'b'.repeat(40), message: 'seed', date: '2026-01-02T00:00:00Z', authorName: 'u' },
      ]
    },
  }
  const engine = new SyncEngine({
    store: makeStore(makeState({ remote: { commitSha: 'HEAD1', at: '2026-01-03T00:00:00.000Z' } })),
    svc: svcWithToken,
    cloudFactory: () => cloud,
  })
  const versions = await engine.listRemoteVersions({})
  assert.deepEqual(versions.map((v) => v.sha), ['HEAD1', 'b'.repeat(40), 'a'.repeat(40)], '按 date 倒序')
  assert.equal(versions[0].isCurrent, true, '与 state.remote.commitSha 相同的是当前基线')
  assert.equal(versions[1].isCurrent, false)
  assert.equal(versions[0].shortSha, 'HEAD1'.slice(0, 7))
  assert.equal(versions[0].message, 'one-pack: push H [plugins]', '多行提交信息只取首行')
  assert.equal(versions[1].message, 'seed')
  assert.equal(versions[2].at, '2026-01-01T00:00:00Z')
})

test('listRemoteVersions：空仓库 / client 不支持 listCommits 时返回 [] 而不是抛错', async () => {
  const emptyCloud = {
    async state() { return { empty: true, commitSha: null, files: new Map() } },
    async listCommits() { return [] },
  }
  const engineA = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => emptyCloud })
  assert.deepEqual(await engineA.listRemoteVersions({}), [])

  const noMethodCloud = { async state() { return { empty: true, commitSha: null, files: new Map() } } }
  const engineB = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => noMethodCloud })
  assert.deepEqual(await engineB.listRemoteVersions({}), [])
})

test('listRemoteVersions：未配置仓库 / 无 token 抛 CONFIG / NO_TOKEN（现有错误码）', async () => {
  const noRepo = new SyncEngine({ store: makeStore(makeState({ repo: '' })), svc: svcWithToken })
  await assert.rejects(() => noRepo.listRemoteVersions({}), (err) => err instanceof OnePackError && err.code === 'CONFIG')
  const noToken = new SyncEngine({ store: makeStore(makeState()), svc: { credentials: { async resolve() { return null } } } })
  await assert.rejects(() => noToken.listRemoteVersions({}), (err) => err.code === 'NO_TOKEN')
})

test('listRemoteVersions：device 参数决定 path，缺省用本设备 id', async () => {
  let seenPath = null
  const cloud = {
    async state() { return { empty: false, commitSha: 'H', files: new Map() } },
    async listCommits(opts) { seenPath = opts.path; return [] },
  }
  const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
  await engine.listRemoteVersions({})
  assert.equal(seenPath, 'devices/dev-h/one-pack.json')
  await engine.listRemoteVersions({ device: 'other-id' })
  assert.equal(seenPath, 'devices/other-id/one-pack.json')
})

// ---------- previewPull / executePull 支持 ref ----------

test('previewPull(ref) 读到历史那一份 devices/<id>/one-pack.json；execute 沿用 preview 记住的 ref', async (t) => {
  withHome(t)
  const markers = []
  const real = SECTION_MODULES.get('settings')
  SECTION_MODULES.set('settings', stubSettings(markers))
  try {
    const cloud = makeRefCloud()
    const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
    const preview = await engine.preview('pull', { ref: REF })
    assert.deepEqual(cloud.stateCalls, [REF], 'ref 透传到 cloud.state({ref})')
    assert.equal(preview.ref, REF)
    assert.equal(preview.summary.commitSha, REF)
    assert.equal(preview.summary.refCommitSha, REF)
    assert.deepEqual(markers, ['plan:REF'], '预览读到的是历史清单')

    markers.length = 0
    cloud.stateCalls.length = 0
    const result = await engine.execute('pull', { token: preview.token })
    assert.deepEqual(cloud.stateCalls, [REF], 'execute 未再传 ref：沿用 preview 记住的那份')
    assert.equal(result.ref, REF)
    assert.equal(result.refCommitSha, REF)
    assert.equal(result.commitSha, REF)
    assert.equal(result.ok, true)
    assert.deepEqual(markers, ['plan:REF', 'apply:REF'], '落地读到的也是历史内容')
  } finally {
    SECTION_MODULES.set('settings', real)
  }
})

test('executePull：execute 显式传 ref 时覆盖 preview（大写归一化）；不传 ref 行为与旧版一致', async (t) => {
  withHome(t)
  const markers = []
  const real = SECTION_MODULES.get('settings')
  SECTION_MODULES.set('settings', stubSettings(markers))
  try {
    const cloud = makeRefCloud()
    const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
    const preview = await engine.preview('pull')
    assert.equal(preview.ref, null, '不带 ref 走分支 HEAD')
    assert.equal(cloud.stateCalls.at(-1), 'HEAD')
    const result = await engine.execute('pull', { token: preview.token, ref: REF.toUpperCase() })
    assert.equal(result.ref, REF, 'ref 归一化为小写')
    assert.equal(result.refCommitSha, REF)
    assert.ok(markers.includes('apply:REF'))
  } finally {
    SECTION_MODULES.set('settings', real)
  }
})

test('push 忽略 ref：previewPush 结果 ref 恒为 null，仍读分支 HEAD', async () => {
  const cloud = makeRefCloud()
  const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
  const preview = await engine.preview('push', { ref: REF })
  assert.equal(preview.ref, null, 'push 方向不记 ref')
  assert.equal(cloud.stateCalls.at(-1), 'HEAD', 'push 仍读分支 HEAD')
})

test('ref 快照 commitSha 对不上：executePull 抛 REF_MISMATCH 而不是静默恢复 HEAD', async (t) => {
  withHome(t)
  const markers = []
  const real = SECTION_MODULES.get('settings')
  SECTION_MODULES.set('settings', stubSettings(markers))
  try {
    const cloud = makeRefCloud()
    cloud.hist.commitSha = 'other-commit'
    const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
    const preview = await engine.preview('pull', { ref: REF })
    assert.ok(preview.warnings.some((w) => w.code === 'REF_FALLBACK_HEAD'), '预览至少告警')
    await assert.rejects(
      () => engine.execute('pull', { token: preview.token }),
      (err) => err.code === 'REF_MISMATCH',
      '执行宁可失败也不恢复成非目标版本',
    )
  } finally {
    SECTION_MODULES.set('settings', real)
  }
})

// ---------- ref 校验 ----------

test('非法 ref 抛 INVALID_REF；execute 先校验再消费 token（一次性语义不破坏）', async (t) => {
  withHome(t)
  const real = SECTION_MODULES.get('settings')
  SECTION_MODULES.set('settings', stubSettings([]))
  try {
    const cloud = makeRefCloud()
    const engine = new SyncEngine({ store: makeStore(makeState()), svc: svcWithToken, cloudFactory: () => cloud })
    for (const bad of ['zz', 'not a hex sha', 'g'.repeat(8), '123456']) {
      await assert.rejects(
        () => engine.preview('pull', { ref: bad }),
        (err) => err.code === 'INVALID_REF',
      )
    }
    const preview = await engine.preview('pull', { ref: REF })
    await assert.rejects(
      () => engine.execute('pull', { token: preview.token, ref: 'zz' }),
      (err) => err.code === 'INVALID_REF',
    )
    const result = await engine.execute('pull', { token: preview.token })
    assert.equal(result.refCommitSha, REF, '非法 execute 没有烧掉 token，也没有改掉记住的 ref')
  } finally {
    SECTION_MODULES.set('settings', real)
  }
})

// ---------- index.js 接线：工具与 HTTP ----------

function makeCtx(credentials) {
  const routes = []
  const tools = []
  const ctx = {
    get: () => undefined,
    effect(factory) { return factory() },
    webServer: { register(reg) { routes.push(reg); return () => {} } },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    credentials,
    workspaceRegistry: { list: () => [] },
    connection: undefined,
  }
  return { ctx, routes, tools }
}

function fakeResponse() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(text) { this.body = text },
  }
}

function postBody(url, body) {
  return {
    method: 'POST',
    url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
    },
  }
}

test('工具接线：one_pack_history 已注册且只读；one_pack_sync 参数含 ref', async (t) => {
  withHome(t)
  const { ctx, tools } = makeCtx(svcWithToken.credentials)
  apply(ctx)
  const names = tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['one_pack_history', 'one_pack_restore', 'one_pack_setup', 'one_pack_status', 'one_pack_sync'])
  const sync = tools.find((tool) => tool.name === 'one_pack_sync')
  assert.equal(sync.parameters.properties.ref.type, 'string', 'sync 有 ref 参数')
  assert.ok(sync.parameters.properties.resolutions, 'sync 有 resolutions 参数')
  const restore = tools.find((tool) => tool.name === 'one_pack_restore')
  assert.deepEqual(Object.keys(restore.parameters.properties).sort(), ['backupId', 'dryRun', 'force'])
  assert.equal(restore.isConcurrencySafe(), false)
  const history = tools.find((tool) => tool.name === 'one_pack_history')
  assert.deepEqual(Object.keys(history.parameters.properties).sort(), ['device', 'limit'])
  assert.equal(history.isConcurrencySafe(), true)
  // 仓库未配置：工具执行抛 CONFIG（现有错误码），不联网
  await assert.rejects(() => history.execute({}), (err) => err.code === 'CONFIG')
})

test('HTTP：GET history/remote 未配置时 400 CONFIG；配好仓库后非法 ref → INVALID_REF', async (t) => {
  withHome(t)
  const { ctx, routes } = makeCtx(svcWithToken.credentials)
  apply(ctx)
  const route = routes[0]

  const res = fakeResponse()
  await route.handler({ method: 'GET', url: '/one-pack/api/history/remote?device=&limit=5', headers: {} }, res)
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).error.code, 'CONFIG')

  // 配置仓库后，非法 ref 在任何网络读取之前被拦下
  const stateRes = fakeResponse()
  await route.handler(postBody('/one-pack/api/state', { repo: 'octo/hist-api' }), stateRes)
  assert.equal(stateRes.status, 200)

  const bad = fakeResponse()
  await route.handler(
    postBody('/one-pack/api/sync', { direction: 'pull', phase: 'preview', ref: 'zz!!' }),
    bad,
  )
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).error.code, 'INVALID_REF')
})
