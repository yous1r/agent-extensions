/**
 * repo-wiki 有界仓库扫描：过滤忽略/敏感/输出目录/二进制/大文件，计算语言统计与源码指纹。
 * 不进入符号链接（宿主 tree 已过滤），不读取敏感文件，不把全文长期存盘（仅保留少量关键文件文本供事实抽取）。
 */
import {
  MAX_SOURCE_READ_BYTES,
  RepoWikiError,
  isUnderDir,
  normalizeRelPath,
  validateOutputDir,
} from './paths.mjs';
import { clampInt, compareStrings, sha256Hex, utf8Bytes } from './util.mjs';
import { extractFileImports } from './diagrams.mjs';

export const SCAN_VERSION = 1;
export const MAX_SCAN_DEPTH = 8;
export const MAX_SCAN_ENTRY_CAP = 20000;
export const MAX_INTERESTING_TEXT_BYTES = 64 * 1024;
export const MAX_INTERESTING_TEXTS = 128;

export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.idea',
  '.vscode',
  '.wb-data',
  'target',
  'vendor',
]);

export const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.bin', '.dat', '.class', '.o', '.a', '.jar',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.webm', '.wav', '.ogg', '.flac',
  '.sqlite', '.sqlite3', '.db', '.map',
]);

export const LOCKFILE_NAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
]);

const LANGUAGE_BY_EXT = new Map(Object.entries({
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.json': 'JSON',
  '.jsonc': 'JSON',
  '.md': 'Markdown',
  '.mdx': 'Markdown',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.less': 'Less',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
  '.rs': 'Rust',
  '.go': 'Go',
  '.py': 'Python',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.swift': 'Swift',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.c': 'C',
  '.h': 'C',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.cxx': 'C++',
  '.hpp': 'C++',
  '.cs': 'C#',
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
  '.ps1': 'PowerShell',
  '.yml': 'YAML',
  '.yaml': 'YAML',
  '.toml': 'TOML',
  '.xml': 'XML',
  '.sql': 'SQL',
  '.proto': 'Protocol Buffers',
  '.graphql': 'GraphQL',
  '.gql': 'GraphQL',
  '.dockerfile': 'Dockerfile',
  '.tf': 'Terraform',
  '.lua': 'Lua',
  '.dart': 'Dart',
  '.scala': 'Scala',
  '.ex': 'Elixir',
  '.exs': 'Elixir',
  '.zig': 'Zig',
  '.nim': 'Nim',
  '.r': 'R',
}));

const SPECIAL_LANGUAGE_BY_NAME = new Map(Object.entries({
  dockerfile: 'Dockerfile',
  makefile: 'Makefile',
  justfile: 'Justfile',
  'cmakelists.txt': 'CMake',
}));

function lowerBase(relPath) {
  const parts = relPath.split('/');
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function extnameLower(name) {
  const idx = name.lastIndexOf('.');
  return idx <= 0 ? '' : name.slice(idx).toLowerCase();
}

export function detectLanguage(relPath) {
  const base = lowerBase(relPath);
  if (SPECIAL_LANGUAGE_BY_NAME.has(base)) return SPECIAL_LANGUAGE_BY_NAME.get(base);
  if (base.startsWith('dockerfile')) return 'Dockerfile';
  const ext = extnameLower(base);
  if (LOCKFILE_NAMES.has(base)) return 'Lockfile';
  return LANGUAGE_BY_EXT.get(ext) ?? 'Other';
}

export function isBinaryExtension(relPath) {
  return BINARY_EXTENSIONS.has(extnameLower(lowerBase(relPath)));
}

export function isSensitivePath(relPath) {
  const lower = relPath.toLowerCase();
  const segments = lower.split('/');
  for (const seg of segments) {
    if (seg === 'secrets' || seg === '.pii' || seg === '.ssh' || seg === '.aws' || seg === '.gnupg') return true;
  }
  const base = segments[segments.length - 1] ?? '';
  if (base.startsWith('.env')) return true;
  if (base === '.npmrc' || base === '.git-credentials' || base === '.netrc' || base === '.yarnrc') return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519') || base.startsWith('id_ecdsa')) return true;
  if (base.includes('credential')) return true;
  if (/\.(pem|key|pfx|p12|crt|jks|keystore)$/i.test(base)) return true;
  return false;
}

function hasIgnoredDirSegment(relPath) {
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_DIRS.has(segments[i].toLowerCase())) return true;
  }
  return false;
}

export function shouldTrackPath(relPath, outputDir = '') {
  if (typeof relPath !== 'string' || relPath === '') return false;
  if (hasIgnoredDirSegment(relPath)) return false;
  if (IGNORED_DIRS.has(relPath.toLowerCase())) return false;
  if (isSensitivePath(relPath)) return false;
  const lower = relPath.toLowerCase();
  if (lower === '.qoder/repowiki' || isUnderDir(lower, '.qoder/repowiki') ||
      lower === 'docs/repo-wiki' || isUnderDir(lower, 'docs/repo-wiki')) return false;
  const output = outputDir.toLowerCase();
  if (output !== '' && (lower === output || isUnderDir(lower, output))) return false;
  return true;
}

export function isInterestingFile(relPath) {
  const lower = relPath.toLowerCase();
  const base = lowerBase(relPath);
  if (
    base === 'package.json' ||
    base === 'cargo.toml' ||
    base === 'go.mod' ||
    base === 'pyproject.toml' ||
    base === 'requirements.txt' ||
    base === 'gemfile' ||
    base === 'composer.json' ||
    base === 'makefile' ||
    base === 'justfile' ||
    base === 'readme.md' ||
    base === 'readme' ||
    base.startsWith('dockerfile') ||
    base.startsWith('docker-compose')
  ) {
    if (base === 'package.json' && lower.includes('node_modules/')) return false;
    if (base === 'readme.md' || base === 'readme') return !relPath.includes('/');
    return true;
  }
  if (lower.startsWith('.github/workflows/') && /\.(ya?ml)$/.test(lower)) return true;
  if (lower === '.gitlab-ci.yml') return true;
  if (
    /^src\/(index|main)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/.test(lower) ||
    /^(main|index)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/.test(lower) ||
    /^bin\/[^/]+$/.test(lower) ||
    /^cmd\/[^/]+\/main\.go$/.test(lower)
  ) {
    return true;
  }
  return false;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new RepoWikiError('ABORTED', '扫描已取消');
}

/** 剔除没有任何已纳入文件的目录条目（避免生成输出目录的父目录产生扫描抖动） */
function pruneEmptyDirEntries(entries) {
  const neededDirs = new Set();
  for (const entry of entries) {
    if (entry.type !== 'file') continue;
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      neededDirs.add(parts.slice(0, i).join('/'));
    }
  }
  return entries.filter((entry) => entry.type === 'file' || neededDirs.has(entry.path));
}

export async function scanProject(project, opts = {}) {
  const outputDir = validateOutputDir(opts.outputDir ?? '');
  const maxFiles = clampInt(opts.maxFiles, 5000, 100, 20000);
  const signal = opts.signal;
  throwIfAborted(signal);
  const treeMaxEntries = Math.min(maxFiles * 2 + 500, MAX_SCAN_ENTRY_CAP);
  const tree = await project.tree({ maxDepth: MAX_SCAN_DEPTH, maxEntries: treeMaxEntries, signal });
  const entries = [];
  for (const item of tree.entries ?? []) {
    if (!item || typeof item.path !== 'string') continue;
    const rel = item.path.replace(/\\/g, '/');
    if (!shouldTrackPath(rel, outputDir)) continue;
    entries.push({
      path: rel,
      type: item.type === 'dir' ? 'dir' : 'file',
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
      ...(typeof item.mtimeMs === 'number' ? { mtimeMs: item.mtimeMs } : {}),
    });
  }
  const trackedEntries = pruneEmptyDirEntries(entries);
  trackedEntries.sort((a, b) => compareStrings(a.path, b.path));
  let truncated = tree.truncated === true;
  let treeTruncated = tree.truncated === true;
  const allFileEntries = trackedEntries.filter((e) => e.type === 'file');
  let selectedFiles = allFileEntries;
  if (allFileEntries.length > maxFiles) {
    selectedFiles = allFileEntries.slice(0, maxFiles);
    truncated = true;
  }

  const files = [];
  const skipped = [];
  const texts = {};
  const imports = {};
  let interestingCount = 0;
  const total = selectedFiles.length;
  for (let offset = 0; offset < selectedFiles.length; offset += 32) {
    throwIfAborted(signal);
    const batch = selectedFiles.slice(offset, offset + 32);
    const results = await Promise.all(
      batch.map(async (entry) => {
        const rel = entry.path;
        const lang = detectLanguage(rel);
        const base = lowerBase(rel);
        if (isBinaryExtension(rel)) {
          return { entry: { path: rel, sha256: null, bytes: entry.size ?? 0, lang, skipped: 'binary' }, skipped: { path: rel, reason: 'binary' } };
        }
        if (LOCKFILE_NAMES.has(base)) {
          return { entry: { path: rel, sha256: null, bytes: entry.size ?? 0, lang, skipped: 'lockfile' }, skipped: { path: rel, reason: 'lockfile' } };
        }
        if (typeof entry.size === 'number' && entry.size > MAX_SOURCE_READ_BYTES) {
          return { entry: { path: rel, sha256: null, bytes: entry.size, lang, skipped: 'too-large' }, skipped: { path: rel, reason: 'too-large' } };
        }
        try {
          const res = await project.readText(rel, { maxBytes: MAX_SOURCE_READ_BYTES, signal });
          const text = typeof res.text === 'string' ? res.text : '';
          const bytes = typeof res.bytes === 'number' ? res.bytes : utf8Bytes(text);
          const sha256 = typeof res.sha256 === 'string' && /^[a-f0-9]{64}$/.test(res.sha256)
            ? res.sha256
            : sha256Hex(Buffer.from(text, 'utf8'));
          let capturedText;
          if (isInterestingFile(rel) && bytes <= MAX_INTERESTING_TEXT_BYTES && interestingCount < MAX_INTERESTING_TEXTS) {
            interestingCount += 1;
            capturedText = text;
          }
          const fileImports = extractFileImports(rel, text);
          return { entry: { path: rel, sha256, bytes, lang }, text: capturedText, imports: fileImports.length > 0 ? fileImports : undefined };
        } catch (err) {
          if (signal?.aborted) throw err;
          const code = err && typeof err === 'object' ? err.code : '';
          let reason = 'read-error';
          if (code === 'PLUGIN_BINARY_FILE') reason = 'binary';
          else if (code === 'PLUGIN_PROJECT_TOO_LARGE') reason = 'too-large';
          else if (code === 'PLUGIN_PROJECT_PATH_DENIED' || code === 'PLUGIN_PROJECT_PATH_INVALID') reason = 'skipped';
          return {
            entry: { path: rel, sha256: null, bytes: entry.size ?? 0, lang, skipped: reason },
            skipped: { path: rel, reason },
          };
        }
      }),
    );
    for (const result of results) {
      files.push(result.entry);
      if (result.skipped !== undefined) skipped.push(result.skipped);
      if (result.text !== undefined) texts[result.entry.path] = result.text;
      if (result.imports !== undefined) imports[result.entry.path] = result.imports;
    }
    if (typeof opts.onProgress === 'function') {
      opts.onProgress({ phase: 'scanning', done: Math.min(total, offset + batch.length), total });
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  files.sort((a, b) => compareStrings(a.path, b.path));
  skipped.sort((a, b) => compareStrings(a.path, b.path));
  const langStats = new Map();
  let totalBytes = 0;
  let readableFiles = 0;
  for (const file of files) {
    if (file.skipped !== undefined) continue;
    readableFiles += 1;
    totalBytes += file.bytes;
    const cur = langStats.get(file.lang) ?? { lang: file.lang, files: 0, bytes: 0 };
    cur.files += 1;
    cur.bytes += file.bytes;
    langStats.set(file.lang, cur);
  }
  const languages = [...langStats.values()].sort((a, b) => b.bytes - a.bytes || compareStrings(a.lang, b.lang));

  return {
    version: SCAN_VERSION,
    scannedAt: new Date().toISOString(),
    entries: trackedEntries,
    files,
    skipped,
    texts,
    imports,
    truncated,
    treeTruncated,
    stats: {
      languages,
      totalFiles: readableFiles,
      totalBytes,
    },
  };
}

/** 供 status 等只读检查复用的树过滤（与扫描保持同一忽略/敏感/输出目录规则） */
export function filterTreeEntries(entries, outputDir) {
  const out = [];
  const dir = validateOutputDir(outputDir ?? '');
  for (const item of entries ?? []) {
    if (!item || typeof item.path !== 'string') continue;
    const rel = item.path.replace(/\\/g, '/');
    if (!shouldTrackPath(rel, dir)) continue;
    out.push({
      path: rel,
      type: item.type === 'dir' ? 'dir' : 'file',
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
      ...(typeof item.mtimeMs === 'number' ? { mtimeMs: item.mtimeMs } : {}),
    });
  }
  const pruned = pruneEmptyDirEntries(out);
  pruned.sort((a, b) => compareStrings(a.path, b.path));
  return pruned;
}

export { normalizeRelPath, RepoWikiError };
