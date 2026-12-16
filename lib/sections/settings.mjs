// settings 分区：只同步"显式覆盖"的插件配置，敏感字段递归脱敏。
// 契约见 DESIGN.md §1/§3/§5；远端格式 {entries:{<entryId>:{name,override}},redacted:[[...]]}。
import { deepClone, isPlainObject, redactSecrets } from '../util.mjs';
import { computeSettingsPlan } from '../baseline.mjs';

export const SECTION_NAME = 'settings';

const FILE_PATH = 'settings/config.json';
/** 敏感字段在远端的占位符：pull 时保留本机现值，不写回 '***' */
const MASK = '***';

function sectionError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function getEditor(ctx) {
  const cfg = ctx?.svc?.configEditor;
  if (!cfg || typeof cfg.configuration !== 'function' || typeof cfg.edit !== 'function') {
    throw sectionError(
      'SETTINGS_UNAVAILABLE',
      '配置编辑器不可用（configEditor 缺失），无法同步 settings 分区。',
    );
  }
  return cfg;
}

function entryKey(entry, index) {
  return String(entry?.id ?? entry?.entryId ?? entry?.patchId ?? entry?.name ?? `entry-${index}`);
}

function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return deepClone(patch);
  const out = deepClone(base);
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : deepClone(value);
  }
  return out;
}

/** 去掉 '***' 占位后的远端 override（脱敏字段保留本机值） */
function stripMask(node) {
  if (Array.isArray(node)) return node.map(stripMask);
  if (!isPlainObject(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (value === MASK) continue;
    out[key] = stripMask(value);
  }
  return out;
}

/** 由本机完整配置 + 远端 override（去掉脱敏占位）得到要持久化的完整配置 */
function buildNext(current, inherited, remoteOverride) {
  const base = isPlainObject(current) ? current : isPlainObject(inherited) ? inherited : {};
  return deepMerge(base, stripMask(remoteOverride));
}

/** 远端 override 与本机显式 override 是否等价（'***' 视作任意值） */
function overridesEqual(remote, local) {
  if (remote === MASK) return true;
  if (isPlainObject(remote)) {
    if (!isPlainObject(local)) return false;
    return Object.keys(remote).every((key) => overridesEqual(remote[key], local[key]));
  }
  if (Array.isArray(remote)) return JSON.stringify(remote) === JSON.stringify(local);
  return remote === local;
}

function getAtPath(root, trail) {
  let node = root;
  for (const key of trail) {
    if (node === null || node === undefined || typeof node !== 'object') return undefined;
    node = node[key];
  }
  return node;
}

/** 远端 override 里的脱敏路径（数组） */
function maskTrails(node, trail = [], out = []) {
  if (Array.isArray(node)) {
    node.forEach((item, index) => maskTrails(item, [...trail, String(index)], out));
    return out;
  }
  if (!isPlainObject(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (value === MASK) out.push([...trail, key]);
    else maskTrails(value, [...trail, key], out);
  }
  return out;
}

/** 读端兼容 schema 1/2：优先用 per-entry redacted，否则从 '***' 扫描回退 */
function redactedTrails(entry, remoteData) {
  if (Array.isArray(entry?.redacted)) return entry.redacted.map((trail) => (Array.isArray(trail) ? trail.map(String) : String(trail).split('.')));
  const payload = remoteData?.raw ?? {};
  // schema 1 顶层 redacted 是扁平数组，无法可靠映射到 entry；仍以值扫描为准
  return maskTrails(isPlainObject(entry?.override) ? entry.override : {});
}

function manualForEntry(key, remoteOverride, localRow) {
  const local = localRow?.override;
  const missing = [];
  const preserved = [];
  for (const trail of maskTrails(isPlainObject(remoteOverride) ? remoteOverride : {})) {
    const current = getAtPath(local, trail);
    const path = trail.join('.');
    if (current === undefined || current === null || current === '' || current === MASK) {
      missing.push({ entry: key, path });
    } else {
      preserved.push({ entry: key, path });
    }
  }
  return { missing, preserved };
}

function mergeManual(target, extra) {
  target.missing.push(...(extra.missing ?? []));
  target.preserved.push(...(extra.preserved ?? []));
  return target;
}

function jsonFile(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function readRemote(remote) {
  const payload = await remote.readJson(FILE_PATH);
  if (payload === null || typeof payload !== 'object') return null;
  const entries = isPlainObject(payload.entries) ? payload.entries : {};
  return {
    entries,
    redacted: Array.isArray(payload.redacted) ? payload.redacted : [],
  };
}

const settingsSection = {
  name: SECTION_NAME,
  defaultEnabled: true,

  async export(ctx) {
    const warnings = [];
    const cfg = ctx?.svc?.configEditor;
    if (!cfg || typeof cfg.configuration !== 'function') {
      ctx?.warn?.('configEditor 不可用，跳过 settings 分区');
      return {
        files: [],
        summary: { available: false, entries: 0 },
        warnings: ['configEditor 不可用，settings 分区未导出'],
      };
    }

    const rows = await cfg.configuration();
    const entries = {};
    const redacted = [];
    for (let index = 0; index < (rows ?? []).length; index++) {
      const row = rows[index];
      const override = row?.override;
      if (!isPlainObject(override) || Object.keys(override).length === 0) continue;
      const key = entryKey(row?.entry, index);
      const safe = redactSecrets(override);
      entries[key] = {
        name: String(row?.entry?.name ?? row?.entry?.meta?.title ?? key),
        override: safe.value,
        redacted: safe.paths,
      };
      for (const trail of safe.paths) redacted.push(trail);
    }

    const payload = {
      schema: 2,
      device: ctx?.state?.device ?? null,
      entries,
      redacted,
    };
    const count = Object.keys(entries).length;
    return {
      files: [{ path: FILE_PATH, content: jsonFile(payload) }],
      summary: { entries: count, redacted: redacted.length },
      warnings,
    };
  },

  async planPull(ctx, remote) {
    const cfg = getEditor(ctx);
    const remoteData = await readRemote(remote);
    if (!remoteData) {
      return {
        actions: [],
        summary: { entries: 0, actions: 0 },
        warnings: ['远端没有 settings/config.json，跳过 settings 分区'],
        context: { remote: null },
      };
    }

    const rows = await cfg.configuration();
    const local = new Map();
    for (let index = 0; index < (rows ?? []).length; index++) {
      const row = rows[index];
      local.set(entryKey(row?.entry, index), row);
    }

    const localEntries = {};
    for (const [key, row] of local.entries()) {
      localEntries[key] = { override: isPlainObject(row?.override) ? row.override : {} };
    }
    const baselineEntries = ctx?.baseline?.sections?.settings?.entries ?? ctx?.baselineEntries ?? {};
    const basePlan = computeSettingsPlan({
      baselineEntries,
      remoteEntries: remoteData.entries,
      localEntries,
      resolutions: ctx?.resolutions ?? null,
    });

    const actions = [];
    const warnings = [];
    let missing = 0;
    const manual = { missing: [], preserved: [] };
    for (const [key, entry] of Object.entries(remoteData.entries)) {
      const row = local.get(key);
      if (!row) {
        missing += 1;
        mergeManual(manual, manualForEntry(key, entry?.override, null));
        warnings.push(`本地没有配置条目 ${key}（不会自动创建，请手工添加后重试）`);
        continue;
      }
      const wanted = isPlainObject(entry?.override) ? entry.override : {};
      const entryManual = manualForEntry(key, wanted, row);
      mergeManual(manual, entryManual);
      for (const item of entryManual.missing) warnings.push(`敏感字段需手工补录：${item.entry}:${item.path}`);
      for (const item of entryManual.preserved) warnings.push(`已保留本机敏感字段：${item.entry}:${item.path}`);
    }

    const effectiveActions = [];
    for (const action of basePlan.actions) {
      if (action.kind !== 'update') continue;
      const key = action.entry;
      const row = local.get(key);
      if (!row) continue;
      const wanted = isPlainObject(remoteData.entries[key]?.override) ? remoteData.entries[key].override : {};
      // 首次无基线但两边等价：不产生动作，只更新基线
      if (action.reason === 'no-baseline' && overridesEqual(wanted, row.override)) continue;
      effectiveActions.push(action);
      actions.push({
        kind: 'update',
        title: key,
        detail: `覆盖 ${action.changedPaths?.length ?? Object.keys(wanted).length} 个配置字段`,
      });
    }

    for (const text of basePlan.warnings) {
      if (text === 'NO_BASELINE') {
        warnings.push({ code: 'NO_BASELINE', message: '本机没有 settings 基线，首次拉取会按远端覆盖本机配置（敏感字段仍以本机为准）' });
      } else if (!/^本地没有配置条目/.test(text)) {
        warnings.push(text);
      }
    }
    for (const notice of basePlan.notices) {
      warnings.push({ code: notice.code || 'NOTICE', message: notice.message || notice.path || '' });
    }
    for (const item of manual.missing) {
      // 手工补录提示已按字段逐条加入 warnings，避免重复
      void item;
    }

    return {
      actions,
      summary: {
        entries: Object.keys(remoteData.entries).length,
        actions: actions.length,
        missing,
        manual: { missing: manual.missing.length, preserved: manual.preserved.length },
        conflicts: basePlan.conflicts.length,
      },
      warnings,
      conflicts: basePlan.conflicts,
      manual,
      context: {
        remote: remoteData,
        manual,
        actions: effectiveActions,
        baseline: { complete: true, entries: basePlan.nextBaselineEntries },
      },
    };
  },

  async applyPull(ctx, remote, plan) {
    const cfg = getEditor(ctx);
    const remoteData = plan?.context?.remote ?? (await readRemote(remote));
    if (!remoteData) return { warnings: ['远端没有 settings/config.json，跳过'], applied: {}, restartRequired: false };

    const warnings = [];
    const rows = await cfg.configuration();
    const local = new Map();
    for (let index = 0; index < (rows ?? []).length; index++) {
      const row = rows[index];
      local.set(entryKey(row?.entry, index), row);
    }

    let rowManual = plan?.manual;
    if (!rowManual) {
      rowManual = { missing: [], preserved: [] };
      for (const [key, entry] of Object.entries(remoteData.entries)) {
        mergeManual(rowManual, manualForEntry(key, entry?.override, local.get(key)));
        if (!local.get(key)) warnings.push(`本地没有配置条目 ${key}（不会自动创建，请手工添加后重试）`);
      }
    }
    let actions = plan?.context?.actions;
    let nextBaselineEntries = plan?.context?.baseline?.entries ?? null;
    if (!Array.isArray(actions)) {
      const localEntries = {};
      for (const [key, row] of local.entries()) {
        localEntries[key] = { override: isPlainObject(row?.override) ? row.override : {} };
      }
      const basePlan = computeSettingsPlan({
        baselineEntries: ctx?.baseline?.sections?.settings?.entries ?? ctx?.baselineEntries ?? {},
        remoteEntries: remoteData.entries,
        localEntries,
        resolutions: ctx?.resolutions ?? null,
      });
      actions = basePlan.actions.filter((action) => {
        if (action.kind !== 'update' || action.reason !== 'no-baseline') return true;
        const row = local.get(action.entry);
        const wanted = isPlainObject(remoteData.entries[action.entry]?.override) ? remoteData.entries[action.entry].override : {};
        return Boolean(row) && !overridesEqual(wanted, row.override);
      });
      nextBaselineEntries = basePlan.nextBaselineEntries;
      for (const text of basePlan.warnings) {
        if (text === 'NO_BASELINE') {
          warnings.push({ code: 'NO_BASELINE', message: '本机没有 settings 基线，首次拉取会按远端覆盖本机配置（敏感字段仍以本机为准）' });
        } else if (!/^本地没有配置条目/.test(text)) warnings.push(text);
      }
      for (const notice of basePlan.notices) warnings.push({ code: notice.code || 'NOTICE', message: notice.message || notice.path || '' });
    }
    let changed = 0;
    let fields = 0;
    for (const action of actions) {
      if (action.kind !== 'update') continue;
      const key = action.entry;
      const entry = remoteData.entries[key];
      const row = local.get(key);
      if (!row || !row.entry) {
        continue;
      }
      const wanted = isPlainObject(entry?.override) ? entry.override : {};
      try {
        await cfg.edit(row.entry, (current, inherited) => buildNext(current, inherited, wanted));
        changed += 1;
        fields += Object.keys(wanted).length;
      } catch (err) {
        const fatal = new Error(`应用 ${key} 失败：${err?.message ?? err}`);
        fatal.fatal = true;
        throw fatal;
      }
    }

    return {
      warnings,
      applied: { entries: changed, fields },
      manual: rowManual,
      restartRequired: false,
      ...(nextBaselineEntries
        ? { baseline: { complete: true, entries: nextBaselineEntries } }
        : {}),
    };
  },
};

export default settingsSection;
