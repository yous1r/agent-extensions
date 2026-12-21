import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import browserAutomationExtension, { getActiveBrowserManagerCount } from '../extension.mjs';
import { buildSafeBrowserEnv, launchChromiumBrowser } from '../lib/cdp-client.mjs';
import { discoverBrowserExecutable } from '../lib/chrome-discovery.mjs';
import { DEFAULT_CONFIG, clampConfig, configFilePath, readBrowserConfig } from '../lib/config.mjs';
import { createLocalLoopbackProxy, isLoopbackHost, parseHostPort } from '../lib/local-proxy.mjs';
import { createPreviewStore, previewSessionDir } from '../lib/preview-store.mjs';
import {
  createBrowserSessionManager,
  normalizeProjectPathForHost,
  resolveProfileDir,
} from '../lib/session-manager.mjs';
import {
  buildAriaSnapshot,
  createSessionRefAllocator,
  resolveActiveRef,
  truncateUtf8Safe,
} from '../lib/snapshot.mjs';

function makeTempDir(prefix = 'wb-browser-core-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('config & chrome-discovery：配置默认值、范围钳制、安全环境剥离与跨平台浏览器发现', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readBrowserConfig(dir), DEFAULT_CONFIG);
  const clamped = clampConfig({
    headed: true,
    idleTimeoutSec: 5, // 低于 min 30 -> 30
    snapshotMaxBytes: 999_999, // 高于 max 32768 -> 32768
    previewQuality: 5, // 低于 min 20 -> 20
    executablePath: 'C:\\Chrome\\chrome.exe',
  });
  assert.equal(clamped.headed, true);
  assert.equal(clamped.idleTimeoutSec, 30);
  assert.equal(clamped.snapshotMaxBytes, 32768);
  assert.equal(clamped.previewQuality, 20);

  // 配置文件损坏时回退默认值
  const cfgPath = configFilePath(dir);
  mkdirSync(join(dir, 'plugins-config'), { recursive: true });
  writeFileSync(cfgPath, '{bad json', 'utf8');
  assert.deepEqual(readBrowserConfig(dir), DEFAULT_CONFIG);

  // 浏览器子进程环境必须剥离 WB_* / HOST_CORE_* / PI_*
  const safeEnv = buildSafeBrowserEnv({
    PATH: '/usr/bin',
    WB_CORE_TOKEN: 'secret-1',
    HOST_CORE_TOKEN: 'secret-2',
    PI_API_KEY: 'secret-3',
    AWS_SECRET_ACCESS_KEY: 'secret-4',
    HOME: '/home/dev',
  });
  assert.equal(safeEnv.PATH, '/usr/bin');
  assert.equal(safeEnv.HOME, '/home/dev');
  assert.equal(safeEnv.WB_CORE_TOKEN, undefined);
  assert.equal(safeEnv.HOST_CORE_TOKEN, undefined);
  assert.equal(safeEnv.PI_API_KEY, undefined);
  assert.equal(safeEnv.AWS_SECRET_ACCESS_KEY, undefined);

  // 浏览器发现：显式配置优先 -> WB_BROWSER_PATH -> 平台默认 -> 报错
  assert.equal(
    discoverBrowserExecutable({
      executablePath: '/custom/chrome',
      checkExists: p => p === '/custom/chrome',
    }),
    '/custom/chrome',
  );
  assert.equal(
    discoverBrowserExecutable({
      env: { WB_BROWSER_PATH: '/env/chromium' },
      checkExists: p => p === '/env/chromium',
    }),
    '/env/chromium',
  );
  assert.equal(
    discoverBrowserExecutable({
      platform: 'linux',
      env: {},
      checkExists: p => p === '/usr/bin/chromium',
    }),
    '/usr/bin/chromium',
  );
  assert.throws(
    () => discoverBrowserExecutable({ platform: 'linux', env: {}, checkExists: () => false }),
    /未在本机发现/,
  );
});

test('local-proxy：HTTP 与 CONNECT 回环穿透、非回环 SSRF 403 拦截与 onBlocked 确定性归类', async t => {
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.4.5.6'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('169.254.169.254'), false);
  assert.equal(isLoopbackHost('10.0.0.1'), false);
  assert.equal(isLoopbackHost('example.com'), false);
  assert.deepEqual(parseHostPort('[::1]:5173'), { host: '::1', port: 5173 });

  // 模拟远端回环 HTTP 服务
  const targetHttp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`target-ok:${req.url}`);
  });
  await new Promise(resolve => targetHttp.listen(0, '127.0.0.1', resolve));
  const targetPort = targetHttp.address().port;

  // 模拟 HostClient.openTunnel（直接连接 targetHttp，按 HostTunnelStream 契约实现）
  const openTunnel = async ({ host, port }) => {
    const sock = net.connect({ host: host === 'localhost' ? '127.0.0.1' : host, port });
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    let closed = false;
    let consumer = null;
    const queue = [];
    let endCb = null;
    let eof = false;
    let draining = false;
    let resolveFin;
    const finished = new Promise(resolve => {
      resolveFin = resolve;
    });
    const pump = async () => {
      if (draining || !consumer) return;
      draining = true;
      try {
        while (queue.length > 0 && !closed) {
          await consumer(queue.shift());
        }
        if (eof && endCb) endCb();
      } finally {
        draining = false;
      }
    };
    sock.on('data', d => {
      queue.push(new Uint8Array(d));
      void pump();
    });
    sock.on('end', () => {
      eof = true;
      void pump();
    });
    sock.on('close', () => {
      closed = true;
      resolveFin({ bytesTx: 0, bytesRx: 0, reason: 'eof' });
    });
    return {
      streamId: 1,
      host,
      port,
      get closed() {
        return closed;
      },
      write: chunk => new Promise((resolve, reject) => sock.write(Buffer.from(chunk), err => (err ? reject(err) : resolve()))),
      end: () => new Promise(resolve => sock.end(() => resolve())),
      close: () => {
        closed = true;
        sock.destroy();
      },
      onData: cb => {
        consumer = cb;
        void pump();
        return () => {
          consumer = null;
        };
      },
      onEnd: cb => {
        endCb = cb;
        if (eof && queue.length === 0) cb();
        return () => {
          endCb = null;
        };
      },
      finished,
    };
  };

  const blocked = [];
  const proxy = await createLocalLoopbackProxy({
    openTunnel,
    onBlocked: item => blocked.push(item),
  });
  t.after(async () => {
    await proxy.close();
    targetHttp.close();
  });

  // 1) 普通 HTTP 请求访问远端回环成功透传
  const okBody = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxy.port, method: 'GET', path: `http://localhost:${targetPort}/hello?x=1`, headers: { host: `localhost:${targetPort}` } },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(okBody.status, 200);
  assert.equal(okBody.text, 'target-ok:/hello?x=1');

  // 2) 非回环 HTTP 请求被拒绝 403 且触发 onBlocked
  const blockedHttp = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://example.com/cdn.js', headers: { host: 'example.com' } },
      res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(blockedHttp, 403);
  assert.ok(blocked.some(b => b.target === 'example.com:80'));

  // 3) 非回环 CONNECT 请求返回 403 且触发 onBlocked；回环 CONNECT 建通 200 并成功收发 HTTP
  const connectBlocked = await new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, '127.0.0.1', () => {
      sock.write('CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n');
    });
    sock.once('data', d => {
      resolve(d.toString('utf8'));
      sock.destroy();
    });
    sock.once('error', reject);
  });
  assert.ok(connectBlocked.startsWith('HTTP/1.1 403'));
  assert.ok(blocked.some(b => b.method === 'CONNECT' && b.target === '169.254.169.254:443'));

  const connectOk = await new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, '127.0.0.1', () => {
      sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    });
    let stage = 0;
    let body = '';
    sock.on('data', d => {
      const s = d.toString('utf8');
      if (stage === 0) {
        assert.ok(s.startsWith('HTTP/1.1 200'));
        stage = 1;
        sock.write(`GET /via-connect HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
      } else {
        body += s;
      }
    });
    sock.on('end', () => resolve(body));
    sock.on('error', reject);
  });
  assert.ok(connectOk.includes('target-ok:/via-connect'));
});

test('snapshot：@eN 单调高水位不复用、密码脱敏、UTF-8 预算不切 PII 占位符与版本失效', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const alloc1 = createSessionRefAllocator(dir, 'sess-alpha');
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: '登录页' }, childIds: ['2', '3', '4'] },
    { nodeId: '2', parentId: '1', role: { value: 'textbox' }, name: { value: '手机号' }, value: { value: '13800138000' }, backendDOMNodeId: 101 },
    { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: '密码' }, value: { value: 'super-secret' }, properties: [{ name: 'protected', value: { value: true } }], backendDOMNodeId: 102 },
    { nodeId: '4', parentId: '1', role: { value: 'button' }, name: { value: '提交订单' }, backendDOMNodeId: 103 },
  ];
  const ctx1 = { sessionId: 'sess-alpha', instanceId: 'i1', targetId: 't1', frameId: 'f1', documentId: 'doc-1', snapshotSeq: 1 };
  const snap1 = await buildAriaSnapshot({
    nodes,
    allocator: alloc1,
    context: ctx1,
    scrubFn: async s => s.replace(/13800138000/g, '{{PHONE_1}}'),
    maxBytes: 4096,
  });
  assert.ok(snap1.text.includes('{{PHONE_1}}'));
  assert.ok(!snap1.text.includes('13800138000'));
  assert.ok(!snap1.text.includes('super-secret'));
  assert.ok(snap1.text.includes('[REDACTED]'));
  assert.ok(snap1.refs.has('@e1'));
  assert.ok(snap1.refs.has('@e3'));

  // 第二次快照单调递增，绝不重新从 @e1 编号
  const ctx2 = { ...ctx1, snapshotSeq: 2 };
  const snap2 = await buildAriaSnapshot({
    nodes,
    allocator: alloc1,
    context: ctx2,
    scrubFn: async s => s,
    maxBytes: 4096,
  });
  assert.equal(snap2.refs.has('@e1'), false);
  assert.ok(snap2.refs.has('@e4'));

  // 旧引用在 ctx2 下必须失效
  assert.equal(resolveActiveRef(snap1.refs, '@e1', ctx1).ok, true);
  assert.equal(resolveActiveRef(snap1.refs, '@e1', ctx2).ok, false);
  assert.equal(resolveActiveRef(snap1.refs, '@e1', { ...ctx1, documentId: 'doc-2' }).ok, false);

  // 模拟进程重启后重新构造分配器：从持久化高水位继续跳号，绝不回退
  const allocAfterRestart = createSessionRefAllocator(dir, 'sess-alpha');
  const nextRef = allocAfterRestart.allocate();
  const nextNum = Number(nextRef.slice(2));
  assert.ok(nextNum > 100, `重启后编号应大于已预留高水位，实际 ${nextRef}`);

  // UTF-8 截断绝不切断 {{PHONE_1}} 占位符
  const cut = truncateUtf8Safe('hello {{PHONE_1}} tail', 24, '...');
  assert.ok(!cut.includes('{{PHONE_1') || cut.includes('{{PHONE_1}}'));
  assert.ok(Buffer.byteLength(cut, 'utf8') <= 24);
});

test('Profile 隔离（POSIX 大小写 + 宿主隔离）、并发目录锁、版本化预览帧与统一幂等回收', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) POSIX 大小写敏感 vs Windows 大小写不敏感
  assert.notEqual(
    normalizeProjectPathForHost('/srv/App', 'linux'),
    normalizeProjectPathForHost('/srv/app', 'linux'),
  );
  assert.equal(
    normalizeProjectPathForHost('D:\\Work\\App\\', 'win32'),
    normalizeProjectPathForHost('d:/work/app', 'win32'),
  );

  // 2) 跨宿主同源绝不共享 Profile（哪怕 sharedProfileAcrossProjects=true）
  const sharedA = resolveProfileDir({
    dataDir: dir,
    sessionId: 's1',
    hostId: 'remote-a',
    hostOs: 'linux',
    projectPath: '/app',
    persistProfile: true,
    sharedProfileAcrossProjects: true,
  });
  const sharedB = resolveProfileDir({
    dataDir: dir,
    sessionId: 's2',
    hostId: 'remote-b',
    hostOs: 'linux',
    projectPath: '/app',
    persistProfile: true,
    sharedProfileAcrossProjects: true,
  });
  assert.notEqual(sharedA.dir, sharedB.dir);

  // 3) 版本化预览帧先写帧再更新 state.json，并只保留当前与上一帧
  const store = createPreviewStore(dir, 'sess-prev', 'inst1');
  store.publishFrameAndState(Buffer.from([0xff, 0xd8, 1]), { active: true });
  store.publishFrameAndState(Buffer.from([0xff, 0xd8, 2]), { active: true });
  store.publishFrameAndState(Buffer.from([0xff, 0xd8, 3]), { active: true });
  const prevDir = previewSessionDir(dir, 'sess-prev');
  const jpgs = readdirSync(prevDir).filter(f => f.endsWith('.jpg')).sort();
  // 保留最近 8 帧，避免客户端读 state.json 后取帧期间被新帧回收（404 闪烁）
  assert.deepEqual(jpgs, ['frame-inst1-1.jpg', 'frame-inst1-2.jpg', 'frame-inst1-3.jpg']);
  // 与上一帧字节完全相同的静止画面不推进帧号，只刷新元数据
  const dup = store.publishFrameAndState(Buffer.from([0xff, 0xd8, 3]), { active: true });
  assert.equal(dup, null);
  assert.equal(store.frameSeq, 3);
  assert.equal(store.frameFile, 'frame-inst1-3.jpg');
  // 继续发布到超过 8 帧后，只保留最新 8 帧
  for (let seq = 4; seq <= 12; seq += 1) {
    store.publishFrameAndState(Buffer.from([0xff, 0xd8, seq]), { active: true });
  }
  const jpgsAfter = readdirSync(prevDir).filter(f => f.endsWith('.jpg')).sort();
  assert.equal(jpgsAfter.length, 8);
  assert.deepEqual(jpgsAfter, [
    'frame-inst1-10.jpg',
    'frame-inst1-11.jpg',
    'frame-inst1-12.jpg',
    'frame-inst1-5.jpg',
    'frame-inst1-6.jpg',
    'frame-inst1-7.jpg',
    'frame-inst1-8.jpg',
    'frame-inst1-9.jpg',
  ]);
  const stateJson = JSON.parse(readFileSync(join(prevDir, 'state.json'), 'utf8'));
  assert.equal(stateJson.frameSeq, 12);
  assert.equal(stateJson.frameFile, 'frame-inst1-12.jpg');
  store.cleanup();
  assert.equal(existsSync(prevDir), false);

  // 4) 会话管理器：同持久 Profile 并发冲突拦截 + 观看租约驱动 Screencast 启停 + 幂等 close
  const cdpCalls = [];
  let viewerCb = null;
  let disposeCb = null;
  let browserClosedCount = 0;

  // 写入 persistProfile=true, livePreview=true
  mkdirSync(join(dir, 'plugins-config'), { recursive: true });
  writeFileSync(
    configFilePath(dir),
    JSON.stringify({ persistProfile: true, livePreview: true }),
    'utf8',
  );

  const mgr = createBrowserSessionManager({
    discoverBrowserImpl: () => '/mock/chrome',
    launchBrowserImpl: async () => ({
      pid: 999999,
      cdp: {
        closed: false,
        send: async (method, params) => {
          cdpCalls.push(method);
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't1', type: 'page' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'ps-1' };
          return { method, params };
        },
        on: () => () => {},
        onClose: () => () => {},
        close: () => {},
      },
      close: async () => {
        browserClosedCount += 1;
      },
    }),
  });

  const makeHost = sid => ({
    dataDir: dir,
    hostId: 'local',
    hostOs: 'linux',
    isLocalHost: true,
    projectPath: '/workspace/demo',
    getSessionId: () => sid,
    onViewerChange: (_pid, cb) => {
      viewerCb = cb;
      cb(0);
      return () => {};
    },
    onSessionDispose: cb => {
      disposeCb = cb;
      return () => {};
    },
  });

  const s1 = await mgr.ensureSession(makeHost('sess-one'));
  // 无观看者时不得启动 Screencast
  assert.equal(cdpCalls.includes('Page.startScreencast'), false);

  // 另一个会话尝试使用同一持久化 Profile 必须被目录锁拒绝
  await assert.rejects(() => mgr.ensureSession(makeHost('sess-two')), /占用/);

  // 观看者接入 -> 启动 Screencast；最后观看者离开 -> 停止 Screencast
  viewerCb(1);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(cdpCalls.includes('Page.startScreencast'), true);
  viewerCb(0);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(cdpCalls.includes('Page.stopScreencast'), true);

  // 重复/并发释放幂等：通过 onSessionDispose 与 closeSession 并发触发只关闭浏览器 1 次
  await Promise.all([disposeCb(), mgr.closeSession('sess-one'), s1.close()]);
  assert.equal(browserClosedCount, 1);
  assert.equal(mgr.activeSessionCount(), 0);
  // 持久化 Profile 保留且锁已释放，新会话可重新占用
  assert.equal(existsSync(s1.profile.dir), true);
  const s2 = await mgr.ensureSession(makeHost('sess-two'));
  await s2.close();
});

test('panel.js：Solid 2 return 清理契约，20 次切换/暂停/卸载与并发租约竞态均零泄露', async () => {
  const panelPath = fileURLToPath(new URL('../panel.js', import.meta.url));
  const panelSrc = readFileSync(panelPath, 'utf8');

  // 轻量 Solid 2 语义模拟器：createEffect / onSettled 均通过返回清理函数释放，调用 onCleanup 即判失败
  function createMockSolid2() {
    const effects = [];
    const settledCleanups = [];
    let currentDeps = null;
    let inSideEffect = false;
    const forbiddenOnCleanupCalls = [];

    function createSignal(initial) {
      let value = initial;
      const subs = new Set();
      const get = () => {
        if (currentDeps) subs.add(currentDeps);
        return value;
      };
      const set = next => {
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
      eff.dirty = false;
      const prev = currentDeps;
      currentDeps = eff;
      let nextVal;
      try {
        nextVal = eff.compute(eff.prevVal);
      } finally {
        currentDeps = prev;
      }
      const same =
        eff.hasRun &&
        (Object.is(nextVal, eff.prevVal) ||
          (typeof nextVal === 'object' &&
            nextVal !== null &&
            typeof eff.prevVal === 'object' &&
            eff.prevVal !== null &&
            JSON.stringify(nextVal) === JSON.stringify(eff.prevVal)));
      if (same) return;
      if (typeof eff.cleanup === 'function') {
        const fn = eff.cleanup;
        eff.cleanup = null;
        fn();
      }
      eff.prevVal = nextVal;
      eff.hasRun = true;
      inSideEffect = true;
      try {
        const ret = eff.effect(nextVal);
        eff.cleanup = typeof ret === 'function' ? ret : null;
      } finally {
        inSideEffect = false;
      }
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
      inSideEffect = true;
      try {
        const ret = cb();
        if (typeof ret === 'function') settledCleanups.push(ret);
      } finally {
        inSideEffect = false;
      }
    }

    function onCleanup(fn) {
      if (inSideEffect) forbiddenOnCleanupCalls.push(fn);
      return fn;
    }

    function disposeAll() {
      for (const eff of [...effects].reverse()) {
        eff.disposed = true;
        if (typeof eff.cleanup === 'function') {
          const fn = eff.cleanup;
          eff.cleanup = null;
          fn();
        }
      }
      for (const fn of [...settledCleanups].reverse()) fn();
      settledCleanups.length = 0;
    }

    return {
      solid: { createSignal, createEffect, onSettled, onCleanup },
      disposeAll,
      forbiddenOnCleanupCalls,
    };
  }

  const settle = () => new Promise(r => setImmediate(r));

  function mountPanel({ delayPost = false } = {}) {
    const rt = createMockSolid2();
    let seq = 0;
    let frameSeq = 0;
    let postCount = 0;
    let visibilityState = 'visible';
    const docListeners = new Set();
    const intervals = new Map();
    const timeouts = new Map();
    const leases = new Set();
    const urls = new Set();
    const pendingPosts = [];
    const buttons = [];
    let component = null;

    const [panelVisible, setPanelVisible] = rt.solid.createSignal(true);
    const [sessionId, setSessionId] = rt.solid.createSignal('sess-1');

    const wb = {
      pluginApiVersion: 2,
      solid: rt.solid,
      usePanelVisible: () => panelVisible,
      registerPanel: mod => {
        component = mod.component;
      },
      h: (tag, props = {}, ...children) => {
        const node = { tag, props, children, style: {} };
        if (tag === 'button') buttons.push(node);
        return node;
      },
      api: async (path, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        if (method === 'POST' && path.endsWith('/viewers')) {
          postCount += 1;
          const id = `lease-${++seq}`;
          if (delayPost) {
            await new Promise(resolve => pendingPosts.push(resolve));
          }
          leases.add(id);
          return { leaseId: id, ttlMs: 6000 };
        }
        if (method === 'DELETE' && path.includes('/viewers/')) {
          leases.delete(decodeURIComponent(path.split('/').at(-1)));
          return { ok: true };
        }
        if (method === 'PATCH' && path.includes('/viewers/')) {
          return { ok: true };
        }
        if (path.endsWith('/state.json')) {
          const match = /\/sessions\/([^/]+)\/state\.json$/.exec(path);
          const sid = match ? decodeURIComponent(match[1]) : 'sess-1';
          frameSeq += 1;
          return {
            sessionId: sid,
            instanceId: 'inst-1',
            active: true,
            livePreview: true,
            frameSeq,
            frameFile: `frame-inst-1-${frameSeq}.jpg`,
            url: 'http://localhost:3000',
            title: 'demo',
          };
        }
        return {};
      },
      apiBlob: async () => ({ size: 16 }),
    };

    const doc = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (ev, fn) => {
        if (ev === 'visibilitychange') docListeners.add(fn);
      },
      removeEventListener: (ev, fn) => {
        if (ev === 'visibilitychange') docListeners.delete(fn);
      },
    };

    const ctx = {
      window: {
        workbench: wb,
        setInterval: (fn, ms) => {
          const id = ++seq;
          intervals.set(id, { fn, ms });
          return id;
        },
      },
      clearInterval: id => intervals.delete(id),
      setTimeout: (fn, ms) => {
        const id = ++seq;
        timeouts.set(id, { fn, ms });
        return id;
      },
      clearTimeout: id => timeouts.delete(id),
      document: doc,
      URL: {
        createObjectURL: () => {
          const url = `blob:mock-${++seq}`;
          urls.add(url);
          return url;
        },
        revokeObjectURL: url => urls.delete(url),
      },
      Image: class MockImage {
        set src(_v) {
          this.onload?.();
        }
      },
      AbortController,
    };

    vm.runInNewContext(panelSrc, ctx);
    assert.equal(typeof component, 'function');
    const props = {
      tab: {
        get sessionId() {
          return sessionId();
        },
      },
    };
    component(props);
    return {
      rt,
      setPanelVisible,
      setSessionId,
      setDocVisible: next => {
        visibilityState = next ? 'visible' : 'hidden';
        for (const fn of [...docListeners]) fn();
      },
      togglePause: () => buttons[0]?.props?.onClick?.(),
      intervals,
      timeouts,
      leases,
      urls,
      docListeners,
      pendingPosts,
      getPostCount: () => postCount,
      flushTimeouts: () => {
        for (const [id, item] of [...timeouts]) {
          timeouts.delete(id);
          item.fn();
        }
      },
    };
  }

  // 场景 1：20 次混合显示/隐藏、标签页切换、会话切换、暂停/恢复与卸载后全部归零
  const s1 = mountPanel();
  await settle();
  assert.equal(s1.rt.forbiddenOnCleanupCalls.length, 0, 'createEffect/onSettled 内不得调用 onCleanup');
  assert.equal(s1.intervals.size, 2);
  assert.equal(s1.leases.size, 1);

  for (let i = 0; i < 20; i += 1) {
    s1.setPanelVisible(false);
    await settle();
    assert.equal(s1.intervals.size, 0);
    assert.equal(s1.leases.size, 0);

    s1.setPanelVisible(true);
    await settle();
    assert.equal(s1.intervals.size, 2);
    assert.equal(s1.leases.size, 1);

    if (i % 4 === 0) {
      s1.setDocVisible(false);
      await settle();
      assert.equal(s1.intervals.size, 0);
      assert.equal(s1.leases.size, 0);
      s1.setDocVisible(true);
      await settle();
    }
    if (i % 5 === 0) {
      s1.setSessionId(i % 10 === 0 ? 'sess-2' : 'sess-1');
      await settle();
      assert.equal(s1.intervals.size, 2);
      assert.equal(s1.leases.size, 1);
    }
  }

  // 暂停与恢复
  s1.togglePause();
  await settle();
  assert.equal(s1.intervals.size, 0);
  assert.equal(s1.leases.size, 0);
  s1.togglePause();
  await settle();
  assert.equal(s1.intervals.size, 2);
  assert.equal(s1.leases.size, 1);

  // 切到空会话并卸载：定时器、延迟 revoke 定时器、租约、Blob URL、document 监听全归零
  s1.setSessionId('');
  await settle();
  assert.equal(s1.intervals.size, 0);
  assert.equal(s1.timeouts.size, 0);
  assert.equal(s1.leases.size, 0);
  assert.equal(s1.urls.size, 0);

  s1.rt.disposeAll();
  await settle();
  assert.equal(s1.docListeners.size, 0);
  assert.equal(s1.intervals.size, 0);
  assert.equal(s1.timeouts.size, 0);
  assert.equal(s1.leases.size, 0);
  assert.equal(s1.urls.size, 0);
  assert.equal(s1.rt.forbiddenOnCleanupCalls.length, 0);

  // 场景 2：POST /viewers 慢返回时 renewTimer 触发不得并发重复申请，且隐藏后迟到返回立即 DELETE
  const s2 = mountPanel({ delayPost: true });
  await settle();
  assert.equal(s2.getPostCount(), 1);
  const renewEntry = [...s2.intervals.values()].find(x => x.ms === 2000);
  assert.ok(renewEntry);
  renewEntry.fn();
  await settle();
  assert.equal(s2.getPostCount(), 1, 'POST /viewers 在途时 renewLease 不得发起重复 POST');

  // 尚未返回前隐藏面板，随后放行迟到的 POST 响应：必须立即触发 DELETE 使租约数归 0
  s2.setPanelVisible(false);
  await settle();
  assert.equal(s2.intervals.size, 0);
  for (const resolvePost of s2.pendingPosts.splice(0)) resolvePost();
  await settle();
  await settle();
  assert.equal(s2.leases.size, 0, '隐藏后迟到返回的 leaseId 必须立刻 DELETE 释放');
  s2.rt.disposeAll();
  await settle();
  assert.equal(s2.urls.size, 0);
});

test('local-proxy（FR-3）：50 次普通 HTTP 隧道归零、建连期断连立即回收、SSE 持续保活且断连立即释放', async t => {
  const seenUpstreamConnectionHeaders = [];
  const sseServerStreams = new Set();

  const targetHttp = http.createServer((req, res) => {
    seenUpstreamConnectionHeaders.push(req.headers.connection);
    if (req.url === '/sse-long') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      res.write('data: first\n\n');
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write('data: second\n\n');
        }
      }, 45);
      sseServerStreams.add(res);
      res.on('close', () => {
        clearTimeout(timer);
        sseServerStreams.delete(res);
      });
      return;
    }
    if (req.url === '/sse-finite') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: a\n\n');
      setTimeout(() => {
        res.write('data: b\n\n');
        res.end();
      }, 30);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`ok:${req.url}`);
  });
  await new Promise(resolve => targetHttp.listen(0, '127.0.0.1', resolve));
  const targetPort = targetHttp.address().port;

  let nextStreamId = 1;
  let openCallsStarted = 0;
  let openTunnelCount = 0;
  let totalOpened = 0;
  let totalClosed = 0;
  let openGate = null;

  const openTunnel = async ({ host, port }) => {
    openCallsStarted += 1;
    if (openGate) {
      await openGate;
    }
    const sock = net.connect({ host: host === 'localhost' ? '127.0.0.1' : host, port });
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    const streamId = nextStreamId++;
    openTunnelCount += 1;
    totalOpened += 1;
    let closed = false;
    let consumer = null;
    const queue = [];
    let endCb = null;
    let eof = false;
    let draining = false;
    let resolveFin;
    const finished = new Promise(resolve => {
      resolveFin = resolve;
    });
    const markClosed = () => {
      if (closed) return;
      closed = true;
      openTunnelCount -= 1;
      totalClosed += 1;
      resolveFin({ bytesTx: 0, bytesRx: 0, reason: 'eof' });
    };
    const pump = async () => {
      if (draining || !consumer) return;
      draining = true;
      try {
        while (queue.length > 0 && !closed) {
          await consumer(queue.shift());
        }
        if (eof && endCb) endCb();
      } finally {
        draining = false;
      }
    };
    sock.on('data', d => {
      queue.push(new Uint8Array(d));
      void pump();
    });
    sock.on('end', () => {
      eof = true;
      void pump();
    });
    sock.on('close', markClosed);
    return {
      streamId,
      host,
      port,
      get closed() {
        return closed;
      },
      write: chunk =>
        new Promise((resolve, reject) => {
          if (closed || sock.destroyed) return reject(new Error('tunnel closed'));
          sock.write(Buffer.from(chunk), err => (err ? reject(err) : resolve()));
        }),
      end: () =>
        new Promise(resolve => {
          if (closed || sock.destroyed) return resolve();
          sock.end(() => resolve());
        }),
      close: () => {
        markClosed();
        if (!sock.destroyed) sock.destroy();
      },
      onData: cb => {
        consumer = cb;
        void pump();
        return () => {
          consumer = null;
        };
      },
      onEnd: cb => {
        endCb = cb;
        if (eof && queue.length === 0) cb();
        return () => {
          endCb = null;
        };
      },
      finished,
    };
  };

  const proxy = await createLocalLoopbackProxy({ openTunnel });
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  t.after(async () => {
    keepAliveAgent.destroy();
    for (const s of [...sseServerStreams]) s.destroy();
    await proxy.close();
    targetHttp.closeAllConnections?.();
    targetHttp.close();
  });

  const waitUntil = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise(r => setTimeout(r, 10));
    }
    return pred();
  };

  // 1) 连续 50 次普通 HTTP（下游复用 Keep-Alive Agent）：全部成功、上游均收 connection: close、活跃隧道即刻归 0
  for (let i = 0; i < 50; i += 1) {
    const body = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          agent: keepAliveAgent,
          method: 'GET',
          path: `http://localhost:${targetPort}/item-${i}`,
          headers: { host: `localhost:${targetPort}` },
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(body.status, 200);
    assert.equal(body.text, `ok:/item-${i}`);
  }
  assert.equal(
    await waitUntil(() => openTunnelCount === 0 && proxy.activeTunnelCount() === 0),
    true,
    `50 次普通 HTTP 后隧道必须全部回收，当前 openTunnelCount=${openTunnelCount}, active=${proxy.activeTunnelCount()}`,
  );
  assert.equal(totalOpened, 50);
  assert.equal(totalClosed, 50);
  assert.equal(seenUpstreamConnectionHeaders.length, 50);
  assert.ok(seenUpstreamConnectionHeaders.every(v => v === 'close'));

  // 2) 建连竞态：request / upgrade / connect 在 await openTunnel 期间客户端断开，隧道放行后立即关闭
  let releaseGate;
  openGate = new Promise(resolve => {
    releaseGate = resolve;
  });

  const abortHttpReq = http.request({
    host: '127.0.0.1',
    port: proxy.port,
    method: 'GET',
    path: `http://localhost:${targetPort}/abort-during-open`,
    headers: { host: `localhost:${targetPort}` },
  });
  abortHttpReq.on('error', () => {});
  abortHttpReq.end();

  const abortConnectSock = net.connect(proxy.port, '127.0.0.1', () => {
    abortConnectSock.write(`CONNECT localhost:${targetPort} HTTP/1.1\r\nHost: localhost:${targetPort}\r\n\r\n`);
  });
  abortConnectSock.on('error', () => {});

  const abortUpgradeSock = net.connect(proxy.port, '127.0.0.1', () => {
    abortUpgradeSock.write(
      `GET http://localhost:${targetPort}/ws HTTP/1.1\r\nHost: localhost:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
  });
  abortUpgradeSock.on('error', () => {});

  assert.equal(
    await waitUntil(() => openCallsStarted === 53),
    true,
    `3 个建连竞态请求都应进入 openTunnel，当前 openCallsStarted=${openCallsStarted}`,
  );
  abortHttpReq.destroy();
  abortConnectSock.destroy();
  abortUpgradeSock.destroy();
  await new Promise(r => setTimeout(r, 40));

  openGate = null;
  releaseGate();

  assert.equal(
    await waitUntil(() => totalOpened === 53 && totalClosed === 53 && openTunnelCount === 0 && proxy.activeTunnelCount() === 0),
    true,
    `建连中断后新建的 3 条隧道必须全部立即回收，当前 opened=${totalOpened}, closed=${totalClosed}, open=${openTunnelCount}, active=${proxy.activeTunnelCount()}`,
  );

  // 3) SSE 长连接：持续收到多条事件期间保持 1 条活跃隧道，客户端断开后立刻归 0
  const sseChunks = [];
  const sseReq = http.request(
    {
      host: '127.0.0.1',
      port: proxy.port,
      method: 'GET',
      path: `http://localhost:${targetPort}/sse-long`,
      headers: { host: `localhost:${targetPort}`, accept: 'text/event-stream' },
    },
    res => {
      res.on('data', c => sseChunks.push(c.toString('utf8')));
    },
  );
  sseReq.on('error', () => {});
  sseReq.end();

  assert.equal(
    await waitUntil(() => sseChunks.join('').includes('data: first') && sseChunks.join('').includes('data: second')),
    true,
    'SSE 响应必须持续收到后续分片而不被提前切断',
  );
  assert.equal(proxy.activeTunnelCount(), 1, 'SSE 流活跃期间隧道应保持开启');
  assert.equal(openTunnelCount, 1);

  sseReq.destroy();
  assert.equal(
    await waitUntil(() => openTunnelCount === 0 && proxy.activeTunnelCount() === 0),
    true,
    'SSE 客户端断开后远端隧道必须立即关闭',
  );

  // 4) SSE 服务端主动结束流：完整收到事件后隧道同样确定性归 0
  const finiteSse = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: 'GET',
        path: `http://localhost:${targetPort}/sse-finite`,
        headers: { host: `localhost:${targetPort}`, accept: 'text/event-stream' },
      },
      res => {
        let out = '';
        res.on('data', c => {
          out += c.toString('utf8');
        });
        res.on('end', () => resolve(out));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.ok(finiteSse.includes('data: a') && finiteSse.includes('data: b'));
  assert.equal(
    await waitUntil(() => openTunnelCount === 0 && proxy.activeTunnelCount() === 0),
    true,
    'SSE 服务端正常结束流后隧道必须归 0',
  );
});

test('extension.mjs & cdp-client & session-manager（FR-5）：进程信号监听不线性增长、CDP 连接与 initPage 失败必回收浏览器进程树', async t => {
  // 1) extension.mjs：反复为 15 个会话注册扩展，SIGTERM/SIGINT 监听数总增量不超过 1 且空闲管理器不滞留
  const beforeTerm = process.listenerCount('SIGTERM');
  const beforeInt = process.listenerCount('SIGINT');
  const shutdownHooks = [];

  for (let i = 0; i < 15; i += 1) {
    const tools = [];
    browserAutomationExtension({
      events: { emit() {} },
      registerTool(tool) {
        tools.push(tool.name);
      },
      on(eventName, cb) {
        if (eventName === 'session_shutdown') shutdownHooks.push(cb);
      },
    });
    assert.equal(tools.length, 14);
  }
  assert.ok(
    process.listenerCount('SIGTERM') - beforeTerm <= 1,
    `SIGTERM 监听数不得随会话数线性增长：before=${beforeTerm}, after=${process.listenerCount('SIGTERM')}`,
  );
  assert.ok(
    process.listenerCount('SIGINT') - beforeInt <= 1,
    `SIGINT 监听数不得随会话数线性增长：before=${beforeInt}, after=${process.listenerCount('SIGINT')}`,
  );
  assert.equal(getActiveBrowserManagerCount(), 0, '无活跃浏览器会话时全局注册表不得滞留 manager 闭包');
  for (const hook of shutdownHooks) {
    await hook();
  }
  assert.equal(getActiveBrowserManagerCount(), 0);

  // 2) cdp-client.mjs：spawn 成功拿到 wsUrl 后 connectCdpWebSocket 失败时必须强杀进程树且解绑 stderr 监听
  {
    const killedPids = [];
    let fakeStderr = null;
    let stderrResumed = false;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 43210;
      child.exitCode = null;
      fakeStderr = new PassThrough();
      const origResume = fakeStderr.resume.bind(fakeStderr);
      fakeStderr.resume = () => {
        stderrResumed = true;
        return origResume();
      };
      child.stderr = fakeStderr;
      setImmediate(() => {
        fakeStderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake-id\n');
      });
      return child;
    };

    await assert.rejects(
      () =>
        launchChromiumBrowser({
          executablePath: '/mock/chromium',
          userDataDir: '/tmp/mock-profile',
          spawnImpl,
          connectCdpImpl: async () => {
            throw new Error('模拟 CDP WebSocket 握手超时');
          },
          killProcessTreeImpl: async pid => {
            killedPids.push(pid);
          },
        }),
      /模拟 CDP WebSocket 握手超时/,
    );
    assert.deepEqual(killedPids, [43210], 'connectCdpWebSocket 失败后必须立即调用 killProcessTree(child.pid)');
    assert.equal(fakeStderr.listenerCount('data'), 0, '解析到 wsUrl 后必须解绑启动期 stderr data 监听');
    assert.equal(stderrResumed, true, '解析到 wsUrl 后必须 resume stderr 管道防止阻塞');
  }

  // 3) session-manager.mjs：launchBrowserImpl 成功后 initPage() 抛错必须关闭浏览器、代理、清理临时 Profile 并释放锁
  {
    const dir = makeTempDir('wb-browser-init-fail-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let browserClosed = 0;
    let proxyClosed = 0;
    let cdpUnsubscribed = 0;
    let activeCountSeen = 0;

    const mgr = createBrowserSessionManager({
      discoverBrowserImpl: () => '/mock/chrome',
      createProxyImpl: async () => ({
        port: 12345,
        proxyUrl: 'http://127.0.0.1:12345',
        close: async () => {
          proxyClosed += 1;
        },
      }),
      launchBrowserImpl: async () => ({
        pid: 88888,
        cdp: {
          closed: false,
          send: async method => {
            if (method === 'Target.getTargets') {
              throw new Error('模拟 Target.getTargets 初始化失败');
            }
            return {};
          },
          on: () => () => {
            cdpUnsubscribed += 1;
          },
          onClose: () => () => {
            cdpUnsubscribed += 1;
          },
          close: () => {},
        },
        close: async () => {
          browserClosed += 1;
        },
      }),
      onActiveCountChange: count => {
        activeCountSeen = count;
      },
    });

    await assert.rejects(
      () =>
        mgr.ensureSession({
          dataDir: dir,
          hostId: 'remote-dev',
          hostOs: 'linux',
          isLocalHost: false,
          projectPath: '/workspace/demo',
          getSessionId: () => 'sess-init-fail',
          openTunnel: async () => {
            throw new Error('unused');
          },
        }),
      /模拟 Target\.getTargets 初始化失败/,
    );

    assert.equal(browserClosed, 1, 'initPage 失败必须关闭已启动的浏览器进程');
    assert.equal(proxyClosed, 1, 'initPage 失败必须关闭已启动的本地回环代理');
    assert.ok(cdpUnsubscribed > 0, 'initPage 失败必须回收已挂载的 CDP 事件监听');
    assert.equal(mgr.activeSessionCount(), 0);
    assert.equal(activeCountSeen, 0);

    // 临时 Profile 目录应已彻底删除，不残留目录或锁文件
    const tmpProfilesDir = join(dir, 'plugin-state', 'browser-automation', 'tmp-profiles');
    const leftover = existsSync(tmpProfilesDir) ? readdirSync(tmpProfilesDir) : [];
    assert.deepEqual(leftover, [], 'initPage 失败后临时 Profile 目录必须已清理');
  }
});
