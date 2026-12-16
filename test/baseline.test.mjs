// lib/baseline.mjs 单元测试：完全离线，临时 DSH_HOME。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sha256 } from '../lib/util.mjs';
import {
  BASELINE_SCHEMA,
  FILE_SECTIONS,
  BaselineStore,
  baselinePath,
  computeFilePlan,
  computeSettingsPlan,
  emptyBaseline,
  fingerprintLeaves,
  flattenSettingsLeaves,
  isBaselineDirty,
  isFileSectionDirty,
  nextRevision,
  normalizeBaseline,
  sha256Text,
  verifySectionsComplete,
} from '../lib/baseline.mjs';

// ---------- 小工具 ----------

const h = (text) => sha256(String(text));
const fileItem = (sha) => ({ sha256: sha, size: 1 });
const sortKeys = (obj) => Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));

function withTempHome(fn) {
  const prev = process.env.DSH_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'one-pack-baseline-'));
  process.env.DSH_HOME = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

function completeFileSection(items = {}) {
  return { complete: true, items };
}

function makeBaseline(sections = {}) {
  return normalizeBaseline({ schema: 1, revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', sections });
}

// ===========================================================================
// 1. 路径、空基线与规范化
// ===========================================================================

test('baselinePath 指向 $DSH_HOME/one-pack/baselines.json', () => {
  withTempHome((dir) => {
    assert.equal(baselinePath(), join(dir, 'one-pack', 'baselines.json'));
  });
});

test('emptyBaseline 返回 schema 1 / revision 0 / 空 sections', () => {
  const b = emptyBaseline('2026-02-03T04:05:06.000Z');
  assert.deepEqual(b, {
    schema: BASELINE_SCHEMA,
    revision: 0,
    updatedAt: '2026-02-03T04:05:06.000Z',
    sections: {},
  });
  assert.equal(BASELINE_SCHEMA, 1);
});

test('normalizeBaseline：非法输入降级为安全空结构', () => {
  for (const raw of [null, undefined, 'x', 42, [], true]) {
    const b = normalizeBaseline(raw);
    assert.equal(b.schema, 1);
    assert.equal(b.revision, 0);
    assert.equal(typeof b.updatedAt, 'string');
    assert.deepEqual(Object.keys(b.sections).sort(), ['plugins', 'settings', 'skills']);
    assert.deepEqual(b.sections.settings, { complete: false, entries: {} });
    assert.deepEqual(b.sections.plugins, { complete: false, bundles: {} });
    for (const name of FILE_SECTIONS) assert.deepEqual(b.sections[name], { complete: false, items: {} });
  }
  const legacy = normalizeBaseline({ sections: { files: { complete: true, items: { 'a.txt': { remoteSha: 'r', localSha: 'r' } } } } });
  assert.equal('files' in legacy.sections, false, '旧基线里的 files 分区应被丢弃');
  const legacyAgents = normalizeBaseline({ sections: { agentInstructions: { complete: true, items: {} }, agentPresets: { complete: true, items: {} } } });
  assert.equal('agentInstructions' in legacyAgents.sections, false, '旧基线里的 agentInstructions 分区应被丢弃');
  assert.equal('agentPresets' in legacyAgents.sections, false, '旧基线里的 agentPresets 分区应被丢弃');
});

test('normalizeBaseline：revision 始终为 >=0 整数，updatedAt 非法补 ISO', () => {
  assert.equal(normalizeBaseline({ revision: -5 }).revision, 0);
  assert.equal(normalizeBaseline({ revision: '3' }).revision, 3);
  assert.equal(normalizeBaseline({ revision: 2.9 }).revision, 2);
  assert.equal(normalizeBaseline({ revision: 'abc' }).revision, 0);
  assert.equal(normalizeBaseline({ revision: Infinity }).revision, 0);
  assert.equal(normalizeBaseline({ revision: NaN }).revision, 0);
  assert.equal(normalizeBaseline({ updatedAt: '2026-01-02T00:00:00.000Z' }).updatedAt, '2026-01-02T00:00:00.000Z');
  assert.match(normalizeBaseline({ updatedAt: 123 }).updatedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('normalizeBaseline：保留合法分区内容，非法项丢弃、未知分区与 sessions 丢弃', () => {
  const raw = {
    schema: 99,
    revision: 7,
    updatedAt: '2026-01-01T00:00:00.000Z',
    extra: true,
    sections: {
      sessions: { complete: true, items: { s1: {} } },
      bogus: { complete: true },
      settings: {
        complete: true,
        entries: {
          entryA: { remote: { theme: 'ha', 'nested.x': 'hb' }, local: { theme: 'ha' } },
          bad: 'nope',
          badMap: { remote: [], local: { ok: 'hc', num: 5 } },
        },
      },
      skills: {
        complete: 'yes',
        items: {
          'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: true },
          'b.md': { remoteSha: 5, localSha: 'l2' },
          junk: 123,
        },
      },
      plugins: { complete: true, bundles: { core: { files: 3 }, str: 'abc' }, bad: undefined, fn: () => {} },
    },
  };
  const b = normalizeBaseline(raw);
  assert.equal(b.schema, 1);
  assert.equal(b.revision, 7);
  assert.equal(b.sections.sessions, undefined);
  assert.equal(b.sections.bogus, undefined);
  assert.deepEqual(b.sections.settings.entries.entryA, {
    remote: { theme: 'ha', 'nested.x': 'hb' },
    local: { theme: 'ha' },
  });
  assert.equal(b.sections.settings.entries.bad, undefined);
  assert.deepEqual(b.sections.settings.entries.badMap, { remote: {}, local: { ok: 'hc' } });
  assert.equal(b.sections.skills.complete, false);
  assert.deepEqual(b.sections.skills.items['a.md'], { remoteSha: 'r1', localSha: 'l1', remoteDeleted: true });
  assert.deepEqual(b.sections.skills.items['b.md'], { remoteSha: null, localSha: 'l2', remoteDeleted: false });
  assert.equal(b.sections.skills.items.junk, undefined);
  assert.deepEqual(b.sections.plugins.bundles, { core: { files: 3 }, str: 'abc' });
});

test('normalizeBaseline 幂等', () => {
  const once = normalizeBaseline({ revision: 2, sections: { skills: { complete: true, items: { 'x/y.txt': { remoteSha: 'r', localSha: 'l' } } } } });
  assert.deepEqual(normalizeBaseline(once), once);
});

test('nextRevision 只在显式调用时 +1', () => {
  assert.equal(nextRevision({ revision: 0 }), 1);
  assert.equal(nextRevision({ revision: 4 }), 5);
  assert.equal(nextRevision({}), 1);
  assert.equal(nextRevision(null), 1);
});

// ===========================================================================
// 2. BaselineStore
// ===========================================================================

test('BaselineStore.read：文件缺失返回空基线且不落盘（纯读）', () => {
  withTempHome(() => {
    const store = new BaselineStore();
    assert.equal(store.file, baselinePath());
    const b = store.read();
    assert.equal(b.schema, 1);
    assert.equal(b.revision, 0);
    assert.deepEqual(b.sections, {});
    assert.equal(existsSync(store.file), false, 'read 不应创建文件');
  });
});

test('BaselineStore.write：规范化写入并可回读；损坏 JSON 回读为空', () => {
  withTempHome((dir) => {
    const file = join(dir, 'store', 'baselines.json');
    const store = new BaselineStore({ file });
    const written = store.write({ revision: '2', sections: { skills: { complete: true, items: { 'a.md': { remoteSha: 'r', localSha: 'l' } } } } });
    assert.equal(written.revision, 2);
    assert.equal(existsSync(file), true);
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(disk.schema, 1);
    assert.equal(disk.sections.skills.complete, true);
    assert.deepEqual(store.read(), written);
    writeFileSync(file, '{not json', 'utf8');
    assert.deepEqual(store.read().sections, {});
  });
});

test('BaselineStore.update：read->clone->mutate->write，不自动改 revision/updatedAt', () => {
  withTempHome((dir) => {
    const file = join(dir, 'baselines.json');
    const store = new BaselineStore({ file });
    const initial = store.write({ ...emptyBaseline('2026-01-01T00:00:00.000Z'), revision: 1, sections: { skills: { complete: true, items: {} } } });
    assert.equal(initial.revision, 1);
    const updated = store.update((draft) => {
      draft.sections.options = { x: 1 }; // 未知分区写入后会被规范化丢弃
      draft.sections.skills = { complete: true, items: { 's.md': { remoteSha: 'r', localSha: 'r', remoteDeleted: false } } };
    });
    assert.equal(updated.revision, 1, 'update 不应自动递增 revision');
    assert.equal(updated.updatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(updated.sections.options, undefined);
    assert.equal(updated.sections.skills.items['s.md'].remoteSha, 'r');
    // 返回新对象同样生效，且可显式推进 revision
    const next = store.update((draft) => {
      const copy = JSON.parse(JSON.stringify(draft));
      copy.revision = nextRevision(copy);
      copy.sections.skills.complete = false;
      return copy;
    });
    assert.equal(next.revision, 2);
    assert.equal(store.read().sections.skills.complete, false);
  });
});

test('BaselineStore.update：mutator 不污染已读对象（写前克隆）；reset 归零', () => {
  withTempHome((dir) => {
    const store = new BaselineStore({ file: join(dir, 'baselines.json') });
    store.write({ revision: 5, sections: { skills: { complete: true, items: { 'a.txt': { remoteSha: 'r', localSha: 'r' } } } } });
    const before = store.read();
    const snapshot = JSON.parse(JSON.stringify(before));
    store.update((draft) => { draft.sections.skills.complete = false; });
    assert.deepEqual(before, snapshot, 'mutator 不应改到外部持有的旧对象');
    const reset = store.reset();
    assert.equal(reset.revision, 0);
    assert.equal(reset.sections.skills.complete, false);
    assert.equal(store.read().revision, 0);
    assert.equal(store.read().sections.skills.items['a.txt'], undefined);
  });
});

// ===========================================================================
// 3. 指纹工具
// ===========================================================================

test('sha256Text：字符串等同 util.sha256，非字符串按 JSON 文本', () => {
  assert.equal(sha256Text('hello'), sha256('hello'));
  assert.equal(sha256Text(42), sha256('42'));
  assert.equal(sha256Text(true), sha256('true'));
  assert.equal(sha256Text(null), sha256('null'));
  assert.equal(sha256Text({ a: 1 }), sha256('{"a":1}'));
});

test('fingerprintLeaves：拍平嵌套对象/数组为 {path: sha256}', () => {
  const obj = { theme: 'dark', nested: { size: 14, list: ['x', 'y'] }, empty: {}, emptyList: [] };
  const leaves = fingerprintLeaves(obj);
  assert.deepEqual(Object.keys(leaves).sort(), ['nested.list.0', 'nested.list.1', 'nested.size', 'theme']);
  assert.equal(leaves.theme, sha256Text('dark'));
  assert.equal(leaves['nested.size'], sha256Text(14));
  assert.equal(leaves['nested.list.0'], sha256Text('x'));
  assert.equal(leaves['nested.list.1'], sha256Text('y'));
});

test('fingerprintLeaves：跳过 *** 脱敏值、密钥路径与 exclude；不泄漏明文', () => {
  const obj = {
    theme: 'dark',
    apiKey: 'sk-plain-secret-value',
    nested: { token: 'tok-123', password: 'pw', keep: 'yes', mask: '***', deep: { mask: '***' } },
    arr: [{ secret: 's1' }, 'ok'],
  };
  const leaves = fingerprintLeaves(obj);
  assert.deepEqual(Object.keys(leaves).sort(), ['arr.1', 'nested.keep', 'theme']);
  const json = JSON.stringify(leaves);
  for (const secret of ['sk-plain-secret-value', 'tok-123', 'pw']) assert.equal(json.includes(secret), false);
  assert.equal(json.includes(sha256Text('sk-plain-secret-value')), false);
});

test('fingerprintLeaves：exclude 支持精确/前缀/通配/RegExp', () => {
  const obj = { a: { b: 1, c: 2 }, d: 3, e: { f: 4 } };
  assert.deepEqual(Object.keys(fingerprintLeaves(obj, { exclude: ['a.b'] })).sort(), ['a.c', 'd', 'e.f']);
  assert.deepEqual(Object.keys(fingerprintLeaves(obj, { exclude: ['a'] })).sort(), ['d', 'e.f']);
  assert.deepEqual(Object.keys(fingerprintLeaves(obj, { exclude: ['e.*'] })).sort(), ['a.b', 'a.c', 'd']);
  assert.deepEqual(Object.keys(fingerprintLeaves(obj, { exclude: [/^e\./] })).sort(), ['a.b', 'a.c', 'd']);
  assert.deepEqual(Object.keys(fingerprintLeaves(obj, { includeSecretPaths: true })).sort(), ['a.b', 'a.c', 'd', 'e.f']);
});

test('flattenSettingsLeaves：本机明文密钥与远端 *** 得到相同指纹', () => {
  const remote = { override: { theme: 'dark', providers: { openai: { apiKey: '***', baseUrl: 'https://x' } } } };
  const localPlain = { override: { theme: 'dark', providers: { openai: { apiKey: 'sk-real-plaintext', baseUrl: 'https://x' } } } };
  const localSame = { override: { theme: 'dark', providers: { openai: { baseUrl: 'https://x' } }, empty: {}, emptyArr: [] } };
  assert.deepEqual(flattenSettingsLeaves(remote.override), flattenSettingsLeaves(localPlain.override));
  assert.deepEqual(flattenSettingsLeaves(remote.override), flattenSettingsLeaves(localSame.override));
  assert.deepEqual(Object.keys(flattenSettingsLeaves(remote.override)).sort(), ['providers.openai.baseUrl', 'theme']);
  assert.deepEqual(flattenSettingsLeaves(undefined), {});
});

// ===========================================================================
// 4. computeFilePlan
// ===========================================================================

test('computeFilePlan：本机缺失 + 远端存在 => add，基线 remote/local=remoteSha', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: {},
    remoteItems: { 'a.md': fileItem('r1') },
    localItems: {},
  });
  assert.deepEqual(plan.actions, [{ kind: 'add', path: 'a.md', remoteSha: 'r1' }]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.deletions, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.nextBaselineItems, { 'a.md': { remoteSha: 'r1', localSha: 'r1', remoteDeleted: false } });
  // 即使基线存在且 remoteDeleted，也直接下发新增
  const plan2 = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.md': { remoteSha: 'old', localSha: 'old', remoteDeleted: true } },
    remoteItems: { 'a.md': fileItem('r2') },
    localItems: {},
  });
  assert.deepEqual(plan2.actions, [{ kind: 'add', path: 'a.md', remoteSha: 'r2' }]);
  assert.deepEqual(plan2.nextBaselineItems, { 'a.md': { remoteSha: 'r2', localSha: 'r2', remoteDeleted: false } });
});

test('computeFilePlan：两边都有且无基线——相同 sha 跳过、不同 sha 自动 update 并告警 NO_BASELINE', () => {
  const same = computeFilePlan({
    section: 'skills',
    remoteItems: { 'p/a.txt': fileItem('h1') },
    localItems: { 'p/a.txt': fileItem('h1') },
  });
  assert.deepEqual(same.actions, []);
  assert.deepEqual(same.warnings, []);
  assert.deepEqual(same.nextBaselineItems, { 'p/a.txt': { remoteSha: 'h1', localSha: 'h1', remoteDeleted: false } });

  const diff = computeFilePlan({
    section: 'skills',
    remoteItems: { 'p/a.txt': fileItem('r1') },
    localItems: { 'p/a.txt': fileItem('l1') },
  });
  assert.deepEqual(diff.actions, [{ kind: 'update', path: 'p/a.txt', reason: 'no-baseline' }]);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.warnings, ['NO_BASELINE']);
  assert.deepEqual(diff.nextBaselineItems, { 'p/a.txt': { remoteSha: 'r1', localSha: 'r1', remoteDeleted: false } });
});

test('computeFilePlan：有基线但两边都未变 => skip', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: false } },
    remoteItems: { 'a.md': fileItem('r') },
    localItems: { 'a.md': fileItem('l') },
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.nextBaselineItems, { 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: false } });
});

test('computeFilePlan：只有远端变化 => 自动 update，基线对齐到 remoteSha', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: { 'a.md': fileItem('r2') },
    localItems: { 'a.md': fileItem('l1') },
  });
  assert.deepEqual(plan.actions, [{ kind: 'update', path: 'a.md' }]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.nextBaselineItems, { 'a.md': { remoteSha: 'r2', localSha: 'r2', remoteDeleted: false } });
});

test('computeFilePlan：只有本机变化 => 冲突 local-changed；默认保留基线不动', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'p/a.txt': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: { 'p/a.txt': fileItem('r1') },
    localItems: { 'p/a.txt': fileItem('l2') },
  });
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.conflicts[0], {
    section: 'skills',
    key: 'p/a.txt',
    path: 'p/a.txt',
    reason: 'local-changed',
    changedPaths: ['p/a.txt'],
    remoteSha: 'r1',
    localSha: 'l2',
    defaultResolution: 'local',
  });
  assert.deepEqual(plan.nextBaselineItems, { 'p/a.txt': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } });
});

test('computeFilePlan：两边都改且不同 => 冲突 both-changed；all-remote 时 update 并前进基线', () => {
  const input = {
    section: 'skills',
    baselineItems: { 'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: { 'a.md': fileItem('r2') },
    localItems: { 'a.md': fileItem('l2') },
  };
  const localDefault = computeFilePlan(input);
  assert.deepEqual(localDefault.actions, []);
  assert.equal(localDefault.conflicts.length, 1);
  assert.equal(localDefault.conflicts[0].reason, 'both-changed');
  assert.equal(localDefault.conflicts[0].defaultResolution, 'local');
  assert.deepEqual(localDefault.nextBaselineItems, { 'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } });

  const remote = computeFilePlan({ ...input, resolutions: 'all-remote' });
  assert.deepEqual(remote.actions, [{ kind: 'update', path: 'a.md' }]);
  assert.equal(remote.conflicts.length, 1, '冲突仍会被记录');
  assert.deepEqual(remote.nextBaselineItems, { 'a.md': { remoteSha: 'r2', localSha: 'r2', remoteDeleted: false } });

  const local = computeFilePlan({ ...input, resolutions: 'all-local' });
  assert.deepEqual(local.actions, []);
  assert.deepEqual(local.nextBaselineItems, { 'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } });
});

test('computeFilePlan：两边都改但内容相同 => skip 并对齐基线', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'x.txt': { remoteSha: 'oldR', localSha: 'oldL', remoteDeleted: false } },
    remoteItems: { 'x.txt': fileItem('same') },
    localItems: { 'x.txt': fileItem('same') },
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.nextBaselineItems, { 'x.txt': { remoteSha: 'same', localSha: 'same', remoteDeleted: false } });
});

test('computeFilePlan：resolutions 支持 section:path 精确匹配与 $default 回落', () => {
  const base = {
    section: 'skills',
    baselineItems: {
      'a.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
      'b.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
    },
    remoteItems: { 'a.md': fileItem('r2'), 'b.md': fileItem('r2') },
    localItems: { 'a.md': fileItem('l2'), 'b.md': fileItem('l2') },
  };
  const plan = computeFilePlan({ ...base, resolutions: { 'skills:a.md': 'remote', $default: 'local' } });
  assert.deepEqual(plan.actions, [{ kind: 'update', path: 'a.md' }]);
  assert.equal(plan.conflicts.length, 2);
  assert.deepEqual(plan.nextBaselineItems['a.md'], { remoteSha: 'r2', localSha: 'r2', remoteDeleted: false });
  assert.deepEqual(plan.nextBaselineItems['b.md'], { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false });

  const fallbackRemote = computeFilePlan({ ...base, defaultResolution: 'remote' });
  assert.equal(fallbackRemote.conflicts[0].defaultResolution, 'remote');
  assert.equal(fallbackRemote.actions.length, 2);

  const globalRemote = computeFilePlan({ ...base, resolutions: { $default: 'remote', 'skills:a.md': 'local' } });
  assert.deepEqual(globalRemote.actions, [{ kind: 'update', path: 'b.md' }]);
  assert.deepEqual(globalRemote.nextBaselineItems['a.md'], { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false });
  assert.deepEqual(globalRemote.nextBaselineItems['b.md'], { remoteSha: 'r2', localSha: 'r2', remoteDeleted: false });
});

test('computeFilePlan：remoteDeleted 基线在远端回归时视为远端变化', () => {
  // 本机未改 => 自动 update，清掉 remoteDeleted
  const auto = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.txt': { remoteSha: 'r0', localSha: 'l1', remoteDeleted: true } },
    remoteItems: { 'a.txt': fileItem('r1') },
    localItems: { 'a.txt': fileItem('l1') },
  });
  assert.deepEqual(auto.actions, [{ kind: 'update', path: 'a.txt' }]);
  assert.deepEqual(auto.conflicts, []);
  assert.deepEqual(auto.nextBaselineItems, { 'a.txt': { remoteSha: 'r1', localSha: 'r1', remoteDeleted: false } });

  // 本机也改过且远端 sha 与旧 remoteSha 不同 => both-changed
  const both = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.txt': { remoteSha: 'r0', localSha: 'l1', remoteDeleted: true } },
    remoteItems: { 'a.txt': fileItem('r1') },
    localItems: { 'a.txt': fileItem('l2') },
  });
  assert.equal(both.conflicts.length, 1);
  assert.equal(both.conflicts[0].reason, 'both-changed');

  // 远端回归内容仍是旧 remoteSha，只有本机改了 => local-changed
  const localOnly = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.txt': { remoteSha: 'r0', localSha: 'l1', remoteDeleted: true } },
    remoteItems: { 'a.txt': fileItem('r0') },
    localItems: { 'a.txt': fileItem('l2') },
  });
  assert.equal(localOnly.conflicts.length, 1);
  assert.equal(localOnly.conflicts[0].reason, 'local-changed');

  // 回归内容恰好等于本机当前内容 => 收敛，skip + 基线对齐
  const converged = computeFilePlan({
    section: 'skills',
    baselineItems: { 'a.txt': { remoteSha: 'r0', localSha: 'l1', remoteDeleted: true } },
    remoteItems: { 'a.txt': fileItem('same') },
    localItems: { 'a.txt': fileItem('same') },
  });
  assert.deepEqual(converged.actions, []);
  assert.deepEqual(converged.conflicts, []);
  assert.deepEqual(converged.nextBaselineItems, { 'a.txt': { remoteSha: 'same', localSha: 'same', remoteDeleted: false } });
});

test('computeFilePlan：远端删除 + 本机未改 + 未开镜像删除 => 保留本机、记录 deletion、notice 与 remoteDeleted 基线', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'gone.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: {},
    localItems: { 'gone.md': fileItem('l1') },
    mirrorDelete: false,
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.deletions.length, 1);
  assert.deepEqual(plan.deletions[0], {
    section: 'skills',
    key: 'gone.md',
    path: 'gone.md',
    reason: 'remote-deleted',
    conflict: false,
    applied: false,
    changedPaths: ['gone.md'],
    remoteSha: null,
    localSha: 'l1',
    defaultResolution: 'local',
  });
  assert.equal(plan.notices.length, 1);
  assert.equal(plan.notices[0].code, 'REMOTE_DELETED');
  assert.equal(plan.notices[0].path, 'gone.md');
  assert.deepEqual(plan.nextBaselineItems, { 'gone.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: true } });
});

test('computeFilePlan：远端删除 + 本机未改 + 旧镜像删除开关 => 仍保留本机、无 delete 动作、记录 remoteDeleted', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'gone.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: {},
    localItems: { 'gone.md': fileItem('l1') },
    mirrorDelete: true,
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.deletions.length, 1);
  assert.equal(plan.deletions[0].conflict, false);
  assert.equal(plan.deletions[0].applied, false);
  assert.equal(plan.deletions[0].reason, 'remote-deleted');
  assert.equal(plan.notices.length, 1);
  assert.equal(plan.notices[0].code, 'REMOTE_DELETED');
  assert.deepEqual(plan.nextBaselineItems, { 'gone.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: true } });
});

test('computeFilePlan：远端删除 + 本机也改 => 无冲突、notice、基线记录 remoteDeleted 与当前 localSha', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'f.txt': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: {},
    localItems: { 'f.txt': fileItem('l2') },
    mirrorDelete: false,
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.notices.length, 1);
  assert.equal(plan.notices[0].code, 'REMOTE_DELETED');
  assert.deepEqual(plan.nextBaselineItems, { 'f.txt': { remoteSha: 'r1', localSha: 'l2', remoteDeleted: true } });
});

test('computeFilePlan：远端删除 + 本机也改 + 旧镜像删除开关 => 无冲突、不按 resolutions 删除、保留本机', () => {
  const base = {
    section: 'skills',
    baselineItems: { 'f.txt': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: {},
    localItems: { 'f.txt': fileItem('l2') },
    mirrorDelete: true,
  };
  const def = computeFilePlan(base);
  assert.deepEqual(def.actions, []);
  assert.deepEqual(def.conflicts, []);
  assert.equal(def.deletions.length, 1);
  assert.equal(def.deletions[0].conflict, false);
  assert.equal(def.deletions[0].applied, false);
  assert.equal(def.notices.length, 1);
  assert.equal(def.notices[0].code, 'REMOTE_DELETED');
  assert.deepEqual(def.nextBaselineItems, { 'f.txt': { remoteSha: 'r1', localSha: 'l2', remoteDeleted: true } });

  const remote = computeFilePlan({ ...base, resolutions: 'all-remote' });
  assert.deepEqual(remote.actions, []);
  assert.equal(remote.deletions[0].applied, false);
  assert.equal(remote.conflicts.length, 0);
  assert.deepEqual(remote.nextBaselineItems, { 'f.txt': { remoteSha: 'r1', localSha: 'l2', remoteDeleted: true } });

  const local = computeFilePlan({ ...base, resolutions: { 'skills:f.txt': 'local' } });
  assert.deepEqual(local.actions, []);
  assert.equal(local.deletions[0].applied, false);
  assert.equal(local.conflicts.length, 0);
  assert.deepEqual(local.nextBaselineItems, { 'f.txt': { remoteSha: 'r1', localSha: 'l2', remoteDeleted: true } });
});

test('computeFilePlan：远端与本机都缺 + 基线存在 => 基线条目移除并通知', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: { 'x.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false } },
    remoteItems: {},
    localItems: {},
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.notices.length, 1);
  assert.equal(plan.notices[0].code, 'BASELINE_ENTRY_REMOVED');
  assert.equal(plan.notices[0].path, 'x.md');
  assert.deepEqual(plan.nextBaselineItems, {});
});

test('computeFilePlan：本机独有且无基线 => 忽略（即使 mirrorDelete=true）', () => {
  const plan = computeFilePlan({
    section: 'skills',
    baselineItems: {},
    remoteItems: {},
    localItems: { 'local-only.txt': fileItem('l1') },
    mirrorDelete: true,
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.deletions, []);
  assert.deepEqual(plan.notices, []);
  assert.deepEqual(plan.nextBaselineItems, {});
});

test('computeFilePlan：多文件混合场景与输入不可变；conflicts/actions 不含内容值', () => {
  const baselineItems = {
    'same.md': { remoteSha: 's', localSha: 's', remoteDeleted: false },
    'remote-only.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
    'local-only.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
    'conflict.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
    'gone.md': { remoteSha: 'r1', localSha: 'l1', remoteDeleted: false },
  };
  const remoteItems = {
    'same.md': { sha256: 's', size: 1, content: 'SECRET_REMOTE_SAME' },
    'remote-only.md': { sha256: 'r2', size: 1, content: 'SECRET_REMOTE_NEW' },
    'local-only.md': { sha256: 'r1', size: 1, content: 'SECRET_REMOTE_OLD' },
    'conflict.md': { sha256: 'r2', size: 1, content: 'SECRET_REMOTE_CONFLICT' },
    'new.md': { sha256: 'rn', size: 1, content: 'SECRET_REMOTE_ADD' },
  };
  const localItems = {
    'same.md': { sha256: 's', size: 1, content: 'SECRET_LOCAL_SAME' },
    'remote-only.md': { sha256: 'l1', size: 1 },
    'local-only.md': { sha256: 'l2', size: 1, content: 'SECRET_LOCAL_CHANGED' },
    'conflict.md': { sha256: 'l2', size: 1, content: 'SECRET_LOCAL_CONFLICT' },
    'gone.md': { sha256: 'l1', size: 1 },
  };
  const before = JSON.parse(JSON.stringify({ baselineItems, remoteItems, localItems }));
  const plan = computeFilePlan({ section: 'skills', baselineItems, remoteItems, localItems });
  assert.deepEqual(JSON.parse(JSON.stringify({ baselineItems, remoteItems, localItems })), before, '输入不应被修改');
  // 路径按字典序处理：new.md 的 add 先于 remote-only.md 的 update
  assert.deepEqual(plan.actions, [
    { kind: 'add', path: 'new.md', remoteSha: 'rn' },
    { kind: 'update', path: 'remote-only.md' },
  ]);
  assert.deepEqual(plan.conflicts.map((c) => `${c.path}:${c.reason}`), ['conflict.md:both-changed', 'local-only.md:local-changed']);
  const serialized = JSON.stringify({ actions: plan.actions, conflicts: plan.conflicts, deletions: plan.deletions });
  assert.equal(serialized.includes('SECRET_'), false, '计划输出不得包含文件内容');
  for (const item of plan.conflicts) {
    assert.equal('content' in item, false);
    assert.equal('remote' in item, false);
    assert.equal('local' in item, false);
  }
  assert.equal(plan.nextBaselineItems['same.md'].remoteSha, 's');
  assert.equal(plan.nextBaselineItems['remote-only.md'].remoteSha, 'r2');
  assert.equal(plan.nextBaselineItems['new.md'].localSha, 'rn');
  assert.equal(plan.nextBaselineItems['conflict.md'].remoteSha, 'r1');
});

// ===========================================================================
// 5. computeSettingsPlan
// ===========================================================================

const HALF_DARK = sha256Text('dark');
const HALF_LIGHT = sha256Text('light');
const HALF_V1 = sha256Text('v1');
const HALF_V2 = sha256Text('v2');
const HALF_V3 = sha256Text('v3');
const HALF_URL = sha256Text('https://api.example.com');

test('computeSettingsPlan：本机缺配置行 => 告警并跳过', () => {
  const plan = computeSettingsPlan({
    baselineEntries: { uninstalled: { remote: { a: HALF_DARK }, local: { a: HALF_DARK } } },
    remoteEntries: { uninstalled: { override: { a: 'dark' } }, other: { override: { b: 'light' } } },
    localEntries: {},
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.warnings.includes('本地没有配置条目 uninstalled（可能对应已卸载的插件）'), true);
  assert.equal(plan.warnings.includes('本地没有配置条目 other（可能对应已卸载的插件）'), true);
  assert.equal(plan.warnings.includes('NO_BASELINE'), false);
  assert.deepEqual(plan.nextBaselineEntries, {
    uninstalled: { remote: { a: HALF_DARK }, local: { a: HALF_DARK } },
  });
});

test('computeSettingsPlan：无基线且远端无非脱敏叶子 => 跳过', () => {
  const plan = computeSettingsPlan({
    baselineEntries: {},
    remoteEntries: {
      empty: { override: {} },
      maskedOnly: { override: { apiKey: '***' } },
      missing: {},
    },
    localEntries: {
      empty: { override: {} },
      maskedOnly: { override: { apiKey: 'sk-real' } },
      missing: { override: {} },
    },
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.notices, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.nextBaselineEntries, {});
});

test('computeSettingsPlan：无基线且远端有叶子 => update 动作 + NO_BASELINE 告警 + 双端基线=远端非脱敏叶子', () => {
  const plan = computeSettingsPlan({
    baselineEntries: {},
    remoteEntries: {
      theme: { override: { theme: 'dark', provider: { url: 'https://api.example.com', apiKey: '***' }, empty: {} } },
    },
    localEntries: { theme: { override: { theme: 'light', provider: { url: 'https://api.example.com', apiKey: 'sk-local' } } } },
  });
  assert.deepEqual(plan.actions, [
    {
      kind: 'update',
      entry: 'theme',
      changedPaths: ['provider.url', 'theme'],
      reason: 'no-baseline',
    },
  ]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.warnings, ['NO_BASELINE']);
  assert.deepEqual(plan.nextBaselineEntries.theme, {
    remote: { 'provider.url': HALF_URL, theme: HALF_DARK },
    local: { 'provider.url': HALF_URL, theme: HALF_DARK },
  });
  const serialized = JSON.stringify({ actions: plan.actions, next: plan.nextBaselineEntries });
  for (const forbidden of ['sk-local', 'dark"', 'https://api.example.com']) assert.equal(serialized.includes(forbidden), false);
});

test('computeSettingsPlan：有基线且两侧都未变 => skip；本机新增未跟踪条目不算变化', () => {
  const plan = computeSettingsPlan({
    baselineEntries: { theme: { remote: { theme: HALF_DARK }, local: { theme: HALF_DARK } } },
    remoteEntries: { theme: { override: { theme: 'dark' } } },
    localEntries: {
      theme: { override: { theme: 'dark', apiKey: 'sk-local-secret' } },
      untrackedPlugin: { override: { foo: 'bar' } },
    },
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.nextBaselineEntries, {
    theme: { remote: { theme: HALF_DARK }, local: { theme: HALF_DARK } },
  });
});

test('computeSettingsPlan：只有远端改值/加字段 => 自动 update 并对齐远端叶子', () => {
  const plan = computeSettingsPlan({
    baselineEntries: { entry: { remote: { a: HALF_V1 }, local: { a: HALF_V1 } } },
    remoteEntries: { entry: { override: { a: 'v2', b: 'v3' } } },
    localEntries: { entry: { override: { a: 'v1' } } },
  });
  assert.deepEqual(plan.actions, [{ kind: 'update', entry: 'entry', changedPaths: ['a', 'b'] }]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.nextBaselineEntries.entry, {
    remote: { a: HALF_V2, b: HALF_V3 },
    local: { a: HALF_V2, b: HALF_V3 },
  });
});

test('computeSettingsPlan：只有本机改 => local-changed 冲突；默认保留基线、不产生动作', () => {
  const plan = computeSettingsPlan({
    baselineEntries: { entry: { remote: { a: HALF_V1, b: HALF_V2 }, local: { a: HALF_V1, b: HALF_V2 } } },
    remoteEntries: { entry: { override: { a: 'v1', b: 'v2' } } },
    localEntries: { entry: { override: { a: 'v1', b: 'local-new' } } },
  });
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.conflicts[0], {
    section: 'settings',
    key: 'entry',
    entry: 'entry',
    reason: 'local-changed',
    changedPaths: ['b'],
    defaultResolution: 'local',
  });
  assert.deepEqual(plan.nextBaselineEntries.entry, {
    remote: { a: HALF_V1, b: HALF_V2 },
    local: { a: HALF_V1, b: HALF_V2 },
  });
});

test('computeSettingsPlan：两边都改 => both-changed 冲突，changedPaths 合并排序；all-remote 生效', () => {
  const input = {
    baselineEntries: { entry: { remote: { a: HALF_V1, b: HALF_V2 }, local: { a: HALF_V1, b: HALF_V2 } } },
    remoteEntries: { entry: { override: { a: 'v3', b: 'v2' } } },
    localEntries: { entry: { override: { a: 'v1', b: 'local-new' } } },
  };
  const def = computeSettingsPlan(input);
  assert.deepEqual(def.actions, []);
  assert.equal(def.conflicts.length, 1);
  assert.equal(def.conflicts[0].reason, 'both-changed');
  assert.deepEqual(def.conflicts[0].changedPaths, ['a', 'b']);
  assert.deepEqual(def.nextBaselineEntries.entry, {
    remote: { a: HALF_V1, b: HALF_V2 },
    local: { a: HALF_V1, b: HALF_V2 },
  });

  const remote = computeSettingsPlan({ ...input, resolutions: 'all-remote' });
  assert.deepEqual(remote.actions, [{ kind: 'update', entry: 'entry', changedPaths: ['a', 'b'] }]);
  assert.deepEqual(remote.nextBaselineEntries.entry, {
    remote: { a: HALF_V3, b: HALF_V2 },
    local: { a: HALF_V3, b: HALF_V2 },
  });

  const local = computeSettingsPlan({ ...input, resolutions: 'all-local' });
  assert.deepEqual(local.actions, []);
  assert.deepEqual(local.nextBaselineEntries.entry, {
    remote: { a: HALF_V1, b: HALF_V2 },
    local: { a: HALF_V1, b: HALF_V2 },
  });
});

test('computeSettingsPlan：远端移除旧叶子 => notice + 从基线剔除，不清空本机、不产生冲突/动作', () => {
  const localEntries = { entry: { override: { a: 'v1', old: 'v2' } } };
  const plan = computeSettingsPlan({
    baselineEntries: { entry: { remote: { a: HALF_V1, old: HALF_V2 }, local: { a: HALF_V1, old: HALF_V2 } } },
    remoteEntries: { entry: { override: { a: 'v1' } } },
    localEntries,
  });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.notices.length, 1);
  assert.equal(plan.notices[0].code, 'REMOTE_LEAF_REMOVED');
  assert.equal(plan.notices[0].path, 'old');
  assert.match(plan.notices[0].message, /entry/);
  assert.deepEqual(plan.nextBaselineEntries.entry, {
    remote: { a: HALF_V1 },
    local: { a: HALF_V1, old: HALF_V2 },
  });
  assert.deepEqual(localEntries, { entry: { override: { a: 'v1', old: 'v2' } } }, '本机 override 不应被修改');

  // 移除旧叶子 + 远端另有改值 => 自动 update，changedPaths 只列真正的值变化
  const changed = computeSettingsPlan({
    baselineEntries: { entry: { remote: { a: HALF_V1, old: HALF_V2 }, local: { a: HALF_V1, old: HALF_V2 } } },
    remoteEntries: { entry: { override: { a: 'v3' } } },
    localEntries: { entry: { override: { a: 'v1', old: 'v2' } } },
  });
  assert.deepEqual(changed.actions, [{ kind: 'update', entry: 'entry', changedPaths: ['a'] }]);
  assert.equal(changed.notices.length, 1);
  assert.deepEqual(changed.nextBaselineEntries.entry, {
    remote: { a: HALF_V3 },
    local: { a: HALF_V3 },
  });
});

test('computeSettingsPlan：resolutions 精确匹配 entry 与 $default；defaultResolution 回落', () => {
  const input = {
    baselineEntries: {
      one: { remote: { a: HALF_V1 }, local: { a: HALF_V1 } },
      two: { remote: { a: HALF_V1 }, local: { a: HALF_V1 } },
    },
    remoteEntries: { one: { override: { a: 'v2' } }, two: { override: { a: 'v2' } } },
    localEntries: { one: { override: { a: 'local' } }, two: { override: { a: 'local' } } },
  };
  const plan = computeSettingsPlan({ ...input, resolutions: { 'settings:one': 'remote', $default: 'local' } });
  assert.deepEqual(plan.actions, [{ kind: 'update', entry: 'one', changedPaths: ['a'] }]);
  assert.equal(plan.conflicts.length, 2);
  assert.equal(plan.nextBaselineEntries.one.local.a, HALF_V2);
  assert.equal(plan.nextBaselineEntries.two.remote.a, HALF_V1);
  assert.equal(plan.nextBaselineEntries.two.local.a, HALF_V1);

  const fallback = computeSettingsPlan({ ...input, defaultResolution: 'remote' });
  assert.equal(fallback.conflicts[0].defaultResolution, 'remote');
  assert.equal(fallback.actions.length, 2);
});

test('computeSettingsPlan：冲突对象不含任何叶子值/明文（含脱敏与本机明文密钥）', () => {
  const plan = computeSettingsPlan({
    baselineEntries: {
      entry: { remote: { theme: HALF_DARK, 'providers.openai.apiKey': sha256Text('old-secret') }, local: { theme: HALF_DARK } },
    },
    remoteEntries: { entry: { override: { theme: 'REMOTE_SECRET_THEME', apiKey: '***' } } },
    localEntries: { entry: { override: { theme: 'LOCAL_SECRET_THEME', apiKey: 'sk-LOCAL-SECRET' } } },
  });
  assert.equal(plan.conflicts.length, 1);
  const serialized = JSON.stringify(plan.conflicts);
  for (const forbidden of ['REMOTE_SECRET_THEME', 'LOCAL_SECRET_THEME', 'sk-LOCAL-SECRET', 'apiKey']) {
    assert.equal(serialized.includes(forbidden), false, `冲突对象不应包含 ${forbidden}`);
  }
  assert.deepEqual(Object.keys(plan.conflicts[0]).sort(), [
    'changedPaths', 'defaultResolution', 'entry', 'key', 'reason', 'section',
  ]);
  // 仅密钥字段本机变化（远端脱敏）不应触发冲突
  const secretOnly = computeSettingsPlan({
    baselineEntries: { entry: { remote: { theme: HALF_DARK }, local: { theme: HALF_DARK } } },
    remoteEntries: { entry: { override: { theme: 'dark', apiKey: '***' } } },
    localEntries: { entry: { override: { theme: 'dark', apiKey: 'sk-NEW-SECRET' } } },
  });
  assert.deepEqual(secretOnly.conflicts, []);
  assert.deepEqual(secretOnly.actions, []);
  assert.deepEqual(secretOnly.notices, []);
});

// ===========================================================================
// 6. 脏检查辅助
// ===========================================================================

test('isFileSectionDirty：空基线为脏；一致/未跟踪/remoteDeleted 视为干净；本机改动或缺失为脏', () => {
  assert.equal(isFileSectionDirty({ baselineItems: {}, localItems: {} }), true, '空基线视为脏');
  assert.equal(isFileSectionDirty({ baselineItems: {}, localItems: { 'extra.md': fileItem('x') } }), true, '空基线仍为脏');
  const base = { 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: false } };
  assert.equal(isFileSectionDirty({ baselineItems: base, localItems: { 'a.md': fileItem('l') } }), false);
  assert.equal(isFileSectionDirty({ baselineItems: base, localItems: { 'a.md': fileItem('l'), 'extra.md': fileItem('x') } }), false, '未跟踪文件不算脏');
  assert.equal(isFileSectionDirty({ baselineItems: base, localItems: { 'a.md': fileItem('l2') } }), true);
  assert.equal(isFileSectionDirty({ baselineItems: base, localItems: {} }), true, '本机文件缺失算脏');
  const deleted = { 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: true } };
  assert.equal(isFileSectionDirty({ baselineItems: deleted, localItems: { 'a.md': fileItem('l') } }), false, 'remoteDeleted 且本机一致为干净');
  assert.equal(isFileSectionDirty({ baselineItems: deleted, localItems: { 'a.md': fileItem('l2') } }), true);
  assert.equal(isFileSectionDirty({ baselineItems: { 'a.md': { remoteSha: 'r', localSha: null, remoteDeleted: false } }, localItems: {} }), false);
  assert.equal(isFileSectionDirty({ baselineItems: { 'a.md': { remoteSha: 'r', localSha: null, remoteDeleted: false } }, localItems: { 'a.md': fileItem('l') } }), true);
});

test('verifySectionsComplete：完整分区（含空分区）算完成，sessions 忽略，缺失列在 missing', () => {
  const baseline = makeBaseline({
    settings: { complete: true, entries: {} },
    skills: { complete: false, items: {} },
    plugins: { complete: true, bundles: {} },
  });
  assert.deepEqual(verifySectionsComplete(baseline, ['settings', 'skills', 'plugins', 'sessions']), {
    ok: false,
    missing: ['skills'],
  });
  assert.deepEqual(verifySectionsComplete(baseline, ['settings', 'plugins', 'sessions']), { ok: true, missing: [] });
  assert.deepEqual(verifySectionsComplete(baseline, { settings: true, skills: true, sessions: true, plugins: false }), {
    ok: false,
    missing: ['skills'],
  });
  assert.deepEqual(verifySectionsComplete(null, ['settings']), { ok: false, missing: ['settings'] });
  assert.deepEqual(verifySectionsComplete(baseline, []), { ok: true, missing: [] });
});

test('isBaselineDirty：空基线为脏；完整基线 + 快照一致为干净；未跟踪额外项不算脏', () => {
  const empty = isBaselineDirty({ baseline: emptyBaseline(), snapshots: {} });
  assert.equal(empty.dirty, true);
  assert.equal(empty.reasons.includes('baseline-missing'), true);
  assert.equal(isBaselineDirty({ baseline: null, snapshots: {} }).dirty, true);

  const baseline = makeBaseline({
    settings: {
      complete: true,
      entries: { theme: { remote: { theme: HALF_DARK }, local: { theme: HALF_DARK } } },
    },
    skills: completeFileSection({ 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: false } }),
    plugins: { complete: true, bundles: { core: { fingerprint: 'P1' } }, fingerprint: 'PLUG-FP' },
  });
  const snapshots = {
    files: { skills: { 'a.md': fileItem('l'), 'extra-untracked.md': fileItem('x') } },
    settings: { localLeaves: { theme: { theme: HALF_DARK }, untrackedEntry: { x: HALF_V1 } } },
    plugins: { fingerprint: 'PLUG-FP' },
  };
  const clean = isBaselineDirty({ baseline, snapshots });
  assert.deepEqual(clean, { dirty: false, reasons: [] });
});

test('isBaselineDirty：分区不完整、文件/配置/插件变化均给出原因', () => {
  const baseline = makeBaseline({
    settings: {
      complete: true,
      entries: { theme: { remote: { theme: HALF_DARK }, local: { theme: HALF_DARK } } },
    },
    skills: completeFileSection({ 'a.md': { remoteSha: 'r', localSha: 'l', remoteDeleted: false } }),
    plugins: { complete: true, bundles: { core: 'P1' }, fingerprint: 'PLUG-FP' },
  });

  const filesChanged = isBaselineDirty({
    baseline,
    snapshots: { files: { skills: { 'a.md': fileItem('l2') } } },
  });
  assert.equal(filesChanged.dirty, true);
  assert.equal(filesChanged.reasons.includes('files:skills:local-changed'), true);

  const filesMissing = isBaselineDirty({ baseline, snapshots: { files: { skills: {} } } });
  assert.equal(filesMissing.dirty, true);
  assert.equal(filesMissing.reasons.includes('files:skills:local-changed'), true);

  const incompleteBaseline = makeBaseline({
    settings: { complete: true, entries: {} },
    skills: { complete: false, items: {} },
    plugins: { complete: true, bundles: {}, fingerprint: 'PLUG-FP' },
  });
  const filesIncomplete = isBaselineDirty({
    baseline: incompleteBaseline,
    snapshots: { files: { skills: { 'x.txt': fileItem('x') } } },
  });
  assert.equal(filesIncomplete.dirty, true);
  assert.equal(filesIncomplete.reasons.includes('files:skills:incomplete'), true);

  const settingsChanged = isBaselineDirty({
    baseline,
    snapshots: { settings: { localLeaves: { theme: { theme: HALF_LIGHT } } } },
  });
  assert.equal(settingsChanged.dirty, true);
  assert.equal(settingsChanged.reasons.includes('settings:theme:local-changed'), true);

  const settingsMissing = isBaselineDirty({ baseline, snapshots: { settings: { localLeaves: {} } } });
  assert.equal(settingsMissing.dirty, true);
  assert.equal(settingsMissing.reasons.includes('settings:theme:local-missing'), true);

  const pluginsChanged = isBaselineDirty({ baseline, snapshots: { plugins: { fingerprint: 'PLUG-OTHER' } } });
  assert.equal(pluginsChanged.dirty, true);
  assert.equal(pluginsChanged.reasons.includes('plugins:local-changed'), true);

  const pluginsObjectMismatch = isBaselineDirty({
    baseline,
    snapshots: { plugins: { fingerprint: { core: 'P2' } } },
  });
  assert.equal(pluginsObjectMismatch.dirty, true);
  // 对象指纹与 bundles 相等 => 干净
  const pluginsObjectMatch = isBaselineDirty({
    baseline,
    snapshots: { plugins: { fingerprint: { core: 'P1' } } },
  });
  assert.deepEqual(pluginsObjectMatch, { dirty: false, reasons: [] });
  // 无显式 fingerprint 字段时可用 sha256Text(stableStringify(bundles)) 作为指纹
  const bundleHash = sha256Text(JSON.stringify({ core: 'P1' }));
  const baselineNoFp = makeBaseline({ plugins: { complete: true, bundles: { core: 'P1' } } });
  assert.equal(isBaselineDirty({ baseline: baselineNoFp, snapshots: { plugins: { fingerprint: bundleHash } } }).dirty, false);
  const incomplete = isBaselineDirty({
    baseline: makeBaseline({ settings: { complete: false, entries: {} } }),
    snapshots: { settings: { localLeaves: {} }, plugins: { fingerprint: 'x' } },
  });
  assert.equal(incomplete.reasons.includes('settings:incomplete'), true);
  assert.equal(incomplete.reasons.includes('plugins:incomplete'), true);
});
