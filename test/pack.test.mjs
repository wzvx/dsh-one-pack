// 发布包内容：零依赖、新模块都随 lib/ 进入 tarball、版本 0.7.0、测试与临时文件不打包。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('package.json：版本 0.7.0、零第三方依赖、files 覆盖实现与文档', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-one-pack')
  assert.equal(pkg.version, '0.7.0')
  assert.equal(pkg.dependencies, undefined, '保持零依赖')
  assert.equal(pkg.devDependencies, undefined, '保持零开发依赖')
  for (const needed of ['index.js', 'client.js', 'lib/', 'locale/*.json', 'icon.svg', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']) {
    assert.ok(pkg.files.includes(needed), `files[] 必须包含 ${needed}`)
  }
  assert.equal(pkg.exports['./client'], './client.js')
})

test('npm pack --dry-run 包含新模块/文档，不包含测试与临时文件', () => {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    shell: process.platform === 'win32',
  })
  assert.equal(result.status, 0, `npm pack 失败：${result.stderr || result.stdout}`)
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    const start = result.stdout.indexOf('[')
    parsed = JSON.parse(result.stdout.slice(start))
  }
  const info = Array.isArray(parsed) ? parsed[0] : parsed
  assert.ok(info && Array.isArray(info.files), '解析 pack 文件清单失败')
  const paths = info.files.map((file) => file.path)
  const required = [
    'index.js',
    'client.js',
    'lib/orchestrator.mjs',
    'lib/state.mjs',
    'lib/backups.mjs',
    'lib/baseline.mjs',
    'lib/rollback.mjs',
    'lib/sections/skills.mjs',
    'lib/sections/settings.mjs',
    'lib/sections/plugins.mjs',
    'lib/sessions.mjs',
    'locale/zh.json',
    'locale/en.json',
    'README.md',
    'CHANGELOG.md',
  ]
  for (const path of required) {
    assert.ok(paths.includes(path), `pack 缺少 ${path}`)
  }
  assert.equal(paths.includes('lib/sections/files.mjs'), false, '工作区文件分区已移除，不应再打包')
  for (const removed of ['lib/sections/agent-instructions.mjs', 'lib/sections/agent-presets.mjs', 'lib/sections/filetree.mjs']) {
    assert.equal(paths.includes(removed), false, `已移除的代理分区模块不应再打包：${removed}`)
  }
  assert.ok(paths.some((path) => path.startsWith('lib/vendor/')), 'vendored 代码随包发布')
  for (const path of paths) {
    assert.equal(path.startsWith('test/'), false, `测试文件不应打包：${path}`)
    assert.equal(path.startsWith('node_modules/'), false)
    assert.equal(path.includes('.ptc-repl-'), false)
    assert.equal(path.startsWith('dbg-'), false)
  }
  assert.equal(info.version, '0.7.0')
})
