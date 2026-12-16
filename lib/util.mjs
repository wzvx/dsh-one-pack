// One Pack · 通用工具
// 只依赖 Node 内置模块。
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** sha256 hex（string 按 utf8，Buffer 按原样） */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 递归创建目录 */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 读 JSON，失败返回 fallback */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 原子写 JSON（先写 .tmp 再 rename） */
export function writeJson(file, value) {
  ensureDir(dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return value;
}

/** yyyyMMddHHmmss（本地时区） */
export function stamp(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function nowIso() {
  return new Date().toISOString();
}

// 只在推送当时（预览/结果）提示、不进入「最近历史」的两类 warning：
// 本机路径插件被跳过、已归档会话被跳过。其余 warning 仍照常记录进历史。
const PUSH_ONLY_WARNING_PATTERNS = [
  /^已跳过不在同步范围内的插件/,
  /^已跳过 \d+ 个已归档会话/,
];

/** 该 warning 是否只属于推送当时提示（不写入最近历史） */
export function isPushOnlyWarning(item) {
  const message = typeof item === 'string' ? item : String(item?.message ?? '');
  return PUSH_ONLY_WARNING_PATTERNS.some((re) => re.test(message));
}

/** 过滤掉只属于推送当时的 warning；保留其他 warning 的原顺序与形状 */
export function filterPushOnlyWarnings(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => !isPushOnlyWarning(item));
}

export function deepClone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SECRET_KEY_RE =
  /(api[-_]?key|token|secret|password|passwd|credential|private[-_]?key|authorization|cookie)/i;

/** 路径段是否像密钥字段 */
export function isSecretPath(segments) {
  return segments.some((seg) => SECRET_KEY_RE.test(String(seg)));
}

/**
 * 递归把敏感字段替换为 '***'，返回 {value, paths}。
 * paths 是被脱敏字段的字段路径（string[][]），发布到远端用于提示，不含明文。
 */
export function redactSecrets(value) {
  const paths = [];
  const walk = (node, trail) => {
    if (Array.isArray(node)) {
      return node.map((item, index) => walk(item, [...trail, String(index)]));
    }
    if (!isPlainObject(node)) return node;
    const out = {};
    for (const [key, child] of Object.entries(node)) {
      const nextTrail = [...trail, key];
      if (isSecretPath([key]) && child !== null && child !== undefined && child !== '') {
        paths.push(nextTrail);
        out[key] = '***';
        continue;
      }
      out[key] = walk(child, nextTrail);
    }
    return out;
  };
  return { value: walk(value ?? null, []), paths };
}

/** 超过这个体积就不做值形状扫描（防大文件拖慢导出）。 */
export const MAX_SECRET_SCAN_BYTES = 1024 * 1024;

/** 只有这些后缀可能把密钥写进文本，其余扩展名不扫。 */
export const SECRET_SCAN_EXTENSIONS = [
  '.json', '.jsonc', '.md', '.txt', '.yml', '.yaml', '.env', '.js', '.ts', '.mjs', '.cjs',
  '.toml', '.ini', '.conf', '.cfg', '.sh', '.bash', '.ps1', '.html', '.css',
];

/**
 * 密钥「值的形状」规则表。isSecretPath 只看字段名，技能等文件树分区里把真 key 写在
 * 任意位置就拦不住，这里补第二道防线；命中后还要过 looksLikeRealSecret 的保守判定。
 */
const SECRET_VALUE_RULES = [
  { rule: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { rule: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { rule: 'github_pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { rule: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { rule: 'private_key_pem', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { rule: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?/g },
  { rule: 'authorization_header', re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._+/=-]{20,}/g },
];

const SECRET_PLACEHOLDER_RE =
  /(your| Yours|example|placeholder|changeme|change_me|change me|dummy|sample|fake|redacted|xxxx|<|\{\{|%s|\.\.\.)/i;

/**
 * 连续字母/数字跑（abcdefg、1234567 这类文档占位）不算真密钥。
 * 只看「抽掉其它字符后是否整段落在字母表/数字表里」，避免把随机密钥里零散的 abc 误判掉。
 */
const ALPHABET_FORWARD = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz';
const ALPHABET_BACK = 'zyxwvutsrqponmlkjihgfedcbazyxwvutsrqponmlkjihgfedcba';
const DIGIT_RUNS = '01234567890123456789012345678901234567890123456789';
function isSequentialish(text) {
  // 按非字母切片，只要有一段整体落在字母表（正序/逆序）里就是占位；
  // 随机密钥里的零散 abc 不会命中，避免大面积漏报。
  for (const part of String(text).toLowerCase().split(/[^a-z]+/)) {
    if (part.length >= 6 && (ALPHABET_FORWARD.includes(part) || ALPHABET_BACK.includes(part))) return true;
  }
  for (const part of String(text).split(/[^0-9]+/)) {
    if (part.length >= 6 && DIGIT_RUNS.includes(part)) return true;
    if (part.length >= 8 && /^(.)\1*$/.test(part)) return true;
  }
  return false;
}

/**
 * 宁漏不误报的收尾判定：占位符、变量引用、全同字符、太短、连续序列都放过。
 */
function looksLikeRealSecret(hit) {
  const body = String(hit ?? '');
  if (/[\$%<>{}()\[\]*?|\\]/.test(body)) return false;
  if (SECRET_PLACEHOLDER_RE.test(body)) return false;
  const core = body.replace(/[^A-Za-z0-9_-]/g, '');
  if (core.length < 16) return false;
  if (/^(.{1,4})\1{2,}$/.test(core)) return false;
  const kinds = new Set(core.replace(/[-_]/g, '').toLowerCase().split(''));
  if (kinds.size < 6) return false;
  // 用原始命中串判断连续段：去掉分隔符会把 sk-abcdefg… 粘成一段，反而认不出来。
  if (isSequentialish(body)) return false;
  return true;
}

/** 片段提示：只给可打印前缀与长度，绝不回显明文。 */
function secretHint(hit, rule) {
  if (rule === 'private_key_pem') return 'PEM(' + String(hit).length + ')';
  const head = String(hit).match(/^[A-Za-z0-9_-]{1,6}/)?.[0] ?? '';
  return head.slice(0, 4) + '(' + String(hit).length + ')';
}

/**
 * 扫描一段文本里的疑似密钥值。
 * @param {string} text @returns {{rule:string,line:number,hint:string}[]}
 */
export function scanSecretValues(text) {
  if (typeof text !== 'string' || !text) return [];
  if (text.length > MAX_SECRET_SCAN_BYTES || text.includes('\u0000')) return [];
  const hits = [];
  for (const { rule, re } of SECRET_VALUE_RULES) {
    re.lastIndex = 0;
    let match = re.exec(text);
    let guard = 0;
    while (match && guard < 200) {
      guard += 1;
      if (looksLikeRealSecret(match[0])) {
        hits.push({ rule, line: countLinesBefore(text, match.index), hint: secretHint(match[0], rule) });
        if (hits.length >= 50) return hits;
      }
      match = re.lastIndex > match.index ? re.exec(text) : (re.lastIndex += 1, re.exec(text));
    }
  }
  return hits;
}

function countLinesBefore(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** 命中规则名去重（给告警与 summary 用）。 */
export function uniqueSecretRules(hits) {
  return [...new Set((hits ?? []).map((hit) => hit.rule))];
}

function isScannablePath(relPath) {
  const lower = String(relPath ?? '').toLowerCase();
  return SECRET_SCAN_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * 上传前的密钥检查：路径后缀决定是否扫，命中时给出规则名与告警文案素材。
 * 仅作提示，不再拦截上传。
 * @param {string} uploadPath 仓库内相对路径
 * @param {string|Buffer} content
 * @returns {{scannable:boolean, allowed:boolean, hits:Array, rules:string[]}}
 */
export function inspectUploadSecrets(uploadPath, content) {
  const allowed = true;
  if (!isScannablePath(uploadPath)) return { scannable: false, allowed, hits: [], rules: [] };
  let text = '';
  if (Buffer.isBuffer(content)) {
    if (content.length > MAX_SECRET_SCAN_BYTES) return { scannable: true, allowed, hits: [], rules: [] };
    text = content.toString('utf8');
  } else {
    text = String(content ?? '');
  }
  const hits = scanSecretValues(text);
  return { scannable: true, allowed, hits, rules: uniqueSecretRules(hits) };
}


/** 跨平台相对路径校验：拒绝绝对路径 / 盘符 / .. / 空段 / 控制字符；返回 posix 相对路径或 null */
export function safeRelPath(input) {
  if (typeof input !== 'string') return null;
  const norm = input.replace(/\\/g, '/').trim();
  if (!norm) return null;
  if (norm.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(norm)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(norm)) return null;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((part) => part === '.' || part === '..')) return null;
  if (parts.some((part) => part.length > 200)) return null;
  return parts.join('/');
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 文件体积（不存在返回 0） */
export function fileSize(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

export function fileExists(file) {
  try {
    return existsSync(file);
  } catch {
    return false;
  }
}

/** 读取文件为 Buffer，失败返回 null */
export function readBuffer(file) {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

/** 读取文件为 utf8 文本，失败返回 null */
export function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 默认排除（文件树分区的基础规则，仍叠加 vendor/folders.mjs 的 HARD_BLOCK） */
export const DEFAULT_EXCLUDES = [
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.idea',
  '.vscode',
  '__pycache__',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '*.tmp',
  '*.bak',
  '*.swp',
  '.env',
  '.env.*',
  '*.key',
  '*.pem',
  '*.pfx',
  '*.p12',
  '.npmrc',
  '.netrc',
];
