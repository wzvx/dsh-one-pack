// One Pack · 备份基础（$DSH_HOME/one-pack/backups/<backupId>/）
// 只依赖 Node 内置模块。模块 API（供 orchestrator / rollback 使用）：
//   newBackupId(now = new Date()) -> 'yyyyMMddHHmmss-<6 hex>'（本地时间 + 随机后缀）
//   isValidBackupId(id) -> boolean（严格 /^[0-9]{14}-[a-f0-9]{6}$/）
//   backupPathFor(id) -> 备份目录路径；非法 id / 路径穿越抛错（code: INVALID_BACKUP_ID）
//   isValidSection(section) -> boolean（安全分区名，禁止 / 与 ..）
//   BackupSession.create({state, baseline?, reason='pull', label='', now?, id?}) -> Promise<BackupSession>
//     目录布局：state.json（完整前置 state）、baselines.json（仅 baseline 提供时）、manifest.json、
//     journal.jsonl、files/<section>/<path>（文件内容）、<name>.json（recordJson 快照，如 settings.json）
//     同秒/同 id 冲突时自动换随机后缀重试（最多 100 次）；备份目录尽力 chmod 0700。
//   session.recordFile({section, path, content}) -> {sha256, size}（Buffer|string，存 files/<section>/<path>）
//   session.recordFileFromAbsolute({section, path, abs}) -> {sha256, size}（从绝对路径复制）
//   session.recordCreated({section, path}) -> entry（journal op:'create'，不存内容）
//   session.recordJson(name, value) -> {sha256, size, file}（settings.json / plugins.json 等快照，存备份根目录）
//   session.finalize({status='ok', result}) -> manifest 快照（重写 manifest 并关闭）
//   session.markFailed(error) -> manifest 快照（status:'failed'，已关闭时为 no-op）
//   session.snapshot -> manifest 深拷贝；session.id / dir / manifest / journal / closed
//   listBackups({limit=20}) -> 新到旧列表；无 manifest 的 legacy 目录为 {id, legacy:true, restorable:false, createdAt}
//   readBackup(id) -> {id, dir, manifest, journal}；目录或 manifest 缺失/损坏抛错
//   verifyBackup(id) -> {ok, errors, manifest}（重算已记录文件/快照 sha256，检查 state.json/journal.jsonl 存在）
//   getBackupFile(id, section, path) -> Buffer|null；readBackupJson(id, name) -> 解析后的 JSON|null
// journal.jsonl 每行只写 {at, op, section, path, sha256, size, kind}，绝不写文件内容或密钥值。
// 所有 errors[] 元素均为可读字符串。
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backupsDir } from './paths.mjs';
import {
  deepClone,
  ensureDir,
  isPlainObject,
  nowIso,
  readJson,
  readText,
  safeRelPath,
  sha256,
  stamp,
  writeJson,
} from './util.mjs';

const BACKUP_ID_RE = /^[0-9]{14}-[a-f0-9]{6}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SECTION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const JSON_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*[.]json$/;
const RESERVED_JSON_NAMES = new Set(['state.json', 'manifest.json', 'baselines.json']);
const SNAPSHOT_SECTIONS = { 'settings.json': 'settings', 'plugins.json': 'plugins' };
const MAX_ALLOCATE_ATTEMPTS = 100;

/** 生成新备份 id：yyyyMMddHHmmss-<6 hex>（本地时间；随机后缀避免同秒冲突）。 */
export function newBackupId(now = new Date()) {
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  return stamp(safe) + '-' + randomBytes(3).toString('hex');
}

/** 严格校验备份 id（禁止路径分隔符、大写、长度不符）。 */
export function isValidBackupId(id) {
  return typeof id === 'string' && BACKUP_ID_RE.test(id);
}

/** 备份目录路径；非法 id 抛错（防路径穿越）。 */
export function backupPathFor(id) {
  if (!isValidBackupId(id)) {
    const err = new Error('invalid backup id: ' + JSON.stringify(id));
    err.code = 'INVALID_BACKUP_ID';
    throw err;
  }
  return join(backupsDir(), id);
}

/** 分区名必须是单个安全路径段。 */
export function isValidSection(section) {
  if (typeof section !== 'string' || section.length === 0 || section.length > 100) return false;
  if (section === '.' || section === '..') return false;
  return SECTION_RE.test(section);
}

function assertSection(section) {
  if (!isValidSection(section)) throw new Error('invalid backup section: ' + JSON.stringify(section));
}

function assertRelPath(input) {
  const rel = safeRelPath(input);
  if (!rel) throw new Error('invalid relative path: ' + JSON.stringify(input));
  return rel;
}

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  throw new TypeError('content must be a Buffer or string');
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

/** 把 parts 解析到 root 内；越界/等于 root 返回 null。 */
function resolveInside(root, parts) {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return target;
}

/** 原子写：同目录临时文件 + rename。 */
function writeAtomic(target, data) {
  ensureDir(dirname(target));
  const tmp = target + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    throw err;
  }
}

function assertJsonName(name) {
  if (typeof name !== 'string') throw new Error('invalid snapshot name: ' + JSON.stringify(name));
  const rel = safeRelPath(name);
  if (!rel || rel.includes('/') || !JSON_NAME_RE.test(rel) || RESERVED_JSON_NAMES.has(rel.toLowerCase())) {
    throw new Error('invalid snapshot name: ' + JSON.stringify(name));
  }
  return rel;
}

function jsonSectionFor(name) {
  const mapped = SNAPSHOT_SECTIONS[name];
  if (mapped) return mapped;
  const base = name.slice(0, -'.json'.length);
  return isValidSection(base) ? base : 'json';
}

function baselineRevisionOf(baseline) {
  if (baseline === null || baseline === undefined) return null;
  if (typeof baseline === 'number' || typeof baseline === 'string') return baseline;
  if (!isPlainObject(baseline)) return null;
  for (const key of ['revision', 'rev', 'baselineRevision']) {
    const value = baseline[key];
    if (typeof value === 'number' || typeof value === 'string') return value;
  }
  return null;
}

/** 从目录名 yyyyMMddHHmmss 或 yyyyMMddHHmmss-xxxxxx 解析本地时间（ISO），失败返回 null。 */
function createdAtFromId(id) {
  const m = /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})/.exec(String(id));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  if (date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null;
  return date.toISOString();
}

/** 轻量检查 manifest 是否结构完整且 status 可回滚（ok/failed）。 */
function manifestLooksRestorable(manifest) {
  if (!isPlainObject(manifest) || manifest.schema !== 1) return false;
  if (manifest.status !== 'ok' && manifest.status !== 'failed') return false;
  if (!Array.isArray(manifest.entries)) return false;
  for (const entry of manifest.entries) {
    if (!isPlainObject(entry)) return false;
    if (!isValidSection(entry.section)) return false;
    const rel = safeRelPath(entry.path);
    if (!rel) return false;
    if (entry.op === 'create' || entry.kind === 'created') continue;
    if (entry.op !== 'file') return false;
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) return false;
    if (!Number.isFinite(entry.size) || entry.size < 0) return false;
  }
  return true;
}

export class BackupSession {
  constructor({ id, dir, state, baseline, manifest }) {
    this.id = id;
    this.dir = dir;
    this.manifest = manifest;
    this.journal = [];
    this.closed = false;
    writeJson(join(dir, 'state.json'), state === undefined ? null : state);
    if (baseline !== undefined && baseline !== null) writeJson(join(dir, 'baselines.json'), baseline);
    writeFileSync(join(dir, 'journal.jsonl'), '', { encoding: 'utf8', mode: 0o600 });
    writeJson(join(dir, 'manifest.json'), this.manifest);
  }

  static async create({ state, baseline, reason = 'pull', label = '', now = new Date(), id = null } = {}) {
    ensureDir(backupsDir());
    const date = now instanceof Date ? new Date(now.getTime()) : new Date(now);
    const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
    const createdAt = safeDate.toISOString();
    const forcedId = typeof id === 'string' && isValidBackupId(id) ? id : null;
    let dir = null;
    let finalId = null;
    for (let attempt = 0; attempt < MAX_ALLOCATE_ATTEMPTS; attempt += 1) {
      const candidate = attempt === 0 && forcedId ? forcedId : newBackupId(safeDate);
      const candidateDir = join(backupsDir(), candidate);
      try {
        mkdirSync(candidateDir, { mode: 0o700 });
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
      try { chmodSync(candidateDir, 0o700); } catch { /* 非 POSIX 环境忽略 */ }
      dir = candidateDir;
      finalId = candidate;
      break;
    }
    if (!dir || !finalId) throw new Error('unable to allocate a unique backup directory');
    const stateValue = state === undefined ? null : state;
    const manifest = {
      schema: 1,
      id: finalId,
      createdAt,
      reason: typeof reason === 'string' && reason ? reason : 'pull',
      label: typeof label === 'string' ? label : '',
      device: stateValue && isPlainObject(stateValue) && isPlainObject(stateValue.device) ? deepClone(stateValue.device) : null,
      status: 'open',
      entries: [],
      snapshots: {},
      baselineRevision: baselineRevisionOf(baseline),
    };
    return new BackupSession({ id: finalId, dir, state: stateValue, baseline, manifest });
  }

  /** 当前 manifest 的深拷贝（修改它不会影响会话）。 */
  get snapshot() {
    return deepClone(this.manifest);
  }

  _assertOpen() {
    if (this.closed) throw new Error('backup session is closed: ' + this.id);
  }

  _appendJournal(entry) {
    this.journal.push(entry);
    appendFileSync(join(this.dir, 'journal.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
  }

  _persist() {
    writeJson(join(this.dir, 'manifest.json'), this.manifest);
  }

  _storeBuffer(section, rel, buf) {
    const hash = sha256(buf);
    const size = buf.length;
    const target = resolveInside(this.dir, ['files', section, ...rel.split('/')]);
    if (!target) throw new Error('invalid backup path: ' + section + '/' + rel);
    writeAtomic(target, buf);
    const entry = { at: nowIso(), op: 'file', section, path: rel, sha256: hash, size, kind: 'file' };
    this.manifest.entries.push(entry);
    this._appendJournal(entry);
    this._persist();
    return { sha256: hash, size };
  }

  /** 记录一个文件的覆盖前内容（Buffer 或 string）。返回 {sha256, size}。 */
  recordFile({ section, path, content } = {}) {
    this._assertOpen();
    assertSection(section);
    const rel = assertRelPath(path);
    const buf = toBuffer(content);
    return this._storeBuffer(section, rel, buf);
  }

  /** 从绝对路径读取并记录（与 recordFile 相同的布局与返回值）。 */
  recordFileFromAbsolute({ section, path, abs } = {}) {
    this._assertOpen();
    assertSection(section);
    const rel = assertRelPath(path);
    if (typeof abs !== 'string' || !abs.trim()) throw new Error('absolute source path is required');
    let buf;
    try {
      buf = readFileSync(abs);
    } catch (err) {
      throw new Error('cannot read source file ' + JSON.stringify(abs) + ': ' + errorText(err));
    }
    return this._storeBuffer(section, rel, buf);
  }

  /** 记录运行期间新建的文件（只记路径，不存内容，供回滚删除）。 */
  recordCreated({ section, path } = {}) {
    this._assertOpen();
    assertSection(section);
    const rel = assertRelPath(path);
    const entry = { at: nowIso(), op: 'create', section, path: rel, sha256: null, size: 0, kind: 'created' };
    this.manifest.entries.push(entry);
    this._appendJournal(entry);
    this._persist();
    return deepClone(entry);
  }

  /** 记录 JSON 快照（settings.json / plugins.json 等），写到备份根目录 <name>。 */
  recordJson(name, value) {
    this._assertOpen();
    const rel = assertJsonName(name);
    const json = value === undefined ? null : value;
    let serialized;
    try {
      serialized = JSON.stringify(json, null, 2);
    } catch (err) {
      throw new Error('snapshot ' + rel + ' is not JSON serializable: ' + errorText(err));
    }
    const text = (serialized === undefined ? 'null' : serialized) + '\n';
    const buf = Buffer.from(text, 'utf8');
    const hash = sha256(buf);
    const size = buf.length;
    const target = resolveInside(this.dir, [rel]);
    if (!target) throw new Error('invalid snapshot name: ' + JSON.stringify(name));
    writeAtomic(target, buf);
    const at = nowIso();
    const entry = { at, op: 'json', section: jsonSectionFor(rel), path: rel, sha256: hash, size, kind: 'json' };
    this.manifest.snapshots[rel] = { file: rel, section: entry.section, path: rel, sha256: hash, size, at };
    this._appendJournal(entry);
    this._persist();
    return { sha256: hash, size, file: rel };
  }

  /** 结束备份：写入最终 status/result 并重写 manifest；返回 manifest 快照。 */
  finalize({ status = 'ok', result } = {}) {
    if (this.closed) throw new Error('backup session is already closed: ' + this.id);
    this.manifest.status = typeof status === 'string' && status ? status : 'ok';
    this.manifest.result = result === undefined ? null : result;
    this.manifest.finishedAt = nowIso();
    this._persist();
    this.closed = true;
    return this.snapshot;
  }

  /** 标记失败：status:'failed'、记录 error 文本；已关闭则 no-op 返回当前快照。 */
  markFailed(error) {
    if (this.closed) return this.snapshot;
    const message = error instanceof Error ? (error.message || String(error)) : String(error === undefined ? 'unknown error' : error);
    this.manifest.status = 'failed';
    this.manifest.error = message;
    this.manifest.finishedAt = nowIso();
    this._persist();
    this.closed = true;
    return this.snapshot;
  }
}

/** 读取备份目录内容；非法 id、目录缺失或 manifest 损坏时抛错。 */
export function readBackup(id) {
  const dir = backupPathFor(id);
  let isDir = false;
  try { isDir = statSync(dir).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error('backup not found: ' + id);
  const manifest = readJson(join(dir, 'manifest.json'), null);
  if (!isPlainObject(manifest)) throw new Error('backup manifest missing or invalid: ' + id);
  const journal = [];
  const text = readText(join(dir, 'journal.jsonl'));
  if (typeof text === 'string') {
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const item = JSON.parse(line);
        if (isPlainObject(item)) journal.push(item);
      } catch {
        // 跳过坏行
      }
    }
  }
  return { id, dir, manifest, journal };
}

/** 列出备份（新到旧）。无 manifest 的旧目录标记为 legacy 且不可回滚；坏条目不会抛错。 */
export function listBackups({ limit = 20 } = {}) {
  const base = backupsDir();
  let dirents;
  try {
    dirents = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const id = dirent.name;
    const dir = join(base, id);
    const manifestFile = join(dir, 'manifest.json');
    if (existsSync(manifestFile)) {
      const manifest = readJson(manifestFile, null);
      if (isPlainObject(manifest) && manifest.schema === 1) {
        const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
        const snapshots = isPlainObject(manifest.snapshots) ? Object.keys(manifest.snapshots) : [];
        items.push({
          id,
          dir,
          legacy: false,
          corrupt: false,
          restorable: manifestLooksRestorable(manifest),
          createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : createdAtFromId(id),
          reason: typeof manifest.reason === 'string' ? manifest.reason : '',
          label: typeof manifest.label === 'string' ? manifest.label : '',
          device: isPlainObject(manifest.device) ? manifest.device : null,
          status: typeof manifest.status === 'string' ? manifest.status : 'unknown',
          result: manifest.result === undefined ? null : manifest.result,
          baselineRevision: manifest.baselineRevision === undefined ? null : manifest.baselineRevision,
          entries: entries.length,
          snapshots,
        });
      } else {
        items.push({
          id,
          dir,
          legacy: false,
          corrupt: true,
          restorable: false,
          createdAt: createdAtFromId(id),
          reason: '',
          label: '',
          device: null,
          status: 'corrupt',
          result: null,
          baselineRevision: null,
          entries: 0,
          snapshots: [],
        });
      }
    } else {
      items.push({ id, dir, legacy: true, restorable: false, createdAt: createdAtFromId(id) });
    }
  }
  items.sort((a, b) => {
    const ca = a.createdAt || '';
    const cb = b.createdAt || '';
    if (ca !== cb) return ca < cb ? 1 : -1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  });
  const max = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 20;
  return items.slice(0, max);
}

/** 完整性校验：重算已记录文件与 JSON 快照的 sha256/大小，检查 state.json、journal.jsonl 与文件存在。 */
export function verifyBackup(id) {
  const errors = [];
  let backup;
  try {
    backup = readBackup(id);
  } catch (err) {
    return { ok: false, errors: [errorText(err)], manifest: null };
  }
  const { dir, manifest } = backup;
  if (manifest.schema !== 1) errors.push('unsupported manifest schema: ' + JSON.stringify(manifest.schema));
  if (manifest.id !== id) errors.push('manifest id does not match directory id');
  if (!existsSync(join(dir, 'state.json'))) errors.push('missing state.json');
  if (!existsSync(join(dir, 'journal.jsonl'))) errors.push('missing journal.jsonl');
  if (!Array.isArray(manifest.entries)) {
    errors.push('manifest.entries is not an array');
  } else {
    manifest.entries.forEach((entry, index) => {
      const label = 'entry[' + index + ']';
      if (!isPlainObject(entry)) { errors.push(label + ': invalid entry'); return; }
      if (!isValidSection(entry.section)) { errors.push(label + ': invalid section ' + JSON.stringify(entry.section)); return; }
      const rel = safeRelPath(entry.path);
      if (!rel) { errors.push(label + ': invalid path ' + JSON.stringify(entry.path)); return; }
      if (entry.op === 'create' || entry.kind === 'created') return;
      if (entry.op !== 'file') { errors.push(label + ' ' + entry.section + '/' + rel + ': unknown op ' + JSON.stringify(entry.op)); return; }
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) { errors.push(label + ' ' + entry.section + '/' + rel + ': invalid sha256'); return; }
      if (!Number.isFinite(entry.size) || entry.size < 0) { errors.push(label + ' ' + entry.section + '/' + rel + ': invalid size'); return; }
      const target = resolveInside(dir, ['files', entry.section, ...rel.split('/')]);
      if (!target) { errors.push(label + ' ' + entry.section + '/' + rel + ': stored path escapes backup directory'); return; }
      let buf;
      try { buf = readFileSync(target); } catch { errors.push(entry.section + '/' + rel + ': stored file is missing'); return; }
      if (sha256(buf) !== entry.sha256) errors.push(entry.section + '/' + rel + ': sha256 mismatch');
      if (buf.length !== entry.size) errors.push(entry.section + '/' + rel + ': size mismatch');
    });
  }
  if (!isPlainObject(manifest.snapshots)) {
    errors.push('manifest.snapshots is not an object');
  } else {
    for (const [name, meta] of Object.entries(manifest.snapshots)) {
      if (!isPlainObject(meta)) { errors.push('snapshot ' + name + ': invalid metadata'); continue; }
      const file = typeof meta.file === 'string' ? meta.file : name;
      const rel = safeRelPath(file);
      if (!rel) { errors.push('snapshot ' + name + ': invalid path'); continue; }
      const target = resolveInside(dir, rel.split('/'));
      if (!target) { errors.push('snapshot ' + name + ': path escapes backup directory'); continue; }
      let buf;
      try { buf = readFileSync(target); } catch { errors.push('snapshot ' + name + ': stored file is missing'); continue; }
      if (typeof meta.sha256 === 'string' && sha256(buf) !== meta.sha256) errors.push('snapshot ' + name + ': sha256 mismatch');
      if (Number.isFinite(meta.size) && buf.length !== meta.size) errors.push('snapshot ' + name + ': size mismatch');
    }
  }
  return { ok: errors.length === 0, errors, manifest };
}

/** 读取备份中某个分区文件的原内容；id/分区/路径非法或文件缺失返回 null。 */
export function getBackupFile(id, section, path) {
  let dir;
  try { dir = backupPathFor(id); } catch { return null; }
  if (!isValidSection(section)) return null;
  const rel = safeRelPath(path);
  if (!rel) return null;
  const target = resolveInside(dir, ['files', section, ...rel.split('/')]);
  if (!target) return null;
  try { return readFileSync(target); } catch { return null; }
}

/** 读取备份目录下的 JSON 文件（如 settings.json / plugins.json / state.json）；失败返回 null。 */
export function readBackupJson(id, name) {
  let dir;
  try { dir = backupPathFor(id); } catch { return null; }
  const rel = safeRelPath(name);
  if (!rel) return null;
  const target = resolveInside(dir, rel.split('/'));
  if (!target) return null;
  const text = readText(target);
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}
