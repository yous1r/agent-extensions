import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeProject } from './helpers.mjs';
import {
  applyPreview,
  flowFiles,
  generatePreview,
  makeServices,
  queryStatus,
  writeWiki,
} from './flow.mjs';

async function appliedBaseline({ modelEnabled = false, config: extraConfig = {} } = {}) {
  const fake = createFakeProject(flowFiles());
  const config = modelEnabled
    ? { model: 'provider/model', maxModelPagesPerRun: 24, ...extraConfig }
    : { model: '', ...extraConfig };
  const generated = await generatePreview({ fake, config, services: makeServices().services });
  const applied = await applyPreview({ fake, config, staged: generated.staged });
  assert.equal(applied.result.consumed, true);
  return { fake, config, generated, applied };
}

test('status：未生成/非法配置返回明确状态，不写仓库；配置非法返回 configError 不抛错', async () => {
  const fake = createFakeProject(flowFiles());
  const writesBefore = fake.writes.length;
  const res = await queryStatus({ fake, config: {} });
  assert.equal(res.schemaVersion, 1);
  assert.equal(res.generated, false);
  assert.equal(res.manifestStatus, 'missing');
  assert.equal(res.freshness, 'not-generated');
  assert.deepEqual(res.pages, []);
  assert.deepEqual(res.stalePages, []);
  assert.equal(res.modelDisabled, true);
  assert.deepEqual(res.config, { model: '', thinkingLevel: '', outputDir: 'docs/repo-wiki' });

  const bad = await queryStatus({ fake, config: { outputDir: '../evil' } });
  assert.equal(bad.freshness, 'unknown');
  assert.equal(bad.generated, false);
  assert.ok(bad.configError);
  assert.ok(['PATH_INVALID', 'OUTPUT_DIR_INVALID'].includes(bad.configError.code));
  assert.ok(bad.warnings.includes('config-invalid'));
  assert.equal(fake.writes.length, writesBefore);
});

test('status：基线应用后 fresh（stat 信任快照不重复读页面），只读不写项目', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: false });
  const writesBefore = fake.writes.length;
  const readBefore = fake.readCalls.length;
  const res = await queryStatus({ fake, config: {} });
  assert.equal(res.generated, true);
  assert.equal(res.manifestStatus, 'ok');
  assert.equal(res.freshness, 'fresh');
  assert.deepEqual(res.stalePages, []);
  assert.equal(res.modelDisabled, true);
  assert.equal(res.pages.length, 6);
  assert.equal(res.pages.every((p) => p.status === 'fresh'), true);
  for (const p of res.pages) {
    assert.ok(p.path.startsWith('/fake/project/docs/repo-wiki/'));
    assert.equal(typeof p.title, 'string');
    assert.equal(typeof p.updatedAt, 'string');
  }
  assert.equal(fake.writes.length, writesBefore, 'status 不得写项目');
  const newReads = fake.readCalls.slice(readBefore);
  assert.equal(newReads.some((r) => r.rel === 'docs/repo-wiki/overview.md'), false, '应信任快照 outputs 而不是逐页哈希');
  assert.ok(newReads.some((r) => r.rel === 'docs/repo-wiki/manifest.json'));
});

test('status：模型留空保留叙述页标记 model-disabled；换模型后叙述页 stale', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: true });
  const fresh = await queryStatus({ fake, config: { model: 'provider/model' } });
  assert.equal(fresh.freshness, 'fresh');
  assert.equal(fresh.modelDisabled, false);
  const narrative = fresh.pages.filter((p) => p.kind === 'narrative');
  assert.ok(narrative.length >= 2);
  assert.equal(narrative.every((p) => p.status === 'fresh'), true);

  // 关闭模型：既有叙述页保留并标 model-disabled，不算过期
  const disabled = await queryStatus({ fake, config: { model: '' } });
  assert.equal(disabled.modelDisabled, true);
  assert.equal(disabled.freshness, 'fresh');
  assert.deepEqual(disabled.stalePages, []);
  const narrDisabled = disabled.pages.filter((p) => p.kind === 'narrative');
  assert.equal(narrDisabled.length, narrative.length);
  assert.equal(narrDisabled.every((p) => p.status === 'model-disabled'), true);

  // 换成另一个模型：叙述页 stale
  const changed = await queryStatus({ fake, config: { model: 'provider/other-model' } });
  assert.equal(changed.freshness, 'stale');
  const narrChanged = changed.pages.filter((p) => p.kind === 'narrative');
  assert.equal(narrChanged.every((p) => p.status === 'stale'), true);
  assert.ok(changed.stalePages.includes('architecture'));
});

test('status：源码变化/新建文件标记过期页；git 变更信号补充且过滤输出目录', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: true });

  // 单文件内容/大小变化（结构不变）
  fake.setFile('src/index.ts', "import { add } from './utils/math.ts';\nexport const app = add(9, 9);\nexport const extra = 1;\n");
  const afterEdit = await queryStatus({ fake, config: { model: 'provider/model' } });
  assert.equal(afterEdit.freshness, 'stale');
  const byId = new Map(afterEdit.pages.map((p) => [p.id, p]));
  for (const id of ['overview', 'tech-stack', 'structure', 'onboarding', 'files']) {
    assert.equal(byId.get(id).status, 'stale', `${id} stale`);
  }
  assert.equal(byId.get('architecture').status, 'stale', 'architecture sources include src/index.ts');
  assert.equal(byId.get('glossary').status, 'fresh', 'glossary not affected by src/index.ts only');
  assert.ok(afterEdit.stalePages.includes('overview'));

  // git 变更信号（即使树快照未见变化也补充；输出目录文件被过滤）
  const { fake: fake2 } = await appliedBaseline({ modelEnabled: true });
  fake2.options.gitChangedPaths = ['src/routes.ts', 'docs/repo-wiki/overview.md'];
  const afterGit = await queryStatus({ fake: fake2, config: { model: 'provider/model' } });
  assert.equal(afterGit.freshness, 'stale');
  const map2 = new Map(afterGit.pages.map((p) => [p.id, p]));
  assert.equal(map2.get('structure').status, 'stale');
  assert.equal(map2.get('overview').status, 'stale');
  const flowRoute = afterGit.pages.find((p) => p.id.startsWith('flow:') && p.file.includes('routes'));
  assert.ok(flowRoute, 'flow page for routes.ts exists');
  assert.equal(flowRoute.status, 'stale');
  assert.equal(afterGit.pages.some((p) => p.id === 'glossary' && p.status === 'fresh'), true);

  // 仅输出目录内改动被 git 过滤：不应影响状态
  const { fake: fake3 } = await appliedBaseline({ modelEnabled: false });
  fake3.options.gitChangedPaths = ['docs/repo-wiki/overview.md'];
  const afterIgnored = await queryStatus({ fake: fake3, config: {} });
  assert.equal(afterIgnored.freshness, 'fresh');
});

test('status：用户手改/缺失输出页被识别，读取后哈希校验（不信任 outputs 快照）', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: true });
  const userText = '# 我改过的概览\n\n用户内容。\n';
  writeWiki(fake, 'overview.md', userText);
  const modified = await queryStatus({ fake, config: { model: 'provider/model' } });
  assert.equal(modified.freshness, 'stale');
  const overview = modified.pages.find((p) => p.id === 'overview');
  assert.equal(overview.status, 'user-modified');
  assert.ok(modified.stalePages.includes('overview'));
  assert.ok(fake.readCalls.some((r) => r.rel === 'docs/repo-wiki/overview.md'), 'mtime/size 变化后应读取并哈希校验');
  assert.equal(fake.files.get('docs/repo-wiki/overview.md').text, userText);

  // 删除输出页 → missing-file
  fake.removeFile('docs/repo-wiki/overview.md');
  const missing = await queryStatus({ fake, config: { model: 'provider/model' } });
  assert.equal(missing.freshness, 'stale');
  assert.equal(missing.pages.find((p) => p.id === 'overview').status, 'missing-file');
  assert.ok(missing.stalePages.includes('overview'));
});

test('status：快照缺失/树截断 → unknown 不误报 fresh；清单损坏/版本不支持返回 unknown', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: false });
  fake.stateStore.delete('scan-snapshot');
  const noSnap = await queryStatus({ fake, config: {} });
  assert.equal(noSnap.freshness, 'unknown');
  assert.ok(noSnap.warnings.includes('no-snapshot'));
  assert.equal(noSnap.generated, true);
  assert.equal(noSnap.pages.length, 6);

  // 树截断（快照仍在）
  const { fake: fake2 } = await appliedBaseline({ modelEnabled: false });
  fake2.options.treeTruncated = true;
  const truncated = await queryStatus({ fake: fake2, config: {} });
  assert.equal(truncated.freshness, 'unknown');
  assert.ok(truncated.warnings.includes('tree-truncated'));

  // manifest 损坏
  const { fake: fake3 } = await appliedBaseline({ modelEnabled: false });
  const validManifest = JSON.parse(fake3.files.get('docs/repo-wiki/manifest.json').text);
  writeWiki(fake3, 'manifest.json', '{bad json', {});
  const corrupt = await queryStatus({ fake: fake3, config: {} });
  assert.equal(corrupt.generated, false);
  assert.equal(corrupt.manifestStatus, 'corrupt');
  assert.equal(corrupt.freshness, 'unknown');
  assert.ok(corrupt.warnings.includes('manifest-corrupt'));

  // manifest 版本高于支持
  writeWiki(fake3, 'manifest.json', JSON.stringify({ ...validManifest, schemaVersion: 2 }), {});
  const unsupported = await queryStatus({ fake: fake3, config: {} });
  assert.equal(unsupported.generated, false);
  assert.equal(unsupported.manifestStatus, 'unsupported');
  assert.equal(unsupported.freshness, 'unknown');
  assert.ok(unsupported.warnings.includes('manifest-unsupported'));
});

test('status：只读句柄/无快照时仍返回页面标题与路径，不修改任何状态', async () => {
  const { fake } = await appliedBaseline({ modelEnabled: false });
  const writesBefore = fake.writes.length;
  const deletesBefore = fake.deletes.length;
  fake.stateStore.delete('scan-snapshot');
  const res = await queryStatus({ fake, config: {} });
  assert.equal(res.generated, true);
  assert.equal(res.pages.length, 6);
  assert.ok(res.pages.every((p) => typeof p.path === 'string' && p.path.includes('docs/repo-wiki/')));
  assert.equal(fake.writes.length, writesBefore);
  assert.equal(fake.deletes.length, deletesBefore);
});
