/**
 * repo-wiki 路径规则：输出目录/相对路径/页面文件名/slug 校验（与宿主安全守卫一致，双保险）。
 */
import { sha256Hex } from './util.mjs';

export const DEFAULT_OUTPUT_DIR = '.qoder/repowiki/zh';
export const REPOWIKI_META_FILE = 'meta/repowiki-metadata.json';
export const MANIFEST_FILE = 'manifest.json';
export const MAX_PAGE_BYTES_HARD = 512 * 1024;
export const MAX_SOURCE_READ_BYTES = 256 * 1024;
export const MAX_MODEL_PAGES_DEFAULT = 24;
export const MAX_MODULE_PAGES = 12;
export const MAX_FLOW_PAGES = 6;
export const STAGED_MANIFEST_FILE = 'manifest.json';

const CONTROL_RE = /[\x00-\x1f\x7f]/;
const DISALLOWED_OUTPUT_SEGMENTS = new Set(['.git', 'node_modules', '.wb-data']);

export class RepoWikiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RepoWikiError';
    this.code = code;
  }
}

export function normalizeRelPath(raw, label = 'path') {
  if (typeof raw !== 'string') throw new RepoWikiError('PATH_INVALID', `${label} 必须是字符串`);
  if (raw.includes('\0') || CONTROL_RE.test(raw)) {
    throw new RepoWikiError('PATH_INVALID', `${label} 包含非法控制字符`);
  }
  const trimmed = raw.trim();
  if (trimmed === '') throw new RepoWikiError('PATH_INVALID', `${label} 不能为空`);
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new RepoWikiError('PATH_INVALID', `${label} 不允许 UNC 或网络共享路径`);
  }
  const posix = trimmed.replace(/\\/g, '/');
  if (posix.startsWith('/')) throw new RepoWikiError('PATH_INVALID', `${label} 必须是相对路径`);
  if (/^[A-Za-z]:/.test(posix)) throw new RepoWikiError('PATH_INVALID', `${label} 不允许盘符路径`);
  const segments = posix.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new RepoWikiError('PATH_INVALID', `${label} 包含非法路径段`);
    }
  }
  return segments.join('/');
}

export function validateOutputDir(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_OUTPUT_DIR;
  const rel = normalizeRelPath(raw, 'outputDir');
  for (const seg of rel.split('/')) {
    if (DISALLOWED_OUTPUT_SEGMENTS.has(seg.toLowerCase()) || !isPortableSegment(seg)) {
      throw new RepoWikiError('OUTPUT_DIR_INVALID', `outputDir 不允许包含保护目录：${seg}`);
    }
  }
  if (rel === MANIFEST_FILE) {
    throw new RepoWikiError('OUTPUT_DIR_INVALID', 'outputDir 不能是 manifest.json');
  }
  return rel;
}

export function joinPosix(dir, rel) {
  const base = dir === '' || dir === '.' ? '' : String(dir).replace(/\/+$/, '');
  return base === '' ? rel : `${base}/${rel}`;
}

export function isUnderDir(relPath, dir) {
  return relPath.startsWith(`${dir}/`);
}

export function shortHash(text, length = 8) {
  return sha256Hex(String(text)).slice(0, length);
}

export function slugify(name) {
  const raw = String(name ?? '');
  const base = raw
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  if (base !== '') return base;
  return `page-${shortHash(raw, 8)}`;
}

const ROOT_PAGE_FILE_RE = /^[a-z0-9][a-z0-9-]{0,63}\.md$/;
const SLUG_FILE_RE = /^[a-z0-9][a-z0-9-]{0,47}\.md$/;

function isPortableSegment(seg) {
  return seg.length <= 255 && seg === seg.trim() && !/[<>:"|?*\x00-\x1f\x7f]/.test(seg) &&
    !seg.endsWith('.') && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(seg);
}

export function safeTopicName(title) {
  const clean = String(title).trim().replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').slice(0, 100).replace(/[ .]+$/, '');
  return clean && !clean.startsWith('.') && isPortableSegment(clean) ? clean : slugify(title);
}

/** 校验 manifest/页计划中的页面文件路径是否属于允许生成的 Markdown 页面 */
export function assertSafePageFile(raw) {
  const rel = normalizeRelPath(raw, 'page file');
  if (rel === MANIFEST_FILE) throw new RepoWikiError('PAGE_FILE_INVALID', '页面文件不能是保留文件 manifest.json');
  if (rel.endsWith('.md') === false) throw new RepoWikiError('PAGE_FILE_INVALID', `页面文件必须是 .md：${rel}`);
  const parts = rel.split('/');
  if (parts[0] === 'content' && parts.length >= 2 && parts.length <= 8 && rel.length <= 700 &&
    parts.slice(1).every((part) => !part.startsWith('.') && isPortableSegment(part))) return rel;
  if (parts.length === 1) {
    if (!ROOT_PAGE_FILE_RE.test(rel)) throw new RepoWikiError('PAGE_FILE_INVALID', `页面文件名不合法：${rel}`);
    return rel;
  }
  if (parts.length === 2 && (parts[0] === 'modules' || parts[0] === 'flows')) {
    if (!SLUG_FILE_RE.test(parts[1])) throw new RepoWikiError('PAGE_FILE_INVALID', `页面文件名不合法：${rel}`);
    return rel;
  }
  throw new RepoWikiError('PAGE_FILE_INVALID', `页面文件路径不合法：${rel}`);
}

export function assertSafeManagedFile(raw) {
  return raw === REPOWIKI_META_FILE ? raw : assertSafePageFile(raw);
}

export function pagePath(page) {
  return joinPosix('', page.file);
}

export function moduleFilePath(slug) {
  return `modules/${slug}.md`;
}

export function flowFilePath(slug) {
  return `flows/${slug}.md`;
}
