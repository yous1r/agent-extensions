import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import extensionRegister from '../extension.mjs';
import { ARTIFACT_TTL_MS, artifactsDirForSession, pruneExpiredArtifacts, saveSessionArtifact } from '../lib/artifacts.mjs';
import { configFilePath } from '../lib/config.mjs';
import { createBrowserSessionManager } from '../lib/session-manager.mjs';
import { createBrowserTools } from '../lib/tools.mjs';

function createMockBrowserHarness() {
  const listeners = new Map();
  let pageUrl = 'http://localhost:5173/';
  let pageTitle = '控制台 13800138000';
  let clickCount = 0;
  let fillValues = [];
  let closed = false;
  let navigateHandler = null;

  const emit = (event, params, sid = 'ps-1') => {
    for (const cb of listeners.get(event) ?? []) cb(params, sid);
  };

  const cdp = {
    get closed() {
      return closed;
    },
    async send(method, params = {}) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 't-main', type: 'page', title: pageTitle, url: pageUrl }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'ps-1' };
      if (method === 'Target.createTarget') return { targetId: 't-second' };
      if (method === 'Page.navigate') {
        if (typeof navigateHandler === 'function') return navigateHandler(params, emit);
        pageUrl = params.url;
        emit('Page.frameNavigated', { frame: { id: 'main', url: pageUrl } });
        return { frameId: 'main' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr === 'document.readyState') return { result: { value: 'complete' } };
        if (expr.includes('location.href') && expr.includes('document.title')) {
          return { result: { value: JSON.stringify({ url: pageUrl, title: pageTitle }) } };
        }
        if (expr.includes('textLen') && expr.includes('children')) {
          return { result: { value: { textLen: 42, children: 3 } } };
        }
        if (expr.includes('const q = "title"')) return { result: { value: pageTitle } };
        if (expr.includes('const q = "count"')) return { result: { value: 2 } };
        if (expr === '1 + 1') return { result: { value: 2 } };
        return { result: { value: true } };
      }
      if (method === 'Accessibility.getFullAXTree') {
        const bigNodes = [
          { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: pageTitle }, childIds: ['b1', 'i1'] },
          { nodeId: 'i1', parentId: 'root', role: { value: 'textbox' }, name: { value: '手机号' }, value: { value: '13800138000' }, backendDOMNodeId: 201 },
          { nodeId: 'b1', parentId: 'root', role: { value: 'button' }, name: { value: '提交' }, backendDOMNodeId: 202 },
        ];
        // 附加大量节点用于验证 32 KiB 配置仍受 16 KiB 工具总预算约束
        for (let i = 0; i < 400; i += 1) {
          const nid = `extra-${i}`;
          bigNodes[0].childIds.push(nid);
          bigNodes.push({
            nodeId: nid,
            parentId: 'root',
            role: { value: 'StaticText' },
            name: { value: `节点-${i}-` + '内容'.repeat(30) },
          });
        }
        return { nodes: bigNodes };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 10, 110, 10, 110, 50, 10, 50] } };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        fillValues.push(params.arguments?.[0]?.value);
        return { result: { value: undefined } };
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type === 'mouseReleased') clickCount += 1;
        return {};
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64') };
      }
      if (method === 'Network.getResponseBody') {
        return { body: '{"phone":"13800138000"}', base64Encoded: false };
      }
      return {};
    },
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    onClose() {
      return () => {};
    },
    close() {
      closed = true;
    },
  };

  return {
    launchBrowserImpl: async () => ({
      pid: 888888,
      cdp,
      close: async () => {
        closed = true;
      },
    }),
    emit,
    getClickCount: () => clickCount,
    getFillValues: () => fillValues,
    getPageUrl: () => pageUrl,
    setNavigateHandler: handler => {
      navigateHandler = typeof handler === 'function' ? handler : null;
    },
  };
}

test('extension.mjs 注册全部 14 个工具（12 原子 + 2 复合）并暴露系统提示词可发现说明', () => {
  const defs = [];
  extensionRegister({
    events: { emit: () => {} },
    registerTool: def => defs.push(def),
  });
  const names = defs.map(def => def.name);
  assert.equal(names.length, 14);
  for (const expected of [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_fill',
    'browser_press',
    'browser_wait',
    'browser_console',
    'browser_network',
    'browser_screenshot',
    'browser_eval',
    'browser_tabs',
    'browser_close',
    'browser_smoke_check',
    'browser_fill_and_submit',
  ]) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`);
  }
  for (const def of defs) {
    assert.ok(typeof def.description === 'string' && def.description.trim().length > 0, `${def.name} 缺少工具说明 description`);
    assert.ok(typeof def.promptSnippet === 'string' && def.promptSnippet.trim().length > 0, `${def.name} 缺少 promptSnippet，系统提示词不会列出该工具`);
    assert.equal(def.parameters?.type, 'object', `${def.name} 缺少合法 JSON Schema parameters`);
    assert.ok(def.parameters?.properties && typeof def.parameters.properties === 'object', `${def.name} 缺少 parameters.properties`);
    if (def.promptGuidelines !== undefined) {
      assert.ok(Array.isArray(def.promptGuidelines) && def.promptGuidelines.every(g => typeof g === 'string' && g.trim().length > 0), `${def.name} promptGuidelines 非法`);
    }
  }
  for (const key of ['browser_snapshot', 'browser_smoke_check', 'browser_click', 'browser_eval', 'browser_screenshot', 'browser_network']) {
    const def = defs.find(d => d.name === key);
    assert.ok(def.promptGuidelines?.length > 0, `${key} 缺少 promptGuidelines`);
  }
});

test('tools：强制 PII 脱敏三态、16 KiB 预算硬上限、独立授权门禁、受限工件与复合工具全流程', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-browser-tools-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  // 故意配置 snapshotMaxBytes=32768（高于工具总上限 16 KiB），验证最终输出仍严格 ≤ 16 KiB
  mkdirSync(join(dataDir, 'plugins-config'), { recursive: true });
  writeFileSync(configFilePath(dataDir), JSON.stringify({ snapshotMaxBytes: 32768 }), 'utf8');

  const harness = createMockBrowserHarness();
  const manager = createBrowserSessionManager({
    discoverBrowserImpl: () => '/mock/chrome',
    launchBrowserImpl: harness.launchBrowserImpl,
  });

  let authorizedActions = new Set();
  let scrubMode = 'ok'; // 'ok' | 'missing' | 'throw'
  const hostCtx = {
    dataDir,
    hostId: 'local',
    hostOs: process.platform,
    isLocalHost: true,
    projectPath: dataDir,
    getSessionId: () => 'sess-tools-test',
    // 普通 scrubText 即使返回原文也绝不能被浏览器工具当作回退
    scrubText: s => s,
    get scrubTextRequired() {
      if (scrubMode === 'missing') return undefined;
      return async text => {
        if (scrubMode === 'throw') throw new Error('pii down with raw 13800138000');
        return text.replace(/13800138000/g, '{{PHONE_1}}');
      };
    },
    authorizeAction: async action => authorizedActions.has(action),
  };

  const toolList = createBrowserTools({ manager, getHost: () => hostCtx });
  const byName = new Map(toolList.map(tool => [tool.name, tool]));
  const call = (name, params = {}, signal) => byName.get(name).execute('call-1', params, signal);

  // 1) browser_smoke_check：强制脱敏且最终 UTF-8 输出严格 ≤ 16 KiB
  const smoke = await call('browser_smoke_check', { url: 'http://localhost:5173/dashboard', captureScreenshot: true });
  assert.notEqual(smoke.isError, true);
  const smokeText = smoke.content[0].text;
  assert.ok(smokeText.includes('{{PHONE_1}}'));
  assert.ok(!smokeText.includes('13800138000'));
  assert.ok(Buffer.byteLength(smokeText, 'utf8') <= 16 * 1024);

  // 2) browser_snapshot 拿 @eN 后，测试 browser_fill_and_submit 与旧引用失效
  const snap1 = await call('browser_snapshot', {});
  assert.ok(Buffer.byteLength(snap1.content[0].text, 'utf8') <= 16 * 1024);
  const refMatches = [...snap1.content[0].text.matchAll(/\[(@e\d+)\]/g)].map(m => m[1]);
  assert.ok(refMatches.length >= 2);
  const inputRef = refMatches[0];
  const btnRef = refMatches[1];

  const fillSubmit = await call('browser_fill_and_submit', {
    fields: [{ ref: inputRef, value: 'alice' }],
    submitRef: btnRef,
    waitAfterMs: 0,
  });
  assert.notEqual(fillSubmit.isError, true);
  assert.deepEqual(harness.getFillValues(), ['alice']);
  assert.equal(harness.getClickCount(), 1);

  // 提交后已生成新快照，再使用旧 btnRef 必须失败且不再触发点击
  const staleClick = await call('browser_click', { ref: btnRef });
  assert.equal(staleClick.isError, true);
  assert.match(staleClick.content[0].text, /已过期|失效/);
  assert.equal(harness.getClickCount(), 1);

  // 3) browser_eval：默认结构化查询允许，任意 JS 未授权拒绝，授权后放行
  const structTitle = await call('browser_eval', { query: 'title' });
  assert.notEqual(structTitle.isError, true);
  assert.ok(structTitle.content[0].text.includes('{{PHONE_1}}'));

  const deniedJs = await call('browser_eval', { mode: 'expression', expression: '1 + 1' });
  assert.equal(deniedJs.isError, true);
  assert.match(deniedJs.content[0].text, /独立用户授权/);

  authorizedActions.add('browser_eval_js');
  const allowedJs = await call('browser_eval', { mode: 'expression', expression: '1 + 1' });
  assert.notEqual(allowedJs.isError, true);
  assert.equal(allowedJs.content[0].text.trim(), '2');

  // 4) browser_screenshot：默认仅落盘受限工件；includeImage 未授权拒绝，授权后返回图片块
  const shotLocal = await call('browser_screenshot', {});
  assert.notEqual(shotLocal.isError, true);
  assert.equal(shotLocal.content.length, 1);
  assert.ok(shotLocal.details.artifactRef.startsWith('browser-artifacts/'));

  const shotDenied = await call('browser_screenshot', { includeImage: true });
  assert.equal(shotDenied.isError, true);
  assert.match(shotDenied.content[0].text, /独立用户授权/);

  authorizedActions.add('browser_screenshot_inline_image');
  const shotAllowed = await call('browser_screenshot', { includeImage: true });
  assert.notEqual(shotAllowed.isError, true);
  assert.equal(shotAllowed.content.length, 2);
  assert.equal(shotAllowed.content[1].type, 'image');

  // 5) browser_network 响应正文未授权拒绝，授权后强制脱敏返回
  const bodyDenied = await call('browser_network', { responseBodyForRequestId: 'r1' });
  assert.equal(bodyDenied.isError, true);
  authorizedActions.add('browser_network_response_body');
  const bodyOk = await call('browser_network', { responseBodyForRequestId: 'r1' });
  assert.notEqual(bodyOk.isError, true);
  assert.ok(bodyOk.content[0].text.includes('{{PHONE_1}}'));
  assert.ok(!bodyOk.content[0].text.includes('13800138000'));

  // 6) P0-4 失败闭锁：scrubTextRequired 缺失或抛错时绝不返回原文（也不回落普通 scrubText）
  scrubMode = 'missing';
  const resMissing = await call('browser_eval', { query: 'title' });
  assert.equal(resMissing.isError, true);
  assert.ok(!resMissing.content[0].text.includes('13800138000'));

  scrubMode = 'throw';
  const resThrow = await call('browser_eval', { query: 'title' });
  assert.equal(resThrow.isError, true);
  assert.ok(!resThrow.content[0].text.includes('13800138000'));

  // 7) 恢复正常后关闭浏览器并验证受限工件 24h 过期清理
  scrubMode = 'ok';
  const closedRes = await call('browser_close', {});
  assert.notEqual(closedRes.isError, true);
  assert.equal(manager.activeSessionCount(), 0);

  const artDir = artifactsDirForSession(dataDir, 'sess-tools-test');
  const saved = saveSessionArtifact(dataDir, 'sess-tools-test', 'old', 'txt', 'hello');
  const oldPath = join(artDir, saved.fileName);
  const expiredTime = new Date(Date.now() - ARTIFACT_TTL_MS - 10_000);
  utimesSync(oldPath, expiredTime, expiredTime);
  const pruned = pruneExpiredArtifacts(artDir);
  assert.ok(pruned.removed >= 1);
  assert.equal(existsSync(oldPath), false);
});

test('browser_click 触发原生 JS 弹窗时自动处理且不超时，dialogAction 仅对当次生效并脱敏汇报', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-browser-dialog-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const listeners = new Map();
  const dialogHandled = [];
  let pendingDialogResolve = null;
  let closed = false;
  let nextDialogType = 'confirm';
  let nextDialogMsg = '确定删除 {{PHONE_um3zzzsc}}？';

  const emit = (event, params, sid = 'ps-dialog') => {
    for (const cb of listeners.get(event) ?? []) cb(params, sid);
  };

  const cdp = {
    get closed() {
      return closed;
    },
    async send(method, params = {}) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 't-dialog', type: 'page', title: 'Dialog', url: 'http://localhost:5173/' }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'ps-dialog' };
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 2 };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 301 } };
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 10, 110, 10, 110, 50, 10, 50] } };
      }
      if (method === 'Page.handleJavaScriptDialog') {
        dialogHandled.push(params);
        if (pendingDialogResolve) {
          const r = pendingDialogResolve;
          pendingDialogResolve = null;
          r({});
        }
        return {};
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        // 模拟真实 Chrome：mouseReleased 触发 window.confirm/alert 后，只有收到 Page.handleJavaScriptDialog 才会返回
        return new Promise(resolve => {
          pendingDialogResolve = resolve;
          queueMicrotask(() => {
            emit('Page.javascriptDialogOpening', {
              type: nextDialogType,
              message: nextDialogMsg,
              defaultPrompt: '',
            });
          });
        });
      }
      return {};
    },
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    onClose() {
      return () => {};
    },
    close() {
      closed = true;
    },
  };

  const manager = createBrowserSessionManager({
    discoverBrowserImpl: () => '/mock/chrome',
    launchBrowserImpl: async () => ({
      pid: 777777,
      cdp,
      close: async () => {
        closed = true;
      },
    }),
  });

  const hostCtx = {
    dataDir,
    hostId: 'local',
    hostOs: process.platform,
    isLocalHost: true,
    projectPath: dataDir,
    getSessionId: () => 'sess-dialog-test',
    scrubTextRequired: async text => text.replace(/{{PHONE_um3zzzsc}}/g, '{{PHONE_1}}'),
  };

  const byName = new Map(createBrowserTools({ manager, getHost: () => hostCtx }).map(tool => [tool.name, tool]));
  const call = (name, params = {}) => byName.get(name).execute('call-d', params);

  // 1) 默认策略：confirm 应自动取消（accept=false），不阻塞超时，且弹窗文本经过 PII 脱敏
  const res1 = await call('browser_click', { selector: '#delete-btn' });
  assert.notEqual(res1.isError, true);
  assert.deepEqual(dialogHandled[0], { accept: false });
  assert.match(res1.content[0].text, /\[confirm\/dismissed\]/);
  assert.ok(res1.content[0].text.includes('{{PHONE_1}}'));
  assert.ok(!res1.content[0].text.includes('{{PHONE_um3zzzsc}}'));

  // 2) 显式指定 dialogAction='accept'：本次应确认（accept=true）
  const res2 = await call('browser_click', { selector: '#delete-btn', dialogAction: 'accept' });
  assert.notEqual(res2.isError, true);
  assert.deepEqual(dialogHandled[1], { accept: true });
  assert.match(res2.content[0].text, /\[confirm\/accepted\]/);

  // 3) 下一次未传 dialogAction：必须自动复位为默认策略（confirm -> accept=false）
  const res3 = await call('browser_click', { selector: '#delete-btn' });
  assert.notEqual(res3.isError, true);
  assert.deepEqual(dialogHandled[2], { accept: false });

  // 4) alert 默认应自动确认（accept=true）
  nextDialogType = 'alert';
  nextDialogMsg = '操作完成';
  const res4 = await call('browser_click', { selector: '#info-btn' });
  assert.notEqual(res4.isError, true);
  assert.deepEqual(dialogHandled[3], { accept: true });
  assert.match(res4.content[0].text, /\[alert\/accepted\]/);

  await call('browser_close', {});
});

test('browser_navigate / browser_smoke_check：下载链接触发 ERR_ABORTED 时识别为下载成功、脱敏文件名并剔除网络误报', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-browser-download-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const harness = createMockBrowserHarness();
  const manager = createBrowserSessionManager({
    discoverBrowserImpl: () => '/mock/chrome',
    launchBrowserImpl: harness.launchBrowserImpl,
  });
  const hostCtx = {
    dataDir,
    hostId: 'local',
    hostOs: process.platform,
    isLocalHost: true,
    projectPath: dataDir,
    getSessionId: () => 'sess-download-test',
    scrubTextRequired: async text => text.replace(/{{PHONE_um3zzzsc}}/g, '{{PHONE_1}}'),
  };
  const toolList = createBrowserTools({ manager, getHost: () => hostCtx });
  const byName = new Map(toolList.map(tool => [tool.name, tool]));
  const call = (name, params = {}) => byName.get(name).execute('call-dl', params);

  let mode = 'download-with-disposition';
  let seq = 0;
  harness.setNavigateHandler((params, emit) => {
    const url = String(params.url || '');
    if (mode === 'real-failure') {
      return { frameId: 'main', errorText: 'net::ERR_ABORTED' };
    }
    const requestId = `req-dl-${++seq}`;
    const guid = `dl-${seq}`;
    const filename = `host-core-v0.3.0 {{PHONE_um3zzzsc}} ${seq}.tar.gz`;
    emit('Network.requestWillBeSent', { requestId, type: 'Document', request: { url, method: 'GET' } });
    const headers = { 'content-type': 'application/octet-stream' };
    if (mode === 'download-with-disposition') {
      headers['content-disposition'] = `attachment; filename="host-core-v0.3.0-${seq}.tar.gz"`;
    }
    emit('Network.responseReceived', {
      requestId,
      type: 'Document',
      response: { url, status: 200, mimeType: 'application/octet-stream', headers },
    });
    emit('Network.loadingFailed', { requestId, errorText: 'net::ERR_ABORTED', canceled: true, type: 'Document' });
    queueMicrotask(() => {
      emit('Page.downloadWillBegin', { frameId: 'main', guid, url, suggestedFilename: filename });
      emit('Page.downloadProgress', { guid, state: 'inProgress', receivedBytes: 10, totalBytes: 20 });
      emit('Page.downloadProgress', { guid, state: 'completed', receivedBytes: 20, totalBytes: 20 });
    });
    if (mode === 'download-no-flag') {
      return { frameId: 'main', errorText: 'net::ERR_ABORTED' };
    }
    return { frameId: 'main', errorText: 'net::ERR_ABORTED', isDownload: true };
  });

  // 1) 新版 Chromium：Page.navigate 返回 isDownload + net::ERR_ABORTED，实际下载成功，不能报错
  const dl1 = await call('browser_navigate', {
    url: 'http://localhost:5173/releases/download/v0.3.0/host-core-v0.3.0-aarch64-unknown-linux-musl.tar.gz',
    waitUntil: 'domcontentloaded',
    timeoutMs: 30_000,
  });
  assert.notEqual(dl1.isError, true, dl1.content[0].text);
  const text1 = dl1.content[0].text;
  assert.match(text1, /已触发浏览器下载/);
  assert.ok(text1.includes('host-core-v0.3.0 {{PHONE_1}} 1.tar.gz'));
  assert.ok(!text1.includes('{{PHONE_um3zzzsc}}'));
  assert.match(text1, /下载状态: 已完成/);
  assert.equal(dl1.details.download, true);
  // 下载导航不得改变当前页面 URL，也不得误走页面元数据/白屏等待
  assert.equal(harness.getPageUrl(), 'http://localhost:5173/');
  assert.ok(!text1.includes('已打开页面'));

  const session = manager.getSession('sess-download-test');
  const rec1 = session.networkLogs.at(-1);
  assert.equal(rec1.failed, false);
  assert.equal(rec1.errorType, 'download');
  const netFailed = await call('browser_network', { failedOnly: true });
  assert.match(netFailed.content[0].text, /网络请求记录为空/);
  const netAll = await call('browser_network', {});
  assert.match(netAll.content[0].text, /\[download\]/);

  // 2) 旧版缺少 isDownload 且无 Content-Disposition：靠下载事件兜底确认并回补网络归类
  mode = 'download-no-flag';
  const dl2 = await call('browser_navigate', {
    url: 'http://localhost:5173/releases/download/v0.3.0/host-core-v0.3.0-x86_64-unknown-linux-musl.tar.gz',
  });
  assert.notEqual(dl2.isError, true, dl2.content[0].text);
  assert.match(dl2.content[0].text, /已触发浏览器下载/);
  assert.ok(dl2.content[0].text.includes('{{PHONE_1}}'));
  assert.match(dl2.content[0].text, /下载状态: 已完成/);
  const rec2 = session.networkLogs.at(-1);
  assert.equal(rec2.failed, false);
  assert.equal(rec2.errorType, 'download');

  // 3) browser_smoke_check 打开下载链接同样不得误报失败，并明确跳过页面巡检
  mode = 'download-with-disposition';
  const smokeDl = await call('browser_smoke_check', {
    url: 'http://localhost:5173/releases/download/v0.3.0/host-core-v0.3.0-x86_64-pc-windows-msvc.zip',
  });
  assert.notEqual(smokeDl.isError, true, smokeDl.content[0].text);
  assert.match(smokeDl.content[0].text, /已触发浏览器下载/);
  assert.match(smokeDl.content[0].text, /已跳过白屏检测/);

  // 4) 普通导航的真实 net::ERR_ABORTED（无下载事件）仍必须报错，不能吞掉失败
  mode = 'real-failure';
  const failed = await call('browser_navigate', { url: 'http://localhost:5173/aborted' });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /页面导航失败：net::ERR_ABORTED/);

  await call('browser_close', {});
});
