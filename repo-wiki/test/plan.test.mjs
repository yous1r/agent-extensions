import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '../lib/config.mjs';
import { scanProject } from '../lib/scan.mjs';
import { computeFactsDigest, extractFacts } from '../lib/facts.mjs';
import {
  PROMPT_VERSION,
  buildManifestDraft,
  buildPagePlan,
  collectCandidateFiles,
  deriveFlows,
  deriveModules,
  manifestDraftsEqual,
  summarizePlan,
} from '../lib/plan.mjs';
import {
  hashContent,
  parseManifest,
  serializeManifest,
} from '../lib/manifest.mjs';
import { createFakeProject } from './helpers.mjs';

function sampleFiles() {
  return {
    'package.json': JSON.stringify({
      name: 'demo-repo',
      version: '1.0.0',
      main: 'src/index.ts',
      scripts: { test: 'vitest run', build: 'tsc' },
      dependencies: { express: '^4.18.0' },
    }),
    'src/index.ts': 'export const app = true;\n',
    'src/utils/math.ts': 'export function add(a, b) { return a + b; }\n',
    'src/utils/logger.ts': 'export function log(x) { console.log(x); }\n',
    'src/routes.ts': 'export const routes = [];\n',
    'tests/math.test.ts': 'test("add", () => {});\n',
    'README.md': '# Demo\n',
    'docs/guide.md': '# Guide\n',
  };
}

async function snapshotOf(files) {
  const fake = createFakeProject(files);
  const snapshot = await scanProject(fake.project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  const facts = extractFacts(snapshot, { projectName: 'demo-repo' });
  return { snapshot, facts, factsDigest: computeFactsDigest(facts) };
}

function outputsFromManifest(manifest) {
  const map = new Map();
  for (const page of manifest.pages) map.set(page.file, { exists: true, sha256: page.contentHash });
  return map;
}

function fillNarrativeMarkdown(plan) {
  for (const page of plan.pages) {
    if (page.kind !== 'narrative') continue;
    if (page.action === 'create' || page.action === 'update') {
      page.markdown = `# ${page.title}\n\n模拟生成内容（${page.file}）。\n`;
    }
  }
}

function completeManifest(plan, opts = {}) {
  fillNarrativeMarkdown(plan);
  const draft = buildManifestDraft(plan, {
    oldManifest: plan.oldManifest,
    nowIso: '2026-12-26T00:00:00.000Z',
    pluginVersion: '0.1.0',
    model: opts.model ?? 'provider/model',
  });
  return { status: 'ok', manifest: parseManifest(serializeManifest(draft)).manifest };
}

test('首次计划（无模型）：事实层全部 create，index 导航生成，manifest 草稿合法且仅含事实页', async () => {
  const { snapshot, facts, factsDigest } = await snapshotOf(sampleFiles());
  const config = resolveConfig({ outputDir: 'docs/repo-wiki', model: '' });
  const plan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'missing', manifest: null },
    existingOutputs: new Map(),
    mode: 'incremental',
    overwriteUserModified: false,
    nowIso: '2026-12-26T00:00:00.000Z',
    projectName: 'demo-repo',
  });
  assert.deepEqual(plan.pages.map((p) => p.id), ['index', 'overview', 'tech-stack', 'structure', 'onboarding', 'files']);
  assert.equal(plan.pages.every((p) => p.action === 'create'), true);
  assert.equal(plan.pages.every((p) => p.kind === 'fact'), true);
  assert.equal(plan.pages.every((p) => p.visible === true), true);
  assert.equal(plan.pages.every((p) => p.needsGeneration === true), true);
  assert.equal(plan.summary.create, 6);
  assert.equal(plan.summary.deferred, 0);
  assert.equal(plan.deletions.length, 0);
  const index = plan.pages.find((p) => p.id === 'index');
  assert.match(index.markdown, /\[项目概览\]\(overview\.md\)/);
  assert.match(index.markdown, /叙述层/);
  assert.match(index.markdown, /尚未配置模型/);

  const draft = buildManifestDraft(plan, {
    oldManifest: null,
    nowIso: '2026-12-26T00:00:00.000Z',
    pluginVersion: '0.1.0',
    model: null,
  });
  assert.equal(draft.pages.length, 6);
  assert.equal(draft.pages.every((p) => p.generatedBy === 'static'), true);
  assert.equal(draft.pages.every((p) => p.model === null), true);
  const round = parseManifest(serializeManifest(draft));
  assert.equal(round.status, 'ok');
  assert.equal(round.manifest.pages.length, 6);
  const indexEntry = draft.pages.find((p) => p.id === 'index');
  assert.equal(indexEntry.contentHash, hashContent(index.markdown));
});

test('首次计划（模型启用 + 小预算）：页数上限与 deferred、可见性、manifest 排除未生成页', async () => {
  const { snapshot, facts, factsDigest } = await snapshotOf(sampleFiles());
  const modules = deriveModules(snapshot, facts);
  const flows = deriveFlows(snapshot, facts);
  assert.ok(modules.length >= 1);
  assert.ok(flows.length >= 1);
  const config = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model', maxModelPagesPerRun: 2 });
  const plan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'missing', manifest: null },
    existingOutputs: new Map(),
    mode: 'incremental',
    overwriteUserModified: false,
    nowIso: '2026-12-26T00:00:00.000Z',
    projectName: 'demo-repo',
  });
  const narratives = plan.pages.filter((p) => p.kind === 'narrative');
  assert.ok(narratives.length >= 4);
  const generation = narratives.filter((p) => p.needsGeneration);
  assert.equal(generation.length, 2);
  assert.equal(narratives[0].id, 'architecture');
  assert.equal(narratives[0].action, 'create');
  assert.equal(narratives[1].action, 'create');
  const deferred = narratives.filter((p) => p.action === 'deferred');
  assert.equal(deferred.length, narratives.length - 2);
  assert.equal(deferred.every((p) => p.needsGeneration === false && p.visible === false), true);
  assert.equal(plan.summary.deferred, deferred.length);
  assert.equal(plan.summary.create, 6 + 2);
  assert.equal(plan.pages.filter((p) => p.modelCallsPlanned === 1).length, 2);

  // index 仅链接可见页（不链接 deferred 的新页）
  const index = plan.pages.find((p) => p.id === 'index');
  assert.match(index.markdown, /architecture\.md/);
  for (const d of deferred) assert.equal(index.markdown.includes(d.file), false, `deferred not linked: ${d.file}`);

  // manifest 草稿：deferred 新页无旧条目 → 不写入
  const { status, manifest } = completeManifest(plan, { model: 'provider/model' });
  assert.equal(status, 'ok');
  assert.equal(manifest.pages.some((p) => p.id === 'architecture'), true);
  for (const d of deferred) assert.equal(manifest.pages.some((p) => p.id === d.id), false, `deferred excluded: ${d.id}`);
  assert.equal(manifest.generator.promptVersion, PROMPT_VERSION);
  assert.equal(manifest.pages.find((p) => p.id === 'architecture').model, 'provider/model');
  assert.equal(manifest.pages.find((p) => p.id === 'architecture').generatedBy, 'model');
});

test('增量复用、手改跳过/显式覆盖、全量重建与非受管同名文件保护', async () => {
  const { snapshot, facts, factsDigest } = await snapshotOf(sampleFiles());
  const config = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model', maxModelPagesPerRun: 24 });
  const firstPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'missing', manifest: null },
    existingOutputs: new Map(),
    mode: 'incremental',
    nowIso: '2026-12-26T00:00:00.000Z',
    projectName: 'demo-repo',
  });
  const manifestResult = completeManifest(firstPlan, { model: 'provider/model' });
  const manifest = manifestResult.manifest;
  const existing = outputsFromManifest(manifest);

  // 第二次计划：完全相同 → 全部 unchanged，不调用模型
  const secondPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    existingOutputs: existing,
    mode: 'incremental',
    nowIso: '2026-12-26T01:00:00.000Z',
    projectName: 'demo-repo',
  });
  assert.equal(secondPlan.pages.every((p) => p.action === 'unchanged'), true);
  assert.equal(secondPlan.pages.every((p) => p.needsGeneration === false), true);
  assert.equal(secondPlan.pages.some((p) => p.modelCallsPlanned === 1), false);
  assert.equal(secondPlan.summary.unchanged, manifest.pages.length);
  assert.equal(secondPlan.summary.create + secondPlan.summary.update, 0);
  const secondDraft = buildManifestDraft(secondPlan, {
    oldManifest: manifest,
    nowIso: '2026-12-26T01:00:00.000Z',
    pluginVersion: '0.1.0',
    model: 'provider/model',
  });
  assert.equal(manifestDraftsEqual(manifest, secondDraft), true);

  // 手改 overview.md → 默认跳过；显式覆盖 → update overwrite=true
  const modifiedExisting = new Map(existing);
  modifiedExisting.set('overview.md', { exists: true, sha256: 'f'.repeat(64) });
  const skipPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    existingOutputs: modifiedExisting,
    mode: 'incremental',
    overwriteUserModified: false,
    nowIso: '2026-12-26T01:00:00.000Z',
    projectName: 'demo-repo',
  });
  const skipOverview = skipPlan.pages.find((p) => p.id === 'overview');
  assert.equal(skipOverview.action, 'skip-user-modified');
  assert.equal(skipOverview.overwrite, false);
  assert.equal(skipOverview.visible, true);
  assert.equal(skipPlan.summary.skipUserModified, 1);
  const skipDraft = buildManifestDraft(skipPlan, {
    oldManifest: manifest,
    nowIso: '2026-12-26T01:00:00.000Z',
    pluginVersion: '0.1.0',
    model: 'provider/model',
  });
  assert.equal(skipDraft.pages.find((p) => p.id === 'overview').contentHash, manifest.pages.find((p) => p.id === 'overview').contentHash);

  const overwritePlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    existingOutputs: modifiedExisting,
    mode: 'incremental',
    overwriteUserModified: true,
    nowIso: '2026-12-26T01:00:00.000Z',
    projectName: 'demo-repo',
  });
  const overwriteOverview = overwritePlan.pages.find((p) => p.id === 'overview');
  assert.equal(overwriteOverview.action, 'update');
  assert.equal(overwriteOverview.overwrite, true);
  assert.equal(overwriteOverview.expectedOldHash, 'f'.repeat(64));

  // 全量重建：未变静态页也 update；模型页全部重生成（预算足够）；手改页无显式覆盖仍跳过
  const fullPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult,
    existingOutputs: modifiedExisting,
    mode: 'full',
    overwriteUserModified: false,
    nowIso: '2026-12-26T02:00:00.000Z',
    projectName: 'demo-repo',
  });
  assert.equal(fullPlan.pages.find((p) => p.id === 'overview').action, 'skip-user-modified');
  assert.equal(fullPlan.pages.find((p) => p.id === 'structure').action, 'update');
  assert.equal(fullPlan.pages.find((p) => p.id === 'architecture').action, 'update');
  assert.equal(fullPlan.pages.find((p) => p.id === 'architecture').needsGeneration, true);
  assert.equal(fullPlan.summary.failed, 0);
  assert.ok(fullPlan.summary.update >= 6);

  // 清单缺失但磁盘已有同名文件（非受管）：默认 skip-user-modified 不可见且不进 manifest；显式覆盖才 create
  const conflictExisting = new Map([['overview.md', { exists: true, sha256: 'a'.repeat(64) }]]);
  const noManifestPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'corrupt', manifest: null },
    existingOutputs: conflictExisting,
    mode: 'incremental',
    overwriteUserModified: false,
    nowIso: '2026-12-26T02:00:00.000Z',
    projectName: 'demo-repo',
  });
  const conflictOverview = noManifestPlan.pages.find((p) => p.id === 'overview');
  assert.equal(conflictOverview.action, 'skip-user-modified');
  assert.equal(conflictOverview.conflictExisting, true);
  assert.equal(conflictOverview.visible, false);
  assert.equal(noManifestPlan.deletions.length, 0);
  const conflictIndex = noManifestPlan.pages.find((p) => p.id === 'index');
  assert.equal(conflictIndex.markdown.includes('overview.md'), false);
  const conflictDraft = buildManifestDraft(noManifestPlan, {
    oldManifest: null,
    nowIso: '2026-12-26T02:00:00.000Z',
    pluginVersion: '0.1.0',
    model: 'provider/model',
  });
  assert.equal(conflictDraft.pages.some((p) => p.id === 'overview'), false);

  const overwriteExistingPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'corrupt', manifest: null },
    existingOutputs: conflictExisting,
    mode: 'incremental',
    overwriteUserModified: true,
    nowIso: '2026-12-26T02:00:00.000Z',
    projectName: 'demo-repo',
  });
  const overwriteExisting = overwriteExistingPlan.pages.find((p) => p.id === 'overview');
  assert.equal(overwriteExisting.action, 'create');
  assert.equal(overwriteExisting.overwrite, true);
  assert.equal(overwriteExisting.conflictExisting, true);
  assert.equal(overwriteExisting.visible, true);
});

test('模型留空保留既有叙述页（model-disabled，不删除旧条目）', async () => {
  const { snapshot, facts, factsDigest } = await snapshotOf(sampleFiles());
  const modelConfig = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model', maxModelPagesPerRun: 24 });
  const firstPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config: modelConfig,
    manifestResult: { status: 'missing', manifest: null },
    existingOutputs: new Map(),
    mode: 'incremental',
    nowIso: '2026-12-26T00:00:00.000Z',
    projectName: 'demo-repo',
  });
  const manifestResult = completeManifest(firstPlan, { model: 'provider/model' });
  const manifest = manifestResult.manifest;
  const narrativeEntries = manifest.pages.filter((p) => p.kind === 'narrative');
  assert.ok(narrativeEntries.length >= 2);
  const existing = outputsFromManifest(manifest);

  const offlineConfig = resolveConfig({ outputDir: 'docs/repo-wiki', model: '', maxModelPagesPerRun: 24 });
  const plan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config: offlineConfig,
    manifestResult,
    existingOutputs: existing,
    mode: 'incremental',
    overwriteUserModified: false,
    nowIso: '2026-12-26T03:00:00.000Z',
    projectName: 'demo-repo',
  });
  const narratives = plan.pages.filter((p) => p.kind === 'narrative');
  assert.equal(narratives.length, narrativeEntries.length);
  assert.equal(narratives.every((p) => p.action === 'model-disabled'), true);
  assert.equal(narratives.every((p) => p.visible === true && p.needsGeneration === false), true);
  assert.equal(plan.summary.modelDisabled, narrativeEntries.length);
  assert.equal(plan.deletions.length, 0);
  assert.equal(plan.pages.filter((p) => p.kind === 'fact').every((p) => p.action === 'unchanged'), true);
  const draft = buildManifestDraft(plan, {
    oldManifest: manifest,
    nowIso: '2026-12-26T03:00:00.000Z',
    pluginVersion: '0.1.0',
    model: null,
  });
  for (const entry of narrativeEntries) {
    const kept = draft.pages.find((p) => p.id === entry.id);
    assert.ok(kept, `preserved ${entry.id}`);
    assert.equal(kept.contentHash, entry.contentHash);
    assert.equal(kept.model, entry.model);
  }
  assert.equal(manifestDraftsEqual(manifest, draft), true);
});

test('模型启用时被移除模块进入 deletions，旧叙述页不再写入 manifest；预算 deferred 保留旧条目', async () => {
  const files = sampleFiles();
  const { snapshot, facts, factsDigest } = await snapshotOf(files);
  const config = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model', maxModelPagesPerRun: 24 });
  const firstPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'missing', manifest: null },
    existingOutputs: new Map(),
    mode: 'incremental',
    nowIso: '2026-12-26T00:00:00.000Z',
    projectName: 'demo-repo',
  });
  const manifestResult = completeManifest(firstPlan, { model: 'provider/model' });
  const manifest = manifestResult.manifest;
  // 追加一个旧模块页条目与文件
  const oldModule = {
    id: 'module:old-module',
    file: 'modules/old-module.md',
    title: '模块：old-module',
    kind: 'narrative',
    generatedBy: 'model',
    model: 'provider/model',
    templateVersion: 1,
    generatedAt: '2026-12-25T00:00:00.000Z',
    contentHash: 'c'.repeat(64),
    bytes: 10,
    sources: [],
    sourceSetDigest: 'd'.repeat(64),
    factsDigest: 'e'.repeat(64),
  };
  const manifestWithOld = {
    ...manifest,
    pages: [...manifest.pages, oldModule].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  const existing = outputsFromManifest(manifestWithOld);
  existing.set('modules/old-module.md', { exists: true, sha256: 'c'.repeat(64) });

  const plan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'ok', manifest: manifestWithOld },
    existingOutputs: existing,
    mode: 'incremental',
    nowIso: '2026-12-26T04:00:00.000Z',
    projectName: 'demo-repo',
  });
  assert.deepEqual(plan.deletions.map((d) => d.file), ['modules/old-module.md']);
  const draft = buildManifestDraft(plan, {
    oldManifest: manifestWithOld,
    nowIso: '2026-12-26T04:00:00.000Z',
    pluginVersion: '0.1.0',
    model: 'provider/model',
  });
  assert.equal(draft.pages.some((p) => p.id === 'module:old-module'), false);
  const index = plan.pages.find((p) => p.id === 'index');
  assert.equal(index.markdown.includes('old-module.md'), false);

  // 预算 1：architecture 需要重生成（旧指纹不匹配）占满预算，其它叙述页 deferred 并保留旧条目
  const staleManifest = {
    ...manifestWithOld,
    pages: manifestWithOld.pages
      .filter((p) => p.id !== 'module:old-module')
      .map((p) => (p.kind === 'narrative' ? { ...p, factsDigest: '0'.repeat(64) } : p)),
  };
  const staleExisting = outputsFromManifest(staleManifest);
  const lowBudget = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model', maxModelPagesPerRun: 1 });
  const deferredPlan = buildPagePlan({
    snapshot,
    facts,
    factsDigest,
    config: lowBudget,
    manifestResult: { status: 'ok', manifest: staleManifest },
    existingOutputs: staleExisting,
    mode: 'incremental',
    nowIso: '2026-12-26T04:00:00.000Z',
    projectName: 'demo-repo',
  });
  const arch = deferredPlan.pages.find((p) => p.id === 'architecture');
  assert.equal(arch.action, 'update');
  assert.equal(arch.needsGeneration, true);
  const deferredNarr = deferredPlan.pages.filter((p) => p.kind === 'narrative' && p.id !== 'architecture');
  assert.ok(deferredNarr.length > 0);
  assert.equal(deferredNarr.every((p) => p.action === 'deferred' && p.visible === true), true);
  assert.equal(deferredPlan.summary.deferred, deferredNarr.length);
  const deferredDraft = buildManifestDraft(deferredPlan, {
    oldManifest: staleManifest,
    nowIso: '2026-12-26T04:00:00.000Z',
    pluginVersion: '0.1.0',
    model: 'provider/model',
  });
  for (const d of deferredNarr) {
    const kept = deferredDraft.pages.find((p) => p.id === d.id);
    assert.ok(kept, `deferred keeps old entry ${d.id}`);
    assert.equal(kept.factsDigest, '0'.repeat(64));
  }
});

test('collectCandidateFiles：含事实页、模型启用时的叙述页与旧清单文件；summarizePlan 计数一致', async () => {
  const { snapshot, facts, factsDigest } = await snapshotOf(sampleFiles());
  const config = resolveConfig({ outputDir: 'docs/repo-wiki', model: 'provider/model' });
  const emptyCandidates = collectCandidateFiles({
    snapshot,
    facts,
    factsDigest,
    config: resolveConfig({ outputDir: 'docs/repo-wiki', model: '' }),
    manifestResult: { status: 'ok', manifest: { schemaVersion: 1, generator: { pluginId: 'repo-wiki', pluginVersion: '0.1.0', templateVersion: 1, promptVersion: 1 }, lastAppliedAt: null, lastModel: null, pages: [{ id: 'architecture', file: 'architecture.md', title: '架构总览', kind: 'narrative', generatedBy: 'model', model: 'provider/model', templateVersion: 1, generatedAt: '2026-12-26T00:00:00.000Z', contentHash: 'a'.repeat(64), bytes: 1, sources: [], sourceSetDigest: null, factsDigest: null }] } },
    projectName: 'demo-repo',
  });
  assert.ok(emptyCandidates.includes('overview.md'));
  assert.ok(emptyCandidates.includes('architecture.md'));
  assert.equal(emptyCandidates.includes('glossary.md'), false);

  const candidates = collectCandidateFiles({
    snapshot,
    facts,
    factsDigest,
    config,
    manifestResult: { status: 'ok', manifest: { schemaVersion: 1, generator: { pluginId: 'repo-wiki', pluginVersion: '0.1.0', templateVersion: 1, promptVersion: 1 }, lastAppliedAt: null, lastModel: null, pages: [{ id: 'module:legacy', file: 'modules/legacy.md', title: '旧模块', kind: 'narrative', generatedBy: 'model', model: 'provider/model', templateVersion: 1, generatedAt: '2026-12-26T00:00:00.000Z', contentHash: 'a'.repeat(64), bytes: 1, sources: [], sourceSetDigest: null, factsDigest: null }] } },
    projectName: 'demo-repo',
  });
  for (const expected of ['index.md', 'overview.md', 'files.md', 'architecture.md', 'glossary.md', 'modules/legacy.md']) {
    assert.ok(candidates.includes(expected), `candidate ${expected}`);
  }
  assert.ok(candidates.some((f) => f.startsWith('modules/') && f !== 'modules/legacy.md'));
  assert.ok(candidates.some((f) => f.startsWith('flows/')));
  assert.deepEqual(candidates, [...candidates].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  assert.equal(summarizePlan([
    { action: 'create' }, { action: 'update' }, { action: 'unchanged' },
    { action: 'skip-user-modified' }, { action: 'failed' }, { action: 'deferred' }, { action: 'model-disabled' },
  ], 2).create, 1);
  assert.deepEqual(summarizePlan([], 2), {
    create: 0, update: 0, unchanged: 0, skipUserModified: 0, failed: 0, deferred: 0, modelDisabled: 0, delete: 2,
  });
});
