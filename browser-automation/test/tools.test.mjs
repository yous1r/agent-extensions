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
