import assert from 'node:assert/strict';
import test from 'node:test';
import { runApply } from '../lib/jobs.mjs';
import { parseManifest, hashContent } from '../lib/manifest.mjs';
import { RepoWikiError } from '../lib/paths.mjs';
import { createFakeProject, createFakeJobCtx, sha256Hex } from './helpers.mjs';
import {
  PREVIEW_JOB_ID,
  applyPreview,
  flowFiles,
  generatePreview,
  makeServices,
  parseWikiManifest,
  wikiText,
  writeWiki,
} from './flow.mjs';

test('apply 基础：逐页原子写 + manifest/快照落盘 + 消费暂存，不调用模型', async () => {
  const fake = createFakeProject(flowFiles());
  const { services, requests } = makeServices();
  const config = { model: 'provider/model', maxModelPagesPerRun: 24 };
  const preview = await generatePreview({ fake, config, services });
  assert.ok(Object.keys(preview.staged).includes('_preview.json'));
  assert.ok(Object.keys(preview.staged).includes('manifest.json'));
  assert.equal(fake.writes.length, 0, 'generate 不写项目文件');

  const { result, jobCtx } = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(result.kind, 'apply');
  assert.equal(result.manifestUpdated, true);
  assert.equal(result.consumed, true);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.failedPages, []);
  assert.deepEqual(result.deleted, []);
  const stagedMdCount = Object.keys(preview.staged).filter((f) => f.endsWith('.md')).length;
  assert.equal(result.applied.length, stagedMdCount);
  assert.equal(result.alreadyApplied.length, 0);
  assert.deepEqual(jobCtx._consumed, [PREVIEW_JOB_ID]);
  assert.equal(requests.length, preview.result.modelCallsActual);

  // 磁盘文件与 manifest 一致
  const manifestText = wikiText(fake, 'manifest.json', config);
  const parsed = parseManifest(manifestText);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.manifest.generator.pluginId, 'repo-wiki');
  assert.equal(parsed.manifest.lastModel, 'provider/model');
  assert.equal(parsed.manifest.lastAppliedAt, result.appliedAt);
  for (const page of parsed.manifest.pages) {
    const content = wikiText(fake, page.file, config);
    assert.equal(typeof content, 'string', `applied file ${page.file}`);
    assert.equal(hashContent(content), page.contentHash);
    assert.equal(Buffer.byteLength(content, 'utf8'), page.bytes);
  }
  for (const item of result.applied) {
    const entry = parsed.manifest.pages.find((p) => p.file === item.file);
    assert.ok(entry);
    assert.equal(entry.contentHash, item.sha256);
  }
  // 写入路径都经 scopeDir；进度阶段齐全
  assert.ok(fake.writes.every((w) => w.rel.startsWith('docs/repo-wiki/')));
  for (const phase of ['preflight', 'writing', 'manifest', 'snapshot', 'applied']) {
    assert.ok(jobCtx._progress.some((p) => p.phase === phase), `phase ${phase}`);
  }

  // 扫描快照已保存（entries + outputs）
  const snapshot = await fake.project.state.get('scan-snapshot');
  assert.equal(snapshot.schemaVersion, 1);
  assert.ok(Array.isArray(snapshot.entries));
  assert.ok(snapshot.entries.length > 0);
  assert.equal(snapshot.treeTruncated, false);
  assert.ok(Object.keys(snapshot.outputs).length >= parsed.manifest.pages.length);
  for (const page of parsed.manifest.pages) {
    assert.equal(snapshot.outputs[page.file].sha256, page.contentHash);
  }
  // 扫描快照不含输出目录中的文件（输出不会反过来污染扫描）
  assert.equal(snapshot.entries.some(([path]) => path.startsWith('docs/repo-wiki')), false);

  // 预览暂存被消费/清理后再 apply → INVALID_PREVIEW
  await assert.rejects(
    () => applyPreview({ fake, config, staged: {} }),
    (err) => err instanceof RepoWikiError && err.code === 'INVALID_PREVIEW',
  );
});

test('apply 冲突守卫：预览后手改输出 → conflicts 跳过且保留旧条目/暂存；显式 overwritePageIds 后再应用', async () => {
  const fake = createFakeProject(flowFiles());
  const { services } = makeServices();
  const config = { model: 'provider/model', maxModelPagesPerRun: 24 };
  // 基线应用
  const preview1 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0001' });
  const apply1 = await applyPreview({ fake, config, staged: preview1.staged });
  assert.equal(apply1.result.consumed, true);
  const baseManifest = parseWikiManifest(fake, config);
  assert.equal(baseManifest.pages.some((p) => p.id === 'overview'), true);
  const oldOverviewEntry = baseManifest.pages.find((p) => p.id === 'overview');

  // 修改源码触发生成预览2
  fake.setFile('src/index.ts', "import { add } from './utils/math.ts';\nexport const app = add(2, 3);\nexport const changed = true;\n");
  const preview2 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0002' });
  assert.equal(preview2.result.summary.update > 0, true);
  assert.ok(Object.keys(preview2.staged).includes('overview.md'));

  // 预览后用户手改 overview.md
  const userText = '# 用户手改\n\n请保留我。\n';
  writeWiki(fake, 'overview.md', userText, config);

  const partial = await applyPreview({ fake, config, staged: preview2.staged });
  assert.equal(partial.result.consumed, false);
  assert.deepEqual(partial.result.conflicts.map((c) => c.file), ['overview.md']);
  assert.equal(partial.result.conflicts[0].reason, 'modified-since-preview');
  assert.equal(partial.result.applied.length > 0, true);
  // overview.md 未被覆盖，仍在磁盘
  assert.equal(wikiText(fake, 'overview.md', config), userText);
  // manifest：overview 保留旧条目；其它成功更新页为新条目
  const midManifest = parseWikiManifest(fake, config);
  const midOverview = midManifest.pages.find((p) => p.id === 'overview');
  assert.equal(midOverview.contentHash, oldOverviewEntry.contentHash);
  const midStructure = midManifest.pages.find((p) => p.id === 'structure');
  assert.notEqual(midStructure.contentHash, baseManifest.pages.find((p) => p.id === 'structure').contentHash);
  assert.equal(wikiText(fake, 'modules/src-utils.md', config) !== undefined || Object.keys(preview2.staged).some((f) => f.startsWith('modules/')), true);

  // 重试并显式覆盖冲突页：已成功的页识别为 alreadyApplied，不重复写；overview 写入
  const writesBefore = fake.writes.length;
  const retry = await applyPreview({ fake, config, staged: preview2.staged, overwritePageIds: ['overview'] });
  assert.equal(retry.result.consumed, true);
  assert.deepEqual(retry.result.conflicts, []);
  assert.deepEqual(retry.result.applied.map((a) => a.file), ['overview.md']);
  assert.ok(retry.result.alreadyApplied.length > 0);
  assert.equal(wikiText(fake, 'overview.md', config), preview2.staged['overview.md']);
  const finalManifest = parseWikiManifest(fake, config);
  assert.equal(finalManifest.pages.find((p) => p.id === 'overview').contentHash, hashContent(preview2.staged['overview.md']));
  // 已应用页不再重复写入（写入数只增加 overview + manifest）
  assert.equal(fake.writes.length - writesBefore >= 2, true);
  assert.equal(fake.writes.slice(writesBefore).filter((w) => w.rel.endsWith('.md')).length, 1);
});

test('apply：非受管同名文件保护；预览时显式 overwriteUserModified 才允许覆盖', async () => {
  const userText = '# 我手写的概览\n';
  const files = { ...flowFiles(), 'docs/repo-wiki/overview.md': userText };
  const fake = createFakeProject(files);
  const config = {};
  // 模型留空，生成预览：overview 视为非受管同名文件 → skip，不进入预览/manifest
  const preview1 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0001' });
  const overviewPage = preview1.result.pages.find((p) => p.id === 'overview');
  assert.equal(overviewPage.action, 'skip-user-modified');
  assert.equal(overviewPage.conflictExisting, true);
  assert.equal(Object.keys(preview1.staged).includes('overview.md'), false);
  const apply1 = await applyPreview({ fake, config, staged: preview1.staged });
  assert.equal(apply1.result.consumed, true);
  assert.equal(wikiText(fake, 'overview.md', config), userText);
  const manifest1 = parseWikiManifest(fake, config);
  assert.equal(manifest1.pages.some((p) => p.id === 'overview'), false);

  // 显式 overwriteUserModified 生成预览 → overview create overwrite=true expectedOldHash=userHash
  const preview2 = await generatePreview({
    fake,
    config,
    services: makeServices().services,
    params: { overwriteUserModified: true },
    jobId: 'job_gen_0002',
  });
  const ov2 = preview2.result.pages.find((p) => p.id === 'overview');
  assert.equal(ov2.action, 'create');
  assert.equal(ov2.overwrite, true);
  assert.equal(ov2.conflictExisting, true);
  assert.equal(ov2.expectedOldHash, sha256Hex(userText));
  assert.ok(Object.keys(preview2.staged).includes('overview.md'));
  const apply2 = await applyPreview({ fake, config, staged: preview2.staged });
  assert.equal(apply2.result.consumed, true);
  assert.equal(apply2.result.conflicts.length, 0);
  assert.equal(wikiText(fake, 'overview.md', config), preview2.staged['overview.md']);
  const manifest2 = parseWikiManifest(fake, config);
  assert.equal(manifest2.pages.some((p) => p.id === 'overview'), true);
});

test('apply 部分写入失败：清单与磁盘保持一致、失败页保留旧条目/不消费暂存，重试恢复', async () => {
  const fake = createFakeProject(flowFiles());
  const config = {};
  const services = makeServices().services;
  const preview = await generatePreview({ fake, config, services, jobId: 'job_gen_0001' });
  fake.failWrites.add('docs/repo-wiki/overview.md');
  const first = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(first.result.consumed, false);
  assert.equal(first.result.failedPages.length, 1);
  assert.equal(first.result.failedPages[0].file, 'overview.md');
  assert.equal(first.result.failedPages[0].errorCode, 'PLUGIN_PROJECT_IO');
  assert.ok(first.result.applied.length >= 5);
  assert.equal(wikiText(fake, 'overview.md', config), undefined);
  // manifest 只登记成功页（overview 新页无旧条目 → 不写入）
  const midManifest = parseManifest(wikiText(fake, 'manifest.json', config));
  assert.equal(midManifest.status, 'ok');
  assert.equal(midManifest.manifest.pages.some((p) => p.id === 'overview'), false);
  for (const page of midManifest.manifest.pages) {
    assert.equal(hashContent(wikiText(fake, page.file, config)), page.contentHash);
  }

  // 清除故障后重试：已成功页 alreadyApplied，overview 被写入，全部完成并消费暂存
  fake.failWrites.clear();
  const retry = await applyPreview({ fake, config, staged: preview.staged });
  assert.equal(retry.result.consumed, true);
  assert.equal(retry.result.failedPages.length, 0);
  assert.deepEqual(retry.result.applied.map((a) => a.file), ['overview.md']);
  assert.ok(retry.result.alreadyApplied.length >= 5);
  const finalManifest = parseManifest(wikiText(fake, 'manifest.json', config));
  assert.equal(finalManifest.status, 'ok');
  assert.equal(finalManifest.manifest.pages.some((p) => p.id === 'overview'), true);
  for (const page of finalManifest.manifest.pages) {
    assert.equal(hashContent(wikiText(fake, page.file, config)), page.contentHash);
  }
});

test('apply 删除受管旧页：哈希匹配才删，冲突保留旧文件与旧 manifest 条目', async () => {
  // 1) 正常删除：移除 src/utils 模块后重新生成预览
  const fake = createFakeProject(flowFiles());
  const config = { model: 'provider/model', maxModelPagesPerRun: 24 };
  const first = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0001' });
  await applyPreview({ fake, config, staged: first.staged });
  const baseline = parseWikiManifest(fake, config);
  const moduleEntry = baseline.pages.find((p) => p.id === 'module:src-utils');
  assert.ok(moduleEntry, 'baseline has module:src-utils');
  assert.ok(wikiText(fake, moduleEntry.file, config) !== undefined);
  // 移除 src/utils 整个模块文件（只剩 src/index.ts 与 routes.ts）
  fake.removeFile('src/utils/math.ts');
  fake.removeFile('src/utils/logger.ts');
  const preview2 = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0002' });
  assert.ok(preview2.result.deletions.some((d) => d.file === moduleEntry.file));
  const meta = JSON.parse(preview2.staged['_preview.json']);
  assert.ok(meta.deletions.some((d) => d.file === moduleEntry.file && d.oldContentHash === moduleEntry.contentHash));
  const apply2 = await applyPreview({ fake, config, staged: preview2.staged });
  assert.ok(apply2.result.deleted.includes(moduleEntry.file));
  assert.equal(apply2.result.consumed, true);
  assert.equal(wikiText(fake, moduleEntry.file, config), undefined);
  const manifest2 = parseWikiManifest(fake, config);
  assert.equal(manifest2.pages.some((p) => p.id === 'module:src-utils'), false);

  // 2) 删除冲突：另一项目，同样基线后移除模块但手改旧模块页 → 保留文件与旧条目
  const fake2 = createFakeProject(flowFiles());
  const first2 = await generatePreview({ fake: fake2, config, services: makeServices().services, jobId: 'job_gen_0001' });
  await applyPreview({ fake: fake2, config, staged: first2.staged });
  const baseline2 = parseWikiManifest(fake2, config);
  const moduleEntry2 = baseline2.pages.find((p) => p.id === 'module:src-utils');
  fake2.removeFile('src/utils/math.ts');
  fake2.removeFile('src/utils/logger.ts');
  const preview3 = await generatePreview({ fake: fake2, config, services: makeServices().services, jobId: 'job_gen_0002' });
  assert.ok(preview3.result.deletions.some((d) => d.file === moduleEntry2.file));
  const userEditedModule = '# 用户改过的模块页\n';
  writeWiki(fake2, moduleEntry2.file, userEditedModule, config);
  const apply3 = await applyPreview({ fake: fake2, config, staged: preview3.staged });
  assert.equal(apply3.result.consumed, false);
  assert.deepEqual(apply3.result.deletionConflicts.map((d) => d.file), [moduleEntry2.file]);
  assert.equal(wikiText(fake2, moduleEntry2.file, config), userEditedModule);
  const manifest3 = parseWikiManifest(fake2, config);
  assert.equal(manifest3.pages.find((p) => p.id === 'module:src-utils')?.contentHash, moduleEntry2.contentHash);
});

test('apply 预检拒绝：缺失/非法预览、篡改暂存、outputDir 变更与非法配置均不写盘', async () => {
  const fake = createFakeProject(flowFiles());
  const config = { model: 'provider/model' };
  const preview = await generatePreview({ fake, config, services: makeServices().services, jobId: 'job_gen_0001' });
  const writesBefore = fake.writes.length;

  // 1) 缺 previewJobId
  const ctxMissing = createFakeJobCtx({ project: fake.project, config, params: {}, jobId: 'job_apply_bad1', op: 'apply' });
  await assert.rejects(() => runApply(ctxMissing), (err) => err instanceof RepoWikiError && err.code === 'INVALID_PREVIEW');

  // 2) 缺 _preview.json
  const stagedNoMeta = { ...preview.staged };
  delete stagedNoMeta['_preview.json'];
  await assert.rejects(
    () => applyPreview({ fake, config, staged: stagedNoMeta }),
    (err) => err instanceof RepoWikiError && err.code === 'INVALID_PREVIEW',
  );

  // 3) 篡改暂存页面内容（与 manifest 草稿哈希不一致）
  const stagedTampered = { ...preview.staged, 'overview.md': `${preview.staged['overview.md']}TAMPERED` };
  await assert.rejects(
    () => applyPreview({ fake, config, staged: stagedTampered }),
    (err) => err instanceof RepoWikiError && err.code === 'INVALID_PREVIEW',
  );

  // 4) 暂存路径穿越
  const stagedEscape = { ...preview.staged, '../escape.md': '# evil\n' };
  await assert.rejects(
    () => applyPreview({ fake, config, staged: stagedEscape }),
    (err) => err instanceof RepoWikiError && err.code === 'INVALID_PREVIEW',
  );

  // 5) outputDir 在预览后变更 → OUTPUT_DIR_CHANGED
  await assert.rejects(
    () => applyPreview({ fake, config: { ...config, outputDir: 'docs/other-wiki' }, staged: preview.staged }),
    (err) => err instanceof RepoWikiError && err.code === 'OUTPUT_DIR_CHANGED',
  );

  // 6) 非法 outputDir 配置
  await assert.rejects(
    () => applyPreview({ fake, config: { ...config, outputDir: '../evil' }, staged: preview.staged }),
    (err) => err instanceof RepoWikiError && (err.code === 'OUTPUT_DIR_CHANGED' || err.code === 'PATH_INVALID' || err.code === 'OUTPUT_DIR_INVALID'),
  );

  assert.equal(fake.writes.length, writesBefore, '所有拒绝场景均不得写入项目文件');
});
