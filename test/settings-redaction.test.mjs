// settings 分区：脱敏是逐字段的，拉取时保留本机敏感值、缺字段进入手工补录提示；明文不能出现在导出内容里。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import settingsSection from '../lib/sections/settings.mjs'

const device = { id: 'dev-set', name: 'Set', platform: 'win32' }

function makeRemote({ entries, redacted = [] }) {
  const payload = { entries, redacted }
  return {
    async readJson(path) {
      if (path !== 'settings/config.json') return null
      return payload
    },
    async readFile() { return null },
  }
}

test('settings 导出：嵌套敏感字段逐项脱敏，明文不进入导出内容', async () => {
  const entry = { id: 'e1', name: 'Plugin E1' }
  const rows = [{
    entry,
    inherited: {},
    override: {
      apiKey: 'plain-api-key',
      theme: 'dark',
      nested: { token: 'nested-token', keep: 1 },
      list: [{ password: 'list-password', label: 'x' }],
    },
  }]
  const ctx = {
    state: { device },
    svc: { configEditor: { async configuration() { return rows }, async edit() {} } },
    warn() {},
  }
  const exported = await settingsSection.export(ctx)
  const text = exported.files.map((file) => file.content).join('\n')
  const payload = JSON.parse(exported.files[0].content)
  assert.equal(payload.entries.e1.override.apiKey, '***')
  assert.equal(payload.entries.e1.override.nested.token, '***')
  assert.equal(payload.entries.e1.override.nested.keep, 1)
  assert.equal(payload.entries.e1.override.list[0].password, '***')
  assert.equal(payload.entries.e1.override.list[0].label, 'x')
  assert.equal(payload.entries.e1.override.theme, 'dark')
  for (const secret of ['plain-api-key', 'nested-token', 'list-password']) {
    assert.equal(text.includes(secret), false, `导出不得包含明文 ${secret}`)
  }
  const flat = JSON.stringify(payload.redacted)
  assert.ok(flat.includes('apiKey'))
  assert.ok(flat.includes('token'))
  assert.ok(flat.includes('password'))
})

test('settings 拉取：保留本机敏感值，只更新非敏感字段；缺失的远端敏感字段进入手工补录', async () => {
  const entry = { id: 'e1', name: 'Plugin E1' }
  const rows = [{ entry, inherited: {}, override: { apiKey: 'local-key', theme: 'dark', nested: { token: 'local-token', keep: 1 } } }]
  let edited = null
  const cfg = {
    async configuration() { return rows },
    async edit(target, change) {
      const next = change(rows[0].override, {})
      edited = { id: target.id, next }
      rows[0].override = next
    },
  }
  const ctx = { state: { device }, svc: { configEditor: cfg }, warn() {} }
  const remote = makeRemote({
    entries: {
      e1: {
        name: 'Plugin E1',
        override: { apiKey: '***', theme: 'light', nested: { token: '***', keep: 2 }, newSecret: '***' },
        redacted: [['apiKey'], ['nested', 'token'], ['newSecret']],
      },
    },
  })
  const plan = await settingsSection.planPull(ctx, remote)
  assert.equal(plan.actions.length, 1)
  assert.equal(plan.actions[0].title, 'e1')
  assert.ok(plan.conflicts.length === 0, '无基线首次拉取不算冲突')
  const preserved = plan.manual.preserved.map((item) => `${item.entry}:${item.path}`).sort()
  assert.deepEqual(preserved, ['e1:apiKey', 'e1:nested.token'])
  const missing = plan.manual.missing.map((item) => `${item.entry}:${item.path}`)
  assert.ok(missing.includes('e1:newSecret'), '远端有但本机没有的敏感字段应进入手工补录')
  const warningText = plan.warnings.map((item) => String(item?.message ?? item)).join('\n')
  assert.ok(warningText.includes('e1:newSecret'))
  assert.ok(warningText.includes('已保留本机敏感字段'))

  const applied = await settingsSection.applyPull(ctx, remote, plan)
  assert.equal(applied.applied.entries, 1)
  assert.deepEqual(edited.next, {
    apiKey: 'local-key',
    theme: 'light',
    nested: { token: 'local-token', keep: 2 },
  })
  assert.equal('newSecret' in edited.next, false, '缺失的敏感字段不会被凭空写入')
  assert.ok(applied.manual.missing.some((item) => item.path === 'newSecret'))
  assert.ok(applied.manual.preserved.some((item) => item.path === 'apiKey'))
})

test('settings 拉取：本地不存在的远端条目只告警不创建', async () => {
  const entry = { id: 'e1', name: 'Plugin E1' }
  const rows = [{ entry, inherited: {}, override: { theme: 'dark' } }]
  let edits = 0
  const cfg = {
    async configuration() { return rows },
    async edit() { edits += 1 },
  }
  const ctx = { state: { device }, svc: { configEditor: cfg }, warn() {} }
  const remote = makeRemote({
    entries: {
      e1: { name: 'Plugin E1', override: { theme: 'light' } },
      ghost: { name: 'Ghost', override: { size: 1 } },
    },
  })
  const plan = await settingsSection.planPull(ctx, remote)
  const warningText = plan.warnings.map((item) => String(item?.message ?? item)).join('\n')
  assert.ok(warningText.includes('本地没有配置条目 ghost'))
  const applied = await settingsSection.applyPull(ctx, remote, plan)
  assert.equal(applied.applied.entries, 1, '只更新本地存在的 e1')
  assert.equal(edits, 1)
})

test('settings 拉取：schema 1 无 per-entry redacted 时从 *** 扫描推断', async () => {
  const entry = { id: 'e1', name: 'Plugin E1' }
  const rows = [{ entry, inherited: {}, override: { apiKey: 'local-key', theme: 'dark' } }]
  const cfg = {
    async configuration() { return rows },
    async edit(_target, change) { rows[0].override = change(rows[0].override, {}) },
  }
  const ctx = { state: { device }, svc: { configEditor: cfg }, warn() {} }
  const remote = makeRemote({
    entries: { e1: { name: 'Plugin E1', override: { apiKey: '***', theme: 'light' } } },
  })
  const plan = await settingsSection.planPull(ctx, remote)
  assert.ok(plan.manual.preserved.some((item) => item.entry === 'e1' && item.path === 'apiKey'))
  assert.equal(plan.manual.missing.length, 0)
  await settingsSection.applyPull(ctx, remote, plan)
  assert.equal(rows[0].override.apiKey, 'local-key')
  assert.equal(rows[0].override.theme, 'light')
})
