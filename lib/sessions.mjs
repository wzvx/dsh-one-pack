// One Pack · sessions 分区适配器
// 只依赖 Node 内置模块。会话/附件算法在 lib/vendor/*（改造自 dsh-github-sync，MIT）。
//
// 职责：把本机各工作区的会话文件（多帧 zstd）与被引用附件导出到远端 sessions/；
// 拉取时只重压头帧把 cwd 重映射到本机，再按 body 前缀比较决定 skip / write / fork。
//
// 核心算法（不许改）：
// - 会话文件是多帧 zstd 顺序拼接，头帧一行 header；body = 头帧之后的全部字节。
// - 改 cwd 只重压头帧，尾部帧字节原样保留，保证跨机后两边 body 仍是同一条 append-only 字节链。
// - 冲突判定只比较 body（头帧 cwd 跨机必然不同）。
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { backupsDir, sessionsRoot, workspaceJsonPath } from './paths.mjs';
import { ensureDir, formatBytes, readJson, sha256, stamp as makeStamp } from './util.mjs';
import {
  SESSION_FILE,
  SUPPORTED_VERSION,
  compareSessions,
  readHeader,
  rewriteSession,
  sessionBody,
  validateSession,
} from './vendor/sessionlog.mjs';
import {
  attachmentObjectPath,
  collectAttachmentRefs,
  extFor,
  readAttachment,
  restoreAttachment,
} from './vendor/attachments.mjs';
import { listSessionsForCwd, readTitleFast } from './vendor/localsessions.mjs';
import { projectDir } from './vendor/sessiondir.mjs';
import { projectKey, samePath } from './vendor/projectkey.mjs';
import { isHex64, isSafeSegment } from './vendor/guard.mjs';

export const NAME = 'sessions';
export const DEFAULT_ENABLED = false;
export const INDEX_PATH = 'sessions/_index.json';
/** 删除墓碑：记下「本设备已经删掉的会话」，拉取时不再让它们复活。 */
export const TOMBSTONES_PATH = 'sessions/_tombstones.json';
/** 墓碑条数上限（只留最近的，防清单无限增长）。 */
export const MAX_TOMBSTONES = 5000;
/** 撕裂检测参数：mtime 距今小于 recentMs 视为可能在写，再等 retryMs 复看大小。 */
export const STABILITY_DEFAULTS = { recentMs: 2000, retryMs: 350 };

/** 单个附件的大小上限：GitHub blob API 在几十 MB 以上很吃时间，超出只给 warning */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// 远端项目目录名来自 projectKey()：只含 [A-Za-z0-9._-] 与 `~XXXX` 转义，额外允许 `~`
const SAFE_REMOTE_SEGMENT = /^[A-Za-z0-9._~-]+$/;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function isDirectory(p) {
  try {
    return Boolean(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 远端数据拼进本地/远端路径前的守卫 */
function isSafeRemoteSegment(seg, max = 251) {
  return typeof seg === 'string'
    && seg.length > 0
    && seg.length <= max
    && seg !== '.'
    && seg !== '..'
    && SAFE_REMOTE_SEGMENT.test(seg);
}

function isSafeRemoteSessionPath(rel) {
  return typeof rel === 'string'
    && /^sessions\/[A-Za-z0-9._~-]+\/[A-Za-z0-9._-]+\.jsonl\.zstd$/.test(rel);
}

function sessionRemotePath(project, id) {
  return `sessions/${project}/${id}.jsonl.zstd`;
}

function attachmentRemotePath(sha, ext) {
  return `sessions/attachments/${sha}.${ext}`;
}

/** 本地附件对象路径（sha 非法返回 null，不抛） */
function localAttachmentPath(sha) {
  if (!isHex64(sha)) return null;
  try {
    return attachmentObjectPath(sha);
  } catch {
    return null;
  }
}

async function tryReadFile(remote, relPath) {
  try {
    const data = await remote.readFile(relPath, remote.snapshot);
    return data ?? null;
  } catch {
    return null;
  }
}

/**
 * 会话日志撕裂检测：宿主可能正在往 .jsonl.zstd 追加帧。
 * mtime 很新时二次取 stat，大小或 mtime 变了就判定「正在写」，本次整单元跳过——
 * 拷走半帧会让两台机器各自以为同步成功，尾部消息却永久消失。
 * stat/wait 可注入，便于测试构造「两次读取不一致」。
 */
export async function sessionFileUnstable(file, opts = {}) {
  const recentMs = Number(opts.recentMs ?? STABILITY_DEFAULTS.recentMs);
  const retryMs = Number(opts.retryMs ?? STABILITY_DEFAULTS.retryMs);
  const stat = typeof opts.stat === 'function' ? opts.stat : (p) => statSync(p);
  const wait = typeof opts.wait === 'function'
    ? opts.wait
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let first;
  try {
    first = stat(file);
  } catch {
    return false;
  }
  if (Date.now() - Number(first?.mtimeMs ?? 0) > recentMs) return false;
  await wait(retryMs);
  let second;
  try {
    second = stat(file);
  } catch {
    return true;
  }
  return Number(second?.size) !== Number(first?.size) || Number(second?.mtimeMs) !== Number(first?.mtimeMs);
}

/**
 * 跨机路径重定基：导出清单里的 sourceHome 换成本机 homedir。
 * 只在两侧都是绝对路径且前缀确实匹配时给出映射，否则返回 null（保持原有回退链）。
 */
function buildHomeRebase(sourceHome, localHome = homedir()) {
  const from = String(sourceHome ?? '').trim().replace(/[\\/]+$/, '');
  if (!from || !isAbsolute(from)) return null;
  const to = String(localHome ?? '').trim().replace(/[\\/]+$/, '');
  if (!to || !isAbsolute(to)) return null;
  const lower = (text) => text.toLowerCase().replace(/\\/g, '/');
  if (lower(from) === lower(to)) return null;
  return (candidate) => {
    const text = String(candidate ?? '').trim();
    if (!text || !isAbsolute(text)) return null;
    const a = lower(text);
    const f = lower(from);
    if (a === f) return to;
    if (!a.startsWith(f + '/')) return null;
    // join 统一分隔符，避免 Windows 上出现 C:\Users\x/work 这种混写路径。
    return join(to, text.slice(from.length));
  };
}

/** 读远端墓碑清单；缺失或结构不对都按空处理（不阻断拉取）。 */
async function readTombstoneItems(remote) {
  if (!remote || typeof remote.readJson !== 'function') return [];
  const raw = await tryReadJson(remote, TOMBSTONES_PATH);
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return items.filter((it) => it && typeof it.id === 'string' && isSafeSegment(it.id));
}

/**
 * 生成新的墓碑清单：上次推上去、这次本机连枚举都枚举不到的会话记碑；本机重新出现则撤碑。
 * 上次清单读不到时返回 null（本轮不写这个文件，交给 keepOnPush 保住远端既有墓碑）。
 */
async function buildTombstones(ctx, sessions, seen, warnings) {
  const remote = ctx?.remote;
  if (!remote || typeof remote.readJson !== 'function') return null;
  let previous = null;
  try {
    const raw = await remote.readJson(INDEX_PATH, remote.snapshot);
    previous = raw && typeof raw.sessions === 'object' && raw.sessions ? raw.sessions : {};
  } catch (err) {
    warnings.push(`读取上次会话清单失败，本轮保留远端墓碑不更新：${err?.message ?? err}`);
    return null;
  }
  const existing = await readTombstoneItems(remote);
  const byId = new Map();
  for (const item of existing) byId.set(String(item.id), item);
  for (const id of Object.keys(sessions)) byId.delete(id);
  const deletedAt = new Date().toISOString();
  for (const id of Object.keys(previous)) {
    if (sessions[id] || seen.has(id)) continue;
    if (byId.has(id)) continue;
    const project = typeof previous[id]?.project === 'string' ? previous[id].project : '';
    byId.set(id, { id, project, deletedAt });
  }
  // 没有墓碑要写：远端本来也没有就干脆不写这个文件（否则每次 push 内容都在变，
  // 会把「没有需要推送的变更」判定打成永远有变更）；远端有过墓碑则清一次空表。
  if (byId.size === 0) return existing.length ? { schema: 1, items: [] } : null;
  const items = [...byId.values()]
    .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
    .slice(0, MAX_TOMBSTONES);
  // updatedAt 取最新一条墓碑的时间而不是当前时刻：清单不变时字节完全一致，push 才不会空转。
  return { schema: 1, updatedAt: items[0].deletedAt, items };
}

async function tryReadJson(remote, relPath) {
  try {
    return (await remote.readJson(relPath, remote.snapshot)) ?? null;
  } catch {
    return null;
  }
}

/** 原子写：先写 .tmp 再 rename，避免半新半旧 */
function writeFileAtomic(file, data) {
  ensureDir(dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

/**
 * 备份一个将被覆盖的会话文件到 <backupRoot>/sessions/<projectKey>/<id>/。
 * 有 BackupSession 时登记进清单（供回滚/恢复）；否则直接拷贝。
 * 备份失败会抛错：调用方必须中止本次拉取，避免无备份覆盖。
 */
function backupSessionFile(ctx, file, cwd, backupRoot, applied) {
  const rel = `${projectKey(cwd)}/${basename(dirname(file))}/${SESSION_FILE}`;
  if (ctx?.backup && typeof ctx.backup.recordFile === 'function') {
    const current = readFileSync(file);
    const dest = ctx.backup.recordFile({ section: 'sessions', path: rel, content: current });
    applied.backups.push(dest || join(backupRoot, 'sessions', rel));
    return dest;
  }
  const dest = join(backupRoot, 'sessions', rel);
  ensureDir(dirname(dest));
  copyFileSync(file, dest);
  applied.backups.push(dest);
  return dest;
}

function recordCreated(ctx, section, path) {
  try {
    if (ctx?.backup && typeof ctx.backup.recordCreated === 'function') ctx.backup.recordCreated({ section, path });
  } catch {
    // 记录创建仅用于回滚；登记失败不阻断写入
  }
}

/**
 * 编排器执行 pull 时会传 ctx.backupDir = backups/<yyyyMMddHHmmss>；
 * 优先复用它，保证一次同步只产生一个备份目录，也保证 plan 与 apply 的 fork 文件名一致。
 */
function stampFromBackupDir(backupDir) {
  if (typeof backupDir !== 'string' || !backupDir) return null;
  const base = basename(backupDir);
  const match = /^(\d{14})(?:-[a-z0-9]+)?$/i.exec(base);
  return match ? match[1] : null;
}

/**
 * 归档会话不参与同步：workspace.json 的 global.archivedSessionIds 是权威来源。
 * 读不到就当作没有归档（不影响同步主流程）。
 */
function readArchivedSessionIds() {
  try {
    const doc = readJson(workspaceJsonPath(), null);
    const ids = doc && doc.global && Array.isArray(doc.global.archivedSessionIds) ? doc.global.archivedSessionIds : [];
    const set = new Set();
    for (const id of ids) if (typeof id === 'string' && id) set.add(id);
    return set;
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------------------
// 工作区枚举（导出用）
// ---------------------------------------------------------------------------

/** svc.workspaceRegistry.list()；不可用返回 null（由调用方回退并 warning） */
function registryList(ctx) {
  const registry = ctx?.svc?.workspaceRegistry;
  if (!registry || typeof registry.list !== 'function') return null;
  try {
    const list = registry.list();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** workspaceRegistry.list() → Map<小写工作区路径, Set<已挂载会话 id>>；registry 不可用返回 null */
function buildAttachedMap(ctx) {
  const list = registryList(ctx);
  if (list === null) return null;
  const map = new Map();
  for (const ws of list) {
    if (!ws || typeof ws !== 'object') continue;
    const key = String(ws.path || '').toLowerCase();
    if (!key) continue;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    if (Array.isArray(ws.sessionIds)) {
      for (const sid of ws.sessionIds) set.add(sid);
    }
  }
  return map;
}

function workspacesFromRegistry(ctx, warnings) {
  const list = registryList(ctx);
  if (list === null) {
    warnings.push('workspaceRegistry 不可用：已回退为扫描本机 sessions 目录');
    return null;
  }
  if (list.length === 0) {
    warnings.push('workspaceRegistry 为空：已回退为扫描本机 sessions 目录');
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const ws of list) {
    const p = typeof ws === 'string' ? ws : ws?.path;
    if (typeof p !== 'string' || !p.trim()) continue;
    const key = p.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: p.trim(), title: typeof ws?.title === 'string' ? ws.title : null });
  }
  return out;
}

/** 没有注册表时的兜底：扫 $DSH_HOME/sessions/*，用会话头帧的绝对 cwd 反推工作区列表 */
function workspacesFromDisk() {
  const root = sessionsRoot();
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    let subs;
    try {
      subs = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subs) {
      if (!sub.isDirectory()) continue;
      try {
        const buf = readFileSync(join(dir, sub.name, SESSION_FILE));
        const cwd = readHeader(buf)?.cwd;
        if (typeof cwd !== 'string' || !cwd.trim()) continue;
        const key = cwd.trim().toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ path: cwd.trim(), title: null });
        break; // 一个项目目录只需取一次 cwd
      } catch {
        // 坏会话/非会话目录：继续找下一个
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 目标工作区解析（拉取用）
// ---------------------------------------------------------------------------

/** ctx.state 里可能记录的本机工作区候选（v1 的 state schema 没有 workspaces 字段，做宽松读取） */
function stateCwdCandidates(state) {
  const out = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  };
  push(state?.workspace?.path);
  push(state?.cwd);
  if (Array.isArray(state?.workspaces)) {
    for (const w of state.workspaces) push(typeof w === 'string' ? w : w?.path);
  }
  return out;
}

function firstAvailableWorkspace(ctx) {
  const list = registryList(ctx);
  if (!list) return null;
  for (const ws of list) {
    const p = typeof ws === 'string' ? ws : ws?.path;
    if (typeof p === 'string' && isDirectory(p)) return p;
  }
  return null;
}

/**
 * 远端项目 → 本机落点 cwd。
 * 优先用 _index.projects[project].originalCwd；本机不存在时依次尝试 ctx.state、第一个可用工作区。
 */
function resolveTargetCwd(project, meta, ctx, fallbackCwd, warnings) {
  const original = typeof meta?.originalCwd === 'string' ? meta.originalCwd.trim() : '';
  if (original && isDirectory(original)) return original;
  if (original) warnings.push(`原工作区不存在：${original}（项目 ${project}）`);

  for (const candidate of stateCwdCandidates(ctx?.state)) {
    if (isDirectory(candidate)) {
      warnings.push(`项目 ${project} 改用本机登记的工作区：${candidate}`);
      return candidate;
    }
  }
  if (fallbackCwd) {
    warnings.push(`项目 ${project} 改用第一个可用工作区：${fallbackCwd}`);
    return fallbackCwd;
  }
  warnings.push(`项目 ${project} 没有可用工作区，相关会话已跳过`);
  return null;
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

/**
 * 导出所有工作区的会话 + 被引用附件。
 * @returns {{files:{path:string,content:string|Buffer}[], summary:object, warnings:string[]}}
 */
export async function exportSessions(ctx = {}) {
  const warnings = [];
  const state = ctx.state ?? {};
  const device = state.device ?? {};
  const workspaces = workspacesFromRegistry(ctx, warnings) ?? workspacesFromDisk();
  const archived = readArchivedSessionIds();
  let archivedSkipped = 0;

  const files = [];
  const projects = {};
  const sessions = {};
  const attachments = {};
  /** 本机枚举到过的会话 id（含本轮被跳过的）：只有枚举不到的才算被删除 */
  const seen = new Set();
  let unstableSkipped = 0;
  let sessionBytes = 0;
  let attachmentBytes = 0;

  for (const ws of workspaces) {
    const cwd = ws.path;
    let project;
    try {
      project = projectKey(cwd);
    } catch {
      warnings.push(`无法计算项目键，已跳过工作区：${cwd}`);
      continue;
    }
    if (!isSafeRemoteSegment(project)) {
      warnings.push(`项目键不含安全字符，已跳过工作区：${cwd}`);
      continue;
    }

    const rows = listSessionsForCwd(cwd);
    if (!rows.length) continue;
    projects[project] = { originalCwd: cwd, title: ws.title || basename(cwd) || project };

    for (const row of rows) {
      if (row.error) {
        warnings.push(`会话 ${row.dirName} 无法解析，已跳过：${row.error}`);
        continue;
      }
      if (!isSafeSegment(row.id)) {
        warnings.push(`会话 id 不合法，已跳过：${JSON.stringify(String(row.id ?? row.dirName).slice(0, 40))}`);
        continue;
      }
      const id = row.id;
      seen.add(id);
      if (sessions[id]) {
        warnings.push(`会话 id 重复，已跳过：${row.file}`);
        continue;
      }

      if (archived.has(id)) {
        archivedSkipped += 1;
        continue;
      }

      if (await sessionFileUnstable(row.file, ctx.stability)) {
        unstableSkipped += 1;
        warnings.push(`会话 ${id} 正在写入（两次读取不一致），本次整单元跳过，下次同步再带上`);
        continue;
      }
      let buf;
      try {
        buf = readFileSync(row.file);
      } catch (err) {
        warnings.push(`读取会话失败（${row.file}）：${err.message}`);
        continue;
      }
      let header;
      try {
        header = readHeader(buf);
      } catch (err) {
        warnings.push(`会话 ${id} 头帧无法解析，已跳过：${err.message}`);
        continue;
      }
      if (header.version !== SUPPORTED_VERSION) {
        warnings.push(`会话 ${id} 版本 v${header.version} 不是 v${SUPPORTED_VERSION}，已跳过`);
        continue;
      }
      if (typeof header.cwd === 'string' && header.cwd && !samePath(header.cwd, cwd)) {
        warnings.push(`会话 ${id} 记录的 cwd 与所在工作区不一致（${header.cwd}），按所在工作区导出`);
      }

      const bodySha = row.bodySha256 ?? sha256(sessionBody(buf));
      sessions[id] = {
        project,
        title: row.title ?? readTitleFast(buf) ?? null,
        bodySha,
        bytes: buf.length,
        updatedAt: new Date(row.mtimeMs || Date.now()).toISOString(),
      };
      files.push({ path: sessionRemotePath(project, id), content: buf });
      sessionBytes += buf.length;

      // 附件按会话 body 里的 attachment 引用收集（内容寻址读本地对象）
      let refs = [];
      try {
        refs = collectAttachmentRefs(buf);
      } catch (err) {
        warnings.push(`会话 ${id} 附件引用解析失败：${err.message}`);
      }
      for (const ref of refs) {
        if (attachments[ref.sha]) continue;
        const label = ref.name || ref.sha.slice(0, 12);
        let data;
        try {
          data = readAttachment(ref.sha);
        } catch {
          data = null;
        }
        if (!data) {
          warnings.push(`附件在本机缺失，已跳过：${label}`);
          continue;
        }
        if (data.length > MAX_ATTACHMENT_BYTES) {
          warnings.push(`附件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1048576)}MB，已跳过：${label}`);
          continue;
        }
        const ext = extFor(ref.mediaType, ref.name);
        attachments[ref.sha] = {
          bytes: data.length,
          mediaType: ref.mediaType || '',
          name: ref.name ?? null,
          ext,
        };
        files.push({ path: attachmentRemotePath(ref.sha, ext), content: data });
        attachmentBytes += data.length;
      }
    }
  }

  // 若某个工作区的会话全部被归档，不要留下空的 projects 项
  for (const key of Object.keys(projects)) {
    const hasSession = Object.values(sessions).some((item) => item.project === key);
    if (!hasSession) delete projects[key];
  }
  if (archivedSkipped > 0) warnings.push(`已跳过 ${archivedSkipped} 个已归档会话（归档会话不同步）`);
  if (unstableSkipped > 0) warnings.push(`本次跳过 ${unstableSkipped} 个正在写入的会话`);

  const tombstones = await buildTombstones(ctx, sessions, seen, warnings);
  if (tombstones) {
    files.push({ path: TOMBSTONES_PATH, content: JSON.stringify(tombstones, null, 2) + String.fromCharCode(10) });
  }

  const index = {
    schema: 1,
    device: {
      id: typeof device.id === 'string' && device.id ? device.id : 'unknown',
      name: typeof device.name === 'string' && device.name ? device.name : 'unknown',
      platform: typeof device.platform === 'string' && device.platform ? device.platform : process.platform,
    },
    projects,
    sessions,
    attachments,
    sourceHome: homedir(),
  };
  // _index.json 放在最前面，方便人读
  files.unshift({ path: INDEX_PATH, content: `${JSON.stringify(index, null, 2)}\n` });

  return {
    files,
    summary: {
      projects: Object.keys(projects).length,
      sessions: Object.keys(sessions).length,
      attachments: Object.keys(attachments).length,
      tombstones: tombstones?.items?.length ?? null,
      skippedUnstable: unstableSkipped,
      sessionBytes,
      attachmentBytes,
      bytes: sessionBytes + attachmentBytes,
      files: files.length,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// planPull（只读，不写本地）
// ---------------------------------------------------------------------------

/**
 * @param {{state?:object, store?:object, svc?:object, warn?:Function}} ctx
 * @param {{snapshot?:any, readJson:Function, readText:Function, readFile:Function}} remote
 * @returns {{actions:{kind:string,title?:string,detail?:string}[], summary:object, warnings:string[], context:object}}
 */
export async function planPull(ctx = {}, remote) {
  const warnings = [];
  const actions = [];
  const counts = { write: 0, skip: 0, fork: 0, blocked: 0, import: 0, archived: 0, attachments: 0, tombstoned: 0 };
  let bytes = 0;
  const empty = () => ({
    actions,
    summary: { ...counts, items: 0, bytes: 0 },
    warnings,
    context: { index: null, stamp: null, items: [] },
  });

  if (!remote || typeof remote.readJson !== 'function' || typeof remote.readFile !== 'function') {
    warnings.push('远端读取接口不可用，无法规划 sessions 拉取');
    return empty();
  }

  const index = await tryReadJson(remote, INDEX_PATH);
  if (!index || typeof index !== 'object' || !index.sessions || typeof index.sessions !== 'object') {
    warnings.push('远端没有可用的 sessions/_index.json，sessions 分区无可拉取内容');
    return empty();
  }
  if (index.schema !== 1) warnings.push(`sessions/_index.json schema=${index.schema}，按 v1 兼容处理`);

  const archived = readArchivedSessionIds();
  const tombstones = new Set((await readTombstoneItems(remote)).map((it) => String(it.id)));
  const projects = index.projects && typeof index.projects === 'object' ? index.projects : {};
  // 跨机还原：清单记了导出机的 home 时，把每个项目的 originalCwd 前缀换成本机 home，
  // 命中真实目录就直接用，不再退回「第一个可用工作区」这种猜测。
  const rebase = buildHomeRebase(index.sourceHome, ctx?.localHome);
  if (rebase) {
    for (const meta of Object.values(projects)) {
      const original = typeof meta?.originalCwd === 'string' ? meta.originalCwd.trim() : '';
      const mapped = rebase(original);
      if (mapped && mapped !== original && isDirectory(mapped)) {
        meta.originalCwd = mapped;
        warnings.push(`项目目录按导出机 home 重定基：${original} → ${mapped}`);
      }
    }
  }
  const sessionsIndex = index.sessions;
  const attachmentsIndex = index.attachments && typeof index.attachments === 'object' ? index.attachments : {};
  const stamp = stampFromBackupDir(ctx?.backupDir) ?? makeStamp();
  const fallbackCwd = firstAvailableWorkspace(ctx);
  const cwdCache = new Map();
  const cwdForProject = (project) => {
    if (cwdCache.has(project)) return cwdCache.get(project);
    const cwd = resolveTargetCwd(project, projects[project], ctx, fallbackCwd, warnings);
    cwdCache.set(project, cwd);
    return cwd;
  };

  const items = [];
  // 预取"工作区已挂载会话"表：小写路径 -> Set(id)；registry 不可用为 null（不强制补挂拉取）
  const attachedMap = buildAttachedMap(ctx);

  for (const [id, entry] of Object.entries(sessionsIndex)) {
    if (!isSafeSegment(id)) {
      warnings.push(`远端会话 id 不合法，已跳过：${JSON.stringify(String(id).slice(0, 40))}`);
      continue;
    }
    if (archived.has(id)) {
      counts.archived += 1;
      continue;
    }
    const title = typeof entry?.title === 'string' && entry.title.trim() ? entry.title.trim() : null;
    const project = typeof entry?.project === 'string' ? entry.project : '';
    const label = title || id;

    if (!isSafeRemoteSegment(project)) {
      warnings.push(`远端会话 ${id} 的 project 字段不合法，已跳过`);
      counts.blocked += 1;
      actions.push({ kind: 'blocked', title: label, detail: 'project 字段不合法，拒绝写入' });
      continue;
    }

    const targetCwd = cwdForProject(project);
    if (!targetCwd) {
      counts.blocked += 1;
      actions.push({ kind: 'blocked', title: label, detail: '本机没有可用工作区' });
      continue;
    }

    const remotePath = sessionRemotePath(project, id);
    const dir = projectDir(targetCwd);
    const localFile = join(dir, id, SESSION_FILE);

    // 墓碑：来源设备已经删掉这个会话，本机也没有实体 → 不复活（本机还存的交给下面的冲突判定，不代删本机）
    if (tombstones.has(id) && !existsSync(localFile)) {
      counts.tombstoned += 1;
      actions.push({ kind: 'skip', title: label, detail: '来源设备已删除该会话，不复活' });
      continue;
    }

    // 快速路径：先只读本地。本地 body 的 sha256 若与远端索引一致，就完全不用下载
    // 远端会话——拉取预览曾因为逐个 blob GET 串行而很慢。
    let localBuf = null;
    if (existsSync(localFile)) {
      try {
        localBuf = readFileSync(localFile);
      } catch (err) {
        warnings.push(`本地会话 ${id} 不可读，将覆盖写入：${err.message}`);
        localBuf = null;
      }
    }
    let localBodySha = null;
    if (localBuf) {
      try {
        localBodySha = sha256(sessionBody(localBuf));
      } catch {
        localBodySha = null;
      }
    }
    const remoteBodySha = typeof entry?.bodySha === 'string' ? entry.bodySha.toLowerCase() : '';
    const bodyMatches = Boolean(localBuf && localBodySha && remoteBodySha && localBodySha === remoteBodySha);

    let remoteBuf = null;
    if (!bodyMatches) {
      remoteBuf = await tryReadFile(remote, remotePath);
      if (!remoteBuf) {
        warnings.push(`远端会话读取失败：${remotePath}`);
        counts.blocked += 1;
        actions.push({ kind: 'blocked', title: label, detail: `远端文件读取失败：${remotePath}` });
        continue;
      }
    }

    let rewritten;
    if (bodyMatches) {
      // body 相同、只差头帧 cwd：本地文件已经是最新内容，直接用本地字节走 skip 分支。
      rewritten = localBuf;
    } else {
      let check;
      try {
        check = validateSession(remoteBuf);
      } catch (err) {
        warnings.push(`远端会话 ${id} 无法解析：${err.message}`);
        counts.blocked += 1;
        actions.push({ kind: 'blocked', title: label, detail: `会话校验失败：${err.message}` });
        continue;
      }
      if (!check.ok) {
        warnings.push(`远端会话 ${id} 校验失败（坏行 ${check.badLines}），已跳过`);
        counts.blocked += 1;
        actions.push({ kind: 'blocked', title: label, detail: `会话校验失败（坏行 ${check.badLines}）` });
        continue;
      }
      try {
        rewritten = rewriteSession(remoteBuf, { newCwd: targetCwd }).buffer;
      } catch (err) {
        warnings.push(`会话 ${id} cwd 重映射失败：${err.message}`);
        counts.blocked += 1;
        actions.push({ kind: 'blocked', title: label, detail: `cwd 重映射失败：${err.message}` });
        continue;
      }
    }

    let action = 'write';
    let reason = bodyMatches ? '内容一致（本地 body 与远端相同，未下载远端）' : '本地不存在，写入';
    let forkFile = null;

    if (existsSync(localFile)) {
      if (!localBuf) {
        action = 'write';
        reason = '本地文件不可读，覆盖写入';
      } else if (localBuf.equals(rewritten)) {
        action = 'skip';
        reason = '内容一致';
      } else {
        let cmp;
        try {
          cmp = compareSessions(localBuf, rewritten);
        } catch {
          cmp = 'diverged';
        }
        if (cmp === 'equal') {
          action = 'skip';
          reason = 'body 一致（仅 cwd 不同）';
        } else if (cmp === 'local-ahead') {
          action = 'skip';
          reason = '本地更新（本地 body 是远端的前缀扩展），保留本地';
          warnings.push(`会话 ${id} 本地领先远端，已跳过（保留本地）`);
        } else if (cmp === 'remote-ahead') {
          action = 'write';
          reason = '远端更新（远端 body 是本地的前缀扩展），覆盖本地';
        } else {
          action = 'fork';
          reason = `两端分叉：保留本地，远端版本另存为 ${id}-remote-<stamp>.jsonl.zstd`;
          warnings.push(`会话 ${id} 两端分叉：本地保留，远端版本另存为 ${id}-remote-${stamp}.jsonl.zstd`);
        }
      }
    }

    // 附件计划：只还原本地缺失的对象；applyPull 时再真正取字节（plan 不缓存大 Buffer）
    const attachmentPlan = [];
    for (const ref of collectAttachmentRefs(remoteBuf || localBuf)) {
      const local = localAttachmentPath(ref.sha);
      if (!local || existsSync(local)) continue;
      const meta = attachmentsIndex[ref.sha] && typeof attachmentsIndex[ref.sha] === 'object'
        ? attachmentsIndex[ref.sha]
        : {};
      const rawExt = typeof meta.ext === 'string' ? meta.ext.toLowerCase() : '';
      const ext = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : extFor(ref.mediaType, ref.name);
      attachmentPlan.push({ sha: ref.sha, ext, name: meta.name ?? ref.name ?? null });
    }
    for (const att of attachmentPlan) {
      counts.attachments += 1;
      actions.push({
        kind: 'attachment',
        title: att.name || att.sha.slice(0, 12),
        detail: `还原附件 ${attachmentRemotePath(att.sha, att.ext)}`,
      });
    }

    if (action === 'fork') {
      forkFile = join(dir, `${id}-remote-${stamp}.jsonl.zstd`);
    }
    let needsAttach = false;
    if (action === 'skip' && existsSync(localFile)) {
      counts.import += 1;
      needsAttach = attachedMap !== null && !(attachedMap.get(String(targetCwd).toLowerCase())?.has(id) ?? false);
    }
    counts[action] += 1;
    if (action === 'write' || action === 'fork') bytes += rewritten.length;

    // 展示 kind：内容一致的 skip 保持 skip（预览明细会过滤掉）；但会话还没挂进
    // 目标工作区时标成 attach（补挂），让这种真实动作留在明细里可确认。
    // item.action 仍是 'skip'，applyPull 的落地语义不变。
    const displayKind = needsAttach ? 'attach' : action;
    const detailParts = [reason, `→ ${targetCwd}`];
    if (needsAttach) detailParts.push('补挂工作区');
    if (displayKind !== 'skip' || attachmentPlan.length) {
      detailParts.push(formatBytes(rewritten.length));
    }
    actions.push({ kind: displayKind, title: label, detail: detailParts.join(' · ') });

    items.push({
      id,
      project,
      title,
      targetCwd,
      action,
      remotePath,
      localFile,
      forkFile,
      bytes: rewritten.length,
      bodySha: sha256(sessionBody(rewritten)),
      // applyPull 重新读远端再重映射；这里只带引用，避免 plan 里塞大 Buffer
      attachments: attachmentPlan,
    });
  }

  return {
    actions,
    summary: {
      write: counts.write,
      skip: counts.skip,
      fork: counts.fork,
      blocked: counts.blocked,
      import: counts.import,
      archived: counts.archived,
      attachments: counts.attachments,
      tombstoned: counts.tombstoned,
      items: items.length,
      bytes,
    },
    warnings,
    context: { index, stamp, items },
  };
}

// ---------------------------------------------------------------------------
// applyPull（只落地 sessions / attachments / workspaceRegistry）
// ---------------------------------------------------------------------------

/** 把会话挂到工作区：resolveByPath → create（目录必须存在）→ attachSession */
async function attachToWorkspace(ctx, cwd, title, sessionId, stampState, warnings) {
  const registry = ctx?.svc?.workspaceRegistry;
  if (!registry) {
    warnings.push('workspaceRegistry 不可用：会话已写入磁盘，但无法挂载到工作区');
    return;
  }
  const key = cwd.toLowerCase();
  let ws = stampState.wsCache.get(key);
  if (!ws) {
    try {
      ws = typeof registry.resolveByPath === 'function' ? await registry.resolveByPath(cwd) : null;
    } catch (err) {
      warnings.push(`解析工作区失败（${cwd}）：${err.message}`);
      ws = null;
    }
    if (!ws && typeof registry.create === 'function') {
      try {
        ws = await registry.create(cwd, title || basename(cwd));
        stampState.applied.workspacesCreated += 1;
      } catch (err) {
        warnings.push(`创建工作区失败（${cwd}）：${err.message}`);
        return;
      }
    }
    if (ws) stampState.wsCache.set(key, ws);
  }
  if (!ws) {
    warnings.push(`工作区不可用，会话无法挂载：${cwd}`);
    return;
  }
  if (typeof ws.attachSession !== 'function') {
    warnings.push(`工作区对象没有 attachSession，会话未挂载：${sessionId}`);
    return false;
  }
  const already = Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId);
  try {
    await ws.attachSession(sessionId);
    if (!already) stampState.applied.imported += 1;
    return true;
  } catch (err) {
    warnings.push(`挂载会话失败（${sessionId}）：${err.message}`);
    return false;
  }
}

/**
 * @param {{state?:object, store?:object, svc?:object, warn?:Function}} ctx
 * @param {{snapshot?:any, readJson:Function, readText:Function, readFile:Function}} remote
 * @param {object} plan planPull() 的返回值
 * @returns {{warnings:string[], applied:object, restartRequired?:boolean}}
 */
export async function applyPull(ctx = {}, remote, plan) {
  const warnings = [];
  const applied = {
    sessions: 0,
    forked: 0,
    imported: 0,
    attachments: 0,
    workspacesCreated: 0,
    backups: [],
  };
  const context = plan?.context && typeof plan.context === 'object' ? plan.context : {};
  const items = Array.isArray(context.items) ? context.items : [];
  if (!items.length) return { warnings, applied };
  if (!remote || typeof remote.readFile !== 'function') {
    warnings.push('远端读取接口不可用，sessions 拉取未落地');
    return { warnings, applied };
  }

  const stamp = typeof context.stamp === 'string' && context.stamp ? context.stamp : makeStamp();
  const backupRoot = typeof ctx?.backupDir === 'string' && ctx.backupDir
    ? ctx.backupDir
    : join(backupsDir(), stamp);
  const stampState = { applied, wsCache: new Map() };

  // 1) 附件先就位：会话文件里引用的附件在打开会话前就应该存在
  const seenAttachments = new Set();
  for (const item of items) {
    for (const att of Array.isArray(item?.attachments) ? item.attachments : []) {
      if (!att || typeof att.sha !== 'string' || seenAttachments.has(att.sha)) continue;
      seenAttachments.add(att.sha);
      const local = localAttachmentPath(att.sha);
      if (!local) {
        warnings.push(`附件 sha 不合法，拒绝写入：${JSON.stringify(String(att.sha).slice(0, 40))}`);
        continue;
      }
      if (existsSync(local)) continue;
      const ext = typeof att.ext === 'string' && /^[a-z0-9]{1,8}$/.test(att.ext) ? att.ext : 'bin';
      const remotePath = attachmentRemotePath(att.sha, ext);
      const data = await tryReadFile(remote, remotePath);
      if (!data) {
        warnings.push(`远端附件读取失败：${remotePath}`);
        continue;
      }
      if (sha256(data) !== att.sha.toLowerCase()) {
        warnings.push(`附件内容与 sha 不符，拒绝写入：${remotePath}`);
        continue;
      }
      try {
        if (!existsSync(local)) recordCreated(ctx, 'sessions', `attachments/${att.sha}.${ext}`);
        const res = restoreAttachment(att.sha, data);
        if (res?.written) applied.attachments += 1;
      } catch (err) {
        warnings.push(`附件写入失败（${remotePath}）：${err.message}`);
      }
    }
  }

  // 2) 会话：重压头帧改 cwd → 备份 → 写入 → 注册工作区
  for (const item of items) {
    if (!item || (item.action !== 'write' && item.action !== 'fork')) continue;
    if (!isSafeSegment(item.id)) {
      warnings.push(`会话 id 不合法，拒绝写入：${JSON.stringify(String(item.id).slice(0, 40))}`);
      continue;
    }
    const targetCwd = typeof item.targetCwd === 'string' ? item.targetCwd : '';
    if (!isDirectory(targetCwd)) {
      warnings.push(`工作区目录不存在，跳过会话 ${item.id}：${targetCwd || '(空)'}`);
      continue;
    }
    const remotePath = item.remotePath;
    if (!isSafeRemoteSessionPath(remotePath)) {
      warnings.push(`远端会话路径不合法，拒绝读取：${JSON.stringify(String(remotePath).slice(0, 80))}`);
      continue;
    }

    let rewritten;
    try {
      const remoteBuf = await tryReadFile(remote, remotePath);
      if (!remoteBuf) {
        warnings.push(`远端会话读取失败：${remotePath}`);
        continue;
      }
      const check = validateSession(remoteBuf);
      if (!check.ok) {
        warnings.push(`远端会话校验失败（坏行 ${check.badLines}），跳过：${item.id}`);
        continue;
      }
      rewritten = rewriteSession(remoteBuf, { newCwd: targetCwd });
    } catch (err) {
      warnings.push(`会话 ${item.id} 重映射失败：${err.message}`);
      continue;
    }

    const dir = projectDir(targetCwd);
    ensureDir(dir);

    if (item.action === 'fork') {
      // 分叉：本地文件保持原样，远端版本另存为同项目目录下的扁平文件（人工合并素材）
      const forkFile = join(dir, `${item.id}-remote-${stamp}.jsonl.zstd`);
      try {
        recordCreated(ctx, 'sessions', `fork/${basename(forkFile)}`);
        writeFileAtomic(forkFile, rewritten.buffer);
        applied.forked += 1;
        warnings.push(`会话 ${item.id} 分叉：远端版本已另存为 ${forkFile}`);
      } catch (err) {
        warnings.push(`会话 ${item.id} 分叉副本写入失败：${err.message}`);
      }
      continue;
    }

    const localFile = join(dir, item.id, SESSION_FILE);
    const existed = existsSync(localFile);
    if (existed) {
      backupSessionFile(ctx, localFile, targetCwd, backupRoot, applied);
    } else {
      recordCreated(ctx, 'sessions', `${projectKey(targetCwd)}/${item.id}/${SESSION_FILE}`);
    }
    try {
      writeFileAtomic(localFile, rewritten.buffer);
      applied.sessions += 1;
    } catch (err) {
      const fatal = new Error(`会话 ${item.id} 写入失败：${err.message}`);
      fatal.fatal = true;
      throw fatal;
    }
    await attachToWorkspace(ctx, targetCwd, item.title, item.id, stampState, warnings);
  }

  // 3) 导入步骤：已经在本地的会话（内容一致而跳过、或历史分叉保留本地）也要确保
  // 挂到工作区。否则第一次拉取时如果没有成功挂载，之后每次都会因为 body 一致而
  // 跳过，工作区里永远看不到这些会话。
  const importedIds = new Set();
  for (const item of items) {
    if (!item || (item.action !== 'skip' && item.action !== 'fork')) continue;
    if (!isSafeSegment(item.id) || importedIds.has(item.id)) continue;
    const targetCwd = typeof item.targetCwd === 'string' ? item.targetCwd : '';
    if (!targetCwd || !isDirectory(targetCwd)) continue;
    if (!item.localFile || !existsSync(item.localFile)) continue;
    importedIds.add(item.id);
    await attachToWorkspace(ctx, targetCwd, item.title, item.id, stampState, warnings);
  }

  // 会话列表是宿主启动时扫盘登记的：拉取真正改动/挂载过会话就提示刷新界面（面板的
  // 「立即重启」即重新加载；attach 走宿主 workspaceRegistry 实时挂载时通常刷新即可见）。
  const sessionsChanged = applied.sessions > 0 || applied.imported > 0 || applied.forked > 0;
  return { warnings, applied, restartRequired: sessionsChanged };
}

export default {
  name: NAME,
  defaultEnabled: DEFAULT_ENABLED,
  /** push 做增量清理时绝不删掉这个文件（跨轮次累积的删除墓碑） */
  keepOnPush: [TOMBSTONES_PATH],
  export: exportSessions,
  planPull,
  applyPull,
};

// DESIGN.md §5 要求 re-export 的会话算法入口（名字按契约固定）
export {
  readHeader as readSessionHeader,
  rewriteSession as rewriteSessionCwd,
  sessionBody,
  compareSessions,
} from './vendor/sessionlog.mjs';
