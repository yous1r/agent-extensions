/**
 * repo-wiki 服务插件处理器装配：
 * - queries.status：只读过期/新鲜度检测（不调用模型、不写仓库）
 * - jobs.generate：扫描 + 静态事实层 + 可选模型叙述层 → 暂存预览（不写项目文件）
 * - jobs.apply：读取暂存预览与 manifest 草稿，哈希守卫下逐页原子写、更新 manifest、保存扫描快照
 *
 * 插件只经宿主注入的 jobCtx/project 与宿主服务（complete/pii）工作，不接触 Provider 凭据。
 */
import { PLUGIN_VERSION, resolveConfig } from './config.mjs';
import { filterTreeEntries, isBinaryExtension, scanProject, shouldTrackPath } from './scan.mjs';
import { computeFactsDigest, extractFacts, renderIndexPage } from './facts.mjs';
import {
  MANIFEST_MAX_BYTES,
  hashContent,
  normalizeManifest,
  parseManifest,
  serializeManifest,
} from './manifest.mjs';
import {
  buildManifestDraft,
  buildPagePlan,
  collectCandidateFiles,
  manifestDraftsEqual,
  recomputeRepoWikiMetadataPage,
  selectExcerptPaths,
  summarizePlan,
} from './plan.mjs';
import {
  generateNarrativePage,
  loadExcerpts,
  mergeUsage,
} from './generate.mjs';
import { DEFAULT_OUTPUT_DIR, MAX_SOURCE_READ_BYTES, REPOWIKI_META_FILE, RepoWikiError, assertSafeManagedFile, joinPosix, normalizeRelPath } from './paths.mjs';
import { readTopicCatalog } from './repowiki.mjs';
import { canonicalJson, isRecord, utf8Bytes } from './util.mjs';

const APPLY_PAGE_MAX_BYTES = 512 * 1024;
const STATUS_READ_BUDGET_BYTES = 2 * 1024 * 1024;
const STATUS_READ_BUDGET_PAGES = 16;
const PREVIEW_BASELINE_MAX_BYTES = 384 * 1024;
const HEX_HASH = /^[a-f0-9]{64}$/;
export const NATIVE_MANIFEST_STATE_KEY = 'repowiki-manifest';

function sourceEntries(entries) {
  return entries.map((e) => [e.path, e.type, e.type === 'file' ? e.size ?? null : null, e.type === 'file' ? e.mtimeMs ?? null : null]);
}

async function gitSourcePaths(project, outputDir, signal) {
  try {
    const git = await project.gitState?.({ signal });
    const paths = new Set();
    for (const raw of git?.changedPaths ?? []) {
      try {
        const path = normalizeRelPath(raw);
        if (shouldTrackPath(path, outputDir)) paths.add(path);
      } catch { /* ignore paths outside the scan */ }
    }
    return { paths: [...paths].sort(), truncated: git?.truncated === true, branch: git?.branch };
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    return { paths: [], truncated: false };
  }
}

function errorCodeOf(err) {
  return err && typeof err === 'object' && typeof err.code === 'string' ? err.code : 'GENERATE_FAILED';
}

function shortMessage(err) {
  const msg = err instanceof Error ? err.message : String(err);
  const clean = msg.replace(/\s+/g, ' ').trim().slice(0, 200);
  return clean || '操作失败';
}

function isAbortError(err, signal) {
  if (signal?.aborted) return true;
  const code = errorCodeOf(err);
  return code === 'MODEL_ABORTED' || code === 'ABORTED' || err?.name === 'AbortError';
}

function projectNameOf(projectPath) {
  const parts = String(projectPath ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

async function readFileManifest(project, outputDir, signal) {
  const rel = joinPosix(outputDir, 'manifest.json');
  let res;
  try {
    res = await project.readText(rel, { maxBytes: MANIFEST_MAX_BYTES, signal });
  } catch (err) {
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '操作已取消');
    const code = errorCodeOf(err);
    if (code === 'PLUGIN_PROJECT_NOT_FOUND') return { status: 'missing', manifest: null };
    if (code === 'PLUGIN_PROJECT_TOO_LARGE' || code === 'PLUGIN_BINARY_FILE') {
      return { status: 'corrupt', manifest: null, error: `manifest 无法读取：${shortMessage(err)}` };
    }
    throw err;
  }
  const parsed = parseManifest(res.text);
  const owned = parsed.status === 'ok' && JSON.parse(res.text).generator?.pluginId === 'repo-wiki';
  return { ...parsed, fingerprint: hashContent(res.text), owned };
}

async function readManifest(project, outputDir, signal) {
  if (outputDir !== DEFAULT_OUTPUT_DIR) return readFileManifest(project, outputDir, signal);
  const stored = await project.state.get(NATIVE_MANIFEST_STATE_KEY);
  if (stored === null || stored === undefined) {
    const legacy = await readFileManifest(project, outputDir, signal);
    if (legacy.status === 'ok' && !legacy.owned) return { status: 'missing', manifest: null };
    return { ...legacy, legacyHash: legacy.owned ? legacy.fingerprint : null, migrateLegacy: legacy.owned === true };
  }
  if (!isRecord(stored) || stored.schemaVersion !== 1 || typeof stored.text !== 'string') {
    return { status: 'corrupt', manifest: null, error: '宿主 Wiki 受管清单无效' };
  }
  const legacyHash = typeof stored.legacyHash === 'string' && HEX_HASH.test(stored.legacyHash) ? stored.legacyHash : null;
  let legacy = null;
  try {
    if (legacyHash) legacy = await readFileManifest(project, outputDir, signal);
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    // Once migrated, an unreadable legacy copy must not block the authoritative state.
  }
  return {
    ...parseManifest(stored.text), fingerprint: hashContent(stored.text), legacyHash,
    migrateLegacy: legacy?.owned === true && legacy.fingerprint === legacyHash,
  };
}

async function readProjectTopicCatalog(project, outputDir, signal, manifest = null) {
  return readTopicCatalog(project, outputDir, signal, manifest, async () => {
    const stored = await project.state.get(NATIVE_MANIFEST_STATE_KEY);
    return stored?.schemaVersion === 1 && typeof stored.text === 'string' ? parseManifest(stored.text).manifest : null;
  });
}

async function persistManifest(project, outputDir, text, legacyHash, signal) {
  if (signal?.aborted) throw new RepoWikiError('ABORTED', '应用已取消');
  if (outputDir === DEFAULT_OUTPUT_DIR) {
    await project.state.set(NATIVE_MANIFEST_STATE_KEY, { schemaVersion: 1, text, legacyHash: legacyHash ?? null });
    return;
  }
  await project.writeText(joinPosix(outputDir, 'manifest.json'), text, { scopeDir: outputDir, maxBytes: MANIFEST_MAX_BYTES, signal });
}

async function readExistingOutputs(project, outputDir, files, signal) {
  const out = new Map();
  for (const file of files ?? []) {
    if (signal?.aborted) throw new RepoWikiError('ABORTED', '生成已取消');
    const rel = joinPosix(outputDir, file);
    try {
      const res = await project.readText(rel, { maxBytes: APPLY_PAGE_MAX_BYTES, signal });
      out.set(file, {
        exists: true,
        sha256: typeof res.sha256 === 'string' && /^[a-f0-9]{64}$/.test(res.sha256)
          ? res.sha256
          : hashContent(res.text ?? ''),
        bytes: typeof res.bytes === 'number' ? res.bytes : utf8Bytes(res.text ?? ''),
      });
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '生成已取消');
      const code = errorCodeOf(err);
      if (code === 'PLUGIN_PROJECT_NOT_FOUND') {
        out.set(file, { exists: false, sha256: null });
        continue;
      }
      if (code === 'PLUGIN_PROJECT_TOO_LARGE' || code === 'PLUGIN_BINARY_FILE') {
        out.set(file, { exists: true, sha256: null, error: code });
        continue;
      }
      throw err;
    }
  }
  return out;
}

/**
 * generate 作业主流程：扫描 → 事实 → 计划 → 模型生成 → 暂存（不写项目文件、不调 apply）。
 */
export async function runGenerate(jobCtx, services) {
  const config = resolveConfig(jobCtx.config);
  const outputDir = config.outputDir;
  const project = jobCtx.project;
  const signal = jobCtx.signal;
  const projectName = projectNameOf(project.projectPath || jobCtx.projectPath);
  const params = isRecord(jobCtx.params) ? jobCtx.params : {};
  const mode = params.mode === 'full' ? 'full' : 'incremental';
  const overwriteUserModified = params.overwriteUserModified === true;
  const nowIso = new Date().toISOString();
  const warnings = [];

  jobCtx.progress({ phase: 'scanning', done: 0, total: 0 });
  const git = await gitSourcePaths(project, outputDir, signal);
  const snapshot = await scanProject(project, {
    maxFiles: config.scanMaxFiles,
    outputDir,
    signal,
    onProgress: (p) => jobCtx.progress({ phase: 'scanning', done: p.done, total: p.total }),
  });
  const scannedHashes = new Map(snapshot.files.map((f) => [f.path, f.sha256]));
  let baseline = {
    outputDir,
    entries: sourceEntries(snapshot.entries),
    treeTruncated: snapshot.truncated || git.truncated || snapshot.skipped.some((f) => f.reason === 'read-error'),
    git: git.paths.map((path) => [path, scannedHashes.get(path) ?? null]),
  };
  if (utf8Bytes(JSON.stringify(baseline)) > PREVIEW_BASELINE_MAX_BYTES) {
    baseline = { outputDir, entries: [], treeTruncated: true, git: [] };
    warnings.push('snapshot-budget');
  }
  jobCtx.progress({ phase: 'facts' });
  const facts = extractFacts(snapshot, { projectName });
  const factsDigest = computeFactsDigest(facts);

  jobCtx.progress({ phase: 'planning' });
  const manifestResult = await readManifest(project, outputDir, signal);
  if (manifestResult.status === 'corrupt' || manifestResult.status === 'unsupported') {
    warnings.push(`manifest-${manifestResult.status}`);
  }
  const catalogInfo = config.repoWikiLayout === true
    ? await readProjectTopicCatalog(project, outputDir, signal, manifestResult.manifest)
    : null;
  if (catalogInfo !== null && catalogInfo.source === 'none') warnings.push('repowiki-catalog-none');
  if (catalogInfo !== null && catalogInfo.source === 'imported') warnings.push('repowiki-catalog-imported');
  if (catalogInfo?.source !== 'imported' && config.repoWikiLayout &&
    manifestResult.manifest?.pages.some((p) => p.id.startsWith('topic:'))) {
    throw new RepoWikiError('REPOWIKI_CATALOG_INVALID', '无法读取已导入的主题目录，请恢复有效的 RepoWiki 元数据后再更新');
  }
  let structuralChange = false;
  let prevSnap = null;
  const changedFiles = new Set();
  try {
    prevSnap = decodeSnapshotState(await project.state.get('scan-snapshot'), outputDir);
    if (config.repoWikiLayout && prevSnap !== null && !prevSnap.treeTruncated && !snapshot.truncated) {
      const before = new Map(prevSnap.entries.map((e) => [e.path, e]));
      structuralChange = before.size !== snapshot.entries.length;
      for (const e of snapshot.entries) {
        const old = before.get(e.path);
        if (old?.type !== e.type) structuralChange = true;
        if (e.type === 'file' && (old?.type !== e.type || old.size !== (e.size ?? null) || old.mtimeMs !== (e.mtimeMs ?? null))) {
          changedFiles.add(e.path);
        }
      }
      for (const path of new Set([...git.paths, ...prevSnap.git.keys()])) {
        if (scannedHashes.get(path) !== prevSnap.git.get(path)) changedFiles.add(path);
      }
    }
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
  }
  const candidateFiles = collectCandidateFiles({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    projectName,
    catalogInfo,
  });
  const existingOutputs = await readExistingOutputs(project, outputDir, candidateFiles, signal);
  const plan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    existingOutputs,
    catalogInfo,
    structuralChange,
    gitBranch: git.branch,
    mode,
    overwriteUserModified,
    nowIso,
    projectName,
  });
  if (snapshot.truncated || snapshot.treeTruncated) warnings.push('scan-truncated');
  if (snapshot.skipped.some((f) => f.reason === 'read-error')) warnings.push('scan-read-error');

  // 叙述页生成（不重试，失败继续下一页；预算已在计划阶段分配）
  const narrativeToGenerate = plan.pages.filter((p) => p.kind === 'narrative' && p.needsGeneration);
  const previousPages = new Map((plan.oldManifest?.pages ?? []).map((p) => [p.id, p]));
  const totalNarr = narrativeToGenerate.length;
  let doneNarr = 0;
  let usage = { calls: 0 };
  const failures = [];
  if (totalNarr > 0) jobCtx.progress({ phase: 'generating', done: 0, total: totalNarr });
  for (const page of narrativeToGenerate) {
    if (signal?.aborted) throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
    try {
      const previous = previousPages.get(page.id);
      const previousHashes = new Map((previous?.sources ?? []).map((s) => [s.path, s.sha256]));
      const changedDependencies = selectExcerptPaths((page.excerptCandidates ?? page.sourcePaths ?? []).filter((path) => {
        const hash = scannedHashes.get(path);
        return typeof hash === 'string' && (changedFiles.has(path) ||
          (previousHashes.has(path) && previousHashes.get(path) !== hash));
      }));
      const excerptResult = await loadExcerpts(project, [...changedDependencies, ...page.excerptPaths], {
        maxFiles: 6,
        perFileBytes: Math.min(8192, config.maxInputBytesPerPage),
        totalBytes: config.maxInputBytesPerPage,
        signal,
      });
      const gen = await generateNarrativePage({
        page,
        facts,
        factsDigest,
        excerpts: excerptResult.excerpts,
        config,
        services,
        signal,
      });
      page.markdown = gen.markdown;
      page.model = config.model;
      page.generatedBy = 'model';
      page.warnings = [...excerptResult.warnings, ...gen.warnings];
      page.actualModel = gen.actualModel;
      page.needsGeneration = false;
      usage = mergeUsage(usage, gen.usage ?? {});
      for (const w of page.warnings) warnings.push(`${page.id}:${w}`);
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
      page.action = 'failed';
      page.errorCode = errorCodeOf(err);
      page.errorMessage = shortMessage(err);
      page.warnings = [];
      page.present = page.filePresentBefore === true;
      failures.push({ pageId: page.id, file: page.file, errorCode: page.errorCode });
    }
    doneNarr += 1;
    jobCtx.progress({ phase: 'generating', done: doneNarr, total: totalNarr });
  }

  // 叙述页失败且没有旧条目时，从导航页移除失效链接
  const oldPageIds = new Set((plan.oldManifest?.pages ?? []).map((p) => p.id));
  const failedNewPages = new Set(
    plan.pages
      .filter((p) => p.kind === 'narrative' && p.action === 'failed' && !oldPageIds.has(p.id))
      .map((p) => p.id),
  );
  if (failedNewPages.size > 0) {
    const indexPage = plan.pages.find((p) => p.id === 'index');
    if (indexPage !== undefined && (indexPage.action === 'create' || indexPage.action === 'update')) {
      const visibleForIndex = [
        ...plan.pages
          .filter((p) => p.kind === 'fact' && p.id !== 'index' && p.visible !== false)
          .map((p) => ({ id: p.id, file: p.file, title: p.title, kind: 'fact' })),
        ...plan.pages
          .filter((p) => p.kind === 'narrative' && p.visible && !failedNewPages.has(p.id))
          .map((p) => ({ id: p.id, file: p.file, title: p.title, kind: 'narrative' })),
      ];
      indexPage.markdown = renderIndexPage({ projectName, pages: visibleForIndex });
    }
  }

  // RepoWiki 元数据随最终页面状态（含失败页）重新计算
  // 暂存变更页面（不写项目文件）
  jobCtx.progress({ phase: 'staging', done: 0, total: plan.pages.length });
  const stagedFiles = [];
  let stagedIndex = 0;
  for (let i = 0; i < plan.pages.length; i += 1) {
    if (plan.pages[i].kind === 'artifact') {
      plan.deletions = plan.deletions.filter((d) => !plan.pages.some((p) => p.id === d.id && !p.staged));
    }
    const page = plan.pages[i].kind === 'artifact' && plan.repoWiki
      ? recomputeRepoWikiMetadataPage(plan, { nowIso })
      : plan.pages[i];
    if (signal?.aborted) throw new RepoWikiError('ABORTED', '生成已取消');
    stagedIndex += 1;
    if ((page.action === 'create' || page.action === 'update') && typeof page.markdown === 'string') {
      try {
        await jobCtx.stageFile(page.file, page.markdown);
        page.staged = true;
        stagedFiles.push(page.file);
      } catch (err) {
        if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '生成已取消');
        page.action = 'failed';
        page.staged = false;
        page.present = page.filePresentBefore === true;
        page.errorCode = errorCodeOf(err);
        page.errorMessage = shortMessage(err);
        failures.push({ pageId: page.id, file: page.file, errorCode: page.errorCode });
      }
    }
    if (stagedIndex % 4 === 0 || stagedIndex === plan.pages.length) {
      jobCtx.progress({ phase: 'staging', done: stagedIndex, total: plan.pages.length });
    }
  }

  // manifest 草稿（失败/延期/跳过页保留旧条目；unchanged 更新指纹）
  const draft = buildManifestDraft(plan, {
    oldManifest: plan.oldManifest,
    nowIso,
    pluginVersion: PLUGIN_VERSION,
    model: config.model || null,
  });
  const manifestChanged = manifestResult.status !== 'ok' || !manifestDraftsEqual(manifestResult.manifest, draft);
  const sourceVersion = hashContent(JSON.stringify(baseline));
  const refreshBaseline = !baseline.treeTruncated && (prevSnap?.sourceVersion !== sourceVersion || prevSnap?.incomplete || plan.oldManifest?.incompleteApply) &&
    plan.pages.every((p) => !['skip-user-modified', 'failed'].includes(p.action));
  if (stagedFiles.length > 0 || manifestChanged || refreshBaseline || manifestResult.migrateLegacy) {
    const serialized = serializeManifest(draft);
    await jobCtx.stageFile('manifest.json', serialized);
    stagedFiles.push('manifest.json');
  }

  if (stagedFiles.length === 0 && failures.length > 0) {
    throw new RepoWikiError('GENERATE_FAILED', '所有需要生成的页面均失败，未产生可应用的预览');
  }

  if (stagedFiles.length > 0) {
    const previewMeta = {
      schemaVersion: 1,
      kind: 'generate',
      outputDir,
      mode,
      model: config.model || null,
      generatedAt: nowIso,
      pluginVersion: PLUGIN_VERSION,
      baseManifestHash: manifestResult.fingerprint ?? null,
      ...(manifestResult.migrateLegacy ? { legacyManifestHash: manifestResult.legacyHash } : {}),
      baseline,
      pages: plan.pages
        .filter((p) => p.action === 'create' || p.action === 'update' || p.adopt === true)
        .map((p) => ({
          id: p.id,
          file: p.file,
          action: p.adopt === true ? 'adopt' : p.action,
          overwrite: p.overwrite === true,
          expectedOldHash: p.expectedOldHash ?? null,
          conflictExisting: p.conflictExisting === true,
        })),
      deletions: plan.deletions.map((d) => ({ id: d.id, file: d.file, oldContentHash: d.entry.contentHash })),
      manifestChanged,
    };
    await jobCtx.stageFile('_preview.json', JSON.stringify(previewMeta));
    stagedFiles.push('_preview.json');
  }

  const summary = summarizePlan(plan.pages, plan.deletions.length);
  const result = {
    kind: 'generate',
    mode,
    outputDir,
    model: config.model || null,
    summary,
    pages: plan.pages.map((p) => ({
      id: p.id,
      file: p.file,
      title: p.title,
      kind: p.kind,
      generatedBy: p.generatedBy,
      model: p.generatedBy === 'model' ? (p.model ?? config.model ?? null) : null,
      action: p.action,
      overwrite: p.overwrite === true,
      conflictExisting: p.conflictExisting === true,
      expectedOldHash: p.expectedOldHash ?? null,
      staged: p.staged === true,
      ...(p.parentId === undefined ? {} : { parentId: p.parentId }),
      ...(Number.isInteger(p.depth) ? { depth: p.depth } : {}),
      ...(Number.isInteger(p.order) ? { order: p.order } : {}),
      ...(p.errorCode === undefined ? {} : { errorCode: p.errorCode }),
      ...(p.errorMessage === undefined ? {} : { errorMessage: p.errorMessage }),
      ...(Array.isArray(p.warnings) && p.warnings.length > 0 ? { warnings: p.warnings } : {}),
    })),
    deletions: plan.deletions.map((d) => ({ id: d.id, file: d.file })),
    modelCallsPlanned: plan.pages.filter((p) => p.kind === 'narrative' && p.modelCallsPlanned === 1).length,
    modelCallsActual: typeof usage.calls === 'number' ? usage.calls : 0,
    usage,
    manifestStatus: manifestResult.status,
    manifestChanged,
    ...(manifestResult.migrateLegacy ? { cleanupLegacyManifest: true } : {}),
    ...(config.repoWikiLayout === true ? { repoWiki: { origin: plan.repoWiki?.origin ?? null, metadataFile: REPOWIKI_META_FILE } } : {}),
    warnings: [...new Set(warnings)],
  };
  jobCtx.progress({ phase: 'staged', done: plan.pages.length, total: plan.pages.length });
  return result;
}

function parseOverwritePageIds(raw) {
  if (raw === undefined || raw === null) return new Set();
  if (!Array.isArray(raw)) throw new RepoWikiError('INVALID_PARAMS', 'overwritePageIds 必须是页面 ID 数组');
  if (raw.length > 200) throw new RepoWikiError('INVALID_PARAMS', 'overwritePageIds 数量超过上限');
  const out = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 160) {
      throw new RepoWikiError('INVALID_PARAMS', 'overwritePageIds 包含非法页面 ID');
    }
    out.add(item.trim());
  }
  return out;
}

function validatePreviewMeta(raw) {
  if (!isRecord(raw)) throw new RepoWikiError('INVALID_PREVIEW', '预览元数据必须是对象');
  if (raw.schemaVersion !== 1) throw new RepoWikiError('INVALID_PREVIEW', '预览元数据版本不支持');
  if (typeof raw.outputDir !== 'string') throw new RepoWikiError('INVALID_PREVIEW', '预览元数据缺少 outputDir');
  if (!Array.isArray(raw.pages)) throw new RepoWikiError('INVALID_PREVIEW', '预览元数据缺少 pages');
  if (!Array.isArray(raw.deletions)) throw new RepoWikiError('INVALID_PREVIEW', '预览元数据缺少 deletions');
  if (raw.baseManifestHash !== undefined && raw.baseManifestHash !== null && !HEX_HASH.test(raw.baseManifestHash)) {
    throw new RepoWikiError('INVALID_PREVIEW', '预览清单指纹无效');
  }
  if (raw.legacyManifestHash !== undefined && (typeof raw.legacyManifestHash !== 'string' || !HEX_HASH.test(raw.legacyManifestHash))) {
    throw new RepoWikiError('INVALID_PREVIEW', '预览旧清单指纹无效');
  }
  if (raw.baseline !== undefined && (decodeSnapshotState({ schemaVersion: 1, ...raw.baseline }, raw.outputDir) === null ||
    utf8Bytes(JSON.stringify(raw.baseline)) > PREVIEW_BASELINE_MAX_BYTES)) {
    throw new RepoWikiError('INVALID_PREVIEW', '预览扫描基线无效');
  }
  const seenFiles = new Set();
  for (const p of raw.pages) {
    if (!isRecord(p) || typeof p.id !== 'string' || typeof p.file !== 'string' ||
      !['create', 'update', 'adopt'].includes(p.action) || seenFiles.has(p.file)) {
      throw new RepoWikiError('INVALID_PREVIEW', '预览页面条目非法');
    }
    assertSafeManagedFile(p.file);
    seenFiles.add(p.file);
  }
  for (const d of raw.deletions) {
    if (!isRecord(d) || typeof d.id !== 'string' || typeof d.file !== 'string' || seenFiles.has(d.file)) {
      throw new RepoWikiError('INVALID_PREVIEW', '预览删除条目非法');
    }
    assertSafeManagedFile(d.file);
    seenFiles.add(d.file);
    if (typeof d.oldContentHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.oldContentHash)) {
      throw new RepoWikiError('INVALID_PREVIEW', '预览删除条目缺少旧哈希');
    }
  }
  return raw;
}

/**
 * apply 作业：把暂存预览写入项目 outputDir，哈希守卫防覆盖手改/非受管文件，最后写 manifest 与快照。
 */
export async function runApply(jobCtx) {
  const config = resolveConfig(jobCtx.config);
  const outputDir = config.outputDir;
  const project = jobCtx.project;
  const signal = jobCtx.signal;
  const params = isRecord(jobCtx.params) ? jobCtx.params : {};
  const previewJobId = typeof params.previewJobId === 'string' && params.previewJobId.trim() !== ''
    ? params.previewJobId.trim()
    : null;
  if (previewJobId === null) throw new RepoWikiError('INVALID_PREVIEW', 'missing previewJobId');
  const overwriteIds = parseOverwritePageIds(params.overwritePageIds);
  const nowIso = new Date().toISOString();
  const warnings = [];

  jobCtx.progress({ phase: 'preflight', done: 0, total: 0 });
  let stagedList;
  try {
    stagedList = await jobCtx.listStaged(previewJobId);
  } catch (err) {
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
    throw new RepoWikiError('INVALID_PREVIEW', `无法读取预览暂存：${shortMessage(err)}`);
  }
  if (!Array.isArray(stagedList) || stagedList.length === 0) {
    throw new RepoWikiError('INVALID_PREVIEW', '预览暂存不存在或已清理');
  }
  let previewMeta;
  let manifestText;
  try {
    previewMeta = validatePreviewMeta(JSON.parse(await jobCtx.readStaged(previewJobId, '_preview.json')));
    manifestText = await jobCtx.readStaged(previewJobId, 'manifest.json');
  } catch (err) {
    if (err instanceof RepoWikiError) throw err;
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
    throw new RepoWikiError('INVALID_PREVIEW', `预览缺少可应用元数据：${shortMessage(err)}`);
  }
  if (previewMeta.outputDir !== outputDir) {
    throw new RepoWikiError('OUTPUT_DIR_CHANGED', `预览输出目录为 ${previewMeta.outputDir}，当前配置为 ${outputDir}，请重新生成预览`);
  }
  const draftParsed = parseManifest(manifestText);
  if (draftParsed.status !== 'ok') {
    throw new RepoWikiError('INVALID_PREVIEW', `预览 manifest 草稿无效：${draftParsed.error ?? draftParsed.status}`);
  }
  const draftManifest = draftParsed.manifest;
  const draftByFile = new Map(draftManifest.pages.map((p) => [p.file, p]));

  const stagedNames = new Set(stagedList.map((f) => f.path));
  const allowedStaged = (p) => p === 'manifest.json' || p === '_preview.json' || p === REPOWIKI_META_FILE || p.endsWith('.md');
  for (const name of stagedNames) {
    if (!allowedStaged(name)) throw new RepoWikiError('INVALID_PREVIEW', `暂存区存在非法文件：${name}`);
  }
  const metaPagesByFile = new Map();
  for (const p of previewMeta.pages) {
    try {
      assertSafeManagedFile(p.file);
    } catch (err) {
      throw new RepoWikiError('INVALID_PREVIEW', `预览页面路径非法：${shortMessage(err)}`);
    }
    metaPagesByFile.set(p.file, p);
  }
  const pagePlans = [];
  const stagedPageFiles = [...stagedNames]
    .filter((p) => p !== 'manifest.json' && p !== '_preview.json')
    .sort();
  for (const name of stagedPageFiles) {
    const metaPage = metaPagesByFile.get(name);
    if (metaPage === undefined || (metaPage.action !== 'create' && metaPage.action !== 'update')) {
      throw new RepoWikiError('INVALID_PREVIEW', `暂存页面未在预览计划中：${name}`);
    }
    const entry = draftByFile.get(name);
    if (entry === undefined || entry.id !== metaPage.id) {
      throw new RepoWikiError('INVALID_PREVIEW', `暂存页面与 manifest 草稿不一致：${name}`);
    }
    let content;
    try {
      content = await jobCtx.readStaged(previewJobId, name);
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
      throw new RepoWikiError('INVALID_PREVIEW', `读取暂存页面失败：${shortMessage(err)}`);
    }
    const bytes = utf8Bytes(content);
    if (bytes > APPLY_PAGE_MAX_BYTES) {
      throw new RepoWikiError('INVALID_PREVIEW', `暂存页面超过 512 KiB 上限：${name}`);
    }
    if (hashContent(content) !== entry.contentHash || bytes !== entry.bytes) {
      throw new RepoWikiError('INVALID_PREVIEW', `暂存页面内容与清单哈希不一致：${name}`);
    }
    pagePlans.push({ id: entry.id, file: entry.file, entry, content, meta: metaPage });
  }
  for (const p of previewMeta.pages) {
    if ((p.action === 'create' || p.action === 'update') && !stagedNames.has(p.file)) {
      throw new RepoWikiError('INVALID_PREVIEW', `预览计划页面缺少暂存文件：${p.file}`);
    }
  }

  // 读取当前旧清单与目标状态
  const oldManifestResult = await readManifest(project, outputDir, signal);
  const oldManifest = oldManifestResult.status === 'ok' ? oldManifestResult.manifest : null;
  const oldByFile = new Map((oldManifest?.pages ?? []).map((p) => [p.file, p]));
  if ((previewMeta.baseManifestHash ?? null) !== (oldManifestResult.fingerprint ?? null) &&
    !(oldManifest?.appliedPreview === previewJobId && oldManifest.incompleteApply)) {
    throw new RepoWikiError('PREVIEW_OUTDATED', '已有更新的 Wiki 清单，请重新生成预览');
  }

  const stateCache = new Map();
  async function readCurrent(file) {
    if (stateCache.has(file)) return stateCache.get(file);
    const rel = joinPosix(outputDir, file);
    let state;
    try {
      const res = await project.readText(rel, { maxBytes: APPLY_PAGE_MAX_BYTES, signal });
      state = {
        exists: true,
        sha256: typeof res.sha256 === 'string' && /^[a-f0-9]{64}$/.test(res.sha256) ? res.sha256 : hashContent(res.text ?? ''),
        bytes: typeof res.bytes === 'number' ? res.bytes : utf8Bytes(res.text ?? ''),
      };
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
      const code = errorCodeOf(err);
      if (code === 'PLUGIN_PROJECT_NOT_FOUND') {
        state = { exists: false, sha256: null, bytes: 0 };
      } else if (code === 'PLUGIN_PROJECT_TOO_LARGE' || code === 'PLUGIN_BINARY_FILE') {
        state = { exists: true, sha256: null, bytes: 0, error: code };
      } else {
        throw err;
      }
    }
    stateCache.set(file, state);
    return state;
  }

  // 预检所有目标（只读），决定写入/冲突/删除
  const writesToDo = [];
  const alreadyApplied = [];
  const conflicts = [];
  const adopted = [];
  const adoptionPlans = previewMeta.pages.filter((p) => p.action === 'adopt');
  if (adoptionPlans.length > 0) {
    const catalog = config.repoWikiLayout ? await readProjectTopicCatalog(project, outputDir, signal, oldManifest) : null;
    const byFile = new Map((catalog?.topics ?? []).map((t) => [t.file, t.id]));
    for (const item of adoptionPlans) {
      const entry = draftByFile.get(item.file);
      const trusted = catalog?.source === 'imported' && catalog.exported && catalog.dir === outputDir &&
        (byFile.get(item.file) === item.id || item.file === REPOWIKI_META_FILE);
      const current = await readCurrent(item.file);
      if (!trusted || entry?.generatedBy !== 'imported' || entry.id !== item.id ||
        entry.contentHash !== item.expectedOldHash || entry.contentHash !== current.sha256 || entry.bytes !== current.bytes) {
        conflicts.push({ pageId: item.id, file: item.file, reason: 'adoption-changed' });
      } else {
        adopted.push({ pageId: item.id, file: item.file, bytes: entry.bytes, sha256: entry.contentHash });
      }
    }
  }
  for (const planPage of pagePlans) {
    const current = await readCurrent(planPage.file);
    const oldEntry = oldByFile.get(planPage.file) ?? null;
    const metaExpected = typeof planPage.meta.expectedOldHash === 'string' ? planPage.meta.expectedOldHash : null;
    if (current.exists && current.sha256 !== null && current.sha256 === planPage.entry.contentHash) {
      alreadyApplied.push({ pageId: planPage.id, file: planPage.file, bytes: planPage.entry.bytes, sha256: planPage.entry.contentHash });
      continue;
    }
    if (overwriteIds.has(planPage.id)) {
      writesToDo.push(planPage);
      continue;
    }
    let allowed = false;
    if (!current.exists) allowed = metaExpected === null;
    else if (current.sha256 !== null && oldEntry !== null && current.sha256 === oldEntry.contentHash && current.sha256 === metaExpected) allowed = true;
    else if (current.sha256 !== null && planPage.meta.overwrite === true && metaExpected !== null && current.sha256 === metaExpected) allowed = true;
    if (allowed) writesToDo.push(planPage);
    else conflicts.push({
      pageId: planPage.id,
      file: planPage.file,
      reason: oldEntry !== null ? 'modified-since-preview' : 'unmanaged-existing',
    });
  }

  const deletePlans = [];
  const deletionConflicts = [];
  const failedDeletes = [];
  for (const del of previewMeta.deletions) {
    assertSafeManagedFile(del.file);
    const current = await readCurrent(del.file);
    if (!current.exists) continue;
    const oldEntry = oldManifest !== null ? oldByFile.get(del.file) : undefined;
    if (oldEntry === undefined) {
      deletionConflicts.push({ pageId: del.id, file: del.file, reason: 'not-managed' });
      continue;
    }
    if (current.sha256 !== null && current.sha256 === oldEntry.contentHash && oldEntry.contentHash === del.oldContentHash) {
      deletePlans.push({ id: del.id, file: del.file, oldEntry });
    } else {
      deletionConflicts.push({ pageId: del.id, file: del.file, reason: 'modified-or-stale-manifest' });
    }
  }
  const moves = new Map(previewMeta.deletions.filter((d) => pagePlans.some((p) => p.id === d.id)).map((d) => [d.id, d.file]));
  const blockedMoves = new Set(deletionConflicts.map((d) => d.pageId));
  for (let i = writesToDo.length - 1; i >= 0; i -= 1) {
    const page = writesToDo[i];
    if (moves.has(page.id) && blockedMoves.has(page.id)) {
      writesToDo.splice(i, 1);
      conflicts.push({ pageId: page.id, file: page.file, reason: 'previous-path-modified' });
    }
  }

  // 逐页原子写 + 渐进更新 manifest，保证磁盘文件与清单一致
  const applied = [];
  const failedPages = [];
  const workingEntries = new Map();
  for (const p of oldManifest?.pages ?? []) workingEntries.set(p.file, p);
  const baseMeta = {
    schemaVersion: 1,
    generator: draftManifest.generator,
    lastAppliedAt: nowIso,
    lastModel: previewMeta.model ?? null,
    appliedPreview: previewJobId,
    pendingPages: draftManifest.pendingPages,
  };
  async function persistWorkingManifest() {
    const pages = [...workingEntries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const manifestObj = normalizeManifest({ ...baseMeta, incompleteApply: true, pages });
    const text = serializeManifest(manifestObj);
    await persistManifest(project, outputDir, text, oldManifestResult.legacyHash, signal);
  }

  async function writePage(planPage) {
    if (signal?.aborted) throw new RepoWikiError('ABORTED', '应用已取消');
    const oldEntry = oldByFile.get(planPage.file) ?? null;
    try {
      const res = await project.writeText(joinPosix(outputDir, planPage.file), planPage.content, {
        scopeDir: outputDir,
        maxBytes: APPLY_PAGE_MAX_BYTES,
        signal,
      });
      if (!moves.has(planPage.id) || !workingEntries.has(moves.get(planPage.id))) workingEntries.set(planPage.file, planPage.entry);
      await persistWorkingManifest();
      applied.push({
        pageId: planPage.id,
        file: planPage.file,
        action: oldEntry !== null ? 'updated' : 'created',
        bytes: planPage.entry.bytes,
        sha256: planPage.entry.contentHash,
        mtimeMs: res && typeof res.mtimeMs === 'number' ? res.mtimeMs : 0,
      });
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
      failedPages.push({
        pageId: planPage.id,
        file: planPage.file,
        errorCode: errorCodeOf(err),
        errorMessage: shortMessage(err),
      });
    }
  }
  const topicWrites = writesToDo.filter((p) => p.file !== REPOWIKI_META_FILE);
  jobCtx.progress({ phase: 'writing', done: 0, total: topicWrites.length });
  for (const [index, page] of topicWrites.entries()) {
    await writePage(page);
    jobCtx.progress({ phase: 'writing', done: index + 1, total: topicWrites.length });
  }

  // 删除过期受管页（仅哈希匹配，删除后更新清单）
  const deleted = [];
  jobCtx.progress({ phase: 'deleting', done: 0, total: deletePlans.length });
  let deleteIndex = 0;
  for (const del of deletePlans) {
    if (signal?.aborted) throw new RepoWikiError('ABORTED', '应用已取消');
    if (moves.has(del.id) && ![...applied, ...alreadyApplied].some((p) => p.pageId === del.id)) {
      deletionConflicts.push({ pageId: del.id, file: del.file, reason: 'replacement-not-applied' });
      continue;
    }
    try {
      await project.deleteFile(joinPosix(outputDir, del.file), { scopeDir: outputDir });
      workingEntries.delete(del.file);
      const replacement = draftManifest.pages.find((p) => p.id === del.id);
      if (replacement && moves.has(del.id)) workingEntries.set(replacement.file, replacement);
      await persistWorkingManifest();
      deleted.push(del.file);
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
      failedDeletes.push({
        pageId: del.id,
        file: del.file,
        errorCode: errorCodeOf(err),
        errorMessage: shortMessage(err),
      });
    }
    deleteIndex += 1;
    jobCtx.progress({ phase: 'deleting', done: deleteIndex, total: deletePlans.length });
  }
  const metadataWrite = writesToDo.find((p) => p.file === REPOWIKI_META_FILE);
  if (metadataWrite) {
    if (conflicts.length || failedPages.length || deletionConflicts.length || failedDeletes.length) {
      conflicts.push({ pageId: metadataWrite.id, file: metadataWrite.file, reason: 'topics-incomplete' });
    } else {
      await writePage(metadataWrite);
    }
  }

  // 汇总最终清单：草稿条目为主，冲突/失败页保留旧条目，删除冲突/失败保留旧条目
  const conflictedFiles = new Set(conflicts.map((c) => c.file));
  const failedPageFiles = new Set(failedPages.map((f) => f.file));
  const finalMap = new Map();
  for (const entry of draftManifest.pages) {
    if (conflictedFiles.has(entry.file) || failedPageFiles.has(entry.file)) {
      const oldEntry = oldByFile.get(entry.file);
      if (oldEntry !== undefined) finalMap.set(oldEntry.file, oldEntry);
    } else {
      finalMap.set(entry.file, entry);
    }
  }
  for (const del of previewMeta.deletions) {
    const current = await readCurrent(del.file);
    const oldEntry = oldManifest !== null ? oldByFile.get(del.file) : undefined;
    if (!oldEntry) continue;
    const failed = failedDeletes.some((f) => f.file === del.file);
    const conflict = deletionConflicts.some((c) => c.file === del.file);
    if (failed || conflict) {
      if (current.exists) finalMap.set(oldEntry.file, oldEntry);
    } else if (current.exists) {
      // 未执行删除（如不在 deletePlans 且不冲突？）保留旧条目避免孤儿
      if (!deleted.includes(del.file)) finalMap.set(oldEntry.file, oldEntry);
    } else {
      finalMap.delete(oldEntry.file);
    }
  }
  for (const page of pagePlans) {
    const failed = failedPageFiles.has(page.file);
    const conflicted = conflictedFiles.has(page.file);
    if (failed || conflicted) {
      const oldEntry = oldByFile.get(page.file);
      if (oldEntry !== undefined) finalMap.set(oldEntry.file, oldEntry);
      else finalMap.delete(page.file);
    } else {
      finalMap.set(page.file, page.entry);
    }
  }
  // 清理被删文件对应条目
  for (const file of deleted) finalMap.delete(file);
  for (const [id, oldFile] of moves) {
    if (finalMap.has(oldFile)) {
      const replacement = draftManifest.pages.find((p) => p.id === id);
      if (replacement) finalMap.delete(replacement.file);
    }
  }

  const incomplete = conflicts.length + deletionConflicts.length + failedPages.length + failedDeletes.length > 0;
  const finalManifest = normalizeManifest({
    ...baseMeta,
    incompleteApply: incomplete,
    pages: [...finalMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });
  const finalText = serializeManifest(finalManifest);
  jobCtx.progress({ phase: 'manifest', done: 0, total: 1 });
  await persistManifest(project, outputDir, finalText, oldManifestResult.legacyHash, signal);
  // The legacy copy is disposable only after the authoritative state is committed.
  if (!incomplete && oldManifestResult.legacyHash && previewMeta.legacyManifestHash === oldManifestResult.legacyHash) {
    try {
      const legacy = await readFileManifest(project, outputDir, signal);
      if (legacy.owned && legacy.fingerprint === oldManifestResult.legacyHash) {
        await project.deleteFile(joinPosix(outputDir, 'manifest.json'), { scopeDir: outputDir });
      } else if (legacy.status !== 'missing') {
        warnings.push('legacy-manifest-modified');
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      warnings.push(`legacy-manifest-cleanup-failed:${errorCodeOf(err)}`);
    }
  }
  jobCtx.progress({ phase: 'manifest', done: 1, total: 1 });

  // 保存扫描快照（供 status 快速过期判断）
  jobCtx.progress({ phase: 'snapshot' });
  try {
    const baseline = previewMeta.baseline ?? { outputDir, entries: [], treeTruncated: true, git: [] };
    const outputs = {};
    for (const page of finalManifest.pages) {
      const appliedInfo = applied.find((a) => a.file === page.file);
      const rel = joinPosix(outputDir, page.file);
      try {
        if (appliedInfo !== undefined) {
          outputs[page.file] = {
            sha256: page.contentHash,
            bytes: page.bytes,
            mtimeMs: appliedInfo.mtimeMs,
          };
          continue;
        }
        const st = await project.stat(rel);
        if (!st.exists || st.type !== 'file') continue;
        const res = await project.readText(rel, { maxBytes: APPLY_PAGE_MAX_BYTES, signal });
        const hash = typeof res.sha256 === 'string' && /^[a-f0-9]{64}$/.test(res.sha256)
          ? res.sha256
          : hashContent(res.text ?? '');
        if (hash === page.contentHash) {
          outputs[page.file] = {
            sha256: page.contentHash,
            bytes: page.bytes,
            mtimeMs: typeof res.mtimeMs === 'number' && res.mtimeMs > 0
              ? res.mtimeMs
              : (typeof st.mtimeMs === 'number' ? st.mtimeMs : 0),
          };
        }
      } catch (err) {
        if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
        // 单个输出文件读取失败不影响应用结果；status 会按无 outputs 记录走哈希校验
      }
    }
    await project.state.set('scan-snapshot', {
      schemaVersion: 1,
      ...baseline,
      outputs,
      savedAt: nowIso,
      sourceVersion: hashContent(JSON.stringify(baseline)),
      incomplete,
    });
  } catch (err) {
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
    warnings.push(`snapshot-save-failed:${errorCodeOf(err)}`);
  }

  const hasUnresolved =
    conflicts.length > 0 ||
    deletionConflicts.length > 0 ||
    failedPages.length > 0 ||
    failedDeletes.length > 0;
  let consumed = false;
  if (!hasUnresolved) {
    try {
      await jobCtx.consumeStaged(previewJobId);
      consumed = true;
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '应用已取消');
      warnings.push(`consume-staged-failed:${errorCodeOf(err)}`);
    }
  }

  const result = {
    kind: 'apply',
    previewJobId,
    outputDir,
    applied,
    alreadyApplied,
    adopted,
    conflicts,
    deletionConflicts,
    failedPages,
    failedDeletes,
    deleted,
    manifestUpdated: true,
    consumed,
    appliedAt: nowIso,
    warnings: [...new Set(warnings)],
  };
  jobCtx.progress({ phase: 'applied', done: 1, total: 1 });
  return result;
}

function decodeSnapshotState(raw, outputDir) {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || raw.outputDir !== outputDir || !Array.isArray(raw.entries)) return null;
  const entries = [];
  for (const item of raw.entries) {
    if (!Array.isArray(item) || item.length < 2) return null;
    const path = item[0];
    const type = item[1];
    if (typeof path !== 'string' || (type !== 'file' && type !== 'dir')) return null;
    entries.push({
      path,
      type,
      ...(typeof item[2] === 'number' ? { size: item[2] } : {}),
      ...(typeof item[3] === 'number' ? { mtimeMs: item[3] } : {}),
    });
  }
  const outputs = isRecord(raw.outputs) ? raw.outputs : {};
  const git = new Map((Array.isArray(raw.git) ? raw.git : []).filter((item) => Array.isArray(item) &&
    typeof item[0] === 'string' && (item[1] === null || HEX_HASH.test(item[1]))));
  return {
    entries,
    outputs,
    git,
    incomplete: raw.incomplete === true,
    sourceVersion: typeof raw.sourceVersion === 'string' ? raw.sourceVersion : null,
    savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : null,
    treeTruncated: raw.treeTruncated === true,
  };
}

/**
 * status 只读查询：manifest + 受控树快照 + 输出哈希/手改检测；不调模型、不写仓库、不调用 apply。
 */
export async function runStatus(queryCtx) {
  let config;
  try {
    config = resolveConfig(queryCtx.config);
  } catch (err) {
    if (err instanceof RepoWikiError) {
      return {
        schemaVersion: 1,
        outputDir: '',
        generated: false,
        manifestStatus: 'unknown',
        freshness: 'unknown',
        generatedAt: null,
        model: null,
        modelDisabled: true,
        config: { model: '', thinkingLevel: '', outputDir: '' },
        stalePages: [],
        pages: [],
        warnings: ['config-invalid'],
        configError: { code: err.code, message: err.message },
      };
    }
    throw err;
  }
  const project = queryCtx.project;
  const outputDir = config.outputDir;
  const signal = queryCtx.signal;
  const baseConfig = { model: config.model, thinkingLevel: config.thinkingLevel, outputDir };
  const warnings = [];

  const manifestResult = await readManifest(project, outputDir, signal);
  if (manifestResult.status === 'missing') {
    if (config.repoWikiLayout === true) {
      const catalog = await readProjectTopicCatalog(project, outputDir, signal);
      if (catalog.source === 'imported' && Array.isArray(catalog.topics)) {
        const importedPages = [];
        for (const t of catalog.topics) {
          const rel = joinPosix(outputDir, t.file);
          let st = { exists: false };
          try {
            st = await project.stat(rel);
          } catch (err) {
            if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '查询已取消');
            st = { exists: false };
          }
          const exists = st.exists === true && st.type !== 'dir';
          importedPages.push({
            id: t.id,
            file: t.file,
            title: t.title,
            kind: 'narrative',
            generatedBy: 'imported',
            model: null,
            status: exists ? 'fresh' : 'missing-file',
            path: typeof project.resolvePath === 'function' ? project.resolvePath(rel) : rel,
            updatedAt: null,
            factsDigest: null,
            parentId: t.parentId,
            depth: t.depth,
            order: t.order,
            description: t.description,
          });
        }
        return {
          schemaVersion: 1,
          outputDir,
          generated: true,
          imported: true,
          manifestStatus: 'missing',
          freshness: 'unknown',
          generatedAt: null,
          model: null,
          modelDisabled: config.model === '',
          config: baseConfig,
          stalePages: importedPages.filter((p) => p.status !== 'fresh').map((p) => p.id),
          pages: importedPages,
          warnings: ['manifest-missing-imported'],
        };
      }
    }
    return {
      schemaVersion: 1,
      outputDir,
      generated: false,
      manifestStatus: 'missing',
      freshness: 'not-generated',
      generatedAt: null,
      model: null,
      modelDisabled: config.model === '',
      config: baseConfig,
      stalePages: [],
      pages: [],
      warnings: [],
    };
  }
  if (manifestResult.status !== 'ok') {
    return {
      schemaVersion: 1,
      outputDir,
      generated: false,
      manifestStatus: manifestResult.status,
      freshness: 'unknown',
      generatedAt: null,
      model: null,
      modelDisabled: config.model === '',
      config: baseConfig,
      stalePages: [],
      pages: [],
      warnings: [`manifest-${manifestResult.status}`],
    };
  }
  const manifest = manifestResult.manifest;

  let snapshot = null;
  try {
    snapshot = decodeSnapshotState(await project.state.get('scan-snapshot'), outputDir);
  } catch (err) {
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '查询已取消');
    snapshot = null;
  }
  if (snapshot === null) warnings.push('no-snapshot');

  let treeEntries = null;
  let treeTruncated = false;
  try {
    const tree = await project.tree({
      maxDepth: 8,
      maxEntries: Math.min(config.scanMaxFiles * 2 + 500, 20000),
      signal,
    });
    treeEntries = filterTreeEntries(tree.entries ?? [], outputDir);
    treeTruncated = tree.truncated === true;
  } catch (err) {
    if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '查询已取消');
    warnings.push(`tree-failed:${errorCodeOf(err)}`);
  }

  const git = await gitSourcePaths(project, outputDir, signal);

  const snapshotUsable = snapshot !== null && !snapshot.treeTruncated && !treeTruncated && treeEntries !== null;
  if (snapshot !== null && (snapshot.treeTruncated || treeTruncated)) warnings.push('tree-truncated');

  const changedPaths = new Set();
  let structuralChange = false;
  if (snapshotUsable && treeEntries !== null) {
    const oldMap = new Map(snapshot.entries.map((e) => [e.path, e]));
    const newMap = new Map(treeEntries.map((e) => [e.path, e]));
    for (const [p, oldEntry] of oldMap) {
      const current = newMap.get(p);
      if (current === undefined) {
        structuralChange = true;
        changedPaths.add(p);
        continue;
      }
      if (current.type !== oldEntry.type) structuralChange = true;
      if (current.type !== oldEntry.type || (current.type === 'file' &&
        ((current.size ?? null) !== oldEntry.size || (current.mtimeMs ?? null) !== oldEntry.mtimeMs))) {
        changedPaths.add(p);
      }
    }
    for (const p of newMap.keys()) {
      if (!oldMap.has(p)) {
        structuralChange = true;
        changedPaths.add(p);
      }
    }
  }
  const treeByPath = new Map((treeEntries ?? []).map((e) => [e.path, e]));
  const gitHashes = [];
  let gitReadBudget = STATUS_READ_BUDGET_BYTES;
  let gitReads = 0;
  let gitUnknown = git.truncated;
  if (snapshotUsable) {
    for (const path of new Set([...git.paths, ...snapshot.git.keys()])) {
      const current = treeByPath.get(path);
      const before = snapshot.git.get(path);
      if (before === undefined && current === undefined) structuralChange = true;
      if (before === undefined) changedPaths.add(path);
      if (current?.type !== 'file' || (before === null && !changedPaths.has(path))) continue;
      if ((current.size ?? 0) > MAX_SOURCE_READ_BYTES) continue;
      if (++gitReads > 128 || (current.size ?? MAX_SOURCE_READ_BYTES) > gitReadBudget) {
        gitUnknown = true;
        break;
      }
      try {
        const res = await project.readText(path, { maxBytes: Math.min(gitReadBudget, MAX_SOURCE_READ_BYTES), signal });
        gitReadBudget -= res.bytes ?? utf8Bytes(res.text ?? '');
        const hash = HEX_HASH.test(res.sha256) ? res.sha256 : hashContent(res.text ?? '');
        gitHashes.push([path, hash]);
        if (typeof before === 'string' && hash !== before) changedPaths.add(path);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        if (typeof before === 'string') gitUnknown = true;
      }
    }
  }

  const outputs = snapshot?.outputs && isRecord(snapshot.outputs) ? snapshot.outputs : {};
  let readBudgetBytes = STATUS_READ_BUDGET_BYTES;
  let readBudgetPages = STATUS_READ_BUDGET_PAGES;
  let budgetExceeded = false;
  const pages = [];
  const changedPathList = [...changedPaths];
  const hitsChanged = (sourcePath) => changedPaths.has(sourcePath) ||
    changedPathList.some((c) => c.startsWith(`${sourcePath}/`));
  const pendingPages = manifest.pendingPages ?? [];
  const importedSources = new Map();
  if (changedPaths.size > 0 && config.repoWikiLayout && manifest.pages.some((p) => p.id.startsWith('topic:'))) {
    const catalog = await readProjectTopicCatalog(project, outputDir, signal, manifest);
    for (const topic of catalog.topics ?? []) importedSources.set(topic.id, topic.sourcePaths);
  }
  for (const page of manifest.pages) {
    const rel = joinPosix(outputDir, page.file);
    let status = 'fresh';
    let known = true;
    let st = { exists: false };
    try {
      st = await project.stat(rel);
    } catch (err) {
      if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '查询已取消');
      st = { exists: false };
    }
    if (!st.exists) {
      status = 'missing-file';
    } else {
      let hash = null;
      const outInfo = isRecord(outputs[page.file]) ? outputs[page.file] : null;
      const trustedByStat =
        outInfo !== null &&
        typeof st.mtimeMs === 'number' &&
        typeof outInfo.mtimeMs === 'number' &&
        st.mtimeMs === outInfo.mtimeMs &&
        typeof st.size === 'number' &&
        st.size === outInfo.bytes && outInfo.sha256 === page.contentHash;
      if (trustedByStat) {
        hash = page.contentHash;
      } else if (readBudgetPages <= 0 || readBudgetBytes <= 0) {
        status = 'unknown';
        known = false;
        budgetExceeded = true;
      } else {
        try {
          const res = await project.readText(rel, { maxBytes: APPLY_PAGE_MAX_BYTES, signal });
          const bytes = typeof res.bytes === 'number' ? res.bytes : utf8Bytes(res.text ?? '');
          if (bytes > readBudgetBytes) {
            status = 'unknown';
            known = false;
            budgetExceeded = true;
          } else {
            readBudgetBytes -= bytes;
            readBudgetPages -= 1;
            hash = typeof res.sha256 === 'string' && /^[a-f0-9]{64}$/.test(res.sha256)
              ? res.sha256
              : hashContent(res.text ?? '');
          }
        } catch (err) {
          if (isAbortError(err, signal)) throw new RepoWikiError('ABORTED', '查询已取消');
          status = 'unknown';
          known = false;
          budgetExceeded = true;
        }
      }
      if (known && status !== 'unknown' && (hash === null || hash !== page.contentHash)) {
        status = 'user-modified';
      }
    }
    if (known && status === 'fresh' && config.model === '' && page.kind === 'narrative' && page.generatedBy === 'model') {
      status = 'model-disabled';
    }
    if (known && (status === 'fresh' || status === 'model-disabled')) {
      if (snapshotUsable && page.kind !== 'artifact') {
        const importedRepoWiki = config.repoWikiLayout === true && page.id.startsWith('topic:');
        const sourcePaths = importedSources.get(page.id) ?? (page.sources ?? []).map((s) => s.path);
        const sourceHit = sourcePaths.some(hitsChanged);
        if (changedPaths.size > 0) {
          if (structuralChange) {
            if (!importedRepoWiki) {
              status = 'stale';
            } else if (sourceHit || page.parentId == null) {
              status = 'stale';
            }
          } else if (page.kind === 'fact') {
            status = 'stale';
          } else if (sourceHit) {
            status = 'stale';
          }
        }
      }
      if (pendingPages.includes(page.id)) status = 'stale';
      if (status !== 'stale' && page.kind === 'narrative' && config.model !== '' && page.generatedBy === 'model' && page.model !== config.model) {
        status = 'stale';
      }
    }
    pages.push({
      id: page.id,
      file: page.file,
      title: page.title,
      kind: page.kind,
      generatedBy: page.generatedBy,
      model: page.model,
      status,
      path: typeof project.resolvePath === 'function' ? project.resolvePath(rel) : rel,
      updatedAt: page.generatedAt,
      factsDigest: page.factsDigest,
      ...(page.parentId === undefined ? {} : { parentId: page.parentId }),
      ...(Number.isInteger(page.depth) ? { depth: page.depth } : {}),
      ...(Number.isInteger(page.order) ? { order: page.order } : {}),
    });
  }

  const stalePages = [...new Set([...pendingPages, ...pages
    .filter((p) => p.status === 'stale' || p.status === 'missing-file' || p.status === 'user-modified' || p.status === 'unknown')
    .map((p) => p.id)])];
  const incomplete = manifest.incompleteApply === true || snapshot?.incomplete === true;
  if (incomplete) warnings.push('apply-incomplete');
  if (gitUnknown) warnings.push('git-check-incomplete');
  let freshness;
  if (!snapshotUsable) {
    freshness = 'unknown';
  } else if (pendingPages.length || pages.some((p) => ['stale', 'missing-file', 'user-modified'].includes(p.status)) || incomplete || changedPaths.size > 0) {
    freshness = 'stale';
  } else if (budgetExceeded || gitUnknown) {
    freshness = 'unknown';
  } else {
    freshness = 'fresh';
  }
  if (budgetExceeded) warnings.push('output-check-budget');
  return {
    schemaVersion: 1,
    outputDir,
    generated: true,
    manifestStatus: 'ok',
    freshness,
    generatedAt: manifest.lastAppliedAt,
    model: manifest.lastModel,
    modelDisabled: config.model === '',
    config: baseConfig,
    pendingPages,
    sourceChanges: changedPaths.size,
    stalePages,
    pages,
    warnings: [...new Set(warnings)],
    snapshotSavedAt: snapshot?.savedAt ?? null,
    updateKey: hashContent(canonicalJson([treeEntries && sourceEntries(treeEntries), git.paths, gitHashes, baseConfig])),
  };
}

export async function runSource(queryCtx) {
  const { outputDir } = resolveConfig(queryCtx.config);
  const params = queryCtx.params ?? {};
  const path = normalizeRelPath(params.path, '源码路径');
  if (path.length > 1024 || /[<>:"|?*]/.test(path) || path.split('/').some((part) => /[ .]$/.test(part)) ||
    !shouldTrackPath(path, outputDir) || isBinaryExtension(path)) {
    throw new RepoWikiError('PATH_INVALID', '该路径不可用于源码预览');
  }
  const start = params.startLine ?? 1;
  const end = params.endLine ?? start + 199;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new RepoWikiError('SOURCE_RANGE_INVALID', '源码行号范围无效');
  }
  const result = await queryCtx.project.readText(path, { maxBytes: MAX_SOURCE_READ_BYTES, signal: queryCtx.signal });
  const lines = String(result.text ?? '').split(/\r\n|\n|\r/);
  if (start > lines.length) throw new RepoWikiError('SOURCE_RANGE_INVALID', '引用的行号超出当前文件范围');
  const lastLine = Math.min(end, start + 199, lines.length);
  const selected = lines.slice(start - 1, lastLine).map((line, i) => String(start + i) + '  ' + line);
  let text = selected.join('\n');
  const truncated = lastLine < Math.min(end, lines.length) || (params.endLine === undefined && lastLine < lines.length) || text.length > 32768;
  if (text.length > 32768) text = text.slice(0, 32768);
  return { path, text, startLine: start, truncated };
}

/**
 * 装配插件处理器：status 查询 + generate/apply 作业。
 */
export function createHandlers(services) {
  return {
    queries: {
      status: (queryCtx) => runStatus(queryCtx),
      source: (queryCtx) => runSource(queryCtx),
    },
    jobs: {
      generate: (jobCtx) => runGenerate(jobCtx, services),
      apply: (jobCtx) => runApply(jobCtx),
    },
  };
}

export { readManifest, readExistingOutputs, projectNameOf, isAbortError, errorCodeOf, shortMessage };
