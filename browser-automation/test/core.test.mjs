import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildSafeBrowserEnv } from '../lib/cdp-client.mjs';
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
