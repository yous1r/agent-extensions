import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const signals = ['SIGTERM', 'SIGINT'];

function watchSignals(t) {
  // 模拟 AI 核心已有的退出钩子，插件解绑时不能误删。测试只调用新增的 once 包装器，不向进程发信号。
  const hostListener = () => {};
  const baseline = new Map();
  for (const signal of signals) {
    process.on(signal, hostListener);
    baseline.set(signal, process.rawListeners(signal));
    t.after(() => process.off(signal, hostListener));
  }
  const added = signal => process.rawListeners(signal).filter(fn => !baseline.get(signal).includes(fn));
  return {
    check(count) {
      for (const signal of signals) {
        assert.ok(process.listeners(signal).includes(hostListener));
        assert.equal(added(signal).length, count, `${signal} 的插件监听数应为 ${count}`);
      }
    },
    trigger(signal) {
      const [listener] = added(signal);
      listener.call(process, signal);
    },
  };
}

function register(extension, dataDir, sessionId) {
  const tools = new Map();
  const disposers = new Set();
  const host = {
    dataDir,
    getSessionId: () => sessionId,
    scrubTextRequired: async text => text,
    onSessionDispose(cb) {
      disposers.add(cb);
      return () => disposers.delete(cb);
    },
  };
  let shutdown;
  extension.default({
    events: { emit(name, reply) { if (name === 'workbench:get-host') reply(host); } },
    registerTool(tool) { tools.set(tool.name, tool); },
    on(name, cb) { if (name === 'session_shutdown') shutdown = cb; },
  });
  async function call(name) {
    const result = await tools.get(name).execute('test', {});
    assert.ok(!result.isError, result.content[0].text);
  }
  return {
    open: () => call('browser_console'),
    close: () => call('browser_close'),
    dispose: () => Promise.all([...disposers].map(cb => cb())),
    shutdown,
  };
}

test('反复加载 15 份扩展，未启动浏览器的会话不注册进程信号', async t => {
  const listeners = watchSignals(t);
  const sessions = [];
  for (let i = 0; i < 15; i++) {
    const extension = await import(`../extension.mjs?reload=${i}`);
    sessions.push(register(extension, undefined, `idle-${i}`));
  }
  listeners.check(0);
  await Promise.all(sessions.map(session => session.shutdown()));
  listeners.check(0);
});

// 各自加载独立副本（含 lib），只替换浏览器发现与 CDP 启动边界，保留真实工具、管理器及释放回调。
async function loadCopy(root, id) {
  const dir = join(root, id);
  const lib = join(dir, 'lib');
  mkdirSync(dir);
  copyFileSync(join(import.meta.dirname, '../extension.mjs'), join(dir, 'extension.mjs'));
  cpSync(join(import.meta.dirname, '../lib'), lib, { recursive: true });
  writeFileSync(join(lib, 'chrome-discovery.mjs'), `export const discoverBrowserExecutable = () => 'mock';`);
  writeFileSync(join(lib, 'cdp-client.mjs'), `
    export let closes = 0;
    export async function launchChromiumBrowser() {
      return {
        cdp: {
          on: () => () => {}, onClose: () => () => {},
          async send(method) {
            if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't', type: 'page' }] };
            if (method === 'Target.attachToTarget') return { sessionId: 'page' };
            return {};
          },
        },
        async close() { closes++; },
      };
    }
  `);
  const extension = await import(pathToFileURL(join(dir, 'extension.mjs')).href);
  const browser = await import(pathToFileURL(join(lib, 'cdp-client.mjs')).href);
  return { ...register(extension, root, id), count: extension.getActiveBrowserManagerCount, browser };
}

test('跨扩展副本只共享一对信号钩子，最后关闭、宿主释放、Pi 退出与信号均能解绑并重新启用', async t => {
  const listeners = watchSignals(t);
  const root = mkdtempSync(join(tmpdir(), 'wb-browser-signals-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = await loadCopy(root, 'a');
  const b = await loadCopy(root, 'b');
  try {
    await Promise.all([a.open(), b.open()]);
    listeners.check(1);
    assert.equal(a.count(), 2);
    assert.equal(b.count(), 2);
    await a.close();
    listeners.check(1);
    assert.equal(b.count(), 1);
    await b.dispose();
    listeners.check(0);
    assert.equal(a.count(), 0);
    await a.open();
    listeners.check(1);
    await a.shutdown();
    listeners.check(0);
    assert.deepEqual([a.browser.closes, b.browser.closes], [2, 1]);

    for (const signal of signals) {
      await Promise.all([a.open(), b.open()]);
      listeners.check(1);
      const before = [a.browser.closes, b.browser.closes];
      listeners.trigger(signal);
      await new Promise(resolve => setImmediate(resolve));
      listeners.check(0);
      assert.equal(b.count(), 0);
      assert.deepEqual([a.browser.closes, b.browser.closes], before.map(n => n + 1));
    }
  } finally {
    await Promise.all([a.shutdown(), b.shutdown()]);
  }
});
