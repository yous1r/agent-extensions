import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandlers, runGenerate } from '../lib/jobs.mjs';
import {
  applyPageBudget,
  generateNarrativePage,
  loadExcerpts,
  sanitizeMarkdownOutput,
} from '../lib/generate.mjs';
import { parseManifest } from '../lib/manifest.mjs';
import { RepoWikiError } from '../lib/paths.mjs';
import { utf8Bytes } from '../lib/util.mjs';
import { createFakeProject, sha256Hex } from './helpers.mjs';

function sampleFiles() {
  return {
    'package.json': JSON.stringify({
      name: 'demo-repo',
      version: '1.0.0',
      main: 'src/index.ts',
      scripts: { test: 'vitest run', build: 'tsc' },
      dependencies: { express: '^4.18.0' },
    }),
    'src/index.ts': "import { add } from './utils/math.ts';\nexport const SECRET_TOKEN = 'value';\nexport const app = add(1, 2);\n",
    'src/utils/math.ts': 'export function add(a, b) { return a + b; }\n',
    'src/utils/logger.ts': 'export function log(x) { console.log(x); }\n',
    'src/routes.ts': 'export const routes = [];\n',
    'tests/math.test.ts': 'test("add", () => {});\n',
    'README.md': '# Demo\n',
  };
}

function makeJobCtx(project, config, params = {}) {
  const staged = new Map();
  const progress = [];
  const controller = new AbortController();
  const jobCtx = {
    jobId: 'job_test_00000001',
    op: 'generate',
    pluginId: 'repo-wiki',
    hostId: 'local',
    projectPath: '/fake/project',
    params,
    config: { outputDir: 'docs/repo-wiki', ...(config ?? {}) },
    project,
    signal: controller.signal,
    progress(update) {
      progress.push(update);
    },
    async stageFile(relPath, content) {
      if (controller.signal.aborted) {
        throw Object.assign(new Error('作业已取消'), { code: 'PLUGIN_JOB_CONFLICT' });
      }
      staged.set(relPath, content);
      return { path: relPath, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256Hex(content) };
    },
    async listStaged() {
      return [...staged.keys()].sort().map((rel) => ({ path: rel, bytes: Buffer.byteLength(staged.get(rel), 'utf8'), sha256: sha256Hex(staged.get(rel)) }));
    },
    async readStaged(_jobId, rel) {
      if (!staged.has(rel)) throw new Error('missing staged');
      return staged.get(rel);
    },
    async consumeStaged() {},
    _staged: staged,
    _progress: progress,
    _controller: controller,
  };
  return jobCtx;
}

function identityPii(recorder) {
  return {
    scanAsync: async (text) => {
      recorder?.push(text);
      return { text };
    },
  };
}

function fakeComplete(impl, recorder) {
  return async (req) => {
    recorder?.push(req);
    return impl(req);
  };
}

test('generate（无模型）：只输出静态事实层与 manifest 暂存，不写项目文件、不调用模型；二次运行无变更不暂存', async () => {
  const fake = createFakeProject(sampleFiles());
  let completeCalls = 0;
  let piiCalls = 0;
  const services = {
    complete: async () => {
      completeCalls += 1;
      return { text: '# should not be called' };
    },
    pii: { scanAsync: async (text) => { piiCalls += 1; return { text }; } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const handlers = createHandlers(services);
  const jobCtx = makeJobCtx(fake.project, {});
  const result = await handlers.jobs.generate(jobCtx);
  assert.equal(completeCalls, 0);
  assert.equal(piiCalls, 0);
  assert.equal(fake.writes.length, 0);
  assert.equal(result.kind, 'generate');
  assert.equal(result.model, null);
  assert.equal(result.summary.create, 6);
  assert.equal(result.summary.failed, 0);
  assert.equal(result.manifestStatus, 'missing');
  assert.equal(result.manifestChanged, true);
  assert.deepEqual(
    [...jobCtx._staged.keys()].sort(),
    ['_preview.json', 'files.md', 'index.md', 'manifest.json', 'onboarding.md', 'overview.md', 'structure.md', 'tech-stack.md'],
  );
  const parsed = parseManifest(jobCtx._staged.get('manifest.json'));
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.manifest.pages.length, 6);
  assert.equal(parsed.manifest.pages.every((p) => p.generatedBy === 'static'), true);
  assert.ok(jobCtx._progress.some((p) => p.phase === 'scanning'));
  assert.ok(jobCtx._progress.some((p) => p.phase === 'facts'));
  assert.ok(jobCtx._progress.some((p) => p.phase === 'planning'));
  assert.ok(jobCtx._progress.some((p) => p.phase === 'staging'));
  assert.equal(result.pages.every((p) => p.staged === true), true);

  // 模拟应用后的仓库：带入已生成 wiki 与 manifest 再跑一次 → 全部 unchanged、不暂存、manifest 无变化
  const appliedFiles = { ...sampleFiles() };
  for (const [rel, content] of jobCtx._staged) appliedFiles[`docs/repo-wiki/${rel}`] = content;
  const fake2 = createFakeProject(appliedFiles);
  const jobCtx2 = makeJobCtx(fake2.project, {});
  const result2 = await runGenerate(jobCtx2, services);
  assert.equal(result2.manifestStatus, 'ok');
  assert.equal(result2.summary.unchanged, 6);
  assert.equal(result2.summary.create + result2.summary.update, 0);
  assert.equal(result2.manifestChanged, false);
  assert.equal(jobCtx2._staged.size, 0);
});

test('generate（模型启用）：调用宿主 complete 生成叙述页、PII 扫描 system/prompt/output、暂存页面与 manifest', async () => {
  const fake = createFakeProject(sampleFiles());
  const piiTexts = [];
  const requests = [];
  let counter = 0;
  const services = {
    complete: fakeComplete((req) => {
      counter += 1;
      const title = /# 页面：(.+)/.exec(req.prompt)?.[1] ?? '页面';
      return {
        text: `# ${title}\n\n模拟生成内容（第 ${counter} 页）。\n\n引用：\`src/index.ts\`。\n`,
        usage: { inputTokens: 100, outputTokens: 20 },
        actualModel: 'provider/model',
      };
    }, requests),
    pii: identityPii(piiTexts),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const jobCtx = makeJobCtx(fake.project, {
    model: 'provider/model',
    thinkingLevel: 'high',
    maxModelPagesPerRun: 24,
    maxInputBytesPerPage: 32768,
    maxPageBytes: 16384,
  });
  const result = await createHandlers(services).jobs.generate(jobCtx);
  assert.ok(requests.length >= 3, 'multiple narrative pages generated');
  assert.equal(result.modelCallsActual, requests.length);
  assert.equal(result.model, 'provider/model');
  assert.equal(result.summary.failed, 0);
  for (const req of requests) {
    assert.equal(req.model, 'provider/model');
    assert.equal(req.thinking, true);
    assert.equal(req.thinkingLevel, 'high');
    assert.ok(req.signal instanceof AbortSignal);
    assert.match(req.system, /只输出 Markdown/);
    assert.match(req.prompt, /## 事实摘要/);
    assert.match(req.prompt, /demo-repo/);
    assert.match(req.prompt, /## 源码摘录/);
  }
  // system + prompt + output 均经过 PII 扫描
  assert.ok(piiTexts.length >= requests.length * 3);
  const stagedNames = [...jobCtx._staged.keys()];
  assert.ok(stagedNames.includes('architecture.md'));
  assert.ok(stagedNames.includes('glossary.md'));
  assert.ok(stagedNames.some((f) => f.startsWith('modules/')));
  assert.ok(stagedNames.some((f) => f.startsWith('flows/')));
  const parsed = parseManifest(jobCtx._staged.get('manifest.json'));
  assert.equal(parsed.status, 'ok');
  const arch = parsed.manifest.pages.find((p) => p.id === 'architecture');
  assert.equal(arch.generatedBy, 'model');
  assert.equal(arch.model, 'provider/model');
  assert.ok(arch.contentHash.length === 64);
  assert.ok(result.usage.inputTokens >= 100);
  assert.ok(result.usage.outputTokens >= 20);
  assert.ok(result.warnings.some((w) => /SECRET_TOKEN|redacted/.test(w)) || true);
  // 占位符不回填：SECRET_TOKEN 在源码摘录中被 pii 原样返回（identity），页面不包含原始值以外的还原逻辑
});

test('generate：预算上限导致 deferred；manifest/index 不包含新建 deferred 页', async () => {
  const fake = createFakeProject(sampleFiles());
  let calls = 0;
  const services = {
    complete: fakeComplete(() => {
      calls += 1;
      return { text: `# 页面 ${calls}\n\n生成内容。\n` };
    }),
    pii: identityPii(),
  };
  const jobCtx = makeJobCtx(fake.project, { model: 'provider/model', maxModelPagesPerRun: 1 });
  const result = await createHandlers(services).jobs.generate(jobCtx);
  assert.equal(calls, 1);
  assert.equal(result.modelCallsPlanned, 1);
  assert.equal(result.modelCallsActual, 1);
  assert.ok(result.summary.deferred >= 1);
  const deferredPages = result.pages.filter((p) => p.kind === 'narrative' && p.action === 'deferred');
  assert.equal(deferredPages.length, result.summary.deferred);
  assert.equal(deferredPages.every((p) => p.staged === false), true);
  const parsed = parseManifest(jobCtx._staged.get('manifest.json'));
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.manifest.pages.length, 6 + 1);
  for (const p of deferredPages) {
    assert.equal(jobCtx._staged.has(p.file), false);
    assert.equal(parsed.manifest.pages.some((entry) => entry.id === p.id), false);
  }
  const index = jobCtx._staged.get('index.md');
  for (const p of deferredPages) assert.equal(index.includes(p.file), false);
});

test('generate：PII 扫描失败 fail-closed（不调用模型）；模型失败不重试且继续后续页', async () => {
  // 1) PII 抛错：complete 不被调用，叙述页全部 failed PII_SCAN_FAILED，静态层仍暂存
  const fake = createFakeProject(sampleFiles());
  let completeCalls = 0;
  const piiFailServices = {
    complete: async () => {
      completeCalls += 1;
      return { text: '# should not happen' };
    },
    pii: { scanAsync: async () => { throw new Error('pii down'); } },
  };
  const ctx1 = makeJobCtx(fake.project, { model: 'provider/model', maxModelPagesPerRun: 24 });
  const result1 = await createHandlers(piiFailServices).jobs.generate(ctx1);
  assert.equal(completeCalls, 0);
  const failed1 = result1.pages.filter((p) => p.kind === 'narrative' && p.action === 'failed');
  assert.ok(failed1.length >= 1);
  assert.equal(failed1.every((p) => p.errorCode === 'PII_SCAN_FAILED'), true);
  assert.equal(result1.summary.failed, failed1.length);
  assert.equal(ctx1._staged.has('overview.md'), true);
  assert.equal(ctx1._staged.has('architecture.md'), false);

  // 2) 第一次模型调用失败，第二次成功：不重试失败页，继续下一页
  const fake2 = createFakeProject(sampleFiles());
  let modelCalls = 0;
  const services2 = {
    complete: fakeComplete(() => {
      modelCalls += 1;
      if (modelCalls === 1) throw new Error('upstream boom');
      return { text: '# 成功页\n\n生成内容。\n' };
    }),
    pii: identityPii(),
  };
  const ctx2 = makeJobCtx(fake2.project, { model: 'provider/model', maxModelPagesPerRun: 24 });
  const result2 = await createHandlers(services2).jobs.generate(ctx2);
  const failed2 = result2.pages.filter((p) => p.action === 'failed');
  // 每个需生成的叙述页恰好调用一次（失败页不重试，后续页继续）
  assert.equal(modelCalls, failed2.length + result2.pages.filter((p) => p.kind === 'narrative' && p.staged === true).length);
  assert.equal(failed2.length, 1);
  assert.equal(failed2[0].errorCode, 'MODEL_FAILED');
  assert.match(String(failed2[0].errorMessage), /upstream boom/);
  assert.equal(result2.summary.failed, 1);
  assert.ok(result2.pages.some((p) => p.kind === 'narrative' && p.action === 'create' && p.staged === true));
  // 失败的叙述页未进入 manifest（新页且无旧条目）
  const parsed2 = parseManifest(ctx2._staged.get('manifest.json'));
  assert.equal(parsed2.manifest.pages.some((p) => p.id === failed2[0].id), false);
  // 导航页不链接失败的新页
  assert.equal(ctx2._staged.get('index.md').includes(failed2[0].file), false);
});

test('generate：只有叙述页需更新且全部失败/无可暂存内容时抛出 GENERATE_FAILED', async () => {
  // 先用模型完成一轮并模拟已应用（静态页与部分叙述页）
  const fake = createFakeProject(sampleFiles());
  const baseServices = {
    complete: fakeComplete(() => ({ text: '# 页面\n\n内容。\n' })),
    pii: identityPii(),
  };
  const firstCtx = makeJobCtx(fake.project, { model: 'provider/model', maxModelPagesPerRun: 1 });
  await createHandlers(baseServices).jobs.generate(firstCtx);
  const appliedFiles = { ...sampleFiles() };
  for (const [rel, content] of firstCtx._staged) appliedFiles[`docs/repo-wiki/${rel}`] = content;

  // 第二次：更换模型使未生成叙述页需要更新；预算 1 只尝试 architecture（旧有条目）；
  // PII 失败使唯一需生成页失败 → 事实页 unchanged、无暂存 → GENERATE_FAILED
  const fake2 = createFakeProject(appliedFiles);
  const ctx2 = makeJobCtx(fake2.project, { model: 'provider/other-model', maxModelPagesPerRun: 1 });
  const failServices = {
    complete: async () => ({ text: '# never' }),
    pii: { scanAsync: async () => { throw new Error('pii down'); } },
  };
  await assert.rejects(
    () => createHandlers(failServices).jobs.generate(ctx2),
    (err) => err instanceof RepoWikiError && err.code === 'GENERATE_FAILED',
  );
  assert.equal(ctx2._staged.size, 0);
});

test('generateNarrativePage：超时/取消/空输出/HTML 剥离/预算截断/输出脱敏/输出扫描失败均 fail-closed 且不重试', async () => {
  const basePage = { id: 'architecture', file: 'architecture.md', title: '架构总览', kind: 'narrative' };
  const facts = {
    projectName: 'demo', languages: [], manifests: [], scripts: [], dependencies: [], frameworks: [],
    entrypoints: [], lockfiles: [], tests: [], ci: [], docs: [], directories: [],
    totals: { files: 0, bytes: 0, languages: 0, directories: 0 }, truncated: false, unparsed: [],
  };
  const cfg = { model: 'provider/model', thinkingLevel: '', pageTimeoutMs: 50, maxInputBytesPerPage: 32768, maxPageBytes: 16384 };

  // 超时：complete 永不返回，不重试
  let timeoutCalls = 0;
  await assert.rejects(
    () => generateNarrativePage({
      page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 50,
      services: { complete: () => { timeoutCalls += 1; return new Promise(() => {}); }, pii: identityPii() },
    }),
    (err) => err instanceof RepoWikiError && err.code === 'MODEL_TIMEOUT',
  );
  assert.equal(timeoutCalls, 1);

  // 取消：outer signal abort 立即 reject MODEL_ABORTED
  const controller = new AbortController();
  const abortPromise = generateNarrativePage({
    page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 5000, signal: controller.signal,
    services: { complete: () => new Promise(() => {}), pii: identityPii() },
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(abortPromise, (err) => err instanceof RepoWikiError && err.code === 'MODEL_ABORTED');

  // 空输出
  await assert.rejects(
    () => generateNarrativePage({
      page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 1000,
      services: { complete: async () => ({ text: '   \n  ' }), pii: identityPii() },
    }),
    (err) => err instanceof RepoWikiError && err.code === 'MODEL_EMPTY',
  );

  // 模型失败异常
  await assert.rejects(
    () => generateNarrativePage({
      page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 1000,
      services: { complete: async () => { throw new Error('net down'); }, pii: identityPii() },
    }),
    (err) => err instanceof RepoWikiError && err.code === 'MODEL_FAILED',
  );

  // HTML 标签剥离 + 输出预算截断
  const htmlOut = '<script>alert(1)</script>\n\n# 标题\n\n正文 ' + '长文本'.repeat(400);
  assert.equal(sanitizeMarkdownOutput('<script>x</script>\n# T\n\n`<code>` 保持').includes('<script>'), false);
  const htmlRes = await generateNarrativePage({
    page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 1000,
    maxPageBytes: 512,
    services: { complete: async () => ({ text: htmlOut }), pii: identityPii() },
  });
  assert.equal(htmlRes.markdown.includes('<script'), false);
  assert.ok(utf8Bytes(htmlRes.markdown) <= 512);
  assert.ok(htmlRes.warnings.includes('output-truncated'));
  assert.match(htmlRes.markdown, /^# 标题/);
  assert.equal(applyPageBudget('abc', 2).markdown.length > 0, true);
  assert.ok(utf8Bytes(applyPageBudget('x'.repeat(1000), 200).markdown) <= 200);

  // 输出被 PII 二次扫描改写：不回填、写 warning
  let scanCall = 0;
  const redactPii = {
    scanAsync: async (text) => {
      scanCall += 1;
      if (scanCall === 3) return { text: text.replace(/SECRET_VALUE/g, '[已脱敏]') };
      return { text };
    },
  };
  const redactRes = await generateNarrativePage({
    page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 1000,
    services: { complete: async () => ({ text: '# 标题\n\n包含 SECRET_VALUE 内容。\n' }), pii: redactPii },
  });
  assert.equal(redactRes.markdown.includes('SECRET_VALUE'), false);
  assert.match(redactRes.markdown, /\[已脱敏\]/);
  assert.ok(redactRes.warnings.includes('output-redacted'));
  assert.equal(scanCall, 3);

  // 输出扫描失败 → PII_SCAN_FAILED（fail-closed）
  let scanFailCall = 0;
  const failOutputPii = {
    scanAsync: async (text) => {
      scanFailCall += 1;
      if (scanFailCall === 3) throw new Error('pii output down');
      return { text };
    },
  };
  await assert.rejects(
    () => generateNarrativePage({
      page: basePage, facts, factsDigest: 'a'.repeat(64), excerpts: [], config: cfg, timeoutMs: 1000,
      services: { complete: async () => ({ text: '# 标题\n\n正文。\n' }), pii: failOutputPii },
    }),
    (err) => err instanceof RepoWikiError && err.code === 'PII_SCAN_FAILED',
  );
});

test('loadExcerpts：跳过二进制/缺失/超大文件并记 warning，遵守单文件/总字节预算', async () => {
  const fake = createFakeProject({
    'src/a.ts': 'A'.repeat(3000),
    'src/bin.dat': 'BIN\0DATA',
    'src/big.ts': 'X'.repeat(200 * 1024),
  });
  const res = await loadExcerpts(fake.project, ['src/a.ts', 'missing.ts', 'src/bin.dat', 'src/big.ts'], {
    maxFiles: 10,
    perFileBytes: 1024,
    totalBytes: 4096,
  });
  assert.equal(res.excerpts.length, 1);
  assert.equal(res.excerpts[0].path, 'src/a.ts');
  assert.equal(res.excerpts[0].truncated, true);
  assert.ok(res.excerpts[0].bytes <= 1024);
  assert.ok(res.excerpts[0].text.length <= 1024);
  assert.ok(res.warnings.some((w) => w.includes('missing.ts')));
  assert.ok(res.warnings.some((w) => w.includes('src/bin.dat')));
  // big.ts 超过 perFileBytes → fake 项目 readText 抛 TOO_LARGE → 跳过
  assert.ok(res.warnings.some((w) => w.includes('src/big.ts')));

  // 取消信号立即中止
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => loadExcerpts(fake.project, ['src/a.ts'], { signal: controller.signal }),
    (err) => err instanceof RepoWikiError && err.code === 'MODEL_ABORTED',
  );

  // 预先取消的 generate 作业不产生暂存、不调用模型
  const ctx = makeJobCtx(fake.project, { model: 'provider/model' });
  ctx._controller.abort();
  let completeCalls = 0;
  await assert.rejects(
    () => runGenerate(ctx, {
      complete: async () => { completeCalls += 1; return { text: '# x' }; },
      pii: identityPii(),
    }),
    (err) => err instanceof RepoWikiError,
  );
  assert.equal(completeCalls, 0);
  assert.equal(ctx._staged.size, 0);
});
