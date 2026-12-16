// Static packaging / contract checks for dsh-one-pack.
// Runs without installing the plugin and without network access.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const json = (rel) => JSON.parse(read(rel))

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

test('package.json declares a complete DSH plugin', () => {
  const pkg = json('package.json')
  assert.equal(pkg.name, 'dsh-one-pack')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.private, undefined, 'must not be private:true')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.match(pkg.engines.node, />=22/)
  assert.match(pkg.engines.dsh, />=/)
  assert.equal(pkg.publishConfig?.access, 'public')

  // exports must point at real files
  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    const file = typeof target === 'string' ? target : target?.import ?? target?.default
    if (key.includes('*')) continue
    assert.ok(file && existsSync(join(ROOT, file)), `exports["${key}"] -> ${file} missing`)
  }
  assert.ok(existsSync(join(ROOT, 'client.js')), 'client.js must ship')
  for (const needed of ['index.js', 'client.js', 'lib/', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']) {
    assert.ok(pkg.files.includes(needed), `files[] must include ${needed}`)
  }
})

test('cordis.patch.yml inserts the plugin entry', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /^- insert:/m)
  assert.match(patch, /id:\s*one-pack/)
  assert.match(patch, /name:\s*['"]?dsh-one-pack['"]?/)
})

test('host side only uses Node built-ins and self modules', () => {
  const pkg = json('package.json')
  assert.equal(pkg.dependencies, undefined, 'no runtime dependencies')
  const hostFiles = ['index.js', ...walk(join(ROOT, 'lib')).map((f) => f.slice(ROOT.length + 1))]
  for (const rel of hostFiles) {
    const src = read(rel)
    for (const m of src.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1]
      if (spec.startsWith('.') || spec.startsWith('node:')) continue
      assert.fail(`${rel} imports bare module "${spec}" (Node built-ins only)`)
    }
  }
})

test('all JS and MJS files parse', () => {
  const files = walk(ROOT).filter((f) => /\.(mjs|js)$/.test(f))
  assert.ok(files.length >= 8)
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    assert.equal(res.status, 0, `${file}\n${res.stderr}`)
  }
})

test('index.js exports the cordis plugin surface', () => {
  const src = read('index.js')
  assert.match(src, /export function apply\s*\(/)
  assert.match(src, /export const inject\s*=\s*\[/)
  for (const svc of ['webServer', 'credentials', 'workspaceRegistry', 'tools']) {
    assert.ok(src.includes(`'${svc}'`), `inject must request ${svc}`)
  }
  for (const route of ['/one-pack/api', 'one_pack_status', 'one_pack_sync', 'one_pack_setup']) {
    assert.ok(src.includes(route), `index.js must expose ${route}`)
  }
  assert.match(src, /requestRejection/, 'HTTP routes must authenticate')
})

test('client half registers sidebar entry and main panel', () => {
  const src = read('client.js')
  assert.match(src, /__ModuleLoader__\.load\(/)
  assert.match(src, /id:\s*['"]dsh-one-pack['"]/)
  assert.match(src, /sidebar\.panellist/)
  assert.match(src, /name:\s*['"]main['"]/)
  assert.ok(src.includes("require('react')"), 'client must only require react')
  for (const m of src.matchAll(/require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    assert.ok(m[1] === 'react' || m[1].startsWith('.') || m[1].startsWith('node:'), `client requires unexpected module "${m[1]}"`)
  }
  assert.ok(src.includes('/one-pack/api/'), 'client must call the plugin HTTP API')
  assert.ok(!/document\.body/.test(src), 'client must not touch document.body')
  assert.ok(!/<iframe/i.test(src), 'client must not use iframes')
  // HMR safety: the loader invalidates the factory and re-executes the bundle at
  // a new revision URL. A page-level "already loaded" flag would swallow that
  // re-execution ("loaded without registering") and the live page drops the
  // panel; only the duplicate-registration error itself may be tolerated.
  assert.ok(
    !src.includes('__DSH_ONE_PACK_CLIENT_LOADED__'),
    'client must not use a page-level load flag (breaks HMR re-registration)',
  )
  assert.match(src, /duplicate factory registration/i, 'client must tolerate a duplicate-registration error only')
  // Render safety: the host sends warnings as {code, message} objects, and
  // handing an object to createElement throws "Objects are not valid as a
  // React child", which unmounts the entire panel. Render message text only.
  assert.match(src, /warn\.message/, 'client must render warning messages, not warning objects')
  assert.ok(!/warnings\.map\(\(text,/.test(src), 'client must not pass warning objects as React children')
  assert.ok(src.includes('class PanelBoundary'), 'client must keep a panel-level error boundary')
})

test('locale metadata and icon are present', () => {
  for (const lang of ['zh', 'en']) {
    const doc = json(`locale/${lang}.json`)
    assert.equal(doc.meta.title, 'One Pack')
    assert.ok(doc.meta.description.length > 0)
  }
  const svg = read('icon.svg')
  assert.match(svg, /<svg[\s>]/)
  assert.match(svg, /viewBox="0 0 24 24"/)
})

test('required libraries are present', () => {
  const required = [
    'lib/paths.mjs',
    'lib/util.mjs',
    'lib/state.mjs',
    'lib/orchestrator.mjs',
    'lib/cloud.mjs',
    'lib/sessions.mjs',
    'lib/backups.mjs',
    'lib/baseline.mjs',
    'lib/rollback.mjs',
    'lib/sections/plugins.mjs',
    'lib/sections/settings.mjs',
    'lib/sections/skills.mjs',
    'lib/vendor/github.mjs',
    'lib/vendor/guard.mjs',
    'lib/vendor/folders.mjs',
    'lib/vendor/projectkey.mjs',
    'lib/vendor/zstdframe.mjs',
    'lib/vendor/sessionlog.mjs',
    'lib/vendor/localsessions.mjs',
    'lib/vendor/attachments.mjs',
    'lib/vendor/sessiondir.mjs'
  ]
  for (const rel of required) {
    assert.ok(existsSync(join(ROOT, rel)), `${rel} missing`)
    assert.ok(statSync(join(ROOT, rel)).size > 0, `${rel} empty`)
  }
  for (const removed of [
    'lib/sections/files.mjs',
    'lib/sections/filetree.mjs',
    'lib/sections/agent-instructions.mjs',
    'lib/sections/agent-presets.mjs',
    'test/new-sections.test.mjs',
  ]) {
    assert.equal(existsSync(join(ROOT, removed)), false, `已移除模块/测试不应存在：${removed}`)
  }
})

test('vendored files carry the MIT attribution', () => {
  const notice = read('NOTICE')
  for (const file of readdirSync(join(ROOT, 'lib/vendor'))) {
    assert.ok(notice.includes(`lib/vendor/${file}`), `NOTICE must list ${file}`)
    assert.match(read(`lib/vendor/${file}`), /MIT/i, `${file} must carry a license header`)
  }
})

test('pull source dropdown merges the local device; subtitle sells the multi-device story', () => {
  const src = read('client.js')
  // zh 字典、en 字典与实际使用都要出现，缺一不可
  const hits = src.split('pullSourceSelfNamed').length - 1
  assert.ok(hits >= 3, `pullSourceSelfNamed must exist in ZH dict, EN dict and be rendered (got ${hits})`)
  // 多设备亮点只由副标题承载；同步列不再另加提示行（会把左列分区拉散）
  assert.ok(src.includes('每台设备独立备份，换机可任选来源一键还原'), 'zh subtitle must carry the multi-device story')
  assert.ok(src.includes('every device keeps its own backup, restore from any source'), 'en subtitle must carry the multi-device story')
  assert.ok(!src.includes('multiDeviceHint'), 'sync-column hint must stay removed; subtitle alone sells multi-device')
  // 设备列表必须剔除本机条目，避免「本设备」与本机设备名两行重复
  assert.match(src, /device\.id !== selfId/, 'pull source options must filter out the local device')
  assert.match(src, /preview\.sourceDeviceId !== selfId/, 'select value must normalize the resolved local device id back to self')
  assert.match(src, /selfDevice: data && data\.device/, 'PreviewDialog must receive the local device from status')
  // 0.6.0：按历史版本恢复的选择器（zh/en 字典 + 渲染 + runPreview 传 ref）缺一不可
  assert.ok(src.split('pullVersionLabel').length - 1 >= 3, 'pullVersionLabel must exist in both dicts and be rendered')
  assert.match(src, /async function runPreview\(direction, sourceDevice, ref\)/, 'runPreview must accept a ref argument')
  assert.match(src, /api\('history\/remote\?limit=20'/, 'pull preview must load remote backup revisions')
})

test('pull preview never offers the force-overwrite option', () => {
  const src = read('client.js')
  // 强制覆盖只服务于 push（远端比上次同步新、大删除护栏）；拉取本来不做强制覆盖，
  // 所以拉取对话框里不能再出现「强制执行」勾选项，也不能把 force 发给服务端。
  assert.match(src, /const showForce = isPush && \(/, 'force checkbox must be push-only')
  assert.match(src, /if \(force && direction === 'push'\) body\.force = true/, 'pull must never send force')
  assert.match(src, /if \(code === 'REMOTE_AHEAD' && direction === 'push'\)/, 'REMOTE_AHEAD recovery must be push-only')
})
