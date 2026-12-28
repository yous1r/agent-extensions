/**
 * 宿主-插件集成 E2E（真实 Workbench daemon + 临时 WB_ROOT + 临时项目 + 本机 host-core + fake 模型后端）。
 * 运行：npm run test:host （在 repo-wiki 插件目录；需本地已构建 Workbench 依赖与 host-core 二进制）
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const pluginRoot = resolve(import.meta.dirname, '../..');
const workbench = resolve(process.env.WB_WORKBENCH_DIR || join(pluginRoot, '../../workbench'));
function fromWorkbench(rel) {
  const file = join(workbench, 'src', rel);
  assert.ok(existsSync(file), `找不到 ${file}，请设置 WB_WORKBENCH_DIR 指向 Workbench 源码目录`);
  return import(pathToFileURL(file).href);
}

const { createPluginHost } = await fromWorkbench('plugin-host/index.ts');
const { createDaemon } = await fromWorkbench('daemon/server.ts');
const { createAgentRuntime } = await fromWorkbench('pi-adapter/index.ts');
const { createMemoryService } = await fromWorkbench('memory/index.ts');
const { createPiiService } = await fromWorkbench('pii/index.ts');
const { createCheckpointService } = await fromWorkbench('checkpoints/index.ts');
const { DEFAULT_DIGEST_CONFIG } = await fromWorkbench('contract/index.ts');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('repo-wiki 插件：真实 daemon 下 status → generate 预览 → apply → fresh → 源码变更 stale → 冲突覆盖', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'wb-repo-wiki-e2e-'));
  const root = join(base, 'wb');
  const project = join(base, 'proj');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'e2e-demo',
      version: '1.0.0',
      main: 'src/index.ts',
      scripts: { test: 'node --test', build: 'tsc' },
      dependencies: { express: '^4.18.0' },
    }),
  );
  writeFileSync(join(project, 'src', 'index.ts'), 'export const value = 1;\n');
  writeFileSync(join(project, 'src', 'utils.ts'), 'export function double(x) { return x * 2; }\n');
  writeFileSync(join(project, 'README.md'), '# E2E Demo\n');

  // 安装插件运行文件到临时 WB_ROOT/plugins（排除测试与本地元数据）
  const pluginsDir = join(root, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  cpSync(pluginRoot, join(pluginsDir, 'repo-wiki'), {
    recursive: true,
    filter: (source) => !['.git', 'node_modules', 'test'].includes(basename(source)),
  });

  const token = 'repo-wiki-e2e-secret';
  let daemonRef;
  t.after(async () => {
    await daemonRef?.close();
    rmSync(base, { recursive: true, force: true });
  });
  const daemon = createDaemon({
    config: {
      root,
      port: 0,
      token,
      mode: 'fake',
      agentDir: join(root, 'pi-agent'),
      retryAttempts: 0,
      projectRoots: [project],
      subagents: false,
      subagentMaxConcurrent: 50,
      subagentMaxConcurrentPerSession: 10,
      contextDigest: { ...DEFAULT_DIGEST_CONFIG, enabled: false },
    },
    memory: createMemoryService({ root }),
    pii: createPiiService({ root: join(root, 'pii') }),
    checkpoints: createCheckpointService({ root }),
    plugins: createPluginHost({ dir: pluginsDir }),
    runtime: await createAgentRuntime({ mode: 'fake' }),
    webDist: join(root, 'dist'),
  });
  daemonRef = daemon;
  const port = await daemon.listen(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  async function jsonReq(method, path, body, withAuth = true) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: withAuth ? auth : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed, text };
  }

  async function queryStatus() {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/query', {
      hostId: 'local',
      projectPath: project,
      method: 'status',
      params: {},
    });
    assert.equal(res.status, 200, `status HTTP ${res.status}: ${res.text}`);
    return res.body.result;
  }

  async function submitJob(body) {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/jobs', body);
    assert.equal(res.status, 202, `jobs HTTP ${res.status}: ${res.text}`);
    return res.body;
  }

  async function waitJob(jobId, predicate = (j) => ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(j.status)) {
    const deadline = Date.now() + 8000;
    for (;;) {
      const res = await jsonReq('GET', `/api/plugins/repo-wiki/projects/jobs/${jobId}`);
      assert.equal(res.status, 200);
      if (predicate(res.body)) return res.body;
      if (Date.now() > deadline) throw new Error(`job timeout: ${JSON.stringify(res.body)}`);
      await sleep(25);
    }
  }

  // 等待后台 service 插件激活并可服务
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/query', {
      hostId: 'local',
      projectPath: project,
      method: 'status',
      params: {},
    });
    if (res.status === 200) {
      ready = true;
      assert.equal(res.body.result.freshness, 'not-generated');
      break;
    }
    await sleep(100);
  }
  assert.equal(ready, true, 'repo-wiki 服务插件未在超时内激活');

  // 未带鉴权被拒绝
  const unauth = await jsonReq('POST', '/api/plugins/repo-wiki/projects/query', { projectPath: project, method: 'status' }, false);
  assert.equal(unauth.status, 401);

  // 卡片 App 目录包含插件面板
  const apps = await jsonReq('GET', '/api/app-catalog');
  assert.equal(apps.status, 200);
  const card = (apps.body.apps || []).find((a) => a.appId === 'plugin-repo-wiki');
  assert.ok(card, 'plugin-repo-wiki should be in app catalog');
  assert.equal(card.source, 'plugin');
  assert.equal(card.available, true);
  assert.equal(card.pluginId, 'repo-wiki');

  // 配置模型（fake 后端本地模拟，不联网）与扫描/预算参数
  const patched = await jsonReq('PATCH', '/api/plugins/repo-wiki/config', {
    model: 'fake/fake-1',
    outputDir: 'docs/repo-wiki',
    maxModelPagesPerRun: 24,
    pageTimeoutMs: 30000,
    scanMaxFiles: 100,
  });
  assert.equal(patched.status, 200, patched.text);

  // 生成预览（模型叙述 + 静态事实层）
  const gen = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'generate',
    params: { mode: 'incremental' },
    clientRequestId: 'it-gen-1',
  });
  assert.match(gen.jobId, /^job_/);
  const genSnap = await waitJob(gen.jobId);
  assert.equal(genSnap.status, 'succeeded', JSON.stringify(genSnap.error));
  assert.equal(genSnap.result.kind, 'generate');
  assert.equal(genSnap.result.model, 'fake/fake-1');
  assert.ok(genSnap.result.summary.create >= 6);
  assert.ok(genSnap.result.pages.some((p) => p.kind === 'narrative' && p.action === 'create' && p.staged === true));
  assert.ok(genSnap.staged && genSnap.staged.available);
  const stagedPaths = genSnap.staged.files.map((f) => f.path);
  assert.ok(stagedPaths.includes('_preview.json'));
  assert.ok(stagedPaths.includes('manifest.json'));
  assert.ok(stagedPaths.includes('overview.md'));
  // 预览未写仓库
  assert.equal(existsSync(join(project, 'docs', 'repo-wiki')), false);

  const stagedOverview = await fetch(
    `${baseUrl}/api/plugins/repo-wiki/projects/jobs/${gen.jobId}/staged?path=overview.md`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(stagedOverview.status, 200);
  const stagedOverviewText = await stagedOverview.text();
  assert.match(stagedOverviewText, /项目概览/);
  assert.equal(stagedOverview.headers.get('cache-control'), 'no-store');
  const stagedEscape = await jsonReq(
    'GET',
    `/api/plugins/repo-wiki/projects/jobs/${gen.jobId}/staged?path=${encodeURIComponent('../escape.md')}`,
  );
  assert.equal(stagedEscape.status, 400);

  // 幂等：同 clientRequestId + 同摘要返回已有作业
  const dedup = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'generate',
    params: { mode: 'incremental' },
    clientRequestId: 'it-gen-1',
  });
  assert.equal(dedup.jobId, gen.jobId);
  assert.equal(dedup.deduplicated, true);

  // 应用写入
  const apply1 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'apply',
    params: { previewJobId: gen.jobId },
    clientRequestId: 'it-apply-1',
  });
  const applySnap1 = await waitJob(apply1.jobId);
  assert.equal(applySnap1.status, 'succeeded', JSON.stringify(applySnap1.error));
  assert.equal(applySnap1.result.consumed, true);
  assert.ok(applySnap1.result.applied.length >= 6);
  const wikiDir = join(project, 'docs', 'repo-wiki');
  assert.equal(existsSync(join(wikiDir, 'manifest.json')), true);
  assert.equal(existsSync(join(wikiDir, 'overview.md')), true);
  assert.equal(existsSync(join(wikiDir, 'architecture.md')), true);
  const manifest = JSON.parse(readFileSync(join(wikiDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.pages.length >= 6);
  assert.equal(manifest.lastModel, 'fake/fake-1');
  assert.ok(readFileSync(join(wikiDir, 'architecture.md'), 'utf8').includes('上下文摘要'));

  // 应用后状态 fresh
  const fresh = await queryStatus();
  assert.equal(fresh.generated, true);
  assert.equal(fresh.freshness, 'fresh');
  assert.ok(fresh.pages.length >= 6);
  assert.equal(fresh.pages.every((p) => p.status === 'fresh'), true);

  // 源码变化 → stale；生成增量预览（包含更新的 overview）
  writeFileSync(join(project, 'src', 'extra.ts'), 'export const extra = true;\n');
  writeFileSync(join(project, 'src', 'utils.ts'), 'export function double(x) { return x + x; }\n');
  const stale = await queryStatus();
  assert.equal(stale.freshness, 'stale');
  assert.ok(stale.stalePages.includes('overview'));

  const gen2 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'generate',
    params: { mode: 'incremental' },
    clientRequestId: 'it-gen-2',
  });
  const genSnap2 = await waitJob(gen2.jobId);
  assert.equal(genSnap2.status, 'succeeded', JSON.stringify(genSnap2.error));
  const pendingFiles = genSnap2.staged.files.map((f) => f.path);
  assert.ok(pendingFiles.includes('overview.md'), 'overview should be staged after source changes');
  // 预览后用户手改输出 → apply 冲突跳过并保留用户内容/manifest 旧条目
  writeFileSync(join(wikiDir, 'overview.md'), '# 用户手改\n\n保留我。\n');
  const apply2 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'apply',
    params: { previewJobId: gen2.jobId },
    clientRequestId: 'it-apply-2',
  });
  const applySnap2 = await waitJob(apply2.jobId);
  assert.equal(applySnap2.status, 'succeeded', JSON.stringify(applySnap2.error));
  assert.equal(applySnap2.result.consumed, false);
  assert.deepEqual(applySnap2.result.conflicts.map((c) => c.file), ['overview.md']);
  assert.equal(readFileSync(join(wikiDir, 'overview.md'), 'utf8'), '# 用户手改\n\n保留我。\n');
  const midManifest = JSON.parse(readFileSync(join(wikiDir, 'manifest.json'), 'utf8'));
  assert.equal(midManifest.pages.find((p) => p.id === 'overview').contentHash, manifest.pages.find((p) => p.id === 'overview').contentHash);

  // 显式覆盖冲突页后应用成功并消费暂存
  const apply3 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'apply',
    params: { previewJobId: gen2.jobId, overwritePageIds: ['overview'] },
    clientRequestId: 'it-apply-3',
  });
  const applySnap3 = await waitJob(apply3.jobId);
  assert.equal(applySnap3.status, 'succeeded', JSON.stringify(applySnap3.error));
  assert.equal(applySnap3.result.consumed, true);
  assert.deepEqual(applySnap3.result.applied.map((a) => a.file), ['overview.md']);
  assert.ok(applySnap3.result.alreadyApplied.length > 0);
  assert.notEqual(readFileSync(join(wikiDir, 'overview.md'), 'utf8'), '# 用户手改\n\n保留我。\n');
  const finalStatus = await queryStatus();
  assert.equal(finalStatus.freshness, 'fresh');

  // 应用后暂存不可再读（409）
  const gone = await jsonReq('GET', `/api/plugins/repo-wiki/projects/jobs/${gen2.jobId}/staged?path=overview.md`);
  assert.equal(gone.status, 409);
});

test('repo-wiki 插件：默认 RepoWiki 布局下 status → generate 预览 → apply → fresh → 源码变化增量更新', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'wb-repo-wiki-rw-'));
  const root = join(base, 'wb');
  const project = join(base, 'proj');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'rw-e2e-demo',
      version: '1.0.0',
      main: 'src/index.ts',
      scripts: { test: 'node --test', build: 'tsc' },
      dependencies: { express: '^4.18.0' },
    }),
  );
  writeFileSync(join(project, 'src', 'index.ts'), 'export const value = 1;\n');
  writeFileSync(join(project, 'README.md'), '# RW E2E Demo\n');

  const pluginsDir = join(root, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  cpSync(pluginRoot, join(pluginsDir, 'repo-wiki'), {
    recursive: true,
    filter: (source) => !['.git', 'node_modules', 'test'].includes(basename(source)),
  });

  const token = 'repo-wiki-rw-e2e-secret';
  let daemonRef;
  t.after(async () => {
    await daemonRef?.close();
    rmSync(base, { recursive: true, force: true });
  });
  const daemon = createDaemon({
    config: {
      root,
      port: 0,
      token,
      mode: 'fake',
      agentDir: join(root, 'pi-agent'),
      retryAttempts: 0,
      projectRoots: [project],
      subagents: false,
      subagentMaxConcurrent: 50,
      subagentMaxConcurrentPerSession: 10,
      contextDigest: { ...DEFAULT_DIGEST_CONFIG, enabled: false },
    },
    memory: createMemoryService({ root }),
    pii: createPiiService({ root: join(root, 'pii') }),
    checkpoints: createCheckpointService({ root }),
    plugins: createPluginHost({ dir: pluginsDir }),
    runtime: await createAgentRuntime({ mode: 'fake' }),
    webDist: join(root, 'dist'),
  });
  daemonRef = daemon;
  const port = await daemon.listen(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  async function jsonReq(method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: auth,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed, text };
  }
  async function queryStatus() {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/query', {
      hostId: 'local',
      projectPath: project,
      method: 'status',
      params: {},
    });
    assert.equal(res.status, 200, `status HTTP ${res.status}: ${res.text}`);
    return res.body.result;
  }
  async function submitJob(body) {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/jobs', body);
    assert.equal(res.status, 202, `jobs HTTP ${res.status}: ${res.text}`);
    return res.body;
  }
  async function waitJob(jobId) {
    const deadline = Date.now() + 8000;
    for (;;) {
      const res = await jsonReq('GET', `/api/plugins/repo-wiki/projects/jobs/${jobId}`);
      assert.equal(res.status, 200);
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(res.body.status)) return res.body;
      if (Date.now() > deadline) throw new Error(`job timeout: ${JSON.stringify(res.body)}`);
      await sleep(25);
    }
  }

  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    const res = await jsonReq('POST', '/api/plugins/repo-wiki/projects/query', {
      hostId: 'local',
      projectPath: project,
      method: 'status',
      params: {},
    });
    if (res.status === 200) {
      ready = true;
      assert.equal(res.body.result.freshness, 'not-generated');
      break;
    }
    await sleep(100);
  }
  assert.equal(ready, true, 'repo-wiki 服务插件未在超时内激活');

  // 默认配置（未配置模型）走 RepoWiki 派生布局
  const gen = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'generate',
    params: { mode: 'incremental' },
    clientRequestId: 'rw-it-gen-1',
  });
  const genSnap = await waitJob(gen.jobId);
  assert.equal(genSnap.status, 'succeeded', JSON.stringify(genSnap.error));
  assert.equal(genSnap.result.repoWiki.origin, 'derived');
  assert.ok(genSnap.result.summary.create >= 6);
  const stagedPaths = genSnap.staged.files.map((f) => f.path);
  assert.ok(stagedPaths.includes('_preview.json'));
  assert.ok(stagedPaths.includes('manifest.json'));
  assert.ok(stagedPaths.includes('meta/repowiki-metadata.json'));
  assert.ok(stagedPaths.includes('content/项目概览与核心概念.md'));
  assert.equal(existsSync(join(project, '.qoder', 'repowiki', 'zh')), false);

  const stagedMeta = await fetch(
    `${baseUrl}/api/plugins/repo-wiki/projects/jobs/${gen.jobId}/staged?path=${encodeURIComponent('meta/repowiki-metadata.json')}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(stagedMeta.status, 200);
  const stagedMetaObj = await stagedMeta.json();
  assert.deepEqual(Object.keys(stagedMetaObj).sort(), ['knowledge_relations', 'wiki_catalogs', 'wiki_items', 'wiki_repo']);
  assert.ok(stagedMetaObj.wiki_catalogs.some((c) => c.name === '项目概览与核心概念'));
  const stagedPage = await fetch(
    `${baseUrl}/api/plugins/repo-wiki/projects/jobs/${gen.jobId}/staged?path=${encodeURIComponent('content/项目概览与核心概念.md')}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(stagedPage.status, 200);
  const stagedPageText = await stagedPage.text();
  assert.match(stagedPageText, /^# 项目概览与核心概念/);
  assert.ok(stagedPageText.includes('<cite>'));
  assert.ok(stagedPageText.includes('## 目录'));

  const apply1 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'apply',
    params: { previewJobId: gen.jobId },
    clientRequestId: 'rw-it-apply-1',
  });
  const applySnap1 = await waitJob(apply1.jobId);
  assert.equal(applySnap1.status, 'succeeded', JSON.stringify(applySnap1.error));
  assert.equal(applySnap1.result.consumed, true);
  assert.equal(applySnap1.result.conflicts.length, 0);
  const wikiDir = join(project, '.qoder', 'repowiki', 'zh');
  assert.deepEqual(readdirSync(wikiDir).sort(), ['content', 'meta']);
  assert.equal(existsSync(join(wikiDir, 'meta', 'repowiki-metadata.json')), true);
  assert.equal(existsSync(join(wikiDir, 'content', '项目概览与核心概念.md')), true);
  const projectsDir = join(root, 'plugin-jobs', 'repo-wiki', 'projects');
  const projectKeys = readdirSync(projectsDir);
  assert.equal(projectKeys.length, 1);
  const state = JSON.parse(readFileSync(join(projectsDir, projectKeys[0], 'state', 'repowiki-manifest.json'), 'utf8'));
  assert.equal(state.schemaVersion, 1);
  const manifest = JSON.parse(state.text);
  assert.ok(manifest.pages.some((p) => p.file === 'meta/repowiki-metadata.json' && p.kind === 'artifact'));
  assert.ok(manifest.pages.every((p) => p.kind === 'artifact' || Number.isInteger(p.depth)));

  const fresh = await queryStatus();
  assert.equal(fresh.manifestStatus, 'ok');
  assert.equal(fresh.freshness, 'fresh');
  assert.ok(fresh.pages.length >= 6);
  assert.equal(fresh.pages.every((p) => p.status === 'fresh'), true);
  assert.ok(fresh.pages.some((p) => p.kind === 'artifact' && p.file === 'meta/repowiki-metadata.json'));
  const navPages = fresh.pages.filter((p) => p.kind !== 'artifact');
  assert.ok(navPages.length > 0);
  // The model-free fixture generates only top-level fact pages.
  for (const page of navPages) {
    assert.equal(page.depth, 0, page.file);
    assert.equal(page.parentId, undefined, page.file);
    assert.ok(Number.isInteger(page.order), page.file);
  }

  // 源码变化 → stale → 增量生成只更新受影响主题与元数据
  writeFileSync(join(project, 'src', 'index.ts'), 'export const value = 2;\nexport const extra = 3;\n');
  writeFileSync(join(project, '.env'), 'TEST_SECRET=fixture\n');
  const querySource = (params) => jsonReq('POST', '/api/plugins/repo-wiki/projects/query', {
    hostId: 'local', projectPath: project, method: 'source', params,
  });
  const source = await querySource({ path: 'src/index.ts', startLine: 2, endLine: 2 });
  assert.equal(source.status, 200, source.text);
  assert.deepEqual(source.body.result, { path: 'src/index.ts', text: '2  export const extra = 3;', startLine: 2, truncated: false });
  for (const path of ['.env', '../proj/src/index.ts', '.qoder/repowiki/zh/manifest.json']) {
    const denied = await querySource({ path });
    assert.ok(denied.status >= 400, denied.text);
    assert.equal(denied.body.result, undefined);
  }
  const stale = await queryStatus();
  assert.equal(stale.freshness, 'stale');
  assert.ok(stale.stalePages.includes('overview'));
  const gen2 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'generate',
    params: { mode: 'incremental' },
    clientRequestId: 'rw-it-gen-2',
  });
  const genSnap2 = await waitJob(gen2.jobId);
  assert.equal(genSnap2.status, 'succeeded', JSON.stringify(genSnap2.error));
  const pending = genSnap2.staged.files.map((f) => f.path);
  assert.ok(pending.includes('content/项目概览与核心概念.md'));
  assert.ok(pending.includes('meta/repowiki-metadata.json'));
  assert.ok(genSnap2.result.summary.unchanged >= 1);
  const apply2 = await submitJob({
    hostId: 'local',
    projectPath: project,
    op: 'apply',
    params: { previewJobId: gen2.jobId },
    clientRequestId: 'rw-it-apply-2',
  });
  const applySnap2 = await waitJob(apply2.jobId);
  assert.equal(applySnap2.status, 'succeeded', JSON.stringify(applySnap2.error));
  assert.equal(applySnap2.result.consumed, true);
  const finalStatus = await queryStatus();
  assert.equal(finalStatus.freshness, 'fresh');
});
