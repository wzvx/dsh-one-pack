// 删除语义：远端删除永远不会删除本机文件，仅提示并保留；需要删除时由用户手动操作。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeFilePlan } from '../lib/baseline.mjs'
import { SyncEngine } from '../lib/orchestrator.mjs'
import { sha256 } from '../lib/util.mjs'

const hash = (text) => sha256(Buffer.from(text))

test('computeFilePlan：远端删除永远保留本机，不产生删除动作（旧 mirrorDelete:true 也无效）', () => {
  const base = { 'old.txt': { remoteSha: hash('old'), localSha: hash('old') } }
  const remote = {}
  const local = { 'old.txt': hash('old') }
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: base,
    remoteItems: remote,
    localItems: local,
    mirrorDelete: true,
    resolutions: { 'skills:old.txt': 'remote' },
  })
  assert.deepEqual(plan.actions, [])
  assert.equal(plan.deletions.length, 1)
  assert.equal(plan.deletions[0].reason, 'remote-deleted')
  assert.equal(plan.deletions[0].applied, false)
  assert.equal(plan.deletions[0].conflict, false)
  assert.equal(plan.deletions[0].localSha, hash('old'), '本机文件指纹保留，便于展示')
  assert.ok(plan.notices.some((item) => item.code === 'REMOTE_DELETED'))
  assert.equal(plan.nextBaselineItems['old.txt'].remoteDeleted, true)
  assert.equal(plan.nextBaselineItems['old.txt'].localSha, hash('old'))
})

test('computeFilePlan：远端删除且本机也改过 → 仍保留本机，不产生冲突或删除', () => {
  const base = { 'a.txt': { remoteSha: hash('old'), localSha: hash('old') } }
  const remote = {}
  const local = { 'a.txt': hash('local-edit') }
  for (const resolutions of [undefined, { 'skills:a.txt': 'remote' }, 'all-remote']) {
    const plan = computeFilePlan({
      section: 'skills',
      baselineItems: base,
      remoteItems: remote,
      localItems: local,
      mirrorDelete: true,
      resolutions,
    })
    assert.deepEqual(plan.actions, [], '不能因为选远端就删除本机')
    assert.deepEqual(plan.conflicts, [], '远端删除不再与本地修改构成冲突')
    assert.equal(plan.deletions.length, 1)
    assert.equal(plan.deletions[0].applied, false)
    assert.equal(plan.deletions[0].conflict, false)
    assert.equal(plan.nextBaselineItems['a.txt'].remoteDeleted, true)
  }
})

test('computeFilePlan：本机独有且无基线的文件永远不会被删除', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: {},
    remoteItems: {},
    localItems: { 'local-only.txt': hash('mine') },
    mirrorDelete: true,
  })
  assert.deepEqual(plan.actions, [])
  assert.deepEqual(plan.deletions, [])
  assert.equal(plan.nextBaselineItems['local-only.txt'], undefined)
})

test('validateResolutions：非法值/未知键被拒绝；任何远端删除都不能选远端', () => {
  const engine = new SyncEngine({ store: { read: () => ({}), update: () => ({}) }, svc: {} })
  const conflicts = [
    { section: 'skills', key: 'a.txt', reason: 'remote-deleted' },
    { section: 'settings', key: 'e1', reason: 'both-changed' },
  ]
  const bad = (resolutions) => () => engine.validateResolutions(resolutions, conflicts)

  assert.doesNotThrow(bad(undefined))
  assert.doesNotThrow(bad('all-local'))
  assert.doesNotThrow(bad({ $default: 'all-local', 'skills:a.txt': 'local', 'settings:e1': 'remote' }))
  assert.doesNotThrow(bad({ 'settings:e1': 'remote' }), '非远端删除的冲突仍可选远端')

  assert.throws(bad('bogus'), (err) => err.code === 'INVALID_RESOLUTION')
  assert.throws(bad({ 'skills:a.txt': 'remote' }), (err) => err.code === 'INVALID_RESOLUTION')
  assert.throws(bad('all-remote'), (err) => err.code === 'INVALID_RESOLUTION')
  assert.throws(bad({ $default: 'all-remote' }), (err) => err.code === 'INVALID_RESOLUTION')
  assert.doesNotThrow(bad({ $default: 'all-remote', 'skills:a.txt': 'local' }), '逐项显式 local 覆盖默认 all-remote 时，被阻断项实际并未选择远端')
  assert.throws(bad({ 'skills:a.txt': 'delete' }), (err) => err.code === 'INVALID_RESOLUTION')
  assert.throws(bad({ 'skills:nope': 'local' }), (err) => err.code === 'INVALID_RESOLUTION')
  assert.throws(bad({ 'unknown:f.txt': 'local' }), (err) => err.code === 'INVALID_RESOLUTION')
})
