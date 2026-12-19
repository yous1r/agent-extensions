import { execFileSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTarGz, packPluginDir, sha256Hex } from './archive.mjs';
import { catalog, readPlugin } from './catalog.mjs';
import {
  aggregateCatalog,
  archiveFilename,
  buildReleaseManifest,
  detectRepository,
  detectSourceCommit,
  extractGitHubSlug,
  loadCatalogMetadata,
  parsePluginTag,
  pluginTag,
  readPluginPackageJson,
  validateCatalogIndex,
  validateCatalogMetadata,
  validateReleaseManifest,
} from './metadata.mjs';
import { isValidSemver } from './semver.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
const GITHUB_API_BASE = 'https://api.github.com';
const CATALOG_TAG = 'catalog';
const CATALOG_ASSET = 'plugins.json';
const RELEASE_MANIFEST_ASSET = 'workbench-plugin.json';

const USAGE = `用法：
  node scripts/release.mjs plan [--plugins all|<id1,id2>] [--repository owner/repo] [--json]
  node scripts/release.mjs changed-plugins [--base <sha>] [--head <sha>] [--json]
  node scripts/release.mjs pack [--plugins all|<id1,id2>] [--out <dir>] [--repository owner/repo] [--base-url <url>] [--source-commit <sha>]
  node scripts/release.mjs verify [--dir <dir>]
  node scripts/release.mjs serve [--plugins all|<id1,id2>] [--port 4173] [--host 127.0.0.1] [--out <dir>]
  node scripts/release.mjs prepare (--plugins all|<id1,id2> | --tag <id>-v<version>) [--source-ref <sha>] [--repository owner/repo]
  node scripts/release.mjs upload --dir <dir> --releases <json> [--repository owner/repo]
  node scripts/release.mjs finalize --releases <json> [--repository owner/repo] [--skip-catalog]
  node scripts/release.mjs publish-catalog [--repository owner/repo] [--catalog-tag catalog]`;

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { flags, positional };
}

export function parsePluginSelection(spec) {
  if (!spec || spec === true || spec.trim() === '' || spec.trim() === 'all') {
    return null;
  }
  const ids = spec
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (ids.length === 0) return null;
  return [...new Set(ids)];
}

export function selectPlugins(root, spec) {
  const all = catalog(root);
  validateCatalogMetadata(root, all);
  for (const manifest of all) {
    if (!isValidSemver(manifest.version)) {
      throw new Error(`插件 ${manifest.id} 的版本号不是合法 SemVer：${manifest.version}`);
    }
  }
  const wanted = parsePluginSelection(spec);
  if (!wanted) return all;
  const byId = new Map(all.map(m => [m.id, m]));
  const missing = wanted.filter(id => !byId.has(id));
  if (missing.length > 0) {
    throw new Error(`未知插件 id：${missing.join(', ')}（可选：${all.map(m => m.id).join(', ')}）`);
  }
  return wanted.map(id => byId.get(id));
}

export function resolvePluginFromTag(root, rawTag) {
  const { id, version, tag } = parsePluginTag(rawTag);
  const [manifest] = selectPlugins(root, id);
  if (manifest.version !== version) {
    throw new Error(
      `标签 ${tag} 的版本号 (${version}) 与 ${id}/manifest.json 中的版本号 (${manifest.version}) 不一致，拒绝发布。`,
    );
  }
  return manifest;
}

function gitQuiet(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function resolveCommitRef(root, ref) {
  if (typeof ref !== 'string') return null;
  const value = ref.trim();
  if (!value || /^0+$/.test(value)) return null;
  return gitQuiet(root, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`])?.trim().toLowerCase() ?? null;
}

function pluginIdsAt(root, commit) {
  const output = gitQuiet(root, ['ls-tree', '-r', '--name-only', commit]);
  if (output === null) throw new Error(`无法读取提交 ${commit} 的目录树`);
  const ids = new Set();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([^/]+)\/manifest\.json$/.exec(line.trim());
    if (match) ids.add(match[1]);
  }
  return [...ids].sort();
}

function pluginVersionAt(root, commit, id) {
  const raw = gitQuiet(root, ['show', `${commit}:${id}/manifest.json`]);
  if (raw === null) return null;
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new Error(`无法解析 ${id}/manifest.json（提交 ${commit}）：${error.message}`);
  }
  return typeof manifest?.version === 'string' ? manifest.version.trim() : '';
}

// 对比 base..head 之间各插件 manifest.json 的版本号，仅返回版本号变化或新增的插件 ID。
export function changedPlugins({ root = DEFAULT_ROOT, base, head = 'HEAD' } = {}) {
  const headCommit = resolveCommitRef(root, head);
  if (!headCommit) throw new Error(`无法解析 head 提交：${head}`);
  let baseCommit = resolveCommitRef(root, base);
  if (!baseCommit) {
    // before 为全零（首次推送）、强推导致旧提交不可达或未提供 base 时，退回 head 的父提交。
    baseCommit = resolveCommitRef(root, `${headCommit}^`);
  }
  if (!baseCommit) return [];
  const changed = [];
  for (const id of pluginIdsAt(root, headCommit)) {
    const headVersion = pluginVersionAt(root, headCommit, id);
    if (!headVersion) continue;
    const baseVersion = pluginVersionAt(root, baseCommit, id);
    if (baseVersion !== headVersion) changed.push(id);
  }
  return changed;
}

export function planReleases({
  root = DEFAULT_ROOT,
  pluginsSpec = 'all',
  repository,
  baseUrl,
  sourceCommit,
} = {}) {
  const selected = selectPlugins(root, pluginsSpec);
  const meta = loadCatalogMetadata(root);
  const resolvedRepo = detectRepository(root, repository, meta.source);
  const resolvedCommit = detectSourceCommit(root, sourceCommit);

  const items = selected.map(manifest => {
    const tag = pluginTag(manifest.id, manifest.version);
    const filename = archiveFilename(manifest.id, manifest.version);
    let archiveUrl;
    let releaseManifestUrl;
    if (baseUrl) {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      archiveUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
      releaseManifestUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${RELEASE_MANIFEST_ASSET}`;
    } else {
      const repoForUrl = resolvedRepo || 'https://github.com/OWNER/REPO';
      archiveUrl = `${repoForUrl}/releases/download/${tag}/${filename}`;
      releaseManifestUrl = `${repoForUrl}/releases/download/${tag}/${RELEASE_MANIFEST_ASSET}`;
    }
    return {
      id: manifest.id,
      name: manifest.name,
      kind: manifest.kind,
      version: manifest.version,
      tag,
      filename,
      archiveUrl,
      releaseManifestUrl,
      sourceCommit: resolvedCommit,
    };
  });

  return {
    repository: resolvedRepo,
    sourceCommit: resolvedCommit,
    plugins: items,
  };
}

export function packSelectedPlugins({
  root = DEFAULT_ROOT,
  pluginsSpec = 'all',
  outDir = join(root, 'dist', 'releases'),
  repository,
  baseUrl,
  sourceCommit,
  publishedAt = new Date().toISOString(),
} = {}) {
  const selected = selectPlugins(root, pluginsSpec);
  const meta = loadCatalogMetadata(root);
  const resolvedRepo = detectRepository(root, repository, meta.source);
  const resolvedCommit = detectSourceCommit(root, sourceCommit);
  const results = [];

  for (const manifest of selected) {
    const tag = pluginTag(manifest.id, manifest.version);
    const filename = archiveFilename(manifest.id, manifest.version);
    const pluginOutDir = join(outDir, manifest.id);
    mkdirSync(pluginOutDir, { recursive: true });
    const archiveFile = join(pluginOutDir, filename);
    const packed = packPluginDir(join(root, manifest.id), archiveFile);

    let archiveUrl;
    let releaseManifestUrl;
    if (baseUrl) {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      archiveUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
      releaseManifestUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${RELEASE_MANIFEST_ASSET}`;
    } else {
      const repoForUrl = resolvedRepo || 'https://github.com/OWNER/REPO';
      archiveUrl = `${repoForUrl}/releases/download/${tag}/${filename}`;
      releaseManifestUrl = `${repoForUrl}/releases/download/${tag}/${RELEASE_MANIFEST_ASSET}`;
    }

    const pkg = readPluginPackageJson(root, manifest.id);
    const metaEntry = meta.plugins[manifest.id] ?? null;
    const releaseManifest = buildReleaseManifest({
      manifest,
      pkg,
      metaEntry,
      repository: resolvedRepo,
      tag,
      sourceCommit: resolvedCommit,
      publishedAt,
      archiveUrl,
      filename,
      sha256: packed.sha256,
      size: packed.size,
      fileCount: packed.fileCount,
    });

    const manifestFile = join(pluginOutDir, RELEASE_MANIFEST_ASSET);
    writeFileSync(manifestFile, `${JSON.stringify(releaseManifest, null, 2)}\n`);

    results.push({
      id: manifest.id,
      version: manifest.version,
      tag,
      archiveFile,
      manifestFile,
      releaseManifestUrl,
      releaseManifest,
      files: packed.files,
    });
  }

  return {
    outDir,
    repository: resolvedRepo,
    sourceCommit: resolvedCommit,
    results,
  };
}

export function verifyPackedPlugin(pluginOutDir) {
  const manifestPath = join(pluginOutDir, RELEASE_MANIFEST_ASSET);
  if (!existsSync(manifestPath)) {
    throw new Error(`缺少 ${manifestPath}`);
  }
  const releaseManifest = validateReleaseManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const archivePath = join(pluginOutDir, releaseManifest.archive.filename);
  if (!existsSync(archivePath)) {
    throw new Error(`缺少归档文件 ${archivePath}`);
  }
  const archiveBuffer = readFileSync(archivePath);
  if (archiveBuffer.length !== releaseManifest.archive.size) {
    throw new Error(`归档大小不匹配（清单 ${releaseManifest.archive.size}，实际 ${archiveBuffer.length}）`);
  }
  const actualSha = sha256Hex(archiveBuffer);
  if (actualSha !== releaseManifest.archive.sha256) {
    throw new Error(`归档 SHA-256 不匹配（清单 ${releaseManifest.archive.sha256}，实际 ${actualSha}）`);
  }

  // 安全解包到临时目录，并用宿主一致的静态规则校验解压产物。
  const stagingRoot = mkdtempSync(join(tmpdir(), 'wb-verify-'));
  try {
    const extractedPluginDir = join(stagingRoot, releaseManifest.id);
    const extracted = extractTarGz(archiveBuffer, extractedPluginDir, {
      expectedSha256: releaseManifest.archive.sha256,
    });
    if (extracted.fileCount !== releaseManifest.archive.fileCount) {
      throw new Error(`归档文件数不匹配（清单 ${releaseManifest.archive.fileCount}，实际 ${extracted.fileCount}）`);
    }
    const parsedManifest = readPlugin(stagingRoot, releaseManifest.id);
    if (parsedManifest.version !== releaseManifest.version) {
      throw new Error(`解压后 manifest.json version (${parsedManifest.version}) 与发布清单 (${releaseManifest.version}) 不一致`);
    }
    if (parsedManifest.kind !== releaseManifest.kind) {
      throw new Error(`解压后 manifest.json kind (${parsedManifest.kind}) 与发布清单 (${releaseManifest.kind}) 不一致`);
    }
    return {
      id: releaseManifest.id,
      version: releaseManifest.version,
      tag: releaseManifest.tag,
      sha256: actualSha,
      size: archiveBuffer.length,
      fileCount: extracted.fileCount,
      files: extracted.files,
      releaseManifest,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function verifyReleaseDir(dir) {
  if (!existsSync(dir)) {
    throw new Error(`打包输出目录不存在：${dir}`);
  }
  const subdirs = readdirSync(dir)
    .sort()
    .map(name => join(dir, name))
    .filter(p => statSync(p).isDirectory() && existsSync(join(p, RELEASE_MANIFEST_ASSET)));

  if (subdirs.length === 0) {
    throw new Error(`目录 ${dir} 中未找到包含 ${RELEASE_MANIFEST_ASSET} 的插件包`);
  }
  return subdirs.map(verifyPackedPlugin);
}

export function buildLocalPreview({
  root = DEFAULT_ROOT,
  pluginsSpec = 'all',
  outDir = join(root, 'dist', 'preview'),
  baseUrl,
  publishedAt = new Date().toISOString(),
} = {}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const meta = loadCatalogMetadata(root);
  const selected = selectPlugins(root, pluginsSpec);
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const resolvedRepo = detectRepository(root, '', meta.source) || cleanBase;
  const sourceCommit = detectSourceCommit(root);
  const releases = [];

  for (const manifest of selected) {
    const tag = pluginTag(manifest.id, manifest.version);
    const filename = archiveFilename(manifest.id, manifest.version);
    const releaseDir = join(outDir, 'releases', tag);
    mkdirSync(releaseDir, { recursive: true });
    const archivePath = join(releaseDir, filename);
    const packed = packPluginDir(join(root, manifest.id), archivePath);

    const archiveUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
    const releaseManifestUrl = `${cleanBase}/releases/${encodeURIComponent(tag)}/${RELEASE_MANIFEST_ASSET}`;
    const pkg = readPluginPackageJson(root, manifest.id);
    const releaseManifest = buildReleaseManifest({
      manifest,
      pkg,
      metaEntry: meta.plugins[manifest.id] ?? null,
      repository: resolvedRepo,
      tag,
      sourceCommit,
      publishedAt,
      archiveUrl,
      filename,
      sha256: packed.sha256,
      size: packed.size,
      fileCount: packed.fileCount,
    });
    writeFileSync(join(releaseDir, RELEASE_MANIFEST_ASSET), `${JSON.stringify(releaseManifest, null, 2)}\n`);
    verifyPackedPlugin(releaseDir);
    releases.push({ manifest: releaseManifest, releaseManifestUrl });
  }

  const catalogIndex = aggregateCatalog({
    source: {
      ...meta.source,
      repository: resolvedRepo,
    },
    metadataPlugins: meta.plugins,
    releases,
    generatedAt: publishedAt,
  });

  writeFileSync(join(outDir, CATALOG_ASSET), `${JSON.stringify(catalogIndex, null, 2)}\n`);
  return { outDir, catalogIndex, releases };
}

export function startLocalPreviewServer({
  root = DEFAULT_ROOT,
  pluginsSpec = 'all',
  outDir = join(root, 'dist', 'preview'),
  host = '127.0.0.1',
  port = 4173,
} = {}) {
  const mimeTypes = {
    '.json': 'application/json; charset=utf-8',
    '.gz': 'application/gzip',
    '.md': 'text/markdown; charset=utf-8',
  };

  let preview = null;
  const server = createServer((req, res) => {
    if (!preview || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    const urlPath = new URL(req.url || '/', 'http://localhost').pathname;
    const decoded = decodeURIComponent(urlPath === '/' ? `/${CATALOG_ASSET}` : urlPath);
    const relPath = decoded.replace(/^\/+/, '');
    const filePath = resolve(preview.outDir, relPath);
    const rel = relative(preview.outDir, filePath);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) ||
        !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const content = readFileSync(filePath);
    res.writeHead(200, {
      'content-type': mimeTypes[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': String(content.length),
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(content);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, host, () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      const baseUrl = `http://${host}:${boundPort}`;
      try {
        preview = buildLocalPreview({ root, pluginsSpec, outDir, baseUrl });
        resolvePromise({
          server,
          baseUrl,
          catalogUrl: `${baseUrl}/${CATALOG_ASSET}`,
          preview,
          close: () => new Promise(done => server.close(() => done())),
        });
      } catch (error) {
        server.close(() => rejectPromise(error));
      }
    });
  });
}

// -------------------- GitHub REST API 客户端（CI 三段式发布） --------------------

function requireGitHubEnv(root, explicitRepo) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error('缺少 GH_TOKEN 或 GITHUB_TOKEN 环境变量');
  const meta = loadCatalogMetadata(root);
  const repoUrl = detectRepository(root, explicitRepo, meta.source);
  const slug = extractGitHubSlug(repoUrl);
  if (!slug) throw new Error(`无法确定 GitHub 仓库 owner/repo（当前：${repoUrl || '空'}），请指定 --repository`);
  return { token, slug, repoUrl: `https://github.com/${slug}` };
}

async function ghRequest(token, method, url, { body, contentType, accept = 'application/vnd.github+json', allow404 = false } = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'User-Agent': 'workbench-plugins-release',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let payload = body;
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  } else if (contentType) {
    headers['Content-Type'] = contentType;
  }

  const response = await fetch(url, { method, headers, body: payload });
  if (allow404 && response.status === 404) return null;
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub API ${method} ${url} 失败 (${response.status})：${text.slice(0, 300)}`);
  }
  if (response.status === 204) return null;
  const resType = response.headers.get('content-type') || '';
  if (resType.includes('application/json')) return response.json();
  return response.text();
}

async function listAllReleases(token, slug) {
  const releases = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await ghRequest(
      token,
      'GET',
      `${GITHUB_API_BASE}/repos/${slug}/releases?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

async function resolveTagCommit(token, slug, tag) {
  const ref = await ghRequest(
    token,
    'GET',
    `${GITHUB_API_BASE}/repos/${slug}/git/ref/tags/${encodeURIComponent(tag)}`,
    { allow404: true },
  );
  if (!ref) return null;
  if (ref.object?.type === 'commit') return ref.object.sha.toLowerCase();
  if (ref.object?.type === 'tag') {
    const annotated = await ghRequest(
      token,
      'GET',
      `${GITHUB_API_BASE}/repos/${slug}/git/tags/${ref.object.sha}`,
    );
    return annotated?.object?.sha?.toLowerCase() ?? null;
  }
  return null;
}

function writeGitHubOutputs(outputs) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  appendFileSync(outFile, `${lines.join('\n')}\n`);
}

function resolveCommitOnMain(root, sourceRef) {
  const target = sourceRef && sourceRef !== true ? sourceRef.trim() : 'HEAD';
  const sha = execFileSync('git', ['rev-parse', `${target}^{commit}`], {
    cwd: root, encoding: 'utf8',
  }).trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error(`无法解析有效 commit SHA：${target}`);
  }
  return sha;
}

async function prepareGitHubReleases({ root, pluginsSpec, tag, sourceRef, repository }) {
  const { token, slug, repoUrl } = requireGitHubEnv(root, repository);
  const selected = tag ? [resolvePluginFromTag(root, tag)] : selectPlugins(root, pluginsSpec);
  const sourceCommit = resolveCommitOnMain(root, sourceRef);
  const existingReleases = await listAllReleases(token, slug);
  const byTag = new Map(existingReleases.map(r => [r.tag_name, r]));

  // 第一阶段：先全量检查所有选中插件，任何冲突立即中止，不产生半成品 tag 或草稿。
  const plan = [];
  for (const manifest of selected) {
    const tag = pluginTag(manifest.id, manifest.version);
    const existingTagSha = await resolveTagCommit(token, slug, tag);
    if (existingTagSha && existingTagSha !== sourceCommit) {
      throw new Error(
        `不可变标签冲突：${tag} 已指向 ${existingTagSha}，与本次源提交 ${sourceCommit} 不一致。请升级版本号，切勿移动已有标签。`,
      );
    }
    const existingRelease = byTag.get(tag) ?? null;
    if (existingRelease && !existingRelease.draft) {
      throw new Error(
        `版本已正式发布：${tag}（Release #${existingRelease.id}）已公开。如需发布新版本，请先更新 ${manifest.id} 的版本号。`,
      );
    }
    plan.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      tag,
      filename: archiveFilename(manifest.id, manifest.version),
      needsTag: !existingTagSha,
      existingDraftId: existingRelease?.id ?? null,
    });
  }

  // 第二阶段：创建缺失 tag 和 Draft Release。
  const prepared = [];
  for (const item of plan) {
    if (item.needsTag) {
      await ghRequest(token, 'POST', `${GITHUB_API_BASE}/repos/${slug}/git/refs`, {
        body: { ref: `refs/tags/${item.tag}`, sha: sourceCommit },
      });
    }
    let releaseId = item.existingDraftId;
    if (!releaseId) {
      const created = await ghRequest(token, 'POST', `${GITHUB_API_BASE}/repos/${slug}/releases`, {
        body: {
          tag_name: item.tag,
          target_commitish: sourceCommit,
          name: `${item.id} v${item.version}`,
          body: `Workbench plugin \`${item.id}\` v${item.version}\n\n- Source commit: \`${sourceCommit}\`\n- Archive: \`${item.filename}\`\n- Discovery manifest: \`${RELEASE_MANIFEST_ASSET}\``,
          draft: true,
          prerelease: item.version.includes('-'),
        },
      });
      releaseId = created.id;
    }
    prepared.push({
      id: item.id,
      version: item.version,
      tag: item.tag,
      filename: item.filename,
      releaseId,
      sourceCommit,
      repository: repoUrl,
    });
  }

  const serialized = JSON.stringify(prepared);
  writeGitHubOutputs({
    source_ref: sourceCommit,
    package_releases: serialized,
    plugins_csv: prepared.map(p => p.id).join(','),
  });
  return { sourceCommit, releases: prepared };
}

async function uploadAsset(token, slug, releaseId, assetName, fileBuffer, contentType) {
  const release = await ghRequest(token, 'GET', `${GITHUB_API_BASE}/repos/${slug}/releases/${releaseId}`);
  const duplicate = (release.assets ?? []).find(a => a.name === assetName);
  if (duplicate) {
    await ghRequest(token, 'DELETE', `${GITHUB_API_BASE}/repos/${slug}/releases/assets/${duplicate.id}`);
  }
  const uploadBase = release.upload_url.replace(/\{[^}]+\}$/, '');
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
  return ghRequest(token, 'POST', uploadUrl, {
    body: fileBuffer,
    contentType,
  });
}

async function uploadGitHubAssets({ root, dir, releasesJson, repository }) {
  const { token, slug } = requireGitHubEnv(root, repository);
  const releases = JSON.parse(releasesJson);
  const verifiedList = verifyReleaseDir(dir);
  const verifiedById = new Map(verifiedList.map(v => [v.id, v]));

  for (const item of releases) {
    const verified = verifiedById.get(item.id);
    if (!verified) throw new Error(`目录 ${dir} 中缺少已校验的插件产物：${item.id}`);
    if (verified.tag !== item.tag) {
      throw new Error(`插件 ${item.id} 的产物标签 (${verified.tag}) 与计划标签 (${item.tag}) 不一致`);
    }
    const pluginDir = join(dir, item.id);
    const archiveBuf = readFileSync(join(pluginDir, item.filename));
    const manifestBuf = readFileSync(join(pluginDir, RELEASE_MANIFEST_ASSET));

    // 先上传归档包，再上传 workbench-plugin.json，避免消费者先读到清单却下不到包。
    await uploadAsset(token, slug, item.releaseId, item.filename, archiveBuf, 'application/gzip');
    await uploadAsset(token, slug, item.releaseId, RELEASE_MANIFEST_ASSET, manifestBuf, 'application/json');
  }
  return releases;
}

async function publishCatalogToGitHub({ root, repository, catalogTag = CATALOG_TAG }) {
  const { token, slug, repoUrl } = requireGitHubEnv(root, repository);
  const meta = loadCatalogMetadata(root, { required: true });
  const allReleases = await listAllReleases(token, slug);

  // 严格只收录已正式公开、非 prerelease 且带有合法 workbench-plugin.json 的插件 Release。
  const collected = [];
  for (const release of allReleases) {
    if (release.draft || release.prerelease || release.tag_name === catalogTag) continue;
    const manifestAsset = (release.assets ?? []).find(a => a.name === RELEASE_MANIFEST_ASSET);
    if (!manifestAsset) continue;

    const rawText = await ghRequest(
      token,
      'GET',
      `${GITHUB_API_BASE}/repos/${slug}/releases/assets/${manifestAsset.id}`,
      { accept: 'application/octet-stream' },
    );
    const parsed = validateReleaseManifest(JSON.parse(rawText));
    if (parsed.tag !== release.tag_name) {
      throw new Error(`Release ${release.tag_name} 中的 ${RELEASE_MANIFEST_ASSET} tag 不匹配 (${parsed.tag})`);
    }
    const archiveAsset = (release.assets ?? []).find(a => a.name === parsed.archive.filename);
    if (!archiveAsset || archiveAsset.size !== parsed.archive.size) {
      throw new Error(`Release ${release.tag_name} 缺少归档资产 ${parsed.archive.filename} 或体积不一致`);
    }
    collected.push({
      manifest: parsed,
      releaseManifestUrl: manifestAsset.browser_download_url,
    });
  }

  const catalogIndex = aggregateCatalog({
    source: {
      ...meta.source,
      repository: repoUrl,
    },
    metadataPlugins: meta.plugins,
    releases: collected,
  });
  validateCatalogIndex(catalogIndex);

  const catalogBuffer = Buffer.from(`${JSON.stringify(catalogIndex, null, 2)}\n`, 'utf8');
  let catalogRelease = allReleases.find(r => r.tag_name === catalogTag);
  if (!catalogRelease) {
    catalogRelease = await ghRequest(token, 'POST', `${GITHUB_API_BASE}/repos/${slug}/releases`, {
      body: {
        tag_name: catalogTag,
        target_commitish: 'main',
        name: 'Workbench Plugin Catalog',
        body: `自动聚合的 Workbench 插件发现目录（仅包含已正式发布的插件版本）。\n\n订阅地址：\n\`${repoUrl}/releases/download/${catalogTag}/${CATALOG_ASSET}\``,
        draft: false,
        prerelease: false,
      },
    });
  }
  await uploadAsset(token, slug, catalogRelease.id, CATALOG_ASSET, catalogBuffer, 'application/json');
  return {
    catalogUrl: `${repoUrl}/releases/download/${catalogTag}/${CATALOG_ASSET}`,
    pluginCount: catalogIndex.plugins.length,
    catalogIndex,
  };
}

async function finalizeGitHubReleases({ root, releasesJson, repository, skipCatalog = false }) {
  const { token, slug } = requireGitHubEnv(root, repository);
  const releases = JSON.parse(releasesJson);

  // 先核对所有 Draft Release 的资产均已就绪，再批量转正。
  for (const item of releases) {
    const rel = await ghRequest(token, 'GET', `${GITHUB_API_BASE}/repos/${slug}/releases/${item.releaseId}`);
    const names = new Set((rel.assets ?? []).map(a => a.name));
    if (!names.has(item.filename) || !names.has(RELEASE_MANIFEST_ASSET)) {
      throw new Error(`Draft Release ${item.tag} 资产不完整（需要 ${item.filename} 与 ${RELEASE_MANIFEST_ASSET}）`);
    }
  }

  for (const item of releases) {
    await ghRequest(token, 'PATCH', `${GITHUB_API_BASE}/repos/${slug}/releases/${item.releaseId}`, {
      body: { draft: false },
    });
  }

  const catalogResult = skipCatalog ? null : await publishCatalogToGitHub({ root, repository });
  return { published: releases, catalog: catalogResult };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  const root = flags.root ? resolve(flags.root) : DEFAULT_ROOT;

  switch (command) {
    case undefined:
    case '--help':
    case 'help':
      console.log(USAGE);
      return;

    case 'plan': {
      const plan = planReleases({
        root,
        pluginsSpec: flags.plugins || 'all',
        repository: flags.repository,
        baseUrl: flags['base-url'],
        sourceCommit: flags['source-commit'],
      });
      if (flags.json) {
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      console.log(`仓库：${plan.repository || '（未设置，将在 CI 自动读取 GITHUB_REPOSITORY）'}`);
      console.log(`源提交：${plan.sourceCommit}`);
      for (const item of plan.plugins) {
        console.log(`- ${item.id}\t${item.version}\t${item.tag}\t${item.filename}`);
      }
      return;
    }

    case 'changed-plugins': {
      const ids = changedPlugins({
        root,
        base: typeof flags.base === 'string' ? flags.base : undefined,
        head: typeof flags.head === 'string' ? flags.head : 'HEAD',
      });
      if (flags.json) {
        console.log(JSON.stringify(ids, null, 2));
        return;
      }
      if (ids.length > 0) console.log(ids.join(','));
      return;
    }

    case 'pack': {
      const outDir = flags.out ? resolve(flags.out) : join(root, 'dist', 'releases');
      const result = packSelectedPlugins({
        root,
        pluginsSpec: flags.plugins || 'all',
        outDir,
        repository: flags.repository,
        baseUrl: flags['base-url'],
        sourceCommit: flags['source-commit'],
        publishedAt: flags['published-at'],
      });
      for (const item of result.results) {
        console.log(`已打包 ${item.id}@${item.version} (${item.releaseManifest.archive.size}B, sha256=${item.releaseManifest.archive.sha256.slice(0, 12)}…)`);
      }
      return;
    }

    case 'verify': {
      const dir = flags.dir ? resolve(flags.dir) : join(root, 'dist', 'releases');
      const verified = verifyReleaseDir(dir);
      for (const item of verified) {
        console.log(`校验通过 ${item.id}@${item.version} (${item.fileCount} 个文件, ${item.size}B)`);
      }
      return;
    }

    case 'serve': {
      const port = flags.port ? Number(flags.port) : 4173;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const outDir = flags.out ? resolve(flags.out) : join(root, 'dist', 'preview');
      const running = await startLocalPreviewServer({
        root,
        pluginsSpec: flags.plugins || 'all',
        outDir,
        host,
        port,
      });
      console.log(`本地预览插件源已启动：${running.catalogUrl}`);
      console.log(`已打包插件（${running.preview.releases.length} 个）：${running.preview.releases.map(r => `${r.manifest.id}@${r.manifest.version}`).join(', ')}`);
      console.log('按 Ctrl+C 停止服务。');
      const shutdown = async () => {
        await running.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'prepare': {
      if (!flags.plugins && !flags.tag) throw new Error('prepare 需要 --plugins 或 --tag 参数');
      const result = await prepareGitHubReleases({
        root,
        pluginsSpec: flags.plugins,
        tag: typeof flags.tag === 'string' ? flags.tag : undefined,
        sourceRef: flags['source-ref'],
        repository: flags.repository,
      });
      console.log(`已准备 ${result.releases.length} 个 Draft Release（commit ${result.sourceCommit}）：`);
      for (const r of result.releases) console.log(`- ${r.tag} (draft #${r.releaseId})`);
      return;
    }

    case 'upload': {
      if (!flags.dir || !flags.releases) throw new Error('upload 需要 --dir 和 --releases 参数');
      const uploaded = await uploadGitHubAssets({
        root,
        dir: resolve(flags.dir),
        releasesJson: flags.releases,
        repository: flags.repository,
      });
      console.log(`已校验并上传 ${uploaded.length} 个插件的归档与发现清单`);
      return;
    }

    case 'finalize': {
      if (!flags.releases) throw new Error('finalize 需要 --releases 参数');
      const result = await finalizeGitHubReleases({
        root,
        releasesJson: flags.releases,
        repository: flags.repository,
        skipCatalog: Boolean(flags['skip-catalog']),
      });
      console.log(`已正式发布 ${result.published.length} 个插件 Release：`);
      for (const r of result.published) console.log(`- ${r.tag}`);
      if (result.catalog) {
        console.log(`已更新线上发现目录（共 ${result.catalog.pluginCount} 个已发布插件）：${result.catalog.catalogUrl}`);
      }
      return;
    }

    case 'publish-catalog': {
      const result = await publishCatalogToGitHub({
        root,
        repository: flags.repository,
        catalogTag: typeof flags['catalog-tag'] === 'string' ? flags['catalog-tag'] : CATALOG_TAG,
      });
      console.log(`已重建线上发现目录（共 ${result.pluginCount} 个已发布插件）：${result.catalogUrl}`);
      return;
    }

    default:
      throw new Error(`未知子命令：${command}\n\n${USAGE}`);
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
