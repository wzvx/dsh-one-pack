// One Pack · 本地状态与历史（$DSH_HOME/one-pack/state.json）
// 只依赖 Node 内置模块。
import { appendFileSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { historyPath, statePath } from './paths.mjs';
import { normalizeSchedule } from './schedule.mjs';
import { ensureDir, filterPushOnlyWarnings, nowIso, readJson, writeJson } from './util.mjs';

export const SECTIONS = ['plugins', 'settings', 'skills', 'sessions'];
export const SECTION_DEFAULTS = {
  plugins: true,
  settings: true,
  skills: false,
  sessions: false,
};

/** 已移除的分区名：旧 state 中仍可能出现，读取时静默清理并落盘。 */
export const REMOVED_SECTIONS = ['files', 'agentInstructions', 'agentPresets'];

function deviceName() {
  try {
    return hostname() || 'unknown-device';
  } catch {
    return 'unknown-device';
  }
}

function normalizeState(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const sections = {};
  for (const name of SECTIONS) {
    const value = base.sections && typeof base.sections[name] === 'boolean'
      ? base.sections[name]
      : SECTION_DEFAULTS[name];
    sections[name] = value;
  }
  const device = base.device && typeof base.device === 'object' ? base.device : {};
  return {
    schema: 2,
    device: {
      id: typeof device.id === 'string' && device.id ? device.id : randomUUID(),
      name: typeof device.name === 'string' && device.name ? device.name : deviceName(),
      platform: typeof device.platform === 'string' && device.platform ? device.platform : process.platform,
    },
    repo: typeof base.repo === 'string' ? base.repo.trim() : '',
    branch: typeof base.branch === 'string' && base.branch.trim() ? base.branch.trim() : 'main',
    sections,
    schedule: normalizeSchedule(base.schedule),
    lastSync: base.lastSync && typeof base.lastSync === 'object' ? base.lastSync : null,
    remote: base.remote && typeof base.remote === 'object' ? base.remote : null,
  };
}

export class StateStore {
  constructor({ file = statePath() } = {}) {
    this.file = file;
  }

  /** 读取并规范化；首次使用或缺 device id 时落盘 */
  read() {
    const raw = readJson(this.file, null);
    const state = normalizeState(raw);
    const needsPersist =
      !raw ||
      !raw.device ||
      raw.device.id !== state.device.id ||
      raw.device.name !== state.device.name ||
      raw.schema !== 2 ||
      Object.prototype.hasOwnProperty.call(raw, 'files') ||
      Boolean(raw.sections && REMOVED_SECTIONS.some((name) => Object.prototype.hasOwnProperty.call(raw.sections, name)));
    if (needsPersist) {
      try {
        writeJson(this.file, state);
      } catch {
        // 只读环境（测试）下忽略落盘失败
      }
    }
    return state;
  }

  write(state) {
    const next = normalizeState(state);
    writeJson(this.file, next);
    return next;
  }

  update(mutator) {
    const current = this.read();
    const next = mutator(current);
    return this.write(next ?? current);
  }

  /** 最近优先的历史记录 */
  history(limit = 50) {
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 500) : 50;
    let text = '';
    try {
      text = readFileSync(historyPath(), 'utf8');
    } catch {
      return [];
    }
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        // 兼容旧记录：已跳过本机路径插件 / 已归档会话的 warning 只在推送当时提示，
        // 读取旧 history.jsonl 时也过滤掉，避免继续出现在最近历史。
        if (row && Array.isArray(row.warnings)) row.warnings = filterPushOnlyWarnings(row.warnings);
        rows.push(row);
      } catch {
        // 跳过坏行
      }
    }
    return rows.slice(-size).reverse();
  }

  addHistory(entry) {
    ensureDir(statePath().replace(/[\\/][^\\/]+$/, ''));
    const row = { at: nowIso(), ...entry };
    try {
      appendFileSync(historyPath(), `${JSON.stringify(row)}\n`, 'utf8');
    } catch {
      // 忽略写入失败
    }
    return row;
  }
}
