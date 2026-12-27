/**
 * repo-wiki 托管清单（manifest.json）：schemaVersion 1 的严格写入与宽松读取。
 *
 * - 只保存跨机可移植信息（不记录本机绝对路径/主机别名/用户信息）；
 * - sources 每页最多保留 80 条关键依赖，完整依赖集合以 sourceSetDigest 概括；
 * - 严格写入：校验页面文件路径/哈希/大小，整体 ≤512 KiB，超出拒绝写盘；
 * - 宽松读取：未知字段忽略，损坏/未知版本返回 corrupt/unsupported，不自动删除文件。
 */
import {
  MANIFEST_FILE,
  RepoWikiError,
  assertSafeManagedFile,
  REPOWIKI_META_FILE,
  normalizeRelPath,
} from './paths.mjs';
import { canonicalJson, compareStrings, sha256Hex, utf8Bytes, isRecord } from './util.mjs';

export const MANIFEST_SCHEMA_VERSION = 1;
export const MANIFEST_MAX_BYTES = 512 * 1024;
export const MAX_SOURCES_PER_PAGE = 80;
export const PLUGIN_ID = 'repo-wiki';

const HEX64_RE = /^[a-f0-9]{64}$/;
const PAGE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/;

function manifestError(message, code = 'MANIFEST_INVALID') {
  return new RepoWikiError(code, message);
}

export function hashContent(text) {
  return sha256Hex(String(text));
}

function normalizeSourceEntry(raw) {
  if (!isRecord(raw)) return null;
  let path;
  try {
    path = normalizeRelPath(raw.path, 'source.path');
  } catch {
    return null;
  }
  if (utf8Bytes(path) > 1024) return null;
  let sha256 = null;
  if (typeof raw.sha256 === 'string' && HEX64_RE.test(raw.sha256)) sha256 = raw.sha256;
  else if (raw.sha256 !== null && raw.sha256 !== undefined) return null;
  let bytes = 0;
  if (typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0) {
    bytes = Math.trunc(raw.bytes);
  } else if (raw.bytes !== undefined) return null;
  let skipped = null;
  if (typeof raw.skipped === 'string' && raw.skipped.trim() !== '') {
    skipped = raw.skipped.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 64);
  } else if (raw.skipped !== undefined && raw.skipped !== null) return null;
  return { path, sha256, bytes, ...(skipped === null ? {} : { skipped }) };
}

export function normalizeSources(rawSources) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawSources) ? rawSources : []) {
    const entry = normalizeSourceEntry(raw);
    if (entry === null) continue;
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    out.push(entry);
  }
  out.sort((a, b) => Number(b.skipped === 'dir') - Number(a.skipped === 'dir') || compareStrings(a.path, b.path));
  if (out.length > MAX_SOURCES_PER_PAGE) out.length = MAX_SOURCES_PER_PAGE;
  out.sort((a, b) => compareStrings(a.path, b.path));
  return out;
}

export function computeSourceSetDigest(sources) {
  const list = (Array.isArray(sources) ? sources : [])
    .filter(isRecord)
    .map((item) => ({
      path: typeof item.path === 'string' ? item.path : '',
      sha256: typeof item.sha256 === 'string' && HEX64_RE.test(item.sha256) ? item.sha256 : null,
      bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? Math.trunc(item.bytes) : 0,
      skipped: typeof item.skipped === 'string' && item.skipped !== '' ? item.skipped : null,
    }))
    .sort((a, b) => compareStrings(a.path, b.path));
  return sha256Hex(canonicalJson(list));
}

export function computeFileSetDigest(files) {
  return computeSourceSetDigest(files);
}

function normalizePage(raw) {
  if (!isRecord(raw)) throw manifestError('page 必须是对象');
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PAGE_ID_RE.test(id)) throw manifestError(`page.id 不合法：${String(raw.id)}`);
  let file;
  try {
    file = assertSafeManagedFile(raw.file);
  } catch (err) {
    throw manifestError(`page.file 不合法：${err instanceof Error ? err.message : String(err)}`);
  }
  const title = typeof raw.title === 'string' ? raw.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160) : '';
  if (title === '') throw manifestError(`page.title 缺失：${id}`);
  if (file === REPOWIKI_META_FILE ? raw.kind !== 'artifact' : !['fact', 'narrative'].includes(raw.kind)) throw manifestError('page.kind 不合法');
  if (!['static', 'model', 'imported'].includes(raw.generatedBy)) {
    throw manifestError(`page.generatedBy 不合法：${String(raw.generatedBy)}`);
  }
  if (typeof raw.contentHash !== 'string' || !HEX64_RE.test(raw.contentHash)) {
    throw manifestError(`page.contentHash 不合法：${id}`);
  }
  if (typeof raw.generatedAt !== 'string' || raw.generatedAt.trim() === '') {
    throw manifestError(`page.generatedAt 缺失：${id}`);
  }
  const model = typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model.trim().slice(0, 255) : null;
  let templateVersion = 1;
  if (raw.templateVersion !== undefined && raw.templateVersion !== null) {
    if (typeof raw.templateVersion !== 'number' || !Number.isInteger(raw.templateVersion) || raw.templateVersion < 1) {
      throw manifestError(`page.templateVersion 不合法：${id}`);
    }
    templateVersion = raw.templateVersion;
  }
  let bytes = 0;
  if (raw.bytes !== undefined && raw.bytes !== null) {
    if (typeof raw.bytes !== 'number' || !Number.isFinite(raw.bytes) || raw.bytes < 0) {
      throw manifestError(`page.bytes 不合法：${id}`);
    }
    bytes = Math.trunc(raw.bytes);
  }
  let factsDigest = null;
  if (raw.factsDigest !== undefined && raw.factsDigest !== null) {
    if (typeof raw.factsDigest !== 'string' || !HEX64_RE.test(raw.factsDigest)) {
      throw manifestError(`page.factsDigest 不合法：${id}`);
    }
    factsDigest = raw.factsDigest;
  }
  let sourceSetDigest = null;
  if (raw.sourceSetDigest !== undefined && raw.sourceSetDigest !== null) {
    if (typeof raw.sourceSetDigest !== 'string' || !HEX64_RE.test(raw.sourceSetDigest)) {
      throw manifestError(`page.sourceSetDigest 不合法：${id}`);
    }
    sourceSetDigest = raw.sourceSetDigest;
  }
  return {
    id,
    file,
    title,
    kind: raw.kind,
    generatedBy: raw.generatedBy,
    model,
    templateVersion,
    generatedAt: raw.generatedAt,
    contentHash: raw.contentHash,
    bytes,
    sources: normalizeSources(raw.sources),
    sourceSetDigest,
    factsDigest,
    ...(PAGE_ID_RE.test(raw.parentId ?? '') ? { parentId: raw.parentId } : {}),
    ...(Number.isInteger(raw.depth) && raw.depth >= 0 && raw.depth <= 6 ? { depth: raw.depth } : {}),
    ...(Number.isInteger(raw.order) && raw.order >= 0 && raw.order < 200 ? { order: raw.order } : {}),
  };
}

export function normalizeManifest(raw) {
  if (!isRecord(raw)) throw manifestError('manifest 必须是 JSON 对象');
  if (raw.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw manifestError(
      `manifest schemaVersion 不匹配：期望 ${MANIFEST_SCHEMA_VERSION}，实际 ${String(raw.schemaVersion)}`,
      'MANIFEST_UNSUPPORTED',
    );
  }
  const generatorRaw = isRecord(raw.generator) ? raw.generator : {};
  const generator = {
    pluginId: PLUGIN_ID,
    pluginVersion: typeof generatorRaw.pluginVersion === 'string' ? generatorRaw.pluginVersion : '',
    templateVersion:
      typeof generatorRaw.templateVersion === 'number' && Number.isInteger(generatorRaw.templateVersion) && generatorRaw.templateVersion >= 1
        ? generatorRaw.templateVersion
        : 1,
    promptVersion:
      typeof generatorRaw.promptVersion === 'number' && Number.isInteger(generatorRaw.promptVersion) && generatorRaw.promptVersion >= 1
        ? generatorRaw.promptVersion
        : 1,
  };
  const lastAppliedAt = typeof raw.lastAppliedAt === 'string' && raw.lastAppliedAt.trim() !== '' ? raw.lastAppliedAt : null;
  const lastModel = typeof raw.lastModel === 'string' && raw.lastModel.trim() !== '' ? raw.lastModel.trim().slice(0, 255) : null;
  if (!Array.isArray(raw.pages)) throw manifestError('manifest.pages 必须是数组');
  if (raw.pages.length > 200) throw manifestError('manifest.pages 数量超过上限');
  const pages = [];
  const seenIds = new Set();
  const seenFiles = new Set();
  for (const item of raw.pages) {
    const page = normalizePage(item);
    if (seenIds.has(page.id)) throw manifestError(`page.id 重复：${page.id}`);
    if (seenFiles.has(page.file)) throw manifestError(`page.file 重复：${page.file}`);
    seenIds.add(page.id);
    seenFiles.add(page.file);
    pages.push(page);
  }
  pages.sort((a, b) => compareStrings(a.id, b.id));
  const pendingPages = [...new Set((Array.isArray(raw.pendingPages) ? raw.pendingPages : [])
    .filter((id) => typeof id === 'string' && PAGE_ID_RE.test(id)))].sort(compareStrings).slice(0, 200);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generator,
    lastAppliedAt,
    lastModel,
    pages,
    ...(pendingPages.length ? { pendingPages } : {}),
    ...(typeof raw.appliedPreview === 'string' && raw.appliedPreview.length <= 200 ? { appliedPreview: raw.appliedPreview } : {}),
    ...(raw.incompleteApply === true ? { incompleteApply: true } : {}),
  };
}

export const EMPTY_MANIFEST = Object.freeze({
  schemaVersion: MANIFEST_SCHEMA_VERSION,
  generator: Object.freeze({ pluginId: PLUGIN_ID, pluginVersion: '', templateVersion: 1, promptVersion: 1 }),
  lastAppliedAt: null,
  lastModel: null,
  pages: Object.freeze([]),
});

export function createEmptyManifest(opts = {}) {
  return normalizeManifest({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generator: {
      pluginId: PLUGIN_ID,
      pluginVersion: typeof opts.pluginVersion === 'string' ? opts.pluginVersion : '',
      templateVersion: Number.isInteger(opts.templateVersion) && opts.templateVersion >= 1 ? opts.templateVersion : 1,
      promptVersion: Number.isInteger(opts.promptVersion) && opts.promptVersion >= 1 ? opts.promptVersion : 1,
    },
    lastAppliedAt: null,
    lastModel: null,
    pages: [],
  });
}

export function createPageEntry(input) {
  if (!isRecord(input)) throw manifestError('page 输入必须是对象');
  return normalizePage(input);
}

/** 宽松解析：返回 { status, manifest, error? }；status ∈ ok|missing|corrupt|unsupported */
export function parseManifest(input) {
  if (input === undefined || input === null) return { status: 'missing', manifest: null };
  let raw = input;
  if (typeof input === 'string') {
    if (input.trim() === '') return { status: 'missing', manifest: null };
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return { status: 'corrupt', manifest: null, error: `manifest JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  try {
    const manifest = normalizeManifest(raw);
    return { status: 'ok', manifest };
  } catch (err) {
    const code = err instanceof RepoWikiError ? err.code : 'MANIFEST_INVALID';
    if (code === 'MANIFEST_UNSUPPORTED') {
      return { status: 'unsupported', manifest: null, error: err instanceof Error ? err.message : String(err) };
    }
    return { status: 'corrupt', manifest: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializeManifest(input) {
  const manifest = normalizeManifest(input);
  const pretty = `${JSON.stringify(manifest, null, 2)}\n`;
  const text = utf8Bytes(pretty) <= MANIFEST_MAX_BYTES ? pretty : JSON.stringify(manifest);
  if (utf8Bytes(text) > MANIFEST_MAX_BYTES) {
    throw manifestError(`manifest 超过 ${MANIFEST_MAX_BYTES} 字节上限`, 'MANIFEST_TOO_LARGE');
  }
  return text;
}

export function findManagedPage(manifest, relFile) {
  if (!manifest || !Array.isArray(manifest.pages)) return null;
  return manifest.pages.find((page) => page.file === relFile) ?? null;
}

export function isManagedFile(manifest, relFile) {
  if (relFile === MANIFEST_FILE) return true;
  return findManagedPage(manifest, relFile) !== null;
}

export { MANIFEST_FILE };
