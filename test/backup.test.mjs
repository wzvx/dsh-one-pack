// One Pack · 备份与回滚基础（lib/backups.mjs + lib/rollback.mjs）
// 每个用例使用独立临时 DSH_HOME（paths.mjs 惰性读取，切换 env 即可）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'one-pack-backup-test-'));
process.env.DSH_HOME = ROOT;

const backups = await import('../lib/backups.mjs');
const rollback = await import('../lib/rollback.mjs');
const paths = await import('../lib/paths.mjs');
const { sha256 } = await import('../lib/util.mjs');

after(() => rmSync(ROOT, { recursive: true, force: true }));

const T0 = new Date(2026, 0, 2, 3, 4, 5);

function useHome(name) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  process.env.DSH_HOME = dir;
  return dir;
}

function makeState(deviceId = 'dev-a') {
  return {
    schema: 1,
    device: { id: deviceId, name: 'Device A', platform: 'win32' },
    sections: { plugins: true, settings: true, skills: false, sessions: false, files: false },
    files: { paths: [], patterns: [] },
    allowSecrets: { skills: false, files: false },
  };
}

function readManifestFile(dir) {
  return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
}

function journalLines(dir) {
  return readFileSync(join(dir, 'journal.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test('newBackupId / isValidBackupId / backupPathFor', () => {
  useHome('ids');
  const a = backups.newBackupId(T0);
  let b = backups.newBackupId(T0);
  while (b === a) b = backups.newBackupId(T0);
  assert.match(a, /^20260102030405-[a-f0-9]{6}$/);
  assert.match(b, /^20260102030405-[a-f0-9]{6}$/);
  assert.notEqual(a, b);
  assert.equal(backups.isValidBackupId(a), true);
  for (const bad of ['20260102030405-ABCDEF', '20260102030405-abcde', '20260102030405-abcdef0', '2026010203040-abcdef', '../20260102030405-abcdef', '20260102030405_abcdef', '', null, 42]) {
    assert.equal(backups.isValidBackupId(bad), false, 'invalid id must be rejected: ' + String(bad));
  }
  assert.equal(backups.backupPathFor(a), join(paths.backupsDir(), a));
  assert.throws(() => backups.backupPathFor('../escape'), /invalid backup id/);
  assert.throws(() => backups.backupPathFor('not-an-id'), /invalid backup id/);
  assert.equal(backups.isValidSection('files'), true);
  assert.equal(backups.isValidSection('../files'), false);
  assert.equal(backups.isValidSection('a/b'), false);
});

test('BackupSession.create writes pre-state, baseline and open manifest', async () => {
  const home = useHome('create');
  const state = makeState();
  const baseline = { schema: 1, revision: 7, files: { 'notes/a.txt': { sha256: 'abc' } } };
  const session = await backups.BackupSession.create({ state, baseline, reason: 'pull', label: 'pre-pull', now: T0 });
  assert.match(session.id, /^20260102030405-[a-f0-9]{6}$/);
  assert.equal(session.dir, join(paths.backupsDir(), session.id));
  assert.equal(session.closed, false);
  assert.deepEqual(JSON.parse(readFileSync(join(session.dir, 'state.json'), 'utf8')), state);
  assert.deepEqual(JSON.parse(readFileSync(join(session.dir, 'baselines.json'), 'utf8')), baseline);
  assert.equal(readFileSync(join(session.dir, 'journal.jsonl'), 'utf8'), '');
  const manifest = readManifestFile(session.dir);
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.id, session.id);
  assert.equal(manifest.createdAt, T0.toISOString());
  assert.equal(manifest.reason, 'pull');
  assert.equal(manifest.label, 'pre-pull');
  assert.deepEqual(manifest.device, state.device);
  assert.equal(manifest.status, 'open');
  assert.deepEqual(manifest.entries, []);
  assert.deepEqual(manifest.snapshots, {});
  assert.equal(manifest.baselineRevision, 7);
  assert.deepEqual(session.snapshot, manifest);
  const copy = session.snapshot;
  copy.status = 'mutated';
  copy.entries.push({ op: 'x' });
  assert.equal(session.manifest.status, 'open');
  assert.equal(session.manifest.entries.length, 0);
  if (process.platform !== 'win32') assert.equal(statSync(session.dir).mode & 0o777, 0o700);

  const noBaseline = await backups.BackupSession.create({ state, now: T0 });
  assert.equal(existsSync(join(noBaseline.dir, 'baselines.json')), false);
  assert.equal(readManifestFile(noBaseline.dir).baselineRevision, null);
  assert.equal(readManifestFile(noBaseline.dir).reason, 'pull');
  assert.equal(readManifestFile(noBaseline.dir).label, '');

  const zeroRev = await backups.BackupSession.create({ state, baseline: { schema: 1, revision: 0 }, now: T0 });
  assert.equal(readManifestFile(zeroRev.dir).baselineRevision, 0);

  // 同秒 / 同 id 冲突时改用新的随机后缀
  const forcedId = '20260102030405-abcdef';
  const first = await backups.BackupSession.create({ state, id: forcedId, now: T0 });
  const second = await backups.BackupSession.create({ state, id: forcedId, now: T0 });
  assert.equal(first.id, forcedId);
  assert.notEqual(second.id, first.id);
  assert.match(second.id, /^20260102030405-[a-f0-9]{6}$/);
  assert.equal(existsSync(join(paths.backupsDir(), first.id)), true);
  assert.equal(existsSync(join(paths.backupsDir(), second.id)), true);
  assert.ok(existsSync(join(home, 'one-pack', 'backups')));
  assert.equal(backups.listBackups().some((item) => item.id === second.id), true);
});

test('recordFile / recordFileFromAbsolute / recordJson / recordCreated persist manifest and journal', async () => {
  const home = useHome('record');
  const state = makeState();
  const session = await backups.BackupSession.create({ state, now: T0 });
  const bin = Buffer.from([0, 1, 2, 255, 254]);
  const r1 = session.recordFile({ section: 'files', path: 'bin/data.bin', content: bin });
  assert.equal(r1.sha256, sha256(bin));
  assert.equal(r1.size, bin.length);
  assert.deepEqual(readFileSync(join(session.dir, 'files', 'files', 'bin', 'data.bin')), bin);

  const text = 'hello 世界';
  const r2 = session.recordFile({ section: 'skills', path: 'demo/SKILL.md', content: text });
  assert.equal(r2.sha256, sha256(Buffer.from(text, 'utf8')));
  assert.equal(r2.size, Buffer.byteLength(text));

  const abs = join(home, 'abs-source.txt');
  writeFileSync(abs, 'from absolute path');
  const r3 = session.recordFileFromAbsolute({ section: 'scripts', path: 'tools/run.ps1', abs });
  assert.equal(r3.sha256, sha256(Buffer.from('from absolute path', 'utf8')));
  assert.equal(readFileSync(join(session.dir, 'files', 'scripts', 'tools', 'run.ps1'), 'utf8'), 'from absolute path');
  assert.throws(() => session.recordFileFromAbsolute({ section: 'scripts', path: 'missing.txt', abs: join(home, 'nope.txt') }), /cannot read source file/);

  const j1 = session.recordJson('settings.json', { theme: 'dark', nested: { a: 1 } });
  assert.equal(j1.file, 'settings.json');
  assert.equal(existsSync(join(session.dir, 'settings.json')), true);
  assert.equal(readFileSync(join(session.dir, 'settings.json'), 'utf8'), JSON.stringify({ theme: 'dark', nested: { a: 1 } }, null, 2) + '\n');
  assert.deepEqual(backups.readBackupJson(session.id, 'settings.json'), { theme: 'dark', nested: { a: 1 } });
  assert.equal(backups.readBackupJson(session.id, 'plugins.json'), null);
  session.recordJson('plugins.json', { bundles: ['a'] });

  const created = session.recordCreated({ section: 'skills', path: 'new-skill/SKILL.md' });
  assert.equal(created.op, 'create');
  assert.equal(existsSync(join(session.dir, 'files', 'skills', 'new-skill', 'SKILL.md')), false);

  assert.equal(session.manifest.entries.length, 4);
  assert.equal(session.manifest.snapshots['settings.json'].sha256, j1.sha256);
  assert.equal(session.manifest.snapshots['settings.json'].file, 'settings.json');

  const journal = journalLines(session.dir);
  assert.equal(journal.length, 6);
  for (const entry of journal) {
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'kind', 'op', 'path', 'section', 'sha256', 'size']);
    assert.equal(typeof entry.at, 'string');
  }
  assert.deepEqual(journal.map((entry) => entry.op), ['file', 'file', 'file', 'json', 'json', 'create']);
  assert.equal(journal[5].sha256, null);
  assert.equal(journal[5].size, 0);

  assert.deepEqual(backups.getBackupFile(session.id, 'files', 'bin/data.bin'), bin);
  assert.equal(backups.getBackupFile(session.id, 'files', 'bin/nope.bin'), null);
  assert.equal(backups.getBackupFile(session.id, 'files', '../settings.json'), null);
  assert.equal(backups.getBackupFile(session.id, '../files', 'bin/data.bin'), null);
  assert.equal(backups.getBackupFile('../bad', 'files', 'bin/data.bin'), null);

  const read = backups.readBackup(session.id);
  assert.equal(read.id, session.id);
  assert.equal(read.dir, session.dir);
  assert.equal(read.journal.length, 6);
  assert.equal(read.manifest.status, 'open');

  const openVerify = backups.verifyBackup(session.id);
  assert.equal(openVerify.ok, true);
  assert.deepEqual(openVerify.errors, []);

  const finalized = session.finalize({ status: 'ok', result: { applied: ['files'], ok: true } });
  assert.equal(finalized.status, 'ok');
  assert.deepEqual(finalized.result, { applied: ['files'], ok: true });
  assert.equal(typeof finalized.finishedAt, 'string');
  assert.equal(session.closed, true);
  assert.equal(readManifestFile(session.dir).status, 'ok');
  assert.deepEqual(readManifestFile(session.dir).result, { applied: ['files'], ok: true });
  assert.throws(() => session.recordFile({ section: 'files', path: 'late.txt', content: 'x' }), /backup session is closed/);
  assert.throws(() => session.finalize(), /already closed/);
  assert.equal(backups.verifyBackup(session.id).ok, true);

  const failed = await backups.BackupSession.create({ state, now: T0 });
  failed.recordFile({ section: 'files', path: 'partial.txt', content: 'partial' });
  const failedSnap = failed.markFailed(new Error('sync exploded'));
  assert.equal(failedSnap.status, 'failed');
  assert.equal(failedSnap.error, 'sync exploded');
  assert.equal(readManifestFile(failed.dir).status, 'failed');
  assert.equal(failed.closed, true);
  assert.equal(failed.markFailed(new Error('again')).status, 'failed');
});

test('journal and manifest never contain file contents or secret values', async () => {
  useHome('secrets');
  const secret = 'sk-live-SUPER_SECRET_VALUE_9f8e7d6c5b4a';
  const session = await backups.BackupSession.create({ state: makeState(), now: T0 });
  const content = '{"token":"' + secret + '"}';
  const r = session.recordFile({ section: 'settings', path: 'secret.json', content });
  session.recordJson('settings.json', { token: secret });
  session.recordCreated({ section: 'plugins', path: 'plugin-state.json' });
  session.finalize({ status: 'ok', result: { applied: ['settings'] } });
  const journalText = readFileSync(join(session.dir, 'journal.jsonl'), 'utf8');
  assert.equal(journalText.includes(secret), false, 'journal.jsonl must not contain secret values');
  assert.equal(journalText.includes(content), false, 'journal.jsonl must not contain file content');
  const manifestText = readFileSync(join(session.dir, 'manifest.json'), 'utf8');
  assert.equal(manifestText.includes(secret), false, 'manifest.json must not contain secret values');
  assert.equal(journalText.includes(r.sha256), true);
  assert.equal(backups.readBackupJson(session.id, 'settings.json').token, secret);
  assert.equal(backups.verifyBackup(session.id).ok, true);
});

test('verifyBackup detects tampered files and missing state/journal/stored files', async () => {
  useHome('verify');
  const state = makeState();
  const s1 = await backups.BackupSession.create({ state, now: T0 });
  s1.recordFile({ section: 'files', path: 'a.txt', content: 'original' });
  s1.recordJson('settings.json', { x: 1 });
  s1.finalize({ status: 'ok', result: { ok: true } });
  const clean = backups.verifyBackup(s1.id);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.manifest.id, s1.id);

  writeFileSync(join(s1.dir, 'files', 'files', 'a.txt'), 'tampered data');
  const tampered = backups.verifyBackup(s1.id);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some((e) => e.includes('sha256 mismatch')), 'tamper must be reported: ' + tampered.errors.join('; '));
  assert.ok(tampered.errors.some((e) => e.includes('size mismatch')));
  writeFileSync(join(s1.dir, 'files', 'files', 'a.txt'), 'original');
  assert.equal(backups.verifyBackup(s1.id).ok, true);

  writeFileSync(join(s1.dir, 'settings.json'), '{"x":2}');
  const snapTampered = backups.verifyBackup(s1.id);
  assert.equal(snapTampered.ok, false);
  assert.ok(snapTampered.errors.some((e) => e.includes('snapshot settings.json')));

  const s2 = await backups.BackupSession.create({ state, now: T0 });
  s2.recordFile({ section: 'files', path: 'b.txt', content: 'b' });
  s2.finalize();
  rmSync(join(s2.dir, 'state.json'));
  const noState = backups.verifyBackup(s2.id);
  assert.equal(noState.ok, false);
  assert.ok(noState.errors.some((e) => e.includes('state.json')));

  const s3 = await backups.BackupSession.create({ state, now: T0 });
  s3.recordFile({ section: 'files', path: 'c.txt', content: 'c' });
  s3.finalize();
  rmSync(join(s3.dir, 'journal.jsonl'));
  const noJournal = backups.verifyBackup(s3.id);
  assert.equal(noJournal.ok, false);
  assert.ok(noJournal.errors.some((e) => e.includes('journal.jsonl')));

  const s4 = await backups.BackupSession.create({ state, now: T0 });
  s4.recordFile({ section: 'files', path: 'd.txt', content: 'd' });
  s4.finalize();
  rmSync(join(s4.dir, 'files', 'files', 'd.txt'));
  const noFile = backups.verifyBackup(s4.id);
  assert.equal(noFile.ok, false);
  assert.ok(noFile.errors.some((e) => e.includes('stored file is missing')));

  const missing = backups.verifyBackup('20990101000000-abcdef');
  assert.equal(missing.ok, false);
  assert.equal(missing.manifest, null);
  assert.equal(missing.errors.length, 1);
  const invalid = backups.verifyBackup('../escape');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.manifest, null);
});

test('recording and reading reject path traversal and reserved names', async () => {
  const home = useHome('traversal');
  const session = await backups.BackupSession.create({ state: makeState(), now: T0 });
  const badPaths = ['../evil.txt', '/abs/evil.txt', 'a/../../evil.txt', 'a\\..\\evil.txt', 'C:\\evil.txt', '', '.'];
  for (const bad of badPaths) {
    assert.throws(() => session.recordFile({ section: 'files', path: bad, content: 'x' }), /invalid relative path/, 'bad path must throw: ' + bad);
    assert.throws(() => session.recordCreated({ section: 'files', path: bad }), /invalid relative path/);
  }
  assert.throws(() => session.recordFile({ section: '../files', path: 'x.txt', content: 'x' }), /invalid backup section/);
  assert.throws(() => session.recordFile({ section: 'files', path: 'x.txt', content: 123 }), /content must be a Buffer or string/);
  assert.throws(() => session.recordJson('../evil.json', { x: 1 }), /invalid snapshot name/);
  assert.throws(() => session.recordJson('state.json', {}), /invalid snapshot name/);
  assert.throws(() => session.recordJson('manifest.json', {}), /invalid snapshot name/);
  assert.throws(() => session.recordJson('nested/settings.json', {}), /invalid snapshot name/);
  assert.throws(() => session.recordJson('evil.txt', {}), /invalid snapshot name/);
  assert.throws(() => backups.readBackup('../escape'), /invalid backup id/);
  assert.equal(existsSync(join(home, 'evil.txt')), false);
  assert.equal(existsSync(join(home, 'one-pack', 'evil.txt')), false);
  assert.equal(session.manifest.entries.length, 0);
  assert.equal(journalLines(session.dir).length, 0);
});

test('listBackups orders newest first and includes legacy/corrupt entries without throwing', async () => {
  const home = useHome('list');
  const state = makeState();
  const b1 = await backups.BackupSession.create({ state, reason: 'pull', label: 'one', now: new Date(2026, 0, 1, 10, 0, 0) });
  b1.recordFile({ section: 'files', path: 'one.txt', content: '1' });
  b1.finalize({ status: 'ok', result: { ok: true } });
  const b2 = await backups.BackupSession.create({ state, reason: 'push', label: 'two', baseline: { schema: 1, revision: 2 }, now: new Date(2026, 0, 1, 11, 0, 0) });
  b2.finalize({ status: 'failed' });
  const b3 = await backups.BackupSession.create({ state, now: new Date(2026, 0, 1, 12, 0, 0) });
  b3.recordJson('settings.json', { a: 1 });
  b3.finalize({ status: 'ok' });

  const base = join(home, 'one-pack', 'backups');
  mkdirSync(join(base, '20250101000000'), { recursive: true });
  writeFileSync(join(base, '20250101000000', 'state.json'), '{}');
  mkdirSync(join(base, '20250102000000'), { recursive: true });
  writeFileSync(join(base, '20250102000000', 'manifest.json'), '{not json');
  writeFileSync(join(base, 'readme.txt'), 'ignore me');

  const list = backups.listBackups();
  assert.deepEqual(list.map((item) => item.id), [b3.id, b2.id, b1.id, '20250102000000', '20250101000000']);
  const first = list[0];
  assert.equal(first.legacy, false);
  assert.equal(first.corrupt, false);
  assert.equal(first.restorable, true);
  assert.equal(first.status, 'ok');
  assert.equal(first.reason, 'pull');
  assert.equal(first.label, '');
  assert.equal(first.createdAt, new Date(2026, 0, 1, 12, 0, 0).toISOString());
  assert.deepEqual(first.snapshots, ['settings.json']);
  assert.equal(first.entries, 0);
  const second = list[1];
  assert.equal(second.status, 'failed');
  assert.equal(second.restorable, true);
  assert.equal(second.baselineRevision, 2);
  assert.equal(second.reason, 'push');
  assert.equal(list[2].entries, 1);
  const corrupt = list[3];
  assert.equal(corrupt.legacy, false);
  assert.equal(corrupt.corrupt, true);
  assert.equal(corrupt.restorable, false);
  assert.equal(corrupt.createdAt, new Date(2025, 0, 2, 0, 0, 0).toISOString());
  const legacy = list[4];
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.restorable, false);
  assert.equal(legacy.createdAt, new Date(2025, 0, 1, 0, 0, 0).toISOString());

  assert.deepEqual(backups.listBackups({ limit: 2 }).map((item) => item.id), [b3.id, b2.id]);
  assert.deepEqual(backups.listBackups({ limit: 0 }), []);
  assert.equal(backups.listBackups({ limit: 50 }).length, 5);

  assert.throws(() => backups.readBackup('20250101000000'), /invalid backup id/);
  const legacyRead = backups.verifyBackup('20250101000000');
  assert.equal(legacyRead.ok, false);
  assert.equal(legacyRead.manifest, null);
  const legacyDir = join(base, '20250101000000-abcdef');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'state.json'), '{}');
  assert.throws(() => backups.readBackup('20250101000000-abcdef'), /manifest/);
  const legacyCheck = rollback.verifyRestorable({ id: '20250101000000-abcdef' });
  assert.equal(legacyCheck.ok, false);
  assert.ok(legacyCheck.errors.some((e) => e.includes('manifest')));
});

test('restoreFileSection restores recorded files atomically and removes created paths', async () => {
  const home = useHome('restore');
  const root = join(home, 'root');
  mkdirSync(root, { recursive: true });
  const session = await backups.BackupSession.create({ state: makeState(), now: T0 });
  session.recordFile({ section: 'files', path: 'notes/a.txt', content: 'old a' });
  session.recordFile({ section: 'files', path: 'notes/sub/b.txt', content: Buffer.from('old b') });
  session.recordFile({ section: 'settings', path: 'unrelated.txt', content: 'settings only' });
  session.recordCreated({ section: 'files', path: 'created/c.txt' });
  session.recordCreated({ section: 'files', path: 'never-existed.txt' });
  session.finalize({ status: 'ok' });

  mkdirSync(join(root, 'notes', 'sub'), { recursive: true });
  mkdirSync(join(root, 'created'), { recursive: true });
  writeFileSync(join(root, 'notes', 'a.txt'), 'new a');
  writeFileSync(join(root, 'notes', 'sub', 'b.txt'), 'new b');
  writeFileSync(join(root, 'notes', 'keep.txt'), 'keep me');
  writeFileSync(join(root, 'created', 'c.txt'), 'created by sync');

  const backup = backups.readBackup(session.id);
  const res = rollback.restoreFileSection(backup, 'files', root);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.restored, ['notes/a.txt', 'notes/sub/b.txt']);
  assert.deepEqual(res.removed, ['created/c.txt']);
  assert.equal(readFileSync(join(root, 'notes', 'a.txt'), 'utf8'), 'old a');
  assert.equal(readFileSync(join(root, 'notes', 'sub', 'b.txt'), 'utf8'), 'old b');
  assert.equal(readFileSync(join(root, 'notes', 'keep.txt'), 'utf8'), 'keep me');
  assert.equal(existsSync(join(root, 'created', 'c.txt')), false);
  assert.equal(existsSync(join(root, 'unrelated.txt')), false, 'other sections must not be restored');
  assert.equal(readdirSync(join(root, 'notes')).some((name) => name.includes('.tmp-')), false, 'no temp files left behind');

  // removeCreated:false 保留运行期间新建的文件
  writeFileSync(join(root, 'notes', 'a.txt'), 'newer a');
  writeFileSync(join(root, 'created', 'c.txt'), 'again');
  const res2 = rollback.restoreFileSection(backup, 'files', root, { removeCreated: false });
  assert.deepEqual(res2.errors, []);
  assert.deepEqual(res2.removed, []);
  assert.equal(readFileSync(join(root, 'notes', 'a.txt'), 'utf8'), 'old a');
  assert.equal(existsSync(join(root, 'created', 'c.txt')), true);

  // 再次回滚：新建文件已不存在不算错误
  const res3 = rollback.restoreFileSection(backup, 'files', root);
  assert.deepEqual(res3.errors, []);
  assert.deepEqual(res3.removed, ['created/c.txt']);

  // 备份文件缺失：单文件失败只进 errors，其余照常恢复
  rmSync(join(session.dir, 'files', 'files', 'notes', 'a.txt'));
  writeFileSync(join(root, 'notes', 'a.txt'), 'newest a');
  writeFileSync(join(root, 'notes', 'sub', 'b.txt'), 'newest b');
  writeFileSync(join(root, 'created', 'c.txt'), 'created again');
  const res4 = rollback.restoreFileSection(backup, 'files', root);
  assert.equal(res4.errors.length, 1);
  assert.ok(res4.errors[0].includes('notes/a.txt'), 'error must name the failed path: ' + res4.errors.join('; '));
  assert.deepEqual(res4.restored, ['notes/sub/b.txt']);
  assert.deepEqual(res4.removed, ['created/c.txt']);
  assert.equal(readFileSync(join(root, 'notes', 'a.txt'), 'utf8'), 'newest a');
  assert.equal(readFileSync(join(root, 'notes', 'sub', 'b.txt'), 'utf8'), 'old b');
});

test('restoreFileSection rejects entries that would escape the restore root', () => {
  const home = useHome('restore-traversal');
  const dir = join(home, 'one-pack', 'backups', '20990101000000-abcdef');
  mkdirSync(dir, { recursive: true });
  const root = join(home, 'safe-root');
  mkdirSync(root, { recursive: true });
  const outsideCreated = join(home, 'created-escape.txt');
  writeFileSync(outsideCreated, 'must stay');
  const backup = {
    id: '20990101000000-abcdef',
    dir,
    manifest: {
      schema: 1,
      id: '20990101000000-abcdef',
      status: 'ok',
      createdAt: T0.toISOString(),
      entries: [
        { at: T0.toISOString(), op: 'file', section: 'files', path: '../escape.txt', sha256: '0'.repeat(64), size: 1, kind: 'file' },
        { at: T0.toISOString(), op: 'file', section: 'files', path: '/abs/escape.txt', sha256: '0'.repeat(64), size: 1, kind: 'file' },
        { at: T0.toISOString(), op: 'create', section: 'files', path: '../created-escape.txt', sha256: null, size: 0, kind: 'created' },
        { at: T0.toISOString(), op: 'create', section: 'files', path: '/abs/created-escape.txt', sha256: null, size: 0, kind: 'created' },
      ],
    },
  };
  const res = rollback.restoreFileSection(backup, 'files', root);
  assert.equal(res.restored.length, 0);
  assert.equal(res.removed.length, 0);
  assert.equal(res.errors.length, 4);
  assert.ok(res.errors.every((e) => e.includes('invalid relative path')));
  assert.equal(existsSync(join(home, 'escape.txt')), false);
  assert.equal(existsSync(outsideCreated), true, 'created path outside root must never be removed');
  assert.throws(() => rollback.restoreFileSection(backup, 'files', ''), /root/);
});

test('rollbackTouched runs touched sections in reverse order, awaits handlers and collects errors', async () => {
  useHome('touched');
  const session = await backups.BackupSession.create({ state: makeState(), now: T0 });
  session.recordFile({ section: 'files', path: 'a.txt', content: 'a' });
  session.finalize({ status: 'ok' });
  const backup = backups.readBackup(session.id);
  const calls = [];
  const handlers = {
    settings: (section, b) => { calls.push(section); assert.equal(b.id, session.id); },
    skills: async (section, b) => { await Promise.resolve(); calls.push(section); assert.equal(b, backup); },
    files: async (section, b) => { await new Promise((resolve) => setImmediate(resolve)); calls.push(section); assert.equal(b.dir, session.dir); },
  };
  const order = ['settings', 'skills', 'files'];
  const res = await rollback.rollbackTouched({ backup, touched: ['settings', 'skills', 'files'], handlers, order });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.rolledBack, ['files', 'skills', 'settings']);
  assert.deepEqual(calls, ['files', 'skills', 'settings']);

  calls.length = 0;
  const partial = await rollback.rollbackTouched({ backup, touched: new Set(['settings', 'files']), handlers, order });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.rolledBack, ['files', 'settings']);
  assert.deepEqual(calls, ['files', 'settings']);

  calls.length = 0;
  const failingHandlers = {
    settings: (section) => { calls.push(section); },
    skills: async () => { calls.push('skills'); throw new Error('async boom'); },
    files: () => { calls.push('files'); throw new Error('disk full'); },
  };
  const failed = await rollback.rollbackTouched({ backup, touched: order, handlers: failingHandlers, order });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.rolledBack, ['settings']);
  assert.deepEqual(calls, ['files', 'skills', 'settings']);
  assert.equal(failed.errors.length, 2);
  assert.ok(failed.errors[0].includes('files') && failed.errors[0].includes('disk full'));
  assert.ok(failed.errors[1].includes('skills') && failed.errors[1].includes('async boom'));

  const missing = await rollback.rollbackTouched({ backup, touched: ['sessions', 'settings'], handlers: { settings: () => {} }, order: ['settings', 'sessions'] });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.rolledBack, ['settings']);
  assert.equal(missing.errors.length, 1);
  assert.ok(missing.errors[0].includes('sessions') && missing.errors[0].includes('no rollback handler'));

  const none = await rollback.rollbackTouched({ backup, touched: [], handlers, order });
  assert.equal(none.ok, true);
  assert.deepEqual(none.rolledBack, []);
  assert.deepEqual(none.errors, []);
});

test('verifyRestorable checks status and entries, and legacy backups are not restorable', async () => {
  useHome('restorable');
  const state = makeState();
  const open = await backups.BackupSession.create({ state, now: T0 });
  open.recordFile({ section: 'files', path: 'a.txt', content: 'a' });
  const openCheck = rollback.verifyRestorable(open);
  assert.equal(openCheck.ok, false);
  assert.ok(openCheck.errors.some((e) => e.includes('open')));
  open.finalize({ status: 'ok' });
  const okCheck = rollback.verifyRestorable(backups.readBackup(open.id));
  assert.equal(okCheck.ok, true);
  assert.deepEqual(okCheck.errors, []);
  assert.equal(okCheck.manifest.id, open.id);

  const failed = await backups.BackupSession.create({ state, now: T0 });
  failed.recordFile({ section: 'files', path: 'b.txt', content: 'b' });
  failed.markFailed(new Error('boom'));
  const failedCheck = rollback.verifyRestorable({ id: failed.id });
  assert.equal(failedCheck.ok, true, 'failed (finalized) backups stay restorable: ' + failedCheck.errors.join('; '));

  const backup = backups.readBackup(open.id);
  const badPath = rollback.verifyRestorable({
    dir: backup.dir,
    manifest: {
      ...backup.manifest,
      entries: [...backup.manifest.entries, { at: T0.toISOString(), op: 'file', section: 'files', path: '../evil.txt', sha256: '0'.repeat(64), size: 1, kind: 'file' }],
    },
  });
  assert.equal(badPath.ok, false);
  assert.ok(badPath.errors.some((e) => e.includes('invalid path')));
  const missingFile = rollback.verifyRestorable({
    dir: backup.dir,
    manifest: {
      ...backup.manifest,
      entries: [...backup.manifest.entries, { at: T0.toISOString(), op: 'file', section: 'files', path: 'missing.txt', sha256: '0'.repeat(64), size: 1, kind: 'file' }],
    },
  });
  assert.equal(missingFile.ok, false);
  assert.ok(missingFile.errors.some((e) => e.includes('stored backup file is missing')));
  const badStatus = rollback.verifyRestorable({ dir: backup.dir, manifest: { ...backup.manifest, status: 'weird' } });
  assert.equal(badStatus.ok, false);
  assert.ok(badStatus.errors.some((e) => e.includes('unexpected backup status')));
  const nullCheck = rollback.verifyRestorable(null);
  assert.equal(nullCheck.ok, false);
  assert.equal(nullCheck.manifest, null);

  const legacyDir = join(paths.backupsDir(), '20250101000000-abcdef');
  mkdirSync(legacyDir, { recursive: true });
  const legacy = rollback.verifyRestorable({ id: '20250101000000-abcdef' });
  assert.equal(legacy.ok, false);
  assert.ok(legacy.errors.some((e) => e.includes('manifest')));
});
