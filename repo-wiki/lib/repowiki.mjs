/**
 * RepoWiki 兼容布局工具（.qoder/repowiki/zh）：
 * - 主题目录（wiki_catalogs）导入/校验/派生与页面路径推导；
 * - RepoWiki 页面 Markdown 包装（一级标题 + <cite> 引用块 + 目录）；
 * - meta/repowiki-metadata.json 渲染（保留已有 id/时间戳/扩展字段，语义未变时原样复用旧文本）。
 */
import { posix } from 'node:path';
import { assertSafePageFile, joinPosix, normalizeRelPath, REPOWIKI_META_FILE, safeTopicName } from './paths.mjs';
import { shouldTrackPath } from './scan.mjs';
import { canonicalJson, compareStrings, isRecord, sha256Canonical } from './util.mjs';

export const MAX_TOPICS = 100;
export const REPOWIKI_ROOT = '.qoder/repowiki/zh';
export const METADATA_ID = 'repowiki-metadata';
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;

function uuidFor(value) {
  const hex = sha256Canonical(value).slice(0, 32);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function topicTitle(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 100);
}

export function mdLabel(value) {
  return String(value).replace(/[\\\[\]]/g, '\\$&');
}

export function mdPath(value) {
  return value.split('/').map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => c === '(' ? '%28' : '%29')).join('/');
}

export function sourceLink(path, from = 1, to = from) {
  return '[' + mdLabel(path + ':' + from + (to === from ? '' : '-' + to)) + '](file://' + mdPath(path) + '#L' + from + (to === from ? '' : '-L' + to) + ')';
}

export function topicFile(title, parent, hasChildren) {
  const basename = safeTopicName(title);
  const dir = parent ? posix.dirname(parent.file) : 'content';
  return assertSafePageFile(joinPosix(hasChildren ? joinPosix(dir, basename) : dir, basename + '.md'));
}

function sourceSpecsOf(row, outputDir) {
  const values = Array.isArray(row.kk_dependent_files) ? row.kk_dependent_files : String(row.dependent_files ?? '').split(',');
  const specs = [];
  const seen = new Set();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/\\/g, '/');
    if (trimmed === '') continue;
    const isDir = trimmed.endsWith('/');
    try {
      const path = normalizeRelPath(trimmed.replace(/\/+$/, ''));
      if (!shouldTrackPath(path, outputDir)) continue;
      const key = path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      specs.push({ path, isDir });
    } catch {
      // 忽略非法/越界路径
    }
  }
  return specs.slice(0, 120);
}

/** Validate the complete exported hierarchy before using any page paths or source dependencies. */
export function parseTopicCatalog(raw, outputDir) {
  const rows = raw?.wiki_catalogs;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_TOPICS) return null;
  const byId = new Map();
  for (const row of rows) {
    if (!isRecord(row) || !ID_RE.test(row.id ?? '') || byId.has(row.id) || !topicTitle(row.name) ||
      (row.parent_id && !ID_RE.test(row.parent_id))) return null;
    byId.set(row.id, row);
  }
  const parentIds = new Set(rows.map((row) => row.parent_id).filter(Boolean));
  const topics = new Map();
  const seenFiles = new Set();
  function visit(id, ancestors = new Set()) {
    if (topics.has(id)) return topics.get(id);
    if (ancestors.has(id) || ancestors.size >= 6 || !byId.has(id)) throw new Error('Invalid topic hierarchy');
    const row = byId.get(id);
    const parent = row.parent_id ? visit(row.parent_id, new Set([...ancestors, id])) : null;
    if (parent?.depth >= 5) throw new Error('Invalid topic depth');
    const title = topicTitle(row.name);
    const file = topicFile(title, parent, parentIds.has(id));
    const key = file.normalize('NFC').toLowerCase();
    if (seenFiles.has(key)) throw new Error('Duplicate topic file');
    seenFiles.add(key);
    const sourceSpecs = sourceSpecsOf(row, outputDir);
    const topic = {
      id: 'topic:' + id,
      catalogId: id,
      file,
      title,
      parentId: parent?.id ?? null,
      depth: parent ? parent.depth + 1 : 0,
      order: rows.indexOf(row),
      sourceSpecs,
      sourcePaths: sourceSpecs.map((s) => s.path),
      description: topicTitle(row.description) || title,
    };
    topics.set(id, topic);
    return topic;
  }
  try {
    return rows.map((row) => visit(row.id));
  } catch {
    return null;
  }
}

/**
 * 读取输出目录（含默认 RepoWiki 根目录）中的 RepoWiki 元数据。
 * 返回 { source: 'imported' | 'derived' | 'none', dir, raw, text, exported, topics }。
 * source=derived 表示上次由本插件按代码派生写入（本轮重新派生，raw/text 仅用于稳定性复用）。
 */
export async function readTopicCatalog(project, outputDir, signal, manifest = null, readNativeManifest) {
  const dirs = [...new Set([outputDir, REPOWIKI_ROOT])];
  for (const dir of dirs) {
    let res;
    try {
      res = await project.readText(joinPosix(dir, REPOWIKI_META_FILE), { maxBytes: 512 * 1024, signal });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      if (['PLUGIN_PROJECT_NOT_FOUND', 'PLUGIN_PROJECT_TOO_LARGE', 'PLUGIN_BINARY_FILE'].includes(err?.code)) continue;
      throw err;
    }
    const text = typeof res?.text === 'string' ? res.text : '';
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    const owner = dir === outputDir ? manifest : await readNativeManifest?.();
    const derived = owner?.pages?.some((p) =>
      p.id === METADATA_ID && p.file === REPOWIKI_META_FILE && p.generatedBy === 'static');
    if (derived || raw.workbench?.catalogOrigin === 'derived') {
      return { source: 'derived', dir, raw, text, exported: false, topics: null };
    }
    const topics = parseTopicCatalog(raw, outputDir);
    if (topics === null) continue;
    return { source: 'imported', dir, raw, text, exported: raw.workbench === undefined, topics };
  }
  return { source: 'none', dir: null, raw: null, text: null, exported: false, topics: null };
}

/** 将主题的依赖（文件或目录）按扫描快照展开为实际文件集合与目录依赖。 */
export function expandTopicSources(topic, snapshot) {
  const files = (snapshot?.files ?? []).map((f) => f.path);
  const fileSet = new Set(files);
  const entryDirs = new Set((snapshot?.entries ?? []).filter((e) => e.type === 'dir').map((e) => e.path));
  const filePaths = new Set();
  const dirs = new Set();
  for (const sp of topic.sourceSpecs ?? (topic.sourcePaths ?? []).map((p) => ({ path: p, isDir: false }))) {
    const prefix = `${sp.path}/`;
    const under = files.filter((p) => p.startsWith(prefix));
    if (fileSet.has(sp.path)) {
      filePaths.add(sp.path);
    } else if (under.length > 0 || (sp.isDir && entryDirs.has(sp.path))) {
      dirs.add(sp.path);
      for (const p of under) filePaths.add(p);
    } else {
      filePaths.add(sp.path);
    }
  }
  return {
    filePaths: [...filePaths].sort(compareStrings),
    dirs: [...dirs].sort(compareStrings),
  };
}

/** 目录依赖摘要包含所有已扫描文件的路径与内容指纹。 */
export function directorySourceRef(dir, snapshot) {
  const prefix = `${dir}/`;
  const under = (snapshot?.files ?? []).filter((f) => f.path.startsWith(prefix))
    .sort((a, b) => compareStrings(a.path, b.path))
    .map((f) => [f.path, f.sha256 ?? null, f.bytes ?? 0, f.skipped ?? null]);
  return { path: dir, sha256: sha256Canonical(under), bytes: 0, skipped: 'dir' };
}

/** 由代码结构派生主题目录（当仓库没有可导入的 RepoWiki catalog 时使用）。 */
export function deriveTopicSpecs({ factPages, narrativeSpecs, snapshot }) {
  const factTitles = {
    overview: '项目概览与核心概念',
    onboarding: '快速开始指南',
    'tech-stack': '技术栈与依赖',
    structure: '项目结构与模块',
    files: '源码文件索引',
  };
  const modules = narrativeSpecs.filter((p) => p.id.startsWith('module:'));
  const flows = narrativeSpecs.filter((p) => p.id.startsWith('flow:'));
  const otherNarr = narrativeSpecs.filter((p) => !p.id.startsWith('module:') && !p.id.startsWith('flow:'));
  const defs = [];
  for (const p of factPages) {
    if (p.id === 'index') continue;
    defs.push({
      id: p.id,
      baseId: p.id,
      title: factTitles[p.id] ?? p.title,
      parentId: null,
      kind: 'fact',
      sourcePaths: (p.sources ?? []).map((s) => s.path).filter(Boolean),
    });
    if (p.id === 'structure') {
      for (const m of modules) {
        const key = String(m.moduleKey ?? m.title.replace(/^模块：/, '')).replaceAll('/', '_');
        defs.push({
          id: m.id,
          baseId: m.id,
          title: `模块 ${key}（${m.slug}）`,
          parentId: p.id,
          kind: 'narrative',
          sourcePaths: m.sourcePaths ?? (m.sources ?? []).map((s) => s.path).filter(Boolean),
        });
      }
    }
  }
  for (const page of otherNarr) {
    if (defs.some((d) => d.id === page.id)) continue;
    defs.push({
      id: page.id,
      baseId: page.id,
      title: page.title,
      parentId: null,
      kind: 'narrative',
      sourcePaths: page.sourcePaths ?? (page.sources ?? []).map((s) => s.path).filter(Boolean),
    });
    if (page.id === 'architecture') {
      for (const flow of flows) {
        defs.push({
          id: flow.id,
          baseId: flow.id,
          title: `流程 ${flow.slug ?? flow.id.slice('flow:'.length)}`,
          parentId: page.id,
          kind: 'narrative',
          sourcePaths: flow.sourcePaths ?? (flow.sources ?? []).map((s) => s.path).filter(Boolean),
        });
      }
    }
  }
  const allFiles = (snapshot?.files ?? []).filter((f) => !f.skipped).map((f) => f.path);
  const tests = allFiles.filter((p) => /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(p));
  if (tests.length > 0) {
    defs.push({
      id: 'testing',
      baseId: 'testing',
      title: '测试与调试',
      parentId: null,
      kind: 'fact',
      synthetic: 'testing',
      sourcePaths: tests,
    });
  }
  const parentIds = new Set(defs.map((d) => d.parentId).filter(Boolean));
  const byId = new Map();
  const out = [];
  for (const [index, def] of defs.entries()) {
    const parent = def.parentId ? byId.get(def.parentId) : null;
    if (def.parentId && parent === undefined) continue;
    const depth = parent ? parent.depth + 1 : 0;
    if (depth > 5) continue;
    const hasChildren = parentIds.has(def.id);
    let file;
    try {
      file = topicFile(def.title, parent, hasChildren);
    } catch {
      continue;
    }
    const spec = { ...def, file, depth, order: index, parentId: parent?.id ?? null, hasChildren };
    byId.set(def.id, spec);
    out.push(spec);
  }
  return out;
}

/** GitHub 风格标题锚点（支持中文/拉丁字母，去除标点）。 */
export function headingAnchor(text) {
  return String(text).trim().toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

export function extractHeadings(markdown, level = 2) {
  const out = [];
  const prefix = '#'.repeat(level);
  let inFence = false;
  let fenceChar = '';
  for (const line of String(markdown ?? '').split('\n')) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    const m = new RegExp(`^${prefix}\\s+(.+?)\\s*#*\\s*$`).exec(trimmed);
    if (!m) continue;
    const heading = m[1].replace(/`/g, '').trim();
    if (heading === '') continue;
    out.push({ title: heading, anchor: headingAnchor(heading) });
  }
  return out;
}

export function renderCiteBlock(sources) {
  const list = [...new Set((Array.isArray(sources) ? sources : [])
    .map((s) => (typeof s === 'string' ? s : s?.path))
    .filter((p) => typeof p === 'string' && p !== ''))].slice(0, 80);
  return [
    '<cite>',
    '**本文档引用的文件**',
    ...list.map((p) => `- [${mdLabel(p)}](file://${mdPath(p)})`),
    '</cite>',
  ].join('\n');
}

function stripExistingToc(lines) {
  const out = [];
  let skipping = false;
  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      if (!skipping) out.push(line);
      continue;
    }
    if (!inFence && /^##\s+目录\s*$/.test(trimmed)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (!inFence && /^##\s+/.test(trimmed)) {
        skipping = false;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  return out;
}

/**
 * 将正文包装为 RepoWiki 页面格式：H1 标题 + <cite> 引用块 + 自动目录（## 目录）+ 正文。
 * 正文可以已包含 H1/目录/重复 cite，将自动清理以免重复。
 */
export function wrapRepoWikiMarkdown({ title, markdown, sources }) {
  const cleanTitle = topicTitle(title) || '未命名主题';
  let body = String(markdown ?? '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').trim();
  body = body.replace(/<cite>[\s\S]*?<\/cite>\s*/gi, '').trim();
  let lines = body.split('\n');
  // 去掉首个 H1（无论是否与标题一致）
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  if (lines.length > 0 && /^#\s+/.test(lines[0])) {
    lines.shift();
    while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  }
  lines = stripExistingToc(lines);
  body = lines.join('\n').trim();
  let headings = extractHeadings(body, 2);
  if (headings.length === 0) {
    body = body ? `## 概述\n\n${body}` : '## 概述';
    headings = extractHeadings(body, 2);
  }
  const parts = [
    `# ${cleanTitle}`,
    renderCiteBlock(sources),
    ['## 目录', '', ...headings.map((h, i) => `${i + 1}. [${mdLabel(h.title)}](#${h.anchor})`)].join('\n'),
    body,
  ];
  return `${parts.join('\n\n')}\n`;
}

export function renderWikiIndex(projectName, pages) {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const group = new Map();
  for (const page of [...pages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || compareStrings(a.title, b.title))) {
    const parent = byId.has(page.parentId) ? page.parentId : null;
    const list = group.get(parent) ?? [];
    list.push(page);
    group.set(parent, list);
  }
  const lines = ['# ' + projectName + ' 仓库 Wiki', '', '## 主题目录', ''];
  const visit = (parent, depth) => {
    for (const page of group.get(parent) ?? []) {
      lines.push('  '.repeat(depth) + '- [' + mdLabel(page.title) + '](' + mdPath(page.file) + ')');
      visit(page.id, depth + 1);
    }
  };
  visit(null, 0);
  if (!pages.length) lines.push('暂无已生成的主题。');
  return lines.join('\n') + '\n';
}

const ROW_KEYS = ['name', 'description', 'progress_status', 'dependent_files', 'repo_id', 'parent_id', 'layer_level', 'order', 'kk_dependent_files'];

function rowEquals(a, b) {
  for (const key of ROW_KEYS) {
    if (canonicalJson(a[key] ?? null) !== canonicalJson(b[key] ?? null)) return false;
  }
  return true;
}

/**
 * 渲染 meta/repowiki-metadata.json。
 * specs：主题页计划/结果（含 id、可选 catalogId、title、description、parentId、depth、order、
 * sourcePaths、present、action）。
 * 保留已有 catalog 的 id/description/prompt/order/扩展字段与时间戳；语义未变时直接复用 existingText。
 */
export function renderRepoWikiMetadata(input) {
  const {
    specs,
    existingRaw = null,
    existingText = null,
    origin = 'derived',
    nowIso = new Date().toISOString(),
    projectName = '',
    native = true,
    gitBranch,
  } = input;
  const topicSpecs = (Array.isArray(specs) ? specs : []).filter((s) => s.kind !== 'artifact');
  const oldRaw = isRecord(existingRaw) ? existingRaw : null;
  const oldCatalogs = new Map((Array.isArray(oldRaw?.wiki_catalogs) ? oldRaw.wiki_catalogs : [])
    .filter(isRecord).map((r) => [r.id, r]));
  const oldItems = new Map((Array.isArray(oldRaw?.wiki_items) ? oldRaw.wiki_items : [])
    .filter(isRecord).map((r) => [r.id, r]));
  const oldRepo = isRecord(oldRaw?.wiki_repo) ? oldRaw.wiki_repo : null;
  const idOf = (spec) => (typeof spec.catalogId === 'string' && ID_RE.test(spec.catalogId) ? spec.catalogId : uuidFor(['topic', spec.id]));
  const ids = new Map();
  for (const spec of topicSpecs) ids.set(spec.id, idOf(spec));
  const repoId = typeof oldRepo?.id === 'string' && oldRepo.id !== '' ? oldRepo.id : uuidFor(['repo-wiki', projectName]);
  const isPresent = (spec) => spec.present === true || spec.action === 'create' || spec.action === 'update' || spec.action === 'unchanged';

  const changedIds = new Set();
  const rows = topicSpecs.map((spec) => {
    const catalogId = idOf(spec);
    const old = oldCatalogs.get(catalogId) ?? null;
    const parentCatalogId = spec.parentId ? (ids.get(spec.parentId) ?? null) : null;
    const sourcePaths = Array.isArray(spec.sourcePaths)
      ? spec.sourcePaths
      : (Array.isArray(spec.sources) ? spec.sources.map((s) => (typeof s === 'string' ? s : s?.path)).filter(Boolean) : []);
    const dependentFiles = [...new Set(sourcePaths)].join(',');
    const progress = isPresent(spec) ? 'completed' : 'pending';
    let row;
    if (old !== null) {
      row = { ...old };
      row.id = catalogId;
      row.repo_id = typeof old.repo_id === 'string' && old.repo_id !== '' ? old.repo_id : repoId;
      row.name = origin === 'imported' ? (old.name ?? spec.title) : spec.title;
      row.description = old.description ?? spec.description ?? spec.id;
      row.prompt = typeof old.prompt === 'string' ? old.prompt : '';
      row.progress_status = progress;
      if (origin === 'imported') {
        row.dependent_files = typeof old.dependent_files === 'string' ? old.dependent_files : dependentFiles;
        row.kk_dependent_files = Array.isArray(old.kk_dependent_files) ? old.kk_dependent_files : sourcePaths;
      } else {
        row.dependent_files = dependentFiles;
        row.kk_dependent_files = sourcePaths;
      }
      row.gmt_create = typeof old.gmt_create === 'string' ? old.gmt_create : nowIso;
    } else {
      row = {
        id: catalogId,
        repo_id: repoId,
        name: spec.title,
        description: spec.description ?? spec.id,
        prompt: '',
        progress_status: progress,
        dependent_files: dependentFiles,
        gmt_create: nowIso,
        gmt_modified: nowIso,
        ...(parentCatalogId ? { parent_id: parentCatalogId, layer_level: spec.depth ?? 0 } : {}),
        ...(!native && origin === 'derived' && Number.isInteger(spec.order) ? { order: spec.order } : {}),
        kk_dependent_files: sourcePaths,
      };
    }
    if (parentCatalogId) {
      row.parent_id = parentCatalogId;
      row.layer_level = Number.isInteger(spec.depth) ? spec.depth : (old?.layer_level ?? 0);
    } else if (old !== null) {
      delete row.parent_id;
      delete row.layer_level;
    }
    if (origin === 'derived') {
      if (native) delete row.order;
      else if (Number.isInteger(spec.order)) row.order = spec.order;
    }
    const explicitChange = spec.action === 'create' || spec.action === 'update';
    const changed = old === null || !rowEquals(row, old) || explicitChange;
    row.gmt_modified = old === null || changed ? nowIso : (old.gmt_modified ?? nowIso);
    if (old === null) row.gmt_create = nowIso;
    if (changed) changedIds.add(catalogId);
    return row;
  });

  const allCompleted = rows.length > 0 && rows.every((r) => r.progress_status === 'completed');
  const branch = typeof gitBranch === 'string' ? gitBranch.trim() : '';
  const checkpoint = allCompleted ? 'wiki_generation_completed' : '';
  const nextProgress = allCompleted ? 'completed' : 'pending';
  const nextPresent = allCompleted ? 'COMPLETED' : 'GENERATING';
  const rowSetChanged = changedIds.size > 0 || oldCatalogs.size !== rows.length;
  const defaultExtend = JSON.stringify({ language: 'zh', active: true, ...(native && branch ? { branch } : {}) });
  let repo;
  if (oldRepo !== null) {
    repo = { ...oldRepo };
    repo.id = repoId;
    if (origin !== 'imported' || typeof oldRepo.name !== 'string' || oldRepo.name === '') {
      repo.name = projectName || oldRepo.name || '';
    }
    repo.progress_status = nextProgress;
    repo.wiki_present_status = nextPresent;
    repo.extend_info = typeof oldRepo.extend_info === 'string' && oldRepo.extend_info !== ''
      ? oldRepo.extend_info
      : defaultExtend;
    if (native && origin === 'derived') {
      repo.recovery_checkpoint = checkpoint;
      // The host exposes branch but does not expose HEAD or its update time.
      repo.last_commit_id ??= '';
      repo.last_commit_update ??= '';
      if (branch) {
        try {
          const extend = JSON.parse(repo.extend_info);
          if (isRecord(extend) && extend.branch !== branch) repo.extend_info = JSON.stringify({ ...extend, branch });
        } catch { /* retain unknown existing extension data */ }
      }
    }
    repo.gmt_create = typeof oldRepo.gmt_create === 'string' ? oldRepo.gmt_create : nowIso;
    const changed = rowSetChanged || canonicalJson(repo) !== canonicalJson(oldRepo);
    repo.gmt_modified = changed ? nowIso : (oldRepo.gmt_modified ?? nowIso);
  } else {
    repo = {
      id: repoId,
      name: projectName || '',
      progress_status: nextProgress,
      wiki_present_status: nextPresent,
      ...(native ? { recovery_checkpoint: checkpoint, last_commit_id: '', last_commit_update: '' } : {}),
      gmt_create: nowIso,
      gmt_modified: nowIso,
      extend_info: defaultExtend,
    };
  }

  const items = rows.map((row) => {
    const old = oldItems.get(row.id);
    if (old !== undefined) {
      const item = { ...old };
      item.id = row.id;
      item.catalog_id = row.id;
      item.title = row.name;
      item.description = old.description ?? row.description;
      item.repo_id = row.repo_id;
      item.progress_status = row.progress_status;
      item.extend = typeof old.extend === 'string' ? old.extend : '{}';
      const changed = old.title !== item.title || old.description !== item.description ||
        old.progress_status !== item.progress_status || old.repo_id !== item.repo_id || changedIds.has(row.id);
      item.gmt_create = typeof old.gmt_create === 'string' ? old.gmt_create : nowIso;
      item.gmt_modified = changed ? nowIso : (old.gmt_modified ?? nowIso);
      return item;
    }
    return {
      id: row.id,
      catalog_id: row.id,
      title: row.name,
      description: row.description,
      extend: '{}',
      progress_status: row.progress_status,
      repo_id: row.repo_id,
      reference_count: 0,
      gmt_create: nowIso,
      gmt_modified: nowIso,
    };
  });

  const pairKey = (source, target) => `${source}->${target}`;
  const expectedPairs = new Map();
  for (const row of rows) {
    if (typeof row.parent_id === 'string' && row.parent_id !== '') {
      expectedPairs.set(pairKey(row.parent_id, row.id), { source: row.parent_id, target: row.id });
    }
  }
  const oldRelations = Array.isArray(oldRaw?.knowledge_relations) ? oldRaw.knowledge_relations.filter(isRecord) : [];
  const sameRelationSet = oldRelations.length === expectedPairs.size &&
    oldRelations.every((r) => expectedPairs.has(pairKey(r.source_id, r.target_id)));
  let relations;
  if (sameRelationSet) {
    relations = oldRelations;
  } else {
    const byPair = new Map(oldRelations.map((r) => [pairKey(r.source_id, r.target_id), r]));
    let nextId = oldRelations.reduce((max, r) => (Number.isInteger(r.id) && r.id > max ? r.id : max), 0) + 1;
    relations = [];
    for (const [key, pair] of expectedPairs) {
      const old = byPair.get(key);
      if (old !== undefined) {
        relations.push(old);
      } else {
        relations.push({
          id: nextId,
          source_id: pair.source,
          target_id: pair.target,
          source_type: 'WIKI_ITEM',
          target_type: 'WIKI_ITEM',
          relationship_type: 'PARENT_CHILD',
          gmt_create: nowIso,
          gmt_modified: nowIso,
        });
        nextId += 1;
      }
    }
  }

  const metadata = { wiki_repo: repo, wiki_catalogs: rows, wiki_items: items, knowledge_relations: relations };
  if (origin === 'derived' && !native) {
    metadata.workbench = { catalogOrigin: 'derived' };
  } else if (origin === 'imported' && isRecord(oldRaw?.workbench)) {
    metadata.workbench = oldRaw.workbench;
  }
  if (oldRaw !== null) {
    for (const key of Object.keys(oldRaw)) {
      if (origin === 'derived' && native && key === 'workbench' && oldRaw.workbench?.catalogOrigin === 'derived') continue;
      if (!(key in metadata)) metadata[key] = oldRaw[key];
    }
  }
  if (oldRaw !== null && typeof existingText === 'string' &&
      canonicalJson(metadata) === canonicalJson(oldRaw)) {
    return existingText;
  }
  return `${JSON.stringify(metadata, null, 2)}\n`;
}

export { REPOWIKI_META_FILE };
