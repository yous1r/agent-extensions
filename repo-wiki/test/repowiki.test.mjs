import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createFakeProject, sha256Hex } from './helpers.mjs';
import {
  applyPreview,
  flowFiles,
  generatePreview,
  makeServices,
  parseWikiManifest,
  queryStatus,
} from './flow.mjs';
import {
  directorySourceRef,
  expandTopicSources,
  headingAnchor,
  parseTopicCatalog,
  readTopicCatalog,
  renderRepoWikiMetadata,
  wrapRepoWikiMarkdown,
} from '../lib/repowiki.mjs';
import { scanProject } from '../lib/scan.mjs';
import { computeFactsDigest, extractFacts } from '../lib/facts.mjs';
import { REPOWIKI_META_FILE } from '../lib/paths.mjs';
import { NATIVE_MANIFEST_STATE_KEY } from '../lib/jobs.mjs';

const RW_DIR = '.qoder/repowiki/zh';
const TS = '2026-12-27T07:32:47Z';

function rwConfig(extra = {}) {
  return { model: '', outputDir: RW_DIR, ...extra };
}

function importedFixture() {
  const meta = {
    wiki_repo: {
      id: 'repo-uuid-test',
      name: 'demo-repo',
      progress_status: 'completed',
      wiki_present_status: 'COMPLETED',
      gmt_create: TS,
      gmt_modified: TS,
      extend_info: '{"language":"zh","active":true}',
    },
    wiki_catalogs: [
      {
        id: 'cat-root', repo_id: 'repo-uuid-test', name: '项目概览', description: 'project-overview',
        prompt: '提示词', progress_status: 'completed',
        dependent_files: 'package.json,src/index.ts,src/',
        gmt_create: TS, gmt_modified: TS,
        kk_dependent_files: ['package.json', 'src/index.ts', 'src/'],
      },
      {
        id: 'cat-child', repo_id: 'repo-uuid-test', name: '入口模块', description: 'entry-module',
        prompt: '', progress_status: 'completed',
        dependent_files: 'src/index.ts',
        gmt_create: TS, gmt_modified: TS,
        parent_id: 'cat-root', layer_level: 1,
        kk_dependent_files: ['src/index.ts'],
      },
      {
        id: 'cat-leaf', repo_id: 'repo-uuid-test', name: '快速开始', description: 'quick-start',
        prompt: '', progress_status: 'completed',
        dependent_files: 'package.json',
        gmt_create: TS, gmt_modified: TS,
        order: 2,
        kk_dependent_files: ['package.json'],
      },
    ],
    wiki_items: [
      {
        id: 'cat-root', catalog_id: 'cat-root', title: '项目概览', description: 'project-overview',
        extend: '{}', progress_status: 'completed', repo_id: 'repo-uuid-test', reference_count: 0,
        gmt_create: TS, gmt_modified: TS,
      },
      {
        id: 'cat-child', catalog_id: 'cat-child', title: '入口模块', description: 'entry-module',
        extend: '{}', progress_status: 'completed', repo_id: 'repo-uuid-test', reference_count: 0,
        gmt_create: TS, gmt_modified: TS,
      },
      {
        id: 'cat-leaf', catalog_id: 'cat-leaf', title: '快速开始', description: 'quick-start',
        extend: '{}', progress_status: 'completed', repo_id: 'repo-uuid-test', reference_count: 0,
        gmt_create: TS, gmt_modified: TS,
      },
    ],
    knowledge_relations: [
      {
        id: 1, source_id: 'cat-root', target_id: 'cat-child', source_type: 'WIKI_ITEM', target_type: 'WIKI_ITEM',
        relationship_type: 'PARENT_CHILD', gmt_create: TS, gmt_modified: TS,
      },
    ],
  };
  const metaText = `${JSON.stringify(meta, null, 2)}\n`;
  const files = {
    ...flowFiles(),
    [`${RW_DIR}/meta/repowiki-metadata.json`]: metaText,
    [`${RW_DIR}/content/项目概览/项目概览.md`]: '# 项目概览\n\n## 引言\n\n已有根主题内容。\n',
    [`${RW_DIR}/content/项目概览/入口模块.md`]: '# 入口模块\n\n## 引言\n\n已有子主题内容。\n',
    [`${RW_DIR}/content/快速开始.md`]: '# 快速开始\n\n## 引言\n\n已有快速开始内容。\n',
  };
  return { files, meta, metaText };
}

function repoWikiModelResponse(req) {
  const title = /# 页面：(.+)/.exec(req.prompt)?.[1] ?? '页面';
  return {
    text: `# ${title}\n\n## 引言\n\n这是模型生成的 ${title}。\n\n**章节来源**\n- [src/index.ts:1-2](file://src/index.ts#L1-L2)\n`,
    usage: { inputTokens: 10, outputTokens: 5 },
    actualModel: 'provider/model',
  };
}

test('RepoWiki 路径与主题目录：层级目录布局、中文主题名、目录依赖展开与非法目录拒绝', () => {
  const raw = {
    wiki_catalogs: [
      { id: 'root', name: '项目概览', description: 'root', kk_dependent_files: ['src/index.ts', 'src/'] },
      { id: 'parent', name: '详细组件分析', parent_id: 'root', description: 'parent', kk_dependent_files: ['src/index.ts'] },
      { id: 'nested', name: '嵌套主题', parent_id: 'parent', description: 'nested', kk_dependent_files: ['package.json'] },
      { id: 'leaf', name: '叶子主题', parent_id: 'nested', description: 'leaf', kk_dependent_files: ['README.md'] },
      { id: 'top-leaf', name: '快速开始指南', description: 'top', kk_dependent_files: ['package.json'] },
    ],
  };
  const topics = parseTopicCatalog(raw, RW_DIR);
  assert.ok(topics);
  const byId = new Map(topics.map((t) => [t.catalogId, t]));
  assert.equal(byId.get('root').file, 'content/项目概览/项目概览.md');
  assert.equal(byId.get('parent').file, 'content/项目概览/详细组件分析/详细组件分析.md');
  assert.equal(byId.get('nested').file, 'content/项目概览/详细组件分析/嵌套主题/嵌套主题.md');
  assert.equal(byId.get('leaf').file, 'content/项目概览/详细组件分析/嵌套主题/叶子主题.md');
  assert.equal(byId.get('top-leaf').file, 'content/快速开始指南.md');
  assert.equal(byId.get('nested').parentId, 'topic:parent');
  assert.equal(byId.get('nested').depth, 2);
  assert.equal(byId.get('root').sourceSpecs.some((s) => s.path === 'src' && s.isDir === true), true);

  // 非法 catalog：父子环、重复主题文件、缺失父节点、过深层级
  assert.equal(parseTopicCatalog({ wiki_catalogs: [{ id: 'a', name: 'A', parent_id: 'b' }, { id: 'b', name: 'B', parent_id: 'a' }] }, RW_DIR), null);
  assert.equal(parseTopicCatalog({ wiki_catalogs: [{ id: 'a', name: '同名' }, { id: 'b', name: '同名' }] }, RW_DIR), null);
  assert.equal(parseTopicCatalog({ wiki_catalogs: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', parent_id: 'missing' }] }, RW_DIR), null);
  assert.equal(parseTopicCatalog({ wiki_catalogs: [] }, RW_DIR), null);

  // 目录依赖展开：包含目录下实际文件与目录摘要源；目录内文件变化会改变摘要
  const snapshot = {
    files: [
      { path: 'src/index.ts' },
      { path: 'src/utils/math.ts' },
      { path: 'package.json' },
    ],
    entries: [{ path: 'src', type: 'dir' }],
  };
  const expanded = expandTopicSources(byId.get('root'), snapshot);
  assert.deepEqual(expanded.filePaths, ['src/index.ts', 'src/utils/math.ts']);
  assert.deepEqual(expanded.dirs, ['src']);
  const digestA = directorySourceRef('src', snapshot);
  const digestB = directorySourceRef('src', { ...snapshot, files: [...snapshot.files, { path: 'src/new.ts' }] });
  assert.notEqual(digestA.sha256, digestB.sha256);
});

test('RepoWiki 页面包装与元数据渲染：cite 引用块/自动目录/重复清理，元数据稳定复用与变更更新', () => {
  const wrapped = wrapRepoWikiMarkdown({
    title: '项目概览与核心概念',
    markdown: [
      '# 旧标题',
      '',
      '<cite>',
      '**本文引用的文件**',
      '- [old.ts](file://old.ts)',
      '</cite>',
      '',
      '## 目录',
      '1. [旧目录](#旧目录)',
      '',
      '## 引言',
      '',
      '正文内容。',
      '',
      '## 附录：Schema 速查表',
      '',
      '更多内容。',
    ].join('\n'),
    sources: ['package.json', 'src/index.ts'],
  });
  assert.ok(wrapped.startsWith('# 项目概览与核心概念\n\n<cite>\n'));
  assert.match(wrapped, /- \[package\.json\]\(file:\/\/package\.json\)/);
  assert.match(wrapped, /- \[src\/index\.ts\]\(file:\/\/src\/index\.ts\)/);
  assert.equal(wrapped.includes('old.ts'), false, '重复 cite 应被清理');
  assert.equal(wrapped.includes('旧目录'), false, '旧目录应被清理');
  assert.match(wrapped, /## 目录\n\n1\. \[引言\]\(#引言\)\n2\. \[附录：Schema 速查表\]\(#附录schema-速查表\)/);
  assert.equal(headingAnchor('附录：插件清单 Schema 速查表'), '附录插件清单-schema-速查表');
  assert.equal(wrapped.split('# 项目概览与核心概念').length - 1, 1);
  assert.equal(wrapRepoWikiMarkdown({ title: '空项目', markdown: '无源码。' }),
    '# 空项目\n\n<cite>\n**本文档引用的文件**\n</cite>\n\n## 目录\n\n1. [概述](#概述)\n\n## 概述\n\n无源码。\n');

  const specs = [
    { id: 'topic:a', catalogId: 'cat-a', title: '项目概览', description: 'overview', parentId: null, depth: 0, order: 0, sourcePaths: ['package.json'], present: true, action: 'unchanged' },
    { id: 'topic:b', catalogId: 'cat-b', title: '入口模块', description: 'entry', parentId: 'topic:a', depth: 1, order: 1, sourcePaths: ['src/index.ts'], present: false, action: 'deferred' },
  ];
  const raw = {
    wiki_repo: { id: 'repo-id', name: 'demo', progress_status: 'pending', wiki_present_status: 'GENERATING', extend_info: '{"language":"zh","active":true}', custom_repo_field: 1 },
    wiki_catalogs: [
      { id: 'cat-a', repo_id: 'repo-id', name: '项目概览', description: 'overview', prompt: 'p', progress_status: 'completed', dependent_files: 'package.json', gmt_create: TS, gmt_modified: TS, kk_dependent_files: ['package.json'] },
    ],
    wiki_items: [],
    knowledge_relations: [],
    custom_top_field: { keep: true },
  };
  const fresh = renderRepoWikiMetadata({
    specs, existingRaw: null, existingText: null, origin: 'derived', nowIso: '2026-12-28T00:00:00Z', projectName: 'demo',
  });
  const freshObj = JSON.parse(fresh);
  assert.deepEqual(Object.keys(freshObj), ['wiki_repo', 'wiki_catalogs', 'wiki_items', 'knowledge_relations']);
  assert.equal(Object.hasOwn(freshObj.wiki_catalogs[1], 'order'), false);
  assert.equal(freshObj.wiki_repo.last_commit_id, '');
  assert.equal(freshObj.wiki_repo.last_commit_update, '');
  assert.equal(freshObj.wiki_catalogs.length, 2);
  assert.equal(freshObj.wiki_catalogs[0].dependent_files, 'package.json');
  assert.equal(freshObj.wiki_catalogs[1].progress_status, 'pending');
  assert.equal(freshObj.wiki_catalogs[1].parent_id, 'cat-a');
  assert.equal(freshObj.wiki_catalogs[1].layer_level, 1);
  assert.equal(freshObj.wiki_repo.progress_status, 'pending');
  assert.equal(freshObj.wiki_repo.wiki_present_status, 'GENERATING');
  assert.equal(freshObj.knowledge_relations.length, 1);
  assert.equal(freshObj.knowledge_relations[0].source_id, 'cat-a');
  assert.equal(freshObj.knowledge_relations[0].target_id, 'cat-b');
  assert.equal(freshObj.wiki_items.length, 2);

  // 语义未变时复用已有文本（保持字节稳定，不刷新时间戳）
  const rawBase = {
    wiki_repo: { id: 'repo-id', name: 'demo', progress_status: 'completed', wiki_present_status: 'COMPLETED', extend_info: '{"language":"zh","active":true}', custom_repo_field: 1, gmt_create: TS, gmt_modified: TS },
    wiki_catalogs: [
      { id: 'cat-a', repo_id: 'repo-id', name: '项目概览', description: 'overview', prompt: 'p', progress_status: 'completed', dependent_files: 'package.json', gmt_create: TS, gmt_modified: TS, kk_dependent_files: ['package.json'] },
    ],
    wiki_items: [
      { id: 'cat-a', catalog_id: 'cat-a', title: '项目概览', description: 'overview', extend: '{}', progress_status: 'completed', repo_id: 'repo-id', reference_count: 0, gmt_create: TS, gmt_modified: TS },
    ],
    knowledge_relations: [],
    custom_top_field: { keep: true },
  };
  const existingText = `${JSON.stringify(rawBase, null, 2)}\n`;
  const specsStable = [
    { id: 'topic:a', catalogId: 'cat-a', title: '项目概览', description: 'overview', parentId: null, depth: 0, sourcePaths: ['package.json'], present: true, action: 'unchanged' },
  ];
  const same = renderRepoWikiMetadata({
    specs: specsStable, existingRaw: rawBase, existingText, origin: 'imported', nowIso: '2030-01-01T00:00:00Z', projectName: 'demo',
  });
  assert.equal(same, existingText);

  // 页面更新时刷新该主题与 repo/item 的 gmt_modified，保留已有 id/prompt/扩展字段
  const changed = JSON.parse(renderRepoWikiMetadata({
    specs: [{ ...specsStable[0], action: 'update' }], existingRaw: rawBase, existingText, origin: 'imported', nowIso: '2030-01-01T00:00:00Z', projectName: 'demo',
  }));
  assert.equal(changed.wiki_catalogs[0].id, 'cat-a');
  assert.equal(changed.wiki_catalogs[0].prompt, 'p');
  assert.equal(changed.wiki_catalogs[0].gmt_create, TS);
  assert.equal(changed.wiki_catalogs[0].gmt_modified, '2030-01-01T00:00:00Z');
  assert.equal(changed.wiki_repo.gmt_modified, '2030-01-01T00:00:00Z');
  assert.equal(changed.wiki_repo.custom_repo_field, 1);
  assert.equal(changed.custom_top_field.keep, true);
  assert.equal(changed.wiki_catalogs[0].dependent_files, 'package.json');
  assert.equal('workbench' in changed, false, '导入来源不得添加派生标记');
});

test('RepoWiki 派生布局：静态主题目录/元数据生成、应用写入与代码变化增量更新（无模型）', async () => {
  const fake = createFakeProject(flowFiles());
  const config = rwConfig();
  const before = await queryStatus({ fake, config });
  assert.equal(before.generated, false);
  assert.equal(before.freshness, 'not-generated');

  const gen = await generatePreview({ fake, config, services: makeServices().services });
  assert.equal(gen.result.summary.create, 7);
  assert.equal(gen.result.summary.failed, 0);
  assert.equal(gen.result.repoWiki.origin, 'derived');
  assert.deepEqual(
    Object.keys(gen.staged).filter((k) => k.startsWith('content/')).sort(),
    [
      'content/快速开始指南.md',
      'content/技术栈与依赖.md',
      'content/测试与调试.md',
      'content/源码文件索引.md',
      'content/项目概览与核心概念.md',
      'content/项目结构与模块.md',
    ],
  );
  assert.ok(gen.staged[REPOWIKI_META_FILE]);
  const meta = JSON.parse(gen.staged[REPOWIKI_META_FILE]);
  assert.equal('workbench' in meta, false);
  assert.equal(meta.wiki_repo.recovery_checkpoint, 'wiki_generation_completed');
  assert.deepEqual(meta.wiki_catalogs.map((c) => c.name), ['项目概览与核心概念', '技术栈与依赖', '项目结构与模块', '快速开始指南', '源码文件索引', '测试与调试']);
  assert.equal(meta.wiki_repo.progress_status, 'completed');
  assert.equal(meta.wiki_repo.wiki_present_status, 'COMPLETED');
  assert.equal(meta.wiki_catalogs.every((c) => c.progress_status === 'completed'), true);
  const overview = gen.staged['content/项目概览与核心概念.md'];
  assert.ok(overview.startsWith('# 项目概览与核心概念\n\n<cite>\n'));
  assert.match(overview, /## 目录\n\n1\. \[规模\]\(#规模\)/);
  assert.ok(gen.staged['content/测试与调试.md'].includes('tests/math.test.ts'));

  const applied = await applyPreview({ fake, config, staged: gen.staged });
  assert.equal(applied.result.conflicts.length, 0);
  assert.equal(applied.result.applied.length, 7);
  assert.equal(fake.files.has(`${RW_DIR}/content/项目概览与核心概念.md`), true);
  assert.equal(fake.files.has(`${RW_DIR}/meta/repowiki-metadata.json`), true);
  assert.deepEqual([...fake.files.keys()].filter((p) => p.startsWith(`${RW_DIR}/`)).sort(),
    Object.keys(gen.staged).filter((p) => p.startsWith('content/') || p === REPOWIKI_META_FILE).sort().map((p) => `${RW_DIR}/${p}`));
  assert.ok(fake.stateStore.has(NATIVE_MANIFEST_STATE_KEY));
  const manifest = parseWikiManifest(fake, config);
  assert.equal(manifest.pages.length, 7);
  const artifact = manifest.pages.find((p) => p.file === REPOWIKI_META_FILE);
  assert.equal(artifact.kind, 'artifact');
  assert.equal(artifact.generatedBy, 'static');

  const fresh = await queryStatus({ fake, config });
  assert.equal(fresh.freshness, 'fresh');
  assert.equal(fresh.pages.length, 7);
  assert.equal(
    fresh.pages.filter((p) => p.kind !== 'artifact').every((p) => Number.isInteger(p.depth) && Number.isInteger(p.order)),
    true,
  );

  const gen2 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_derived_2' });
  assert.equal(gen2.result.summary.unchanged, 7);
  assert.equal(gen2.result.summary.create + gen2.result.summary.update, 0);
  assert.deepEqual(Object.keys(gen2.staged), []);

  // 代码变化：仅受影响的事实主题更新，其余 unchanged；元数据随更新刷新时间戳
  fake.setFile('src/utils/math.ts', 'export function add(a, b) { return a + b + 1; }\n');
  const stale = await queryStatus({ fake, config });
  assert.equal(stale.freshness, 'stale');
  const gen3 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_derived_3' });
  const actions = new Map(gen3.result.pages.map((p) => [p.id, p.action]));
  assert.equal(actions.get('overview'), 'update');
  assert.equal(actions.get('files'), 'update');
  assert.equal(actions.get('testing'), 'unchanged');
  assert.equal(actions.get('onboarding'), 'unchanged');
  assert.equal(actions.get('repowiki-metadata'), 'update');
  assert.equal(gen3.result.summary.failed, 0);
  const applied3 = await applyPreview({ fake, config, staged: gen3.staged });
  assert.equal(applied3.result.conflicts.length, 0);
  const fresh3 = await queryStatus({ fake, config });
  assert.equal(fresh3.freshness, 'fresh');
});

test('RepoWiki 导入基线：接管已有 .qoder 产出、增量检测、目录依赖与模型更新', async () => {
  const fixture = importedFixture();
  const fake = createFakeProject(fixture.files);
  const config = rwConfig();
  const before = await queryStatus({ fake, config });
  assert.equal(before.generated, true);
  assert.equal(before.imported, true);
  assert.equal(before.manifestStatus, 'missing');
  assert.equal(before.freshness, 'unknown');
  assert.equal(before.pages.length, 3);
  assert.equal(before.pages.every((p) => p.status === 'fresh'), true);
  assert.equal(before.pages.find((p) => p.id === 'topic:cat-child').parentId, 'topic:cat-root');
  assert.equal(before.pages.find((p) => p.id === 'topic:cat-child').depth, 1);

  const gen = await generatePreview({ fake, config, services: makeServices().services });
  assert.equal(gen.result.summary.unchanged, 4);
  assert.equal(gen.result.summary.create + gen.result.summary.update, 0);
  assert.equal(gen.result.summary.skipUserModified, 0);
  assert.deepEqual(Object.keys(gen.staged).sort(), ['_preview.json', 'manifest.json']);
  assert.equal(gen.staged[REPOWIKI_META_FILE], undefined, '基线未变更时不重写元数据');
  assert.equal(gen.result.pages.find((p) => p.id === 'topic:cat-root').generatedBy, 'imported');

  const applied = await applyPreview({ fake, config, staged: gen.staged });
  assert.equal(applied.result.conflicts.length, 0);
  const manifest = parseWikiManifest(fake, config);
  assert.equal(manifest.pages.length, 4);
  const rootEntry = manifest.pages.find((p) => p.id === 'topic:cat-root');
  assert.equal(rootEntry.generatedBy, 'imported');
  assert.equal(rootEntry.generatedBy, 'imported');
  assert.equal(rootEntry.parentId, undefined);
  assert.equal(rootEntry.depth, 0);
  assert.ok(rootEntry.sources.some((s) => s.path === 'src' && s.sha256 && s.bytes === 0), '目录依赖应记录摘要源');
  assert.ok(rootEntry.sources.some((s) => s.path === 'src/utils/math.ts'));
  const childEntry = manifest.pages.find((p) => p.id === 'topic:cat-child');
  assert.equal(childEntry.parentId, 'topic:cat-root');
  assert.equal(childEntry.depth, 1);
  assert.equal(childEntry.order, 1);
  const metaEntry = manifest.pages.find((p) => p.file === REPOWIKI_META_FILE);
  assert.equal(metaEntry.kind, 'artifact');
  assert.equal(metaEntry.generatedBy, 'imported');
  assert.equal(fake.files.get(`${RW_DIR}/meta/repowiki-metadata.json`).text, fixture.metaText, '元数据基线应保持字节一致');

  const fresh = await queryStatus({ fake, config });
  assert.equal(fresh.freshness, 'fresh');
  assert.equal(fresh.pages.length, 4);

  // 代码变化：root（含 src/ 目录依赖）与 child 过期，leaf 不受影响
  fake.setFile('src/index.ts', "import { add } from './utils/math.ts';\nexport const app = add(1, 3);\n");
  const stale = await queryStatus({ fake, config });
  assert.equal(stale.freshness, 'stale');
  const staleTitles = stale.pages.filter((p) => p.status === 'stale').map((p) => p.title).sort();
  assert.deepEqual(staleTitles, ['入口模块', '项目概览']);

  // 未配置模型：保留旧页并标 model-disabled，不生成页面也不重写元数据
  const genOff = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_reg_off' });
  assert.equal(genOff.result.summary.modelDisabled, 2);
  assert.equal(genOff.result.summary.unchanged, 2);
  assert.deepEqual(Object.keys(genOff.staged).sort(), ['_preview.json', 'manifest.json']);
  await applyPreview({ fake, config, staged: genOff.staged, previewJobId: 'job_reg_off' });
  const pending = await queryStatus({ fake, config });
  assert.deepEqual(pending.pendingPages, ['topic:cat-child', 'topic:cat-root']);
  assert.equal(pending.sourceChanges, 0);
  assert.equal(pending.freshness, 'stale');

  // 配置模型：仅受影响主题调用模型并生成 RepoWiki 格式页面，元数据刷新已更新主题的时间戳
  const ms = makeServices({ complete: (req) => repoWikiModelResponse(req) });
  const confModel = rwConfig({ model: 'provider/model', maxModelPagesPerRun: 24 });
  const genOn = await generatePreview({ fake, config: confModel, services: ms.services, jobId: 'job_reg_on' });
  assert.equal(genOn.result.modelCallsActual, 2);
  assert.equal(genOn.result.summary.update, 3);
  assert.equal(genOn.result.summary.unchanged, 1);
  assert.equal(ms.requests.length, 2);
  for (const req of ms.requests) {
    assert.match(req.system, /RepoWiki/);
    assert.match(req.prompt, /主题说明：(project-overview|entry-module)/);
    assert.match(req.prompt, /\n### src\/index\.ts/);
    assert.match(req.prompt, /1: /, '源码摘录应带行号');
    assert.match(req.prompt, /不要输出 <cite> 引用块/);
  }
  const pageText = genOn.staged['content/项目概览/项目概览.md'];
  assert.ok(pageText.startsWith('# 项目概览\n\n<cite>\n'));
  assert.match(pageText, /## 目录\n\n1\. \[引言\]\(#引言\)/);
  assert.match(pageText, /\*\*章节来源\*\*\n- \[src\/index\.ts:1-2\]\(file:\/\/src\/index\.ts#L1-L2\)/);
  assert.equal(genOn.staged['content/快速开始.md'], undefined, '未受影响主题不重新生成');
  const nextMeta = JSON.parse(genOn.staged[REPOWIKI_META_FILE]);
  const rowRoot = nextMeta.wiki_catalogs.find((c) => c.id === 'cat-root');
  const rowChild = nextMeta.wiki_catalogs.find((c) => c.id === 'cat-child');
  const rowLeaf = nextMeta.wiki_catalogs.find((c) => c.id === 'cat-leaf');
  assert.notEqual(rowRoot.gmt_modified, TS);
  assert.notEqual(rowChild.gmt_modified, TS);
  assert.equal(rowLeaf.gmt_modified, TS);
  assert.equal(rowRoot.gmt_create, TS);
  assert.equal(rowRoot.prompt, '提示词');
  assert.equal(rowRoot.kk_dependent_files.includes('src/'), true);
  assert.notEqual(nextMeta.wiki_repo.gmt_modified, TS);

  const appliedOn = await applyPreview({ fake, config: confModel, staged: genOn.staged });
  assert.equal(appliedOn.result.conflicts.length, 0);
  const manifest2 = parseWikiManifest(fake, confModel);
  const rootUpdated = manifest2.pages.find((p) => p.id === 'topic:cat-root');
  assert.equal(rootUpdated.generatedBy, 'model');
  assert.equal(rootUpdated.model, 'provider/model');
  assert.ok(rootUpdated.sources.some((s) => s.path === 'src'));
  const freshAfter = await queryStatus({ fake, config: confModel });
  assert.equal(freshAfter.freshness, 'fresh');
  assert.equal(freshAfter.pages.filter((p) => p.kind === 'narrative').every((p) => p.generatedBy === 'model' && p.model === 'provider/model'), false);
  assert.equal(freshAfter.pages.find((p) => p.id === 'topic:cat-root').generatedBy, 'model');

  // 稳定后再跑：全部 unchanged，无暂存
  const genStable = await generatePreview({ fake, config: confModel, services: makeServices({ complete: (req) => repoWikiModelResponse(req) }).services, jobId: 'job_reg_stable' });
  assert.equal(genStable.result.summary.unchanged, 4);
  assert.deepEqual(Object.keys(genStable.staged), []);

  // 手改保护：手动修改 root 页面后，即使依赖变化也跳过；显式 overwriteUserModified 才覆盖
  fake.setFile(`${RW_DIR}/content/项目概览/项目概览.md`, '# 项目概览\n\n## 手动修改\n\n用户内容。\n');
  fake.setFile('src/index.ts', "import { add } from './utils/math.ts';\nexport const app = add(1, 4);\n");
  const ms2 = makeServices({ complete: (req) => repoWikiModelResponse(req) });
  const genSkip = await generatePreview({ fake, config: confModel, services: ms2.services, jobId: 'job_reg_skip' });
  const skipRoot = genSkip.result.pages.find((p) => p.id === 'topic:cat-root');
  assert.equal(skipRoot.action, 'skip-user-modified');
  assert.equal(genSkip.staged['content/项目概览/项目概览.md'], undefined);
  assert.ok(genSkip.staged['content/项目概览/入口模块.md']);
  const ms3 = makeServices({ complete: (req) => repoWikiModelResponse(req) });
  const genOverwrite = await generatePreview({
    fake, config: confModel, services: ms3.services, params: { overwriteUserModified: true }, jobId: 'job_reg_ow',
  });
  const owRoot = genOverwrite.result.pages.find((p) => p.id === 'topic:cat-root');
  assert.equal(owRoot.action, 'update');
  assert.equal(owRoot.overwrite, true);
  assert.ok(genOverwrite.staged['content/项目概览/项目概览.md']);
});

test('RepoWiki 导入页：预算 deferred、模型留空保留旧页、结构变化触发根主题模型更新', async () => {
  const fixture = importedFixture();
  const fake = createFakeProject(fixture.files);
  const config = rwConfig();
  const gen = await generatePreview({ fake, config, services: makeServices().services });
  await applyPreview({ fake, config, staged: gen.staged });

  // 结构变化：src/ 目录新增文件 → 根目录主题（root）与所有顶层主题按结构变化/目录摘要变化判过期
  fake.setFile('src/new-module.ts', 'export const n = 1;\n');
  const stale = await queryStatus({ fake, config });
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.pages.find((p) => p.id === 'topic:cat-root').status, 'stale');
  assert.equal(stale.pages.find((p) => p.id === 'topic:cat-child').status, 'fresh');
  assert.equal(stale.pages.find((p) => p.id === 'topic:cat-leaf').status, 'stale', '顶层主题在结构变化时过期');

  const budgetConfig = rwConfig({ model: 'provider/model', maxModelPagesPerRun: 1 });
  const ms = makeServices({ complete: (req) => repoWikiModelResponse(req) });
  const genBudget = await generatePreview({ fake, config: budgetConfig, services: ms.services, jobId: 'job_budget' });
  assert.equal(genBudget.result.modelCallsActual, 1);
  assert.equal(genBudget.result.summary.deferred, 1);
  const actions = new Map(genBudget.result.pages.map((p) => [p.id, p.action]));
  assert.equal(genBudget.result.pages.filter((p) => p.kind === 'narrative' && p.action === 'update').length, 1);
  assert.equal([...actions.values()].filter((a) => a === 'deferred').length, 1);
  // 受预算限制：deferred 主题保留旧页/旧条目，不被暂存
  const appliedBudget = await applyPreview({ fake, config: budgetConfig, staged: genBudget.staged });
  assert.equal(appliedBudget.result.conflicts.length, 0);
  const manifest = parseWikiManifest(fake, budgetConfig);
  const deferredIds = genBudget.result.pages.filter((p) => p.action === 'deferred').map((p) => p.id);
  assert.equal(deferredIds.length, 1);
  assert.ok(manifest.pages.some((p) => p.id === deferredIds[0] && p.generatedBy === 'imported' || (p.id === deferredIds[0] && p.generatedBy === 'model')));
  assert.deepEqual(manifest.pendingPages, deferredIds);
  const nextBudget = await generatePreview({ fake, config: budgetConfig, services: ms.services, jobId: 'job_budget_next' });
  assert.equal(nextBudget.result.modelCallsActual, 1);
  assert.equal(nextBudget.result.pages.find((p) => p.id === deferredIds[0]).action, 'update');
  await applyPreview({ fake, config: budgetConfig, staged: nextBudget.staged, previewJobId: 'job_budget_next' });
  assert.equal((await queryStatus({ fake, config: budgetConfig })).freshness, 'fresh');

  fake.setFile('src/index.ts', 'export const app = 42;\n');
  const anotherBudget = await generatePreview({ fake, config: budgetConfig, services: ms.services, jobId: 'job_budget_again' });
  await applyPreview({ fake, config: budgetConfig, staged: anotherBudget.staged, previewJobId: 'job_budget_again' });

  // 模型留空：保留既有模型叙述页，标 model-disabled 不删除
  const confModel = rwConfig({ model: 'provider/model', maxModelPagesPerRun: 24 });
  await generatePreview({ fake, config: confModel, services: makeServices({ complete: (req) => repoWikiModelResponse(req) }).services, jobId: 'job_fill1' });
  const offStatus = await queryStatus({ fake, config: rwConfig() });
  assert.equal(offStatus.pages.filter((p) => p.kind === 'narrative' && p.status === 'model-disabled').length >= 1, true);
  // 留空再生成不删除既有主题页
  const prevManifest = parseWikiManifest(fake, confModel);
  const prevIds = prevManifest.pages.filter((p) => p.kind === 'narrative').map((p) => p.id).sort();
  const genOff2 = await generatePreview({ fake, config: rwConfig(), services: makeServices().services, jobId: 'job_off2' });
  assert.equal(genOff2.result.summary.delete, 0);
  const draftManifest = JSON.parse(genOff2.staged['manifest.json'] ?? '{}');
  if (draftManifest.pages) {
    assert.deepEqual(draftManifest.pages.filter((p) => p.kind === 'narrative').map((p) => p.id).sort(), prevIds);
  }
});

test('旧版默认布局：预览迁移派生元数据与清单，成功后移除旧插件清单且保持派生模式', async () => {
  const config = rwConfig();
  const fake = createFakeProject(flowFiles());
  const services = makeServices().services;
  const orig = await generatePreview({ fake, config, services });
  await applyPreview({ fake, config, staged: orig.staged });
  const manifest = parseWikiManifest(fake, config);
  const metaPath = `${RW_DIR}/${REPOWIKI_META_FILE}`;
  const legacyPath = `${RW_DIR}/manifest.json`;
  const meta = JSON.parse(fake.files.get(metaPath).text);
  meta.workbench = { catalogOrigin: 'derived' };
  meta.wiki_catalogs.forEach((row, i) => { row.order = i; });
  const legacyMeta = JSON.stringify(meta);
  const metaEntry = manifest.pages.find((p) => p.file === REPOWIKI_META_FILE);
  fake.setFile(metaPath, legacyMeta);
  metaEntry.contentHash = sha256Hex(legacyMeta);
  metaEntry.bytes = Buffer.byteLength(legacyMeta);
  const legacyText = JSON.stringify(manifest);
  fake.setFile(legacyPath, legacyText);
  await fake.project.state.delete(NATIVE_MANIFEST_STATE_KEY);

  const preview = await generatePreview({ fake, config, services });
  assert.equal(preview.result.repoWiki.origin, 'derived');
  assert.equal(fake.files.get(legacyPath).text, legacyText);
  assert.equal(fake.files.get(metaPath).text, legacyMeta);
  assert.equal('workbench' in JSON.parse(preview.staged[REPOWIKI_META_FILE]), false);
  fake.setFile(legacyPath, `${legacyText}\n`);
  await assert.rejects(applyPreview({ fake, config, staged: preview.staged }), { code: 'PREVIEW_OUTDATED' });
  assert.equal(fake.stateStore.has(NATIVE_MANIFEST_STATE_KEY), false);
  fake.setFile(legacyPath, legacyText);
  const applied = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(applied.result.conflicts.length, 0);
  assert.equal(fake.files.has(legacyPath), false);
  const upgraded = JSON.parse(fake.files.get(metaPath).text);
  assert.deepEqual(upgraded.wiki_catalogs.map((r) => r.id), meta.wiki_catalogs.map((r) => r.id));
  assert.equal(upgraded.wiki_catalogs.some((r) => Object.hasOwn(r, 'order')), false);
  const next = await generatePreview({ fake, config, services });
  assert.equal(next.result.repoWiki.origin, 'derived');
  assert.deepEqual(next.staged, {});
});

async function seedLegacyManifest() {
  const config = rwConfig();
  const fake = createFakeProject(flowFiles());
  const services = makeServices().services;
  const preview = await generatePreview({ fake, config, services });
  await applyPreview({ fake, config, staged: preview.staged });
  const legacyPath = `${RW_DIR}/manifest.json`;
  const legacyText = JSON.stringify(parseWikiManifest(fake, config));
  fake.setFile(legacyPath, legacyText);
  await fake.project.state.delete(NATIVE_MANIFEST_STATE_KEY);
  return { config, fake, services, legacyPath, legacyText };
}

test('旧清单清理失败仍保留原文件与宿主状态，后续应用可重试', async () => {
  const { config, fake, services, legacyPath, legacyText } = await seedLegacyManifest();
  const preview = await generatePreview({ fake, config, services });
  assert.deepEqual(Object.keys(preview.staged).sort(), ['_preview.json', 'manifest.json']);
  const deleteFile = fake.project.deleteFile;
  fake.project.deleteFile = async (rel, opts) => {
    if (rel !== legacyPath) return deleteFile(rel, opts);
    assert.equal((await fake.project.state.get(NATIVE_MANIFEST_STATE_KEY)).legacyHash, sha256Hex(legacyText));
    throw Object.assign(new Error('simulated cleanup failure'), { code: 'PLUGIN_PROJECT_IO' });
  };
  const first = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(first.result.consumed, true);
  assert.ok(first.result.warnings.includes('legacy-manifest-cleanup-failed:PLUGIN_PROJECT_IO'));
  assert.equal(fake.files.get(legacyPath).text, legacyText);
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');

  fake.project.deleteFile = deleteFile;
  const retry = await generatePreview({ fake, config, services });
  assert.deepEqual(Object.keys(retry.staged).sort(), ['_preview.json', 'manifest.json']);
  const second = await applyPreview({ fake, config, staged: retry.staged });
  assert.equal(second.result.consumed, true);
  assert.equal(fake.files.has(legacyPath), false);
  assert.deepEqual((await generatePreview({ fake, config, services })).staged, {});
});

test('默认布局局部写入失败后可重试；再次应用后新改动的旧清单不清理', async () => {
  const { config, fake, services, legacyPath, legacyText } = await seedLegacyManifest();
  fake.setFile('src/index.ts', 'export const changed = 1;\n');
  const preview = await generatePreview({ fake, config, services });
  const overview = preview.result.pages.find((p) => p.id === 'overview');
  assert.equal(overview.action, 'update');
  fake.failWrites.add(`${RW_DIR}/${overview.file}`);
  const first = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(first.result.consumed, false);
  assert.deepEqual(first.result.failedPages.map((p) => p.file), [overview.file]);
  assert.equal(parseWikiManifest(fake, config).incompleteApply, true);
  assert.equal(fake.files.get(legacyPath).text, legacyText);

  // 在最终项目状态已写入、旧清单尚未清理时模拟外部编辑。
  fake.failWrites.clear();
  const setState = fake.project.state.set;
  fake.project.state.set = async (key, value) => {
    await setState(key, value);
    if (key === NATIVE_MANIFEST_STATE_KEY && !JSON.parse(value.text).incompleteApply) {
      fake.setFile(legacyPath, `${legacyText}\n`);
    }
  };
  const second = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(second.result.consumed, true);
  assert.ok(second.result.applied.some((p) => p.file === overview.file));
  assert.ok(second.result.alreadyApplied.length > 0);
  assert.ok(second.result.warnings.includes('legacy-manifest-modified'));
  assert.equal(fake.files.get(legacyPath).text, `${legacyText}\n`);
  assert.equal(fake.deletes.some((d) => d.rel === legacyPath), false);
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
});

test('切换输出目录不会串用默认布局清单，也不会迁移自定义目录清单', async () => {
  const fake = createFakeProject(flowFiles());
  const services = makeServices().services;
  const nativeConfig = rwConfig();
  const preview = await generatePreview({ fake, config: nativeConfig, services });
  await applyPreview({ fake, config: nativeConfig, staged: preview.staged });
  const nativeState = await fake.project.state.get(NATIVE_MANIFEST_STATE_KEY);
  for (const outputDir of ['docs/repo-wiki', 'docs/repowiki/zh']) {
    const config = rwConfig({ outputDir });
    assert.equal((await queryStatus({ fake, config })).freshness, 'not-generated');
    await assert.rejects(applyPreview({ fake, config, staged: preview.staged }), { code: 'OUTPUT_DIR_CHANGED' });
    const custom = await generatePreview({ fake, config, services });
    await applyPreview({ fake, config, staged: custom.staged });
    assert.ok(fake.files.has(`${outputDir}/manifest.json`));
    assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
    assert.deepEqual(await fake.project.state.get(NATIVE_MANIFEST_STATE_KEY), nativeState);
  }
  assert.equal(fake.files.has(`${RW_DIR}/manifest.json`), false);
  assert.deepEqual(parseWikiManifest(fake, nativeConfig), JSON.parse(nativeState.text));
});

test('首次接管不重写原生元数据，即使其中有未生成页或额外字段', async () => {
  const config = rwConfig({ model: 'provider/model' });
  const fixture = importedFixture();
  fixture.meta.wiki_catalogs[2].progress_status = 'pending';
  fixture.meta.wiki_repo.recovery_checkpoint = 'custom-checkpoint';
  const metaPath = `${RW_DIR}/${REPOWIKI_META_FILE}`;
  fixture.files[metaPath] = `${JSON.stringify(fixture.meta, null, 4)}\r\n`;
  delete fixture.files[`${RW_DIR}/content/快速开始.md`];
  const fake = createFakeProject(fixture.files);
  const services = makeServices();
  const gen = await generatePreview({ fake, config, services: services.services });
  assert.deepEqual(Object.keys(gen.staged).sort(), ['_preview.json', 'manifest.json']);
  assert.equal(services.requests.length, 0);
  await applyPreview({ fake, config, staged: gen.staged });
  assert.equal(fake.files.get(metaPath).text, fixture.files[metaPath]);
  assert.deepEqual(fake.writes, []);
});

test('真实 Qoder 导出：新生成的元数据字段、层级和页面包装与样本一致', async (t) => {
  const root = fileURLToPath(new URL('../../.qoder/repowiki/zh/', import.meta.url));
  let sample;
  try {
    sample = JSON.parse(readFileSync(join(root, REPOWIKI_META_FILE), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    t.skip('本地没有 Qoder 导出样本');
    return;
  }
  const fake = createFakeProject(flowFiles());
  const config = rwConfig({ model: 'provider/model' });
  const services = makeServices({ complete: repoWikiModelResponse }).services;
  const gen = await generatePreview({ fake, config, services });
  const meta = JSON.parse(gen.staged[REPOWIKI_META_FILE]);
  const keys = (obj) => Object.keys(obj).sort();
  assert.deepEqual(keys(meta), keys(sample));
  assert.deepEqual(keys(meta.wiki_repo), keys(sample.wiki_repo));
  assert.equal(meta.wiki_repo.recovery_checkpoint, sample.wiki_repo.recovery_checkpoint);
  const topics = parseTopicCatalog(meta, RW_DIR);
  assert.ok(topics.some((p) => p.parentId));
  const rows = new Map(meta.wiki_catalogs.map((r) => [r.id, r]));
  const items = new Map(meta.wiki_items.map((r) => [r.id, r]));
  for (const { file, title, catalogId, depth } of topics) {
    const row = rows.get(catalogId);
    const item = items.get(catalogId);
    assert.deepEqual(keys(row), keys(sample.wiki_catalogs.find((c) => Boolean(c.parent_id) === Boolean(row.parent_id))));
    assert.deepEqual(keys(item), keys(sample.wiki_items[0]));
    assert.equal(item.catalog_id, row.id);
    assert.equal(item.repo_id, meta.wiki_repo.id);
    if (depth) assert.equal(row.layer_level, depth);
    const page = gen.staged[file];
    assert.equal(page.split('\n')[0], `# ${title}`);
    assert.match(page, /\n\n<cite>\n\*\*本文档引用的文件\*\*\n[\s\S]*?<\/cite>\n\n## 目录\n\n1\. \[.+\]\(#.+\)/);
  }
  assert.equal(meta.knowledge_relations.length, topics.filter((p) => p.parentId).length);
  for (const rel of meta.knowledge_relations) {
    assert.deepEqual(keys(rel), keys(sample.knowledge_relations[0]));
    assert.equal(rel.relationship_type, 'PARENT_CHILD');
    assert.equal(rows.get(rel.target_id).parent_id, rel.source_id);
  }
});

test('真实 Qoder 导出：接管完整主题树时不重写原始文件', async (t) => {
  const root = fileURLToPath(new URL('../../.qoder/repowiki/zh/', import.meta.url));
  let metaText;
  try {
    metaText = readFileSync(join(root, REPOWIKI_META_FILE), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    t.skip('本地没有 Qoder 导出样本');
    return;
  }
  const files = { [RW_DIR + '/' + REPOWIKI_META_FILE]: metaText };
  function readPages(dir = 'content') {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) readPages(file);
      else if (entry.name.endsWith('.md')) files[RW_DIR + '/' + file] = readFileSync(join(root, file), 'utf8');
    }
  }
  readPages();
  const raw = JSON.parse(metaText);
  const fake = createFakeProject({ ...flowFiles(), ...files });
  const config = rwConfig();
  const status = await queryStatus({ fake, config });
  assert.equal(status.imported, true);
  assert.equal(status.pages.length, raw.wiki_catalogs.length);
  assert.equal(status.pages.filter((p) => p.parentId == null).length, raw.wiki_catalogs.filter((c) => !c.parent_id).length);
  assert.equal(status.pages.filter((p) => p.parentId != null).length, raw.knowledge_relations.filter((r) => r.relationship_type === 'PARENT_CHILD').length);
  const gen = await generatePreview({ fake, config, services: makeServices().services });
  assert.deepEqual(Object.keys(gen.staged).sort(), ['_preview.json', 'manifest.json']);
  const applied = await applyPreview({ fake, config, staged: gen.staged });
  assert.equal(applied.result.adopted.length, status.pages.length + 1);
  assert.equal(applied.result.conflicts.length, 0);
  assert.deepEqual(fake.writes, []);
  assert.ok(fake.stateStore.has(NATIVE_MANIFEST_STATE_KEY));
  for (const [file, text] of Object.entries(files)) assert.equal(fake.files.get(file).text, text, file);
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
});

test('预览应用保留生成时的 Git 内容基线，之后同大小同时间的改动仍会被发现', async () => {
  const { files } = importedFixture();
  const fake = createFakeProject(files, { gitChangedPaths: ['src/index.ts'] });
  const config = rwConfig({ model: 'provider/model' });
  const ms = makeServices({ complete: repoWikiModelResponse });
  const initial = await generatePreview({ fake, config, services: ms.services });
  await applyPreview({ fake, config, staged: initial.staged });
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
  const oldSource = files['src/index.ts'];
  fake.setFile('src/index.ts', oldSource.replace('1, 2', '1, 3'), { mtimeMs: 1000 });
  const pre = await generatePreview({ fake, config, services: ms.services, jobId: 'job_stale_source' });
  assert.equal(pre.result.modelCallsActual, 2);
  fake.setFile('src/index.ts', oldSource.replace('1, 2', '1, 4'), { mtimeMs: 1000 });
  await applyPreview({ fake, config, staged: pre.staged, previewJobId: 'job_stale_source' });
  const status = await queryStatus({ fake, config });
  assert.equal(status.freshness, 'stale');
  assert.equal(status.sourceChanges, 1);
  assert.deepEqual(status.stalePages.sort(), ['topic:cat-child', 'topic:cat-root']);
  await assert.rejects(applyPreview({ fake, config, staged: pre.staged, previewJobId: 'job_stale_source' }), { code: 'PREVIEW_OUTDATED' });
  const next = await generatePreview({ fake, config, services: ms.services, jobId: 'job_current_source' });
  assert.equal(next.result.modelCallsActual, 2);
  await applyPreview({ fake, config, staged: next.staged, previewJobId: 'job_current_source' });
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
});

test('目录依赖超出清单源条目上限时仍为尾部文件增量更新', async () => {
  const { files } = importedFixture();
  for (let i = 0; i < 100; i += 1) files['src/many/item-' + String(i).padStart(3, '0') + '.ts'] = 'export const n = 1;\n';
  const tail = 'src/many/item-099.ts';
  const fake = createFakeProject(files);
  const config = rwConfig({ model: 'provider/model' });
  const ms = makeServices({ complete: repoWikiModelResponse });
  const initial = await generatePreview({ fake, config, services: ms.services });
  await applyPreview({ fake, config, staged: initial.staged });
  const root = parseWikiManifest(fake, config).pages.find((p) => p.id === 'topic:cat-root');
  assert.ok(root.sources.some((s) => s.path === 'src'));
  assert.ok(!root.sources.some((s) => s.path === tail));
  fake.setFile(tail, 'export const n = 2;\n');
  const status = await queryStatus({ fake, config });
  assert.deepEqual(status.stalePages, ['topic:cat-root']);
  const next = await generatePreview({ fake, config, services: ms.services, jobId: 'job_dir_tail' });
  assert.equal(next.result.modelCallsActual, 1);
  assert.ok(ms.requests[0].prompt.includes('### src/many/item-099.ts'));
  assert.ok(ms.requests[0].prompt.includes('export const n = 2;'));
  assert.deepEqual(next.result.pages.filter((p) => p.kind === 'narrative' && p.action === 'update').map((p) => p.id), ['topic:cat-root']);
  await applyPreview({ fake, config, staged: next.staged, previewJobId: 'job_dir_tail' });
  assert.equal((await queryStatus({ fake, config })).freshness, 'fresh');
});

test('导入页在预览后被修改时保留文件并报告冲突', async () => {
  const { files } = importedFixture();
  const fake = createFakeProject(files);
  const config = rwConfig();
  const gen = await generatePreview({ fake, config, services: makeServices().services });
  const changed = RW_DIR + '/content/项目概览/入口模块.md';
  fake.setFile(changed, '# 外部修改\n');
  const applied = await applyPreview({ fake, config, staged: gen.staged });
  assert.ok(applied.result.conflicts.some((p) => p.reason === 'adoption-changed' && p.pageId === 'topic:cat-child'));
  assert.equal(fake.files.get(changed).text, '# 外部修改\n');
  assert.ok(!parseWikiManifest(fake, config).pages.some((p) => p.id === 'topic:cat-child'));
});

test('派生主题移动：写入或删除失败时保留旧页面和元数据，同一预览可以恢复', async () => {
  const fake = createFakeProject(flowFiles());
  const config = rwConfig();
  const ms = makeServices({ complete: repoWikiModelResponse });
  const baseline = await generatePreview({ fake, config, services: ms.services });
  await applyPreview({ fake, config, staged: baseline.staged });
  const metaPath = RW_DIR + '/' + REPOWIKI_META_FILE;
  const oldMeta = fake.files.get(metaPath).text;
  const oldPath = 'content/项目结构与模块.md';
  const newPath = 'content/项目结构与模块/项目结构与模块.md';
  const modelConfig = rwConfig({ model: 'provider/model' });
  const next = await generatePreview({ fake, config: modelConfig, services: ms.services, jobId: 'job_move' });
  assert.ok(next.staged[newPath]);
  assert.ok(JSON.parse(next.staged['_preview.json']).deletions.some((d) => d.file === oldPath));
  const apply = () => applyPreview({ fake, config: modelConfig, staged: next.staged, previewJobId: 'job_move' });

  fake.failWrites.add(RW_DIR + '/' + newPath);
  const noWrite = await apply();
  assert.ok(noWrite.result.failedPages.some((p) => p.file === newPath));
  assert.ok(fake.files.has(RW_DIR + '/' + oldPath));
  assert.equal(fake.files.get(metaPath).text, oldMeta);
  assert.equal(parseWikiManifest(fake, modelConfig).pages.find((p) => p.id === 'structure').file, oldPath);

  fake.failWrites.clear();
  const deleteFile = fake.project.deleteFile;
  fake.project.deleteFile = (rel, opts) => {
    if (rel === RW_DIR + '/' + oldPath) throw new Error('simulated delete failure');
    return deleteFile(rel, opts);
  };
  const noDelete = await apply();
  assert.ok(noDelete.result.failedDeletes.some((p) => p.file === oldPath));
  assert.ok(fake.files.has(RW_DIR + '/' + newPath));
  assert.equal(fake.files.get(metaPath).text, oldMeta);
  assert.deepEqual(parseWikiManifest(fake, modelConfig).pages.filter((p) => p.id === 'structure').map((p) => p.file), [oldPath]);

  fake.project.deleteFile = deleteFile;
  const completed = await apply();
  assert.ok(completed.result.alreadyApplied.some((p) => p.file === newPath));
  assert.ok(completed.result.deleted.includes(oldPath));
  assert.equal(completed.result.consumed, true);
  assert.equal(parseWikiManifest(fake, modelConfig).pages.find((p) => p.id === 'structure').file, newPath);
  assert.equal((await queryStatus({ fake, config: modelConfig })).freshness, 'fresh');
  const off = await generatePreview({ fake, config, services: ms.services, jobId: 'job_move_off' });
  assert.equal(off.result.summary.delete, 0);
  assert.equal(off.result.pages.find((p) => p.id === 'structure').file, newPath);
});

test('导入目录损坏与扫描不完整时不会重写现有布局', async () => {
  const { files } = importedFixture();
  const fake = createFakeProject(files);
  const config = rwConfig();
  const services = makeServices().services;
  const gen = await generatePreview({ fake, config, services });
  await applyPreview({ fake, config, staged: gen.staged });
  const tree = fake.project.tree;
  fake.project.tree = async (opts) => ({ ...await tree(opts), truncated: true });
  const truncated = await generatePreview({ fake, config, services, jobId: 'job_truncated' });
  assert.equal(truncated.result.summary.delete, 0);
  assert.deepEqual(Object.keys(truncated.staged), []);
  assert.equal((await queryStatus({ fake, config })).freshness, 'unknown');
  fake.project.tree = tree;
  const readText = fake.project.readText;
  fake.project.readText = async (path, opts) => {
    if (path === 'src/index.ts') throw new Error('模拟瞬时读取错误');
    return readText(path, opts);
  };
  const failedRead = await generatePreview({ fake, config, services, jobId: 'job_read_error' });
  assert.ok(failedRead.result.warnings.includes('scan-read-error'));
  assert.deepEqual(Object.keys(failedRead.staged), []);
  fake.project.readText = readText;
  fake.setFile(RW_DIR + '/' + REPOWIKI_META_FILE, '{');
  await assert.rejects(generatePreview({ fake, config, services }), { code: 'REPOWIKI_CATALOG_INVALID' });
});
