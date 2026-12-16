// One Pack · 回滚（把备份中的文件/分区恢复到本地）
// 只依赖 Node 内置模块。模块 API：
//   restoreFileSection(backup, section, root, {removeCreated = true})
//     -> {restored: string[], removed: string[], errors: string[]}
//     backup 可为 readBackup(id) 的返回值 {id, dir, manifest, journal}，或 {dir, manifest}，或纯 manifest（id 可推导目录）。
//     把 manifest.entries（缺失时退回 journal）中该 section 的 op:'file' 记录原子写回 root 下相对路径；
//     removeCreated=true 时删除 op:'create' 记录的路径（不存在则忽略；同路径既记文件又记新建时以恢复内容为准）。
//     相对路径必须落在 root 内；越界、stored 文件缺失、校验失败、读写失败只进 errors，不抛出。
//   rollbackTouched({backup, touched, handlers, order}) -> Promise<{ok, errors: string[], rolledBack: string[]}>
//     order 中命中 touched 的分区按倒序调用 handler(section, backup)（sync/async 均可）；
//     touched 可为数组 / Set / {section: truthy} 对象；order 省略时按 touched 顺序倒序。
//     handler 抛错只记入 errors（'<section>: <message>'）并继续其余分区；命中但没有 handler 也记错。
//   verifyRestorable(backup) -> {ok, errors: string[], manifest}
//     回滚前置检查：manifest schema/status（open 不可回滚，ok/failed 可）、entries 结构合法、
//     state.json 与已记录文件存在；不重算哈希（完整性校验请用 backups.verifyBackup）。
// 所有 errors[] 元素均为可读字符串。
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backupPathFor, isValidBackupId, isValidSection } from './backups.mjs';
import { ensureDir, fileExists, isPlainObject, readJson, safeRelPath, sha256 } from './util.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function resolveInside(root, parts) {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return target;
}

/** 原子写文件：同目录临时文件 + rename。 */
function writeAtomicFile(target, data) {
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

/** 归一化 backup 入参：接受 readBackup 结果 / {dir, manifest} / 纯 manifest。 */
function resolveBackup(backup) {
  if (!backup || typeof backup !== 'object') throw new TypeError('backup is required');
  let manifest = isPlainObject(backup.manifest) ? backup.manifest : null;
  let dir = typeof backup.dir === 'string' && backup.dir ? backup.dir : null;
  let id = typeof backup.id === 'string' ? backup.id : null;
  if (!manifest && backup.schema === 1 && Array.isArray(backup.entries)) manifest = backup;
  if (!id && manifest && typeof manifest.id === 'string') id = manifest.id;
  if (!dir && id) {
    if (!isValidBackupId(id)) throw new Error('backup id is invalid and no backup directory was provided: ' + JSON.stringify(id));
    dir = backupPathFor(id);
  }
  if (!dir) throw new Error('backup directory is not available');
  if (!manifest) {
    const loaded = readJson(join(dir, 'manifest.json'), null);
    if (isPlainObject(loaded)) manifest = loaded;
  }
  if (!manifest) throw new Error('backup manifest is not available');
  return { id: id || manifest.id || null, dir, manifest };
}

/** 取该分区的记录：优先 manifest.entries，缺失/为空时退回 journal。 */
function sectionEntries(manifest, journal, section) {
  const source = Array.isArray(manifest.entries) && manifest.entries.length > 0
    ? manifest.entries
    : (Array.isArray(journal) ? journal : []);
  return source.filter((entry) => isPlainObject(entry) && entry.section === section);
}

/**
 * 恢复一个分区记录的全部文件到 root，并按需删除 recordCreated 记录的路径。
 * 返回 {restored, removed, errors}；单个文件失败只记入 errors，不抛出。
 */
export function restoreFileSection(backup, section, root, { removeCreated = true } = {}) {
  const resolved = resolveBackup(backup);
  if (!isValidSection(section)) throw new Error('invalid section: ' + JSON.stringify(section));
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('restore root directory is required');
  const rootDir = resolve(root);
  const journal = backup && Array.isArray(backup.journal) ? backup.journal : null;
  const entries = sectionEntries(resolved.manifest, journal, section);
  const errors = [];
  const restored = [];
  const removed = [];
  const fileTargets = new Map();
  const createdRels = new Set();
  for (const entry of entries) {
    const isCreate = entry.op === 'create' || entry.kind === 'created';
    if (!isCreate && entry.op !== 'file') continue;
    const rel = safeRelPath(entry.path);
    if (!rel) {
      errors.push(section + '/' + String(entry.path) + ': invalid relative path (path traversal rejected)');
      continue;
    }
    if (isCreate) {
      createdRels.add(rel);
    } else {
      fileTargets.set(rel, entry);
    }
  }
  const fileRels = new Set(fileTargets.keys());
  for (const [rel, entry] of fileTargets) {
    const target = resolveInside(rootDir, rel.split('/'));
    if (!target) {
      errors.push(section + '/' + rel + ': path escapes restore root');
      continue;
    }
    const stored = resolveInside(resolved.dir, ['files', section, ...rel.split('/')]);
    if (!stored) {
      errors.push(section + '/' + rel + ': stored backup path is invalid');
      continue;
    }
    let buf;
    try {
      buf = readFileSync(stored);
    } catch {
      errors.push(section + '/' + rel + ': stored backup file is missing');
      continue;
    }
    if (typeof entry.sha256 === 'string' && entry.sha256 && sha256(buf) !== entry.sha256) {
      errors.push(section + '/' + rel + ': checksum mismatch in backup');
      continue;
    }
    try {
      writeAtomicFile(target, buf);
      restored.push(rel);
    } catch (err) {
      errors.push(section + '/' + rel + ': ' + errorText(err));
    }
  }
  if (removeCreated) {
    for (const rel of createdRels) {
      if (fileRels.has(rel)) continue;
      const target = resolveInside(rootDir, rel.split('/'));
      if (!target) {
        errors.push(section + '/' + rel + ': created path escapes restore root');
        continue;
      }
      try {
        if (!existsSync(target)) continue;
        if (statSync(target).isDirectory()) {
          errors.push(section + '/' + rel + ': created path is a directory, refusing to remove');
          continue;
        }
        unlinkSync(target);
        removed.push(rel);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        errors.push(section + '/' + rel + ': ' + errorText(err));
      }
    }
  }
  return { restored, removed, errors };
}

function touchedSections(touched) {
  const set = new Set();
  if (!touched) return set;
  if (typeof touched === 'string') {
    if (touched) set.add(touched);
    return set;
  }
  if (Array.isArray(touched) || touched instanceof Set) {
    for (const section of touched) if (typeof section === 'string' && section) set.add(section);
    return set;
  }
  if (isPlainObject(touched)) {
    for (const [key, value] of Object.entries(touched)) if (value && typeof key === 'string' && key) set.add(key);
  }
  return set;
}

/**
 * 按 order 倒序回滚命中的分区：对每个命中分区调用 handlers[section](section, backup)。
 * handler 可 sync/async；抛错或缺失 handler 记入 errors，继续回滚其余分区。
 * 返回 {ok, errors, rolledBack}（rolledBack 按实际成功顺序）。
 */
export async function rollbackTouched({ backup, touched, handlers, order } = {}) {
  const touchedSet = touchedSections(touched);
  const handlerMap = isPlainObject(handlers) ? handlers : {};
  let sequence;
  if (Array.isArray(order)) {
    sequence = order.filter((section) => typeof section === 'string' && section);
  } else if (order && typeof order !== 'string' && typeof order[Symbol.iterator] === 'function') {
    sequence = [...order].filter((section) => typeof section === 'string' && section);
  } else {
    sequence = [...touchedSet];
  }
  const errors = [];
  const rolledBack = [];
  const seen = new Set();
  for (let i = sequence.length - 1; i >= 0; i -= 1) {
    const section = sequence[i];
    if (seen.has(section) || !touchedSet.has(section)) continue;
    seen.add(section);
    const handler = handlerMap[section];
    if (typeof handler !== 'function') {
      errors.push(section + ': no rollback handler registered');
      continue;
    }
    try {
      await handler(section, backup);
      rolledBack.push(section);
    } catch (err) {
      errors.push(section + ': ' + errorText(err));
    }
  }
  return { ok: errors.length === 0, errors, rolledBack };
}

/**
 * 回滚前置检查：manifest status 必须为 ok/failed（open 仍在写入，不可回滚），
 * entries 结构合法，state.json 与每条 file 记录的 stored 文件存在。
 * 返回 {ok, errors, manifest}；不重算文件哈希。
 */
export function verifyRestorable(backup) {
  const errors = [];
  let resolved;
  try {
    resolved = resolveBackup(backup);
  } catch (err) {
    return { ok: false, errors: [errorText(err)], manifest: null };
  }
  const { dir, manifest } = resolved;
  if (manifest.schema !== 1) errors.push('unsupported manifest schema: ' + JSON.stringify(manifest.schema));
  if (manifest.status === 'open') errors.push('backup is still open (not finalized)');
  else if (manifest.status !== 'ok' && manifest.status !== 'failed') errors.push('unexpected backup status: ' + JSON.stringify(manifest.status));
  if (!fileExists(join(dir, 'state.json'))) errors.push('missing state.json');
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
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) { errors.push(entry.section + '/' + rel + ': invalid sha256'); return; }
      if (!Number.isFinite(entry.size) || entry.size < 0) { errors.push(entry.section + '/' + rel + ': invalid size'); return; }
      const stored = resolveInside(dir, ['files', entry.section, ...rel.split('/')]);
      if (!stored) { errors.push(entry.section + '/' + rel + ': stored path escapes backup directory'); return; }
      if (!fileExists(stored)) errors.push(entry.section + '/' + rel + ': stored backup file is missing');
    });
  }
  return { ok: errors.length === 0, errors, manifest };
}
