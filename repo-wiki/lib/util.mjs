/**
 * repo-wiki 通用纯工具：UTF-8/哈希/规范 JSON/字节/字符串比较（零第三方依赖）。
 */
import { createHash } from 'node:crypto';

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

export function byteLengthOf(value) {
  return Buffer.byteLength(value, 'utf8');
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 稳定排序对象键后的 JSON 字符串（数组保序；对象 undefined 值忽略） */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Canonical(value) {
  return sha256Hex(canonicalJson(value));
}

/** 确定性字节序比较（代码点序，不依赖 locale） */
export function compareStrings(a, b) {
  const x = String(a);
  const y = String(b);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function truncateUtf8(text, maxBytes) {
  const s = String(text);
  if (utf8Bytes(s) <= maxBytes) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

export function truncateChars(text, maxChars) {
  const s = String(text);
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

/** 行内代码安全渲染（替换换行、按需使用双反引号） */
export function codeSpan(value) {
  const s = String(value).replace(/[\r\n\t]+/g, ' ').trim();
  if (s.includes('`')) return `\`\` ${s} \`\``;
  return `\`${s}\``;
}

/** 表格单元格文本转义 */
export function escapeCell(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
