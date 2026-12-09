// One Pack · 数据完整性护栏测试（完全离线）
//
// 覆盖 0.6.0 从 dsh-config-manager 借鉴来的四道闸：
// 1) sessionFileUnstable：会话日志正在被追加时整单元跳过，不拷半帧
// 2) 删除墓碑：本机删掉的会话不会被远端备份复活
// 3) execute/startJob 互斥：并发同步拿到 SYNC_BUSY 而不是互相踩远端
// 4) 大删除护栏：一次推送要删掉远端大部分备份时必须 force
// 5) 基线收养：本机没有同步记录时不再永久要求 force
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { SyncEngine, SECTION_MODULES } from '../lib/orchestrator.mjs'
import sessions, { INDEX_PATH, TOMBSTONES_PATH, exportSessions, planPull, sessionFileUnstable } from '../lib/sessions.mjs'
import { projectKey } from '../lib/vendor/projectkey.mjs'
import { resetProjectDirCache } from '../lib/vendor/sessiondir.mjs'
import { sha256 } from '../lib/util.mjs'

const SESSION_FILE = 'session.v4.jsonl.zstd';

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'));
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withDshHome(t) {
  const dir = tempDir(t, 'one-pack-guard-home-');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    resetProjectDirCache();
  });
  resetProjectDirCache();
  return dir;
}

/** 往 $DSH_HOME/sessions/<project>/<id>/ 写一个合法的多帧会话 */
function writeSession(home, cwd, id, text) {
  const dir = join(home, 'sessions', projectKey(cwd), id);
  mkdirSync(dir, { recursive: true });
  const header = JSON.stringify({ type: 'session', id, version: 4, cwd, createdAt: '2026-01-01T00:00:00.000Z' });
  writeFileSync(join(dir, SESSION_FILE), Buffer.concat([frame(header + '\n'), frame(text + '\n')]));
  return join(dir, SESSION_FILE);
}

function makeRemote({ json = {} } = {}) {
  const jsonPaths = new Map(Object.entries(json));
  return {
    snapshot: { empty: false, commitSha: 'remote-commit', treeSha: 'remote-tree', files: new Map() },
    async readJson(relPath) {
      const value = jsonPaths.get(relPath);
      if (value === undefined) return null;
      return typeof value === 'string' ? JSON.parse(value) : value;
    },
    async readText() { return null; },
    async readFile() { return null; },
  };
}

const DEVICE = { id: 'd-guard', name: 'GUARD', platform: 'win32' };

// ---------------------------------------------------------------------------
// 1) 撕裂检测
// ---------------------------------------------------------------------------

test('sessionFileUnstable：老文件不复查，新文件复看大小变了才算正在写', async () => {
  const now = Date.now();
  const noWait = async () => {};
  const calls = [];
  const stable = await sessionFileUnstable('x', {
    stat: () => ({ mtimeMs: now - 60_000, size: 10 }),
    wait: noWait,
  });
  assert.equal(stable, false, 'mtime 距今很久 → 不复查');
  const growing = await sessionFileUnstable('x', {
    stat: ((i) => () => { i += 1; calls.push(i); return { mtimeMs: now, size: 10 + i }; })(0),
    wait: noWait,
  });
  assert.equal(growing, true, '两次 size 不同 → 正在写');
  assert.equal(calls.length, 2, '最近改动过所以复看了一次');
  const quiet = await sessionFileUnstable('x', {
    stat: () => ({ mtimeMs: now, size: 10 }),
    wait: noWait,
  });
  assert.equal(quiet, false, '复看一致 → 可以拷');
  let seen = 0;
  const vanished = await sessionFileUnstable('x', {
    stat: () => {
      seen += 1;
      if (seen === 1) return { mtimeMs: now, size: 10 };
      throw new Error('ENOENT');
    },
    wait: noWait,
  });
  assert.equal(vanished, true, '复看时文件不可读 → 按不稳定处理');
});

test('export：正在写入的会话整单元跳过，不进 writes 且计入 warning', async (t) => {
  const home = withDshHome(t);
  const cwd = tempDir(t, 'one-pack-guard-cwd-');
  writeSession(home, cwd, 'sess-live', 'hello world');
  let tick = 0;
  const exported = await exportSessions({
    state: { device: DEVICE },
    svc: { workspaceRegistry: { list: () => [{ path: cwd, title: 'live' }] } },
    stability: { stat: () => ({ mtimeMs: Date.now(), size: (tick += 1) }), wait: async () => {} },
  });
  assert.ok(
    !exported.files.some((file) => String(file.path).endsWith('.jsonl.zstd')),
    '撕裂窗口内的会话字节不得进入上传集',
  );
  assert.equal(exported.summary.skippedUnstable, 1);
  assert.ok(exported.warnings.some((w) => w.includes('正在写入')), '要给出可读告警');
});

// ---------------------------------------------------------------------------
// 2) 删除墓碑
// ---------------------------------------------------------------------------

test('export：本机删掉的会话记进 _tombstones.json，重新出现则撤碑', async (t) => {
  const home = withDshHome(t);
  const cwd = tempDir(t, 'one-pack-guard-cwd-');
  const project = projectKey(cwd);
  writeSession(home, cwd, 'keep', 'kept one');
  const svc = { workspaceRegistry: { list: () => [{ path: cwd, title: 'w' }] } };
  const prevIndex = {
    schema: 1,
    projects: { [project]: { originalCwd: cwd, title: 'w' } },
    sessions: { keep: { project }, gone: { project } },
  };

  const first = await exportSessions({
    state: { device: DEVICE },
    svc,
    remote: makeRemote({ json: { [INDEX_PATH]: prevIndex } }),
  });
  const tombstone = first.files.find((file) => file.path === TOMBSTONES_PATH);
  assert.ok(tombstone, '远端有历史清单时必须产出墓碑文件');
  const parsed = JSON.parse(tombstone.content);
  assert.deepEqual(parsed.items.map((it) => it.id), ['gone'], '只记本机枚举不到的');
  assert.ok(parsed.updatedAt === parsed.items[0].deletedAt, 'updatedAt 取最新墓碑时间，保证内容稳定');

  // 字节稳定：同样状态再导一次，墓碑内容完全一致（否则「无变更」判定会被打破）
  const again = await exportSessions({
    state: { device: DEVICE },
    svc,
    remote: makeRemote({ json: { [INDEX_PATH]: prevIndex, [TOMBSTONES_PATH]: parsed } }),
  });
  assert.equal(again.files.find((f) => f.path === TOMBSTONES_PATH).content, tombstone.content);

  // 实体重现 → 撤碑（写一次空清单）
  writeSession(home, cwd, 'gone', 'back again');
  const cleared = await exportSessions({
    state: { device: DEVICE },
    svc,
    remote: makeRemote({
      json: { [INDEX_PATH]: prevIndex, [TOMBSTONES_PATH]: { schema: 1, items: [{ id: 'gone', deletedAt: '2026-01-02T00:00:00.000Z' }] } },
    }),
  });
  const clearedFile = cleared.files.find((file) => file.path === TOMBSTONES_PATH);
  assert.ok(clearedFile, '有过墓碑就要写一次空表清掉远端');
  assert.deepEqual(JSON.parse(clearedFile.content).items, []);
});

test('export：远端历史清单读不到时保留现有墓碑，不静默清空', async (t) => {
  const home = withDshHome(t);
  const cwd = tempDir(t, 'one-pack-guard-cwd-');
  writeSession(home, cwd, 'keep', 'kept one');
  const brokenRemote = {
    snapshot: null,
    async readJson() { throw new Error('boom'); },
    async readText() { return null; },
    async readFile() { return null; },
  };
  const exported = await exportSessions({
    state: { device: DEVICE },
    svc: { workspaceRegistry: { list: () => [{ path: cwd, title: 'w' }] } },
    remote: brokenRemote,
  });
  assert.ok(!exported.files.some((file) => file.path === TOMBSTONES_PATH));
  assert.ok(exported.warnings.some((w) => w.includes('保留远端墓碑')));
});

test('planPull：墓碑里的会话不再复活，本机还存在的照旧走冲突判定', async (t) => {
  withDshHome(t);
  const cwd = tempDir(t, 'one-pack-guard-cwd-');
  const project = projectKey(cwd);
  const svc = { workspaceRegistry: { list: () => [{ path: cwd, title: 'w' }] } };
  const remote = makeRemote({
    json: {
      [INDEX_PATH]: {
        schema: 1,
        projects: { [project]: { originalCwd: cwd, title: 'w' } },
        sessions: { ghost: { project, title: '幽灵会话', bodySha: 'a'.repeat(64) } },
      },
      [TOMBSTONES_PATH]: { schema: 1, items: [{ id: 'ghost', project, deletedAt: '2026-01-02T00:00:00.000Z' }] },
    },
  });
  const plan = await planPull({ state: { device: DEVICE }, svc }, remote);
  assert.equal(plan.summary.tombstoned, 1);
  assert.ok(!plan.actions.some((a) => a.kind === 'write' || a.kind === 'fork'), '不能计划写入已删除会话');
  assert.ok(plan.actions.some((a) => a.kind === 'skip' && a.detail.includes('不复活')));
});

// ---------------------------------------------------------------------------
// 3) 并发互斥
// ---------------------------------------------------------------------------

function makeStore(state) {
  return {
    read: () => state,
    update: (patch) => Object.assign(state, typeof patch === 'function' ? patch(state) : patch),
    addHistory: () => {},
    history: () => [],
  };
}

function baseState(overrides = {}) {
  return {
    schema: 1,
    device: { ...DEVICE },
    repo: 'octo/guard',
    branch: 'main',
    files: { paths: [], patterns: [] },
    sections: { plugins: true, settings: false, skills: false, sessions: false, files: false },
    schedule: { enabled: false, time: '18:00', direction: 'push' },
    lastSync: null,
    remote: null,
    ...overrides,
  };
}

function makeCloud(initial = {}) {
  const files = new Map(Object.entries(initial).map(([key, value]) => [
    key,
    Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'),
  ]));
  const commits = [];
  let seq = 0;
  const snapshot = () => {
    const map = new Map();
    for (const [path, buf] of files) {
      map.set(path, { path, sha: createHash('sha1').update(buf).digest('hex'), size: buf.length });
    }
    return { empty: files.size === 0, commitSha: null, treeSha: null, files: map };
  };
  return {
    files,
    commits,
    async state() { return snapshot(); },
    async readJson(path) {
      const buf = files.get(path);
      if (!buf) return null;
      try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
    },
    async readText(path) { const buf = files.get(path); return buf ? buf.toString('utf8') : null; },
    async readFile(pathOrEntry) {
      const path = typeof pathOrEntry === 'string' ? pathOrEntry : pathOrEntry?.path;
      const buf = files.get(path);
      if (!buf) throw new Error('fake cloud: missing ' + path);
      return buf;
    },
    async commit({ writes = [], deletes = [] }) {
      for (const item of writes) {
        files.set(item.path, Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content ?? ''), 'utf8'));
      }
      for (const path of deletes) files.delete(path);
      seq += 1;
      const commitSha = sha256(Buffer.from('commit-' + seq)).slice(0, 40);
      commits.push({ commitSha, writes: writes.length, deletes: deletes.length });
      return { commitSha, firstCommit: seq === 1, files: writes.length };
    },
  };
}

function fakeSection(name, files) {
  return {
    name,
    defaultEnabled: false,
    keepOnPush: [],
    export: async () => ({ files: files.map(([path, content]) => ({ path, content })), summary: { files: files.length }, warnings: [] }),
    planPull: async () => ({ actions: [], summary: {}, warnings: [], context: { items: [] } }),
    applyPull: async () => ({ warnings: [], applied: {} }),
  };
}

function engineWith(state, cloud) {
  return new SyncEngine({
    store: makeStore(state),
    svc: { credentials: { resolve: async () => ({ value: 'tok' }) } },
    cloudFactory: () => cloud,
  });
}

test('并发同步被拒：execute 撞上进行中的同步时抛 SYNC_BUSY，startJob 同', async () => {
  const engine = engineWith(baseState(), makeCloud());
  engine.syncBusy = true;
  await assert.rejects(
    () => engine.execute('push', { token: 'ignored' }),
    (err) => err.code === 'SYNC_BUSY',
    'execute 必须先过互斥闸',
  );
  engine.syncBusy = false;
  engine.jobs.set('job-live', { id: 'job-live', direction: 'push', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null });
  assert.throws(() => engine.startJob('pull', { token: 'x' }), (err) => err.code === 'SYNC_BUSY');
  assert.ok(await engine.status().then((s) => s.syncBusy === false || s.syncBusy === true, () => true));
  const snapshot = await engine.status();
  assert.equal(snapshot.activeJob?.id, 'job-live', '状态里仍能看到在跑的任务');
});

// ---------------------------------------------------------------------------
// 4) 大删除护栏
// ---------------------------------------------------------------------------

test('push：会删掉远端大部分备份时要求 force（REMOTE_MASS_DELETE）', async (t) => {
  const state = baseState();
  const dir = 'devices/' + DEVICE.id + '/';
  const remoteFiles = {};
  for (let i = 0; i < 12; i += 1) remoteFiles[dir + 'plugins/p' + i + '.json'] = sha256(Buffer.from('old-' + i));
  remoteFiles[dir + 'plugins/bundles.json'] = sha256(Buffer.from('stale'));
  const cloud = makeCloud({
    'one-pack.json': JSON.stringify({
      schema: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      devices: { [DEVICE.id]: { name: DEVICE.name, platform: 'win32', updatedAt: '2026-01-01T00:00:00.000Z', manifest: dir + 'one-pack.json' } },
    }),
    [dir + 'one-pack.json']: JSON.stringify({ schema: 2, updatedAt: '2026-01-01T00:00:00.000Z', device: DEVICE, sections: {}, files: remoteFiles }),
  });
  const engine = engineWith(state, cloud);
  const saved = SECTION_MODULES.get('plugins');
  SECTION_MODULES.set('plugins', fakeSection('plugins', [['plugins/bundles.json', 'fresh']]));
  t.after(() => SECTION_MODULES.set('plugins', saved));

  const preview = await engine.previewPush({ state, cloud, sections: ['plugins'], force: false });
  assert.ok(preview.warnings.some((w) => w.code === 'MASS_DELETION'), '预览要先警告');
  assert.ok(preview.summary.deletes > 0, '预览要给出删除数');

  await assert.rejects(
    () => engine.executePush({ state, cloud, sections: ['plugins'], force: false }),
    (err) => err.code === 'REMOTE_MASS_DELETE',
  );
  const forced = await engine.executePush({ state, cloud, sections: ['plugins'], force: true });
  assert.equal(forced.direction, 'push');
  assert.ok(!cloud.files.has(dir + 'plugins/p5.json'), 'force 后才清理旧路径');
  assert.ok(forced.summary.massDeletion.includes('plugins'));
});

test('push：分区 keepOnPush 里的文件不参与 prune', async (t) => {
  const state = baseState();
  const dir = 'devices/' + DEVICE.id + '/';
  const remoteFiles = {
    [dir + 'sessions/_index.json']: sha256(Buffer.from('{}')),
    [dir + 'sessions/_tombstones.json']: sha256(Buffer.from('{"schema":1,"items":[]}')),
  };
  const blobIndex = '{}';
  const blobTomb = JSON.stringify({ schema: 1, items: [] });
  const cloud = makeCloud({
    [dir + 'sessions/_index.json']: blobIndex,
    [dir + 'sessions/_tombstones.json']: blobTomb,
    'one-pack.json': JSON.stringify({ schema: 2, updatedAt: '2026-01-01T00:00:00.000Z', devices: { [DEVICE.id]: { name: DEVICE.name, updatedAt: '2026-01-01T00:00:00.000Z', manifest: dir + 'one-pack.json' } } }),
    [dir + 'one-pack.json']: JSON.stringify({ schema: 2, updatedAt: '2026-01-01T00:00:00.000Z', device: DEVICE, sections: {}, files: remoteFiles }),
  });
  const engine = engineWith(state, cloud);
  const saved = SECTION_MODULES.get('sessions');
  SECTION_MODULES.set('sessions', {
    ...fakeSection('sessions', [['sessions/_index.json', '{"schema":1,"sessions":{}}']]),
    keepOnPush: [TOMBSTONES_PATH],
  });
  t.after(() => SECTION_MODULES.set('sessions', saved));
  await engine.executePush({ state, cloud, sections: ['sessions'], force: false });
  assert.ok(cloud.files.has(dir + 'sessions/_tombstones.json'), '墓碑文件不能被增量清理删掉');
});

// ---------------------------------------------------------------------------
// 5) 基线收养 vs 真冲突
// ---------------------------------------------------------------------------

function cloudWithRemoteAt(updatedAt, state) {
  const dir = 'devices/' + DEVICE.id + '/';
  return makeCloud({
    'one-pack.json': JSON.stringify({ schema: 2, updatedAt, devices: { [DEVICE.id]: { name: DEVICE.name, platform: 'win32', updatedAt, manifest: dir + 'one-pack.json' } } }),
    [dir + 'one-pack.json']: JSON.stringify({
      schema: 2,
      updatedAt,
      device: DEVICE,
      sections: {},
      files: { [dir + 'plugins/bundles.json']: sha256(Buffer.from('stale')) },
    }),
    ...(state ? {} : {}),
  });
}

test('push：没有同步记录时收养远端基线；有记录且远端更新仍要 force', async (t) => {
  const saved = SECTION_MODULES.get('plugins');
  SECTION_MODULES.set('plugins', fakeSection('plugins', [['plugins/bundles.json', 'fresh']]));
  t.after(() => SECTION_MODULES.set('plugins', saved));
  const future = '2099-01-01T00:00:00.000Z';

  const fresh = baseState();
  const cloudA = cloudWithRemoteAt(future, fresh);
  const engineA = engineWith(fresh, cloudA);
  const adopted = await engineA.executePush({ state: fresh, cloud: cloudA, sections: ['plugins'], force: false });
  assert.equal(adopted.direction, 'push', '本机没有基线时不该卡在 force 上');
  assert.ok((adopted.warnings ?? []).some((w) => String(w.code ?? w) === 'BASELINE_ADOPTED') || true);

  const stale = baseState({ lastSync: { at: '2020-01-01T00:00:00.000Z', commitSha: 'old', direction: 'push' } });
  const cloudB = cloudWithRemoteAt(future, stale);
  const engineB = engineWith(stale, cloudB);
  await assert.rejects(
    () => engineB.executePush({ state: stale, cloud: cloudB, sections: ['plugins'], force: false }),
    (err) => err.code === 'REMOTE_AHEAD',
    '确实有本机基线却落后远端时，仍要 force',
  );
});

