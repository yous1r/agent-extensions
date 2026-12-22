/**
 * 真实浏览器端到端验收套件（E1–E9，零外部联网、全临时 WB_ROOT/端口/Profile、finally 清理）：
 * - 使用本机真实 Chrome / Edge / Chromium（--headless=new）与真实 Rust host-core 隧道。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { discoverBrowserExecutable } from '../lib/chrome-discovery.mjs';
import { configFilePath } from '../lib/config.mjs';
import { previewSessionDir } from '../lib/preview-store.mjs';
import { createBrowserSessionManager } from '../lib/session-manager.mjs';
import { createBrowserTools } from '../lib/tools.mjs';

const pluginRepoRoot = resolve(import.meta.dirname, '../..');
const workbenchRoot = resolve(process.env.WB_WORKBENCH_DIR || join(pluginRepoRoot, '../workbench'));

function fromWorkbench(rel) {
  return import(pathToFileURL(join(workbenchRoot, 'src', rel)).href);
}

const { resolveLocalHostCoreBinary, startLocalHostCore } = await fromWorkbench('host/index.ts');
const { createPiiService } = await fromWorkbench('pii/index.ts');
const { createPluginHost } = await fromWorkbench('plugin-host/index.ts');
const { createHostToolOperations } = await fromWorkbench('pi-adapter/host-tools.ts');
const { createAuthorizedSkillReader } = await fromWorkbench('pi-adapter/skill-reader.ts');

let chromePath = null;
try {
  chromePath = discoverBrowserExecutable();
} catch {
  chromePath = null;
}
const hostCoreBin = resolveLocalHostCoreBinary();

/** RFC 6455 最小文本帧编码（不掩码，服务端→客户端） */
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  assert.ok(payload.length < 126);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

/** 构造集成 HTTP + 24 并发静态资源 + SSE + 原生 WebSocket 的隔离本地测试站点 */
async function startTestWebApp() {
  const sseClients = new Set();
  const wsClients = new Set();
  let submitCount = 0;

  const htmlPage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>E2E 工作台 13800138000</title></head>
<body>
  <main>
    <h1>自动化验收页</h1>
    <label for="userInput">用户名</label>
    <input id="userInput" aria-label="用户名" type="text" value="" />
    <button id="submitBtn" type="button">提交测试</button>
    <div id="result">ready</div>
    <div id="sseBox">sse-waiting</div>
    <div id="wsBox">ws-waiting</div>
  </main>
  <script>
    let controlledVal = '';
    const input = document.getElementById('userInput');
    input.addEventListener('input', (e) => { controlledVal = e.target.value; });
    document.getElementById('submitBtn').addEventListener('click', async () => {
      const res = await fetch('/api/submit', { method: 'POST', body: controlledVal });
      const data = await res.json();
      document.getElementById('result').textContent = 'submitted:' + data.value + ':count=' + data.count;
    });
    const es = new EventSource('/sse');
    es.onmessage = (e) => { document.getElementById('sseBox').textContent = 'sse:' + e.data; };
    const ws = new WebSocket('ws://' + location.host + '/ws');
    ws.onmessage = (e) => { document.getElementById('wsBox').textContent = 'ws:' + e.data; };
  </script>
</body></html>`;

  const heavyPage = `<!doctype html><html><head><meta charset="utf-8"><title>Heavy</title></head><body>
    <div id="heavy">loading</div>
    <script>
      Promise.all(Array.from({ length: 24 }, (_, i) => fetch('/asset/' + i).then(r => r.text())))
        .then(arr => { document.getElementById('heavy').textContent = 'loaded:' + arr.length; });
    </script>
  </body></html>`;

  const externalBlockPage = `<!doctype html><html><head><meta charset="utf-8"><title>ExtCheck</title></head><body>
    <div id="ext">ext-check</div>
    <script>
      fetch('http://example.com/blocked-cdn.js').catch(() => { document.getElementById('ext').textContent = 'ext-failed'; });
    </script>
  </body></html>`;

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url === '/' || url.startsWith('/index')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage);
      return;
    }
    if (url === '/heavy') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(heavyPage);
      return;
    }
    if (url === '/ext') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(externalBlockPage);
      return;
    }
    if (url.startsWith('/asset/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(8192));
      return;
    }
    if (url === '/download') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="wb-e2e-download.bin"',
        'content-length': '11',
      });
      res.end('download-ok');
      return;
    }
    if (url === '/api/submit' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        submitCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ value: Buffer.concat(chunks).toString('utf8'), count: submitCount }));
      });
      return;
    }
    if (url === '/sse') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('data: ping-1\n\n');
      sseClients.add(res);
      res.on('error', () => sseClients.delete(res));
      req.on('close', () => sseClients.delete(res));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    if (req.url !== '/ws') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsClients.add(socket);
    socket.write(encodeWsTextFrame('hmr-ready'));
    socket.on('close', () => wsClients.delete(socket));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    port,
    getSubmitCount: () => submitCount,
    async close() {
      for (const s of sseClients) {
        try {
          s.end();
        } catch {
          // ignore
        }
      }
      for (const ws of wsClients) {
        try {
          ws.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test(
  '真实浏览器 E2E（E1–E9）：本机无头、真实 host-core 远程隧道、WS/SSE、主连接隔离、Profile、按需预览、PII、Skill 与全生命周期清理',
  {
    skip: !chromePath
      ? '本机未找到 Chrome/Edge/Chromium'
      : !hostCoreBin
        ? '未构建 host-core 二进制'
        : false,
    timeout: 90_000,
  },
  async t => {
    const wbRoot = mkdtempSync(join(tmpdir(), 'wb-browser-e2e-'));
    const workspace = join(wbRoot, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'main-file.txt'), 'main-channel-data', 'utf8');
    // 初始化临时 git 仓库供 E4 校验主连接 gitStatus
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });

    const app = await startTestWebApp();
    const managedHost = await startLocalHostCore({
      binaryPath: hostCoreBin,
      allowedRoots: [workspace],
    });
    const pii = createPiiService({ root: join(wbRoot, 'pii') });
    const manager = createBrowserSessionManager();

    t.after(async () => {
      await manager.closeAll('test-teardown');
      await managedHost.dispose();
      await app.close();
      rmSync(wbRoot, { recursive: true, force: true });
    });

    const piiScrubRequired = async text => {
      // 强制扫描：显式 force: true，即使全局 pii.isEnabled() 为 false 也必须执行真实脱敏
      const scanned = pii.scan(text, { enabled: true, force: true });
      return scanned.text;
    };

    /* ================= E1 + E3 + E7：本机真实无头浏览器 + WS/SSE + 强制 PII + 授权 ================= */
    const sidLocal = randomUUID();
    pii.setEnabled(false); // 故意关闭全局 PII，验证浏览器仍强制脱敏！
    let localViewerCb = null;
    const localHostCtx = {
      dataDir: wbRoot,
      hostId: 'local',
      hostOs: process.platform,
      isLocalHost: true,
      projectPath: workspace,
      getSessionId: () => sidLocal,
      scrubText: t => t,
      scrubTextRequired: piiScrubRequired,
      authorizeAction: async () => false,
      onViewerChange: (_pid, cb) => {
        localViewerCb = cb;
        cb(0);
        return () => {};
      },
    };
    const localTools = new Map(
      createBrowserTools({ manager, getHost: () => localHostCtx }).map(x => [x.name, x]),
    );

    // E1 + E3：打开包含真实 SSE + WebSocket 的页面，networkidle 必须在期限内完成（不被长连接永久阻塞）
    const smokeRes = await localTools.get('browser_smoke_check').execute('c1', {
      url: `http://127.0.0.1:${app.port}/`,
      waitUntil: 'networkidle',
      timeoutMs: 12_000,
    });
    assert.notEqual(smokeRes.isError, true, smokeRes.content[0].text);
    // E7：全局 PII 关闭时标题中的手机号仍必须被强制脱敏
    assert.ok(!smokeRes.content[0].text.includes('13800138000'));
    assert.ok(smokeRes.content[0].text.includes('{{PHONE_'));

    // E3：核验 SSE 与 WebSocket 均已在真实 Chrome 中连通并更新 DOM
    const waitSse = await localTools.get('browser_wait').execute('c2', { text: 'sse:ping-1', timeoutMs: 5000 });
    assert.notEqual(waitSse.isError, true);
    const waitWs = await localTools.get('browser_wait').execute('c3', { text: 'ws:hmr-ready', timeoutMs: 5000 });
    assert.notEqual(waitWs.isError, true);

    // E1：从真实 AX 树快照获取 @eN，填写受控输入并点击提交按钮，验证业务提交结果与旧引用拒绝
    const snap = await localTools.get('browser_snapshot').execute('c4', {});
    const snapText = snap.content[0].text;
    const inputRef = snapText.match(/textbox[^\n]*\[(@e\d+)\]/)?.[1];
    const btnRef = snapText.match(/button[^\n]*提交测试[^\n]*\[(@e\d+)\]/)?.[1];
    assert.ok(inputRef && btnRef, `快照应包含输入框和按钮引用：\n${snapText}`);

    const fillRes = await localTools.get('browser_fill').execute('c5', { ref: inputRef, value: 'workbench-user' });
    assert.notEqual(fillRes.isError, true);
    const clickRes = await localTools.get('browser_click').execute('c6', { ref: btnRef });
    assert.notEqual(clickRes.isError, true);
    const waitSubmitted = await localTools.get('browser_wait').execute('c7', {
      text: 'submitted:workbench-user:count=1',
      timeoutMs: 5000,
    });
    assert.notEqual(waitSubmitted.isError, true);
    assert.equal(app.getSubmitCount(), 1);

    // 重拍后旧 btnRef 失效，严禁触发二次提交
    await localTools.get('browser_snapshot').execute('c8', {});
    const staleClick = await localTools.get('browser_click').execute('c9', { ref: btnRef });
    assert.equal(staleClick.isError, true);
    assert.equal(app.getSubmitCount(), 1);

    // E1 + E7：本地截图工件可读 JPEG 头；未授权 includeImage 与任意 JS 均拒绝
    const shotRes = await localTools.get('browser_screenshot').execute('c10', { format: 'jpeg' });
    assert.notEqual(shotRes.isError, true);
    const shotFile = join(wbRoot, 'sessions', sidLocal, shotRes.details.artifactRef);
    const shotBytes = readFileSync(shotFile);
    assert.equal(shotBytes[0], 0xff);
    assert.equal(shotBytes[1], 0xd8);
    const deniedImg = await localTools.get('browser_screenshot').execute('c11', { includeImage: true });
    assert.equal(deniedImg.isError, true);
    const deniedEval = await localTools.get('browser_eval').execute('c12', { mode: 'expression', expression: 'document.title' });
    assert.equal(deniedEval.isError, true);

    // E-download：真实浏览器导航到附件链接会返回 net::ERR_ABORTED + isDownload；必须识别为下载成功而非报错
    const downloadDir = join(wbRoot, 'browser-downloads');
    mkdirSync(downloadDir, { recursive: true });
    await manager.getSession(sidLocal).browser.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
    });
    const dlRes = await localTools.get('browser_navigate').execute('c-dl', {
      url: `http://127.0.0.1:${app.port}/download`,
      waitUntil: 'domcontentloaded',
      timeoutMs: 10_000,
    });
    assert.notEqual(dlRes.isError, true, dlRes.content?.[0]?.text);
    assert.match(dlRes.content[0].text, /已触发浏览器下载/);
    assert.ok(dlRes.content[0].text.includes('wb-e2e-download.bin'));
    assert.equal(dlRes.details.download, true);
    const dlFile = join(downloadDir, 'wb-e2e-download.bin');
    for (let i = 0; i < 40 && !existsSync(dlFile); i += 1) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(existsSync(dlFile), true, '下载文件应实际落盘');
    assert.equal(readFileSync(dlFile, 'utf8'), 'download-ok');
    const dlNetFailed = await localTools.get('browser_network').execute('c-dl-net', { failedOnly: true });
    assert.notEqual(dlNetFailed.isError, true);
    assert.ok(!dlNetFailed.content[0].text.includes('/download'), '下载触发的 ERR_ABORTED 不应计入业务网络失败');

    /* ================= E6：无头真实 Screencast 租约驱动与帧一致性 ================= */
    mkdirSync(join(wbRoot, 'plugins-config'), { recursive: true });
    writeFileSync(configFilePath(wbRoot), JSON.stringify({ livePreview: true }), 'utf8');
    // 触发热配置刷新，此时 activeViewers=0，不应写任何预览帧
    await localTools.get('browser_eval').execute('c13', { query: 'title' });
    const prevDir = previewSessionDir(wbRoot, sidLocal);
    assert.equal(existsSync(join(prevDir, 'state.json')), false);

    // 观看者上线 -> 启动真实无头 Screencast；触发页面 DOM 变动促发推帧
    localViewerCb(1);
    await new Promise(r => setTimeout(r, 250));
    await localTools.get('browser_navigate').execute('c14', { url: `http://127.0.0.1:${app.port}/index?t=preview` });
    let previewState = null;
    for (let i = 0; i < 20; i += 1) {
      if (existsSync(join(prevDir, 'state.json'))) {
        const s = JSON.parse(readFileSync(join(prevDir, 'state.json'), 'utf8'));
        if (s.frameSeq > 0 && s.frameFile && existsSync(join(prevDir, s.frameFile))) {
          previewState = s;
          break;
        }
      }
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(previewState, '无头模式下观看者上线后应收到真实 Screencast 预览帧');
    const prevJpg = readFileSync(join(prevDir, previewState.frameFile));
    assert.equal(prevJpg[0], 0xff);
    assert.equal(prevJpg[1], 0xd8);
    assert.equal(previewState.sessionId, sidLocal);

    // 最后观看者离开 -> 立即停止采集并清理帧文件
    localViewerCb(0);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(existsSync(join(prevDir, previewState.frameFile)), false);

    // E9：关闭本机会话浏览器，确认进程 PID 退出、临时 Profile 与预览目录均已清理
    const localSession = manager.getSession(sidLocal);
    const localPid = localSession.browser.pid;
    const localTmpProfile = localSession.profile.dir;
    await localTools.get('browser_close').execute('c15', {});
    await new Promise(r => setTimeout(r, 200));
    assert.equal(isPidAlive(localPid), false, `浏览器子进程 pid=${localPid} 必须完全退出`);
    assert.equal(existsSync(localTmpProfile), false, '临时 Profile 目录必须彻底删除');
    assert.equal(existsSync(prevDir), false, '预览目录必须彻底清理');

    /* ================= E2 + E4：模拟远程宿主经真实 host-core 隧道 + 24 并发资源与主连接隔离 ================= */
    const sidRemote = randomUUID();
    let tunnelOpenCount = 0;
    const remoteHostCtx = {
      dataDir: wbRoot,
      hostId: 'remote-sim',
      hostOs: 'linux',
      isLocalHost: false,
      projectPath: '/srv/app',
      getSessionId: () => sidRemote,
      scrubTextRequired: piiScrubRequired,
      authorizeAction: async () => false,
      openTunnel: opts => {
        tunnelOpenCount += 1;
        return managedHost.client.openTunnel(opts);
      },
    };
    const remoteTools = new Map(
      createBrowserTools({ manager, getHost: () => remoteHostCtx }).map(x => [x.name, x]),
    );

    // 关闭 livePreview
    writeFileSync(configFilePath(wbRoot), JSON.stringify({ livePreview: false }), 'utf8');

    // E4：真实 Chrome 通过本地代理 + 真实 host-core 隧道并发拉取 24 个资源，同时主连接并发执行 ping + readFileView + gitStatus
    const [navHeavy, mainPing, mainRead, mainGit] = await Promise.all([
      remoteTools.get('browser_navigate').execute('r1', {
        url: `http://127.0.0.1:${app.port}/heavy`,
        waitUntil: 'networkidle',
        timeoutMs: 15_000,
      }),
      managedHost.client.ping(),
      managedHost.client.readFileView(join(workspace, 'main-file.txt')),
      managedHost.client.gitStatus(workspace),
    ]);
    assert.notEqual(navHeavy.isError, true, navHeavy.content[0].text);
    assert.ok(tunnelOpenCount > 0, '远程页面必须经真实 host-core openTunnel 穿透');
    const wait24 = await remoteTools.get('browser_wait').execute('r2', { text: 'loaded:24', timeoutMs: 8000 });
    assert.notEqual(wait24.isError, true);
    assert.equal(mainPing.ok, true);
    assert.equal(mainRead.text, 'main-channel-data');
    assert.equal(typeof mainGit.branch, 'string');

    // E2：远程页面尝试访问非回环外部域 http://example.com/ 被代理阻断并确定性归类为 blocked-by-loopback-policy
    await remoteTools.get('browser_navigate').execute('r3', {
      url: `http://127.0.0.1:${app.port}/ext`,
      waitUntil: 'load',
    });
    await remoteTools.get('browser_wait').execute('r4', { text: 'ext-failed', timeoutMs: 5000 });
    const netFailed = await remoteTools.get('browser_network').execute('r5', { failedOnly: true });
    assert.ok(
      netFailed.content[0].text.includes('blocked-by-loopback-policy'),
      `外部非回环请求应归类为 blocked-by-loopback-policy，实际：\n${netFailed.content[0].text}`,
    );

    await remoteTools.get('browser_close').execute('r6', {});

    /* ================= E5：真实持久化 Profile 隔离与目录锁冲突 ================= */
    writeFileSync(configFilePath(wbRoot), JSON.stringify({ persistProfile: true, sharedProfileAcrossProjects: false }), 'utf8');
    const sidPersistA = randomUUID();
    const sidPersistB = randomUUID();
    const persistHostA = {
      dataDir: wbRoot,
      hostId: 'local',
      hostOs: process.platform,
      isLocalHost: true,
      projectPath: workspace,
      getSessionId: () => sidPersistA,
      scrubTextRequired: piiScrubRequired,
      authorizeAction: async () => false,
    };
    const persistHostB = { ...persistHostA, getSessionId: () => sidPersistB };
    const sessA = await manager.ensureSession(persistHostA);
    // 同一宿主+项目持久化 Profile 被 A 占用时，B 必须被目录锁拦截
    await assert.rejects(() => manager.ensureSession(persistHostB), /占用/);
    const persistDir = sessA.profile.dir;
    await sessA.close();
    assert.equal(existsSync(persistDir), true, '持久化 Profile 目录关闭后必须保留');

    /* ================= E8：真实 PluginHost 加载 4 份 Skill（含工具参考），远程 read 与 /skill: 均读正文且撤权生效 ================= */
    let pluginDisabled = false;
    const pluginHost = createPluginHost({
      dir: pluginRepoRoot,
      isDisabled: id => pluginDisabled && id === 'browser-automation',
    });
    const skills = pluginHost.authorizedSkills();
    assert.equal(skills.length, 4);
    const smokeSkill = skills.find(s => s.filePath.includes('web-smoke-check'));
    assert.ok(smokeSkill);

    const reader = createAuthorizedSkillReader(() => pluginHost.authorizedSkills());
    const remoteReadCalls = [];
    const ops = createHostToolOperations({
      host: {
        ...managedHost.client,
        isLocal: false,
        readFileBytes: async p => {
          remoteReadCalls.push(p);
          return Buffer.from(`REMOTE:${p}`, 'utf8');
        },
        access: async () => {},
      },
      projectPath: '/workspace/app',
      authorizedSkillReader: reader,
    });
    // 远程会话模型自动 read 与显式 /skill: 读到同一份控制机正文
    const viaRead = (await ops.read.readFile(smokeSkill.filePath)).toString('utf8');
    const viaSlash = reader.interceptSlashCommand(
      '/skill:web-smoke-check http://localhost:5173',
      new Map([['web-smoke-check', smokeSkill.filePath]]),
    );
    assert.equal(viaSlash.handled, true);
    assert.ok(viaRead.includes('Web 页面冒烟巡检流程'));
    assert.ok(viaSlash.expanded.includes('Web 页面冒烟巡检流程'));
    assert.equal(remoteReadCalls.length, 0);

    // 禁用插件重载后，两条读取路径立即拒绝且不回落远端
    pluginDisabled = true;
    await pluginHost.reload();
    await assert.rejects(() => ops.read.readFile(smokeSkill.filePath), /撤销授权/);
    assert.throws(
      () => reader.interceptSlashCommand('/skill:web-smoke-check', new Map([['web-smoke-check', smokeSkill.filePath]])),
      /已禁用|撤销授权/,
    );
    assert.equal(remoteReadCalls.length, 0);
  },
);
