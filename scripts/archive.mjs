import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const DEFAULT_MAX_ARCHIVE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_MAX_EXTRACTED_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_MAX_FILES = 512;

const BLOCK_SIZE = 512;
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'test', 'tests', 'coverage', 'dist']);
const EXCLUDED_FILES = new Set(['Thumbs.db']);
const EXCLUDED_FILE_RE = /\.(?:test|spec)\.[^.]+$|\.log$/i;

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function validateEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('归档条目路径不能为空');
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`归档条目包含控制字符：${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`归档条目不允许包含反斜杠：${rawPath}`);
  }
  if (rawPath.startsWith('/') || /^[a-zA-Z]:/.test(rawPath)) {
    throw new Error(`归档条目不允许使用绝对路径：${rawPath}`);
  }
  const normalized = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  if (normalized.length === 0) {
    throw new Error(`归档条目路径无效：${rawPath}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`归档条目包含非法路径段：${rawPath}`);
    }
  }
  return normalized;
}

function writeOctal(buffer, offset, length, value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`无效 tar 数值字段：${value}`);
  }
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length > length - 1) {
    throw new Error(`tar 数值字段超出长度限制：${value}`);
  }
  buffer.write(text, offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function splitUstarPath(entryPath) {
  const bytes = Buffer.byteLength(entryPath, 'utf8');
  if (bytes <= 100) return { prefix: '', name: entryPath };
  const slashPositions = [];
  for (let i = 0; i < entryPath.length; i += 1) {
    if (entryPath[i] === '/') slashPositions.push(i);
  }
  for (let i = slashPositions.length - 1; i >= 0; i -= 1) {
    const pos = slashPositions[i];
    const prefix = entryPath.slice(0, pos);
    const name = entryPath.slice(pos + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { prefix, name };
    }
  }
  throw new Error(`归档路径超出 USTAR 长度限制：${entryPath}`);
}

function createHeaderBlock(entryPath, size, typeflag = '0') {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const { prefix, name } = splitUstarPath(entryPath);

  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, typeflag === '5' ? 0o755 : 0o644);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // mtime = 0，确保确定性构建
  header.fill(0x20, 148, 156); // checksum 占位空格
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');

  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) checksum += header[i];
  const checksumText = checksum.toString(8).padStart(6, '0');
  header.write(checksumText, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

export function createTar(entries) {
  const sorted = [...entries]
    .map(entry => ({
      path: validateEntryPath(entry.path),
      data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const seen = new Set();
  const chunks = [];
  for (const { path, data } of sorted) {
    if (seen.has(path)) throw new Error(`归档存在重复路径：${path}`);
    seen.add(path);
    chunks.push(createHeaderBlock(path, data.length, '0'));
    chunks.push(data);
    const remainder = data.length % BLOCK_SIZE;
    if (remainder !== 0) chunks.push(Buffer.alloc(BLOCK_SIZE - remainder, 0));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

export function createTarGz(entries) {
  const tar = createTar(entries);
  const gz = gzipSync(tar, { level: 9 });
  // 规范化 gzip 头部 MTIME (bytes 4..7) 与 OS (byte 9)，保证跨平台字节一致。
  if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
    gz[4] = 0;
    gz[5] = 0;
    gz[6] = 0;
    gz[7] = 0;
    gz[9] = 3; // Unix
  }
  return gz;
}

function readNullTerminated(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8');
}

function parseOctal(buffer, start, length, field) {
  const text = readNullTerminated(buffer, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`tar 头部 ${field} 不是合法八进制数：${JSON.stringify(text)}`);
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(buffer, offset) {
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    if (buffer[offset + i] !== 0) return false;
  }
  return true;
}

export function parseTar(tarBuffer, options = {}) {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxExtractedBytes = options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;

  if (!Buffer.isBuffer(tarBuffer) || tarBuffer.length < BLOCK_SIZE || tarBuffer.length % BLOCK_SIZE !== 0) {
    throw new Error('无效 tar 数据：长度必须为 512 字节整数倍');
  }

  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  let offset = 0;

  while (offset < tarBuffer.length) {
    if (isZeroBlock(tarBuffer, offset)) {
      offset += BLOCK_SIZE;
      continue;
    }

    const header = tarBuffer.subarray(offset, offset + BLOCK_SIZE);
    const storedChecksum = parseOctal(header, 148, 8, 'checksum');
    let computed = 0;
    for (let i = 0; i < BLOCK_SIZE; i += 1) {
      computed += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (storedChecksum !== computed) {
      throw new Error(`tar 头部校验和不匹配（期望 ${computed}，实际 ${storedChecksum}）`);
    }

    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const name = readNullTerminated(header, 0, 100);
    const prefix = readNullTerminated(header, 345, 155);
    const rawPath = prefix ? `${prefix}/${name}` : name;
    const size = parseOctal(header, 124, 12, 'size');

    offset += BLOCK_SIZE;
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    if (offset + paddedSize > tarBuffer.length) {
      throw new Error(`tar 条目 ${rawPath} 数据截断`);
    }

    if (typeflag === '1' || typeflag === '2') {
      throw new Error(`安全拒绝：归档包含不允许的链接条目 (${rawPath})`);
    }
    if (typeflag === '5') {
      // 目录条目仍需检查路径合法性，但不计入文件数。
      validateEntryPath(rawPath);
      offset += paddedSize;
      continue;
    }
    if (typeflag !== '0') {
      throw new Error(`安全拒绝：归档包含不支持的条目类型 ${JSON.stringify(typeflag)} (${rawPath})`);
    }

    const safePath = validateEntryPath(rawPath);
    if (seen.has(safePath)) {
      throw new Error(`归档存在重复文件条目：${safePath}`);
    }
    seen.add(safePath);

    if (files.length + 1 > maxFiles) {
      throw new Error(`归档文件数超过上限 (${maxFiles})`);
    }
    totalBytes += size;
    if (totalBytes > maxExtractedBytes) {
      throw new Error(`解压总大小超过上限 (${maxExtractedBytes} 字节)`);
    }

    files.push({
      path: safePath,
      data: Buffer.from(tarBuffer.subarray(offset, offset + size)),
    });
    offset += paddedSize;
  }

  return files;
}

export function extractTarGz(archiveBuffer, targetDir, options = {}) {
  const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxExtractedBytes = options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  if (!Buffer.isBuffer(archiveBuffer)) {
    throw new Error('archiveBuffer 必须是 Buffer');
  }
  if (archiveBuffer.length > maxArchiveBytes) {
    throw new Error(`归档体积超过上限 (${archiveBuffer.length} > ${maxArchiveBytes})`);
  }

  const actualSha256 = sha256Hex(archiveBuffer);
  if (options.expectedSha256 && actualSha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(`归档 SHA-256 校验失败：期望 ${options.expectedSha256}，实际 ${actualSha256}`);
  }

  // 解压上限给 tar 头部预留足够空间，同时拦截 gzip 炸弹。
  const maxTarBytes = maxExtractedBytes + (maxFiles + 16) * BLOCK_SIZE;
  const tarBuffer = gunzipSync(archiveBuffer, { maxOutputLength: maxTarBytes });
  const entries = parseTar(tarBuffer, { maxFiles, maxExtractedBytes });

  mkdirSync(targetDir, { recursive: true });
  const realRoot = realpathSync(targetDir);

  for (const { path, data } of entries) {
    const dest = resolve(realRoot, path);
    const rel = relative(realRoot, dest);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new Error(`安全拒绝：解压目标逃逸出目标目录 (${path})`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    const realParent = realpathSync(dirname(dest));
    const parentRel = relative(realRoot, realParent);
    if (isAbsolute(parentRel) || parentRel === '..' || parentRel.startsWith(`..${sep}`)) {
      throw new Error(`安全拒绝：父目录逃逸出目标目录 (${path})`);
    }
    writeFileSync(dest, data, { flag: 'wx' });
  }

  return {
    sha256: actualSha256,
    size: archiveBuffer.length,
    fileCount: entries.length,
    files: entries.map(e => e.path),
  };
}

function shouldExcludeName(name, isDirectory) {
  if (name.startsWith('.')) return true;
  if (isDirectory) return EXCLUDED_DIRS.has(name);
  return EXCLUDED_FILES.has(name) || EXCLUDED_FILE_RE.test(name);
}

function walkDirectory(baseDir, currentDir, relPrefix, out) {
  for (const name of readdirSync(currentDir).sort()) {
    const fullPath = join(currentDir, name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`插件目录内不允许打包符号链接：${relPrefix ? `${relPrefix}/${name}` : name}`);
    }
    if (shouldExcludeName(name, stat.isDirectory())) continue;
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (stat.isDirectory()) {
      walkDirectory(baseDir, fullPath, relPath, out);
    } else if (stat.isFile()) {
      out.set(relPath, readFileSync(fullPath));
    }
  }
}

function addWhitelistedEntry(pluginDir, entry, out) {
  const cleaned = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const safePath = validateEntryPath(cleaned);
  const fullPath = join(pluginDir, safePath);
  if (!existsSync(fullPath)) {
    throw new Error(`package.json files 白名单路径不存在：${entry}`);
  }
  const stat = lstatSync(fullPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`package.json files 白名单不允许指向符号链接：${entry}`);
  }
  if (stat.isDirectory()) {
    walkDirectory(pluginDir, fullPath, safePath, out);
  } else if (stat.isFile()) {
    out.set(safePath, readFileSync(fullPath));
  }
}

export function collectPluginFiles(pluginDir) {
  const absDir = resolve(pluginDir);
  const fileMap = new Map();

  let filesWhitelist = null;
  const pkgPath = join(absDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkgStat = lstatSync(pkgPath);
    if (pkgStat.isSymbolicLink()) throw new Error('插件 package.json 不能是符号链接');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (Array.isArray(pkg.files) && pkg.files.length > 0) {
      filesWhitelist = pkg.files;
    }
  }

  if (filesWhitelist) {
    for (const item of filesWhitelist) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error('package.json 的 files 字段只能包含非空字符串');
      }
      addWhitelistedEntry(absDir, item.trim(), fileMap);
    }
    for (const always of ['manifest.json', 'package.json', 'README.md', 'LICENSE']) {
      const target = join(absDir, always);
      if (existsSync(target) && !fileMap.has(always)) {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) throw new Error(`插件 ${always} 不能是符号链接`);
        if (stat.isFile()) fileMap.set(always, readFileSync(target));
      }
    }
  } else {
    walkDirectory(absDir, absDir, '', fileMap);
  }

  if (!fileMap.has('manifest.json')) {
    throw new Error('插件打包结果缺少顶层 manifest.json');
  }

  return [...fileMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, data]) => ({ path, data }));
}

export function packPluginDir(pluginDir, outputFile) {
  const entries = collectPluginFiles(pluginDir);
  const buffer = createTarGz(entries);
  if (buffer.length > DEFAULT_MAX_ARCHIVE_BYTES) {
    throw new Error(`插件包体积超过上限 (${buffer.length} > ${DEFAULT_MAX_ARCHIVE_BYTES})`);
  }
  if (entries.length > DEFAULT_MAX_FILES) {
    throw new Error(`插件包文件数超过上限 (${entries.length} > ${DEFAULT_MAX_FILES})`);
  }
  if (outputFile) {
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, buffer);
  }
  return {
    buffer,
    sha256: sha256Hex(buffer),
    size: buffer.length,
    fileCount: entries.length,
    files: entries.map(e => e.path),
  };
}
