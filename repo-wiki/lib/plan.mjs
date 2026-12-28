/**
 * repo-wiki 页计划与增量判定（纯逻辑，无 IO）：
 * - 候选页：静态事实层（index/overview/tech-stack/structure/onboarding/files）+ 模型叙述层
 *   （architecture/modules/flows/glossary；模型留空时仅保留既有叙述页并标 model-disabled）；
 * - RepoWiki 布局（config.repoWikiLayout）：导入 `.qoder/repowiki/zh/meta/repowiki-metadata.json`
 *   catalog 或从代码派生主题树，页面按 RepoWiki 规则放在 content/ 主题目录下，并同步生成 meta 元数据；
 * - 增量：按 manifest 内容哈希/依赖指纹/模板与提示词版本/模型判定 create/update/unchanged/
 *   skip-user-modified/deferred/model-disabled，尊重手改与既有非受管同名文件；
 * - 叙述页受 maxModelPagesPerRun 预算约束，超出的标记 deferred；
 * - 生成 manifest 草稿（由 apply 阶段最终落盘）。
 */
import {
  DEFAULT_OUTPUT_DIR,
  MAX_FLOW_PAGES,
  MAX_MODULE_PAGES,
  REPOWIKI_META_FILE,
  RepoWikiError,
  flowFilePath,
  joinPosix,
  moduleFilePath,
  shortHash,
  slugify,
} from './paths.mjs';
import { PLUGIN_VERSION } from './config.mjs';
import {
  FACT_PAGES_ORDER,
  FACT_TEMPLATE_VERSION,
  buildSourceRefs,
  renderFactPages,
  renderIndexPage,
} from './facts.mjs';
import {
  PLUGIN_ID,
  computeSourceSetDigest,
  createEmptyManifest,
  createPageEntry,
  hashContent,
  normalizeManifest,
  normalizeSources,
} from './manifest.mjs';
import {
  NARRATIVE_TEMPLATE_VERSION,
  PROMPT_VERSION,
} from './prompts.mjs';
import {
  METADATA_ID,
  deriveTopicSpecs,
  directorySourceRef,
  expandTopicSources,
  renderRepoWikiMetadata,
  wrapRepoWikiMarkdown,
} from './repowiki.mjs';
import {
  canonicalJson,
  codeSpan,
  compareStrings,
  isRecord,
  sha256Hex,
  utf8Bytes,
} from './util.mjs';

export { NARRATIVE_TEMPLATE_VERSION, PROMPT_VERSION };

const EXCLUDED_MODULE_TOPS = new Set(['docs', 'tests', 'test', '__tests__', '.github']);

function isRecordSafe(v) {
  return isRecord(v);
}

function fullSourceRefs(snapshot, paths) {
  const fileMap = new Map();
  for (const file of snapshot?.files ?? []) fileMap.set(file.path, file);
  const unique = [...new Set((paths ?? []).filter((p) => typeof p === 'string' && p !== ''))].sort(compareStrings);
  return unique.map((path) => {
    const file = fileMap.get(path);
    if (file === undefined) return { path, sha256: null, bytes: 0, skipped: 'missing' };
    return {
      path: file.path,
      sha256: typeof file.sha256 === 'string' ? file.sha256 : null,
      bytes: typeof file.bytes === 'number' ? file.bytes : 0,
      ...(file.skipped === undefined ? {} : { skipped: file.skipped }),
    };
  });
}

export function selectExcerptPaths(paths, max = 6) {
  const priority = (p) => (/^(src\/)?(index|main|entry|app|server)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i.test(p) || /(^|\/)(index|main)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i.test(p) ? 0 : 1);
  return [...new Set(paths)]
    .sort((a, b) => priority(a) - priority(b) || compareStrings(a, b))
    .slice(0, max);
}

function moduleKeyOf(path) {
  const parts = path.split('/');
  if (parts.length < 2) return null;
  const top = parts[0];
  if (EXCLUDED_MODULE_TOPS.has(top)) return null;
  if (['src', 'packages', 'apps', 'crates', 'libs'].includes(top) && parts.length >= 3) {
    return `${top}/${parts[1]}`;
  }
  if (top === 'src') return 'src';
  return top;
}

export function deriveModules(snapshot, facts) {
  const files = Array.isArray(snapshot?.files) ? snapshot.files : [];
  const groups = new Map();
  for (const file of files) {
    const key = moduleKeyOf(file.path);
    if (key === null) continue;
    const cur = groups.get(key) ?? { moduleKey: key, paths: [], bytes: 0 };
    cur.paths.push(file.path);
    cur.bytes += typeof file.bytes === 'number' ? file.bytes : 0;
    groups.set(key, cur);
  }
  const ranked = [...groups.values()]
    .map((g) => ({ ...g, paths: g.paths.sort(compareStrings) }))
    .sort((a, b) => b.paths.length - a.paths.length || b.bytes - a.bytes || compareStrings(a.moduleKey, b.moduleKey))
    .slice(0, MAX_MODULE_PAGES)
    .sort((a, b) => compareStrings(a.moduleKey, b.moduleKey));
  const usedSlugs = new Set();
  const out = [];
  for (const group of ranked) {
    let slug = slugify(group.moduleKey.replace(/\//g, '-'));
    if (usedSlugs.has(slug)) slug = `${slug}-${shortHash(group.moduleKey, 4)}`.slice(0, 47);
    while (usedSlugs.has(slug)) slug = `${slug.slice(0, 43)}-${shortHash(`${group.moduleKey}:${slug}`, 4)}`;
    usedSlugs.add(slug);
    out.push({
      moduleKey: group.moduleKey,
      slug,
      id: `module:${slug}`,
      file: moduleFilePath(slug),
      title: `模块：${group.moduleKey}`,
      paths: group.paths,
      sourcePaths: group.paths,
      excerptPaths: selectExcerptPaths(group.paths, 6),
      bytes: group.bytes,
    });
  }
  return out;
}

export function deriveFlows(snapshot, facts) {
  const files = Array.isArray(snapshot?.files) ? snapshot.files.map((f) => f.path) : [];
  const candidates = [];
  const seenPaths = new Set();
  for (const entry of (facts?.entrypoints ?? []).slice(0, 3)) {
    if (!files.includes(entry) || seenPaths.has(entry)) continue;
    seenPaths.add(entry);
    candidates.push({ sourcePath: entry, kind: 'entry' });
  }
  const routeRe = /^(routes?|router|controllers?|handlers?)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i;
  for (const file of files) {
    if (candidates.length >= MAX_FLOW_PAGES) break;
    if (seenPaths.has(file)) continue;
    const parts = file.split('/');
    const base = parts[parts.length - 1] ?? '';
    if (!routeRe.test(base)) continue;
    seenPaths.add(file);
    candidates.push({ sourcePath: file, kind: 'route' });
  }
  const usedSlugs = new Set();
  const out = [];
  for (const c of candidates.slice(0, MAX_FLOW_PAGES)) {
    const pathNoExt = c.sourcePath.replace(/\.[^./]+$/, '');
    const baseSlug = c.kind === 'entry'
      ? `entry-${slugify(pathNoExt.replace(/\//g, '-'))}`
      : `flow-${slugify((c.sourcePath.split('/').pop() ?? 'route').replace(/\.[^.]+$/, ''))}`;
    let slug = baseSlug.slice(0, 47);
    if (usedSlugs.has(slug)) slug = `${slug.slice(0, 43)}-${shortHash(c.sourcePath, 4)}`;
    while (usedSlugs.has(slug)) slug = `${slug.slice(0, 39)}-${shortHash(`${c.sourcePath}:${slug}`, 4)}`;
    usedSlugs.add(slug);
    out.push({
      slug,
      id: `flow:${slug}`,
      file: flowFilePath(slug),
      title: c.kind === 'entry' ? `入口流程：${c.sourcePath}` : `关键流程：${c.sourcePath}`,
      sourcePath: c.sourcePath,
      sourcePaths: [c.sourcePath],
    });
  }
  return out.sort((a, b) => compareStrings(a.file, b.file));
}

function narrativeSpec({ id, file, title, kind = 'narrative', snapshot, factsDigest, sourcePaths, excerptPaths }) {
  const cleanPaths = [...new Set((sourcePaths ?? []).filter((p) => typeof p === 'string' && p !== ''))].sort(compareStrings);
  const refs = fullSourceRefs(snapshot, cleanPaths);
  return {
    id,
    file,
    title,
    kind,
    generatedBy: 'model',
    model: null,
    templateVersion: NARRATIVE_TEMPLATE_VERSION,
    sourcePaths: cleanPaths,
    sources: buildSourceRefs(snapshot, cleanPaths),
    sourceSetDigest: computeSourceSetDigest(refs),
    factsDigest,
    excerptPaths: excerptPaths ?? selectExcerptPaths(cleanPaths, 6),
    markdown: null,
  };
}

function buildNarrativeSpecs({ snapshot, facts, factsDigest, config }) {
  const modules = deriveModules(snapshot, facts);
  const flows = deriveFlows(snapshot, facts);
  const specs = [];

  const archPaths = [];
  for (const e of facts.entrypoints ?? []) archPaths.push(e);
  for (const m of modules) if (m.paths[0] !== undefined) archPaths.push(m.paths[0]);
  const manifestPaths = facts.manifests.map((m) => m.path).slice(0, 10);
  const archUnique = [...new Set([...archPaths, ...manifestPaths])].slice(0, 60);
  specs.push(narrativeSpec({
    id: 'architecture',
    file: 'architecture.md',
    title: '架构总览',
    snapshot,
    factsDigest,
    sourcePaths: archUnique,
    excerptPaths: selectExcerptPaths(archPaths, 6),
  }));

  for (const m of modules) {
    specs.push({
      ...narrativeSpec({
        id: m.id,
        file: m.file,
        title: m.title,
        snapshot,
        factsDigest,
        sourcePaths: m.paths,
        excerptPaths: m.excerptPaths,
      }),
      moduleKey: m.moduleKey,
      slug: m.slug,
    });
  }
  for (const f of flows) {
    specs.push({
      ...narrativeSpec({
        id: f.id,
        file: f.file,
        title: f.title,
        snapshot,
        factsDigest,
        sourcePaths: [f.sourcePath],
        excerptPaths: [f.sourcePath],
      }),
      slug: f.slug,
    });
  }

  const docPaths = [...(facts.docs ?? []), ...manifestPaths].slice(0, 20);
  specs.push(narrativeSpec({
    id: 'glossary',
    file: 'glossary.md',
    title: '术语表',
    snapshot,
    factsDigest,
    sourcePaths: docPaths,
    excerptPaths: (facts.docs ?? []).slice(0, 4),
  }));

  return specs;
}

function renderTestingMarkdown(facts) {
  const lines = ['# 测试与调试', '', '> 本页由静态扫描生成，列出识别到的测试文件；具体测试命令以清单脚本为准。', ''];
  lines.push(`共识别 ${facts.tests.length} 个测试文件：`, '');
  for (const t of facts.tests.slice(0, 200)) lines.push(`- ${codeSpan(t)}`);
  const cmds = facts.scripts.filter((s) => /test/i.test(s.name));
  if (cmds.length > 0) {
    lines.push('', '## 测试脚本', '');
    for (const s of cmds.slice(0, 20)) lines.push(`- ${codeSpan(s.name)}：${codeSpan(s.command)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * RepoWiki 布局下的主题页规格：
 * - imported：使用已有 metadata 中的 wiki_catalogs（id/层级/描述/依赖保持稳定）；
 * - derived：从代码事实/叙述规格派生主题树；模型留空时保留既有模型叙述主题（model-disabled，不删除）。
 */
function buildRepoWikiSpecs(opts) {
  const { snapshot, facts, factsDigest, config, catalogInfo, projectName, oldManifest } = opts;
  const modelEnabled = typeof config?.model === 'string' && config.model.trim() !== '';
  if (catalogInfo?.source === 'imported' && Array.isArray(catalogInfo.topics)) {
    const specs = catalogInfo.topics.map((t) => {
      const expanded = expandTopicSources(t, snapshot);
      const refs = [
        ...fullSourceRefs(snapshot, expanded.filePaths),
        ...expanded.dirs.map((dir) => directorySourceRef(dir, snapshot)),
      ];
      const sources = normalizeSources(refs);
      const sourcePaths = sources.map((s) => s.path);
      return {
        id: t.id,
        catalogId: t.catalogId,
        file: t.file,
        title: t.title,
        kind: 'narrative',
        generatedBy: 'model',
        repoWiki: true,
        canAdopt: catalogInfo.dir === config.outputDir && catalogInfo.exported === true && oldManifest === null,
        description: t.description,
        parentId: t.parentId,
        depth: t.depth,
        order: t.order,
        sourcePaths,
        sources,
        sourceSetDigest: computeSourceSetDigest(refs),
        factsDigest,
        model: null,
        templateVersion: NARRATIVE_TEMPLATE_VERSION,
        excerptCandidates: expanded.filePaths,
        excerptPaths: selectExcerptPaths(expanded.filePaths, 6),
        markdown: null,
      };
    });
    return { origin: 'imported', specs };
  }

  const rendered = renderFactPages({
    snapshot,
    facts,
    factsDigest,
    projectName: projectName ?? facts.projectName,
    maxPageBytes: config.maxPageBytes,
  });
  const byRendered = new Map(rendered.map((p) => [p.id, p]));
  const narrativeSpecs = modelEnabled ? buildNarrativeSpecs({ snapshot, facts, factsDigest, config }) : [];
  const byNarr = new Map(narrativeSpecs.map((s) => [s.id, s]));
  const nodes = deriveTopicSpecs({ factPages: rendered, narrativeSpecs, snapshot });
  const oldById = new Map((oldManifest?.pages ?? []).map((p) => [p.id, p]));
  const retainedParents = new Set((oldManifest?.pages ?? []).filter((p) => p.kind === 'narrative').map((p) => p.parentId));
  const specs = [];
  for (const node of nodes) {
    if (node.kind === 'fact' && node.synthetic === 'testing') {
      const sources = normalizeSources(buildSourceRefs(snapshot, node.sourcePaths));
      const sourcePaths = sources.map((s) => s.path);
      specs.push({
        id: node.id,
        file: node.file,
        title: node.title,
        kind: 'fact',
        generatedBy: 'static',
        repoWiki: true,
        templateVersion: FACT_TEMPLATE_VERSION,
        parentId: node.parentId,
        depth: node.depth,
        order: node.order,
        sourcePaths,
        sources,
        sourceSetDigest: computeSourceSetDigest(sources),
        factsDigest,
        markdown: wrapRepoWikiMarkdown({ title: node.title, markdown: renderTestingMarkdown(facts), sources: sourcePaths }),
        excerptPaths: [],
      });
    } else if (node.kind === 'fact' && node.baseId && byRendered.has(node.baseId)) {
      const base = byRendered.get(node.baseId);
      const sources = normalizeSources(base.sources ?? []);
      const sourcePaths = sources.map((s) => s.path);
      specs.push({
        id: node.id,
        file: !modelEnabled && retainedParents.has(node.id) ? oldById.get(node.id)?.file ?? node.file : node.file,
        title: node.title,
        kind: 'fact',
        generatedBy: 'static',
        repoWiki: true,
        templateVersion: base.templateVersion,
        parentId: node.parentId,
        depth: node.depth,
        order: node.order,
        sourcePaths,
        sources,
        sourceSetDigest: base.sourceSetDigest ?? computeSourceSetDigest(sources),
        factsDigest,
        markdown: wrapRepoWikiMarkdown({ title: node.title, markdown: base.markdown, sources: sourcePaths }),
        excerptPaths: [],
      });
    } else if (node.kind === 'narrative' && byNarr.has(node.baseId ?? node.id)) {
      const base = byNarr.get(node.baseId ?? node.id);
      specs.push({
        ...base,
        id: node.id,
        file: node.file,
        title: node.title,
        parentId: node.parentId,
        depth: node.depth,
        order: node.order,
        repoWiki: true,
      });
    }
  }
  if (!modelEnabled && oldManifest) {
    for (const old of oldManifest.pages) {
      if (old.kind !== 'narrative') continue;
      if (specs.some((s) => s.id === old.id || s.file === old.file)) continue;
      specs.push({
        id: old.id,
        file: old.file,
        title: old.title,
        kind: 'narrative',
        generatedBy: old.generatedBy,
        model: old.model,
        templateVersion: old.templateVersion,
        sources: old.sources,
        sourceSetDigest: old.sourceSetDigest,
        factsDigest: old.factsDigest,
        excerptPaths: [],
        markdown: null,
        repoWiki: true,
        preserved: true,
        parentId: old.parentId,
        depth: old.depth,
        order: old.order,
        sourcePaths: (old.sources ?? []).map((s) => s.path),
      });
    }
  }
  return { origin: 'derived', specs };
}

export function collectCandidateFiles(opts) {
  const { snapshot, facts, config, manifestResult, projectName, factsDigest, catalogInfo } = opts;
  const files = new Set();
  if (config?.repoWikiLayout === true) {
    const oldManifest = manifestResult?.status === 'ok' ? manifestResult.manifest : null;
    const info = buildRepoWikiSpecs({
      snapshot,
      facts,
      factsDigest: factsDigest ?? '',
      config,
      catalogInfo,
      projectName,
      oldManifest,
    });
    for (const s of info.specs) files.add(s.file);
    files.add(REPOWIKI_META_FILE);
  } else {
    for (const f of ['index.md', 'overview.md', 'tech-stack.md', 'structure.md', 'onboarding.md', 'files.md']) files.add(f);
    const modelEnabled = typeof config?.model === 'string' && config.model.trim() !== '';
    if (modelEnabled) {
      const specs = buildNarrativeSpecs({ snapshot, facts, factsDigest: factsDigest ?? '', config });
      for (const s of specs) files.add(s.file);
    }
  }
  if (manifestResult?.status === 'ok') {
    for (const page of manifestResult.manifest.pages) files.add(page.file);
  }
  return [...files].sort(compareStrings);
}

function decideRepoWikiPage(spec, ctx) {
  const { old, existing, mode, overwriteUserModified, modelEnabled, origin, config, oldManifest, budget, promptVersion } = ctx;
  const structuralRoot = ctx.structuralChange === true && (spec.parentId ?? null) === null;
  const pending = oldManifest?.pendingPages?.includes(spec.id) === true;
  const expectedOldHash = existing.exists ? (existing.sha256 ?? null) : null;
  const modifiedFromOld = existing.exists && old !== null && existing.sha256 !== old.contentHash;
  const base = {
    ...spec,
    overwrite: false,
    conflictExisting: false,
    expectedOldHash,
    needsGeneration: false,
    visible: existing.exists || old !== null,
    present: existing.exists,
    filePresentBefore: existing.exists,
  };
  if (modifiedFromOld && !overwriteUserModified) {
    return { ...base, action: 'skip-user-modified', visible: old !== null || existing.exists, present: existing.exists };
  }

  if (spec.kind === 'fact') {
    const d = decideStaticPage(spec, { old, existing, mode, overwriteUserModified });
    return { ...d, present: existing.exists || d.action === 'create' || d.action === 'update' || d.action === 'unchanged' };
  }

  if (origin === 'imported') {
    if (existing.exists && old === null && spec.canAdopt && existing.sha256 !== null) {
      return {
        ...base,
        action: 'unchanged',
        adopt: true,
        adoptGeneratedBy: 'imported',
        adoptHash: existing.sha256 ?? null,
        adoptBytes: typeof existing.bytes === 'number' ? existing.bytes : 0,
        generatedBy: 'imported',
        visible: true,
        present: true,
      };
    }
    if (existing.exists && old === null && (!overwriteUserModified || existing.sha256 === null)) {
      return { ...base, action: 'skip-user-modified', conflictExisting: true, present: false };
    }
    if (existing.exists && old !== null) {
      const oldIsImported = old.generatedBy === 'imported';
      const sameHierarchy = (old.parentId ?? null) === (spec.parentId ?? null) &&
        (old.depth ?? 0) === (spec.depth ?? 0);
      const depsSame = (oldIsImported
        ? old.title === spec.title && old.sourceSetDigest === spec.sourceSetDigest && sameHierarchy
        : old.generatedBy === 'model' &&
          old.model === (config.model || null) &&
          old.templateVersion === NARRATIVE_TEMPLATE_VERSION &&
          oldManifest?.generator?.promptVersion === promptVersion &&
          old.title === spec.title &&
          old.sourceSetDigest === spec.sourceSetDigest && sameHierarchy) && !structuralRoot;
      if (mode !== 'full' && depsSame && !pending && !modifiedFromOld) {
        return { ...base, action: 'unchanged', generatedBy: old.generatedBy, visible: true, present: true };
      }
      if (!modelEnabled) {
        return { ...base, action: 'model-disabled', pending: true, generatedBy: old.generatedBy, visible: true, present: true };
      }
      if (budget.left > 0) {
        budget.left -= 1;
        return {
          ...base,
          action: 'update',
          generatedBy: 'model',
          model: config.model,
          needsGeneration: true,
          modelCallsPlanned: 1,
          overwrite: modifiedFromOld,
          visible: true,
          present: true,
        };
      }
      return { ...base, action: 'deferred', generatedBy: old.generatedBy, visible: true, present: true };
    }
    if (old !== null) {
      if (modelEnabled) {
        if (budget.left > 0) {
          budget.left -= 1;
          return { ...base, action: 'update', generatedBy: 'model', model: config.model, needsGeneration: true, modelCallsPlanned: 1, visible: true, present: false };
        }
        return { ...base, action: 'deferred', generatedBy: old.generatedBy, visible: true, present: false };
      }
      return { ...base, action: 'model-disabled', pending: true, generatedBy: old.generatedBy, visible: true, present: false };
    }
    if (modelEnabled) {
      if (budget.left > 0) {
        budget.left -= 1;
        return { ...base, action: 'create', generatedBy: 'model', model: config.model, needsGeneration: true, modelCallsPlanned: 1, visible: true, present: true, overwrite: existing.exists, conflictExisting: existing.exists };
      }
      return { ...base, action: 'deferred', generatedBy: 'model', visible: false, present: false };
    }
    return { ...base, action: 'model-disabled', pending: true, generatedBy: 'model', visible: false, present: false };
  }

  // 派生布局：未受管的同名既有文件不覆盖
  if (existing.exists && old === null && !overwriteUserModified) {
    return { ...base, action: 'skip-user-modified', conflictExisting: true, visible: false, present: false };
  }
  const depsSame =
    old !== null &&
    existing.exists &&
    existing.sha256 === old.contentHash &&
    old.generatedBy === 'model' &&
    old.model === config.model &&
    old.templateVersion === NARRATIVE_TEMPLATE_VERSION &&
    old.title === spec.title &&
    old.sourceSetDigest === spec.sourceSetDigest &&
    oldManifest?.generator?.promptVersion === promptVersion &&
    !structuralRoot;
  if (mode !== 'full' && depsSame && !pending) {
    return { ...base, action: 'unchanged', generatedBy: 'model', visible: true, present: true };
  }
  if (budget.left > 0) {
    budget.left -= 1;
    return {
      ...base,
      action: old !== null ? 'update' : 'create',
      generatedBy: 'model',
      model: config.model,
      overwrite: existing.exists && (modifiedFromOld || (old === null && overwriteUserModified)),
      conflictExisting: existing.exists && old === null,
      needsGeneration: true,
      modelCallsPlanned: 1,
      visible: true,
      present: true,
    };
  }
  return { ...base, action: 'deferred', generatedBy: 'model', visible: old !== null, present: existing.exists };
}

function decideMetadataPage(input) {
  const { markdown, factsDigest, existing, old, mode, overwriteUserModified, origin, catalogInfo } = input;
  const metaSpec = {
    id: METADATA_ID,
    file: REPOWIKI_META_FILE,
    title: 'RepoWiki 元数据',
    kind: 'artifact',
    generatedBy: origin === 'imported' ? 'imported' : 'static',
    model: null,
    templateVersion: 1,
    markdown,
    sources: [],
    sourceSetDigest: null,
    factsDigest,
  };
  const expectedOldHash = existing.exists ? (existing.sha256 ?? null) : null;
  if (existing.exists && old === null) {
    const newHash = hashContent(markdown);
    if (existing.sha256 === newHash && catalogInfo?.exported && catalogInfo.dir === input.outputDir) {
      return {
        ...metaSpec,
        action: 'unchanged',
        adopt: true,
        adoptHash: newHash,
        adoptBytes: utf8Bytes(markdown),
        adoptGeneratedBy: metaSpec.generatedBy,
        overwrite: false,
        conflictExisting: false,
        expectedOldHash,
        needsGeneration: false,
        visible: true,
        present: true,
        filePresentBefore: true,
      };
    }
    if (catalogInfo?.exported === true && catalogInfo.dir === input.outputDir && existing.sha256 === hashContent(catalogInfo.text)) {
      return {
        ...metaSpec,
        action: 'create',
        overwrite: true,
        conflictExisting: false,
        expectedOldHash,
        needsGeneration: true,
        visible: true,
        present: true,
        filePresentBefore: true,
      };
    }
  }
  const d = decideStaticPage(metaSpec, { old, existing, mode, overwriteUserModified });
  return {
    ...d,
    present: existing.exists || d.action === 'create' || d.action === 'update' || d.action === 'unchanged',
    filePresentBefore: existing.exists,
  };
}

function metadataSpecsFromPages(topicPages) {
  return topicPages.map((p) => ({
    id: p.id,
    catalogId: p.catalogId,
    title: p.title,
    description: p.description,
    parentId: p.parentId,
    depth: p.depth,
    order: p.order,
    sourcePaths: p.sourcePaths,
    sources: p.sources,
    present: p.present === true,
    action: p.action,
    kind: p.kind,
  }));
}

function metadataMarkdown(opts) {
  const { projectName, topicPages, old, nowIso, origin, catalogInfo, outputDir, gitBranch } = opts;
  const native = outputDir === DEFAULT_OUTPUT_DIR;
  if (native && origin === 'imported' && old === null && catalogInfo?.exported && catalogInfo.dir === outputDir) {
    return catalogInfo.text;
  }
  return renderRepoWikiMetadata({
    specs: metadataSpecsFromPages(topicPages),
    existingRaw: catalogInfo?.raw ?? null,
    existingText: catalogInfo?.text ?? null,
    origin,
    nowIso,
    projectName,
    native,
    gitBranch,
  });
}

function buildMetadataPage(opts) {
  const { existing, old, mode, overwriteUserModified, origin, catalogInfo, factsDigest } = opts;
  return decideMetadataPage({ markdown: metadataMarkdown(opts), factsDigest, existing, old, mode, overwriteUserModified, origin, catalogInfo, outputDir: opts.outputDir });
}

/** 模型生成完成后（可能有失败页）重新渲染并判定 RepoWiki 元数据页。 */
export function recomputeRepoWikiMetadataPage(plan, opts = {}) {
  const rw = plan?.repoWiki;
  if (!rw) return null;
  const idx = plan.pages.findIndex((p) => p.file === REPOWIKI_META_FILE);
  if (idx === -1) return null;
  const topicPages = plan.pages.filter((p) => p.kind !== 'artifact');
  const nowIso = typeof opts.nowIso === 'string' ? opts.nowIso : rw.nowIso;
  const markdown = metadataMarkdown({ ...rw, topicPages, old: rw.metadataOld, nowIso, outputDir: plan.outputDir });
  const rebuilt = decideMetadataPage({
    markdown,
    factsDigest: rw.factsDigest,
    existing: rw.metadataExisting,
    old: rw.metadataOld,
    mode: rw.mode,
    overwriteUserModified: rw.overwriteUserModified,
    origin: rw.origin,
    catalogInfo: rw.catalogInfo,
    outputDir: plan.outputDir,
  });
  plan.pages[idx] = rebuilt;
  return rebuilt;
}

function buildRepoWikiPlan(opts) {
  const {
    snapshot, facts, factsDigest, config, mode, overwriteUserModified, nowIso,
    projectName, catalogInfo, structuralChange, gitBranch,
  } = opts;
  const manifestResult = opts.manifestResult ?? { status: 'missing', manifest: null };
  const oldManifest = manifestResult.status === 'ok' ? manifestResult.manifest : null;
  const manifestValid = oldManifest !== null;
  const scanComplete = !snapshot.truncated && !snapshot.treeTruncated && !snapshot.skipped?.some((f) => f.reason === 'read-error');
  const modelEnabled = config.model !== '';
  if (manifestValid && !scanComplete) {
    return {
      pages: [], deletions: [], summary: summarizePlan([], 0), outputDir: config.outputDir,
      mode, modelEnabled, oldManifest, manifestValid, manifestStatus: manifestResult.status,
      preserveUnplanned: true, repoWiki: { origin: catalogInfo?.source === 'imported' ? 'imported' : 'derived' },
    };
  }
  const outputs = opts.existingOutputs instanceof Map
    ? opts.existingOutputs
    : new Map(Object.entries(opts.existingOutputs ?? {}));
  const existingOf = (file) => {
    const found = outputs.get(file);
    return found && typeof found === 'object' ? found : { exists: false, sha256: null, bytes: 0 };
  };
  const oldById = new Map((oldManifest?.pages ?? []).map((p) => [p.id, p]));
  const oldFor = (id, file) => {
    const old = oldById.get(id);
    return old !== undefined && old.file === file ? old : null;
  };
  const specsInfo = buildRepoWikiSpecs({ snapshot, facts, factsDigest, config, catalogInfo, projectName, oldManifest });
  const origin = specsInfo.origin;
  const adoptNative = config.outputDir === DEFAULT_OUTPUT_DIR && origin === 'imported' &&
    catalogInfo?.exported && catalogInfo.dir === config.outputDir && !oldById.has(METADATA_ID);
  const budget = { left: config.maxModelPagesPerRun };
  const topicPages = [];
  for (const spec of specsInfo.specs) {
    const existing = existingOf(spec.file);
    const old = oldFor(spec.id, spec.file);
    let decided;
    if (spec.preserved) {
      decided = {
        ...spec,
        action: 'model-disabled',
        overwrite: false,
        conflictExisting: false,
        expectedOldHash: existing.exists ? (existing.sha256 ?? null) : null,
        needsGeneration: false,
        visible: true,
        present: existing.exists,
        filePresentBefore: existing.exists,
      };
    } else {
      decided = decideRepoWikiPage(spec, {
        old,
        existing,
        mode,
        overwriteUserModified,
        modelEnabled: modelEnabled && !adoptNative,
        origin,
        config,
        oldManifest,
        budget,
        promptVersion: PROMPT_VERSION,
        structuralChange: structuralChange === true,
      });
    }
    decided.filePresentBefore = existing.exists;
    topicPages.push(decided);
  }

  const metaExisting = existingOf(REPOWIKI_META_FILE);
  const metaOld = oldFor(METADATA_ID, REPOWIKI_META_FILE);
  const metadataPage = buildMetadataPage({
    projectName: projectName ?? facts.projectName,
    topicPages,
    existing: metaExisting,
    old: metaOld,
    mode,
    overwriteUserModified,
    nowIso,
    origin,
    catalogInfo: catalogInfo ?? null,
    outputDir: config.outputDir,
    gitBranch,
    factsDigest,
  });
  const pages = [...topicPages, metadataPage];

  const deletions = [];
  if (manifestValid) {
    const plannedFiles = new Set(pages.map((p) => p.file));
    for (const old of oldManifest.pages) {
      if (plannedFiles.has(old.file)) {
        const samePage = pages.some((p) => p.id === old.id && p.file === old.file);
        if (samePage) continue;
        // 同一路径被新的主题 id 接管时不做删除，旧条目由 manifest 草稿替换
        continue;
      }
      const replacement = pages.find((p) => p.id === old.id);
      if (scanComplete && (!replacement || ['create', 'update'].includes(replacement.action))) {
        deletions.push({ id: old.id, file: old.file, entry: old });
      }
    }
  }

  const summary = summarizePlan(pages, deletions.length);
  return {
    pages,
    deletions,
    summary,
    outputDir: config.outputDir,
    mode,
    modelEnabled,
    oldManifest,
    manifestValid,
    manifestStatus: manifestResult.status,
    preserveUnplanned: !scanComplete,
    repoWiki: {
      origin,
      catalogInfo: catalogInfo ?? null,
      projectName: projectName ?? facts.projectName,
      gitBranch,
      nowIso,
      factsDigest,
      metadataExisting: metaExisting,
      metadataOld: metaOld,
      mode,
      overwriteUserModified,
    },
  };
}

/**
 * 生成页计划。existingOutputs: Map<file, { exists, sha256, bytes }>。
 */
export function buildPagePlan(opts) {
  if (opts?.config?.repoWikiLayout === true) return buildRepoWikiPlan(opts);
  const {
    snapshot,
    facts,
    factsDigest,
    config,
    mode = 'incremental',
    overwriteUserModified = false,
    nowIso,
    projectName,
  } = opts;
  const manifestResult = opts.manifestResult ?? { status: 'missing', manifest: null };
  const oldManifest = manifestResult.status === 'ok' ? manifestResult.manifest : null;
  const manifestValid = oldManifest !== null;
  const oldPages = oldManifest?.pages ?? [];
  const oldById = new Map(oldPages.map((p) => [p.id, p]));
  const modelEnabled = config.model !== '';
  const outputs = opts.existingOutputs instanceof Map
    ? opts.existingOutputs
    : new Map(Object.entries(opts.existingOutputs ?? {}));
  const existingOf = (file) => {
    const found = outputs.get(file);
    return found && typeof found === 'object' ? found : { exists: false, sha256: null };
  };
  const oldFor = (id, file) => {
    const old = oldById.get(id);
    return old !== undefined && old.file === file ? old : null;
  };

  // 1) 事实层（不含 index；index 在可见页确定后再渲染）
  const rendered = renderFactPages({
    snapshot,
    facts,
    factsDigest,
    projectName: projectName ?? facts.projectName,
    maxPageBytes: config.maxPageBytes,
  });
  const renderedById = new Map(rendered.map((p) => [p.id, p]));
  const staticPages = [];
  for (const id of FACT_PAGES_ORDER) {
    if (id === 'index') continue;
    const r = renderedById.get(id);
    if (r === undefined) continue;
    const spec = {
      id: r.id,
      file: r.file,
      title: r.title,
      kind: 'fact',
      generatedBy: 'static',
      model: null,
      templateVersion: r.templateVersion,
      markdown: r.markdown,
      sources: r.sources,
      sourceSetDigest: r.sourceSetDigest,
      factsDigest: r.factsDigest,
      excerptPaths: [],
    };
    staticPages.push(decideStaticPage(spec, { old: oldFor(spec.id, spec.file), existing: existingOf(spec.file), mode, overwriteUserModified }));
  }

  // 2) 叙述层
  const narrativePages = [];
  if (modelEnabled) {
    const specs = buildNarrativeSpecs({ snapshot, facts, factsDigest, config });
    let budgetLeft = config.maxModelPagesPerRun;
    for (const spec of specs) {
      const page = { ...spec, model: config.model, modelCallsPlanned: 0 };
      const old = oldFor(page.id, page.file);
      const existing = existingOf(page.file);
      const expectedOldHash = existing.exists ? (existing.sha256 ?? null) : null;
      const modified = existing.exists && (old === null || existing.sha256 !== old.contentHash);
      const conflictExisting = old === null && existing.exists;
      if (existing.exists && modified && !overwriteUserModified) {
        narrativePages.push({
          ...page,
          action: 'skip-user-modified',
          overwrite: false,
          conflictExisting,
          expectedOldHash,
          needsGeneration: false,
          visible: old !== null,
        });
        continue;
      }
      const depsSame =
        old !== null &&
        existing.exists &&
        existing.sha256 === old.contentHash &&
        old.generatedBy === 'model' &&
        old.model === config.model &&
        old.templateVersion === NARRATIVE_TEMPLATE_VERSION &&
        old.title === page.title &&
        old.factsDigest === factsDigest &&
        old.sourceSetDigest === page.sourceSetDigest &&
        oldManifest?.generator?.promptVersion === PROMPT_VERSION;
      if (mode !== 'full' && depsSame) {
        narrativePages.push({
          ...page,
          action: 'unchanged',
          overwrite: false,
          conflictExisting: false,
          expectedOldHash,
          needsGeneration: false,
          visible: true,
        });
        continue;
      }
      if (budgetLeft > 0) {
        budgetLeft -= 1;
        narrativePages.push({
          ...page,
          action: old !== null ? 'update' : 'create',
          overwrite: existing.exists && modified,
          conflictExisting: existing.exists && conflictExisting,
          expectedOldHash,
          needsGeneration: true,
          visible: true,
          modelCallsPlanned: 1,
        });
      } else {
        narrativePages.push({
          ...page,
          action: 'deferred',
          overwrite: false,
          conflictExisting,
          expectedOldHash,
          needsGeneration: false,
          visible: old !== null,
        });
      }
    }
  } else {
    const rank = (id) => (id === 'architecture' ? 0 : id.startsWith('module:') ? 1 : id.startsWith('flow:') ? 2 : id === 'glossary' ? 3 : 4);
    const preserved = oldPages
      .filter((p) => p.kind === 'narrative')
      .sort((a, b) => rank(a.id) - rank(b.id) || compareStrings(a.id, b.id));
    for (const old of preserved) {
      const existing = existingOf(old.file);
      narrativePages.push({
        id: old.id,
        file: old.file,
        title: old.title,
        kind: 'narrative',
        generatedBy: 'model',
        model: old.model,
        templateVersion: old.templateVersion,
        sources: old.sources,
        sourceSetDigest: old.sourceSetDigest,
        factsDigest: old.factsDigest,
        excerptPaths: [],
        markdown: null,
        action: 'model-disabled',
        overwrite: false,
        conflictExisting: false,
        expectedOldHash: existing.exists ? (existing.sha256 ?? null) : null,
        needsGeneration: false,
        visible: true,
      });
    }
  }

  // 3) index（导航页随可见页集合变化）
  const visibleForIndex = [
    ...staticPages.filter((p) => p.visible !== false).map((p) => ({ id: p.id, file: p.file, title: p.title, kind: 'fact' })),
    ...narrativePages.filter((p) => p.visible).map((p) => ({ id: p.id, file: p.file, title: p.title, kind: 'narrative' })),
  ];
  const indexMarkdown = renderIndexPage({
    projectName: projectName ?? facts.projectName,
    pages: visibleForIndex,
  });
  const indexSpec = {
    id: 'index',
    file: 'index.md',
    title: 'Wiki 导航',
    kind: 'fact',
    generatedBy: 'static',
    model: null,
    templateVersion: FACT_TEMPLATE_VERSION,
    markdown: indexMarkdown,
    sources: [],
    sourceSetDigest: null,
    factsDigest,
    excerptPaths: [],
  };
  const indexPage = decideStaticPage(indexSpec, {
    old: oldFor('index', 'index.md'),
    existing: existingOf('index.md'),
    mode,
    overwriteUserModified,
  });

  const pages = [indexPage, ...staticPages, ...narrativePages];

  // 4) 过期旧受管页（模块移除等）：仅基于合法清单，且文件不在新计划内
  const deletions = [];
  if (manifestValid) {
    const plannedFiles = new Set(pages.map((p) => p.file));
    for (const old of oldPages) {
      if (plannedFiles.has(old.file)) continue;
      const current = pages.find((p) => p.id === old.id);
      if (current !== undefined && current.file === old.file) continue;
      deletions.push({ id: old.id, file: old.file, entry: old });
    }
  }

  const summary = summarizePlan(pages, deletions.length);
  return {
    pages,
    deletions,
    summary,
    outputDir: config.outputDir,
    mode,
    modelEnabled,
    oldManifest,
    manifestValid,
    manifestStatus: manifestResult.status,
  };
}

function decideStaticPage(spec, ctx) {
  const { old, existing, mode, overwriteUserModified } = ctx;
  const expectedOldHash = existing.exists ? (existing.sha256 ?? null) : null;
  const modified = existing.exists && (old === null || existing.sha256 !== old.contentHash);
  const conflictExisting = old === null && existing.exists;
  if (existing.exists && modified && !overwriteUserModified) {
    return {
      ...spec,
      action: 'skip-user-modified',
      overwrite: false,
      conflictExisting,
      expectedOldHash,
      needsGeneration: false,
      visible: old !== null,
    };
  }
  const newHash = hashContent(spec.markdown);
  const same =
    mode !== 'full' &&
    old !== null &&
    existing.exists &&
    existing.sha256 === old.contentHash &&
    newHash === old.contentHash &&
    old.generatedBy === spec.generatedBy &&
    old.templateVersion === spec.templateVersion;
  if (same) {
    return {
      ...spec,
      action: 'unchanged',
      overwrite: false,
      conflictExisting: false,
      expectedOldHash,
      needsGeneration: false,
      visible: true,
    };
  }
  return {
    ...spec,
    action: old !== null ? 'update' : 'create',
    overwrite: existing.exists && modified,
    conflictExisting: existing.exists && conflictExisting,
    expectedOldHash,
    needsGeneration: true,
    visible: true,
  };
}

export function summarizePlan(pages, deleted = 0) {
  const summary = {
    create: 0,
    update: 0,
    unchanged: 0,
    skipUserModified: 0,
    failed: 0,
    deferred: 0,
    modelDisabled: 0,
    delete: deleted,
  };
  for (const page of pages) {
    switch (page.action) {
      case 'create': summary.create += 1; break;
      case 'update': summary.update += 1; break;
      case 'unchanged': summary.unchanged += 1; break;
      case 'skip-user-modified': summary.skipUserModified += 1; break;
      case 'failed': summary.failed += 1; break;
      case 'deferred': summary.deferred += 1; break;
      case 'model-disabled': summary.modelDisabled += 1; break;
      default: break;
    }
  }
  return summary;
}

/**
 * 根据最终页计划与生成结果构建 manifest 草稿（apply 再写 lastAppliedAt/lastModel 并落盘）。
 */
export function buildManifestDraft(plan, opts = {}) {
  const oldManifest = opts.oldManifest ?? plan.oldManifest ?? null;
  const oldById = new Map((oldManifest?.pages ?? []).map((p) => [p.id, p]));
  const nowIso = typeof opts.nowIso === 'string' ? opts.nowIso : new Date().toISOString();
  const pluginVersion = typeof opts.pluginVersion === 'string' ? opts.pluginVersion : PLUGIN_VERSION;
  const templateVersion = Number.isInteger(opts.templateVersion) ? opts.templateVersion : FACT_TEMPLATE_VERSION;
  const promptVersion = Number.isInteger(opts.promptVersion) ? opts.promptVersion : PROMPT_VERSION;
  const entries = [];
  const layoutFields = (page, oldSameFile) => ({
    ...(typeof page.parentId === 'string' && page.parentId !== '' ? { parentId: page.parentId } : (page.parentId === undefined && oldSameFile?.parentId ? { parentId: oldSameFile.parentId } : {})),
    ...(Number.isInteger(page.depth) && page.depth >= 0 && page.depth <= 6 ? { depth: page.depth } : (Number.isInteger(oldSameFile?.depth) ? { depth: oldSameFile.depth } : {})),
    ...(Number.isInteger(page.order) && page.order >= 0 && page.order < 200 ? { order: page.order } : (Number.isInteger(oldSameFile?.order) ? { order: oldSameFile.order } : {})),
  });
  for (const page of plan.pages) {
    const old = oldById.get(page.id);
    const oldSameFile = old !== undefined && old.file === page.file ? old : null;
    if ((page.action === 'create' || page.action === 'update') && typeof page.markdown === 'string' && page.action !== 'failed') {
      const markdown = page.markdown;
      entries.push(createPageEntry({
        id: page.id,
        file: page.file,
        title: page.title,
        kind: page.kind,
        generatedBy: page.generatedBy,
        model: page.generatedBy === 'model' ? (page.model ?? opts.model ?? null) : null,
        templateVersion: page.templateVersion,
        generatedAt: nowIso,
        contentHash: hashContent(markdown),
        bytes: utf8Bytes(markdown),
        sources: normalizeSources(page.sources ?? []),
        sourceSetDigest: page.sourceSetDigest ?? null,
        factsDigest: page.factsDigest ?? null,
        ...layoutFields(page, oldSameFile),
      }));
    } else if (page.action === 'unchanged' && oldSameFile !== null) {
      entries.push(createPageEntry({
        id: oldSameFile.id,
        file: oldSameFile.file,
        title: page.title,
        kind: oldSameFile.kind,
        generatedBy: oldSameFile.generatedBy,
        model: oldSameFile.model,
        templateVersion: page.templateVersion ?? oldSameFile.templateVersion,
        generatedAt: oldSameFile.generatedAt,
        contentHash: oldSameFile.contentHash,
        bytes: oldSameFile.bytes,
        sources: oldSameFile.sources,
        sourceSetDigest: oldSameFile.sourceSetDigest,
        factsDigest: oldSameFile.factsDigest,
        ...layoutFields(page, oldSameFile),
      }));
    } else if (page.action === 'unchanged' && page.adopt === true) {
      const adoptHash = typeof page.adoptHash === 'string' ? page.adoptHash : null;
      if (adoptHash !== null) {
        entries.push(createPageEntry({
          id: page.id,
          file: page.file,
          title: page.title,
          kind: page.kind,
          generatedBy: page.adoptGeneratedBy ?? (page.kind === 'artifact' ? 'static' : 'imported'),
          model: null,
          templateVersion: page.templateVersion ?? 1,
          generatedAt: nowIso,
          contentHash: adoptHash,
          bytes: typeof page.adoptBytes === 'number' ? page.adoptBytes : 0,
          sources: normalizeSources(page.sources ?? []),
          sourceSetDigest: page.sourceSetDigest ?? null,
          factsDigest: page.factsDigest ?? null,
          ...layoutFields(page, oldSameFile),
        }));
      }
    } else if (old !== undefined) {
      // skip-user-modified / deferred / model-disabled / failed / 缺 markdown：保留旧条目
      entries.push(createPageEntry(old));
    }
  }
  if (plan.preserveUnplanned) {
    for (const old of oldManifest?.pages ?? []) {
      if (!entries.some((p) => p.id === old.id || p.file === old.file)) entries.push(old);
    }
  }
  entries.sort((a, b) => compareStrings(a.id, b.id));
  return normalizeManifest({
    schemaVersion: 1,
    generator: {
      pluginId: PLUGIN_ID,
      pluginVersion,
      templateVersion,
      promptVersion,
    },
    lastAppliedAt: oldManifest?.lastAppliedAt ?? null,
    lastModel: oldManifest?.lastModel ?? null,
    appliedPreview: oldManifest?.appliedPreview,
    incompleteApply: oldManifest?.incompleteApply,
    pages: entries,
    pendingPages: [
      ...(plan.preserveUnplanned ? (oldManifest?.pendingPages ?? []).filter((id) => !plan.pages.some((p) => p.id === id)) : []),
      ...plan.pages.filter((page) => page.action === 'deferred' || page.action === 'failed' ||
        (page.action === 'model-disabled' && (page.pending === true || oldManifest?.pendingPages?.includes(page.id)))).map((page) => page.id),
    ],
  });
}

export function manifestDraftsEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

export { canonicalJson, sha256Hex };
