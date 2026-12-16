// One Pack · 同步基线（P1-5 基础层）
// 只依赖 Node 内置模块与 lib/util.mjs / lib/paths.mjs。
// 本模块提供两类东西：
//   1. baselines.json 的规范化结构与 BaselineStore（唯一落盘入口）；
//   2. 纯函数规划器（computeFilePlan / computeSettingsPlan）与脏检查辅助函数。
// 规划器只返回动作/冲突/通知/下一版基线，不携带任何文件内容或配置值。
import { join } from 'node:path';
import {
  deepClone,
  isPlainObject,
  isSecretPath,
  nowIso,
  readJson,
  sha256,
  writeJson,
} from './util.mjs';
import { stateDir } from './paths.mjs';

export const BASELINE_SCHEMA = 1;

/** 敏感字段在远端 override 里的脱敏占位符。 */
const MASK = '***';

/** 文件树型分区（结构相同：complete + items）。 */
export const FILE_SECTIONS = ['skills'];
const SECTIONS = ['settings', ...FILE_SECTIONS, 'plugins'];

/** baselines.json 路径：$DSH_HOME/one-pack/baselines.json */
export function baselinePath() {
  return join(stateDir(), 'baselines.json');
}

// ---------------------------------------------------------------------------
// 基础结构
// ---------------------------------------------------------------------------

export function emptyBaseline(now = nowIso()) {
  return { schema: BASELINE_SCHEMA, revision: 0, updatedAt: now, sections: {} };
}

function toRevision(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

function safeClone(value) {
  try {
    return deepClone(value);
  } catch {
    return null;
  }
}

/** 规范化 {path: hash} 指纹表：只保留 string 值。 */
function normalizeFingerprintMap(value) {
  const out = {};
  if (!isPlainObject(value)) return out;
  for (const [key, hash] of Object.entries(value)) {
    if (typeof hash === 'string') out[key] = hash;
  }
  return out;
}

/** 规范化文件树基线条目。 */
function normalizeBaselineItem(item) {
  const src = isPlainObject(item) ? item : {};
  return {
    remoteSha: typeof src.remoteSha === 'string' ? src.remoteSha : null,
    localSha: typeof src.localSha === 'string' ? src.localSha : null,
    remoteDeleted: src.remoteDeleted === true,
  };
}

function normalizeSettingsEntry(entry) {
  const src = isPlainObject(entry) ? entry : {};
  return {
    remote: normalizeFingerprintMap(src.remote),
    local: normalizeFingerprintMap(src.local),
  };
}

function normalizeFileSection(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const items = {};
  if (isPlainObject(src.items)) {
    for (const [key, value] of Object.entries(src.items)) {
      if (!isPlainObject(value)) continue;
      items[key] = normalizeBaselineItem(value);
    }
  }
  return { complete: src.complete === true, items };
}

function normalizeSettingsSection(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const entries = {};
  if (isPlainObject(src.entries)) {
    for (const [key, value] of Object.entries(src.entries)) {
      if (!isPlainObject(value)) continue;
      entries[key] = normalizeSettingsEntry(value);
    }
  }
  return { complete: src.complete === true, entries };
}

function normalizePluginsSection(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const bundles = {};
  if (isPlainObject(src.bundles)) {
    for (const [key, value] of Object.entries(src.bundles)) {
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
      const cloned = safeClone(value);
      if (cloned === null && value !== null) continue;
      bundles[key] = cloned;
    }
  }
  const out = { complete: src.complete === true, bundles };
  // fingerprint 是可选字段：调用方若写入字符串指纹则原样保留，便于脏检查比较。
  if (typeof src.fingerprint === 'string') out.fingerprint = src.fingerprint;
  return out;
}

/**
 * 把任意输入规范化为 schema 1 基线结构。
 * 未知/非法内容一律降级为空值；revision 始终为 >=0 的整数；updatedAt 非法时补当前时间。
 * 已知分区始终存在；sessions 永不进入基线。
 */
export function normalizeBaseline(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const rawSections = isPlainObject(src.sections) ? src.sections : {};
  const sections = {
    settings: normalizeSettingsSection(rawSections.settings),
    plugins: normalizePluginsSection(rawSections.plugins),
  };
  for (const name of FILE_SECTIONS) sections[name] = normalizeFileSection(rawSections[name]);
  return {
    schema: BASELINE_SCHEMA,
    revision: toRevision(src.revision),
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : nowIso(),
    sections,
  };
}

/** 下一次 revision（只在 caller 显式使用时才 +1；BaselineStore 不自动递增）。 */
export function nextRevision(baseline) {
  return toRevision(isPlainObject(baseline) ? baseline.revision : 0) + 1;
}

// ---------------------------------------------------------------------------
// BaselineStore
// ---------------------------------------------------------------------------

export class BaselineStore {
  constructor({ file = baselinePath() } = {}) {
    this.file = file;
  }

  /** 读取并规范化；文件不存在/损坏时返回 emptyBaseline()，不落盘（纯读）。 */
  read() {
    const raw = readJson(this.file, null);
    if (raw === null) return emptyBaseline();
    return normalizeBaseline(raw);
  }

  /** 规范化后原子写入；返回写入的规范化对象。 */
  write(baseline) {
    const normalized = normalizeBaseline(baseline);
    writeJson(this.file, normalized);
    return normalized;
  }

  /** 读 -> 克隆 -> 交给 mutator（可就地改或返回新对象）-> 写。不自动改 revision/updatedAt。 */
  update(mutator) {
    if (typeof mutator !== 'function') throw new TypeError('BaselineStore.update 需要函数 mutator');
    const current = this.read();
    const draft = deepClone(current);
    const result = mutator(draft);
    const next = result === undefined ? draft : result;
    return this.write(next);
  }

  /** 重置为空基线（revision 归零）。 */
  reset() {
    return this.write(emptyBaseline());
  }
}

// ---------------------------------------------------------------------------
// 叶子指纹（settings）
// ---------------------------------------------------------------------------

/** 对文本/值求 sha256；string 按 utf8 原样，其余按 JSON 文本。 */
export function sha256Text(value) {
  if (typeof value === 'string') return sha256(value);
  if (value === undefined) return sha256('undefined');
  const text = JSON.stringify(value);
  return sha256(text === undefined ? 'null' : text);
}

function isExcludedPath(path, excludes) {
  for (const rule of excludes) {
    if (rule instanceof RegExp) {
      if (rule.test(path)) return true;
      continue;
    }
    if (typeof rule !== 'string' || rule === '') continue;
    if (rule.endsWith('*')) {
      if (path.startsWith(rule.slice(0, -1))) return true;
      continue;
    }
    if (path === rule || path.startsWith(`${rule}.`)) return true;
  }
  return false;
}

function walkLeaves(value, trail, out, opts) {
  // 脱敏占位在任何层级都跳过
  if (value === MASK) return;
  if (trail.length > 0 && opts.skipSecretPaths && isSecretPath(trail)) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkLeaves(item, [...trail, String(index)], out, opts));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      walkLeaves(child, [...trail, key], out, opts);
    }
    return;
  }
  if (value === undefined) return;
  // 根节点是标量时没有字段路径，忽略
  if (trail.length === 0) return;
  const path = trail.join('.');
  if (isExcludedPath(path, opts.exclude)) return;
  out[path] = sha256Text(value);
}

/**
 * 把对象叶子拍平成 {path: sha256}。
 * 默认跳过：值为 '***' 的脱敏叶子、像密钥的字段路径（util.isSecretPath，避免本机明文与远端脱敏值永远不等）、
 * 以及 options.exclude 指定的路径（字符串为精确/前缀匹配，末尾 '*' 为前缀，或 RegExp）。
 * 空对象/空数组不产生叶子。
 */
export function fingerprintLeaves(obj, options = {}) {
  const opts = Array.isArray(options) ? { exclude: options } : isPlainObject(options) ? options : {};
  const out = {};
  walkLeaves(obj, [], out, {
    skipSecretPaths: opts.includeSecretPaths !== true,
    exclude: Array.isArray(opts.exclude) ? opts.exclude : [],
  });
  return out;
}

/** settings override 的非脱敏叶子指纹（跳过 '***'、密钥字段路径与空父对象）。 */
export function flattenSettingsLeaves(override) {
  return fingerprintLeaves(override, { includeSecretPaths: false });
}

// ---------------------------------------------------------------------------
// 规划器公共工具
// ---------------------------------------------------------------------------

function sameMap(a, b) {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function sortMap(map) {
  const out = {};
  for (const key of Object.keys(map).sort()) out[key] = map[key];
  return out;
}

function normalizeResolutionValue(value) {
  return value === 'remote' || value === 'local' ? value : null;
}

/**
 * 解析某个冲突项的处置方向。
 * resolutions 可以是 'all-local' / 'all-remote'，或对象
 * {"$default"?: 'local'|'remote', "section:path": 'local'|'remote'}。
 * 缺省回落到 defaultResolution（默认 'local'）。
 */
function resolveChoice(resolutions, section, key, defaultResolution) {
  const fallback = defaultResolution === 'remote' ? 'remote' : 'local';
  if (resolutions === 'all-local' || resolutions === 'all-remote') {
    return resolutions === 'all-remote' ? 'remote' : 'local';
  }
  if (typeof resolutions === 'string') {
    const direct = normalizeResolutionValue(resolutions);
    if (direct) return direct;
  }
  if (isPlainObject(resolutions)) {
    const exact = normalizeResolutionValue(resolutions[`${section}:${key}`]);
    if (exact) return exact;
    const global = normalizeResolutionValue(resolutions.$default);
    if (global) return global;
  }
  return fallback;
}

function itemSha(item) {
  if (typeof item === 'string') return item;
  if (isPlainObject(item) && typeof item.sha256 === 'string') return item.sha256;
  return null;
}

function cloneBaselineItem(item) {
  return { remoteSha: item.remoteSha, localSha: item.localSha, remoteDeleted: item.remoteDeleted === true };
}

function cloneSettingsEntry(entry) {
  return { remote: { ...entry.remote }, local: { ...entry.local } };
}

// ---------------------------------------------------------------------------
// 文件树型分区规划器
// ---------------------------------------------------------------------------

/**
 * 纯函数：根据基线/远端/本机文件清单计算文件树型分区（skills）的同步计划。
 *
 * 输入：
 *   section        分区名（写入 conflicts/deletions 项）
 *   baselineItems  {[relPath]: {remoteSha, localSha, remoteDeleted}}
 *   remoteItems    {[relPath]: {sha256, size}}
 *   localItems     {[relPath]: {sha256, size}}
 *   resolutions    'all-local'|'all-remote'|{'$default'?, 'section:path'?}
 *   defaultResolution 冲突默认方向（默认 'local'）
 *
 * 返回：{actions, conflicts, deletions, notices, warnings, nextBaselineItems}
 *   actions: {kind:'add', path, remoteSha} | {kind:'update', path, reason?}（不会产生删除动作）
 *   conflicts: {section, key:path, path, reason, changedPaths:[path], remoteSha, localSha, defaultResolution}
 *   deletions: {section, key:path, path, reason:'remote-deleted', conflict, applied, changedPaths:[path], remoteSha, localSha, defaultResolution}
 *   notices: {code, path, message}（code: REMOTE_DELETED / BASELINE_ENTRY_REMOVED）
 *   warnings: 字符串数组（当前仅 NO_BASELINE）
 *   nextBaselineItems: 下一版该分区 items（remote-deleted 条目会保留并标记 remoteDeleted）
 */
export function computeFilePlan({
  section,
  baselineItems = {},
  remoteItems = {},
  localItems = {},
  resolutions = null,
  defaultResolution = 'local',
} = {}) {
  const sec = String(section ?? '');
  const baseIn = isPlainObject(baselineItems) ? baselineItems : {};
  const remoteIn = isPlainObject(remoteItems) ? remoteItems : {};
  const localIn = isPlainObject(localItems) ? localItems : {};
  const defRes = defaultResolution === 'remote' ? 'remote' : 'local';
  const actions = [];
  const conflicts = [];
  const deletions = [];
  const notices = [];
  const warnings = [];
  const nextBaselineItems = {};

  const paths = Array.from(
    new Set([...Object.keys(baseIn), ...Object.keys(remoteIn), ...Object.keys(localIn)]),
  ).sort();

  for (const path of paths) {
    const base = isPlainObject(baseIn[path]) ? normalizeBaselineItem(baseIn[path]) : null;
    const remoteSha = itemSha(remoteIn[path]);
    const localSha = itemSha(localIn[path]);

    // 本机缺失 + 远端存在 => 下发新增
    if (localSha === null && remoteSha !== null) {
      actions.push({ kind: 'add', path, remoteSha });
      nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
      continue;
    }

    // 本机存在 + 远端缺失：永远保留本机，不自动删除；用户手动删除后由下一次同步收敛。
    if (localSha !== null && remoteSha === null) {
      if (!base) continue; // 本机独有且无基线 => 忽略，不进入基线
      notices.push({
        code: 'REMOTE_DELETED',
        path,
        message: `远端已删除 ${path}，本机保留；如需删除请手动操作`,
      });
      deletions.push({
        section: sec,
        key: path,
        path,
        reason: 'remote-deleted',
        conflict: false,
        applied: false,
        changedPaths: [path],
        remoteSha: null,
        localSha,
        defaultResolution: defRes,
      });
      nextBaselineItems[path] = { remoteSha: base.remoteSha ?? null, localSha, remoteDeleted: true };
      continue;
    }

    // 两边都缺
    if (localSha === null && remoteSha === null) {
      if (base) {
        notices.push({
          code: 'BASELINE_ENTRY_REMOVED',
          path,
          message: `远端与本机都不存在 ${path}，已从基线移除`,
        });
      }
      continue;
    }

    // 两边都在
    if (!base) {
      if (remoteSha === localSha) {
        nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
      } else {
        warnings.push('NO_BASELINE');
        actions.push({ kind: 'update', path, reason: 'no-baseline' });
        nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
      }
      continue;
    }

    const remoteDeleted = base.remoteDeleted === true;
    // 远端「重新出现」时视作相对旧 remoteSha 发生了变化
    const remoteChanged = remoteDeleted ? true : remoteSha !== base.remoteSha;
    const localChanged = localSha !== base.localSha;

    // 两边内容相同 => 无需动作，直接对齐基线
    if (remoteSha === localSha) {
      nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
      continue;
    }
    if (!remoteChanged && !localChanged) {
      nextBaselineItems[path] = { remoteSha, localSha, remoteDeleted: false };
      continue;
    }
    if (remoteChanged && !localChanged) {
      actions.push({ kind: 'update', path });
      nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
      continue;
    }

    // 本机改了（或两边都改了）=> 冲突
    let reason;
    if (remoteDeleted) {
      reason = remoteSha !== base.remoteSha ? 'both-changed' : 'local-changed';
    } else {
      reason = remoteChanged ? 'both-changed' : 'local-changed';
    }
    conflicts.push({
      section: sec,
      key: path,
      path,
      reason,
      changedPaths: [path],
      remoteSha,
      localSha,
      defaultResolution: defRes,
    });
    const choice = resolveChoice(resolutions, sec, path, defRes);
    if (choice === 'remote') {
      actions.push({ kind: 'update', path });
      nextBaselineItems[path] = { remoteSha, localSha: remoteSha, remoteDeleted: false };
    } else {
      // 选本机 => 基线保持原样（下一次同步仍可继续解决）
      nextBaselineItems[path] = cloneBaselineItem(base);
    }
  }

  return { actions, conflicts, deletions, notices, warnings, nextBaselineItems };
}

// ---------------------------------------------------------------------------
// settings 分区规划器
// ---------------------------------------------------------------------------

/**
 * 纯函数：根据基线/远端/本机 override 计算 settings 同步计划。
 *
 * 输入：
 *   baselineEntries {[entry]: {remote:{path:hash}, local:{path:hash}}}
 *   remoteEntries   {[entry]: {override}}（远端 override，敏感字段为 '***'）
 *   localEntries    {[entry]: {override}}（本机完整 override，可能含明文敏感值）
 *   resolutions / defaultResolution 同 computeFilePlan
 *
 * 返回：{actions, conflicts, notices, warnings, nextBaselineEntries}
 *   actions: {kind:'update', entry, changedPaths, reason?:'no-baseline'}
 *   conflicts: {section:'settings', key:entry, entry, reason:'local-changed'|'both-changed', changedPaths, defaultResolution}
 *   notices: {code, path, message}（code: REMOTE_LEAF_REMOVED）
 *   warnings: 字符串数组（'NO_BASELINE' 与「本地没有配置条目 …」）
 *   nextBaselineEntries: 下一版 settings 条目
 */
export function computeSettingsPlan({
  baselineEntries = {},
  remoteEntries = {},
  localEntries = {},
  resolutions = null,
  defaultResolution = 'local',
} = {}) {
  const baseIn = isPlainObject(baselineEntries) ? baselineEntries : {};
  const remoteIn = isPlainObject(remoteEntries) ? remoteEntries : {};
  const localIn = isPlainObject(localEntries) ? localEntries : {};
  const defRes = defaultResolution === 'remote' ? 'remote' : 'local';
  const actions = [];
  const conflicts = [];
  const notices = [];
  const warnings = [];
  const nextBaselineEntries = {};

  const entries = Array.from(
    new Set([...Object.keys(baseIn), ...Object.keys(remoteIn), ...Object.keys(localIn)]),
  ).sort();

  for (const entry of entries) {
    const base = isPlainObject(baseIn[entry]) ? normalizeSettingsEntry(baseIn[entry]) : null;
    if (!Object.prototype.hasOwnProperty.call(localIn, entry)) {
      warnings.push(`本地没有配置条目 ${entry}（可能对应已卸载的插件）`);
      if (base) nextBaselineEntries[entry] = cloneSettingsEntry(base);
      continue;
    }
    const remoteLeaves = sortMap(flattenSettingsLeaves(remoteIn[entry]?.override));
    const localLeaves = sortMap(flattenSettingsLeaves(localIn[entry]?.override));

    if (!base) {
      const remoteKeys = Object.keys(remoteLeaves);
      if (remoteKeys.length === 0) continue;
      warnings.push('NO_BASELINE');
      actions.push({ kind: 'update', entry, changedPaths: remoteKeys, reason: 'no-baseline' });
      nextBaselineEntries[entry] = { remote: { ...remoteLeaves }, local: { ...remoteLeaves } };
      continue;
    }

    const baseRemote = base.remote;
    const baseLocal = base.local;

    // 远端新增/改值的字段（远端缺失的旧字段不算「值变化」，只做基线清理，绝不清空本机）
    const changedRemotePaths = Object.keys(remoteLeaves)
      .filter((path) => baseRemote[path] !== remoteLeaves[path])
      .sort();
    const removedRemotePaths = Object.keys(baseRemote)
      .filter((path) => !Object.prototype.hasOwnProperty.call(remoteLeaves, path))
      .sort();
    const localKeys = new Set([...Object.keys(baseLocal), ...Object.keys(localLeaves)]);
    const changedLocalPaths = Array.from(localKeys)
      .filter((path) => (baseLocal[path] ?? null) !== (localLeaves[path] ?? null))
      .sort();

    for (const path of removedRemotePaths) {
      notices.push({
        code: 'REMOTE_LEAF_REMOVED',
        path,
        message: `配置条目 ${entry} 的远端已不再包含字段 ${path}，已从基线移除（本机配置保留）`,
      });
    }

    const remoteChanged = changedRemotePaths.length > 0;
    const localChanged = changedLocalPaths.length > 0;

    if (!remoteChanged && !localChanged) {
      // 无变化：跳过；远端已消失的旧字段顺带从基线剔除（local 保留本机叶子，避免无谓冲突）
      nextBaselineEntries[entry] = { remote: { ...remoteLeaves }, local: { ...localLeaves } };
      continue;
    }
    if (remoteChanged && !localChanged) {
      actions.push({ kind: 'update', entry, changedPaths: changedRemotePaths });
      nextBaselineEntries[entry] = { remote: { ...remoteLeaves }, local: { ...remoteLeaves } };
      continue;
    }
    if (!remoteChanged && localChanged) {
      conflicts.push({
        section: 'settings',
        key: entry,
        entry,
        reason: 'local-changed',
        changedPaths: changedLocalPaths,
        defaultResolution: defRes,
      });
      const choice = resolveChoice(resolutions, 'settings', entry, defRes);
      if (choice === 'remote') {
        actions.push({ kind: 'update', entry, changedPaths: changedLocalPaths });
        nextBaselineEntries[entry] = { remote: { ...remoteLeaves }, local: { ...remoteLeaves } };
      } else {
        nextBaselineEntries[entry] = cloneSettingsEntry(base);
      }
      continue;
    }

    // both-changed
    const changedPaths = Array.from(new Set([...changedRemotePaths, ...changedLocalPaths])).sort();
    conflicts.push({
      section: 'settings',
      key: entry,
      entry,
      reason: 'both-changed',
      changedPaths,
      defaultResolution: defRes,
    });
    const choice = resolveChoice(resolutions, 'settings', entry, defRes);
    if (choice === 'remote') {
      actions.push({ kind: 'update', entry, changedPaths });
      nextBaselineEntries[entry] = { remote: { ...remoteLeaves }, local: { ...remoteLeaves } };
    } else {
      nextBaselineEntries[entry] = cloneSettingsEntry(base);
    }
  }

  return { actions, conflicts, notices, warnings, nextBaselineEntries };
}

// ---------------------------------------------------------------------------
// 脏检查辅助
// ---------------------------------------------------------------------------

/**
 * 文件树型分区是否有未同步的本机改动。
 * - 基线条目为空时返回 true（尚未建立基线，视为脏）；
 * - 任一基线条目的 localSha 与本机当前 sha 不一致（含本机文件缺失）=> 脏；
 * - 本机多出来的未跟踪文件不算脏；
 * - remoteDeleted=true 且 localSha 仍一致 => 干净。
 */
export function isFileSectionDirty({ baselineItems = {}, localItems = {} } = {}) {
  const base = isPlainObject(baselineItems) ? baselineItems : {};
  const local = isPlainObject(localItems) ? localItems : {};
  const paths = Object.keys(base);
  if (paths.length === 0) return true;
  for (const path of paths) {
    const item = base[path];
    if (!isPlainObject(item)) return true;
    const baseLocal = typeof item.localSha === 'string' ? item.localSha : null;
    const localSha = itemSha(local[path]);
    if (baseLocal !== localSha) return true;
  }
  return false;
}

/**
 * 校验指定分区是否都建立了完整基线。
 * sections 可为数组或 {name: boolean} 映射；sessions 永远忽略；
 * 空分区只要 complete=true 就算完整。
 */
export function verifySectionsComplete(baseline, sections = []) {
  const norm = normalizeBaseline(baseline);
  let list;
  if (Array.isArray(sections)) list = sections;
  else if (typeof sections === 'string') list = [sections];
  else if (isPlainObject(sections)) list = Object.keys(sections).filter((key) => Boolean(sections[key]));
  else list = [];
  const wanted = Array.from(new Set(list.map(String))).filter((name) => name !== 'sessions');
  const missing = [];
  for (const name of wanted) {
    const sec = norm.sections[name];
    if (!sec || sec.complete !== true) missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

function baselineHasData(norm) {
  for (const name of SECTIONS) {
    const sec = norm.sections[name];
    if (!sec) continue;
    if (sec.complete === true) return true;
    if (name === 'settings' && Object.keys(sec.entries).length > 0) return true;
    if (name === 'plugins' && (Object.keys(sec.bundles).length > 0 || typeof sec.fingerprint === 'string')) return true;
    if (name !== 'settings' && name !== 'plugins' && Object.keys(sec.items).length > 0) return true;
  }
  return false;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : text;
}

function pluginsFingerprintMatches(sec, fingerprint) {
  if (fingerprint === undefined || fingerprint === null) return true;
  if (typeof fingerprint === 'string') {
    if (typeof sec.fingerprint === 'string' && sec.fingerprint === fingerprint) return true;
    if (typeof sec.bundles === 'string' && sec.bundles === fingerprint) return true;
    if (isPlainObject(sec.bundles) && typeof sec.bundles.fingerprint === 'string' && sec.bundles.fingerprint === fingerprint) {
      return true;
    }
    return sha256Text(stableStringify(sec.bundles ?? {})) === fingerprint;
  }
  if (isPlainObject(fingerprint)) {
    return isPlainObject(sec.bundles) && sameMap(fingerprint, sec.bundles);
  }
  return stableStringify(fingerprint) === stableStringify(sec.bundles ?? {});
}

/**
 * 综合脏检查：按给定 snapshots 比较基线与本机当前状态。
 * snapshots = {
 *   files: {[section]: localItems},          // skills
 *   settings: {localLeaves: {[entry]: {path:hash}}},
 *   plugins: {fingerprint},                  // 字符串或 {bundle: fingerprint}
 * }
 * 未跟踪的额外本机项不算脏；空基线/不完整分区视为脏。
 * 返回 {dirty, reasons[]}，reasons 为可读原因码（如 files:skills:local-changed、settings:entry:local-changed）。
 */
export function isBaselineDirty({ baseline, snapshots = {} } = {}) {
  const reasons = [];
  const norm = normalizeBaseline(baseline);
  const hasBaseline = isPlainObject(baseline) && baselineHasData(norm);
  if (!hasBaseline) reasons.push('baseline-missing');

  const snap = isPlainObject(snapshots) ? snapshots : {};

  if (isPlainObject(snap.files)) {
    for (const section of Object.keys(snap.files)) {
      if (!FILE_SECTIONS.includes(section)) continue;
      const localItems = isPlainObject(snap.files[section]) ? snap.files[section] : {};
      const sec = norm.sections[section];
      if (!sec || sec.complete !== true) {
        reasons.push(`files:${section}:incomplete`);
        continue;
      }
      if (Object.keys(sec.items).length === 0) continue; // 空而完整：本机额外文件不算脏
      if (isFileSectionDirty({ baselineItems: sec.items, localItems })) {
        reasons.push(`files:${section}:local-changed`);
      }
    }
  }

  if (isPlainObject(snap.settings)) {
    const localLeaves = isPlainObject(snap.settings.localLeaves) ? snap.settings.localLeaves : snap.settings;
    const sec = norm.sections.settings;
    if (!sec || sec.complete !== true) {
      reasons.push('settings:incomplete');
    } else {
      for (const [entry, baseEntry] of Object.entries(sec.entries)) {
        if (!Object.prototype.hasOwnProperty.call(localLeaves, entry)) {
          reasons.push(`settings:${entry}:local-missing`);
          continue;
        }
        const leaves = isPlainObject(localLeaves[entry]) ? localLeaves[entry] : {};
        if (!sameMap(leaves, baseEntry.local)) reasons.push(`settings:${entry}:local-changed`);
      }
    }
  }

  if (isPlainObject(snap.plugins)) {
    const sec = norm.sections.plugins;
    if (!sec || sec.complete !== true) {
      reasons.push('plugins:incomplete');
    } else if (!pluginsFingerprintMatches(sec, snap.plugins.fingerprint)) {
      reasons.push('plugins:local-changed');
    }
  }

  return { dirty: reasons.length > 0, reasons };
}

export default {
  BASELINE_SCHEMA,
  FILE_SECTIONS,
  baselinePath,
  emptyBaseline,
  normalizeBaseline,
  nextRevision,
  BaselineStore,
  sha256Text,
  fingerprintLeaves,
  flattenSettingsLeaves,
  computeFilePlan,
  computeSettingsPlan,
  isFileSectionDirty,
  verifySectionsComplete,
  isBaselineDirty,
};
