// 回归：自动拉取与远端状态已移除；定时任务只走自动推送，旧 state 的 autoPull/remoteStatus 与 direction:'pull' 不再生效。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SyncEngine, SECTION_MODULES } from '../lib/orchestrator.mjs'
import { StateStore } from '../lib/state.mjs'
import { filterPushOnlyWarnings, isPushOnlyWarning } from '../lib/util.mjs'

const DEVICE = { id: 'dev-auto', name: 'Auto', platform: 'win32' }

function makeState(over = {}) {
  return {
    schema: 2,
    device: DEVICE,
    repo: 'octo/auto-test',
    branch: 'main',
    sections: { plugins: false, settings: true, skills: false, sessions: false },
    mirrorDelete: { skills: false, files: false },
    schedule: { enabled: false, time: '18:00', direction: 'push', lastRunAt: null, lastOk: null, attempts: 0, nextRetryAt: null },
    lastSync: { at: '2026-01-01T00:00:00.000Z', commitSha: 'c1', direction: 'pull', sections: ['settings'] },
    remote: { commitSha: 'c1', at: '2026-01-01T00:00:00.000Z' },
    ...over,
  }
}

function makeStore(state) {
  let current = state
  const history = []
  return {
    read: () => current,
    update(fn) {
      const next = fn(current)
      if (next) current = next
      return current
    },
    addHistory: (entry) => history.push(entry),
    history,
  }
}

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'one-pack-auto-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

function stubSettings(warnings = []) {
  const real = SECTION_MODULES.get('settings')
  const calls = { export: 0, planPull: 0, applyPull: 0 }
  SECTION_MODULES.set('settings', {
    name: 'settings',
    defaultEnabled: true,
    async export() {
      calls.export += 1
      return {
        files: [{ path: 'settings/config.json', content: JSON.stringify({ entries: {} }) }],
        warnings,
        summary: {},
      }
    },
    async planPull() {
      calls.planPull += 1
      throw new Error('pull 计划不应在定时任务中被调用')
    },
    async applyPull() {
      calls.applyPull += 1
      throw new Error('pull 落地不应在定时任务中被调用')
    },
  })
  return {
    calls,
    restore() {
      if (real) SECTION_MODULES.set('settings', real)
      else SECTION_MODULES.delete('settings')
    },
  }
}

function makeCloud() {
  let currentSha = null
  const commits = []
  return {
    commits,
    async state() {
      if (!currentSha) return { empty: true, commitSha: null, treeSha: null, files: new Map() }
      return { empty: false, commitSha: currentSha, treeSha: 'tree-' + currentSha, files: new Map() }
    },
    async readJson() {
      return null
    },
    async commit({ writes, deletes, message, expectedBaseSha }) {
      commits.push({ paths: writes.map((item) => item.path), deletes, message, expectedBaseSha })
      currentSha = 'push-commit-1'
      return { commitSha: currentSha, firstCommit: true }
    },
  }
}

test('旧 state 的 autoPull / remoteStatus / files / 已移除分区不再出现，旧 direction:pull 归一为 push', async (t) => {
  const home = withHome(t)
  mkdirSync(join(home, 'one-pack'), { recursive: true })
  writeFileSync(join(home, 'one-pack', 'state.json'), JSON.stringify({
    ...makeState(),
    sections: { ...makeState().sections, files: true, agentInstructions: true, agentPresets: true },
    files: { paths: ['/legacy/notes'], patterns: [] },
    schedule: { enabled: true, time: '18:00', direction: 'pull', lastRunAt: null, lastOk: true, attempts: 0, nextRetryAt: null },
    autoPull: { enabled: true, lastErrorCode: 'AUTO_PULL_BLOCKED', attempts: 2 },
    remoteStatus: { commitSha: 'c1', remoteChanged: true, localChanged: true, localChangedReason: 'files' },
  }))

  const store = new StateStore()
  const state = store.read()
  assert.equal('autoPull' in state, false, '旧的 autoPull 字段不应再被 state 层保留')
  assert.equal('remoteStatus' in state, false, '旧的 remoteStatus 字段不应再被 state 层保留')
  assert.equal('files' in state, false, '旧 state.files 不应再被 state 层保留')
  assert.equal('files' in JSON.parse(readFileSync(join(home, 'one-pack', 'state.json'), 'utf8')), false, '旧 state.files 读取后应落盘清理')
  assert.equal('files' in JSON.parse(readFileSync(join(home, 'one-pack', 'state.json'), 'utf8')).sections, false, '旧 sections.files 读取后应落盘清理')
  const persistedLegacy = JSON.parse(readFileSync(join(home, 'one-pack', 'state.json'), 'utf8'))
  assert.equal('agentInstructions' in persistedLegacy.sections, false, '旧 sections.agentInstructions 读取后应落盘清理')
  assert.equal('agentPresets' in persistedLegacy.sections, false, '旧 sections.agentPresets 读取后应落盘清理')
  assert.equal('agentInstructions' in state.sections, false, 'state 不应保留 agentInstructions')
  assert.equal('agentPresets' in state.sections, false, 'state 不应保留 agentPresets')
  assert.equal(state.schedule.direction, 'push', '旧 direction:pull 应归一为 push')

  const engine = new SyncEngine({ store, svc: { credentials: { async resolve() { return { value: 'tok' } } } } })
  const status = await engine.status()
  assert.equal('autoPull' in status, false)
  assert.equal('remoteStatus' in status, false)
  assert.equal(status.schedule.direction, 'push')
  assert.equal('files' in status, false, 'status 不应再返回 files')
  for (const field of ['repo', 'branch', 'device', 'sections', 'baselineRevision', 'backups', 'schedule', 'lastSync', 'remote']) {
    assert.ok(field in status, `status 应保留 ${field}`)
  }

  // 即使 store 直接给出旧字段（未经过 StateStore 归一），status() 也不再外泄。
  const rawStore = makeStore(makeState({ autoPull: { enabled: true }, remoteStatus: { commitSha: 'c1' } }))
  const rawEngine = new SyncEngine({ store: rawStore, svc: {} })
  const rawStatus = await rawEngine.status()
  assert.equal('autoPull' in rawStatus, false)
  assert.equal('remoteStatus' in rawStatus, false)
})

test('SyncEngine 不再暴露自动拉取 / 远端状态入口', (t) => {
  withHome(t)
  const removed = ['updateAutomation', 'assertAutoPullAllowed', 'localDirty', 'recordAutoFailure', 'recordAutoSuccess', 'autoPullNow', 'checkRemoteStatus', 'tickAutomation']
  for (const name of removed) {
    assert.equal(typeof SyncEngine.prototype[name], 'undefined', `${name} 应已移除`)
  }
  const engine = new SyncEngine({ store: makeStore(makeState()), svc: {} })
  assert.equal(engine.remoteCheckBusy, undefined, 'remoteCheckBusy 字段应已移除')
})

test("preview('pull') 返回结果与 pending 中不再带内部 auto 标志", async (t) => {
  withHome(t)
  const cloud = makeCloud()
  const engine = new SyncEngine({
    store: makeStore(makeState()),
    svc: { credentials: { async resolve() { return { value: 'tok' } } } },
    cloudFactory: () => cloud,
  })
  const preview = await engine.preview('pull', { sections: ['settings'] })
  assert.equal(preview.direction, 'pull')
  assert.equal('auto' in preview, false, 'preview 结果不应暴露内部 auto 标志')
  const pending = engine.pending.get(preview.token)
  assert.ok(pending, 'preview 应写入 pending')
  assert.equal('auto' in pending, false, 'pending 不应记录内部 auto 标志')
})

test('定时任务只自动推送：旧 direction:pull 也走 executePush，不进入 pull 路径', async (t) => {
  withHome(t)
  const stub = stubSettings()
  t.after(() => stub.restore())
  const cloud = makeCloud()
  const state = makeState({
    schedule: { enabled: true, time: '00:00', direction: 'pull', lastRunAt: null, lastOk: null, attempts: 0, nextRetryAt: null },
  })
  const store = makeStore(state)
  const engine = new SyncEngine({
    store,
    svc: { credentials: { async resolve() { return { value: 'tok' } } } },
    cloudFactory: () => cloud,
  })

  const result = await engine.tickSchedule(new Date('2026-01-02T10:00:00'))
  assert.ok(result, '到点应执行一次定时同步')
  assert.equal(result.direction, 'push', '定时任务恒走自动推送')
  assert.equal(cloud.commits.length, 1, '应实际提交一次 push')
  assert.equal(stub.calls.planPull, 0, '不得进入 pull 计划')
  assert.equal(stub.calls.applyPull, 0, '不得进入 pull 落地')
  assert.equal(stub.calls.export, 1)
  assert.equal(store.read().schedule.direction, 'push')
  assert.equal(store.read().schedule.lastOk, true)
  assert.equal(store.read().lastSync.direction, 'push')
  assert.equal(store.history.length, 1)
  assert.equal(store.history[0].direction, 'push')
})

test('已跳过本机路径插件 / 已归档会话的 warning 只在推送时提示，不写入最近历史', async (t) => {
  withHome(t)
  const pushOnly = [
    '已跳过不在同步范围内的插件 —— local-only：本机路径安装',
    '已跳过 2 个已归档会话（归档会话不同步）',
  ]
  const keep = '推送已成功，但本机基线写入失败：disk full'
  assert.equal(isPushOnlyWarning(pushOnly[0]), true)
  assert.equal(isPushOnlyWarning(pushOnly[1]), true)
  assert.equal(isPushOnlyWarning(keep), false)
  assert.deepEqual(filterPushOnlyWarnings([...pushOnly, keep]), [keep])

  const stub = stubSettings([...pushOnly, keep])
  t.after(() => stub.restore())
  const cloud = makeCloud()
  const store = makeStore(makeState())
  const engine = new SyncEngine({
    store,
    svc: { credentials: { async resolve() { return { value: 'tok' } } } },
    cloudFactory: () => cloud,
  })

  const preview = await engine.preview('push', { sections: ['settings'] })
  for (const message of pushOnly) {
    assert.ok(preview.warnings.some((item) => item.message === message), `推送预览仍应显示：${message}`)
  }

  const result = await engine.execute('push', { token: preview.token })
  for (const message of pushOnly) {
    assert.ok(result.warnings.some((item) => item.message === message), `推送结果仍应带上：${message}`)
  }
  assert.ok(result.warnings.some((item) => item.message === keep), '其他 warning 仍应出现在推送结果')

  assert.equal(store.history.length, 1)
  assert.deepEqual(store.history[0].warnings.map((item) => item.message), [keep], '最近历史只保留其他 warning')
})

test('StateStore.history 读取旧记录时也过滤这两类 warning', (t) => {
  const home = withHome(t)
  mkdirSync(join(home, 'one-pack'), { recursive: true })
  const keep = { code: 'WARNING', message: '推送已成功，但本机基线写入失败：disk full' }
  const lines = [
    { at: '2026-01-01T00:00:00.000Z', direction: 'push', ok: true, warnings: [
      { code: 'WARNING', message: '已跳过不在同步范围内的插件 —— local-only：本机路径安装' },
      { code: 'WARNING', message: '已跳过 2 个已归档会话（归档会话不同步）' },
      keep,
    ] },
    { at: '2026-01-01T00:01:00.000Z', direction: 'pull', ok: true, warnings: [
      { code: 'WARNING', message: '已跳过 1 个已归档会话（归档会话不同步）' },
    ] },
    { at: '2026-01-01T00:02:00.000Z', direction: 'push', ok: true },
  ]
  writeFileSync(join(home, 'one-pack', 'history.jsonl'), `${lines.map((row) => JSON.stringify(row)).join('\n')}\n`)

  const rows = new StateStore().history(10)
  assert.equal('warnings' in rows[0], false, '原本没有 warnings 的记录不应被凭空补字段')
  assert.deepEqual(rows[1].warnings, [], '旧记录里只含被过滤 warning 时返回空数组')
  assert.deepEqual(rows[2].warnings, [keep], '旧记录里的其他 warning 仍保留')
})

test('status 返回最近 10 条备份，与最近历史最多 10 条对齐', async (t) => {
  const home = withHome(t)
  const backupsRoot = join(home, 'one-pack', 'backups')
  mkdirSync(backupsRoot, { recursive: true })
  for (let i = 1; i <= 11; i += 1) {
    const id = `202501010000${String(i).padStart(2, '0')}`
    mkdirSync(join(backupsRoot, id), { recursive: true })
    writeFileSync(join(backupsRoot, id, 'state.json'), '{}')
  }
  const engine = new SyncEngine({
    store: makeStore(makeState()),
    svc: { credentials: { async resolve() { return { value: 'tok' } } } },
  })
  const status = await engine.status()
  assert.equal(status.backups.length, 10, 'status 只返回最近 10 条备份')
  assert.equal(status.backups[0].id, '20250101000011', '最新的备份排在最前')
  assert.equal(status.backups.some((item) => item.id === '20250101000001'), false, '第 11 条旧备份不应保留')
})

test('updateSchedule 拒绝 pull / both，定时方向恒为 push', async (t) => {
  withHome(t)
  const store = makeStore(makeState())
  const engine = new SyncEngine({ store, svc: {} })
  await assert.rejects(
    () => engine.updateSchedule({ direction: 'pull' }),
    (err) => err.code === 'INVALID_SCHEDULE' && /只支持自动推送/.test(err.message),
    '定时任务不接受 direction:pull',
  )
  await assert.rejects(
    () => engine.updateSchedule({ direction: 'both' }),
    (err) => err.code === 'INVALID_SCHEDULE',
    'direction:both 仍应被拒绝',
  )
  assert.equal(store.read().schedule.direction, 'push', '被拒绝的 patch 不应写 state')

  const saved = await engine.updateSchedule({ enabled: true, time: '18:00', direction: 'push' })
  assert.equal(saved.direction, 'push')
  assert.equal(saved.enabled, true)
  assert.equal(store.read().schedule.direction, 'push')

  // 历史遗留 direction:'pull' 在保存时也会被归一为 push。
  store.update((current) => ({ ...current, schedule: { ...current.schedule, direction: 'pull' } }))
  const coerced = await engine.updateSchedule({ enabled: false })
  assert.equal(coerced.direction, 'push')
  assert.equal(store.read().schedule.direction, 'push')
})
