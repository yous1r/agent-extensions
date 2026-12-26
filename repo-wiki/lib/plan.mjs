/**
 * repo-wiki 页计划与增量判定（纯逻辑，无 IO）：
 * - 候选页：静态事实层（index/overview/tech-stack/structure/onboarding/files）+ 模型叙述层
 *   （architecture/modules/flows/glossary；模型留空时仅保留既有叙述页并标 model-disabled）；
 * - 增量：按 manifest 内容哈希/依赖指纹/模板与提示词版本/模型判定 create/update/unchanged/
 *   skip-user-modified/deferred/model-disabled，尊重手改与既有非受管同名文件；
 * - 叙述页受 maxModelPagesPerRun 预算约束，超出的标记 deferred；
 * - 生成 manifest 草稿（由 apply 阶段最终落盘）。
 */
import {
  MAX_FLOW_PAGES,
  MAX_MODULE_PAGES,
  RepoWikiError,
  flowFilePath,
  joinPosix,
  moduleFilePath,
  shortHash,
  slugify,
} from './paths.mjs';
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
  canonicalJson,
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

function selectExcerptPaths(paths, max = 6) {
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
    });
  }
  return out.sort((a, b) => compareStrings(a.file, b.file));
}

function narrativeSpec({ id, file, title, kind = 'narrative', snapshot, factsDigest, sourcePaths, excerptPaths }) {
  const refs = fullSourceRefs(snapshot, sourcePaths);
  return {
    id,
    file,
    title,
    kind,
    generatedBy: 'model',
    model: null,
    templateVersion: NARRATIVE_TEMPLATE_VERSION,
    sources: buildSourceRefs(snapshot, sourcePaths),
    sourceSetDigest: computeSourceSetDigest(refs),
    factsDigest,
    excerptPaths: excerptPaths ?? selectExcerptPaths(sourcePaths, 6),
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
    specs.push(narrativeSpec({
      id: m.id,
      file: m.file,
      title: m.title,
      snapshot,
      factsDigest,
      sourcePaths: m.paths,
      excerptPaths: m.excerptPaths,
    }));
  }
  for (const f of flows) {
    specs.push(narrativeSpec({
      id: f.id,
      file: f.file,
      title: f.title,
      snapshot,
      factsDigest,
      sourcePaths: [f.sourcePath],
      excerptPaths: [f.sourcePath],
    }));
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

export function collectCandidateFiles(opts) {
  const { snapshot, facts, config, manifestResult, projectName } = opts;
  const files = new Set(['index.md', 'overview.md', 'tech-stack.md', 'structure.md', 'onboarding.md', 'files.md']);
  const modelEnabled = typeof config?.model === 'string' && config.model.trim() !== '';
  if (modelEnabled) {
    const factsDigest = opts.factsDigest ?? '';
    const specs = buildNarrativeSpecs({ snapshot, facts, factsDigest, config });
    for (const s of specs) files.add(s.file);
  }
  if (manifestResult?.status === 'ok') {
    for (const page of manifestResult.manifest.pages) files.add(page.file);
  }
  void projectName;
  return [...files].sort(compareStrings);
}

/**
 * 生成页计划。existingOutputs: Map<file, { exists, sha256 }>。
 */
export function buildPagePlan(opts) {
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
    old.generatedBy === 'static' &&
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
  const pluginVersion = typeof opts.pluginVersion === 'string' ? opts.pluginVersion : '0.1.0';
  const templateVersion = Number.isInteger(opts.templateVersion) ? opts.templateVersion : FACT_TEMPLATE_VERSION;
  const promptVersion = Number.isInteger(opts.promptVersion) ? opts.promptVersion : PROMPT_VERSION;
  const entries = [];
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
        sources: page.sources !== undefined ? normalizeSources(page.sources) : oldSameFile.sources,
        sourceSetDigest: page.sourceSetDigest ?? oldSameFile.sourceSetDigest,
        factsDigest: page.factsDigest ?? oldSameFile.factsDigest,
      }));
    } else if (oldSameFile !== null) {
      // skip-user-modified / deferred / model-disabled / failed / 缺 markdown：保留旧条目
      entries.push(createPageEntry(oldSameFile));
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
    pages: entries,
  });
}

export function manifestDraftsEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

export { canonicalJson, sha256Hex };
