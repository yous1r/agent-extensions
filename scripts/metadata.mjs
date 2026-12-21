import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkId } from './catalog.mjs';
import { compareSemver, isValidSemver } from './semver.mjs';

export const PROTOCOL_SCHEMA_VERSION = 1;
export const METADATA_REL_PATH = 'catalog/metadata.json';

const KINDS = new Set(['panel', 'tool', 'skill', 'provider', 'scene-template', 'theme', 'service']);
const PERMISSIONS = new Set(['fs:read', 'fs:write', 'proc:spawn', 'net', 'git', 'session']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const COMMIT_RE = /^(?:[a-f0-9]{40}|local)$/;

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizeRepositorySpec(input) {
  if (!nonEmpty(input)) return '';
  const trimmed = input.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const slugMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (slugMatch) return `https://github.com/${slugMatch[1]}`;
  const httpsMatch = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(trimmed);
  if (httpsMatch) return `https://github.com/${httpsMatch[1]}`;
  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(trimmed);
  if (sshMatch) return `https://github.com/${sshMatch[1]}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  throw new Error(`无法解析仓库地址或 owner/repo：${input}`);
}

export function extractGitHubSlug(repoUrlOrSlug) {
  const normalized = normalizeRepositorySpec(repoUrlOrSlug);
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(normalized);
  return match ? match[1] : null;
}

export function detectRepository(root, explicit, metaSource) {
  if (nonEmpty(explicit)) return normalizeRepositorySpec(explicit);
  if (nonEmpty(process.env.GITHUB_REPOSITORY)) {
    return normalizeRepositorySpec(process.env.GITHUB_REPOSITORY);
  }
  if (nonEmpty(metaSource?.repository)) {
    return normalizeRepositorySpec(metaSource.repository);
  }
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (nonEmpty(remote)) return normalizeRepositorySpec(remote);
  } catch {
    // 本地尚未绑定 git remote 时回退为空字符串。
  }
  return '';
}

export function detectSourceCommit(root, explicit) {
  if (nonEmpty(explicit)) return explicit.trim();
  if (nonEmpty(process.env.GITHUB_SHA) && /^[a-f0-9]{40}$/i.test(process.env.GITHUB_SHA.trim())) {
    return process.env.GITHUB_SHA.trim().toLowerCase();
  }
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[a-f0-9]{40}$/i.test(sha)) return sha.toLowerCase();
  } catch {
    // 无初始提交时回退为 local。
  }
  return 'local';
}

export function loadCatalogMetadata(root, { required = false } = {}) {
  const file = join(root, METADATA_REL_PATH);
  if (!existsSync(file)) {
    if (required) throw new Error(`缺少 ${METADATA_REL_PATH}`);
    return {
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      source: {
        id: 'workbench-local',
        name: 'Workbench 本地插件源',
        description: 'Workbench 本地插件集合',
        repository: '',
      },
      plugins: {},
    };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${METADATA_REL_PATH} JSON 解析失败：${error.message}`);
  }
  requireValue(isRecord(raw), `${METADATA_REL_PATH} 顶层必须是对象`);
  requireValue(raw.schemaVersion === PROTOCOL_SCHEMA_VERSION,
    `${METADATA_REL_PATH} schemaVersion 必须为 ${PROTOCOL_SCHEMA_VERSION}`);
  requireValue(isRecord(raw.source), `${METADATA_REL_PATH} 缺少 source 对象`);
  checkId(raw.source.id);
  requireValue(nonEmpty(raw.source.name), `${METADATA_REL_PATH} source.name 不能为空`);
  requireValue(typeof raw.source.description === 'string', `${METADATA_REL_PATH} source.description 必须是字符串`);
  if (raw.source.repository !== undefined && raw.source.repository !== '') {
    normalizeRepositorySpec(raw.source.repository);
  }
  requireValue(isRecord(raw.plugins), `${METADATA_REL_PATH} 缺少 plugins 对象`);

  for (const [id, entry] of Object.entries(raw.plugins)) {
    checkId(id);
    requireValue(isRecord(entry), `${METADATA_REL_PATH} plugins.${id} 必须是对象`);
    // 防线：策划元数据里严禁存放未发布版本号或 Release 下载链接。
    for (const forbidden of ['version', 'tag', 'releaseManifest', 'archive', 'publishedAt', 'versions']) {
      requireValue(entry[forbidden] === undefined,
        `${METADATA_REL_PATH} plugins.${id} 不允许包含已发布字段 ${forbidden}（避免提前写入未发布链接）`);
    }
    requireValue(nonEmpty(entry.name), `${METADATA_REL_PATH} plugins.${id}.name 不能为空`);
    requireValue(nonEmpty(entry.description), `${METADATA_REL_PATH} plugins.${id}.description 不能为空`);
    if (entry.nameEn !== undefined) {
      requireValue(nonEmpty(entry.nameEn), `${METADATA_REL_PATH} plugins.${id}.nameEn 必须是非空字符串`);
    }
    if (entry.descriptionEn !== undefined) {
      requireValue(nonEmpty(entry.descriptionEn), `${METADATA_REL_PATH} plugins.${id}.descriptionEn 必须是非空字符串`);
    }
    if (entry.tags !== undefined) {
      requireValue(Array.isArray(entry.tags) && entry.tags.every(nonEmpty),
        `${METADATA_REL_PATH} plugins.${id}.tags 必须是非空字符串数组`);
    }
    if (entry.license !== undefined) {
      requireValue(nonEmpty(entry.license), `${METADATA_REL_PATH} plugins.${id}.license 必须是非空字符串`);
    }
  }
  return raw;
}

export function validateCatalogMetadata(root, manifests) {
  const file = join(root, METADATA_REL_PATH);
  if (!existsSync(file)) return null;
  const meta = loadCatalogMetadata(root, { required: true });
  const manifestIds = new Set(manifests.map(m => m.id));
  const missing = manifests.filter(m => !meta.plugins[m.id]).map(m => m.id);
  const orphan = Object.keys(meta.plugins).filter(id => !manifestIds.has(id));
  if (missing.length) {
    throw new Error(`${METADATA_REL_PATH} 缺少插件元数据：${missing.join(', ')}`);
  }
  if (orphan.length) {
    throw new Error(`${METADATA_REL_PATH} 包含仓库中不存在的插件条目：${orphan.join(', ')}`);
  }
  return meta;
}

export function registerPluginMetadata(root, id, patch) {
  const file = join(root, METADATA_REL_PATH);
  if (!existsSync(file)) return false;
  const meta = loadCatalogMetadata(root, { required: true });
  if (meta.plugins[id]) return false;
  meta.plugins[id] = patch;
  const sortedPlugins = Object.fromEntries(
    Object.entries(meta.plugins).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...meta, plugins: sortedPlugins }, null, 2)}\n`);
  return true;
}

export function summarizeContributes(manifest) {
  const contributes = manifest.contributes ?? {};
  const panels = Array.isArray(contributes.panels) ? contributes.panels : [];
  let jsPanelCount = 0;
  let htmlPanelCount = 0;
  for (const panel of panels) {
    if (!isRecord(panel)) continue;
    const hasModule = nonEmpty(panel.module);
    const hasHtml = nonEmpty(panel.html);
    if (hasModule) jsPanelCount += 1;
    else if (hasHtml) htmlPanelCount += 1;
  }
  const skillCount = Array.isArray(contributes.skills) ? contributes.skills.length : 0;
  return {
    hasEntry: typeof manifest.entry === 'string' && manifest.entry.trim().length > 0,
    hasAgentExtension: typeof contributes.agentExtension === 'string' && contributes.agentExtension.trim().length > 0,
    panelCount: panels.length,
    jsPanelCount,
    htmlPanelCount,
    chatOverlayCount: Array.isArray(contributes.chatOverlays) ? contributes.chatOverlays.length : 0,
    ...(skillCount > 0 ? { skillCount } : {}),
  };
}

function validateCompatibility(compat, fieldPrefix) {
  requireValue(isRecord(compat), `${fieldPrefix} 必须是对象`);
  if (compat.workbench !== undefined) {
    requireValue(nonEmpty(compat.workbench), `${fieldPrefix}.workbench 必须是非空字符串`);
  }
  if (compat.frontendApi !== undefined) {
    requireValue(Number.isInteger(compat.frontendApi) && compat.frontendApi >= 1,
      `${fieldPrefix}.frontendApi 必须是正整数`);
  }
  if (compat.platforms !== undefined) {
    requireValue(Array.isArray(compat.platforms) && compat.platforms.every(nonEmpty),
      `${fieldPrefix}.platforms 必须是非空字符串数组`);
  }
}

function validateDeprecated(value, field) {
  requireValue(typeof value === 'boolean' || nonEmpty(value), `${field} 必须是布尔值或非空字符串`);
}

export function readPluginPackageJson(root, id) {
  const file = join(root, id, 'package.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function resolvePluginMarketInfo(manifest, pkg, metaEntry) {
  const name = metaEntry?.name || manifest.name || manifest.id;
  const nameEn = metaEntry?.nameEn || manifest.id;
  const description = metaEntry?.description || pkg?.description || manifest.name || manifest.id;
  const descriptionEn = metaEntry?.descriptionEn || pkg?.description || description;
  const tags = Array.isArray(metaEntry?.tags)
    ? [...metaEntry.tags]
    : Array.isArray(pkg?.keywords)
      ? pkg.keywords.filter(nonEmpty)
      : [manifest.kind];
  const license = metaEntry?.license || pkg?.license || undefined;
  return {
    name,
    nameEn,
    description,
    descriptionEn,
    tags,
    ...(license ? { license } : {}),
  };
}

export function pluginTag(id, version) {
  return `${id}-v${version}`;
}

export function parsePluginTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error(`无效发布标签：${String(tag)}`);
  }
  const trimmed = tag.trim();
  const match = /^([a-z0-9][a-z0-9-]{1,40})-v(.+)$/.exec(trimmed);
  if (!match) {
    throw new Error(`发布标签格式必须为 <plugin-id>-v<semver>（收到：${trimmed}）`);
  }
  const [, id, version] = match;
  checkId(id);
  if (!isValidSemver(version)) {
    throw new Error(`发布标签中的版本号不是合法 SemVer：${trimmed}`);
  }
  return { id, version, tag: trimmed };
}

export function archiveFilename(id, version) {
  return `${id}-${version}.tar.gz`;
}

export function buildReleaseManifest({
  manifest,
  pkg = null,
  metaEntry = null,
  repository,
  tag,
  sourceCommit,
  publishedAt,
  archiveUrl,
  filename,
  sha256,
  size,
  fileCount,
  compatibility,
  changelog,
  deprecated,
}) {
  const info = resolvePluginMarketInfo(manifest, pkg, metaEntry);
  const resolvedTag = tag || pluginTag(manifest.id, manifest.version);
  const resolvedFilename = filename || archiveFilename(manifest.id, manifest.version);
  const resolvedCompatibility = compatibility ?? manifest.compatibility ?? metaEntry?.compatibility;
  const releaseManifest = {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    id: manifest.id,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    kind: manifest.kind,
    name: info.name,
    nameEn: info.nameEn,
    description: info.description,
    descriptionEn: info.descriptionEn,
    tags: info.tags,
    ...(info.license ? { license: info.license } : {}),
    permissions: Array.isArray(manifest.permissions) ? [...manifest.permissions] : [],
    contributes: summarizeContributes(manifest),
    ...(resolvedCompatibility !== undefined ? { compatibility: structuredClone(resolvedCompatibility) } : {}),
    ...(changelog !== undefined ? { changelog } : {}),
    ...(deprecated !== undefined ? { deprecated } : {}),
    repository,
    tag: resolvedTag,
    sourceCommit,
    publishedAt,
    archive: {
      url: archiveUrl,
      filename: resolvedFilename,
      format: 'tar.gz',
      sha256,
      size,
      fileCount,
    },
  };
  validateReleaseManifest(releaseManifest);
  return releaseManifest;
}

function checkUrl(value, field) {
  requireValue(nonEmpty(value), `${field} 必须是非空 URL`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${field} 不是合法 URL：${value}`);
  }
  requireValue(parsed.protocol === 'https:' || parsed.protocol === 'http:',
    `${field} 仅允许 http/https URL：${value}`);
}

export function validateReleaseManifest(data) {
  requireValue(isRecord(data), 'workbench-plugin.json 必须是对象');
  requireValue(data.schemaVersion === PROTOCOL_SCHEMA_VERSION,
    `workbench-plugin.json schemaVersion 必须为 ${PROTOCOL_SCHEMA_VERSION}`);
  checkId(data.id);
  requireValue(isValidSemver(data.version), `workbench-plugin.json version 不是合法 SemVer：${data.version}`);
  requireValue(data.apiVersion === 1, 'workbench-plugin.json apiVersion 必须为数字 1');
  requireValue(KINDS.has(data.kind), `workbench-plugin.json kind 无效：${data.kind}`);
  requireValue(nonEmpty(data.name), 'workbench-plugin.json name 不能为空');
  requireValue(nonEmpty(data.description), 'workbench-plugin.json description 不能为空');
  requireValue(Array.isArray(data.permissions) && data.permissions.every(p => PERMISSIONS.has(p)),
    'workbench-plugin.json permissions 无效');
  requireValue(isRecord(data.contributes), 'workbench-plugin.json contributes 必须是对象');
  requireValue(typeof data.contributes.hasEntry === 'boolean' &&
    typeof data.contributes.hasAgentExtension === 'boolean' &&
    Number.isInteger(data.contributes.panelCount) && data.contributes.panelCount >= 0 &&
    Number.isInteger(data.contributes.chatOverlayCount) && data.contributes.chatOverlayCount >= 0,
    'workbench-plugin.json contributes 摘要字段无效');
  if (data.contributes.jsPanelCount !== undefined) {
    requireValue(Number.isInteger(data.contributes.jsPanelCount) && data.contributes.jsPanelCount >= 0,
      'workbench-plugin.json contributes.jsPanelCount 必须是非负整数');
  }
  if (data.contributes.htmlPanelCount !== undefined) {
    requireValue(Number.isInteger(data.contributes.htmlPanelCount) && data.contributes.htmlPanelCount >= 0,
      'workbench-plugin.json contributes.htmlPanelCount 必须是非负整数');
  }
  if (data.contributes.skillCount !== undefined) {
    requireValue(Number.isInteger(data.contributes.skillCount) && data.contributes.skillCount >= 0,
      'workbench-plugin.json contributes.skillCount 必须是非负整数');
  }
  if (data.compatibility !== undefined) {
    validateCompatibility(data.compatibility, 'workbench-plugin.json compatibility');
  }
  if (data.changelog !== undefined) {
    requireValue(typeof data.changelog === 'string', 'workbench-plugin.json changelog 必须是字符串');
  }
  if (data.deprecated !== undefined) {
    validateDeprecated(data.deprecated, 'workbench-plugin.json deprecated');
  }
  if (data.repository !== '') checkUrl(data.repository, 'repository');
  requireValue(data.tag === pluginTag(data.id, data.version),
    `workbench-plugin.json tag 必须为 ${pluginTag(data.id, data.version)}，实际为 ${data.tag}`);
  requireValue(typeof data.sourceCommit === 'string' && COMMIT_RE.test(data.sourceCommit),
    `workbench-plugin.json sourceCommit 格式无效：${data.sourceCommit}`);
  requireValue(nonEmpty(data.publishedAt) && !Number.isNaN(Date.parse(data.publishedAt)),
    `workbench-plugin.json publishedAt 不是合法 ISO 时间：${data.publishedAt}`);

  const { archive } = data;
  requireValue(isRecord(archive), 'workbench-plugin.json 缺少 archive 对象');
  checkUrl(archive.url, 'archive.url');
  requireValue(archive.filename === archiveFilename(data.id, data.version),
    `archive.filename 必须为 ${archiveFilename(data.id, data.version)}`);
  requireValue(archive.format === 'tar.gz', 'archive.format 必须为 tar.gz');
  requireValue(typeof archive.sha256 === 'string' && SHA256_RE.test(archive.sha256),
    `archive.sha256 必须是 64 位小写十六进制：${archive.sha256}`);
  requireValue(Number.isInteger(archive.size) && archive.size > 0, 'archive.size 必须是正整数');
  requireValue(Number.isInteger(archive.fileCount) && archive.fileCount > 0, 'archive.fileCount 必须是正整数');
  return data;
}

export function aggregateCatalog({
  source,
  metadataPlugins = {},
  releases,
  generatedAt = new Date().toISOString(),
}) {
  requireValue(isRecord(source), 'catalog source 必须是对象');
  checkId(source.id);
  requireValue(nonEmpty(source.name), 'catalog source.name 不能为空');

  const grouped = new Map();
  for (const item of releases) {
    requireValue(isRecord(item) && isRecord(item.manifest), 'release 条目缺少 manifest');
    const manifest = validateReleaseManifest(item.manifest);
    checkUrl(item.releaseManifestUrl, 'releaseManifestUrl');
    const list = grouped.get(manifest.id) ?? [];
    list.push({ manifest, releaseManifestUrl: item.releaseManifestUrl });
    grouped.set(manifest.id, list);
  }

  const plugins = [];
  for (const id of [...grouped.keys()].sort()) {
    const entries = grouped.get(id).sort((a, b) => compareSemver(b.manifest.version, a.manifest.version));
    // 去重同版本号，保留第一条。
    const dedup = [];
    const seenVersions = new Set();
    for (const entry of entries) {
      if (seenVersions.has(entry.manifest.version)) continue;
      seenVersions.add(entry.manifest.version);
      dedup.push(entry);
    }
    const latest = dedup[0];
    const curated = metadataPlugins[id];
    const m = latest.manifest;

    plugins.push({
      id: m.id,
      name: curated?.name || m.name,
      nameEn: curated?.nameEn || m.nameEn || m.id,
      description: curated?.description || m.description,
      descriptionEn: curated?.descriptionEn || m.descriptionEn || m.description,
      tags: Array.isArray(curated?.tags) ? [...curated.tags] : [...(m.tags ?? [])],
      ...(curated?.license || m.license ? { license: curated?.license || m.license } : {}),
      version: m.version,
      apiVersion: m.apiVersion,
      kind: m.kind,
      permissions: [...m.permissions],
      contributes: { ...m.contributes },
      ...(m.compatibility !== undefined ? { compatibility: structuredClone(m.compatibility) } : {}),
      ...(m.changelog !== undefined ? { changelog: m.changelog } : {}),
      ...(m.deprecated !== undefined ? { deprecated: m.deprecated } : {}),
      repository: m.repository,
      tag: m.tag,
      publishedAt: m.publishedAt,
      releaseManifest: latest.releaseManifestUrl,
      archive: { ...m.archive },
      versions: dedup.map(({ manifest: v, releaseManifestUrl }) => ({
        version: v.version,
        tag: v.tag,
        publishedAt: v.publishedAt,
        releaseManifest: releaseManifestUrl,
        sha256: v.archive.sha256,
        size: v.archive.size,
        ...(v.compatibility !== undefined ? { compatibility: structuredClone(v.compatibility) } : {}),
        ...(v.deprecated !== undefined ? { deprecated: v.deprecated } : {}),
      })),
    });
  }

  const index = {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    source: {
      id: source.id,
      name: source.name,
      description: source.description ?? '',
      repository: source.repository ?? '',
    },
    generatedAt,
    plugins,
  };
  validateCatalogIndex(index);
  return index;
}

export function validateCatalogIndex(data) {
  requireValue(isRecord(data), 'plugins.json 必须是对象');
  requireValue(data.schemaVersion === PROTOCOL_SCHEMA_VERSION,
    `plugins.json schemaVersion 必须为 ${PROTOCOL_SCHEMA_VERSION}`);
  requireValue(isRecord(data.source), 'plugins.json 缺少 source');
  checkId(data.source.id);
  requireValue(nonEmpty(data.source.name), 'plugins.json source.name 不能为空');
  requireValue(nonEmpty(data.generatedAt) && !Number.isNaN(Date.parse(data.generatedAt)),
    'plugins.json generatedAt 无效');
  requireValue(Array.isArray(data.plugins), 'plugins.json plugins 必须是数组');

  const seenIds = new Set();
  for (const plugin of data.plugins) {
    requireValue(isRecord(plugin), 'plugins[] 成员必须是对象');
    checkId(plugin.id);
    requireValue(!seenIds.has(plugin.id), `plugins.json 存在重复插件 id：${plugin.id}`);
    seenIds.add(plugin.id);
    requireValue(isValidSemver(plugin.version), `插件 ${plugin.id} version 无效：${plugin.version}`);
    requireValue(plugin.apiVersion === 1, `插件 ${plugin.id} apiVersion 必须为 1`);
    requireValue(KINDS.has(plugin.kind), `插件 ${plugin.id} kind 无效：${plugin.kind}`);
    checkUrl(plugin.releaseManifest, `plugins[${plugin.id}].releaseManifest`);
    requireValue(isRecord(plugin.archive), `plugins[${plugin.id}] 缺少 archive`);
    checkUrl(plugin.archive.url, `plugins[${plugin.id}].archive.url`);
    requireValue(typeof plugin.archive.sha256 === 'string' && SHA256_RE.test(plugin.archive.sha256),
      `plugins[${plugin.id}].archive.sha256 无效`);
    if (plugin.compatibility !== undefined) {
      validateCompatibility(plugin.compatibility, `plugins[${plugin.id}].compatibility`);
    }
    if (plugin.deprecated !== undefined) {
      validateDeprecated(plugin.deprecated, `plugins[${plugin.id}].deprecated`);
    }
    requireValue(Array.isArray(plugin.versions) && plugin.versions.length > 0,
      `plugins[${plugin.id}].versions 必须是非空数组`);
    for (const v of plugin.versions) {
      requireValue(isRecord(v) && isValidSemver(v.version), `plugins[${plugin.id}].versions 条目无效`);
      checkUrl(v.releaseManifest, `plugins[${plugin.id}].versions[${v.version}].releaseManifest`);
      if (v.sha256 !== undefined) {
        requireValue(typeof v.sha256 === 'string' && SHA256_RE.test(v.sha256),
          `plugins[${plugin.id}].versions[${v.version}].sha256 无效`);
      }
      if (v.size !== undefined) {
        requireValue(Number.isInteger(v.size) && v.size > 0,
          `plugins[${plugin.id}].versions[${v.version}].size 必须是正整数`);
      }
      if (v.compatibility !== undefined) {
        validateCompatibility(v.compatibility, `plugins[${plugin.id}].versions[${v.version}].compatibility`);
      }
      if (v.deprecated !== undefined) {
        validateDeprecated(v.deprecated, `plugins[${plugin.id}].versions[${v.version}].deprecated`);
      }
    }
  }
  return data;
}
