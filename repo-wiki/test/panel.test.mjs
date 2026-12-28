import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const panelPath = fileURLToPath(new URL('../panel.js', import.meta.url));
const panelSrc = readFileSync(panelPath, 'utf8');

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createMockSolid() {
  const effects = [];
  const settled = [];
  let currentDeps = null;
  function createSignal(initial) {
    let value = initial;
    const subs = new Set();
    const get = () => {
      if (currentDeps) subs.add(currentDeps);
      return value;
    };
    const set = (next) => {
      const resolved = typeof next === 'function' ? next(value) : next;
      if (Object.is(resolved, value)) return value;
      value = resolved;
      for (const eff of [...subs]) eff.dirty = true;
      flush();
      return value;
    };
    return [get, set];
  }
  function runEffect(eff) {
    if (eff.disposed) return;
    eff.dirty = false;
    const prev = currentDeps;
    currentDeps = eff;
    let nextVal;
    try {
      nextVal = eff.compute();
    } finally {
      currentDeps = prev;
    }
    const same = eff.hasRun && JSON.stringify(nextVal) === JSON.stringify(eff.prevVal);
    if (same) return;
    if (typeof eff.cleanup === 'function') {
      const fn = eff.cleanup;
      eff.cleanup = null;
      fn();
    }
    eff.prevVal = nextVal;
    eff.hasRun = true;
    const ret = eff.effect(nextVal);
    eff.cleanup = typeof ret === 'function' ? ret : null;
  }
  function flush() {
    for (const eff of [...effects]) {
      if (!eff.disposed && (eff.dirty || !eff.hasRun)) runEffect(eff);
    }
  }
  function createEffect(compute, effect) {
    const eff = { compute, effect, prevVal: undefined, hasRun: false, dirty: true, cleanup: null, disposed: false };
    effects.push(eff);
    runEffect(eff);
  }
  function onSettled(cb) {
    const ret = cb();
    if (typeof ret === 'function') settled.push(ret);
  }
  return {
    solid: { createSignal, createEffect, onSettled },
    disposeAll() {
      for (const eff of [...effects].reverse()) {
        eff.disposed = true;
        if (typeof eff.cleanup === 'function') {
          const fn = eff.cleanup;
          eff.cleanup = null;
          fn();
        }
      }
      for (const fn of settled.reverse()) fn();
      settled.length = 0;
    },
    disposeEffects() {
      for (const eff of [...effects].reverse()) {
        eff.disposed = true;
        if (typeof eff.cleanup === 'function') {
          const fn = eff.cleanup;
          eff.cleanup = null;
          fn();
        }
      }
    },
  };
}

function traverse(node, visitor, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) traverse(item, visitor, out);
    return out;
  }
  if (typeof node.tag === 'string') {
    if (visitor(node)) out.push(node);
    for (const child of node.children || []) traverse(child, visitor, out);
  }
  return out;
}

function mountPanelHarness({ pendingQueries = new Map(), apiOverrides = {} } = {}) {
  const rt = createMockSolid();
  const hook = {};
  const intervals = new Map();
  const timeouts = new Map();
  const docListeners = new Set();
  const calls = [];
  const statusByProject = new Map();
  const jobsList = [];
  const jobDetails = new Map();
  const tabSignals = {
    hostId: rt.solid.createSignal('local'),
    projectPath: rt.solid.createSignal('D:/proj-a'),
  };
  let visibilityState = 'visible';
  let component = null;
  let configValues = {
    model: '',
    thinkingLevel: '',
    outputDir: 'docs/repo-wiki',
    maxModelPagesPerRun: 24,
  };
  let nextJobSeq = 0;

  const status = (projectPath, overrides = {}) => {
    const result = {
      schemaVersion: 1,
      outputDir: 'docs/repo-wiki',
      generated: false,
      manifestStatus: 'missing',
      freshness: 'not-generated',
      generatedAt: null,
      model: null,
      modelDisabled: true,
      config: { model: '', thinkingLevel: '', outputDir: 'docs/repo-wiki' },
      stalePages: [],
      pages: [],
      warnings: [],
      ...overrides,
    };
    statusByProject.set(projectPath, result);
    return result;
  };

  function mockH(tag, props = {}, ...children) {
    const resolvedProps = {};
    for (const [key, value] of Object.entries(props || {})) {
      if (typeof value === 'function' && !(key.startsWith('on') && key.length > 2) && key !== 'ref') {
        try {
          resolvedProps[key] = value();
        } catch {
          resolvedProps[key] = undefined;
        }
      } else {
        resolvedProps[key] = value;
      }
    }
    const resolvedChildren = [];
    const pushChild = (child) => {
      if (child === null || child === undefined || child === false || child === true) return;
      if (typeof child === 'function') {
        try {
          pushChild(child());
        } catch {
          // ignore reactive child errors in static harness
        }
        return;
      }
      if (Array.isArray(child)) {
        for (const item of child) pushChild(item);
        return;
      }
      if (typeof child === 'object' && typeof child.tag === 'string') {
        resolvedChildren.push(child);
        return;
      }
      resolvedChildren.push(String(child));
    };
    for (const child of children) pushChild(child);
    return { tag: String(tag), props: resolvedProps, children: resolvedChildren };
  }

  const wb = {
    pluginApiVersion: 2,
    solid: rt.solid,
    h: mockH,
    usePanelVisible: () => panelVisible,
    registerPanel: (mod) => {
      component = mod.component;
    },
    api: async (path, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      calls.push({ method, path, init });
      if (apiOverrides.onApi) {
        const custom = await apiOverrides.onApi({ method, path, init, wbState: harness });
        if (custom !== undefined) return custom;
      }
      if (path === '/api/plugins/repo-wiki/config') {
        return { pluginId: 'repo-wiki', editable: true, values: { ...configValues } };
      }
      if (path === '/api/plugins/repo-wiki/projects/query') {
        const body = JSON.parse(init.body || '{}');
        if (body.method === 'source') return { ok: true, result: await apiOverrides.source?.(body.params) };
        const pendingKey = pendingQueries.get(body.projectPath);
        if (pendingKey !== undefined) {
          return new Promise((resolve) => {
            pendingKey.push((value) => resolve(value));
          });
        }
        const result = statusByProject.get(body.projectPath) || status(body.projectPath);
        return { ok: true, result };
      }
      if (path.startsWith('/api/plugins/repo-wiki/projects/jobs?')) {
        return { jobs: jobsList.map((j) => ({ ...j })) };
      }
      if (path === '/api/plugins/repo-wiki/projects/jobs' && method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        nextJobSeq += 1;
        const jobId = `job_${String(nextJobSeq).padStart(4, '0')}`;
        if (apiOverrides.onJobStart) {
          const override = await apiOverrides.onJobStart(body, jobId);
          if (override !== undefined) return override;
        }
        const detail = {
          jobId,
          pluginId: 'repo-wiki',
          op: body.op,
          hostId: body.hostId || 'local',
          projectPath: body.projectPath,
          clientRequestId: body.clientRequestId,
          status: 'running',
          phase: 'scanning',
          progress: { done: 0, total: 1 },
          createdAt: new Date().toISOString(),
          params: body.params,
          result: null,
          error: null,
          staged: null,
        };
        jobDetails.set(jobId, detail);
        jobsList.unshift({ ...detail });
        return { jobId, status: 'queued', clientRequestId: body.clientRequestId };
      }
      const jobMatch = /^\/api\/plugins\/repo-wiki\/projects\/jobs\/([^/]+)(\/cancel|\/staged)?$/.exec(path);
      if (jobMatch) {
        const id = decodeURIComponent(jobMatch[1]);
        const suffix = jobMatch[2] || '';
        if (suffix === '/cancel') {
          const detail = jobDetails.get(id);
          const patch = {
            status: 'cancelled',
            error: { code: 'CANCELLED', message: '用户取消作业' },
            finishedAt: new Date().toISOString(),
          };
          if (detail) Object.assign(detail, patch);
          const summary = jobsList.find((j) => j.jobId === id);
          if (summary) Object.assign(summary, patch);
          return { ok: true, jobId: id, status: 'cancelled' };
        }
        if (suffix === '/staged' && method === 'DELETE') {
          const detail = jobDetails.get(id);
          if (detail) {
            detail.staged = null;
            detail.stagedAvailable = false;
          }
          const summary = jobsList.find((j) => j.jobId === id);
          if (summary) {
            summary.staged = null;
            summary.stagedAvailable = false;
          }
          return { ok: true };
        }
        if (suffix === '') {
          const detail = jobDetails.get(id);
          if (!detail) throw new Error(`HTTP 404 /jobs/${id}`);
          if (apiOverrides.jobDetail) {
            const custom = await apiOverrides.jobDetail(detail, id);
            if (custom !== undefined) return custom;
          }
          return { ...detail };
        }
      }
      if (path.startsWith('/api/file?')) {
        const params = new URLSearchParams(path.split('?')[1]);
        const abs = params.get('path') || '';
        if (apiOverrides.fileContent) {
          const custom = await apiOverrides.fileContent(abs);
          if (custom !== undefined) return custom;
        }
        return { path: abs, binary: false, truncated: false, text: `# 文件内容\n\n${abs}\n` };
      }
      return {};
    },
    apiBlob: async (path) => {
      calls.push({ method: 'BLOB', path });
      if (apiOverrides.blobContent) {
        const custom = await apiOverrides.blobContent(path);
        if (custom !== undefined) {
          return { text: async () => custom };
        }
      }
      return { text: async () => `# 预览稿\n\n${path}\n` };
    },
  };

  const [panelVisible, setPanelVisible] = rt.solid.createSignal(true);
  const timers = [];
  const documentMock = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (event, fn) => {
      if (event === 'visibilitychange') docListeners.add(fn);
    },
    removeEventListener: (event, fn) => {
      if (event === 'visibilitychange') docListeners.delete(fn);
    },
  };
  const winMock = {
    workbench: wb,
    setInterval: (fn, ms) => {
      const id = `int-${intervals.size + 1}-${Date.now()}`;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    setTimeout: (fn, ms) => {
      const id = `to-${timeouts.size + 1}-${Date.now()}`;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
    },
  };
  winMock.__repoWikiTestHook = hook;
  const context = {
    window: winMock,
    document: documentMock,
    console,
    Promise,
    URL,
    URLSearchParams,
    AbortController,
    crypto: globalThis.crypto,
    navigator: { clipboard: { writeText: async () => {} } },
    setImmediate,
    clearTimeout,
    setTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(panelSrc, context);
  assert.equal(typeof component, 'function', 'panel must register component');
  assert.equal(typeof hook.createPanelController, 'function');

  const props = {
    tab: {
      get hostId() {
        return tabSignals.hostId[0]();
      },
      get projectPath() {
        return tabSignals.projectPath[0]();
      },
    },
  };

  let controller = null;
  function createController() {
    controller = hook.createPanelController(props, panelVisible);
    controller.mountLifecycle();
    return controller;
  }

  const harness = {
    hook,
    context,
    rt,
    wb,
    props,
    calls,
    intervals,
    timeouts,
    docListeners,
    jobsList,
    jobDetails,
    statusByProject,
    get component() {
      return component;
    },
    get controller() {
      return controller;
    },
    createController,
    setPanelVisible: (v) => setPanelVisible(v),
    setHostId: (v) => tabSignals.hostId[1](v),
    setProjectPath: (v) => tabSignals.projectPath[1](v),
    setConfig: (patch) => {
      configValues = { ...configValues, ...patch };
    },
    setStatus: (projectPath, patch) => {
      const base = status(projectPath);
      return status(projectPath, { ...base, ...patch });
    },
    addJob: (job) => {
      jobsList.unshift(job);
      jobDetails.set(job.jobId, job);
      return job;
    },
    setJobStatus: (id, patch) => {
      const detail = jobDetails.get(id);
      if (!detail) return null;
      Object.assign(detail, patch);
      if (patch && patch.staged !== undefined) {
        detail.stagedAvailable = Boolean(patch.staged && patch.staged.available);
      }
      const summary = jobsList.find((j) => j.jobId === id);
      if (summary) {
        Object.assign(summary, patch);
        if (patch && patch.staged !== undefined) summary.stagedAvailable = detail.stagedAvailable;
      }
      return detail;
    },
    flushIntervals: () => {
      for (const [id, item] of [...intervals]) {
        void item.fn();
        void id;
      }
    },
    setDocVisible: (next) => {
      visibilityState = next ? 'visible' : 'hidden';
      for (const fn of [...docListeners]) fn();
    },
    unmount: () => {
      controller?.dispose();
      rt.disposeAll();
    },
    _setVisibilityState: (next) => {
      visibilityState = next ? 'visible' : 'hidden';
    },
  };
  return harness;
}

test('安全 Markdown 渲染器：不创建 HTML 元素、链接协议白名单、内部/源码引用回调', () => {
  const h = (tag, props = {}, ...children) => ({ tag, props, children: children.flat() });
  const wikiLinks = [];
  const sourceRefs = [];
  const markdown = [
    '# 标题 <script>alert(1)</script>',
    '',
    '<script>alert(2)</script>',
    '',
    '段落 <img src=x onerror=alert(3)> 以及 [安全](https://example.com/a) [坏链](javascript:alert(4)) [数据链](data:text/html,x) [页面](overview.md)',
    '',
    '```ts',
    'const html = "<b>保持文本</b>";',
    '```',
    '',
    '| 列1 | 列2 |',
    '| --- | --- |',
    '| `src/index.ts` | [模块](modules/core.md) |',
    '',
    '- 项目一',
    '- 项目二',
    '',
    '> 引用内容',
    '',
    '源码引用 `src/utils/math.ts:12-20` 与普通代码 `x + y`。',
  ].join('\n');
  const nodes = [];
  const hook = {};
  // 直接调用面板内纯函数
  const harness = mountPanelHarness();
  // harness 中的 hook 已挂载
  const render = harness.hook.renderMarkdownSafe;
  const tree = render(markdown, { h, onWikiLink: (f) => wikiLinks.push(f), onSourceRef: (p) => sourceRefs.push(p) });
  const tags = [];
  const forbidden = [];
  const propsSeen = [];
  (function walk(node) {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (typeof node.tag === 'string') {
      tags.push(node.tag);
      propsSeen.push(node.props || {});
      if (['script', 'iframe', 'object', 'embed', 'img', 'style'].includes(node.tag)) forbidden.push(node.tag);
      if ('innerHTML' in (node.props || {}) || 'dangerouslySetInnerHTML' in (node.props || {})) forbidden.push('innerHTML');
    }
    for (const child of node.children || []) walk(child);
  })(tree);
  assert.deepEqual(forbidden, [], '不得创建 script/img/iframe 或使用 innerHTML');
  assert.ok(tags.includes('h1'));
  assert.ok(tags.includes('pre'));
  assert.ok(tags.includes('table'));
  assert.ok(tags.includes('ul'));
  assert.ok(tags.includes('blockquote'));
  // 文本中的原始 HTML 作为纯文本保留，不成为元素
  assert.equal(tags.includes('b'), false);
  // 外部链接安全属性
  const anchors = [];
  (function findAnchors(node) {
    if (Array.isArray(node)) return node.forEach(findAnchors);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'a') anchors.push(node);
    (node.children || []).forEach(findAnchors);
  })(tree);
  const external = anchors.find((a) => a.props.href === 'https://example.com/a');
  assert.ok(external);
  assert.equal(external.props.target, '_blank');
  assert.match(external.props.rel, /noopener/);
  assert.ok(external.props.rel.includes('noreferrer'));
  // 危险协议链接不生成 <a>，渲染为纯文本
  assert.equal(anchors.some((a) => String(a.props.href || '').startsWith('javascript:')), false);
  assert.equal(anchors.some((a) => String(a.props.href || '').startsWith('data:')), false);
  const joinedText = JSON.stringify(tree);
  assert.equal(joinedText.includes('javascript:alert'), false);
  assert.equal(joinedText.includes('data:text/html'), false);
  // 内部 Wiki 链接回调
  const internalOverview = anchors.find((a) => a.props.title === '打开 Wiki 页面：overview.md');
  const internalModule = anchors.find((a) => a.props.title === '打开 Wiki 页面：modules/core.md');
  assert.ok(internalOverview);
  assert.ok(internalModule);
  internalOverview.props.onClick({ preventDefault() {} });
  internalModule.props.onClick({ preventDefault() {} });
  assert.deepEqual(wikiLinks, ['overview.md', 'modules/core.md']);
  // 源码引用 code 可点击展开
  const sourceNodes = [];
  (function findSource(node) {
    if (Array.isArray(node)) return node.forEach(findSource);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'code' && node.props && node.props.role === 'button') sourceNodes.push(node);
    (node.children || []).forEach(findSource);
  })(tree);
  assert.ok(sourceNodes.length >= 2);
  sourceNodes[0].props.onClick({ preventDefault() {} });
  assert.ok(sourceRefs.includes('src/index.ts'));
  sourceNodes[1].props.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.ok(sourceRefs.includes('src/utils/math.ts:12-20'));
  // link 分类纯函数
  assert.equal(harness.hook.classifyLink('https://a.test/x').kind, 'external');
  assert.equal(harness.hook.classifyLink('overview.md').kind, 'internal');
  assert.equal(harness.hook.classifyLink('javascript:alert(1)').kind, 'unsafe');
  assert.equal(harness.hook.classifyLink('//evil.test/x').kind, 'unsafe');
  assert.equal(harness.hook.classifyLink('/abs/x').kind, 'unsafe');
  assert.equal(harness.hook.classifyLink('../up.md').kind, 'unsafe');
  assert.equal(harness.hook.looksLikeSourceRef('src/index.ts'), true);
  assert.equal(harness.hook.looksLikeSourceRef('src/a.py:12-20'), true);
  assert.equal(harness.hook.looksLikeSourceRef('/abs/a.ts'), false);
  assert.equal(harness.hook.looksLikeSourceRef('../a.ts'), false);
  assert.equal(harness.hook.sourceRefPath('src/a.py:12-20'), 'src/a.py');
});

test('卡片 UI 静态结构：图标按钮仅含 SVG + title/aria-label，导航/搜索/模态语义与无原生 select', async () => {
  const harness = mountPanelHarness();
  const root = harness.component(harness.props);
  const buttons = traverse(root, (node) => node.tag === 'button');
  const iconButtons = buttons.filter((b) => String(b.props.class || '').includes('repo-wiki-icon-btn'));
  const navButtons = buttons.filter((b) => String(b.props.class || '').includes('repo-wiki-nav-item'));
  assert.ok(iconButtons.length >= 3, 'toolbar icon buttons present');
  for (const btn of iconButtons) {
    assert.equal(typeof btn.props.title, 'string');
    assert.ok(btn.props.title.length > 0);
    assert.equal(typeof btn.props['aria-label'], 'string');
    assert.ok(btn.props['aria-label'].length > 0);
    const elementChildren = btn.children.filter((c) => typeof c === 'object' && c !== null);
    const textChildren = btn.children.filter((c) => typeof c === 'string' && c.trim() !== '');
    assert.equal(textChildren.length, 0, 'operation button must not contain text');
    assert.equal(elementChildren.length >= 1, true);
    assert.equal(elementChildren.every((c) => c.tag === 'svg' || c.tag === 'path'), true);
  }
  for (const nav of navButtons) {
    assert.equal(typeof nav.props.title, 'string');
    assert.ok(nav.props.title.length > 0);
  }
  const inputs = traverse(root, (node) => node.tag === 'input');
  assert.ok(inputs.some((i) => i.props.type === 'search' && i.props['aria-label'] === '搜索 Wiki 页面'));
  assert.equal(traverse(root, (node) => node.tag === 'select').length, 0);
  // 面板根节点与 aria 语义
  assert.equal(root.tag, 'div');
  assert.equal(root.props['aria-label'], '仓库 Wiki');
  // 空态提示存在
  const text = JSON.stringify(root);
  assert.ok(text.includes('仓库 Wiki'));
  assert.ok(text.includes('仅静态事实层') || text.includes('模型'));
  harness.unmount();
});

test('控制器：项目绑定/切换丢弃旧响应；隐藏暂停轮询并在恢复时重新加载', async () => {
  const pending = [];
  const pendingQueries = new Map([['D:/proj-a', pending]]);
  const harness = mountPanelHarness({ pendingQueries });
  harness.setConfig({ model: '', maxModelPagesPerRun: 24 });
  harness.setStatus('D:/proj-b', { freshness: 'not-generated', outputDir: 'docs/repo-wiki', pages: [] });
  const c = harness.createController();
  await settle();
  const calls0 = harness.calls;
  assert.ok(calls0.some((x) => x.path === '/api/plugins/repo-wiki/projects/query' && JSON.parse(x.init.body).projectPath === 'D:/proj-a'));
  assert.ok(calls0.some((x) => x.path.includes('projectPath=D%3A%2Fproj-a')));

  // 切到项目 B：B 的响应先到；随后旧的 A 响应到达不得覆盖状态
  harness.setProjectPath('D:/proj-b');
  await settle();
  await settle();
  assert.equal(harness.controller.status()?.outputDir, 'docs/repo-wiki');
  assert.equal(harness.calls.filter((x) => x.method === 'POST' && x.path.endsWith('/query')).length, 2);
  // 解决旧 A 查询（返回 A 的 fresh 状态）
  assert.equal(pending.length, 1);
  pending[0]({
    ok: true,
    result: {
      schemaVersion: 1,
      outputDir: 'docs/repo-wiki-a-stale',
      generated: true,
      freshness: 'fresh',
      pages: [{ id: 'index', file: 'index.md', title: '旧项目', kind: 'fact', status: 'fresh', path: '/old' }],
      stalePages: [],
    },
  });
  await settle();
  await settle();
  assert.notEqual(controllerOutputDir(harness.controller), 'docs/repo-wiki-a-stale');
  assert.equal(harness.controller.status()?.pages?.some((p) => p.title === '旧项目'), false);

  // 活动作业开始轮询；隐藏面板/文档隐藏立即清除 interval
  const job = harness.addJob({
    jobId: 'job_active_1',
    pluginId: 'repo-wiki',
    op: 'generate',
    hostId: 'local',
    projectPath: 'D:/proj-b',
    status: 'running',
    createdAt: '2026-12-26T00:00:00.000Z',
    stagedAvailable: false,
  });
  void job;
  harness.flushIntervals();
  await settle();
  // 触发 refreshJobs 以发现活动作业
  harness.setStatus('D:/proj-b', { freshness: 'not-generated' });
  await harness.controller._internals.refreshJobs(harness._internals?.gen ?? 0, harness.controller._internals.currentContext());
  await settle();
  const intervalsBefore = harness.intervals.size;
  void intervalsBefore;
  harness.setPanelVisible(false);
  await settle();
  assert.equal(harness.intervals.size, 0, '隐藏面板必须停止轮询');
  const callsHidden = harness.calls.length;
  await settle();
  assert.equal(harness.calls.length, callsHidden, '隐藏期间不再发起请求');

  // 恢复可见：重新加载状态/作业并发现活动作业重新开始轮询
  harness.setPanelVisible(true);
  await settle();
  await settle();
  assert.equal(harness.intervals.size >= 1, true, '恢复可见后继续轮询活动作业');
  // 文档隐藏也停止轮询
  harness.setDocVisible(false);
  await settle();
  assert.equal(harness.intervals.size, 0);
  harness.setDocVisible(true);
  await settle();
  await settle();
  assert.equal(harness.intervals.size >= 1, true);
  harness.unmount();
  assert.equal(harness.docListeners.size, 0);
  assert.equal(harness.intervals.size, 0);
});

function controllerOutputDir(controller) {
  return controller?.status()?.outputDir ?? null;
}

test('控制器：生成确认（模型/页数上限）→ 轮询完成 → 预览/应用/冲突覆盖/放弃与错误不重试', async () => {
  const harness = mountPanelHarness();
  harness.setConfig({ model: 'provider/model', maxModelPagesPerRun: 2 });
  harness.setStatus('D:/proj-a', {
    generated: true,
    freshness: 'stale',
    modelDisabled: false,
    config: { model: 'provider/model', thinkingLevel: '', outputDir: 'docs/repo-wiki' },
    stalePages: ['architecture', 'modules/core'],
    pages: [
      { id: 'index', file: 'index.md', title: 'Wiki 导航', kind: 'fact', status: 'fresh', path: '/p/docs/repo-wiki/index.md', updatedAt: '2026-12-26T00:00:00.000Z' },
      { id: 'architecture', file: 'architecture.md', title: '架构总览', kind: 'narrative', status: 'stale', model: 'provider/model', path: '/p/docs/repo-wiki/architecture.md' },
    ],
  });
  const c = harness.createController();
  await settle();
  await settle();
  assert.equal(c.status()?.freshness, 'stale');
  assert.equal(c.currentModel(), 'provider/model');

  // 模型启用时点击增量更新 → 弹出确认，包含模型/上限/过期页数
  c.requestGenerate('incremental');
  const modal = c.confirmModal();
  assert.ok(modal);
  assert.equal(modal.title, '确认生成预览');
  const modalText = modal.lines.join('\n');
  assert.match(modalText, /provider\/model/);
  assert.match(modalText, /最多 2 页/);
  assert.match(modalText, /2 页/);
  assert.equal(callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs').length, 0);
  const confirmAction = modal.actions.find((a) => a.title === '确认生成');
  confirmAction.onClick();
  await settle();
  assert.equal(c.confirmModal(), null);
  const postJobs = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs');
  assert.equal(postJobs.length, 1);
  const body = JSON.parse(postJobs[0].init.body);
  assert.equal(body.op, 'generate');
  assert.equal(body.params.mode, 'incremental');
  assert.equal(typeof body.clientRequestId, 'string');
  assert.ok(c.activeJobId() !== null);

  // 模拟轮询拿到成功预览
  const previewJobId = c.activeJobId();
  harness.setJobStatus(previewJobId, {
    status: 'succeeded',
    phase: 'staged',
    result: {
      kind: 'generate',
      outputDir: '.qoder/repowiki/zh',
      summary: { create: 1, update: 1, unchanged: 0, skipUserModified: 1, failed: 0, deferred: 0, delete: 0 },
      pages: [
        { id: 'index', file: 'index.md', title: 'Wiki 导航', kind: 'fact', action: 'update', overwrite: false, staged: true },
        { id: 'modules/core', file: 'modules/core.md', title: '模块：core', kind: 'narrative', action: 'create', overwrite: false, staged: true },
        { id: 'overview', file: 'overview.md', title: '项目概览', kind: 'fact', action: 'skip-user-modified', overwrite: false, staged: false },
      ],
      deletions: [],
      model: 'provider/model',
    },
    staged: {
      available: true,
      jobId: previewJobId,
      files: [{ path: 'index.md', bytes: 10 }, { path: 'modules/core.md', bytes: 10 }, { path: 'manifest.json', bytes: 2 }],
      totalBytes: 22,
      createdAt: '2026-12-26T00:00:00.000Z',
    },
  });
  harness.flushIntervals();
  await settle();
  await settle();
  await settle();
  assert.equal(c.previewJob()?.jobId, previewJobId);
  assert.equal(c.viewMode(), 'preview');
  assert.equal(c.activeJobId(), null);
  assert.ok(JSON.stringify(c.navPages().map((p) => p.id)).includes('modules/core'));
  // 预览内容加载（apiBlob）
  assert.ok(harness.calls.some((x) => x.method === 'BLOB' && x.path.includes(`/jobs/${previewJobId}/staged`)));
  // 预览横幅统计
  assert.match(c.previewSummaryText(), /新增 1/);
  assert.match(c.previewSummaryText(), /更新 1/);
  assert.match(c.previewSummaryText(), /跳过 1/);
  assert.ok(c.navPagesAll().some((p) => p.id === 'modules/core' && p.previewAvailable && p.previewAction === 'create'));

  // 覆盖手改页重新生成确认
  c.requestGenerate('incremental', true);
  const overwriteModal = c.confirmModal();
  assert.ok(overwriteModal);
  assert.match(overwriteModal.lines.join('\n'), /显式覆盖/);
  overwriteModal.actions.find((a) => a.title === '取消').onClick();
  assert.equal(c.confirmModal(), null);

  // 应用确认 → 开启 apply 作业
  c.requestApply();
  const applyModal = c.confirmModal();
  assert.ok(applyModal);
  assert.match(applyModal.lines.join('\n'), /新增 1 \/ 更新 1.*宿主项目状态.*不执行 Git 提交/);
  assert.doesNotMatch(applyModal.lines.join('\n'), /manifest\.json/);
  applyModal.actions.find((a) => a.title === '确认应用写入').onClick();
  await settle();
  const applyPosts = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs').filter((x) => JSON.parse(x.init.body).op === 'apply');
  assert.equal(applyPosts.length, 1);
  const applyBody = JSON.parse(applyPosts[0].init.body);
  assert.equal(applyBody.params.previewJobId, previewJobId);
  const applyJobId = c.activeJobId();
  // apply 返回冲突（未消费）→ 保留预览 + 冲突结果
  harness.setJobStatus(applyJobId, {
    op: 'apply',
    status: 'succeeded',
    phase: 'applied',
    result: {
      kind: 'apply',
      previewJobId,
      applied: [{ pageId: 'index', file: 'index.md', action: 'updated', bytes: 10, sha256: 'a'.repeat(64) }],
      alreadyApplied: [],
      conflicts: [{ pageId: 'modules/core', file: 'modules/core.md', reason: 'modified-since-preview' }],
      deletionConflicts: [],
      failedPages: [],
      failedDeletes: [],
      deleted: [],
      consumed: false,
      appliedAt: '2026-12-26T00:01:00.000Z',
    },
  });
  harness.flushIntervals();
  await settle();
  await settle();
  await settle();
  assert.equal(c.lastApplyResult()?.conflicts?.length, 1);
  assert.equal(c.previewJob()?.jobId, previewJobId, '未消费时保留预览');
  // 覆盖冲突页确认 → 再次 apply 带 overwritePageIds
  c.requestOverwriteConflicts();
  const conflictModal = c.confirmModal();
  assert.ok(conflictModal);
  assert.match(conflictModal.lines.join('\n'), /modules\/core\.md/);
  conflictModal.actions.find((a) => a.title === '确认覆盖冲突页').onClick();
  await settle();
  const applyPosts2 = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs').filter((x) => JSON.parse(x.init.body).op === 'apply');
  assert.equal(applyPosts2.length, 2);
  assert.deepEqual(JSON.parse(applyPosts2[1].init.body).params.overwritePageIds, ['modules/core']);
  const retryApplyId = c.activeJobId();
  // 第二次 apply 成功消费预览
  harness.setJobStatus(retryApplyId, {
    op: 'apply',
    status: 'succeeded',
    phase: 'applied',
    result: {
      kind: 'apply',
      previewJobId,
      applied: [{ pageId: 'modules/core', file: 'modules/core.md', action: 'created', bytes: 10, sha256: 'b'.repeat(64) }],
      alreadyApplied: [{ pageId: 'index', file: 'index.md', bytes: 10, sha256: 'a'.repeat(64) }],
      conflicts: [],
      deletionConflicts: [],
      failedPages: [],
      failedDeletes: [],
      deleted: [],
      consumed: true,
      appliedAt: '2026-12-26T00:01:30.000Z',
    },
  });
  // 模拟后台已消费：jobs 列表中 stagedAvailable=false
  const detail = harness.jobDetails.get(previewJobId);
  if (detail) detail.staged = { ...detail.staged, available: false };
  harness.flushIntervals();
  await settle();
  await settle();
  await settle();
  assert.equal(c.previewJob(), null);
  assert.equal(c.lastApplyResult(), null);
  assert.equal(c.viewMode(), 'current');

  harness.unmount();
});

function callsOf(harness, method, path) {
  return harness.calls.filter((x) => x.method === method && x.path === path);
}

test('控制器：放弃预览确认、取消作业与提交失败只核对不重发；非受管/手改提示与无障碍', async () => {
  const harness = mountPanelHarness();
  harness.setConfig({ model: '', maxModelPagesPerRun: 24 });
  harness.setStatus('D:/proj-a', { freshness: 'not-generated' });
  const c = harness.createController();
  await settle();

  // 无模型点击增量更新：无需模型确认直接提交
  c.requestGenerate('incremental');
  assert.equal(c.confirmModal(), null);
  await settle();
  const posts = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs');
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].init.body).params.mode, 'incremental');
  const jobId = c.activeJobId();
  assert.ok(jobId);

  // 取消活动作业
  await c.cancelActiveJob();
  await settle();
  assert.ok(harness.calls.some((x) => x.method === 'POST' && x.path.endsWith(`/jobs/${jobId}/cancel`)));
  assert.equal(c.submitting(), false);

  // 模拟预览存在并放弃预览
  harness.setJobStatus(jobId, {
    status: 'succeeded',
    result: { kind: 'generate', summary: { create: 1, update: 0, unchanged: 0, skipUserModified: 0, failed: 0, deferred: 0, delete: 0 }, pages: [{ id: 'index', file: 'index.md', title: 'Wiki 导航', kind: 'fact', action: 'create', staged: true }] },
    staged: { available: true, jobId, files: [{ path: 'index.md', bytes: 1 }, { path: 'manifest.json', bytes: 2 }], totalBytes: 3, createdAt: '2026-12-26T00:00:00.000Z' },
  });
  await c._internals.refreshJobs(0, c._internals.currentContext());
  // gen 非 0 时 refreshJobs guard 会忽略；改用可见性刷新触发重新拉取
  harness.setPanelVisible(false);
  await settle();
  harness.setPanelVisible(true);
  await settle();
  await settle();
  await settle();
  // 通过直接设置预览 job 验证放弃确认流程（若刷新未拉取到则手动打开）
  if (c.previewJob() === null) {
    c._internals.refreshAll();
    await settle();
  }
  // 直接调用 requestDiscardPreview：需要 previewJob；若为空则构造通过 refreshJobs 后应已加载
  assert.ok(c.previewJob() !== null, 'refresh should load staged preview');
  c.requestDiscardPreview();
  const discardModal = c.confirmModal();
  assert.ok(discardModal);
  discardModal.actions.find((a) => a.title === '确认放弃预览').onClick();
  await settle();
  await settle();
  assert.ok(harness.calls.some((x) => x.method === 'DELETE' && x.path.includes(`/jobs/${jobId}/staged`)));
  assert.equal(c.previewJob(), null);

  // 提交失败：POST jobs 抛错，卡片只 GET jobs 核对，不自动重发 POST
  const postCountBefore = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs').length;
  const originOnApi = harness.wb.api;
  let failOnce = true;
  harness.wb.api = async (path, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'POST' && path === '/api/plugins/repo-wiki/projects/jobs') {
      harness.calls.push({ method, path, init });
      if (failOnce) {
        failOnce = false;
        throw new Error('HTTP 409 /api/plugins/repo-wiki/projects/jobs');
      }
    }
    return originOnApi(path, init);
  };
  c.requestGenerate('incremental');
  await settle();
  await settle();
  await settle();
  const postCountAfter = callsOf(harness, 'POST', '/api/plugins/repo-wiki/projects/jobs').length;
  assert.equal(postCountAfter, postCountBefore + 1, '失败后不得自动重发 POST');
  assert.ok(c.jobError().includes('409'));
  assert.ok(harness.calls.some((x) => x.method === 'GET' && x.path.includes('/projects/jobs?')), '失败后应 GET jobs 核对');
  harness.wb.api = originOnApi;

  // 无活动作业时取消无副作用
  c.setJobError?.('');
  harness.unmount();
});

test('控制器：源码片段展开/复制与错误展示、搜索结果过滤、当前/预览视图切换', async () => {
  const harness = mountPanelHarness({
    apiOverrides: {
      async source(params) {
        if (params.path === 'src/index.ts') {
          assert.deepEqual(params, { path: 'src/index.ts', startLine: 3, endLine: 5 });
          return { path: params.path, truncated: false, text: '3  export const v = 1;\n' };
        }
        if (params.path === 'bad.ts') throw new Error('HTTP 404 source');
        return undefined;
      },
    },
  });
  harness.setConfig({ model: '', maxModelPagesPerRun: 24 });
  harness.setStatus('D:/proj-a', {
    generated: true,
    freshness: 'fresh',
    pages: [
      { id: 'index', file: 'index.md', title: 'Wiki 导航', kind: 'fact', status: 'fresh', path: 'D:/proj-a/docs/repo-wiki/index.md', updatedAt: '2026-12-26T00:00:00.000Z' },
      { id: 'overview', file: 'overview.md', title: '项目概览', kind: 'fact', status: 'fresh', path: 'D:/proj-a/docs/repo-wiki/overview.md', updatedAt: '2026-12-26T00:00:00.000Z' },
    ],
  });
  const c = harness.createController();
  await settle();
  await settle();
  // 当前内容加载
  assert.ok(c.selectedNavEntry()?.id === 'index');
  assert.ok(c.currentContent()?.text?.includes('文件内容') || c.currentContent()?.loading === true);
  await settle();
  assert.match(c.currentContent()?.text ?? '', /文件内容/);

  // 搜索过滤（标题/文件）
  c.setSearchQuery('overview');
  const filtered = c.navPages();
  assert.deepEqual([...filtered].map((p) => p.id), ['overview']);
  c.setSearchQuery('不存在的关键词');
  assert.equal(c.navPages().length, 0);
  c.setSearchQuery('');

  // 源码片段展开成功/失败
  c.openSourceRef('src/index.ts:3-5');
  await settle();
  assert.equal(c.sourceView()?.path, 'src/index.ts');
  assert.equal(c.sourceView()?.loading, false);
  assert.match(c.sourceView()?.text ?? '', /export const v/);
  c.openSourceRef('bad.ts');
  await settle();
  assert.match(c.sourceView()?.error ?? '', /404/);
  c.copyToClipboard('src/index.ts');
  await settle();
  assert.match(c.toast(), /已复制/);
  c.closeSourceRef();
  assert.equal(c.sourceView(), null);

  // 预览视图切换（构造已有预览状态：经由生成成功轮询）
  harness.addJob({
    jobId: 'job_0001',
    pluginId: 'repo-wiki',
    op: 'generate',
    hostId: 'local',
    projectPath: 'D:/proj-a',
    status: 'succeeded',
    createdAt: '2026-12-26T00:00:00.000Z',
    stagedAvailable: true,
    result: { kind: 'generate', summary: { create: 0, update: 1, unchanged: 1, skipUserModified: 0, failed: 0, deferred: 0, delete: 0 }, pages: [{ id: 'index', file: 'index.md', title: 'Wiki 导航', kind: 'fact', action: 'update', staged: true }] },
    staged: { available: true, jobId: 'job_0001', files: [{ path: 'index.md', bytes: 5 }], totalBytes: 5, createdAt: '2026-12-26T00:00:00.000Z' },
  });
  harness.setPanelVisible(false);
  await settle();
  harness.setPanelVisible(true);
  await settle();
  await settle();
  await settle();
  assert.ok(c.previewJob() !== null);
  // 初始已有当前 Wiki 时保持当前视图；预览页可切换查看预览稿
  c.setViewModeSafe('preview');
  await settle();
  await settle();
  const page = c.selectedNavEntry();
  assert.equal(page.previewAvailable, true);
  assert.equal(c.effectiveViewModeForPage(page), 'preview');
  // apiBlob mock 返回预览稿文本
  assert.match(c.previewContent()?.text ?? '', /预览稿/);
  // 切回当前版本
  c.setViewModeSafe('current');
  await settle();
  assert.equal(c.effectiveViewModeForPage(c.selectedNavEntry()), 'current');
  await settle();
  assert.match(c.currentContent()?.text ?? '', /文件内容/);
  harness.unmount();
});

test('RepoWiki 渲染：<cite> 引用块、file:// 源码链接协议与源码回调', async () => {
  const h = (tag, props = {}, ...children) => ({ tag, props, children: children.flat() });
  const harness = mountPanelHarness();
  const render = harness.hook.renderMarkdownSafe;
  const sourceRefs = [];
  const markdown = [
    '# 项目概览',
    '',
    '<cite>',
    '**本文引用的文件**',
    '- [src/index.ts](file://src/index.ts)',
    '- [中文 路径.md](file://%E4%B8%AD%E6%96%87%20%E8%B7%AF%E5%BE%84.md)',
    '</cite>',
    '',
    '## 目录',
    '',
    '1. [引言](#引言)',
    '',
    '## 引言',
    '',
    '**章节来源**',
    '- [src/index.ts:1-12](file://src/index.ts#L1-L12)',
  ].join('\n');
  const tree = render(markdown, { h, onSourceRef: (p, range) => sourceRefs.push([p, range?.startLine, range?.endLine]) });
  const cites = [];
  const sourceLinks = [];
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'blockquote' && String(node.props?.class || '').includes('repo-wiki-cite')) cites.push(node);
    if (node.tag === 'a' && String(node.props?.class || '').includes('repo-wiki-source-link')) sourceLinks.push(node);
    (node.children || []).forEach(walk);
  })(tree);
  assert.equal(cites.length, 1, 'cite 块必须受控渲染为引用区块而非原始 HTML 元素');
  assert.equal(JSON.stringify(tree).includes('"tag":"cite"'), false);
  assert.ok(sourceLinks.length >= 3);
  sourceLinks[0].props.onClick({ preventDefault() {} });
  sourceLinks[2].props.onClick({ preventDefault() {} });
  assert.deepEqual(sourceRefs, [['src/index.ts', undefined, undefined], ['src/index.ts', 1, 12]]);
  assert.equal(traverse(tree, (node) => node.props?.['data-wiki-anchor'] === '引言').length, 1);
  const [toc] = traverse(tree, (node) => node.props?.href === '#%E5%BC%95%E8%A8%80');
  let scrolled = false;
  toc.props.onClick({ currentTarget: { closest: () => ({ querySelectorAll: () => [
    { getAttribute: () => '引言', scrollIntoView: () => { scrolled = true; } },
  ] }) } });
  assert.equal(scrolled, true);
  const linksText = JSON.stringify(cites[0]);
  assert.ok(linksText.includes('中文 路径.md'));

  assert.equal(harness.hook.classifyLink('file://src/index.ts#L1-L12').kind, 'source');
  assert.equal(harness.hook.classifyLink('file://src/index.ts#L1-L12').file, 'src/index.ts');
  assert.equal(harness.hook.classifyLink('file://src/index.ts#L1-L12').hash, 'L1-L12');
  assert.equal(harness.hook.classifyLink('file:///etc/passwd').kind, 'unsafe');
  assert.equal(harness.hook.classifyLink('file://../up.md').kind, 'unsafe');
  assert.equal(harness.hook.classifyLink('file://%2e%2e/up.md').kind, 'unsafe');
});

test('控制器：RepoWiki 层级目录导航（按 order/parentId 排序、缩进深度、过滤元数据 artifacts）', async () => {
  const harness = mountPanelHarness();
  harness.setConfig({ outputDir: '.qoder/repowiki/zh' });
  harness.setStatus('D:/proj-a', {
    generated: true,
    manifestStatus: 'ok',
    freshness: 'fresh',
    outputDir: '.qoder/repowiki/zh',
    pages: [
      { id: 'topic:root', file: 'content/根主题/根主题.md', title: '根主题', kind: 'narrative', status: 'fresh', parentId: null, depth: 0, order: 0, path: '/p/content/根主题/根主题.md' },
      { id: 'topic:child', file: 'content/根主题/子主题.md', title: '子主题', kind: 'narrative', status: 'fresh', parentId: 'topic:root', depth: 1, order: 1, path: '/p/content/根主题/子主题.md' },
      { id: 'topic:grand', file: 'content/根主题/子主题/孙主题.md', title: '孙主题', kind: 'narrative', status: 'fresh', parentId: 'topic:child', depth: 2, order: 2, path: '/p/content/根主题/子主题/孙主题.md' },
      { id: 'topic:leaf', file: 'content/独立主题.md', title: '独立主题', kind: 'narrative', status: 'fresh', parentId: null, depth: 0, order: 1, path: '/p/content/独立主题.md' },
      { id: 'repowiki-metadata', file: 'meta/repowiki-metadata.json', title: 'RepoWiki 元数据', kind: 'artifact', status: 'fresh' },
    ],
  });
  const c = harness.createController();
  await settle();
  await settle();
  const all = c.navPagesAll();
  assert.deepEqual(Array.from(all, (p) => p.id), ['topic:root', 'topic:child', 'topic:grand', 'topic:leaf']);
  assert.deepEqual(Array.from(all, (p) => p.navDepth), [0, 1, 2, 0]);
  assert.equal(all.some((p) => p.kind === 'artifact'), false, '元数据 artifact 不进入导航');
  // 搜索过滤保留层级深度
  c.setSearchQuery('孙主题');
  assert.deepEqual(Array.from(c.navPages(), (p) => [p.id, p.navDepth]), [['topic:grand', 2]]);
  harness.unmount();
});

test('控制器：autoUpdate 开启时发现过期/待建立基线自动准备增量预览，写入仍需确认且不重复触发', async () => {
  const harness = mountPanelHarness();
  harness.setConfig({ autoUpdate: true, model: '', outputDir: '.qoder/repowiki/zh' });
  harness.setStatus('D:/proj-a', {
    generated: true,
    imported: true,
    manifestStatus: 'missing',
    freshness: 'unknown',
    outputDir: '.qoder/repowiki/zh',
    stalePages: [],
    pages: [
      { id: 'topic:root', file: 'content/根主题/根主题.md', title: '根主题', kind: 'narrative', status: 'fresh', path: '/p/content/根主题/根主题.md' },
    ],
  });
  const c = harness.createController();
  await settle();
  await settle();
  await settle();
  const posts = () => harness.calls.filter((x) => x.method === 'POST' && x.path === '/api/plugins/repo-wiki/projects/jobs');
  const gens = posts().filter((x) => JSON.parse(x.init.body).op === 'generate');
  assert.equal(gens.length, 1, '应自动触发一次增量生成预览');
  assert.equal(JSON.parse(gens[0].init.body).params.mode, 'incremental');
  assert.equal(c.confirmModal(), null, '自动更新只准备暂存预览，不自动确认写入');
  assert.equal(c.activeJobId() !== null, true);

  // 模拟生成作业完成：仅有 manifest/_preview 暂存的导入基线预览也应可应用
  const jobId = c.activeJobId();
  harness.setJobStatus(jobId, {
    status: 'succeeded',
    phase: 'staged',
    result: {
      kind: 'generate',
      mode: 'incremental',
      manifestChanged: true,
      summary: { create: 0, update: 0, unchanged: 2, skipUserModified: 0, failed: 0, deferred: 0, modelDisabled: 0, delete: 0 },
      pages: [
        { id: 'topic:root', file: 'content/根主题/根主题.md', title: '根主题', kind: 'narrative', action: 'unchanged', staged: false },
        { id: 'repowiki-metadata', file: 'meta/repowiki-metadata.json', title: 'RepoWiki 元数据', kind: 'artifact', action: 'unchanged', staged: false },
      ],
    },
    staged: {
      available: true,
      jobId,
      files: [{ path: 'manifest.json', bytes: 2 }, { path: '_preview.json', bytes: 2 }],
      totalBytes: 4,
      createdAt: '2026-12-27T00:00:00.000Z',
    },
  });
  harness.flushIntervals();
  await settle();
  await settle();
  await settle();
  assert.equal(c.previewJob()?.jobId, jobId, '基线导入的 manifest-only 预览应保留并可应用');
  assert.equal(c.viewMode(), 'preview');
  assert.equal(c.activeJobId(), null);

  // 已有预览或重复刷新时不再自动提交新作业
  await c._internals.refreshStatus(999, c._internals.currentContext());
  await settle();
  assert.equal(posts().filter((x) => JSON.parse(x.init.body).op === 'generate').length, 1);
  harness.unmount();

  // 未开启 autoUpdate：过期也不自动触发
  const harness2 = mountPanelHarness();
  harness2.setConfig({ autoUpdate: false, model: '', outputDir: '.qoder/repowiki/zh' });
  harness2.setStatus('D:/proj-a', { generated: true, freshness: 'stale', pages: [], stalePages: ['overview'] });
  harness2.createController();
  await settle();
  await settle();
  const gens2 = harness2.calls.filter((x) => x.method === 'POST' && x.path === '/api/plugins/repo-wiki/projects/jobs');
  assert.equal(gens2.length, 0);
  harness2.unmount();
});

test('控制器：定期检测源码变化，失败或已有预览时不重复生成，隐藏时停止检测', async () => {
  const harness = mountPanelHarness({ apiOverrides: { jobDetail: (_, id) => {
    if (id === 'job_external') throw new Error('暂时无法读取已有预览');
  } } });
  const configureStatus = (freshness, updateKey) => harness.setStatus('D:/proj-a', {
    generated: true, manifestStatus: 'ok', freshness, updateKey, stalePages: ['overview'], pages: [],
  });
  const posts = () => harness.calls.filter((x) => x.method === 'POST' && x.path === '/api/plugins/repo-wiki/projects/jobs');
  const tick = async () => { harness.flushIntervals(); await settle(); await settle(); };
  harness.setConfig({ autoUpdate: true });
  configureStatus('fresh', 'initial');
  const c = harness.createController();
  await settle();
  assert.deepEqual([...harness.intervals.values()].map((timer) => timer.ms), [30000]);
  assert.equal(posts().length, 0);

  configureStatus('stale', 'edit-1');
  await tick();
  assert.equal(posts().length, 1);
  assert.equal(JSON.parse(posts()[0].init.body).op, 'generate');
  harness.setJobStatus(c.activeJobId(), { status: 'failed', error: { message: '模型失败' } });
  await tick();
  await tick();
  assert.equal(posts().length, 1);

  configureStatus('stale', 'edit-2');
  harness.addJob({ jobId: 'job_external', op: 'generate', status: 'succeeded', stagedAvailable: true });
  await tick();
  assert.equal(posts().length, 1);
  harness.setJobStatus('job_external', { staged: null });
  await tick();
  assert.equal(posts().length, 2);

  harness.setPanelVisible(false);
  await settle();
  assert.equal(harness.intervals.size, 0);
  const oldCalls = harness.calls.length;
  await tick();
  assert.equal(harness.calls.length, oldCalls);
  harness.unmount();
});

test('控制器：同一主题移动后可分别查看旧位置正文和新位置暂存稿', async () => {
  const harness = mountPanelHarness();
  const oldFile = 'content/项目结构与模块.md';
  const newFile = 'content/项目结构与模块/项目结构与模块.md';
  harness.setStatus('D:/proj-a', { generated: true, freshness: 'stale', pages: [
    { id: 'structure', title: '项目结构与模块', file: oldFile, path: 'D:/proj-a/' + oldFile },
  ] });
  harness.addJob({ jobId: 'job_move', op: 'generate', status: 'succeeded', stagedAvailable: true,
    result: { pages: [{ id: 'structure', file: newFile, action: 'create' }] },
    staged: { available: true, files: [{ path: newFile }] },
  });
  const c = harness.createController();
  await settle();
  assert.equal(c.selectedNavEntry().file, oldFile);
  assert.equal(c.selectedNavEntry().previewAvailable, true);
  c.setViewModeSafe('preview');
  await settle();
  assert.equal(c.previewContent()?.file, newFile);
  c.setViewModeSafe('current');
  await settle();
  assert.equal(c.currentContent()?.file, oldFile);
  harness.unmount();
});

test('控制器：源码扫描未完成时提示保留现有 Wiki', async () => {
  const harness = mountPanelHarness();
  const c = harness.createController();
  await settle();
  c.requestGenerate('incremental');
  await settle();
  assert.ok(c.activeJobId());
  harness.setJobStatus(c.activeJobId(), { status: 'succeeded', result: { warnings: ['scan-read-error'] } });
  harness.flushIntervals();
  await settle();
  assert.equal(c.previewJob(), null);
  assert.match(c.toast(), /源码扫描未完成/);
  harness.unmount();
});

test('Mermaid 图表渲染：类型识别、正常渲染、缩放/源码切换/复制按钮（纯 SVG 图标）与错误优雅降级', async () => {
  const harness = mountPanelHarness();
  const { hook } = harness;
  assert.equal(hook.classifyMermaidType('flowchart TB\nA-->B'), '架构 / 流程图');
  assert.equal(hook.classifyMermaidType('sequenceDiagram\nA->>B: hi'), '时序图');
  assert.equal(hook.classifyMermaidType('classDiagram\nclass A'), '类图');
  assert.equal(hook.classifyMermaidType('stateDiagram-v2\n[*] --> A'), '状态图');

  const reactiveH = (tag, props = {}, ...children) => ({
    tag: String(tag),
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
  });

  const initConfigs = [];
  const renderedCalls = [];
  let shouldFail = false;
  hook.mermaid = {
    initialize(cfg) {
      initConfigs.push(cfg);
    },
    async render(id, code) {
      renderedCalls.push({ id, code });
      if (shouldFail) throw new Error('syntax error at line 1');
      return { svg: '<svg viewBox="0 0 100 60"><g><rect width="40" height="20"/></g></svg>' };
    },
  };

  let copied = '';
  const md = '# 架构\n\n```mermaid\nflowchart TB\n  A["前端"] --> B["后端"]\n```\n';
  const nodes = hook.renderMarkdownSafe(md, {
    h: reactiveH,
    renderMermaid: true,
    onCopy: (text) => { copied = text; },
  });
  await settle();
  await settle();

  assert.ok(initConfigs.length >= 1, '渲染前应调用 mermaid.initialize');
  const lastInit = initConfigs[initConfigs.length - 1];
  assert.equal(lastInit.htmlLabels, false, 'Mermaid 11 必须在顶层禁用 htmlLabels 以输出纯 SVG 文本');
  assert.equal(lastInit.flowchart?.htmlLabels, false);
  assert.equal(lastInit.theme, 'base');
  assert.equal(lastInit.darkMode, true);
  assert.ok(lastInit.themeVariables?.mainBkg && lastInit.themeVariables?.clusterBkg && lastInit.themeVariables?.nodeTextColor);

  assert.equal(renderedCalls.length, 1);
  assert.match(renderedCalls[0].code, /flowchart TB/);

  const diagrams = traverse(nodes, (n) => n.props?.['data-mermaid-block'] === 'true');
  assert.equal(diagrams.length, 1);

  const buttons = traverse(diagrams[0], (n) => n.tag === 'button');
  assert.equal(buttons.length, 6);
  for (const btn of buttons) {
    assert.ok(typeof btn.props?.title === 'string' && btn.props.title.length > 0);
    assert.ok(typeof btn.props?.['aria-label'] === 'string' && btn.props['aria-label'].length > 0);
    const svgs = traverse(btn, (n) => n.tag === 'svg');
    assert.equal(svgs.length, 1, '图表工具栏按钮必须只包含 SVG 图标');
  }

  const copyBtn = buttons.find((b) => b.props['aria-label'] === '复制图表源码');
  copyBtn.props.onClick();
  assert.match(copied, /A\["前端"\] --> B\["后端"\]/);

  const zoomInBtn = buttons.find((b) => b.props['aria-label'] === '放大图表');
  const zoomOutBtn = buttons.find((b) => b.props['aria-label'] === '缩小图表');
  const fitBtn = buttons.find((b) => b.props['aria-label'] === '适应画布宽度');
  const resetBtn = buttons.find((b) => b.props['aria-label'] === '重置缩放');
  const zoomLabelNode = traverse(diagrams[0], (n) => n.props?.class === 'repo-wiki-diagram-zoom')[0];
  const zoomFn = zoomLabelNode.children[0];
  assert.equal(typeof zoomFn, 'function');
  assert.equal(zoomFn(), '100%');
  zoomInBtn.props.onClick();
  assert.equal(zoomFn(), '120%');
  fitBtn.props.onClick();
  assert.equal(zoomFn(), '适应');
  zoomOutBtn.props.onClick();
  assert.equal(zoomFn(), '100%');
  zoomInBtn.props.onClick();
  resetBtn.props.onClick();
  assert.equal(zoomFn(), '100%');

  const toggleBtn = buttons.find((b) => b.props['aria-label'] === '切换源码视图');
  const bodyFn = diagrams[0].children.find((c) => typeof c === 'function');
  assert.equal(bodyFn().props?.['data-mermaid-rendered'], 'true');
  toggleBtn.props.onClick();
  const sourceView = bodyFn();
  assert.equal(sourceView.tag, 'pre');
  assert.equal(sourceView.props?.['data-lang'], 'mermaid');

  shouldFail = true;
  const failNodes = hook.renderMarkdownSafe('```mermaid\ninvalid >>>\n```', { h: reactiveH, renderMermaid: true });
  await settle();
  await settle();
  const failDiagram = traverse(failNodes, (n) => n.props?.['data-mermaid-block'] === 'true')[0];
  const failBodyFn = failDiagram.children.find((c) => typeof c === 'function');
  const fallback = failBodyFn();
  assert.equal(fallback.props?.class, 'repo-wiki-diagram-fallback');
  const errBanner = traverse(fallback, (n) => n.props?.class === 'repo-wiki-diagram-error')[0];
  assert.ok(errBanner, '失败时应显示降级提示');
  const fallbackPre = traverse(fallback, (n) => n.tag === 'pre' && n.props?.['data-lang'] === 'mermaid')[0];
  assert.ok(fallbackPre, '失败时应保留 Mermaid 源码块');
  harness.unmount();
});

test('Mermaid 11 配置与 SVG 安全净化：强制纯 SVG 文本、暗/亮主题变量与剥离 foreignObject/script', () => {
  const harness = mountPanelHarness();
  const { hook } = harness;

  const darkCfg = hook.buildMermaidConfig('dark');
  assert.equal(darkCfg.htmlLabels, false);
  assert.equal(darkCfg.flowchart.htmlLabels, false);
  assert.equal(darkCfg.theme, 'base');
  assert.equal(darkCfg.darkMode, true);
  assert.equal(darkCfg.themeVariables.darkMode, true);
  assert.notEqual(darkCfg.themeVariables.background, 'transparent');
  assert.ok(darkCfg.themeVariables.mainBkg && darkCfg.themeVariables.nodeBorder);
  assert.ok(darkCfg.themeVariables.clusterBkg && darkCfg.themeVariables.clusterBorder);
  assert.ok(darkCfg.themeVariables.nodeTextColor && darkCfg.themeVariables.titleColor);

  const lightCfg = hook.buildMermaidConfig('default');
  assert.equal(lightCfg.htmlLabels, false);
  assert.equal(lightCfg.theme, 'base');
  assert.equal(lightCfg.darkMode, false);
  assert.equal(lightCfg.themeVariables.darkMode, false);

  const makeEl = (tag, attrs = {}, children = []) => ({
    nodeType: 1,
    nodeName: tag,
    localName: tag,
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    childNodes: children,
    textContent: children.filter((c) => c.nodeType === 3).map((c) => c.nodeValue).join(''),
  });
  const makeText = (val) => ({ nodeType: 3, nodeValue: val });
  const fakeRoot = makeEl('svg', { viewBox: '0 0 200 100', onclick: 'alert(1)' }, [
    makeEl('g', { class: 'node' }, [
      makeEl('rect', { width: '80', height: '30', fill: '#1a2330' }),
      makeEl('text', { x: '40', y: '18' }, [makeEl('tspan', {}, [makeText('host-core (1)')])]),
      makeEl('foreignObject', { width: '80', height: '30' }, [makeEl('div', {}, [makeText('dropped')])]),
      makeEl('script', {}, [makeText('evil()')]),
    ]),
  ]);

  const createdDoc = {
    createTextNode: (v) => ({ nodeType: 3, nodeValue: v }),
    createElementNS: (_ns, tag) => ({
      tag,
      attrs: {},
      children: [],
      textContent: '',
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(c) { this.children.push(c); },
    }),
  };

  harness.context.DOMParser = class {
    parseFromString() {
      return { documentElement: fakeRoot, querySelector: () => null };
    }
  };
  try {
    const clean = hook.sanitizeSvgMarkup('<svg/>', createdDoc);
    assert.ok(clean);
    assert.equal(clean.tag, 'svg');
    assert.equal(clean.attrs.onclick, undefined);
    const serialized = JSON.stringify(clean);
    assert.ok(serialized.includes('host-core (1)'), '必须保留纯 SVG text/tspan 节点文字');
    assert.equal(serialized.includes('foreignObject'), false, '必须剥离 foreignObject');
    assert.equal(serialized.includes('script'), false, '必须剥离 script');
  } finally {
    delete harness.context.DOMParser;
  }

  harness.unmount();
});
