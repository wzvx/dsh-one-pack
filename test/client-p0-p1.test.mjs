// P0/P1 client UI smoke tests: bundle evaluation, i18n parity, static contract checks,
// and an interactive render harness (minimal React hooks runtime + fake fetch).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(ROOT, 'client.js'), 'utf8')

function textOf(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node.type === undefined) return ''
  return textOf(node.children || [])
}

function collectNodes(node, out) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) collectNodes(child, out); return }
  if (node.type !== undefined) out.push(node)
  if (node.children) collectNodes(node.children, out)
}

function createReact() {
  let currentInstance = null
  const React = {
    Fragment: '__Fragment__',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const inst = currentInstance
      const idx = inst.hookIndex++
      if (!inst.hooks[idx]) {
        inst.hooks[idx] = {
          value: typeof initial === 'function' ? initial() : initial,
          setter: (next) => {
            const prev = inst.hooks[idx].value
            const value = typeof next === 'function' ? next(prev) : next
            if (value === prev) return
            inst.hooks[idx].value = value
            React.__onChange()
          },
        }
      }
      return [inst.hooks[idx].value, inst.hooks[idx].setter]
    },
    useEffect(fn, deps) {
      const inst = currentInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (!prev) inst.hooks[idx] = { deps: deps || null, fn, pending: changed, cleanup: null }
      else { prev.fn = fn; prev.deps = deps || null; if (changed) prev.pending = true }
    },
    useCallback(fn, deps) {
      const inst = currentInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) inst.hooks[idx] = { fn, deps: deps || null }
      return inst.hooks[idx].fn
    },
    useRef(value) {
      const inst = currentInstance
      const idx = inst.hookIndex++
      if (!inst.hooks[idx]) inst.hooks[idx] = { current: value }
      return inst.hooks[idx]
    },
    __onChange: () => {},
    __setCurrent: (inst) => { currentInstance = inst },
  }
  return React
}

function boot(fetchImpl) {
  const React = createReact()
  let moduleExports = null
  const captured = {}
  const win = {
    open() {},
    location: { reload() {} },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, Number(ms) >= 1000 ? 60000 : Math.min(Number(ms) || 0, 2)); if (timer && typeof timer.unref === 'function') timer.unref(); return timer },
    clearTimeout: (id) => clearTimeout(id),
    __ModuleLoader__: { load({ factory }) { moduleExports = factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name) }) } },
  }
  const documentStub = {
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
    createElement() { return { textContent: '', setAttribute() {}, remove() {}, appendChild() {} } },
    head: { appendChild() {} },
  }
  const sandbox = {
    window: win, document: documentStub, navigator: { language: 'zh-CN' }, console,
    setTimeout, clearTimeout, fetch: (url, init) => fetchImpl(url, init),
    Date, Math, JSON, Promise, Object, Array, String, Number, Boolean, Error,
    isFinite, isNaN, encodeURIComponent,
  }
  vm.runInContext(src, vm.createContext(sandbox), { filename: 'client.js' })
  assert.ok(moduleExports, 'bundle factory must register')
  moduleExports.apply({
    locale: { register() {} },
    effect: (fn) => fn(),
    slots: {
      inject(name, fn) { fn() },
      register(config, component) { captured[config.name] = component; return () => {} },
    },
  })
  assert.ok(captured.main, 'main panel component registered')

  const instances = new Map()
  let rootEl = null
  let tree = null
  let version = 0
  React.__onChange = () => { version += 1 }
  function instFor(key) {
    if (!instances.has(key)) instances.set(key, { hooks: [], hookIndex: 0 })
    return instances.get(key)
  }
  function renderNode(node, key) {
    if (node == null || node === false || node === true) return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, key + '/' + i))
    if (typeof node.type === 'function') {
      if (node.type.name === 'PanelBoundary' || node.type.getDerivedStateFromError) return renderNode(node.children, key)
      const inst = instFor(key + '/' + (node.type.name || 'fn'))
      inst.hookIndex = 0
      React.__setCurrent(inst)
      let rendered
      try { rendered = node.type(node.props) } finally { React.__setCurrent(null) }
      return renderNode(rendered, key + '/' + (node.type.name || 'fn'))
    }
    const children = (node.children || []).map((child, i) => renderNode(child, key + '/' + (node.props && node.props.key != null ? ':' + node.props.key : i)))
    return { type: node.type, className: node.props && node.props.className, props: node.props || {}, children }
  }
  async function runEffects() {
    let pending = 0
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && hook.pending && typeof hook.fn === 'function') {
          hook.pending = false
          pending += 1
          if (typeof hook.cleanup === 'function') { try { hook.cleanup() } catch (error) {} }
          try { hook.cleanup = hook.fn() } catch (error) { throw error }
        }
      }
    }
    return pending
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 3))
  async function settle() {
    for (let pass = 0; pass < 30; pass += 1) {
      const before = version
      tree = renderNode(rootEl, 'root')
      const pending = await runEffects()
      await flush()
      await flush()
      if (version === before && pending === 0) break
    }
    return tree
  }
  async function render(props) {
    rootEl = React.createElement(captured.main, props || {})
    return settle()
  }
  const nodes = () => { const out = []; collectNodes(tree, out); return out }
  function buttons() {
    return nodes().filter((node) => node.type === 'button').map((node) => ({ node, text: textOf(node), props: node.props || {} }))
  }
  function inputs() {
    return nodes().filter((node) => node.type === 'input').map((node) => ({ node, props: node.props || {} }))
  }
  async function click(predicate, label) {
    const hit = buttons().find((entry) => predicate(entry))
    assert.ok(hit, 'button not found: ' + (label || ''))
    if (typeof hit.props.onClick === 'function') hit.props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: { value: '' }, target: { value: '' } })
    await settle()
  }
  // 输入框触发小助手：只改测试代码，模拟 React onChange / onKeyDown。
  async function changeInput(predicate, value) {
    const hit = inputs().find((entry) => predicate(entry))
    assert.ok(hit, 'input not found')
    if (typeof hit.props.onChange === 'function') hit.props.onChange({ target: { value }, currentTarget: { value }, preventDefault() {}, stopPropagation() {} })
    await settle()
  }
  async function pressEnter(predicate) {
    const hit = inputs().find((entry) => predicate(entry))
    assert.ok(hit, 'input not found')
    if (typeof hit.props.onKeyDown === 'function') hit.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {}, target: { value: hit.props.value || '' } })
    await settle()
  }
  return { module: moduleExports, mainName: captured.main && captured.main.name, render, settle, nodes, buttons, inputs, click, changeInput, pressEnter, text: () => textOf(tree) }
}

function jsonResponse(status, payload) {
  return { status, json: async () => payload }
}

function baseStatus(overrides) {
  const status = {
    repo: 'octo/repo', branch: 'main', device: { id: 'd1', name: 'DEV', platform: 'win32' },
    hasToken: true, repoValid: true,
    state: {
      sections: { plugins: true, settings: true, skills: true, sessions: false },
      schedule: { enabled: false, time: '18:00' },
    },
    backups: [
      { id: '20260101000000', createdAt: '2026-01-01T00:00:00.000Z', reason: 'pre-pull', label: 'before pull', device: { id: 'd1', name: 'DEV' }, ok: true, files: 3, bytes: 120, hasSettings: true, hasPlugins: false, schema: 1 },
      { id: '20260102000000', createdAt: '2026-01-02T00:00:00.000Z', reason: 'push', label: 'push DEV abcdef1', device: { id: 'd1', name: 'DEV' }, ok: true, files: 0, bytes: 40, hasSettings: true, hasPlugins: true, schema: 1 },
    ],
    pending: false, activeJob: null, syncBusy: false,
  }
  return Object.assign(status, overrides || {})
}

test('client bundle evaluates and dictionaries stay in sync', () => {
  const runtime = boot(async () => jsonResponse(200, { ok: true, result: {} }))
  const { zh, en } = runtime.module.dictionaries
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh/en dictionaries must expose the same keys')
  for (const key of ['previewConflictAllLocal', 'previewConflictAllRemote', 'undoPullAction', 'previewManual', 'previewSkippedBySource', 'previewDeletions', 'historyBackupLink', 'historyBackupLinkTitle', 'backupHistoryLinkPush', 'backupHistoryLinkPull', 'backupHistoryLink', 'backupHistoryLinkTitle']) {
    assert.ok(zh[key] && en[key], 'missing key ' + key)
  }
  assert.equal(zh.previewConflictAllLocal, '全部保留本机')
  assert.equal(zh.previewConflictAllRemote, '全部使用远端')
  assert.equal(zh.undoPullAction, '撤销本次拉取')
  assert.equal(zh.backupReasonPrePush, '推送备份')
  assert.equal(en.backupReasonPrePush, 'Push backup')
  assert.ok(zh.backupsHint.includes('推送成功后'), 'zh backups hint must mention push backups')
  assert.ok(en.backupsHint.includes('successful push'), 'en backups hint must mention push backups')
  assert.ok(!zh.backupsHint.includes('工作区文件') && !en.backupsHint.includes('workspace files'), 'backups hint must not mention workspace files')
  assert.equal(zh.historyBackupLink, '已生成备份')
  assert.equal(en.historyBackupLink, 'backup created')
  assert.equal(zh.backupHistoryLinkPush, '来自推送 {sha}')
  assert.equal(en.backupHistoryLinkPush, 'from push {sha}')
  assert.equal(zh.backupHistoryLinkPull, '来自拉取')
  assert.equal(en.backupHistoryLinkPull, 'from pull')
  assert.equal(zh.backupHistoryLink, '关联历史')
  assert.equal(en.backupHistoryLink, 'linked history')
  // 远端状态/自动拉取相关的键必须整体移除
  for (const removed of ['remoteBarTitle', 'remoteRecheck', 'remoteAutoPull', 'remoteAutoPullHint', 'remoteAutoPullLast', 'remoteAutoPullClearFailed', 'backupReasonAutoPull', 'errorAutoPullBlocked']) {
    assert.ok(!(removed in zh) && !(removed in en), 'removed remote/auto-pull key must be gone: ' + removed)
  }
  // 工作区文件（files）分区与高级设置相关的键必须整体移除
  for (const removed of ['secFiles', 'secFilesDesc', 'advancedTitle', 'advancedHint', 'advancedFilesLabel', 'advancedFilesDesc', 'advancedFilesHint', 'filesDirsTitle', 'filesDirsDesc', 'filesDirsEmpty', 'filesDirsDisabledHint', 'filesDirPlaceholder', 'filesDirAdd', 'filesDirRemove', 'filesDirRemoveAria', 'filesDirSaved', 'filesDirDuplicate', 'filesDirAbsoluteRequired', 'filesDirSaveFailed', 'previewConflictFilesNote', 'secAgentInstructions', 'secAgentInstructionsDesc', 'secAgentPresets', 'secAgentPresetsDesc']) {
    assert.ok(!(removed in zh) && !(removed in en), 'removed files/advanced key must be gone: ' + removed)
  }
})

test('static contract: backups endpoints, four-section state writes, records layout, backup/history linkage, no files/advanced/agent UI and no REMOTE_AHEAD auto-force loop', () => {
  for (const token of [
    "api('backups?limit=10'", "api('backups/restore'",
    'dryRun: true', 'body.force = true', 'clearError: true', 'resolutions',
    'BACKUP_FAILED', 'BACKUP_VERIFY_FAILED', 'PULL_FAILED_ROLLED_BACK', 'PULL_ROLLBACK_FAILED',
    'PREVIEW_STALE', 'REMOTE_CHANGED', 'RESTORE_FAILED', 'RESTORE_CONFLICT', 'INVALID_RESOLUTION', 'REMOTE_AHEAD',
    "api('state', { method: 'POST', body: { sections: payload } }",
    "api('schedule', { method: 'POST', body: patch }",
    'backupId: asText(entry.backupId)', 'findBackupForHistory', 'findHistoryForBackup', 'backupCommitSha',
    'op-chip op-linkbtn', 'data-paired', 'data-linked', 'data-hover-linked',
  ]) {
    assert.ok(src.includes(token), 'client.js must reference ' + token)
  }
  for (const forbidden of [
    "api('remote/check'", 'normalizeAutoPull', 'normalizeRemoteStatus', 'RemoteBar',
    'autoPull', 'remoteStatus', 'onRemoteStatus', 'onAutoPull', 'op-remote',
    '自动拉取', '远端状态', 'AUTO_PULL_BLOCKED', 'errorAutoPullBlocked', 'backupReasonAutoPull',
    'filesDirs', 'advancedFiles', 'advancedBlock', 'advancedRow', 'files-section', 'normalizeFilesConfig', 'isAbsoluteDirPath',
    'onFilesChanged', 'op-advanced', 'op-files', 'HIDDEN_SECTIONS', 'VISIBLE_SECTION_ORDER', 'secFiles',
    'advancedTitle', 'advancedHint', 'previewConflictFilesNote', 'patchStatus', 'saveFilePaths',
    'addFileDirectory', 'removeFileDirectory', 'dirInput', 'filesEnabled', "onToggleSection('files')",
    '工作区文件', '高级设置', '添加目录', '同步工作区文件',
    'agentInstructions', 'agentPresets', 'secAgentInstructions', 'secAgentPresets', '代理指令', '代理预设',
  ]) {
    assert.ok(!src.includes(forbidden), 'client.js must not reference ' + forbidden)
  }
  assert.match(src, /const SECTION_ORDER = \['plugins', 'settings', 'skills', 'sessions'\]/, 'SECTION_ORDER must list exactly the four sync sections')
  assert.ok(!src.includes('files: false'), 'files section must be gone from DEFAULT_SECTIONS/SEC_META')
  assert.ok(src.includes("className: 'op-records'"), 'backups and history must share one op-records container')
  assert.ok(src.includes('.op-records{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px;align-items:stretch}'), 'records area must be a two-column grid with equal-height cards')
  assert.ok(src.includes('.op-records .op-card-note{white-space:normal;text-align:right;line-height:1.35;overflow-wrap:anywhere}'), 'card notes must wrap inside half-width cards')
  assert.ok(src.includes('@media (max-width:960px){.op-records{grid-template-columns:1fr}}'), 'records grid must stack below 960px')
  assert.ok(src.includes('.op-chip.op-linkbtn{'), 'link chips must keep chip border and padding')
  assert.ok(src.includes('.op-chip.op-linkbtn[aria-pressed="true"]{'), 'link chips must invert when pressed')
  assert.ok(!src.includes('.op-hist-row[data-paired="1"],.op-backup-row[data-paired="1"]{'), 'paired rows must not be tinted by default')
  assert.ok(src.includes('.op-hist-row[data-linked="1"],.op-backup-row[data-linked="1"],.op-hist-row[data-hover-linked="1"],.op-backup-row[data-hover-linked="1"]{'), 'linked and hovered rows must share the highlight rule')
  assert.ok(src.includes('box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)'), 'linked rows must show a left accent bar')
  assert.ok(!src.includes("phase: 'preview', force: true"), 'REMOTE_AHEAD must not auto-rebuild a forced preview')
  assert.ok(!src.includes('mirrorDelete'), 'mirror delete UI/settings must be gone from client.js')
  assert.ok(!src.includes('allowSecrets'), 'allow-secrets setting must be gone from client.js')
  assert.match(src, /if \(code === 'REMOTE_AHEAD' && direction === 'push'\)/, 'guard test regex must keep matching')
  assert.match(src, /const showForce = isPush && \(/, 'guard test regex must keep matching')
})

test('panel renders four sections, auto-push and backups/history records without advanced files or agent UI or remote bar', async () => {
  const calls = []
  const runtime = boot(async (url, init) => {
    const path = String(url).replace('/one-pack/api/', '')
    const method = (init && init.method) || 'GET'
    const body = init && init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, method, body })
    if (path === 'sections') return jsonResponse(200, { ok: true, result: { plugins: true, settings: true, skills: true, sessions: false } })
    if (path === 'status') return jsonResponse(200, { ok: true, result: baseStatus() })
    if (path.startsWith('history?limit=10')) return jsonResponse(200, { ok: true, result: { items: [] } })
    if (path === 'state') return jsonResponse(200, { ok: true, result: {} })
    if (path === 'schedule') return jsonResponse(200, { ok: true, result: {} })
    return jsonResponse(200, { ok: true, result: {} })
  })
  await runtime.render({})
  const text = runtime.text()
  for (const needle of ['会话', '最近备份', '20260101000000', '20260102000000', '拉取前备份', '推送备份', '推送成功后', '自动推送', '最近历史', '已启用 3/4']) {
    assert.ok(text.includes(needle), 'rendered panel should contain ' + needle)
  }
  for (const gone of ['高级设置', '同步工作区文件', '工作区文件目录', '添加目录', '代理指令', '代理预设', '远端状态', '重新检查', '自动拉取', '远端有更新', '远端无更新', '清除错误']) {
    assert.ok(!text.includes(gone), 'removed UI must not render: ' + gone)
  }
  assert.ok(!text.includes('镜像删除'), 'mirror delete setting must not render')
  assert.ok(!text.includes('放行疑似密钥值'), 'allow-secrets setting must not render')
  const labels = runtime.buttons().map((entry) => String(entry.props['aria-label'] || ''))
  assert.ok(!labels.some((label) => label.includes('镜像删除') || label.includes('放行') || label.includes('远端') || label.includes('自动拉取') || label.includes('工作区文件') || label.includes('代理')), 'no mirror/secret/remote/files/agent toggles should render')
  const pushBtn = runtime.buttons().find((entry) => entry.props['data-dir'] === 'push')
  const pullBtn = runtime.buttons().find((entry) => entry.props['data-dir'] === 'pull')
  assert.ok(pushBtn && pullBtn, 'manual push/pull buttons must render')
  assert.ok(pushBtn.text.includes('推送') && pullBtn.text.includes('拉取'), 'manual push/pull labels must render')

  // 记录区：最近备份在左、最近历史在右，同处一个 op-records 容器
  const records = runtime.nodes().filter((node) => node.className === 'op-records')
  assert.equal(records.length, 1, 'backups and history must share exactly one op-records container')
  const recordNodes = []
  collectNodes(records[0].children, recordNodes)
  const recordCards = recordNodes.filter((node) => node.type === 'section' && node.className === 'op-card')
  assert.equal(recordCards.length, 2, 'records container must hold exactly the backups and history cards')
  assert.ok(textOf(recordCards[0]).includes('最近备份') && textOf(recordCards[1]).includes('最近历史'), 'backups card must be left, history card right inside op-records')
  assert.ok(textOf(records[0]).includes('20260101000000') && textOf(records[0]).includes('最近历史'), 'both cards must render inside the same container')

  // 分区开关：只提交 4 个分区，不再有 files / agentInstructions / agentPresets
  await runtime.click((entry) => entry.props['aria-label'] === '会话', 'sessions toggle')
  const stateCall = calls.filter((call) => call.path === 'state').pop()
  assert.ok(stateCall, 'section toggle must POST /state')
  assert.deepEqual(stateCall.body, { sections: { plugins: true, settings: true, skills: true, sessions: true } })
  assert.deepEqual(Object.keys(stateCall.body.sections).sort(), ['plugins', 'sessions', 'settings', 'skills'], 'section payload must contain exactly four booleans')
  assert.ok(!('files' in stateCall.body.sections) && !('agentInstructions' in stateCall.body.sections) && !('agentPresets' in stateCall.body.sections), 'section payload must not include files or agent sections')

  // 自动推送开关仍保存到 /schedule
  await runtime.click((entry) => entry.props['aria-label'] === '自动推送', 'auto push toggle')
  const scheduleCall = calls.filter((call) => call.path === 'schedule').pop()
  assert.ok(scheduleCall, 'auto-push toggle must POST /schedule')
  assert.deepEqual(scheduleCall.body, { enabled: true })
})

test('pull conflicts: resolutions, remote-delete never uses remote, undo and RESTORE_CONFLICT force flow', async () => {
  const calls = []
  let restoreAttempt = 0
  const runtime = boot(async (url, init) => {
    const path = String(url).replace('/one-pack/api/', '')
    const method = (init && init.method) || 'GET'
    const body = init && init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, method, body })
    if (path === 'sections') return jsonResponse(200, { ok: true, result: { plugins: true, settings: true, skills: true, sessions: false } })
    if (path === 'status') return jsonResponse(200, { ok: true, result: baseStatus() })
    if (path.startsWith('history?limit=10')) return jsonResponse(200, { ok: true, result: { items: [] } })
    if (path === 'history/remote?limit=20') return jsonResponse(200, { ok: true, result: { versions: [] } })
    if (path === 'sync') {
      if (body && body.phase === 'preview') {
        return jsonResponse(200, { ok: true, result: {
          token: 'tok-1', direction: 'pull', sections: ['skills', 'settings'],
          summary: { totals: { skipped: 0 }, sections: {} },
          warnings: [], items: [{ kind: 'update', path: 'skills/a.md' }],
          pin: { kind: 'commit', commitSha: 'abcdef1234567890abcdef1234567890abcdef12', shortSha: 'abcdef1' },
          baselineRevision: 'rev-7',
          conflicts: [
            { section: 'skills', key: 'a.md', kind: 'both-changed', local: 'changed', remote: 'changed' },
            { section: 'skills', key: 'b.md', kind: 'remote-deleted', local: 'changed', remote: null, remoteDeleted: true },
            { section: 'settings', key: 'my-plugin', kind: 'both-changed', local: 'changed', remote: 'changed', changedPaths: ['override.theme'] },
          ],
          conflictsTotal: 3, conflictsTruncated: false,
          deletions: { items: [{ section: 'skills', key: 'old.md', path: 'old.md', reason: 'remote-deleted' }], count: 1 },
          manual: { missing: [{ entry: 'my-plugin', path: 'override.foo' }], preserved: [{ entry: 'other-plugin', path: 'override.bar' }] },
          skippedBySource: [{ path: 'skills/secret.md', reason: 'secret' }], skippedTotal: 1,
        } })
      }
      return jsonResponse(200, { ok: true, result: {} })
    }
    if (path === 'sync/start') return jsonResponse(200, { ok: true, result: { job: { id: 'job-1' } } })
    if (path.startsWith('sync/job')) return jsonResponse(200, { ok: true, result: { job: { id: 'job-1', status: 'done', result: { commitSha: 'deadbeef1234567890deadbeef1234567890dead', backupId: 'bk-pull-1', rolledBack: false, warnings: [], applied: { restartRequired: false } } } } })
    if (path === 'sync/discard') return jsonResponse(200, { ok: true, result: {} })
    if (path === 'backups/restore') {
      restoreAttempt += 1
      // 使用与 lib/orchestrator.mjs restoreBackup 当前一致的返回形态：dryRun 返回 changes/conflicts，执行返回 restored 数组与 errors。
      if (body && body.dryRun) return jsonResponse(200, { ok: true, result: { dryRun: true, backupId: body.backupId, changes: [{ section: 'skills', path: 'a.md', action: 'restore' }], conflicts: [], needsConfirm: false } })
      if (!body.force) return jsonResponse(409, { ok: false, error: { code: 'RESTORE_CONFLICT', message: 'conflict' } })
      return jsonResponse(200, { ok: true, result: { dryRun: false, backupId: body.backupId, restored: ['skills'], errors: [], warnings: [] } })
    }
    if (path === 'backups?limit=10') return jsonResponse(200, { ok: true, result: { backups: [] } })
    return jsonResponse(200, { ok: true, result: {} })
  })
  await runtime.render({})
  assert.ok(runtime.text().length > 0, 'empty tree')
  const pullBtn = runtime.buttons().find((entry) => entry.props['data-dir'] === 'pull')
  assert.ok(pullBtn, 'pull sync button missing; TEXT=' + runtime.text().slice(0, 700))
  await runtime.click((entry) => entry.props['data-dir'] === 'pull', 'pull sync')
  let text = runtime.text()
  for (const needle of ['全部保留本机', '全部使用远端', '保留本机', '使用远端', 'b.md', 'my-plugin', 'override.theme', '远端已删除，不能选择使用远端', '本机文件不会自动删除', '远端锚点 abcdef1', '基线版本 rev-7', 'my-plugin · override.foo', 'other-plugin · override.bar', 'skills/secret.md', '疑似密钥值', '远端已删除（本机保留）', 'old.md']) {
    assert.ok(text.includes(needle), 'preview dialog should contain ' + needle)
  }
  assert.ok(!text.includes('文件分区') && !text.includes('notes/x.txt'), 'files conflict special case and row must be gone')
  // remote-deleted row 的「使用远端」永远禁用（本机文件不会被远端删除）；其余行可用
  const remoteChoices = runtime.buttons().filter((entry) => entry.text === '使用远端')
  assert.equal(remoteChoices.length, 3, 'three conflicts each expose a remote choice')
  assert.equal(remoteChoices.filter((entry) => entry.props.disabled === true).length, 1, 'only the remote-deleted row is blocked')

  await runtime.click((entry) => entry.text === '全部使用远端', 'all remote')
  await runtime.click((entry) => entry.text.includes('确认拉取'), 'confirm pull')
  const startCall = calls.find((call) => call.path === 'sync/start')
  assert.ok(startCall, 'sync/start must be called')
  // 存在禁止选远端的 remote-deleted 冲突时，不能用 $default=all-remote（后端会整体拒绝）；应显式列出可远端的冲突。
  assert.deepEqual(startCall.body.resolutions, { $default: 'all-local', 'settings:my-plugin': 'remote', 'skills:a.md': 'remote' })

  // 后台任务完成 → 显示备份 ID 与撤销入口
  text = runtime.text()
  assert.ok(text.includes('bk-pull-1'), 'pull result should show backupId')
  assert.ok(text.includes('撤销本次拉取'), 'pull result should offer undo action')
  await runtime.click((entry) => entry.text === '撤销本次拉取', 'undo pull')
  const dryRunCall = calls.filter((call) => call.path === 'backups/restore').pop()
  assert.deepEqual(dryRunCall.body, { backupId: 'bk-pull-1', dryRun: true })
  text = runtime.text()
  assert.ok(text.includes('确认恢复'), 'dryRun preview should lead to confirm dialog')
  assert.ok(text.includes('将恢复 1 项'), 'dryRun changes should yield preview counts')
  await runtime.click((entry) => entry.text === '确认恢复', 'confirm restore')
  const conflictCall = calls.filter((call) => call.path === 'backups/restore').pop()
  assert.deepEqual(conflictCall.body, { backupId: 'bk-pull-1' })
  text = runtime.text()
  assert.ok(text.includes('强制恢复'), 'RESTORE_CONFLICT should offer force restore')
  await runtime.click((entry) => entry.text.includes('强制恢复'), 'force restore')
  const forceCall = calls.filter((call) => call.path === 'backups/restore').pop()
  assert.deepEqual(forceCall.body, { backupId: 'bk-pull-1', force: true })
  assert.ok(runtime.text().includes('已从备份 bk-pull-1 恢复'), 'restore success toast should be shown')
  assert.ok(restoreAttempt >= 3, 'dryRun, confirm and force restore must all hit the API')
})

test('preview stays open for manual/skipped-only pull plans and shows safe details', async () => {
  const calls = []
  const runtime = boot(async (url, init) => {
    const path = String(url).replace('/one-pack/api/', '')
    const method = (init && init.method) || 'GET'
    calls.push({ path, method })
    if (path === 'sections') return jsonResponse(200, { ok: true, result: {} })
    if (path === 'status') return jsonResponse(200, { ok: true, result: baseStatus() })
    if (path.startsWith('history?limit=10')) return jsonResponse(200, { ok: true, result: { items: [] } })
    if (path === 'sync') {
      return jsonResponse(200, { ok: true, result: {
        token: 'tok-manual', direction: 'pull', sourceDeviceId: 'd2', baselineRevision: 'rev-3',
        pin: { kind: 'commit', commitSha: 'abcdef1234567890abcdef1234567890abcdef12', shortSha: 'abcdef1' },
        summary: { sections: {}, totals: { files: 0, skipped: 0 } },
        items: [], warnings: [], conflicts: [], conflictsTotal: 0, conflictsTruncated: false,
        deletions: [], deletionsTotal: 0, deletionsTruncated: false,
        manual: { missing: [{ entry: 'my-plugin', path: 'override.foo' }], preserved: [{ entry: 'other-plugin', path: 'override.bar' }] },
        skippedBySource: [{ path: 'skills/secret.md', reason: 'secret' }], skippedTotal: 1,
      } })
    }
    if (path === 'history/remote?limit=20') return jsonResponse(200, { ok: true, result: { versions: [] } })
    return jsonResponse(200, { ok: true, result: {} })
  })
  await runtime.render({})
  await runtime.click((entry) => entry.props['data-dir'] === 'pull', 'pull sync')
  const text = runtime.text()
  for (const needle of ['需手动处理', 'my-plugin · override.foo', 'other-plugin · override.bar', 'skills/secret.md', '疑似密钥值', 'abcdef1', '基线版本 rev-3']) {
    assert.ok(text.includes(needle), 'manual/skipped preview should contain ' + needle)
  }
  assert.ok(!calls.some((call) => call.path === 'sync/discard'), 'plan with manual/skipped details must not be auto-discarded')
})
test('backup and history rows link by backupId and commit sha, highlight together on click', async () => {
  const pushSha = '38d9ff0a1234567890abcdef1234567890abcdef'
  const legacySha = 'a1b2c3d4567890abcdef1234567890abcdef1234'
  const pullSha = '9999aaa1234567890abcdef1234567890abcdef1'
  const backups = [
    { id: 'bk-push-1', createdAt: '2026-01-02T00:00:00.000Z', reason: 'push', label: 'push DEV 38d9ff0a', device: { id: 'd1', name: 'DEV' }, ok: true, files: 4, bytes: 80, hasSettings: true, hasPlugins: true, schema: 1, result: { direction: 'push', ok: true, commitSha: pushSha } },
    { id: 'bk-push-legacy', createdAt: '2026-01-01T00:00:00.000Z', reason: 'push', label: 'push DEV a1b2c3d4', device: { id: 'd1', name: 'DEV' }, ok: true, files: 2, bytes: 40, schema: 1 },
    { id: 'bk-pull-1', createdAt: '2026-01-01T00:00:00.000Z', reason: 'pre-pull', label: 'pull OLD 9999aaa1', device: { id: 'd1', name: 'DEV' }, ok: true, files: 3, bytes: 50, schema: 1, result: { direction: 'pull', ok: true, commitSha: pullSha } },
    { id: 'bk-manual', createdAt: '2025-12-30T00:00:00.000Z', reason: 'manual', label: 'manual note', device: { id: 'd1', name: 'DEV' }, ok: true, files: 1, bytes: 10, schema: 1 },
  ]
  const historyItems = [
    { at: '2026-01-02T00:01:00.000Z', direction: 'push', ok: true, commitSha: pushSha, backupId: 'bk-push-1', sections: ['skills'], warnings: [
      { code: 'WARNING', message: '已跳过不在同步范围内的插件 —— local-only：本机路径安装' },
      { code: 'WARNING', message: '已跳过 2 个已归档会话（归档会话不同步）' },
      { code: 'WARNING', message: '推送已成功，但本机基线写入失败：disk full' },
    ] },
    // 旧历史缺 backupId：仅靠 commitSha 短 sha 兜底匹配旧备份 label。
    { at: '2026-01-01T00:02:00.000Z', direction: 'push', ok: true, commitSha: legacySha, sections: ['settings'], warnings: [] },
    { at: '2026-01-01T00:01:00.000Z', direction: 'pull', ok: true, commitSha: pullSha, backupId: 'bk-pull-1', sections: ['skills'], warnings: [] },
  ]
  const runtime = boot(async (url) => {
    const path = String(url).replace('/one-pack/api/', '')
    if (path === 'sections') return jsonResponse(200, { ok: true, result: { plugins: true, settings: true, skills: true, sessions: true } })
    if (path === 'status') return jsonResponse(200, { ok: true, result: baseStatus({ backups: backups }) })
    if (path.startsWith('history?limit=10')) return jsonResponse(200, { ok: true, result: { items: historyItems } })
    return jsonResponse(200, { ok: true, result: {} })
  })
  await runtime.render({})

  // 纯 helper 可测：字段解析、旧数据兜底与 pull 不按 sha 反向配对。
  const helpers = runtime.module.linkHelpers
  assert.equal(helpers.backupCommitSha({ result: { commitSha: pushSha } }), pushSha)
  assert.equal(helpers.backupCommitSha({ label: 'push DEV 38d9ff0a' }), '38d9ff0a')
  assert.equal(helpers.backupDirection({ label: 'push DEV 38d9ff0a' }), 'push')
  assert.equal(helpers.backupDirection({ label: 'pull OLD 9999aaa1', reason: 'pre-pull' }), 'pull')
  assert.equal(helpers.backupDirection({ reason: 'manual' }), '')
  assert.equal(helpers.findBackupForHistory({ direction: 'push', commitSha: legacySha }, backups).id, 'bk-push-legacy')
  assert.equal(helpers.findBackupForHistory({ direction: 'pull', commitSha: pullSha }, backups), null)
  assert.equal(helpers.findHistoryForBackup({ id: 'bk-push-legacy', label: 'push DEV a1b2c3d4' }, historyItems).commitSha, legacySha)
  assert.equal(helpers.findHistoryForBackup({ id: 'bk-manual', reason: 'manual' }, historyItems), null)

  const rowSets = () => {
    const all = runtime.nodes()
    return {
      hist: all.filter((node) => node.className === 'op-hist-row'),
      backups: all.filter((node) => node.className === 'op-backup-row'),
    }
  }
  const findRow = (list, needle) => list.find((node) => textOf(node).includes(needle))
  const buttonsIn = (node) => {
    const found = []
    collectNodes(node.children, found)
    return found.filter((child) => child.type === 'button')
  }
  const linkButton = (node, needle) => buttonsIn(node).find((btn) => textOf(btn).includes(needle))
  let rows = rowSets()
  const hist1 = findRow(rows.hist, '提交 38d9ff0a')
  const back1 = findRow(rows.backups, 'bk-push-1')
  assert.ok(hist1 && back1, 'paired push history and backup rows must render')
  assert.ok(textOf(hist1).includes('推送成功'), 'history row must merge direction and result into one status chip')
  assert.ok(textOf(hist1).includes('已生成备份'), 'history row must show 已生成备份 link chip')
  assert.ok(textOf(back1).includes('来自推送 38d9ff0a'), 'backup row must show 来自推送 <short sha> link chip')
  assert.equal(textOf(back1).includes('正常'), false, 'normal backup must not spend a chip on 正常; the dot carries status')
  assert.ok(!textOf(back1).includes('push DEV 38d9ff0a'), 'paired push backup must not duplicate its raw label')
  assert.equal(hist1.props['data-paired'], '1')
  assert.equal(back1.props['data-paired'], '1')
  assert.notEqual(hist1.props['data-linked'], '1')
  assert.notEqual(back1.props['data-linked'], '1')
  assert.equal(linkButton(hist1, '已生成备份').props['aria-pressed'], 'false')
  assert.equal(linkButton(back1, '来自推送').props['aria-pressed'], 'false')

  // 旧历史（无 backupId）仅靠 commitSha 短 sha 兜底配对。
  const histLegacy = findRow(rows.hist, '提交 a1b2c3d4')
  const backLegacy = findRow(rows.backups, 'bk-push-legacy')
  assert.ok(histLegacy && backLegacy, 'legacy push history must pair with legacy backup by short sha')
  assert.ok(textOf(histLegacy).includes('已生成备份'), 'legacy history row must show link chip')
  assert.ok(textOf(backLegacy).includes('来自推送 a1b2c3d4'), 'legacy backup row must show 来自推送 <8-char sha>')
  assert.equal(histLegacy.props['data-paired'], '1')
  assert.equal(backLegacy.props['data-paired'], '1')

  // pull 配对显示「来自拉取」并保留原 label；未关联的手动备份不显示关联 chip。
  const backPull = findRow(rows.backups, 'bk-pull-1')
  assert.ok(textOf(backPull).includes('来自拉取'), 'pull backup row must show 来自拉取')
  assert.ok(textOf(backPull).includes('pull OLD 9999aaa1'), 'pull backup must keep its raw label')
  assert.equal(backPull.props['data-paired'], '1')
  const backManual = findRow(rows.backups, 'bk-manual')
  assert.ok(!textOf(backManual).includes('来自推送') && !textOf(backManual).includes('来自拉取') && !textOf(backManual).includes('关联历史'), 'unpaired backup must not show a history link chip')
  assert.ok(textOf(backManual).includes('manual note'), 'unpaired backup must keep its label')
  assert.notEqual(backManual.props['data-paired'], '1')

  // 点击历史行 chip → 历史与备份同时高亮，其他配对行不跟着亮。
  linkButton(hist1, '已生成备份').props.onClick({ preventDefault() {}, stopPropagation() {} })
  await runtime.settle()
  rows = rowSets()
  let histLinked = findRow(rows.hist, '提交 38d9ff0a')
  let backLinked = findRow(rows.backups, 'bk-push-1')
  assert.equal(histLinked.props['data-linked'], '1')
  assert.equal(backLinked.props['data-linked'], '1')
  assert.equal(linkButton(histLinked, '已生成备份').props['aria-pressed'], 'true')
  assert.equal(linkButton(backLinked, '来自推送').props['aria-pressed'], 'true')
  assert.notEqual(findRow(rows.hist, '提交 a1b2c3d4').props['data-linked'], '1')
  assert.notEqual(findRow(rows.backups, 'bk-push-legacy').props['data-linked'], '1')

  // 再次点击同一 chip → 取消联动。
  linkButton(histLinked, '已生成备份').props.onClick({ preventDefault() {}, stopPropagation() {} })
  await runtime.settle()
  rows = rowSets()
  histLinked = findRow(rows.hist, '提交 38d9ff0a')
  backLinked = findRow(rows.backups, 'bk-push-1')
  assert.notEqual(histLinked.props['data-linked'], '1')
  assert.notEqual(backLinked.props['data-linked'], '1')
  assert.equal(linkButton(histLinked, '已生成备份').props['aria-pressed'], 'false')

  // 点击备份行 chip 也能联动，再点一次取消。
  linkButton(backLinked, '来自推送').props.onClick({ preventDefault() {}, stopPropagation() {} })
  await runtime.settle()
  rows = rowSets()
  assert.equal(findRow(rows.hist, '提交 38d9ff0a').props['data-linked'], '1')
  assert.equal(findRow(rows.backups, 'bk-push-1').props['data-linked'], '1')
  linkButton(findRow(rows.backups, 'bk-push-1'), '来自推送').props.onClick({ preventDefault() {}, stopPropagation() {} })
  await runtime.settle()
  rows = rowSets()
  assert.notEqual(findRow(rows.hist, '提交 38d9ff0a').props['data-linked'], '1')
  assert.notEqual(findRow(rows.backups, 'bk-push-1').props['data-linked'], '1')

  // 推送专属 warning（跳过本机路径插件 / 已归档会话）不进入最近历史；其他 warning 仍可展开。
  const warnHist = findRow(rowSets().hist, '提交 38d9ff0a')
  assert.equal(textOf(warnHist).includes('已跳过'), false)
  assert.ok(textOf(warnHist).includes('1 条警告'), '历史行只统计保留下来的 warning')
  const warnBtn = linkButton(warnHist, '1 条警告')
  assert.ok(warnBtn, '保留下来的 warning 仍应有可展开 chip')
  warnBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
  await runtime.settle()
  const warnExpanded = findRow(rowSets().hist, '提交 38d9ff0a')
  assert.ok(textOf(warnExpanded).includes('推送已成功，但本机基线写入失败'), '展开后应显示其他 warning')
  assert.equal(textOf(warnExpanded).includes('已跳过'), false, '展开后也不应出现两类推送专属 warning')

  // 成对行不再默认铺底色：只有悬停或点击某一对时才同时高亮，其他配对行保持普通样式。
  rows = rowSets()
  const histHover = findRow(rows.hist, '提交 38d9ff0a')
  assert.notEqual(histHover.props['data-hover-linked'], '1')
  histHover.props.onMouseEnter()
  await runtime.settle()
  rows = rowSets()
  assert.equal(findRow(rows.hist, '提交 38d9ff0a').props['data-hover-linked'], '1', '悬停历史行时该历史行高亮')
  assert.equal(findRow(rows.backups, 'bk-push-1').props['data-hover-linked'], '1', '悬停历史行时对应备份行一起高亮')
  assert.notEqual(findRow(rows.hist, '提交 a1b2c3d4').props['data-hover-linked'], '1', '其他配对行不应跟着亮')
  assert.notEqual(findRow(rows.backups, 'bk-push-legacy').props['data-hover-linked'], '1', '其他配对备份不应跟着亮')
  findRow(rows.hist, '提交 38d9ff0a').props.onMouseLeave()
  await runtime.settle()
  rows = rowSets()
  assert.notEqual(findRow(rows.hist, '提交 38d9ff0a').props['data-hover-linked'], '1')
  assert.notEqual(findRow(rows.backups, 'bk-push-1').props['data-hover-linked'], '1')
})
