// One Pack · 同步编排器（preview → execute）
// 只依赖 Node 内置模块。分区实现见 lib/sections/*.mjs 与 lib/sessions.mjs。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { basename } from 'node:path';
import { CloudRepo, DEFAULT_REPO_NAME, ensureSyncRepo, parseRepo } from './cloud.mjs';
import { attachmentsRoot, backupsDir, skillsRoot, sessionsRoot, statePath } from './paths.mjs';
import {
  isScheduleDue,
  isValidTime,
  normalizeSchedule,
  retryDelayMs,
} from './schedule.mjs';
import { SECTIONS } from './state.mjs';
import { ensureDir, filterPushOnlyWarnings, formatBytes, nowIso, sha256, stamp, writeJson } from './util.mjs';
import {
  BackupSession,
  getBackupFile,
  listBackups as listBackupEntries,
  readBackup,
  readBackupJson,
  verifyBackup,
} from './backups.mjs';
import { restoreFileSection, rollbackTouched, verifyRestorable } from './rollback.mjs';
import {
  BaselineStore,
  FILE_SECTIONS,
  computeFilePlan,
  fingerprintLeaves,
  flattenSettingsLeaves,
  nextRevision,
  normalizeBaseline,
  sha256Text,
} from './baseline.mjs';
import pluginsSection from './sections/plugins.mjs';
import settingsSection from './sections/settings.mjs';
import skillsSection from './sections/skills.mjs';
import sessionsSection from './sessions.mjs';

const MANIFEST_PATH = 'one-pack.json';
const README_PATH = 'README.md';
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEW_LIMIT = 200;
const TOKEN_REFS = ['ONE_PACK_GITHUB_TOKEN', 'GITHUB_TOKEN'];

/** 分区模块注册表（name → adapter） */
export const SECTION_MODULES = new Map([
  ['plugins', pluginsSection],
  ['settings', settingsSection],
  ['skills', skillsSection],
  ['sessions', sessionsSection],
]);

// pull 落地顺序：先环境（插件/设置），再内容，最后会话（依赖 workspaceRegistry）
const APPLY_ORDER = ['plugins', 'settings', 'skills', 'sessions'];
// 恢复/回滚顺序与落地相反：先会话/文件，再环境。
const RESTORE_ORDER = ['sessions', 'skills', 'settings', 'plugins'];

export class OnePackError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'OnePackError';
    this.code = code;
    this.detail = detail;
  }
}

function toBuffer(content) {
  return Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
}

function warning(code, message) {
  return { code, message };
}

function normalizeWarnings(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (typeof item === 'string') return warning('WARNING', item);
    if (item && typeof item === 'object') return warning(item.code || 'WARNING', String(item.message ?? item.detail ?? ''));
    return warning('WARNING', String(item));
  });
}

/** 稳定序列化（与 baseline.mjs 内部实现一致），用于插件基线指纹。 */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : text;
}

/**
 * 把配置快照值转成普通 JSON 数据：只复制自身可枚举字段并跳过 toJSON，
 * 避免真实 DSH 服务对象/代理在 JSON.stringify 时触发 "without inject" 错误。
 */
function plainJsonClone(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) return undefined;
    return value;
  }
  if (depth > 20) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => {
      const next = plainJsonClone(item, depth + 1);
      return next === undefined ? null : next;
    });
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return undefined;
  }
  const out = {};
  for (const key of keys) {
    if (key === 'toJSON') continue;
    let child;
    try {
      child = value[key];
    } catch {
      continue;
    }
    const next = plainJsonClone(child, depth + 1);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

/** 可复现插件快照：name -> {version, spec, enabled}，用于基线指纹与恢复。 */
function pluginSnapshotFromBundles(bundles) {
  const map = {};
  for (const raw of Array.isArray(bundles) ? bundles : []) {
    if (!raw || typeof raw.name !== 'string' || !raw.name) continue;
    const version = String(raw.version ?? raw.installTarget?.version ?? '');
    const spec = String(raw.spec ?? raw.installTarget?.spec ?? '');
    map[raw.name] = { version, spec, enabled: raw.enabled !== false };
  }
  return map;
}

function pluginsFingerprint(bundles) {
  return sha256Text(stableStringify(pluginSnapshotFromBundles(bundles)));
}

/** listBackups 结果 → 面板/工具展示用精简视图。 */
function backupView(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    id: item.id,
    createdAt: item.createdAt ?? null,
    reason: item.reason ?? '',
    label: item.label ?? '',
    device: item.device ?? null,
    status: item.status ?? (item.legacy ? 'legacy' : 'unknown'),
    legacy: Boolean(item.legacy),
    corrupt: Boolean(item.corrupt),
    restorable: Boolean(item.restorable),
    entries: Number.isFinite(item.entries) ? item.entries : 0,
    snapshots: Array.isArray(item.snapshots) ? item.snapshots : [],
    baselineRevision: item.baselineRevision ?? null,
    result: item.result ?? null,
    direction: item.result?.direction ?? null,
    commitSha: item.result?.commitSha ?? null,
    error: item.error ?? null,
  };
}

const SECTION_INDEX_PATHS = {
  skills: 'skills/_index.json',
};

/** 已整体移除的分区：旧备份里遇到这些条目时跳过并提示，不再落地到原目录。 */
const REMOVED_BACKUP_SECTIONS = {
  files: '工作区文件同步已移除，跳过历史备份中的文件',
  agentInstructions: '代理指令同步已移除，跳过历史备份中的文件',
  agentPresets: '代理预设同步已移除，跳过历史备份中的文件',
};

function removedBackupReason(section) {
  return Object.prototype.hasOwnProperty.call(REMOVED_BACKUP_SECTIONS, section) ? REMOVED_BACKUP_SECTIONS[section] : '';
}

function fileSectionRoot(section) {
  if (section === 'skills') return skillsRoot();
  if (section === 'sessions') return sessionsRoot();
  return null;
}

function parseExportedJson(exported, path) {
  for (const file of exported?.files ?? []) {
    if (file?.path !== path || typeof file.content !== 'string') continue;
    try {
      return JSON.parse(file.content);
    } catch {
      return null;
    }
  }
  return null;
}

/** Push 成功后由本机导出内容生成该分区新基线。 */
function baselineSectionFromExport(name, exported) {
  if (name === 'settings') {
    const payload = parseExportedJson(exported, 'settings/config.json');
    if (!payload || !payload.entries || typeof payload.entries !== 'object') return null;
    const entries = {};
    for (const [key, entry] of Object.entries(payload.entries)) {
      const leaves = flattenSettingsLeaves(entry?.override);
      entries[key] = { remote: { ...leaves }, local: { ...leaves } };
    }
    return { complete: true, entries };
  }
  if (name === 'plugins') {
    const payload = parseExportedJson(exported, 'plugins/bundles.json');
    if (!payload || !Array.isArray(payload.bundles)) return null;
    const bundles = pluginSnapshotFromBundles(payload.bundles);
    return { complete: true, bundles, fingerprint: sha256Text(stableStringify(bundles)) };
  }
  if (FILE_SECTIONS.includes(name)) {
    const indexPath = SECTION_INDEX_PATHS[name];
    const payload = parseExportedJson(exported, indexPath);
    if (!payload) {
      return null;
    }
    const items = {};
    for (const [rel, meta] of Object.entries(payload.files ?? {})) {
      const hash = typeof meta?.sha256 === 'string' ? meta.sha256 : null;
      if (!hash) continue;
      items[rel] = { remoteSha: hash, localSha: hash, remoteDeleted: false };
    }
    return { complete: true, items };
  }
  return null;
}

function normalizeConflict(section, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key ?? raw.path ?? raw.entry ?? raw.title ?? '');
  if (!key) return null;
  return {
    section,
    key,
    path: String(raw.path ?? key),
    ...(raw.entry ? { entry: raw.entry } : {}),
    reason: raw.reason ?? (raw.remoteDeleted ? 'remote-deleted' : 'both-changed'),
    changedPaths: Array.isArray(raw.changedPaths) ? raw.changedPaths : [String(raw.path ?? key)],
    defaultResolution: raw.defaultResolution ?? 'local',
    ...(raw.localSha ? { localSha: raw.localSha } : {}),
    ...(raw.remoteSha ? { remoteSha: raw.remoteSha } : {}),
    ...(raw.localSha256 ? { localSha256: raw.localSha256 } : {}),
    ...(raw.remoteSha256 ? { remoteSha256: raw.remoteSha256 } : {}),
    ...(raw.defaulted !== undefined ? { defaulted: Boolean(raw.defaulted) } : {}),
  };
}

function conflictKeyOf(item) {
  return `${item.section}:${item.key}`;
}

function normalizeResolutionInput(resolutions) {
  if (resolutions === null || resolutions === undefined) return { default: null, map: {} };
  if (typeof resolutions === 'string') return { default: resolutions, map: {} };
  if (typeof resolutions !== 'object' || Array.isArray(resolutions)) return { invalid: true, default: null, map: {} };
  let def = null;
  const map = {};
  for (const [key, value] of Object.entries(resolutions)) {
    if (key === '$default') {
      def = value;
      continue;
    }
    map[key] = value;
  }
  return { default: def, map };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMergeLocal(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMergeLocal(out[key], value) : value;
  }
  return out;
}

function writeLocalAtomic(abs, buf) {
  ensureDir(dirname(abs));
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, buf);
  renameSync(tmp, abs);
}

function readLocalBuffer(abs) {
  try {
    return readFileSync(abs);
  } catch {
    return null;
  }
}

/** 统一把 GitHub/网络错误收敛成带 code 的 OnePackError（客户端与重试逻辑依赖 code）。 */
function normalizeGitHubError(err) {
  if (err instanceof OnePackError) return err;
  const status = err?.status;
  const message = String(err?.message ?? err);
  if (err?.code === 'REMOTE_CHANGED' || status === 409) {
    return new OnePackError('REMOTE_CHANGED', message || '远端在预览后已变化，请重新预览。');
  }
  if (status === 401) return new OnePackError('GITHUB_UNAUTHORIZED', message || 'GitHub token 无效或已过期。');
  if (status === 403) return new OnePackError('GITHUB_FORBIDDEN', message || 'GitHub 拒绝访问（权限不足或限流）。');
  if (status === 404) return new OnePackError('GITHUB_NOT_FOUND', message || 'GitHub 仓库或路径不存在。');
  if (status === 0) return new OnePackError('GITHUB_NETWORK', message || 'GitHub 网络请求失败。');
  if (typeof status === 'number' && status >= 500) {
    return new OnePackError('GITHUB_SERVER', message || 'GitHub 服务暂时不可用。');
  }
  return err;
}

function sanitizeToken(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || /\s/.test(clean) || clean.length > 500) return null;
  return clean;
}

/** pull 的 ref（历史 commit sha）格式：7~40 位十六进制 */
const PULL_REF_RE = /^[0-9a-f]{7,40}$/i;

/** 校验并归一化 pull 的 ref 参数；空值返回 null，非法抛 INVALID_REF（统一小写）。 */
function normalizePullRef(raw) {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim().toLowerCase();
  if (!value) return null;
  if (!PULL_REF_RE.test(value)) {
    throw new OnePackError('INVALID_REF', `ref 必须是 7~40 位十六进制 commit sha：${value}`);
  }
  return value;
}

function summarizeExport(name, exported, warnings) {
  const summary = exported?.summary && typeof exported.summary === 'object' ? { ...exported.summary } : {};
  summary.files = Array.isArray(exported?.files) ? exported.files.length : 0;
  if (warnings.length) summary.warnings = warnings.length;
  return summary;
}

function diffWrites(writes, snapshot, remoteFiles) {
  let added = 0;
  let changed = 0;
  let unchanged = 0;
  let bytes = 0;
  // CloudRepo.state() 返回 {empty, commitSha, treeSha, files: Map}；
  // 兼容直接传 Map 的测试替身。
  const remotePaths = snapshot instanceof Map ? snapshot : snapshot?.files instanceof Map ? snapshot.files : null;
  for (const [relPath, content] of writes) {
    const buf = toBuffer(content);
    bytes += buf.length;
    if (!remotePaths || !remotePaths.has(relPath)) {
      added += 1;
      continue;
    }
    const previous = remoteFiles && remoteFiles[relPath];
    if (typeof previous === 'string' && previous === sha256(buf)) unchanged += 1;
    else changed += 1;
  }
  return { added, changed, unchanged, bytes, files: writes.size };
}

// 多设备总览 README：根 one-pack.json 是全局索引（schema 2），每台设备的数据
// 位于 devices/<设备ID>/ 命名空间下，互不覆盖；Pull 时可以选择任意设备的备份。
function renderReadme(index) {
  const entries = Object.entries(index.devices || {}).sort(
    (a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')),
  );
  const lines = [];
  lines.push('# One Pack');
  lines.push('');
  lines.push('由 [dsh-one-pack](https://www.npmjs.com/package/dsh-one-pack) 自动维护的 DSH 环境快照（多设备）。');
  lines.push('在目标机器安装插件后选择 Pull（可选来源设备）即可还原；每个分区都可单独关闭。');
  lines.push('');
  lines.push(`- 最近更新：${index.updatedAt}`);
  lines.push(`- 设备数：${entries.length}`);
  lines.push('');
  lines.push('## 设备');
  lines.push('');
  lines.push('| 设备 | 平台 | 最近更新 | 分区 |');
  lines.push('| --- | --- | --- | --- |');
  for (const [id, device] of entries) {
    const sections = device?.sections || {};
    const included = SECTIONS.filter((name) => sections[name] && !sections[name].error).join('、') || '—';
    lines.push(
      `| ${device?.name || id.slice(0, 8)} (\`${id.slice(0, 8)}\`) | ${device?.platform || 'unknown'} | ${device?.updatedAt || '—'} | ${included} |,`
    );
  }
  lines.push('');
  lines.push('每台设备的完整备份在 devices/<设备ID>/ 下，Push 只更新本设备的命名空间。');
  lines.push('请勿手工编辑本仓库文件，否则下次 Push 会覆盖。');
  lines.push('');
  return lines.join('\n');
}

function sectionPrefixes(sections) {
  return sections.map((name) => `${name}/`);
}

/** 大删除判定阈值：远端该分区至少这么多个文件才参与比例判定。 */
const MASS_DELETE_MIN_REMOTE = 10;
/** 删除占比超过这个比例即要求 force（防本机枚举为空把远端备份清空）。 */
const MASS_DELETE_RATIO = 0.3;

/**
 * 计算 Push 时本设备命名空间里应当删除的旧路径，并按分区给出「大删除」判定。
 * 只处理正常增量清理（旧版单设备布局的迁移删除另有其路径，不走这里）。
 * @param {{remoteFiles:Record<string,string>, writes:Map<string,any>, sections:string[],
 *          myDir:string, keep?:string[]}} input
 * @returns {{deletes:string[], mass:{name:string,deletes:number,remote:number}[]}}
 */
function planPushDeletes({ remoteFiles, writes, sections, myDir, keep = [] }) {
  const deletes = [];
  const remoteCount = new Map();
  const kept = new Set(keep);
  const owners = sections.map((name) => ({ name, full: myDir + name + '/' }));
  for (const relPath of Object.keys(remoteFiles ?? {})) {
    const owner = owners.find((o) => relPath.startsWith(o.full));
    // 只有「这次不再产出」的旧路径才删；仍在写入集里的由 sha 比较决定传不传。
    if (!owner || kept.has(relPath) || writes.has(relPath)) continue;
    deletes.push(relPath);
    remoteCount.set(owner.name, (remoteCount.get(owner.name) ?? 0) + 1);
  }
  const mass = [];
  for (const [name, count] of remoteCount) {
    const total = Object.keys(remoteFiles ?? {}).filter((p) => p.startsWith(myDir + name + '/')).length;
    if (total > MASS_DELETE_MIN_REMOTE && count / total > MASS_DELETE_RATIO) mass.push({ name, deletes: count, remote: total });
  }
  return { deletes, mass };
}

/** 分区声明的「push 时绝不 prune」远端路径（墓碑这类跨轮次累积的文件），返回仓库内全路径。 */
function keepPaths(sections, myDir) {
  const out = [];
  for (const name of sections) {
    for (const rel of SECTION_MODULES.get(name)?.keepOnPush ?? []) {
      if (typeof rel === 'string' && rel) out.push(myDir + rel);
    }
  }
  return out;
}

function massDeleteText(mass) {
  return mass.map((m) => `${m.name} 分区 ${m.deletes}/${m.remote}（${Math.round((m.deletes / m.remote) * 100)}%）`).join('、');
}

// ---------- 多设备命名空间 ----------
// 根 one-pack.json 是全局索引（schema 2）；每台设备的 manifest 与各分区文件都在
// devices/<deviceId>/ 下。旧版（schema 1）单设备布局在首次 Push 时自动迁移。
const DEVICE_ROOT = 'devices/';
function deviceDir(deviceId) {
  return `${DEVICE_ROOT}${deviceId}/`;
}
function deviceManifestPath(deviceId) {
  return `${deviceDir(deviceId)}${MANIFEST_PATH}`;
}
function shortId(id) {
  return String(id ?? '').slice(0, 8);
}

/** 解析根 one-pack.json：新版索引 / 旧版单设备 manifest / 空 */
function parseRemoteIndex(raw) {
  const empty = { mode: 'empty', devices: [], legacyManifest: null };
  if (!raw || typeof raw !== 'object') return empty;
  if (Number(raw.schema) >= 2 && raw.devices && typeof raw.devices === 'object') {
    const devices = Object.entries(raw.devices).map(([id, d]) => ({
      id,
      name: d?.name || String(id).slice(0, 8),
      platform: d?.platform || 'unknown',
      updatedAt: d?.updatedAt || '',
      sections: d?.sections || null,
      manifest: typeof d?.manifest === 'string' ? d.manifest : deviceManifestPath(id),
      namespace: deviceDir(id),
      legacy: false,
    }));
    return { mode: 'index', devices, legacyManifest: null };
  }
  if (raw.device && raw.files && typeof raw.files === 'object') {
    const id = raw.device.id;
    const devices = id
      ? [{
          id,
          name: raw.device.name || shortId(id),
          platform: raw.device.platform || 'unknown',
          updatedAt: raw.updatedAt || '',
          sections: raw.sections || null,
          manifest: MANIFEST_PATH,
          namespace: '',
          legacy: true,
        }]
      : [];
    return { mode: 'legacy', devices, legacyManifest: raw };
  }
  return empty;
}

function deviceView(device) {
  if (!device) return null;
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    updatedAt: device.updatedAt,
    legacy: Boolean(device.legacy),
  };
}

/** 'self'（默认）/'latest'/设备 id → 匹配的设备条目；找不到返回 null */
function pickSource(devices, state, requested) {
  if (!Array.isArray(devices) || devices.length === 0) return null;
  const req = typeof requested === 'string' && requested.trim() ? requested.trim() : 'self';
  if (req === 'latest') {
    return [...devices].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] ?? null;
  }
  if (req === 'self') return devices.find((d) => d.id === state.device?.id) ?? null;
  return devices.find((d) => d.id === req) ?? null;
}

function devicesText(devices) {
  return devices.map((d) => `${d.name} (${shortId(d.id)})`).join('、');
}

export class SyncEngine {
  constructor({ store, svc = {}, cloudFactory = null, repoCreator = null }) {
    this.store = store;
    this.svc = svc;
    // 基线默认与 state.json 同目录（生产即 $DSH_HOME/one-pack/baselines.json），
    // 便于测试注入临时 state 文件时基线也隔离在临时目录。
    this.baselines = new BaselineStore({ file: join(dirname(store?.file ?? statePath()), 'baselines.json') });
    /** 测试注入：() => 兼容 CloudRepo 接口的实例；生产环境为 null */
    this.cloudFactory = typeof cloudFactory === 'function' ? cloudFactory : null
    // 后台同步任务表（内存，随进程结束）：面板用轮询读取，避免长任务卡住界面。
    this.jobs = new Map()
    this.jobSeq = 0;
    /** 自动建仓实现；生产环境是 cloud.ensureSyncRepo，测试可注入假实现 */
    this.repoCreator = typeof repoCreator === 'function' ? repoCreator : ensureSyncRepo;
    /** @type {Map<string, {token:string,direction:string,sections:string[],force:boolean,createdAt:number,expiresAt:number}>} */
    this.pending = new Map();
    /** 定时同步执行中标记：避免同一分钟重复触发或与下一次 tick 叠加 */
    this.scheduleTickBusy = false;
    /** 同步落地互斥标记：面板 / agent 工具 / 定时任务共用，同一时刻只跑一次 execute */
    this.syncBusy = false;
  }

  // ---------- 基础设施 ----------

  async resolveToken() {
    const credentials = this.svc.credentials;
    if (!credentials || typeof credentials.resolve !== 'function') return null;
    for (const ref of TOKEN_REFS) {
      let resolved;
      try {
        resolved = await credentials.resolve(ref);
      } catch {
        continue;
      }
      const clean = sanitizeToken(resolved?.value ?? resolved?.secret ?? resolved);
      if (clean) return { ref, token: clean };
    }
    return null;
  }

  async hasToken() {
    return (await this.resolveToken()) !== null;
  }

  // 删除 token 时要清理所有别名，否则 resolveToken 会回退到旧引用（例如
  // 从 dsh-github-sync 迁移前留下的 GITHUB_TOKEN），面板仍显示已连接，
  // 但那个旧 token 往往没有私有同步仓库的权限，推送会得到 404。
  async clearToken() {
    const credentials = this.svc.credentials;
    if (!credentials || typeof credentials.unset !== 'function') return false;
    let cleared = false;
    for (const ref of TOKEN_REFS) {
      try {
        await credentials.unset(ref);
        cleared = true;
      } catch {
        // 忽略单个引用的清理失败，继续清理其余别名
      }
    }
    return cleared;
  }

  repoInfo(state) {
    if (!state.repo) return { valid: false, reason: '未配置仓库' };
    try {
      const parsed = parseRepo(state.repo);
      return { valid: true, owner: parsed.owner, repo: parsed.repo };
    } catch (err) {
      return { valid: false, reason: String(err?.message ?? err) };
    }
  }

  /**
   * 自动创建（或复用）token 所属账号下的私有同步仓库，并写入 state.repo。
   * 用户只需保存 token，不需要再手工去 GitHub 建仓、填 owner/repo。
   * @param {{name?:string}} [options]
   * @returns {Promise<{repo:string,login:string,name:string,created:boolean,private:boolean}>}
   */
  async autoCreateRepo({ name } = {}) {
    const state = this.store.read();
    const auth = await this.resolveToken();
    if (!auth) {
      throw new OnePackError('NO_TOKEN', '还没有配置 GitHub token：请先保存 token，再自动创建同步仓库');
    }
    let result;
    try {
      result = await this.repoCreator({
        token: auth.token,
        name: (typeof name === 'string' && name.trim()) || DEFAULT_REPO_NAME,
      });
    } catch (err) {
      if (err?.code === 'NO_TOKEN') throw err;
      if (typeof err?.status === 'number' && err.status === 401) {
        throw new OnePackError('GITHUB_UNAUTHORIZED', err.message || 'GitHub token 无效或已过期');
      }
      if (typeof err?.status === 'number' && err.status === 403) {
        throw new OnePackError('GITHUB_FORBIDDEN', err.message || 'GitHub token 权限不足，无法创建私有仓库');
      }
      throw new OnePackError('REPO_CREATE_FAILED', `创建同步仓库失败：${err?.message ?? err}`);
    }
    const repo = typeof result?.repo === 'string' ? result.repo.trim() : '';
    if (!repo) throw new OnePackError('REPO_CREATE_FAILED', '创建同步仓库失败：GitHub 没有返回仓库地址');
    const branch = state.branch || 'main';
    this.store.update((current) => ({ ...current, repo, branch, remote: { ...(current.remote || {}) } }));
    return {
      repo,
      login: result.login || repo.split('/')[0],
      name: result.name || repo.split('/')[1],
      created: Boolean(result.created),
      private: result.private !== false,
    };
  }

  sectionsMeta() {
    const state = this.store.read();
    return SECTIONS.map((name) => {
      const mod = SECTION_MODULES.get(name);
      return {
        name,
        enabled: Boolean(state.sections[name]),
        defaultEnabled: Boolean(mod?.defaultEnabled),
        available: Boolean(mod),
      };
    });
  }

  effectiveSections(state, requested) {
    if (Array.isArray(requested) && requested.length > 0) {
      const names = [...new Set(requested.filter((name) => SECTIONS.includes(name)))];
      if (names.length === 0) throw new OnePackError('INVALID_SECTIONS', '没有可用的同步分区');
      return names;
    }
    return SECTIONS.filter((name) => state.sections[name]);
  }

  /**
   * 分区适配器上下文。remote 仅在 Push 的 export 阶段传入（本设备命名空间视图），
   * 供分区对比「上次推上去的内容」——sessions 用它计算删除墓碑。
   */
  sectionContext(state, backupDir = null, warnings = [], remote = null) {
    const baseline = this.baselines.read();
    return {
      state,
      store: this.store,
      svc: this.svc,
      backupDir,
      remote,
      baseline,
      baselineItems: null,
      resolutions: null,
      backup: null,
      warn: (message) => warnings.push(warning('WARNING', String(message))),
    };
  }

  async openCloud() {
    const state = this.store.read();
    const info = this.repoInfo(state);
    if (!info.valid) throw new OnePackError('CONFIG', `仓库未配置或格式不正确：${state.repo || '空'}`);
    const auth = await this.resolveToken();
    if (!auth) {
      throw new OnePackError('NO_TOKEN', '还没有可用的 GitHub token，请先在 One Pack 面板或 one_pack_setup 工具中设置。');
    }
    const cloud = this.cloudFactory
      ? await this.cloudFactory({ state, info, token: auth.token })
      : new CloudRepo({
          token: auth.token,
          repo: `${info.owner}/${info.repo}`,
          branch: state.branch || 'main',
          userAgent: 'dsh-one-pack',
        });
    return { state, info, cloud, tokenRef: auth.ref };
  }

  /** prefix='' 读根布局；prefix='devices/<id>/' 读该设备命名空间（分区模块无感知）。 */
  remoteView(cloud, snapshot, prefix = '') {
    const full = (relPath) => (typeof relPath === 'string' && prefix && !relPath.startsWith(prefix) ? prefix + relPath : relPath);
    return {
      snapshot,
      prefix,
      async readJson(relPath) {
        return cloud.readJson(full(relPath), snapshot);
      },
      async readText(relPath) {
        return cloud.readText(full(relPath), snapshot);
      },
      async readFile(entryOrPath) {
        return cloud.readFile(typeof entryOrPath === 'string' ? full(entryOrPath) : entryOrPath, snapshot);
      },
    };
  }

  // ---------- 状态 ----------

  async status() {
    const state = this.store.read();
    const baseline = this.baselines.read();
    let backups = [];
    try {
      // 与最近历史一样保留最近 10 条，面板左右两列卡片高度更容易对齐。
      backups = listBackupEntries({ limit: 10 }).map((item) => backupView(item));
    } catch {
      backups = [];
    }
    const [hasToken, repoInfo] = await Promise.all([this.hasToken(), Promise.resolve(this.repoInfo(state))]);
    const pending = [...this.pending.values()]
      .filter((item) => item.expiresAt > Date.now())
      .map((item) => ({
        direction: item.direction,
        sections: item.sections,
        createdAt: new Date(item.createdAt).toISOString(),
        expiresAt: new Date(item.expiresAt).toISOString(),
      }));
    return {
      repo: state.repo,
      branch: state.branch,
      device: state.device,
      sections: this.sectionsMeta(),
      baselineRevision: baseline.revision,
      backups,
      schedule: state.schedule,
      hasToken,
      repoInfo,
      repoValid: Boolean(repoInfo?.valid),
      lastSync: state.lastSync,
      remote: state.remote,
      pending,
      // 后台同步任务：面板切换/重新打开后据此恢复「推送中/拉取中」提示与轮询。
      activeJob: this.listJobs().find((job) => job.status === 'running') ?? null,
      // 是否有一次同步正在落地（含 agent 工具直连的 execute）：并发请求会拿到 SYNC_BUSY。
      syncBusy: Boolean(this.syncBusy),
    };
  }

  /** 最近备份列表（面板/工具用）。 */
  listBackups({ limit = 20 } = {}) {
    const max = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(100, Number(limit))) : 20;
    try {
      return listBackupEntries({ limit: max }).map((item) => backupView(item));
    } catch {
      return [];
    }
  }

  /**
   * 从备份恢复本机状态。dryRun 只返回将恢复/删除的目标与冲突；
   * force=false 时若会覆盖本机已有改动则抛 RESTORE_CONFLICT。
   */
  async restoreBackup({ backupId, dryRun = false, force = false } = {}) {
    const id = String(backupId ?? '').trim();
    if (!id) throw new OnePackError('RESTORE_FAILED', '缺少 backupId');
    let backup;
    try {
      backup = readBackup(id);
    } catch (err) {
      throw new OnePackError('RESTORE_FAILED', `读取备份失败：${err?.message ?? err}`);
    }
    const restorable = verifyRestorable(backup);
    if (!restorable.ok) {
      throw new OnePackError('RESTORE_FAILED', `备份不可恢复：${restorable.errors.join('；')}`);
    }
    const verified = verifyBackup(id);
    if (!verified.ok) {
      throw new OnePackError('RESTORE_FAILED', `备份完整性校验失败：${verified.errors.join('；')}`);
    }

    const entries = Array.isArray(backup.manifest?.entries) ? backup.manifest.entries : [];
    const resolveTarget = (entry) => {
      if (!entry || typeof entry.path !== 'string') return null;
      if (entry.path.startsWith('attachments/')) {
        return join(attachmentsRoot(), entry.path.slice('attachments/'.length));
      }
      const root = fileSectionRoot(entry.section);
      if (!root) return null;
      return join(root, entry.path);
    };

    const changes = [];
    const conflicts = [];
    for (const entry of entries) {
      if (!entry || (entry.op !== 'file' && entry.op !== 'create')) continue;
      const removedReason = removedBackupReason(entry.section);
      if (removedReason) {
        // 已移除的分区（files/agentInstructions/agentPresets）：旧备份条目不再落地。
        changes.push({ section: entry.section, path: entry.path, action: 'skip', reason: removedReason });
        continue;
      }
      const target = resolveTarget(entry);
      if (!target) {
        changes.push({ section: entry.section, path: entry.path, action: 'skip', reason: '无法确定本机目标路径' });
        continue;
      }
      const exists = existsSync(target);
      const isAlt = entry.path.startsWith('alt/');
      if (entry.op === 'create') {
        if (exists) conflicts.push({ section: entry.section, path: entry.path, target, reason: '本机存在同名文件' });
        changes.push({ section: entry.section, path: entry.path, target, action: 'remove' });
      } else {
        const current = readLocalBuffer(target);
        const currentSha = current ? sha256(current) : null;
        if (currentSha && currentSha !== entry.sha256) {
          conflicts.push({ section: entry.section, path: entry.path, target, reason: '本机内容与备份不同' });
        }
        changes.push({ section: entry.section, path: entry.path, target, action: isAlt ? 'remove-alt' : 'restore' });
      }
    }

    if (dryRun) {
      return { dryRun: true, backupId: id, changes, conflicts, needsConfirm: conflicts.length > 0 };
    }
    if (conflicts.length > 0 && !force) {
      throw new OnePackError(
        'RESTORE_CONFLICT',
        `恢复备份 ${id} 会覆盖/删除 ${conflicts.length} 个本机已有改动；确认覆盖请传 force=true 重试。`,
        { conflicts },
      );
    }

    const warnings = [];
    const errors = [];
    const touched = [];
    const now = nowIso();
    const skippedLegacySections = new Set(entries
      .filter((entry) => entry && (entry.op === 'file' || entry.op === 'create') && removedBackupReason(entry.section))
      .map((entry) => entry.section));
    if (skippedLegacySections.size > 0) {
      const labels = [];
      if (skippedLegacySections.has('files')) labels.push('工作区文件（files）');
      if (skippedLegacySections.has('agentInstructions') || skippedLegacySections.has('agentPresets')) {
        labels.push('代理指令/代理预设（agentInstructions/agentPresets）');
      }
      warnings.push(`备份包含已移除的${labels.join('、')}分区条目，已跳过；其余分区照常恢复`);
    }
    // 1) 文件型分区（skills）与会话走逐条恢复
    for (const section of ['sessions', 'skills']) {
      if (!entries.some((entry) => entry?.section === section)) continue;
      touched.push(section);
      if (section === 'sessions') {
        for (const entry of entries) {
          if (entry?.section !== section || (entry.op !== 'file' && entry.op !== 'create')) continue;
          const target = resolveTarget(entry);
          if (!target) {
            errors.push(`${section}/${entry.path}: 无法确定目标路径`);
            continue;
          }
          try {
            if (entry.op === 'create' || entry.path.startsWith('alt/')) {
              if (existsSync(target)) unlinkSync(target);
              continue;
            }
            const buf = getBackupFile(id, entry.section, entry.path)
              ?? readLocalBuffer(join(backup.dir, 'files', entry.section, ...entry.path.split('/')));
            if (!buf) {
              errors.push(`${section}/${entry.path}: 备份文件缺失`);
              continue;
            }
            writeLocalAtomic(target, buf);
          } catch (err) {
            errors.push(`${section}/${entry.path}: ${err?.message ?? err}`);
          }
        }
        continue;
      }
      const root = fileSectionRoot(section);
      try {
        const res = restoreFileSection(backup, section, root, { removeCreated: true });
        if (res.errors?.length) errors.push(...res.errors);
      } catch (err) {
        errors.push(`${section}: ${err?.message ?? err}`);
      }
    }

    // 2) settings：用配置快照还原显式覆盖
    if (entries.some((entry) => entry?.section === 'settings') || backup.manifest?.snapshots?.['settings.json']) {
      const snapshot = readBackupJson(id, 'settings.json');
      const cfg = this.svc?.configEditor;
      if (Array.isArray(snapshot) || isPlainObject(snapshot)) {
        touched.push('settings');
        if (cfg && typeof cfg.configuration === 'function' && typeof cfg.edit === 'function') {
          try {
            const rows = await cfg.configuration();
            const local = new Map();
            for (let index = 0; index < (rows ?? []).length; index++) {
              const row = rows[index];
              const entry = row?.entry;
              const key = String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
              local.set(key, row);
            }
            const backupRows = Array.isArray(snapshot) ? snapshot : [];
            for (let index = 0; index < backupRows.length; index++) {
              const row = backupRows[index];
              const entry = row?.entry;
              const key = String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
              const localRow = local.get(key);
              if (!localRow?.entry) {
                warnings.push(`恢复 settings：本机没有配置条目 ${key}，跳过`);
                continue;
              }
              const wanted = isPlainObject(row?.override) ? row.override : {};
              try {
                await cfg.edit(localRow.entry, (current, inherited) => deepMergeLocal(isPlainObject(current) ? current : inherited, wanted));
              } catch (err) {
                errors.push(`settings/${key}: ${err?.message ?? err}`);
              }
            }
          } catch (err) {
            errors.push(`settings: ${err?.message ?? err}`);
          }
        } else {
          warnings.push('恢复 settings：configEditor 不可用，配置未还原');
        }
      }
    }

    // 3) plugins：尽力恢复启用状态/安装快照中的 bundle（无卸载 API）
    if (entries.some((entry) => entry?.section === 'plugins') || backup.manifest?.snapshots?.['plugins.json']) {
      const snapshot = readBackupJson(id, 'plugins.json');
      const pm = this.svc?.pluginManager;
      if (snapshot && typeof snapshot === 'object') {
        touched.push('plugins');
        if (pm && typeof pm.listBundles === 'function') {
          try {
            const current = await pm.listBundles();
            const byName = new Map((current ?? []).map((bundle) => [String(bundle?.name ?? ''), bundle]));
            for (const raw of Array.isArray(snapshot.bundles) ? snapshot.bundles : []) {
              if (!raw || typeof raw.name !== 'string' || !raw.name) continue;
              const localBundle = byName.get(raw.name);
              if (!localBundle) {
                if (typeof raw.spec === 'string' && raw.spec && typeof pm.installBundle === 'function') {
                  try {
                    await pm.installBundle(raw.spec, { enabled: raw.enabled !== false });
                  } catch (err) {
                    warnings.push(`恢复 plugins：安装 ${raw.name} 失败（${err?.message ?? err}）`);
                  }
                }
                continue;
              }
              if (typeof pm.setBundleEnabled === 'function' && Boolean(localBundle.enabled) !== Boolean(raw.enabled)) {
                try {
                  await pm.setBundleEnabled(raw.name, Boolean(raw.enabled));
                } catch (err) {
                  warnings.push(`恢复 plugins：切换 ${raw.name} 失败（${err?.message ?? err}）`);
                }
              }
            }
            if (Array.isArray(snapshot.plugins) && typeof pm.listPlugins === 'function' && typeof pm.setPluginEnabled === 'function') {
              const locals = await pm.listPlugins();
              const byId = new Map((locals ?? []).map((plugin) => [String(plugin?.entryId ?? ''), plugin]));
              const byModule = new Map();
              for (const plugin of locals ?? []) {
                const moduleName = String(plugin?.moduleName ?? plugin?.name ?? '');
                if (moduleName) byModule.set(moduleName, plugin);
              }
              for (const raw of snapshot.plugins) {
                if (!raw || !raw.id) continue;
                const local = byId.get(String(raw.id)) ?? (raw.name ? byModule.get(String(raw.name)) : null);
                if (!local) continue;
                if (Boolean(local.enabled) !== Boolean(raw.enabled) && typeof pm.setPluginEnabled === 'function') {
                  try {
                    await pm.setPluginEnabled(local.entryId, Boolean(raw.enabled));
                  } catch (err) {
                    warnings.push(`恢复 plugins：切换插件 ${raw.name || raw.id} 失败（${err?.message ?? err}）`);
                  }
                }
              }
            }
          } catch (err) {
            errors.push(`plugins: ${err?.message ?? err}`);
          }
        } else {
          warnings.push('恢复 plugins：pluginManager 不可用，插件状态未还原');
        }
      }
    }

    // 4) 基线：恢复快照内容但 revision 必须单调递增
    const currentBaseline = this.baselines.read();
    const backupBaselineRaw = readBackupJson(id, 'baselines.json');
    let nextBaseline;
    try {
      const base = backupBaselineRaw ? normalizeBaseline(backupBaselineRaw) : currentBaseline;
      nextBaseline = { ...base, revision: nextRevision(currentBaseline), updatedAt: now };
      this.baselines.write(nextBaseline);
    } catch (err) {
      throw new OnePackError('RESTORE_FAILED', `恢复基线失败：${err?.message ?? err}`);
    }

    // 5) state：恢复 lastSync/remote（不覆盖仓库、设备、分区开关）
    const backupState = readBackupJson(id, 'state.json');
    this.store.update((current) => ({
      ...current,
      ...(backupState && typeof backupState === 'object'
        ? { lastSync: backupState.lastSync ?? null, remote: backupState.remote ?? current.remote }
        : {}),
    }));

    return {
      dryRun: false,
      backupId: id,
      restored: touched,
      errors,
      warnings,
      baselineRevision: nextBaseline.revision,
    };
  }

  /**
   * 保存定时同步设置。只接受 enabled / time(HH:MM) / direction('push'，定时任务只自动推送)；
   * direction:'pull' 会被拒绝（拉取必须手动执行）。
   * clearError === true 时仅清除上次定时失败提醒——保留 lastRunAt/lastOk，
   * 清掉 lastRunAt 会让 isScheduleDue 判定今天还没推过而立即重推。
   * @param {{enabled?:boolean,time?:string,direction?:'push',clearError?:boolean}} patch
   */
  async updateSchedule(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new OnePackError('INVALID_SCHEDULE', 'schedule 必须是对象');
    }
    const { clearError, ...settings } = patch;
    if ('enabled' in settings && typeof settings.enabled !== 'boolean') {
      throw new OnePackError('INVALID_SCHEDULE', 'schedule.enabled 必须是布尔值');
    }
    if ('time' in settings && !isValidTime(settings.time)) {
      throw new OnePackError('INVALID_SCHEDULE', 'schedule.time 必须是 HH:MM（24 小时制）');
    }
    if ('direction' in settings) {
      if (settings.direction === 'pull') {
        throw new OnePackError('INVALID_SCHEDULE', '定时任务只支持自动推送（push），拉取必须手动执行');
      }
      if (settings.direction !== 'push') {
        throw new OnePackError('INVALID_SCHEDULE', 'schedule.direction 只支持 push');
      }
    }
    const state = this.store.read();
    const next = { ...normalizeSchedule({ ...state.schedule, ...settings }), direction: 'push' };
    if (clearError === true) {
      next.lastError = '';
    }
    this.store.update((current) => ({ ...current, schedule: next }));
    return next;
  }

  /**
   * 由宿主定时器调用：到点则执行一次自动推送（恒为 push，不再有自动拉取路径）。
   * 没有 token / 仓库、未启用、当天已跑过、正在跑时都直接返回 null。
   * @param {Date} [now]
   */
  async tickSchedule(now = new Date()) {
    // 面板或工具正在同步时定时任务直接让路（30 秒后下一轮 tick 再判定），不与手动同步抢远端。
    if (this.scheduleTickBusy || this.syncBusy) return null;
    const state = this.store.read();
    const schedule = state.schedule;
    if (!isScheduleDue(schedule, now, schedule.lastRunAt)) return null;
    this.scheduleTickBusy = true;
    try {
      const { state: fresh, cloud } = await this.openCloud();
      const sections = this.effectiveSections(fresh);
      if (sections.length === 0) throw new OnePackError('NO_SECTIONS', '没有启用任何同步分区');
      const result = await this.executePush({ state: fresh, cloud, sections, force: false });
      this.recordScheduledRun({ ok: true, error: '', code: '' });
      return result;
    } catch (err) {
      const code = err?.code || 'SCHEDULE_FAILED';
      // 没有变化不算失败，但仍记一次运行，避免当天反复重试。
      const message = code === 'NOTHING_TO_SYNC' ? '' : `${code}: ${err?.message ?? err}`;
      this.recordScheduledRun({ ok: code === 'NOTHING_TO_SYNC', error: message, code });
      return null;
    } finally {
      this.scheduleTickBusy = false;
    }
  }

  recordScheduledRun({ ok, error = '', code = '' }) {
    const now = new Date();
    const nowIsoText = now.toISOString();
    this.store.update((current) => {
      const prev = current.schedule ?? {};
      let attempts = 0;
      let nextRetryAt = null;
      if (!ok && code !== 'NO_SECTIONS' && code !== 'NO_TOKEN' && code !== 'CONFIG') {
        attempts = (Number.isInteger(prev.attempts) ? prev.attempts : 0) + 1;
        nextRetryAt = attempts <= 3 ? new Date(now.getTime() + retryDelayMs(attempts)).toISOString() : null;
      }
      return {
        ...current,
        schedule: {
          ...prev,
          direction: 'push',
          lastRunAt: nowIsoText,
          lastAttemptAt: nowIsoText,
          lastOk: ok,
          lastError: error,
          attempts,
          nextRetryAt,
        },
      };
    });
  }

  // ---------- 远端历史版本 ----------

  /**
   * 列远端某设备清单文件的提交历史（「按历史版本恢复」的选单，借鉴 targetId 语义）。
   * device 省略时取本设备 id；path 固定 devices/<id>/one-pack.json。
   * 仓库为空 / 该路径没有提交 → []；未配置仓库 / 无 token → CONFIG / NO_TOKEN（openCloud 语义）。
   * @param {{device?: string|null, limit?: number}} [options]
   * @returns {Promise<Array<{sha:string, shortSha:string, at:string, message:string, isCurrent:boolean}>>}
   */
  async listRemoteVersions({ device = null, limit = 20 } = {}) {
    const { state, cloud } = await this.openCloud();
    const deviceId = typeof device === 'string' && device.trim() ? device.trim() : state.device?.id;
    if (!deviceId) throw new OnePackError('CONFIG', '缺少设备 ID：本机状态未初始化');
    // 注入的假 cloud 可能没实现 listCommits：视为「没有历史」，与空仓库同语义
    const rows = typeof cloud.listCommits === 'function'
      ? await cloud.listCommits({ path: deviceManifestPath(deviceId), limit })
      : [];
    const current = state.remote?.commitSha ?? null;
    return (Array.isArray(rows) ? rows : [])
      .filter((row) => typeof row?.sha === 'string' && row.sha)
      .map((row) => ({
        sha: row.sha,
        shortSha: row.sha.slice(0, 7),
        at: String(row.date ?? ''),
        // 面板/工具只展示一行，取提交信息首条段落
        message: String(row.message ?? '').split('\n', 1)[0],
        isCurrent: row.sha === current,
      }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  // ---------- 预览 ----------

  async preview(direction, opts = {}) {
    if (direction !== 'push' && direction !== 'pull') {
      throw new OnePackError('INVALID_DIRECTION', 'direction 必须是 push 或 pull');
    }
    const { state, cloud } = await this.openCloud();
    const sections = this.effectiveSections(state, opts.sections);
    if (sections.length === 0) throw new OnePackError('NO_SECTIONS', '没有启用任何同步分区');
    // 强制覆盖只服务于 push 对远端的保护；pull 不做强制覆盖，任何 force 入参都忽略。
    const force = direction === 'push' && Boolean(opts.force);
    const result = direction === 'push'
      ? await this.previewPush({ state, cloud, sections, force })
      : await this.previewPull({ state, cloud, sections, force, sourceDeviceId: opts.sourceDevice, ref: opts.ref });
    result.sections = sections;
    result.direction = direction;
    return result;
  }

  /** Push 冲突提示：远端在本设备基线上又被改过，且本机也有改动（不阻塞，force 语义另行处理）。 */
  pushConflictWarnings({ sections, exports, baseline, deviceManifest }) {
    const warnings = [];
    const remoteFiles = deviceManifest && typeof deviceManifest.files === 'object' ? deviceManifest.files : {};
    const prefixFor = (name) => {
      if (name === 'skills') return 'skills/';
      return null;
    };
    for (const name of sections) {
      if (!FILE_SECTIONS.includes(name)) continue;
      const prefix = prefixFor(name);
      const exported = exports.get(name);
      if (!prefix || !exported) continue;
      const payload = parseExportedJson(exported, SECTION_INDEX_PATHS[name]);
      if (!payload) continue;
      const baselineItems = baseline.sections[name]?.items ?? {};
      for (const [rel, meta] of Object.entries(payload.files ?? {})) {
        const base = baselineItems[rel];
        if (!base) continue;
        const remoteSha = remoteFiles[prefix + rel];
        const localSha = typeof meta?.sha256 === 'string' ? meta.sha256 : null;
        if (!remoteSha || remoteSha === base.remoteSha) continue;
        if (localSha && localSha !== base.localSha && localSha !== remoteSha) {
          warnings.push(
            warning(
              'REMOTE_ALSO_CHANGED',
              `${name}: ${rel} 在远端与本机都有改动；本次 Push 会以本机版本覆盖远端，若想保留远端改动请先 Pull。`,
            ),
          );
        }
      }
    }
    return warnings;
  }

  async previewPush({ state, cloud, sections, force }) {
    const snapshot = await cloud.state();
    const baseline = this.baselines.read();
    const pin = { kind: 'base', commitSha: snapshot?.commitSha ?? null, shortSha: snapshot?.commitSha ? String(snapshot.commitSha).slice(0, 7) : null };
    const rootRaw = await cloud.readJson(MANIFEST_PATH, snapshot);
    const parsed = parseRemoteIndex(rootRaw);
    const warnings = [];
    const myDir = deviceDir(state.device.id);
    const mine = parsed.devices.find((d) => d.id === state.device.id) ?? null;
    let deviceManifest = null;
    if (mine) {
      deviceManifest = await cloud.readJson(mine.manifest, snapshot);
      if (mine.updatedAt && String(mine.updatedAt) > String(state.lastSync?.at ?? '')) {
        if (!state.lastSync?.at) {
          // 本机没有同步基线（重装、state.json 丢失/换 profile 目录）：远端这份就是本设备的，
          // 收养为基线继续推送，而不是永久要求 force。
          warnings.push(
            warning(
              'BASELINE_ADOPTED',
              `远端已有本设备的历史备份（${mine.updatedAt}），本机没有同步记录；本次把它收养为基线后继续推送。`,
            ),
          );
        } else {
          warnings.push(
            warning(
              'REMOTE_AHEAD',
              `本设备在远端的备份（${mine.updatedAt}）比本机上次同步（${state.lastSync.at}）新，可能来自本机的另一处安装；执行时需要 force 确认覆盖。`,
            ),
          );
        }
      }
    }
    if (parsed.mode === 'legacy') {
      const legacy = parsed.legacyManifest;
      warnings.push(
        warning(
          'LEGACY_LAYOUT',
          legacy?.device?.id === state.device.id
            ? '远端还是旧版单设备布局；本次 Push 会把本设备数据迁移到 devices/<设备ID>/ 命名空间。'
            : `远端是设备 ${legacy?.device?.name || 'unknown'} 的旧版单设备布局；本次 Push 会先代为迁移到各自的 devices/ 命名空间（一次性复制）。`,
        ),
      );
    }
    const remoteFiles = deviceManifest && typeof deviceManifest.files === 'object' ? deviceManifest.files : {};

    const warningsAll = [];
    const exports = new Map();
    const summarySections = {};
    for (const name of sections) {
      const mod = SECTION_MODULES.get(name);
      if (!mod) {
        warningsAll.push(warning('SECTION_MISSING', `分区 ${name} 没有实现`));
        continue;
      }
      const sectionWarnings = [];
      try {
        const ctx = this.sectionContext(state, null, sectionWarnings, this.remoteView(cloud, snapshot, myDir));
        ctx.baseline = baseline;
        ctx.baselineItems = baseline.sections[name]?.items ?? null;
        const exported = await mod.export(ctx);
        exports.set(name, exported);
        summarySections[name] = {
          ...summarizeExport(name, exported, sectionWarnings),
          itemCount: exported?.files?.length ?? 0,
        };
        warningsAll.push(...normalizeWarnings(exported?.warnings), ...sectionWarnings);
      } catch (err) {
        warningsAll.push(warning('SECTION_FAILED', `${name} 导出失败：${err?.message ?? err}`));
        summarySections[name] = { error: String(err?.message ?? err) };
      }
    }

    const writes = new Map();
    for (const exported of exports.values()) {
      for (const file of exported?.files ?? []) {
        const clean = typeof file?.path === 'string' ? file.path : null;
        if (!clean) continue;
        writes.set(myDir + clean, file.content);
      }
    }
    const totals = diffWrites(writes, snapshot, remoteFiles);
    const deletePlan = planPushDeletes({
      remoteFiles,
      writes,
      sections,
      myDir,
      keep: [deviceManifestPath(state.device.id), README_PATH, ...keepPaths(sections, myDir)],
    });
    if (deletePlan.mass.length) {
      warningsAll.push(
        warning(
          'MASS_DELETION',
          `本次推送会删掉远端本设备备份里的大部分文件：${massDeleteText(deletePlan.mass)}。多为本机目录暂不可达（换 profile / 路径不存在）导致枚举为空；执行时需要 force 确认。`,
        ),
      );
    }
    const items = [...writes.keys()].slice(0, PREVIEW_LIMIT).map((relPath) => ({ kind: 'write', path: relPath }));

    warningsAll.push(...this.pushConflictWarnings({ sections, exports, baseline, deviceManifest }));
    return this.finishPreview('push', {
      force,
      sections,
      pin,
      baselineRevision: baseline.revision,
      summary: {
        empty: Boolean(snapshot?.empty),
        sections: summarySections,
        totals,
        deletes: deletePlan.deletes.length,
        devices: parsed.devices.map(deviceView),
        source: deviceView(mine ?? { id: state.device.id, name: state.device.name, platform: state.device.platform, updatedAt: '' }),
      },
      warnings: [...warnings, ...warningsAll],
      items,
    });
  }

  async previewPull({ state, cloud, sections, force, sourceDeviceId, ref = null }) {
    const pullRef = normalizePullRef(ref);
    // 传了 ref 就读那份历史 commit；不传完全走分支 HEAD（行为不变）
    const snapshot = pullRef ? await cloud.state({ ref: pullRef }) : await cloud.state();
    const baseline = this.baselines.read();
    const pin = {
      kind: 'commit',
      commitSha: snapshot?.commitSha ?? null,
      shortSha: snapshot?.commitSha ? String(snapshot.commitSha).slice(0, 7) : null,
      ref: pullRef,
    };
    const common = {
      force,
      sections,
      ref: pullRef,
      pin,
      baselineRevision: baseline.revision,
    };
    const warnings = [];
    if (pullRef && !snapshot?.empty && snapshot?.commitSha && snapshot.commitSha !== pullRef) {
      // 定点读取没拿到预期 commit（替身 / 竞态）：明确提示而不是静默恢复 HEAD
      warnings.push(warning('REF_FALLBACK_HEAD', `远端未能定位 commit ${pullRef.slice(0, 7)}，本次实际读到的是 ${snapshot.commitSha}；请重新预览确认来源。`));
    }
    if (snapshot?.empty) {
      return this.finishPreview('pull', {
        ...common,
        summary: {
          empty: true,
          devices: [],
          source: null,
          noData: true,
          sections: {},
          totals: { files: 0, added: 0, changed: 0, unchanged: 0, bytes: 0 },
        },
        warnings: [warning('EMPTY_REMOTE', '远端仓库还没有 One Pack 快照，先在一台机器上 Push。')],
        items: [],
        sourceDeviceId: sourceDeviceId ?? 'self',
        conflicts: [],
        deletions: [],
        manual: null,
        skippedBySource: [],
        skippedTotal: 0,
      });
    }
    const rootRaw = await cloud.readJson(MANIFEST_PATH, snapshot);
    const parsed = parseRemoteIndex(rootRaw);
    const source = pickSource(parsed.devices, state, sourceDeviceId);
    if (!source) {
      const requested =
        sourceDeviceId && sourceDeviceId !== 'self' && sourceDeviceId !== 'latest'
          ? `设备 ${shortId(sourceDeviceId)}`
          : '本设备';
      return this.finishPreview('pull', {
        ...common,
        summary: {
          empty: false,
          devices: parsed.devices.map(deviceView),
          source: null,
          noData: true,
          sections: {},
          totals: { files: 0, added: 0, changed: 0, unchanged: 0, bytes: 0 },
        },
        warnings: [
          warning(
            'EMPTY_REMOTE',
            `${requested}在远端还没有备份。可用设备：${parsed.devices.length ? devicesText(parsed.devices) : '（无）'}；可用 sourceDevice 选择设备 id 或 'latest'。`,
          ),
        ],
        items: [],
        sourceDeviceId: sourceDeviceId ?? 'self',
        conflicts: [],
        deletions: [],
        manual: null,
        skippedBySource: [],
        skippedTotal: 0,
      });
    }
    const remote = this.remoteView(cloud, snapshot, source.namespace);
    const summarySections = {};
    const items = [];
    let skippedCount = 0;
    const allConflicts = [];
    const allDeletions = [];
    const manual = { missing: [], preserved: [] };
    const skippedBySource = [];
    let skippedTotal = 0;
    for (const name of sections) {
      const mod = SECTION_MODULES.get(name);
      if (!mod) {
        warnings.push(warning('SECTION_MISSING', `分区 ${name} 没有实现`));
        continue;
      }
      const sectionWarnings = [];
      try {
        const ctx = this.sectionContext(state, null, sectionWarnings);
        ctx.baseline = baseline;
        ctx.baselineItems = baseline.sections[name]?.items ?? null;
        const plan = await mod.planPull(ctx, remote);
        const actions = Array.isArray(plan?.actions) ? plan.actions : [];
        summarySections[name] = {
          ...(plan?.summary && typeof plan.summary === 'object' ? plan.summary : {}),
          actionCount: actions.length,
        };
        for (const action of actions) {
          // 纯跳过（内容一致）的行不进明细：只计数，供"无需拉取"判断与提示用
          if (action?.kind === 'skip') {
            skippedCount += 1;
            continue;
          }
          if (items.length >= PREVIEW_LIMIT) break;
          items.push({
            kind: action?.kind ?? 'change',
            section: name,
            title: action?.title ?? action?.id ?? action?.path ?? '',
            detail: action?.detail ?? '',
          });
        }
        warnings.push(...normalizeWarnings(plan?.warnings), ...sectionWarnings);
        for (const raw of Array.isArray(plan?.conflicts) ? plan.conflicts : []) {
          const item = normalizeConflict(name, raw);
          if (item) allConflicts.push(item);
        }
        for (const raw of Array.isArray(plan?.deletions) ? plan.deletions : []) {
          if (!raw || typeof raw !== 'object') continue;
          allDeletions.push({
            ...raw,
            section: raw.section ?? name,
            key: raw.key ?? raw.path ?? '',
            path: raw.path ?? raw.key ?? '',
          });
        }
        const planManual = plan?.manual ?? plan?.context?.manual;
        if (planManual && typeof planManual === 'object') {
          for (const item of Array.isArray(planManual.missing) ? planManual.missing : []) manual.missing.push(item);
          for (const item of Array.isArray(planManual.preserved) ? planManual.preserved : []) manual.preserved.push(item);
        }
        for (const item of Array.isArray(plan?.skippedBySource) ? plan.skippedBySource : []) {
          skippedBySource.push({ section: name, path: String(item?.path ?? ''), reason: String(item?.reason ?? 'blocked') });
          skippedTotal += 1;
        }
      } catch (err) {
        warnings.push(warning('SECTION_FAILED', `${name} 计划失败：${err?.message ?? err}`));
        summarySections[name] = { error: String(err?.message ?? err) };
      }
    }
    const prefix = source.namespace;
    const sourceFileCount =
      snapshot?.files instanceof Map
        ? [...snapshot.files.keys()].filter((p) => !prefix || p.startsWith(prefix)).length
        : 0;
    // 去重并稳定排序，保证同一计划多次预览得到相同 key 集合
    const dedupeBy = (list, keyFn) => {
      const seen = new Set();
      return list.filter((item) => {
        const key = keyFn(item);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const conflicts = dedupeBy(allConflicts, conflictKeyOf).sort((a, b) => conflictKeyOf(a).localeCompare(conflictKeyOf(b)));
    const deletions = dedupeBy(allDeletions, (item) => `${item.section}:${item.key}`).sort((a, b) => `${a.section}:${a.key}`.localeCompare(`${b.section}:${b.key}`));
    const manualDedup = {
      missing: dedupeBy(manual.missing, (item) => `${item.entry}:${item.path}`),
      preserved: dedupeBy(manual.preserved, (item) => `${item.entry}:${item.path}`),
    };
    const conflictKeys = conflicts.map(conflictKeyOf);
    const deletionKeys = deletions.map((item) => `${item.section}:${item.key}`);
    return this.finishPreview('pull', {
      ...common,
      summary: {
        empty: false,
        commitSha: snapshot.commitSha,
        ref: pullRef,
        refCommitSha: snapshot.commitSha ?? null,
        sections: summarySections,
        totals: { files: sourceFileCount, skipped: skippedCount },
        devices: parsed.devices.map(deviceView),
        source: deviceView(source),
      },
      warnings,
      items,
      sourceDeviceId: source.id,
      conflicts,
      deletions,
      manual: manualDedup,
      skippedBySource,
      skippedTotal,
      conflictKeys,
      deletionKeys,
    });
  }

  finishPreview(direction, {
    force,
    sections,
    summary,
    warnings,
    items,
    sourceDeviceId = null,
    ref = null,
    pin = null,
    baselineRevision = null,
    conflicts = [],
    deletions = [],
    manual = null,
    skippedBySource = [],
    skippedTotal = 0,
    conflictKeys = null,
    deletionKeys = null,
  }) {
    const token = randomUUID();
    const createdAt = Date.now();
    const expiresAt = createdAt + PREVIEW_TTL_MS;
    const allConflicts = Array.isArray(conflicts) ? conflicts : [];
    const allDeletions = Array.isArray(deletions) ? deletions : [];
    const fullConflictKeys = Array.isArray(conflictKeys) ? conflictKeys : allConflicts.map(conflictKeyOf);
    const fullDeletionKeys = Array.isArray(deletionKeys)
      ? deletionKeys
      : allDeletions.map((item) => `${item.section}:${item.key}`);
    const pinKind = pin?.kind ?? (direction === 'pull' ? 'commit' : 'base');
    const pinCommitSha = pin?.commitSha ?? null;
    this.pending.set(token, {
      token,
      direction,
      sections,
      force,
      sourceDeviceId,
      ref,
      createdAt,
      expiresAt,
      pinKind,
      pinCommitSha,
      baseCommitSha: pinKind === 'base' ? pinCommitSha : undefined,
      baselineRevision,
      conflictKeys: fullConflictKeys,
      deletionKeys: fullDeletionKeys,
    });
    // 清理过期 pending，避免内存泄漏
    for (const [key, value] of this.pending) {
      if (value.expiresAt <= createdAt) this.pending.delete(key);
    }
    return {
      token,
      direction,
      sections,
      force,
      sourceDeviceId,
      ref: direction === 'pull' ? ref : null,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      summary,
      warnings: normalizeWarnings(warnings),
      items,
      pin: pin
        ? {
            kind: pinKind,
            commitSha: pinCommitSha,
            shortSha: pin?.shortSha ?? (pinCommitSha ? String(pinCommitSha).slice(0, 7) : null),
            ...(pin?.ref ? { ref: pin.ref } : {}),
          }
        : { kind: pinKind, commitSha: pinCommitSha, shortSha: pinCommitSha ? String(pinCommitSha).slice(0, 7) : null },
      baselineRevision,
      conflicts: allConflicts.slice(0, PREVIEW_LIMIT),
      conflictsTotal: allConflicts.length,
      conflictsTruncated: allConflicts.length > PREVIEW_LIMIT,
      deletions: allDeletions.slice(0, PREVIEW_LIMIT),
      deletionsTotal: allDeletions.length,
      deletionsTruncated: allDeletions.length > PREVIEW_LIMIT,
      manual: manual ?? { missing: [], preserved: [] },
      skippedBySource: Array.isArray(skippedBySource) ? skippedBySource.slice(0, PREVIEW_LIMIT) : [],
      skippedTotal: Number.isFinite(skippedTotal) ? skippedTotal : 0,
    };
  }

  // ---------- 执行 ----------

  /** 丢弃未执行的预览计划（不触碰远端）。传入 token 只丢一条，否则清空。 */
  discardPreview(token) {
    if (typeof token === 'string' && token) {
      return this.pending.delete(token) ? 1 : 0;
    }
    const count = this.pending.size;
    this.pending.clear();
    return count;
  }

  consumePending(direction, token) {
    if (typeof token !== 'string' || !token) {
      throw new OnePackError('NO_PREVIEW', '缺少 previewToken，请先调用 preview。');
    }
    const entry = this.pending.get(token);
    if (!entry) throw new OnePackError('PREVIEW_EXPIRED', '预览不存在或已执行/过期，请重新预览。');
    if (entry.expiresAt <= Date.now()) {
      this.pending.delete(token);
      throw new OnePackError('PREVIEW_EXPIRED', '预览已过期，请重新预览。');
    }
    if (entry.direction !== direction) {
      throw new OnePackError('PREVIEW_MISMATCH', `该预览是 ${entry.direction} 的，不能用于 ${direction}。`);
    }
    this.pending.delete(token);
    return entry;
  }

  /**
   * 同步落地互斥：面板、agent 工具、定时任务共用一道闸。
   * 已有同步在跑时直接 SYNC_BUSY 报错，不排队（排队会让人以为点了两次都成功）。
   */
  async runExclusive(fn) {
    if (this.syncBusy) {
      throw new OnePackError('SYNC_BUSY', '已有同步任务正在落地（面板或定时推送），请等它结束后再试。');
    }
    this.syncBusy = true;
    try {
      return await fn();
    } finally {
      this.syncBusy = false;
    }
  }

  async execute(direction, opts = {}) {
    return this.runExclusive(() => this.executeOnce(direction, opts));
  }

  async executeOnce(direction, opts = {}) {
    if (direction !== 'push' && direction !== 'pull') {
      throw new OnePackError('INVALID_DIRECTION', 'direction 必须是 push 或 pull');
    }
    // 非法 ref 在消费 previewToken 之前拦截：预览一次性语义不因此被烧掉；push 方向忽略 ref
    const refInput = direction === 'pull' ? normalizePullRef(opts.ref) : null;
    const entry = this.consumePending(direction, opts.token ?? opts.previewToken);
    // 显式 execute ref 覆盖 preview 记住的 ref（与历史行为一致）；此时不再用 preview 的远端 commit pin
    const refOverridden = direction === 'pull' && Boolean(refInput) && refInput !== (entry.ref ?? null);
    const resolutions = opts.resolutions ?? null;
    const force = direction === 'push' && Boolean(entry.force || opts.force);
    try {
      const { state, cloud } = await this.openCloud();
      if (direction === 'push') {
        return await this.executePush({
          state,
          cloud,
          sections: entry.sections,
          force,
          pin: entry,
        });
      }
      return await this.executePull({
        state,
        cloud,
        sections: entry.sections,
        sourceDeviceId: opts.sourceDevice ?? entry.sourceDeviceId,
        expectedSourceId: entry.sourceDeviceId,
        // 调用方没再传 ref 时沿用 preview 记住的那份（preview 为 push 时 entry.ref 恒为 null）
        ref: refInput ?? entry.ref ?? null,
        pin: refOverridden ? null : entry,
        resolutions,
      });
    } catch (err) {
      throw normalizeGitHubError(err);
    }
  }

  /** 启动一个后台同步任务，立即返回任务快照；执行结果由 getJob 轮询。 */
  startJob(direction, opts = {}) {
    if (direction !== 'push' && direction !== 'pull') {
      throw new OnePackError('INVALID_DIRECTION', 'direction 必须是 push 或 pull');
    }
    this.pruneJobs()
    const active = this.listJobs().find((job) => job.status === 'running')
    if (active) {
      throw new OnePackError(
        'SYNC_BUSY',
        `已有同步任务在进行（${active.direction === 'push' ? '推送' : '拉取'}，${active.id}），请等它结束。`,
      )
    }
    const id = `job-${Date.now().toString(36)}-${(this.jobSeq += 1).toString(36)}`
    const job = {
      id,
      direction,
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      result: null,
      error: null,
    }
    this.jobs.set(id, job)
    void this.runJob(job, opts)
    return this.getJob(id)
  }

  async runJob(job, opts) {
    try {
      job.result = await this.execute(job.direction, opts)
      job.status = 'done'
    } catch (err) {
      job.status = 'failed'
      const detail = err?.detail && typeof err.detail === 'object' ? err.detail : undefined
      const backupId = detail?.backupId ?? (typeof err?.backupId === 'string' ? err.backupId : undefined)
      job.error = {
        code: err?.code ?? 'SYNC_FAILED',
        message: err?.message ?? String(err),
        ...(backupId ? { backupId } : {}),
        ...(detail ? { detail } : {}),
      }
    } finally {
      job.finishedAt = nowIso()
    }
  }

  getJob(id) {
    this.pruneJobs()
    const job = this.jobs.get(String(id ?? ''))
    if (!job) return null
    return {
      id: job.id,
      direction: job.direction,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      error: job.error,
    }
  }

  listJobs() {
    this.pruneJobs()
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      direction: job.direction,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }))
  }

  /** 只保留最近 20 个任务；运行中的任务不清理。 */
  pruneJobs() {
    if (this.jobs.size <= 20) return
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= 20) break
      if (job.status !== 'running') this.jobs.delete(id)
    }
  }

  /** 校验 resolutions：只接受已知冲突键、合法值；远端已删除的项不能选远端。 */
  validateResolutions(resolutions, conflicts) {
    if (resolutions === null || resolutions === undefined) return;
    const norm = normalizeResolutionInput(resolutions);
    if (norm.invalid) {
      throw new OnePackError('INVALID_RESOLUTION', 'resolutions 必须是 all-local / all-remote，或 {\'$default\', \'<section>:<key>\'} 对象');
    }
    const normalizeVal = (value) => {
      if (typeof value !== 'string') return null;
      const text = value.trim().toLowerCase();
      if (text === 'local' || text === 'all-local' || text === 'ours' || text === 'keep') return 'local';
      if (text === 'remote' || text === 'all-remote' || text === 'theirs' || text === 'overwrite') return 'remote';
      return null;
    };
    const conflictByKey = new Map(conflicts.map((item) => [conflictKeyOf(item), item]));
    const explicit = {};
    for (const [key, value] of Object.entries(norm.map)) {
      const choice = normalizeVal(value);
      if (!choice) throw new OnePackError('INVALID_RESOLUTION', `${key} 的值必须是 local 或 remote`);
      const item = conflictByKey.get(key);
      if (!item) throw new OnePackError('INVALID_RESOLUTION', `未知的冲突项：${key}（不在本次预览的冲突列表中）`);
      explicit[key] = choice;
    }
    const defaultChoice = norm.default !== null ? normalizeVal(norm.default) : null;
    if (norm.default !== null && !defaultChoice) {
      throw new OnePackError('INVALID_RESOLUTION', 'resolutions.$default 必须是 local 或 remote');
    }
    const effectiveChoice = (item) => explicit[conflictKeyOf(item)] ?? defaultChoice ?? 'local';
    const assertRemoteAllowed = (item, keyLabel) => {
      if (!item) return;
      if (item.reason === 'remote-deleted') {
        throw new OnePackError(
          'INVALID_RESOLUTION',
          `${keyLabel}：远端已删除，不能选择远端（会删除本机文件）；请保留本机或手动删除。`,
        );
      }
    };
    for (const item of conflicts) {
      if (effectiveChoice(item) === 'remote') assertRemoteAllowed(item, conflictKeyOf(item));
    }
  }

  /** 根据分区计划计算下一版基线（agent 分区没有自带 baseline 时用基线规划器计算）。 */
  nextBaselineForPlan(name, plan, baseline, resolutions) {
    if (plan?.baseline?.items || plan?.baseline?.entries || plan?.baseline?.bundles) return plan.baseline;
    if (!FILE_SECTIONS.includes(name)) return null;
    const ctx = plan?.context;
    if (!ctx || !Array.isArray(ctx.remoteItems) || !ctx.remote || ctx.remote === null) return null;
    const remoteItems = {};
    for (const item of ctx.remoteItems) {
      if (!item || typeof item.path !== 'string') continue;
      remoteItems[item.path] = { sha256: item.sha256 ?? null, size: item.size ?? 0 };
    }
    const localItems = {};
    for (const item of Array.isArray(ctx.localItems) ? ctx.localItems : []) {
      if (!item || typeof item.path !== 'string') continue;
      localItems[item.path] = item.sha256 ?? null;
    }
    const result = computeFilePlan({
      section: name,
      baselineItems: baseline.sections[name]?.items ?? {},
      remoteItems,
      localItems,
      resolutions: resolutions ?? null,
      defaultResolution: 'local',
    });
    return { complete: true, items: result.nextBaselineItems };
  }

  /** 回滚时各分区的逆操作；handlers 抛错由 rollbackTouched 收集。 */
  buildRollbackHandlers({ state, plans, resolutions, warnings = [] }) {
    const self = this;
    const rollbackWarnings = warnings;
    return {
      skills: async (_section, backup) => {
        const res = restoreFileSection(backup, 'skills', skillsRoot(), { removeCreated: true });
        if (res.errors?.length) throw new Error(res.errors.join('; '));
      },
      sessions: async (_section, backup) => {
        const entries = Array.isArray(backup.manifest?.entries) ? backup.manifest.entries : [];
        const sessionEntries = entries.filter((entry) => entry?.section === 'sessions' && (entry.op === 'file' || entry.op === 'create'));
        const attachments = sessionEntries.filter((entry) => String(entry.path).startsWith('attachments/'));
        const normal = sessionEntries.filter((entry) => !String(entry.path).startsWith('attachments/'));
        const errors = [];
        if (normal.length) {
          const res = restoreFileSection({ ...backup, manifest: { ...backup.manifest, entries: normal } }, 'sessions', sessionsRoot(), { removeCreated: true });
          errors.push(...(res.errors ?? []));
        }
        for (const entry of attachments) {
          const target = join(attachmentsRoot(), String(entry.path).slice('attachments/'.length));
          try {
            if (entry.op === 'create') {
              if (existsSync(target)) unlinkSync(target);
            } else {
              const buf = getBackupFile(backup.id, 'sessions', entry.path)
                ?? readLocalBuffer(join(backup.dir, 'files', 'sessions', ...String(entry.path).split('/')));
              if (!buf) throw new Error('备份文件缺失');
              writeLocalAtomic(target, buf);
            }
          } catch (err) {
            errors.push(`attachments/${entry.path}: ${err?.message ?? err}`);
          }
        }
        if (errors.length) throw new Error(errors.join('; '));
      },
      settings: async (_section, backup) => {
        const snapshot = readBackupJson(backup.id, 'settings.json');
        const cfg = self.svc?.configEditor;
        if (!Array.isArray(snapshot)) {
          rollbackWarnings.push('回滚 settings：备份中没有 settings.json 快照，配置可能未完全还原');
          return;
        }
        if (!cfg || typeof cfg.configuration !== 'function' || typeof cfg.edit !== 'function') {
          throw new Error('configEditor 不可用，无法回滚 settings');
        }
        const rows = await cfg.configuration();
        const local = new Map();
        for (let index = 0; index < (rows ?? []).length; index++) {
          const row = rows[index];
          const entry = row?.entry;
          const key = String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
          local.set(key, row);
        }
        const errors = [];
        for (let index = 0; index < snapshot.length; index++) {
          const row = snapshot[index];
          const entry = row?.entry;
          const key = String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
          const localRow = local.get(key);
          if (!localRow?.entry) continue;
          const wanted = isPlainObject(row?.override) ? row.override : {};
          try {
            await cfg.edit(localRow.entry, (current, inherited) => deepMergeLocal(isPlainObject(current) ? current : inherited, wanted));
          } catch (err) {
            errors.push(`${key}: ${err?.message ?? err}`);
          }
        }
        if (errors.length) throw new Error(errors.join('; '));
      },
      plugins: async (_section, backup) => {
        const snapshot = readBackupJson(backup.id, 'plugins.json');
        const pm = self.svc?.pluginManager;
        if (!snapshot || typeof snapshot !== 'object') {
          rollbackWarnings.push('回滚 plugins：备份中没有 plugins.json 快照');
          return;
        }
        if (!pm || typeof pm.listBundles !== 'function') {
          throw new Error('pluginManager 不可用，无法回滚 plugins');
        }
        const current = await pm.listBundles();
        const byName = new Map((current ?? []).map((bundle) => [String(bundle?.name ?? ''), bundle]));
        for (const raw of Array.isArray(snapshot.bundles) ? snapshot.bundles : []) {
          if (!raw || typeof raw.name !== 'string' || !raw.name) continue;
          const localBundle = byName.get(raw.name);
          if (!localBundle) {
            rollbackWarnings.push(`回滚 plugins：备份中的 ${raw.name} 在本机不存在（无卸载/安装逆操作），请手工确认`);
            continue;
          }
          if (typeof pm.setBundleEnabled === 'function' && Boolean(localBundle.enabled) !== Boolean(raw.enabled)) {
            await pm.setBundleEnabled(raw.name, Boolean(raw.enabled));
          }
        }
        if (Array.isArray(snapshot.plugins) && typeof pm.listPlugins === 'function' && typeof pm.setPluginEnabled === 'function') {
          const locals = await pm.listPlugins();
          const byId = new Map((locals ?? []).map((plugin) => [String(plugin?.entryId ?? ''), plugin]));
          const byModule = new Map();
          for (const plugin of locals ?? []) {
            const moduleName = String(plugin?.moduleName ?? plugin?.name ?? '');
            if (moduleName) byModule.set(moduleName, plugin);
          }
          for (const raw of snapshot.plugins) {
            if (!raw || !raw.id) continue;
            const local = byId.get(String(raw.id)) ?? (raw.name ? byModule.get(String(raw.name)) : null);
            if (!local) continue;
            if (Boolean(local.enabled) !== Boolean(raw.enabled)) {
              await pm.setPluginEnabled(local.entryId, Boolean(raw.enabled));
            }
          }
        }
      },
    };
  }

  /** 由各分区导出内容生成/更新本机基线（仅更新本次参与且导出成功的分区）。 */
  writeBaselineFromExports(sections, exports) {
    const current = this.baselines.read();
    const nextSections = { ...current.sections };
    let changed = false;
    for (const name of sections) {
      const exported = exports.get(name);
      if (!exported) continue;
      const section = baselineSectionFromExport(name, exported);
      if (!section) continue;
      nextSections[name] = section;
      changed = true;
    }
    if (!changed) return current.revision;
    const next = { ...current, revision: nextRevision(current), updatedAt: nowIso(), sections: nextSections };
    this.baselines.write(next);
    return next.revision;
  }

  /**
   * 记录 settings.json / plugins.json 快照（对应能力不可用时跳过）。
   * 真实 DSH 服务返回的 row/bundle/plugin 可能带服务代理对象或 getter，
   * 直接 JSON.stringify 会触发 "cannot get property toJSON without inject"；
   * 因此只保留恢复逻辑真正使用的普通字段，再做快照。
   * 失败向上抛出：pull 据此中止，push 由 createPushBackup 降级为 BACKUP_FAILED 警告。
   */
  async recordBackupSnapshots(backup) {
    const cfg = this.svc?.configEditor;
    if (cfg && typeof cfg.configuration === 'function') {
      const rows = await cfg.configuration();
      const settings = [];
      for (let index = 0; index < (rows ?? []).length; index += 1) {
        const row = rows[index];
        const override = row?.override;
        if (!isPlainObject(override) || Object.keys(override).length === 0) continue;
        const entry = row?.entry;
        const key = String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
        settings.push({
          entry: { id: key, name: String(entry?.name ?? entry?.meta?.title ?? key) },
          override: plainJsonClone(override) ?? {},
        });
      }
      backup.recordJson('settings.json', settings);
    }
    const pm = this.svc?.pluginManager;
    if (pm && typeof pm.listBundles === 'function') {
      const rawBundles = await pm.listBundles();
      const rawPlugins = typeof pm.listPlugins === 'function' ? await pm.listPlugins() : [];
      const bundles = (Array.isArray(rawBundles) ? rawBundles : [])
        .filter((bundle) => bundle && typeof bundle.name === 'string' && bundle.name)
        .map((bundle) => {
          const version = String(bundle.version ?? bundle.installTarget?.version ?? '');
          const spec = String(bundle.installTarget?.spec ?? bundle.spec ?? (version ? `${bundle.name}@${version}` : bundle.name));
          return { name: String(bundle.name), version, spec, enabled: bundle.enabled !== false };
        });
      const plugins = (Array.isArray(rawPlugins) ? rawPlugins : [])
        .map((plugin) => ({
          id: String(plugin?.entryId ?? plugin?.id ?? ''),
          name: String(plugin?.moduleName ?? plugin?.name ?? ''),
          enabled: Boolean(plugin?.enabled),
        }))
        .filter((plugin) => plugin.id);
      backup.recordJson('plugins.json', {
        bundles,
        plugins,
      });
    }
  }

  /**
   * 推送成功后记录 reason:'push' 备份：当前 state、当前 baseline、settings.json/plugins.json 快照；
   * 不记录文件副本（推送不改变本机文件）。失败不抛错，返回 BACKUP_FAILED 警告供调用方降级。
   */
  async createPushBackup({ state, commitSha, sections, baselineRevision }) {
    let backup = null;
    try {
      backup = await BackupSession.create({
        state,
        baseline: this.baselines.read(),
        reason: 'push',
        label: `push ${state.device?.name ?? shortId(state.device?.id)} ${shortId(commitSha)}`,
      });
      await this.recordBackupSnapshots(backup);
      const check = verifyBackup(backup.id);
      if (!check.ok) throw new OnePackError('BACKUP_VERIFY_FAILED', `备份校验失败：${check.errors.join('；')}`);
      backup.finalize({
        status: 'ok',
        result: { direction: 'push', ok: true, commitSha, sections, baselineRevision },
      });
      return { backupId: backup.id, warning: null };
    } catch (err) {
      if (backup) {
        try {
          backup.markFailed(err);
        } catch {
          // 忽略标记失败
        }
      }
      return {
        backupId: null,
        warning: warning('BACKUP_FAILED', `推送已成功，但推送备份记录失败：${err?.message ?? err}`),
      };
    }
  }

  async executePush({ state, cloud, sections, force, pin = null }) {
    const snapshot = await cloud.state();
    const baseSha = snapshot?.commitSha ?? null;
    if (pin && pin.baseCommitSha !== undefined && pin.baseCommitSha !== baseSha) {
      throw new OnePackError(
        'REMOTE_CHANGED',
        `远端在预览后已变化（预览基线 ${pin.baseCommitSha ? String(pin.baseCommitSha).slice(0, 7) : '空仓库'}，当前 ${baseSha ? String(baseSha).slice(0, 7) : '空仓库'}）；请重新预览。`,
      );
    }
    const baseline = this.baselines.read();
    const rootRaw = await cloud.readJson(MANIFEST_PATH, snapshot);
    const parsed = parseRemoteIndex(rootRaw);
    const myId = state.device.id;
    const myDir = deviceDir(myId);
    const warnings = [];
    const mine = parsed.devices.find((d) => d.id === myId) ?? null;
    let deviceManifest = null;
    if (mine) {
      deviceManifest = await cloud.readJson(mine.manifest, snapshot);
      // 冲突只看本设备命名空间：其他设备的 Push 不再阻塞本机。
      if (mine.updatedAt && String(mine.updatedAt) > String(state.lastSync?.at ?? '')) {
        if (!state.lastSync?.at) {
          warnings.push(
            warning(
              'BASELINE_ADOPTED',
              '远端已有本设备的历史备份，但本机没有同步记录；已收养为基线继续推送。',
            ),
          );
        } else if (!force) {
          throw new OnePackError(
            'REMOTE_AHEAD',
            '本设备在远端的备份比上次同步新（可能来自本机的另一处安装）；确认覆盖请先以 force 重新预览，或在 execute 时传 force。',
          );
        }
      }
    }
    const remoteFiles = deviceManifest && typeof deviceManifest.files === 'object' ? deviceManifest.files : {};

    const exports = new Map();
    const summarySections = {};
    const sectionWarnings = [];
    for (const name of sections) {
      const mod = SECTION_MODULES.get(name);
      if (!mod) {
        warnings.push(warning('SECTION_MISSING', `分区 ${name} 没有实现`));
        continue;
      }
      const perSection = [];
      try {
        const ctx = this.sectionContext(state, null, perSection, this.remoteView(cloud, snapshot, myDir));
        ctx.baseline = baseline;
        ctx.baselineItems = baseline.sections[name]?.items ?? null;
        const exported = await mod.export(ctx);
        exports.set(name, exported);
        summarySections[name] = summarizeExport(name, exported, perSection);
        warnings.push(...normalizeWarnings(exported?.warnings), ...perSection);
      } catch (err) {
        warnings.push(warning('SECTION_FAILED', `${name} 导出失败：${err?.message ?? err}`));
        summarySections[name] = { error: String(err?.message ?? err) };
      }
    }

    // 本设备命名空间下的写入集
    const writes = new Map();
    for (const exported of exports.values()) {
      for (const file of exported?.files ?? []) {
        if (file && typeof file.path === 'string') writes.set(myDir + file.path, file.content);
      }
    }
    if (writes.size === 0) throw new OnePackError('NOTHING_TO_SYNC', '没有可推送的内容（请检查分区开关）。');

    const filesMap = {};
    for (const [relPath, content] of writes) filesMap[relPath] = sha256(toBuffer(content));
    // 只上传真正变化的文件；比较基准是本设备 manifest.files 的 sha256
    // （Git blob 是 SHA-1，不可比）。
    const changed = new Map();
    for (const [relPath, content] of writes) {
      const previous = remoteFiles[relPath];
      if (typeof previous === 'string' && previous === filesMap[relPath]) continue;
      changed.set(relPath, content);
    }

    // 旧版单设备布局迁移
    const extraWrites = new Map();
    const deletes = [];
    /** 触发大删除护栏的分区（正常增量清理分支才有） */
    let massDeletion = [];
    let migrated = null;
    if (parsed.mode === 'legacy') {
      const legacy = parsed.legacyManifest;
      const legacyId = legacy?.device?.id;
      for (const relPath of Object.keys(legacy?.files ?? {})) {
        if (relPath === MANIFEST_PATH || relPath === README_PATH) continue;
        deletes.push(relPath);
      }
      if (legacyId && legacyId !== myId) {
        // 代为迁移：把那台设备的数据一次性复制进它自己的命名空间
        const movedFiles = {};
        for (const relPath of Object.keys(legacy?.files ?? {})) {
          if (relPath === MANIFEST_PATH || relPath === README_PATH) continue;
          const buf = await cloud.readFile(relPath, snapshot);
          if (buf == null) continue;
          const target = deviceDir(legacyId) + relPath;
          extraWrites.set(target, buf);
          movedFiles[target] = legacy.files[relPath];
        }
        extraWrites.set(
          deviceManifestPath(legacyId),
          `${JSON.stringify(
            { schema: 2, updatedAt: legacy?.updatedAt || '', device: legacy.device, sections: legacy?.sections || {}, files: movedFiles },
            null,
            2,
          )}\n`,
        );
        migrated = legacy.device?.name || shortId(legacyId);
      } else if (legacyId === myId) {
        migrated = state.device.name;
      }
    } else {
      // 正常增量清理：本设备命名空间中不在本次写入里的旧路径
      const plan = planPushDeletes({
        remoteFiles,
        writes,
        sections,
        myDir,
        keep: [deviceManifestPath(myId), README_PATH, ...keepPaths(sections, myDir)],
      });
      deletes.push(...plan.deletes);
      massDeletion = plan.mass;
      if (plan.mass.length && !force) {
        throw new OnePackError(
          'REMOTE_MASS_DELETE',
          `本次推送会删掉远端本设备备份里的大部分文件：${massDeleteText(plan.mass)}。多为本机目录暂不可达（换 profile / 路径不存在）导致枚举为空；确认无误请以 force 重新预览并执行。`,
        );
      }
    }

    if (changed.size === 0 && deletes.length === 0 && extraWrites.size === 0) {
      throw new OnePackError('NOTHING_TO_SYNC', '远端本设备命名空间已是最新，没有需要推送的变更。');
    }
    warnings.push(...this.pushConflictWarnings({ sections, exports, baseline, deviceManifest }));

    const now = nowIso();
    const myManifestPath = deviceManifestPath(myId);
    const myManifest = {
      schema: 2,
      updatedAt: now,
      device: state.device,
      sections: summarySections,
      files: filesMap,
    };
    const indexDevices = {};
    for (const d of parsed.devices) {
      if (d.id === myId) continue;
      indexDevices[d.id] = {
        name: d.name,
        platform: d.platform,
        updatedAt: d.updatedAt,
        sections: d.sections || undefined,
        manifest: d.legacy ? deviceManifestPath(d.id) : d.manifest,
      };
    }
    indexDevices[myId] = {
      name: state.device.name,
      platform: state.device.platform,
      updatedAt: now,
      sections: summarySections,
      manifest: myManifestPath,
    };
    const index = { schema: 2, updatedAt: now, devices: indexDevices };

    const uploads = new Map(changed);
    for (const [relPath, content] of extraWrites) {
      if (!uploads.has(relPath)) uploads.set(relPath, content);
    }
    uploads.set(myManifestPath, `${JSON.stringify(myManifest, null, 2)}\n`);
    uploads.set(MANIFEST_PATH, `${JSON.stringify(index, null, 2)}\n`);
    uploads.set(README_PATH, renderReadme(index));
    const message = `one-pack: push ${state.device.name}#${shortId(myId)} [${sections.join(',')}]`;
    const commit = await cloud.commit({
      writes: [...uploads.entries()].map(([relPath, content]) => ({ path: relPath, content })),
      deletes,
      message,
      snapshot,
      expectedBaseSha: baseSha,
    });

    const finishedAt = nowIso();
    const deviceViewMine = { id: myId, name: state.device.name };
    let baselineRevision = null;
    try {
      baselineRevision = this.writeBaselineFromExports(sections, exports);
    } catch (err) {
      warnings.push(warning('BASELINE_WRITE_FAILED', `推送已成功，但本机基线写入失败：${err?.message ?? err}`));
    }
    const nextState = this.store.update((current) => ({
      ...current,
      lastSync: { at: finishedAt, commitSha: commit.commitSha, direction: 'push', sections, device: deviceViewMine },
      remote: { commitSha: commit.commitSha, at: finishedAt },
    }));
    // 推送不改变本机文件，但成功后仍记录一条备份（当前 state/baseline + JSON 快照），
    // 便于面板「最近备份」刷新与事后回看；备份失败只降级为警告，不推翻已成功的推送。
    const pushBackup = await this.createPushBackup({
      state: nextState,
      commitSha: commit.commitSha,
      sections,
      baselineRevision,
    });
    if (pushBackup.warning) warnings.push(pushBackup.warning);
    const result = {
      direction: 'push',
      commitSha: commit.commitSha,
      firstCommit: Boolean(commit.firstCommit),
      sections,
      device: deviceViewMine,
      baselineRevision,
      backupId: pushBackup.backupId,
      summary: {
        sections: summarySections,
        files: uploads.size,
        deletes: deletes.length,
        massDeletion: massDeletion.map((m) => m.name),
        namespace: myDir,
        migrated: migrated || undefined,
      },
      warnings: normalizeWarnings(warnings),
    };
    this.store.addHistory({
      direction: 'push',
      device: deviceViewMine,
      sections,
      ok: true,
      commitSha: commit.commitSha,
      ...(pushBackup.backupId ? { backupId: pushBackup.backupId } : {}),
      summary: result.summary,
      // 「已跳过本机路径插件」「已跳过已归档会话」只在推送当时提示，不写入最近历史。
      warnings: filterPushOnlyWarnings(result.warnings),
    });
    return result;
  }

  async executePull({ state, cloud, sections, sourceDeviceId, expectedSourceId = null, ref = null, pin = null, resolutions = null }) {
    const pullRef = normalizePullRef(ref);
    // 与 previewPull 一致：ref 定点读历史快照，不传仍是分支 HEAD
    const snapshot = pullRef ? await cloud.state({ ref: pullRef }) : await cloud.state();
    // pin：预览时记住的 commit 必须与当前读取一致；force 不豁免，只能重新预览
    if (pin) {
      if (pin.pinCommitSha === null) {
        if (!snapshot?.empty) {
          throw new OnePackError('PREVIEW_STALE', '远端在预览后已有内容（预览时为空仓库）；请重新预览。');
        }
      } else if ((snapshot?.commitSha ?? null) !== pin.pinCommitSha) {
        throw new OnePackError(
          'PREVIEW_STALE',
          `远端在预览后已变化（预览 ${pin.pinCommitSha ? String(pin.pinCommitSha).slice(0, 7) : '空仓库'}，当前 ${snapshot?.commitSha ? String(snapshot.commitSha).slice(0, 7) : '空仓库'}）；请重新预览。`,
        );
      }
    }
    if (snapshot?.empty) throw new OnePackError('EMPTY_REMOTE', '远端仓库还没有 One Pack 快照。');
    if (pullRef && snapshot?.commitSha && snapshot.commitSha !== pullRef) {
      // 定点读取落到了别的 commit：宁可失败也不静默恢复成非目标版本
      throw new OnePackError('REF_MISMATCH', `远端未能定位 commit ${pullRef.slice(0, 7)}（实际读到 ${snapshot.commitSha}），已中止恢复。`);
    }
    const baseline = this.baselines.read();
    if (pin && pin.baselineRevision !== null && pin.baselineRevision !== undefined && baseline.revision !== pin.baselineRevision) {
      throw new OnePackError(
        'PREVIEW_STALE',
        `本机基线在预览后已变化（预览 revision ${pin.baselineRevision}，当前 ${baseline.revision}）；请重新预览。`,
      );
    }
    const rootRaw = await cloud.readJson(MANIFEST_PATH, snapshot);
    const parsed = parseRemoteIndex(rootRaw);
    const source = pickSource(parsed.devices, state, sourceDeviceId);
    if (expectedSourceId && source && source.id !== expectedSourceId) {
      throw new OnePackError(
        'PREVIEW_MISMATCH',
        `来源设备与预览不一致（预览 ${shortId(expectedSourceId)}，当前 ${shortId(source.id)}）；请重新预览。`,
      );
    }
    if (!source) {
      throw new OnePackError(
        'EMPTY_REMOTE',
        `远端没有匹配的来源备份。可用设备：${parsed.devices.length ? devicesText(parsed.devices) : '（无）'}`,
        { devices: parsed.devices.map(deviceView) },
      );
    }
    const remote = this.remoteView(cloud, snapshot, source.namespace);

    // Phase 1：只读计划（不备份、不写盘），校验冲突/删除集合与 resolutions
    const warnings = [];
    const plans = new Map();
    const allConflicts = [];
    const allDeletions = [];
    const failed = [];
    const summarySections = {};
    const applied = {};
    let restartRequired = false;
    const manual = { missing: [], preserved: [] };
    for (const name of APPLY_ORDER) {
      if (!sections.includes(name)) continue;
      const mod = SECTION_MODULES.get(name);
      if (!mod) continue;
      const perSection = [];
      try {
        const ctx = this.sectionContext(state, null, perSection);
        ctx.baseline = baseline;
        ctx.baselineItems = baseline.sections[name]?.items ?? null;
        ctx.resolutions = resolutions;
        const plan = await mod.planPull(ctx, remote);
        plans.set(name, plan);
        summarySections[name] = {
          ...(plan?.summary && typeof plan.summary === 'object' ? plan.summary : {}),
          actionCount: Array.isArray(plan?.actions) ? plan.actions.length : 0,
        };
        warnings.push(...normalizeWarnings(plan?.warnings), ...perSection);
        for (const raw of Array.isArray(plan?.conflicts) ? plan.conflicts : []) {
          const item = normalizeConflict(name, raw);
          if (item) allConflicts.push(item);
        }
        for (const raw of Array.isArray(plan?.deletions) ? plan.deletions : []) {
          if (!raw || typeof raw !== 'object') continue;
          allDeletions.push({
            ...raw,
            section: raw.section ?? name,
            key: raw.key ?? raw.path ?? '',
            path: raw.path ?? raw.key ?? '',
          });
        }
        const planManual = plan?.manual ?? plan?.context?.manual;
        if (planManual && typeof planManual === 'object') {
          for (const item of Array.isArray(planManual.missing) ? planManual.missing : []) manual.missing.push(item);
          for (const item of Array.isArray(planManual.preserved) ? planManual.preserved : []) manual.preserved.push(item);
        }
      } catch (err) {
        if (err?.code === 'SETTINGS_UNAVAILABLE' || err?.code === 'PLUGINS_UNAVAILABLE') {
          failed.push(name);
          warnings.push(warning('SECTION_FAILED', `${name} 计划失败：${err?.message ?? err}`));
          summarySections[name] = { error: String(err?.message ?? err) };
          continue;
        }
        throw err;
      }
    }
    const dedupeBy = (list, keyFn) => {
      const seen = new Set();
      return list.filter((item) => {
        const key = keyFn(item);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const conflicts = dedupeBy(allConflicts, conflictKeyOf).sort((a, b) => conflictKeyOf(a).localeCompare(conflictKeyOf(b)));
    const deletions = dedupeBy(allDeletions, (item) => `${item.section}:${item.key}`).sort((a, b) => `${a.section}:${a.key}`.localeCompare(`${b.section}:${b.key}`));
    const conflictKeys = conflicts.map(conflictKeyOf);
    const deletionKeys = deletions.map((item) => `${item.section}:${item.key}`);
    if (pin) {
      const expectedConflictKeys = Array.isArray(pin.conflictKeys) ? [...pin.conflictKeys].sort() : [];
      if (JSON.stringify(conflictKeys) !== JSON.stringify(expectedConflictKeys)) {
        throw new OnePackError('PREVIEW_STALE', '本次冲突集合与预览时不一致（本机或远端在预览后变化）；请重新预览。');
      }
      const expectedDeletionKeys = Array.isArray(pin.deletionKeys) ? [...pin.deletionKeys].sort() : [];
      if (JSON.stringify(deletionKeys) !== JSON.stringify(expectedDeletionKeys)) {
        throw new OnePackError('PREVIEW_STALE', '本次远端删除集合与预览时不一致；请重新预览。');
      }
    }
    this.validateResolutions(resolutions, conflicts);

    // 备份当前可迁移状态：失败即中止，不写盘
    let backup;
    try {
      backup = await BackupSession.create({
        state,
        baseline,
        reason: 'pull',
        label: `pull ${source.name ?? shortId(source.id)} ${shortId(snapshot.commitSha)}`,
      });
      await this.recordBackupSnapshots(backup);
      const check = verifyBackup(backup.id);
      if (!check.ok) throw new OnePackError('BACKUP_VERIFY_FAILED', `备份校验失败：${check.errors.join('；')}`);
    } catch (err) {
      if (backup) {
        try {
          backup.markFailed(err);
        } catch {
          // 忽略标记失败
        }
      }
      if (err instanceof OnePackError) throw err;
      throw new OnePackError('BACKUP_FAILED', `创建备份失败：${err?.message ?? err}`);
    }
    const backupId = backup.id;

    // Phase 2：应用已校验的计划；记录 touched 供失败回滚
    const nextBaselineSections = {};
    for (const [name, plan] of plans) {
      if (name === 'plugins') continue;
      const next = plan?.baseline ?? this.nextBaselineForPlan(name, plan, baseline, resolutions);
      if (next && (next.items || next.entries)) nextBaselineSections[name] = next;
    }
    const touched = [];
    const rollbackWarnings = [];
    const performRollback = async () => {
      let backupRead;
      try {
        backupRead = readBackup(backupId);
      } catch {
        backupRead = backup;
      }
      try {
        return await rollbackTouched({
          backup: backupRead,
          touched,
        handlers: this.buildRollbackHandlers({ state, plans, resolutions, warnings: rollbackWarnings }),
          order: APPLY_ORDER,
        });
      } catch (err) {
        return { ok: false, errors: [String(err?.message ?? err)], rolledBack: [] };
      }
    };
    const failAfterRollback = async (cause, phaseLabel) => {
      try {
        backup.markFailed(cause);
      } catch {
        // 忽略标记失败
      }
      const rollback = await performRollback();
      const detail = {
        backupId,
        rolledBack: rollback.rolledBack ?? [],
        rollbackErrors: rollback.errors ?? [],
        cause: cause?.code || 'APPLY_FAILED',
      };
      const causeText = cause?.message ?? String(cause);
      if (rollback.ok) {
        throw new OnePackError(
          'PULL_FAILED_ROLLED_BACK',
          `${phaseLabel}失败，已回滚本次改动（备份 ${backupId}）：${causeText}`,
          detail,
        );
      }
      throw new OnePackError(
        'PULL_ROLLBACK_FAILED',
        `${phaseLabel}失败且回滚不完整（备份 ${backupId}，可用它手动恢复）：${causeText}${rollback.errors?.length ? `；回滚错误：${rollback.errors.join('；')}` : ''}`,
        detail,
      );
    };
    let fatalError = null;
    for (const name of APPLY_ORDER) {
      if (!sections.includes(name)) continue;
      const mod = SECTION_MODULES.get(name);
      const plan = plans.get(name);
      if (!mod || !plan) continue;
      const perSection = [];
      touched.push(name);
      try {
        const ctx = this.sectionContext(state, backup.dir, perSection);
        ctx.backup = backup;
        ctx.baseline = baseline;
        ctx.baselineItems = baseline.sections[name]?.items ?? null;
        ctx.resolutions = resolutions;
        const applyResult = await mod.applyPull(ctx, remote, plan);
        summarySections[name] = {
          ...(plan?.summary && typeof plan.summary === 'object' ? plan.summary : {}),
          applied: true,
        };
        applied[name] = applyResult?.applied ?? true;
        warnings.push(...normalizeWarnings(plan?.warnings), ...normalizeWarnings(applyResult?.warnings), ...perSection);
        if (applyResult?.restartRequired) {
          restartRequired = true;
          warnings.push(warning('RESTART_REQUIRED', `${name} 已应用，部分改动需要重启插件/应用后生效。`));
        }
        if (name === 'plugins') {
          try {
            const exported = await mod.export(this.sectionContext(state));
            const sectionBaseline = baselineSectionFromExport('plugins', exported);
            if (sectionBaseline) nextBaselineSections.plugins = sectionBaseline;
          } catch {
            // 导出失败则保留旧 plugins 基线（基线不完整会阻断后续拉取）
          }
        } else if (applyResult?.baseline) {
          nextBaselineSections[name] = applyResult.baseline;
        }
      } catch (err) {
        if (err?.code === 'SETTINGS_UNAVAILABLE' || err?.code === 'PLUGINS_UNAVAILABLE') {
          failed.push(name);
          warnings.push(warning('SECTION_FAILED', `${name} 应用失败：${err?.message ?? err}`));
          summarySections[name] = { error: String(err?.message ?? err) };
          continue;
        }
        if (err?.fatal) {
          fatalError = err;
          break;
        }
        failed.push(name);
        warnings.push(warning('SECTION_FAILED', `${name} 应用失败：${err?.message ?? err}`));
        summarySections[name] = { error: String(err?.message ?? err) };
      }
    }
    if (fatalError) await failAfterRollback(fatalError, '拉取');

    const finishedAt = nowIso();
    const sourceView = deviceView(source);
    let baselineRevision = baseline.revision;
    if (failed.length === 0) {
      try {
        const current = this.baselines.read();
        const nextSections = { ...current.sections };
        for (const name of sections) {
          if (nextBaselineSections[name]) nextSections[name] = nextBaselineSections[name];
        }
        const nextBaseline = {
          ...current,
          revision: nextRevision(current),
          updatedAt: finishedAt,
          sections: nextSections,
        };
        this.baselines.write(nextBaseline);
        baselineRevision = nextBaseline.revision;
      } catch (err) {
        await failAfterRollback(err, '写入本机基线');
      }
    } else {
      warnings.push(warning('BASELINE_NOT_UPDATED', '部分分区未成功应用，本次不更新基线；请在处理失败分区后重新同步。'));
    }
    const manualResult = manual.missing.length || manual.preserved.length ? manual : undefined;
    const result = {
      direction: 'pull',
      commitSha: snapshot.commitSha,
      ref: pullRef,
      refCommitSha: snapshot.commitSha ?? null,
      sections,
      source: sourceView,
      summary: {
        sections: summarySections,
        applied,
        failed,
        source: sourceView,
        ref: pullRef,
        refCommitSha: snapshot.commitSha ?? null,
        ...(manualResult ? { manual: manualResult } : {}),
      },
      warnings: normalizeWarnings([...warnings, ...rollbackWarnings]),
      applied: { restartRequired },
      lastSync: null,
      ok: failed.length === 0,
      backupId,
      baselineRevision,
      rolledBack: false,
      ...(manualResult ? { manual: manualResult } : {}),
    };
    const ok = result.ok;
    let nextState;
    try {
      nextState = this.store.update((current) => ({
        ...current,
        lastSync: { at: finishedAt, commitSha: snapshot.commitSha, direction: 'pull', sections, source: sourceView },
        remote: { commitSha: snapshot.commitSha, at: finishedAt },
      }));
    } catch (err) {
      await failAfterRollback(err, '写入同步状态');
    }
    result.lastSync = nextState.lastSync;
    try {
      backup.finalize({
        status: ok ? 'ok' : 'failed',
        result: { direction: 'pull', ok, commitSha: snapshot.commitSha, sections, applied, failed, baselineRevision },
      });
    } catch {
      warnings.push(warning('BACKUP_FINALIZE_FAILED', `备份 ${backupId} 的状态记录失败，但本次拉取已应用。`));
      result.warnings = normalizeWarnings([...warnings, ...rollbackWarnings]);
    }
    this.store.addHistory({
      direction: 'pull',
      device: { id: state.device.id, name: state.device.name },
      sourceDevice: sourceView,
      sections,
      ok,
      commitSha: snapshot.commitSha,
      ...(pullRef ? { ref: pullRef } : {}),
      ...(failed.length ? { failed } : {}),
      backupId,
      baselineRevision,
      summary: result.summary,
      warnings: result.warnings,
    });
    return result;
  }
}

export { MANIFEST_PATH, README_PATH };
