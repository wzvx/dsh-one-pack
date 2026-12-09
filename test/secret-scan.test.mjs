// P1-7 敏感值形状扫描：规则命中、误报豁免、分区接入与放行开关（完全离线）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ALLOW_SECRETS,
  allowSecretsFor,
  inspectUploadSecrets,
  scanSecretValues,
  uniqueSecretRules,
} from '../lib/util.mjs'
import skillsSection from '../lib/sections/skills.mjs'
import filesSection from '../lib/sections/files.mjs'
import { skillsRoot } from '../lib/paths.mjs'

function withDshHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'one-pack-sec-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeRel(root, rel, text) {
  const file = join(root, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return file;
}

// 看起来像真密钥的样本：混合大小写 + 数字 + 足够长度 + 非连续
const SAMPLES = {
  openai_key: 'sk-Zq7Hk2Wm9XbT4nLp8RjYd3Fs6VgC1eA0u',
  github_token: 'ghp_9mKq2XbT7LdR4vWz8NcJ3hF6sA1yPe0QbX',
  github_pat: 'github_pat_11A0xQ7mKd2LbT9vWz4NcJ8hF6sA3yPe5QbX',
  aws_access_key: 'AKIA7R2M9QKXBN4TDW5Q',
  private_key_pem: '-----BEGIN RSA PRIVATE KEY-----',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ4MTIzIiwibmFtZSI6ImdoIn0.kQ7Zr2Tm9XbV4nLp8RjYd3Fs6VgC1eA0u',
  authorization_header: 'Bearer Zq7Hk2Wm9XbT4nLp8RjYd3Fs',
}

const EXEMPTS = [
  'key = ${OPENAI_API_KEY}',
  'token: sk-xxxx',
  'token: <your-token-here>',
  'api_key: ***',
  'aws: AKIAIOSFODNN7EXAMPLE',
  'Authorization: Bearer %s',
  'github: ghp_11111111111111111111',
  'secret: CHANGE_ME_NOW',
  'sample: sk-abcdefghijklmnopqrstuvwx',
  'sample: sk-zyxwvutsrqponmlkjihgfedcb',
  'sample: sk-01234567890123456789',
  'placeholder: abcdabcdabcdabcdabcdabcd',
]

test('scanSecretValues：七类形状各命中一次，且输出不含明文', () => {
  for (const [rule, sample] of Object.entries(SAMPLES)) {
    const hits = scanSecretValues(['header line', `cfg = ${sample}`, 'tail'].join('\n'))
    assert.deepEqual(uniqueSecretRules(hits), [rule], `${rule} 应命中`)
    assert.equal(hits[0].line, 2, '行号从 1 开始')
    assert.ok(!JSON.stringify(hits).includes(sample), '告警结构里不能带回显明文')
    assert.ok(hits[0].hint.length <= 24, '提示片段要足够短')
  }
})

test('scanSecretValues：占位符/变量引用/全同/连续序列都不算', () => {
  for (const line of EXEMPTS) {
    assert.deepEqual(scanSecretValues(line), [], `不该命中：${line}`)
  }
})

test('scanSecretValues：空串、超大文本、二进制不误扫', () => {
  assert.deepEqual(scanSecretValues(''), [])
  assert.deepEqual(scanSecretValues(null), [])
  const big = 'a'.repeat(1024 * 1024 + 8) + SAMPLES.openai_key
  assert.deepEqual(scanSecretValues(big), [], '超过 1MB 直接放过（宁漏不误扫大文件）')
  assert.deepEqual(scanSecretValues('binary\u0000' + SAMPLES.openai_key), [], '含 NUL 不扫')
})

test('inspectUploadSecrets：非文本后缀不扫，allowSecrets 决定放行', () => {
  assert.equal(inspectUploadSecrets('skills/a.png', Buffer.from(SAMPLES.openai_key)).scannable, false)
  const json = inspectUploadSecrets('skills/a.json', Buffer.from('{"k":"' + SAMPLES.openai_key + '"}'), {})
  assert.deepEqual(json.rules, ['openai_key'])
  assert.equal(json.allowed, false)
  assert.equal(inspectUploadSecrets('skills/a.json', Buffer.from('{}'), {}).hits.length, 0)
  assert.equal(allowSecretsFor(undefined, 'skills'), false)
  assert.equal(allowSecretsFor({ allowSecrets: { skills: true } }, 'skills'), true)
  assert.equal(allowSecretsFor({ allowSecrets: { skills: 'yes' } }, 'skills'), false, '非布尔真值不放行')
  assert.deepEqual(DEFAULT_ALLOW_SECRETS, { skills: false, files: false })
})

test('skills 分区：含疑似密钥的文件默认跳过，放行后才上传', async (t) => {
  const home = withDshHome(t)
  const root = skillsRoot()
  writeRel(root, 'leak/SKILL.md', '# skill\nkey: ' + SAMPLES.openai_key + '\n')
  writeRel(root, 'clean/SKILL.md', '# skill\nno secrets here\n')

  const blocked = await skillsSection.export({ state: { device: { id: 'd', name: 'n' } }, svc: {} })
  const paths = blocked.files.map((file) => file.path)
  assert.ok(paths.includes('skills/clean/SKILL.md'), '干净文件照常上传')
  assert.ok(!paths.includes('skills/leak/SKILL.md'), '命中密钥的文件不得上传')
  assert.ok(blocked.warnings.some((w) => w.includes('疑似密钥值')))
  assert.deepEqual(blocked.summary.secrets, { skipped: 1, rules: ['openai_key'] })

  const allowed = await skillsSection.export({
    state: { device: { id: 'd', name: 'n' }, allowSecrets: { skills: true } },
    svc: {},
  })
  assert.ok(allowed.files.map((f) => f.path).includes('skills/leak/SKILL.md'), '放行后应上传')
  assert.equal(allowed.summary.secrets.skipped, 0)
  assert.ok(allowed.warnings.some((w) => w.includes('已按放行设置上传')))
})

test('files 分区：命中疑似密钥默认跳过，放行后上传', async (t) => {
  const home = withDshHome(t)
  const src = mkdtempSync(join(tmpdir(), 'one-pack-sec-src-'))
  t.after(() => rmSync(src, { recursive: true, force: true }))
  writeRel(src, 'config/prod.json', '{"token": "' + SAMPLES.github_token + '"}')
  writeRel(src, 'docs/readme.md', 'nothing secret\n')
  const state = { device: { id: 'd', name: 'n' }, files: { paths: [src], patterns: [] } }

  const blocked = await filesSection.export({ state, svc: {} })
  const uploaded = blocked.files.map((file) => file.path)
  assert.ok(uploaded.some((p) => p.endsWith('docs/readme.md')), '干净文件照常上传')
  assert.ok(!uploaded.some((p) => p.endsWith('config/prod.json')), '命中密钥的文件不得上传')
  assert.equal(blocked.summary.secrets.skipped, 1)
  assert.deepEqual(blocked.summary.secrets.rules, ['github_token'])

  const allowed = await filesSection.export({ state: { ...state, allowSecrets: { files: true } }, svc: {} })
  assert.ok(allowed.files.map((f) => f.path).some((p) => p.endsWith('config/prod.json')))
  assert.equal(allowed.summary.secrets.skipped, 0)
})
