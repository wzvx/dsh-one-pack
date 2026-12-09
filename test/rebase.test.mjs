// P1-8 跨机 home 重定基：清单里的 sourceHome 换成本机 home 后再落会话/文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { planPull, INDEX_PATH } from '../lib/sessions.mjs'
import { rebaseCwd } from '../lib/sections/files.mjs'
import { projectKey } from '../lib/vendor/projectkey.mjs'
import { resetProjectDirCache } from '../lib/vendor/sessiondir.mjs'

const OLD_HOME = '/home/olduser'

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}

function sessionBuf(id, cwd) {
  const header = JSON.stringify({ type: 'session', id, version: 4, cwd, createdAt: '2026-01-01T00:00:00.000Z' })
  const row = JSON.stringify({ type: 'message', at: '2026-01-01T00:00:01.000Z', data: { text: 'hi' } })
  return Buffer.concat([frame(header + '\n'), frame(row + '\n')])
}

function makeRemote({ json = {}, files = {} } = {}) {
  const jsonPaths = new Map(Object.entries(json))
  const buffers = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(String(v))]))
  return {
    snapshot: null,
    async readJson(relPath) {
      const value = jsonPaths.get(relPath)
      if (value === undefined) return null
      return typeof value === 'string' ? JSON.parse(value) : value
    },
    async readText() { return null },
    async readFile(relPath) { return buffers.get(relPath) ?? null },
  }
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('rebaseCwd：前缀命中才换，返回结果保留原始子路径', () => {
  const local = 'C:\\Users\\newuser'
  assert.equal(
    rebaseCwd('C:\\Users\\olduser\\work\\api', 'C:\\Users\\olduser', local),
    join('C:\\Users\\newuser', '\\work\\api'),
  )
  assert.equal(rebaseCwd('/home/olduser/work', '/home/olduser', '/home/new'), join('/home/new', 'work'))
  assert.equal(rebaseCwd('/home/other/work', '/home/olduser', '/home/new'), null, '前缀不匹配不映射')
  assert.equal(rebaseCwd('work/api', '/home/olduser', '/home/new'), null, '相对路径不映射')
  assert.equal(rebaseCwd('/home/x/work', '/home/x', '/home/x'), null, '同机不映射')
  assert.equal(rebaseCwd('', OLD_HOME, '/home/new'), null)
})

test('sessions planPull：导出机目录不存在时按本机 home 重定基找回工作区', async (t) => {
  const home = tempDir(t, 'one-pack-reb-home-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    resetProjectDirCache()
  })
  resetProjectDirCache()

  const local = tempDir(t, 'one-pack-reb-local-')
  const target = join(local, 'work', 'api')
  mkdirSync(target, { recursive: true })
  const decoy = tempDir(t, 'one-pack-reb-decoy-')

  const originalCwd = OLD_HOME + '/work/api'
  const project = projectKey(originalCwd)
  const remote = makeRemote({
    json: {
      [INDEX_PATH]: {
        schema: 1,
        sourceHome: OLD_HOME,
        projects: { [project]: { originalCwd, title: 'api' } },
        sessions: { s1: { project, title: '会话一', bodySha: 'b'.repeat(64) } },
      },
    },
    files: { [`sessions/${project}/s1.jsonl.zstd`]: sessionBuf('s1', originalCwd) },
  })

  const ctx = {
    state: { device: { id: 'd', name: 'N', platform: 'win32' } },
    // 本机 home 注入成临时目录，避免测试往真实用户目录写
    localHome: local,
    svc: { workspaceRegistry: { list: () => [{ path: decoy, title: '别的目录' }] } },
  }
  const plan = await planPull(ctx, remote)
  assert.equal(plan.summary.write, 1, '应计划写入一个会话')
  assert.equal(plan.context.items[0].targetCwd, target, '要落到重定基后的目录，而不是随便挑的工作区')
  assert.ok(plan.warnings.some((w) => w.includes('重定基')), '要说明发生了什么')
})

test('sessions planPull：本机 home 里没有对应目录时保持原有回退行为', async (t) => {
  const home = tempDir(t, 'one-pack-reb-home-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    resetProjectDirCache()
  })
  resetProjectDirCache()
  const decoy = tempDir(t, 'one-pack-reb-decoy-')
  const originalCwd = join(homedir(), 'definitely-not-here-xyz', 'work')
  const project = projectKey(originalCwd)
  const remote = makeRemote({
    json: {
      [INDEX_PATH]: {
        schema: 1,
        sourceHome: homedir(),
        projects: { [project]: { originalCwd, title: 'work' } },
        sessions: { s2: { project, title: '会话二', bodySha: 'c'.repeat(64) } },
      },
    },
    files: { [`sessions/${project}/s2.jsonl.zstd`]: sessionBuf('s2', originalCwd) },
  })
  const plan = await planPull(
    { state: { device: { id: 'd', name: 'N', platform: 'win32' } }, svc: { workspaceRegistry: { list: () => [{ path: decoy, title: 'w' }] } } },
    remote,
  )
  assert.equal(plan.summary.write, 1)
  assert.equal(plan.context.items[0].targetCwd, decoy, '无重定基命中时仍回退到可用工作区')
})
