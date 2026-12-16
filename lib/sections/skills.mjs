// skills 分区：同步 $DSH_HOME/skills 下的技能文件（默认关闭）。
// 契约见 DESIGN.md §1/§3/§5：export 返回 skills/_index.json + skills/<rel>；
// pull 以远端为准、覆盖前先备份、不删除本地多余文件。
import { copyFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { skillsRoot } from '../paths.mjs';
import {
  DEFAULT_EXCLUDES, ensureDir, inspectUploadSecrets, readBuffer, safeRelPath, sha256,
} from '../util.mjs';
import { isHardBlocked, scanFolder } from '../vendor/folders.mjs';
import { assertInsideRoot } from '../vendor/guard.mjs';
import { computeFilePlan } from '../baseline.mjs';

export const SECTION_NAME = 'skills';

const INDEX_PATH = 'skills/_index.json';
const LIMITS = {
  maxFiles: 2000,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxDepth: 12,
};

function jsonFile(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** 源端跳过原因归一化为不含内容的通用原因码 */
function skipReason(reason) {
  const text = String(reason ?? '');
  if (/密钥|secret/i.test(text)) return 'secret';
  if (/总量|单批|层级|数量/.test(text)) return 'too_many';
  if (/MB|过大|上限/.test(text)) return 'too_large';
  return 'blocked';
}

function scanLocalSkills() {
  const root = skillsRoot();
  const scanned = scanFolder(root, { patterns: DEFAULT_EXCLUDES, limits: LIMITS });
  return { root, ...scanned };
}

function localIndex(scanned) {
  const index = new Map();
  for (const file of scanned.files) {
    const buf = readBuffer(file.abs);
    if (!buf) continue;
    index.set(file.rel, { sha256: sha256(buf), size: buf.length });
  }
  return index;
}

async function readRemoteIndex(remote) {
  const payload = await remote.readJson(INDEX_PATH);
  if (payload === null || typeof payload !== 'object') return null;
  const files = payload.files && typeof payload.files === 'object' && !Array.isArray(payload.files)
    ? payload.files
    : {};
  const skipped = Array.isArray(payload.skipped)
    ? payload.skipped
      .filter((item) => item && typeof item.path === 'string' && item.path)
      .map((item) => ({ path: item.path, reason: typeof item.reason === 'string' && item.reason ? item.reason : 'blocked' }))
    : [];
  return { files, skipped, skippedTotal: Number.isInteger(payload.skippedTotal) ? payload.skippedTotal : skipped.length };
}

/** 校验远端相对路径：必须是安全相对路径，且不能是硬阻断的密钥类文件 */
function validateRel(relPath) {
  const safe = safeRelPath(relPath);
  if (!safe) return null;
  if (isHardBlocked(safe)) return null;
  return safe;
}

function backupFile(ctx, relPath, abs) {
  if (ctx?.backup && typeof ctx.backup.recordFileFromAbsolute === 'function') {
    ctx.backup.recordFileFromAbsolute({ section: 'skills', path: relPath, abs });
    return true;
  }
  const backupDir = ctx?.backupDir;
  if (!backupDir) return false;
  const target = join(backupDir, 'skills', relPath);
  ensureDir(dirname(target));
  copyFileSync(abs, target);
  return true;
}

function fatalError(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

function backupOrThrow(ctx, relPath, abs) {
  try {
    if (!backupFile(ctx, relPath, abs)) throw new Error('未提供备份目录');
  } catch (err) {
    throw fatalError(`备份技能文件 ${relPath} 失败：${err?.message ?? err}`);
  }
}

function recordCreated(ctx, relPath) {
  try {
    if (ctx?.backup && typeof ctx.backup.recordCreated === 'function') {
      ctx.backup.recordCreated({ section: 'skills', path: relPath });
    }
  } catch {
    // 仅用于回滚登记
  }
}

function buildBasePlan(ctx, remoteIndex, local) {
  const baselineItems = ctx?.baseline?.sections?.skills?.items ?? ctx?.baselineItems ?? {};
  const remoteItems = {};
  for (const [relPath, meta] of Object.entries(remoteIndex.files)) {
    const safe = validateRel(relPath);
    if (safe) remoteItems[safe] = { sha256: meta?.sha256 ?? null, size: meta?.size ?? 0 };
  }
  const localItems = {};
  for (const [relPath, meta] of local.entries()) localItems[relPath] = { sha256: meta.sha256, size: meta.size };
  return computeFilePlan({
    section: 'skills',
    baselineItems,
    remoteItems,
    localItems,
    resolutions: ctx?.resolutions ?? null,
    defaultResolution: 'local',
  });
}

function writeAtomic(abs, buf) {
  ensureDir(dirname(abs));
  const tmp = `${abs}.tmp-${process.pid}`;
  writeFileSync(tmp, buf);
  renameSync(tmp, abs);
}

const skillsSection = {
  name: SECTION_NAME,
  defaultEnabled: false,

  async export(ctx) {
    const warnings = [];
    let scanned;
    try {
      scanned = scanLocalSkills();
    } catch (err) {
      warnings.push(`读取技能目录失败：${err?.message ?? err}`);
      return { files: [], summary: { available: false, files: 0 }, warnings };
    }

    const skipped = [];
    for (const item of scanned.blocked) {
      warnings.push(`跳过技能文件 ${item.rel}：${item.reason}`);
      skipped.push({ path: item.rel, reason: skipReason(item.reason) });
    }
    if (scanned.files.length === 0 && scanned.blocked.length === 0) {
      return {
        files: [],
        summary: { files: 0, bytes: 0, secrets: { skipped: 0, rules: [] } },
        warnings: ['技能目录为空，skills 分区没有可导出的内容'],
      };
    }

    const index = {};
    const files = [];
    const secretRules = new Set();
    for (const file of scanned.files) {
      const buf = readBuffer(file.abs);
      if (!buf) {
        warnings.push(`无法读取技能文件 ${file.rel}`);
        continue;
      }
      const secret = inspectUploadSecrets(`skills/${file.rel}`, buf);
      if (secret.rules.length) {
        for (const rule of secret.rules) secretRules.add(rule);
        warnings.push(`技能文件 ${file.rel} 含疑似密钥值（${secret.rules.join('、')}），已上传（默认不拦截，仅提示）`);
      }
      index[file.rel] = { sha256: sha256(buf), size: buf.length };
      files.push({ path: `skills/${file.rel}`, content: buf });
    }
    files.push({
      path: INDEX_PATH,
      content: jsonFile({
        schema: 1,
        device: ctx?.state?.device ?? null,
        files: index,
        ...(skipped.length ? { skipped, skippedTotal: skipped.length } : {}),
      }),
    });

    return {
      files,
      summary: {
        files: Object.keys(index).length,
        bytes: scanned.totalBytes,
        blocked: scanned.blocked.length,
        skipped: skipped.length,
        secrets: { skipped: 0, rules: [...secretRules] },
      },
      warnings,
    };
  },

  async planPull(ctx, remote) {
    const remoteIndex = await readRemoteIndex(remote);
    if (!remoteIndex) {
      return {
        actions: [],
        summary: { files: 0, add: 0, update: 0 },
        warnings: ['远端没有 skills/_index.json，跳过 skills 分区'],
        context: { remote: null },
      };
    }

    const warnings = [];
    const skippedBySource = remoteIndex.skipped ?? [];
    for (const item of skippedBySource) {
      warnings.push(`源设备未同步 ${item.path}（${item.reason}）`);
    }
    let local;
    try {
      local = localIndex(scanLocalSkills());
    } catch {
      local = new Map();
    }

    const basePlan = buildBasePlan(ctx, remoteIndex, local);
    const actions = [];
    let add = 0;
    let update = 0;
    for (const action of basePlan.actions) {
      const meta = remoteIndex.files[action.path];
      if (action.kind === 'add') {
        actions.push({ kind: 'add', title: action.path, detail: `新增技能文件（${meta?.size ?? 0} B）` });
        add += 1;
      } else if (action.kind === 'update') {
        actions.push({ kind: 'update', title: action.path, detail: '覆盖本地技能文件（先备份）' });
        update += 1;
      }
    }
    for (const item of basePlan.conflicts) {
      actions.push({
        kind: 'conflict',
        title: item.path,
        detail: item.reason === 'remote-deleted' ? '远端已删除、本机已修改，保留本机' : '本机已修改，默认保留本机',
      });
    }
    for (const text of basePlan.warnings) {
      if (text === 'NO_BASELINE') {
        warnings.push({ code: 'NO_BASELINE', message: '本机没有 skills 基线，首次拉取按远端覆盖本机技能文件（覆盖前会备份）' });
      } else {
        warnings.push(text);
      }
    }
    for (const notice of basePlan.notices) {
      warnings.push({ code: notice.code || 'NOTICE', message: notice.message || notice.path || '' });
    }
    const baseline = { complete: true, items: basePlan.nextBaselineItems };

    return {
      actions,
      summary: {
        files: Object.keys(remoteIndex.files).length,
        add,
        update,
        delete: 0,
        conflict: basePlan.conflicts.length,
        skipped: skippedBySource.length,
      },
      warnings,
      skippedBySource,
      conflicts: basePlan.conflicts,
      deletions: basePlan.deletions,
      baseline,
      context: {
        remote: remoteIndex,
        actions: basePlan.actions,
        conflicts: basePlan.conflicts,
        deletions: basePlan.deletions,
        baseline,
      },
    };
  },

  async applyPull(ctx, remote, plan) {
    const remoteIndex = plan?.context?.remote ?? (await readRemoteIndex(remote));
    if (!remoteIndex) return { warnings: ['远端没有 skills/_index.json，跳过'], applied: {}, restartRequired: false };

    const root = skillsRoot();
    ensureDir(root);
    const warnings = [];
    const applied = { written: 0, unchanged: 0, backedUp: 0, deleted: 0 };
    let basePlan;
    if (Array.isArray(plan?.context?.actions)) {
      basePlan = { actions: plan.context.actions, nextBaselineItems: plan.context.baseline?.items ?? plan.baseline?.items ?? null };
    } else {
      let local;
      try {
        local = localIndex(scanLocalSkills());
      } catch {
        local = new Map();
      }
      basePlan = buildBasePlan(ctx, remoteIndex, local);
    }

    for (const action of basePlan.actions) {
      const safe = validateRel(action.path);
      if (!safe) {
        warnings.push(`技能路径不安全，已忽略：${action.path}`);
        continue;
      }
      const abs = assertInsideRoot(root, join(root, safe), '技能文件');
      const meta = remoteIndex.files[safe];
      if (action.kind !== 'add' && action.kind !== 'update') continue;
      const buf = await remote.readFile(`skills/${safe}`);
      if (!buf) {
        warnings.push(`远端缺少技能文件内容：${safe}`);
        continue;
      }
      if (meta?.sha256 && sha256(buf) !== meta.sha256) {
        warnings.push(`技能文件校验和不一致（仍以远端内容为准）：${safe}`);
      }
      const current = readBuffer(abs);
      if (current && sha256(current) === sha256(buf)) {
        applied.unchanged += 1;
        continue;
      }
      try {
        if (current) {
          backupOrThrow(ctx, safe, abs);
          applied.backedUp += 1;
        } else {
          recordCreated(ctx, safe);
        }
        writeAtomic(abs, buf);
        applied.written += 1;
      } catch (err) {
        if (err?.fatal) throw err;
        throw fatalError(`写入技能文件 ${safe} 失败：${err?.message ?? err}`);
      }
    }

    return {
      warnings,
      applied,
      restartRequired: false,
      ...(basePlan.nextBaselineItems
        ? { baseline: { complete: true, items: basePlan.nextBaselineItems } }
        : {}),
    };
  },
};

export default skillsSection;
