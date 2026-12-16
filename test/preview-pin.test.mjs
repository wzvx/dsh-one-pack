// 预览 pin 与执行期二次校验：远端 commit / 本机基线 / 镜像删除开关变化都必须要求重新预览。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SyncEngine, SECTION_MODULES } from '../lib/orchestrator.mjs'

const DEVICE = { id: 'dev-pin', name: 'Pin', platform: 'win32' }

function makeState(over = {}) {
  return {
    schema: 2,
    device: DEVICE,
    repo: 'octo/pin-test',
    branch: 'main',
    sections: { plugins: false, settings: true, skills: false, sessions: false },
    mirrorDelete: { skills: false, files: false },
    schedule: { enabled: false, time: '18:00', direction: 'push' },
    lastSync: null,
    remote: { commitSha: 'c1', at: '2026-01-01T00:00:00.000Z' },
    ...over,
  }
}

function makeStore(state) {
  let current = state
  return {
    read: () => current,
    update(fn) {
      const next = fn(current)
      if (next) current = next
      return current
    },
    addHistory: () => {},
  }
}

function makeCloud({ commitSha = 'c1', manifest = null } = {}) {
  let currentSha = commitSha
  const index = {
    schema: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    devices: {
      [DEVICE.id]: {
        name: DEVICE.name,
        platform: DEVICE.platform,
        updatedAt: '2026-01-01T00:00:00.000Z',
        manifest: `devices/${DEVICE.id}/one-pack.json`,
      },
    },
  }
  const json = new Map([
    ['one-pack.json', index],
    [`devices/${DEVICE.id}/one-pack.json`, manifest ?? { schema: 2, device: { id: DEVICE.id, name: DEVICE.name }, files: {} }],
  ])
  return {
    advance(sha) { currentSha = sha },
    async state() {
      const files = new Map()
      for (const path of json.keys()) files.set(path, { path, sha: 'blob-' + currentSha + '-' + path, size: 1 })
      return { empty: false, commitSha: currentSha, treeSha: 'tree-' + currentSha, files }
    },
    async readJson(path) {
      return json.get(path) ?? null
    },
  }
}

const svc = { credentials: { async resolve() { return { value: 'tok' } } } }

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'one-pack-pin-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

function setup(t, { state = makeState(), cloud } = {}) {
  withHome(t)
  const store = makeStore(state)
  const engine = new SyncEngine({ store, svc, cloudFactory: () => cloud })
  return { store, engine, cloud }
}

function stubSettings(overrides = {}) {
  const real = SECTION_MODULES.get('settings')
  const calls = []
  SECTION_MODULES.set('settings', {
    name: 'settings',
    defaultEnabled: true,
    async export() {
      return {
        files: [{ path: 'settings/config.json', content: JSON.stringify({ entries: {} }) }],
        warnings: [],
        summary: {},
      }
    },
    async planPull() {
      calls.push('planPull')
      return { actions: [], summary: {}, warnings: [], conflicts: [], deletions: [], context: {}, baseline: { complete: true, entries: {} }, ...overrides.plan }
    },
    async applyPull() {
      calls.push('applyPull')
      return { applied: {}, warnings: [], restartRequired: false, ...overrides.apply }
    },
  })
  return {
    calls,
    restore() {
      if (real) SECTION_MODULES.set('settings', real)
    },
  }
}

test('pull 预览固定 commit 与基线 revision；远端推进后执行返回 PREVIEW_STALE', async (t) => {
  const cloud = makeCloud()
  const stub = stubSettings()
  t.after(() => stub.restore())
  const { engine } = setup(t, { cloud })

  const preview = await engine.preview('pull', { sections: ['settings'] })
  assert.equal(preview.pin.kind, 'commit')
  assert.equal(preview.pin.commitSha, 'c1')
  assert.equal(preview.baselineRevision, 0)
  const callsAfterPreview = stub.calls.length

  cloud.advance('c2')
  await assert.rejects(
    () => engine.execute('pull', { token: preview.token }),
    (err) => err.code === 'PREVIEW_STALE',
    '远端 commit 与预览 pin 不一致必须拒绝',
  )
  assert.equal(stub.calls.length, callsAfterPreview, '过期计划不能再进入执行期 plan 阶段')
})

test('pull 预览后本机基线 revision 变化 → PREVIEW_STALE', async (t) => {
  const cloud = makeCloud()
  const stub = stubSettings()
  t.after(() => stub.restore())
  const { engine } = setup(t, { cloud })

  const preview = await engine.preview('pull', { sections: ['settings'] })
  const callsAfterPreview = stub.calls.length
  engine.baselines.update((current) => ({ ...current, revision: (current.revision ?? 0) + 1 }))
  await assert.rejects(
    () => engine.execute('pull', { token: preview.token }),
    (err) => err.code === 'PREVIEW_STALE',
  )
  assert.equal(stub.calls.length, callsAfterPreview)
})


test('push 预览固定 base commit；远端推进后执行返回 REMOTE_CHANGED', async (t) => {
  const cloud = makeCloud({ commitSha: 'base-1' })
  const stub = stubSettings()
  t.after(() => stub.restore())
  const { engine } = setup(t, { cloud })

  const preview = await engine.preview('push', { sections: ['settings'] })
  assert.equal(preview.pin.kind, 'base')
  assert.equal(preview.pin.commitSha, 'base-1')
  cloud.advance('base-2')
  await assert.rejects(
    () => engine.execute('push', { token: preview.token }),
    (err) => err.code === 'REMOTE_CHANGED',
    '远端推进后不能在旧 base 上推送',
  )
})

test('预览 token 一次性：过期/已用后再次执行返回 PREVIEW_EXPIRED', async (t) => {
  const cloud = makeCloud()
  const stub = stubSettings()
  t.after(() => stub.restore())
  const { engine } = setup(t, { cloud })

  const preview = await engine.preview('pull', { sections: ['settings'] })
  engine.discardPreview(preview.token)
  await assert.rejects(
    () => engine.execute('pull', { token: preview.token }),
    (err) => err.code === 'PREVIEW_EXPIRED',
  )
})
