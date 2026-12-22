/**
 * 浏览器会话、Profile/登录态隔离与统一生命周期管理器（FR-6/10/11、P1-2/P1-3/P1-6）：
 * - 三类 Profile 隔离：
 *   1) !persistProfile -> tmp-profiles/<sessionId>-<uuid>（回收即删除）
 *   2) persistProfile && !sharedProfileAcrossProjects -> profiles/project-<sha256(hostId + '\0' + normalizedProjectPath).slice(0,16)>
 *      （按目标宿主 OS 规范化：POSIX 保留大小写，绝不套用统一转小写的 normalizeProjectPath）
 *   3) persistProfile && sharedProfileAcrossProjects -> profiles/shared-<sha256(hostId).slice(0,16)>
 *      （严格同一宿主内跨项目复用，绝不跨宿主共享 localhost Origin 数据）
 * - 进程内 activeProfileOwners + 目录排他锁文件（.wb-profile.lock）双重防并发争抢；
 * - Console / Network 200 条有界环形缓冲，剔除 Cookie/Authorization，确定性归类 blocked-by-loopback-policy；
 * - 观看租约驱动按需 Screencast（仅 livePreview && activePage && activeViewers > 0 时启动）；
 * - 统一幂等 closeSession：同一 closePromise 覆盖 browser_close / 空闲超时 / 进程崩溃 / onSessionDispose / 重复调用。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchChromiumBrowser } from './cdp-client.mjs';
import { discoverBrowserExecutable } from './chrome-discovery.mjs';
import { PLUGIN_ID, readBrowserConfig } from './config.mjs';
import { createLocalLoopbackProxy, isLoopbackHost } from './local-proxy.mjs';
import { createPreviewStore } from './preview-store.mjs';
import { createSessionRefAllocator } from './snapshot.mjs';

export const RING_BUFFER_LIMIT = 200;
const SCREENCAST_MIN_INTERVAL_MS = 500;

/**
 * 按目标宿主 OS 规范化项目路径：
 * - Windows（win32）：反斜杠转正斜杠、去尾斜杠、转小写；
 * - Linux / macOS（POSIX）：保留大小写！仅合并多余斜杠与去尾斜杠（根 `/` 保留）。
 */
export function normalizeProjectPathForHost(projectPath, hostOs = 'linux') {
  if (typeof projectPath !== 'string' || projectPath.trim() === '') return '';
  const isWin = String(hostOs).toLowerCase() === 'win32' || /^[a-zA-Z]:[\\/]/.test(projectPath.trim());
  let p = projectPath.trim().replace(/[\\/]+/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return isWin ? p.toLowerCase() : p;
}

/**
 * 计算 Profile 目录（严格满足 P1-2 宿主隔离与 POSIX 大小写边界）。
 */
export function resolveProfileDir({
  dataDir,
  sessionId,
  hostId,
  hostOs = 'linux',
  projectPath = '',
  persistProfile = false,
  sharedProfileAcrossProjects = false,
  instanceId = randomUUID().slice(0, 8),
}) {
  const base = join(resolve(dataDir), 'plugin-state', PLUGIN_ID);
  if (!persistProfile) {
    return {
      dir: join(base, 'tmp-profiles', `${sessionId}-${instanceId}`),
      persistent: false,
      scope: 'session',
    };
  }
  const safeHostId = typeof hostId === 'string' && hostId.trim() !== '' ? hostId.trim() : '';
  if (safeHostId === '') {
    throw new Error('缺少明确 hostId，已拒绝启用持久化 Profile 以防跨宿主共享登录态');
  }
  const hostHash = createHash('sha256').update(safeHostId).digest('hex').slice(0, 16);
  if (sharedProfileAcrossProjects) {
    return {
      dir: join(base, 'profiles', `shared-${hostHash}`),
      persistent: true,
      scope: 'host-shared',
    };
  }
  const normProject = normalizeProjectPathForHost(projectPath, hostOs);
  if (normProject === '') {
    throw new Error('缺少明确 projectPath，已拒绝启用项目级持久化 Profile');
  }
  const projHash = createHash('sha256')
    .update(`${safeHostId}\0${normProject}`)
    .digest('hex')
    .slice(0, 16);
  return {
    dir: join(base, 'profiles', `project-${projHash}`),
    persistent: true,
    scope: 'host-project',
  };
}

function pushRing(arr, item, max = RING_BUFFER_LIMIT) {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function createBrowserSessionManager({
  launchBrowserImpl = launchChromiumBrowser,
  discoverBrowserImpl = discoverBrowserExecutable,
  createProxyImpl = createLocalLoopbackProxy,
  onActiveCountChange,
} = {}) {
  const sessions = new Map(); // sessionId -> ManagedBrowserSession
  const activeProfileOwners = new Map(); // resolvedProfileDir -> { sessionId, instanceId }

  function acquireProfileLock(profileDir, sessionId, instanceId) {
    const key = process.platform === 'win32' ? resolve(profileDir).toLowerCase() : resolve(profileDir);
    const existing = activeProfileOwners.get(key);
    if (existing && existing.sessionId !== sessionId) {
      throw new Error(
        `持久化浏览器 Profile 正在被另一活跃会话（${existing.sessionId}）占用，请先关闭该会话浏览器或临时关闭「保留登录态」`,
      );
    }
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const lockFile = join(profileDir, '.wb-profile.lock');
    const lockData = JSON.stringify({ pid: process.pid, sessionId, instanceId, ts: Date.now() });
    try {
      writeFileSync(lockFile, lockData, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err?.code === 'EEXIST') {
        let holder = null;
        try {
          holder = JSON.parse(readFileSync(lockFile, 'utf8'));
        } catch {
          holder = null;
        }
        if (holder && isProcessAlive(holder.pid)) {
          throw new Error(
            `持久化浏览器 Profile 正被进程 pid=${holder.pid}（会话 ${holder.sessionId ?? 'unknown'}）占用，已拒绝并发启动以防损坏登录态`,
          );
        }
        // 已死进程留下的陈旧锁：核验后替换
        try {
          unlinkSync(lockFile);
          writeFileSync(lockFile, lockData, { flag: 'wx', mode: 0o600 });
        } catch {
          throw new Error('无法获取持久化 Profile 目录排他锁，请稍后重试');
        }
      } else {
        throw err;
      }
    }
    activeProfileOwners.set(key, { sessionId, instanceId });
    return () => {
      const owner = activeProfileOwners.get(key);
      if (owner && owner.instanceId === instanceId) {
        activeProfileOwners.delete(key);
        try {
          const cur = JSON.parse(readFileSync(lockFile, 'utf8'));
          if (cur?.instanceId === instanceId) unlinkSync(lockFile);
        } catch {
          // ignore
        }
      }
    };
  }

  async function ensureSession(hostCtx) {
    const sessionId = hostCtx.getSessionId?.();
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('无法获取当前会话 ID，浏览器实例需要绑定到具体会话');
    }
    const existing = sessions.get(sessionId);
    if (existing && !existing.closed && !existing.browser.cdp.closed) {
      existing.touch();
      // 每次工具调用刷新热配置（livePreview / snapshotMaxBytes / preview 参数 / idleTimeoutSec）
      const latestCfg = readBrowserConfig(hostCtx.dataDir);
      existing.applyHotConfig(latestCfg);
      return existing;
    }

    const cfg = readBrowserConfig(hostCtx.dataDir);
    const executablePath = discoverBrowserImpl({ executablePath: cfg.executablePath });
    const instanceId = randomUUID().slice(0, 8);
    const hostId = hostCtx.hostId || 'local';
    const hostOs = hostCtx.hostOs || (hostCtx.isLocalHost === false ? 'linux' : process.platform);
    const isLocalHost = hostCtx.isLocalHost !== false;
    const projectPath = hostCtx.projectPath || '';

    const profile = resolveProfileDir({
      dataDir: hostCtx.dataDir,
      sessionId,
      hostId,
      hostOs,
      projectPath,
      persistProfile: cfg.persistProfile,
      sharedProfileAcrossProjects: cfg.sharedProfileAcrossProjects,
      instanceId,
    });

    const releaseProfileLock = acquireProfileLock(profile.dir, sessionId, instanceId);

    // 远程会话按需启动仅监听 127.0.0.1:0 的本地回环代理
    const blockedRequests = [];
    let proxy = null;
    let browser = null;
    let managed = null;
    try {
      if (!isLocalHost) {
        if (typeof hostCtx.openTunnel !== 'function') {
          throw new Error('当前远程宿主未提供 openTunnel 能力，请升级远端 host-core 或检查 --read-only 模式');
        }
        proxy = await createProxyImpl({
          openTunnel: opts => hostCtx.openTunnel(opts),
          onBlocked: info => {
            pushRing(blockedRequests, { ...info, ts: Date.now() });
          },
        });
      }

      browser = await launchBrowserImpl({
        executablePath,
        userDataDir: profile.dir,
        headed: cfg.headed,
        proxyUrl: proxy ? proxy.proxyUrl : null,
        viewportWidth: cfg.viewportWidth,
        viewportHeight: cfg.viewportHeight,
      });

      const refAllocator = createSessionRefAllocator(hostCtx.dataDir, sessionId);
      const previewStore = createPreviewStore(hostCtx.dataDir, sessionId, instanceId);

      managed = createManagedInstance({
        sessionId,
        instanceId,
        hostId,
        isLocalHost,
        projectPath,
        profile,
        cfg,
        browser,
        proxy,
        blockedRequests,
        refAllocator,
        previewStore,
        hostCtx,
        releaseProfileLock,
        onClosed: () => {
          if (sessions.get(sessionId) === managed) {
            sessions.delete(sessionId);
            onActiveCountChange?.(sessions.size);
          }
        },
      });

      await managed.initPage();
      sessions.set(sessionId, managed);
      onActiveCountChange?.(sessions.size);

      // 挂载宿主会话释放回调（P1-6：LRU 淘汰、删除会话、插件卸载、核心退出均统一触发）
      if (typeof hostCtx.onSessionDispose === 'function') {
        const unsubDispose = hostCtx.onSessionDispose(() => managed.close('session-dispose'));
        managed.addCleanupHook(unsubDispose);
      }

      return managed;
    } catch (err) {
      if (managed) {
        await managed.close('init-failed').catch(() => {});
      } else {
        if (browser) await browser.close().catch(() => {});
        if (proxy) await proxy.close().catch(() => {});
        releaseProfileLock();
        if (!profile.persistent) {
          try {
            rmSync(profile.dir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
      throw err;
    }
  }

  return {
    ensureSession,
    getSession(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    async closeSession(sessionId, reason = 'explicit-close') {
      const s = sessions.get(sessionId);
      if (!s) return false;
      await s.close(reason);
      return true;
    },
    async closeAll(reason = 'close-all') {
      const list = [...sessions.values()];
      await Promise.allSettled(list.map(s => s.close(reason)));
    },
    activeSessionCount() {
      return sessions.size;
    },
  };
}

function createManagedInstance({
  sessionId,
  instanceId,
  hostId,
  isLocalHost,
  projectPath,
  profile,
  cfg,
  browser,
  proxy,
  blockedRequests,
  refAllocator,
  previewStore,
  hostCtx,
  releaseProfileLock,
  onClosed,
}) {
  let closed = false;
  let closePromise = null;
  let currentCfg = { ...cfg };
  let activeTargetId = null;
  let activePageSessionId = null;
  let activeFrameId = 'main';
  let documentGeneration = 1;
  let snapshotSeq = 0;
  let currentUrl = 'about:blank';
  let currentTitle = '';
  let scrubbedMetaUrl = '';
  let scrubbedMetaTitle = '';
  let viewport = { width: cfg.viewportWidth, height: cfg.viewportHeight };
  let activeViewers = 0;
  let screencastRunning = false;
  let lastFrameWriteAt = 0;
  let capturingPreview = false;
  let seedCaptureTimer = null;
  let idleTimer = null;

  const consoleLogs = [];
  const networkLogs = [];
  const dialogEvents = [];
  const downloadEvents = [];
  const pendingRequests = new Map(); // requestId -> entry
  const inflightHttpIds = new Set();
  const activeRefs = new Map();
  const cleanupHooks = new Set();
  let nextDialogPolicy = null; // { action: 'accept' | 'dismiss', promptText?: string } | null

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (closed) return;
    const ms = Math.max(30, currentCfg.idleTimeoutSec) * 1000;
    idleTimer = setTimeout(() => {
      void instance.close('idle-timeout');
    }, ms);
    idleTimer.unref?.();
  }

  function invalidateRefs() {
    activeRefs.clear();
  }

  function isBlockedExternalUrl(rawUrl) {
    if (isLocalHost) return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') {
        return !isLoopbackHost(u.hostname);
      }
      return false;
    } catch {
      return false;
    }
  }

  function isMatchedByLocalProxyBlocked(rawUrl) {
    if (!blockedRequests.length) return false;
    try {
      const u = new URL(rawUrl);
      const port = u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80');
      const target = `${u.hostname}:${port}`;
      return blockedRequests.some(b => b.target === target || b.url === rawUrl);
    } catch {
      return false;
    }
  }

  function stateSnapshotPayload() {
    const consoleErrors = consoleLogs.filter(e => e.level === 'error').length;
    const networkErrors = networkLogs.filter(e => e.failed && e.errorType !== 'blocked-by-loopback-policy').length;
    const blockedExternalRequests = networkLogs.filter(e => e.errorType === 'blocked-by-loopback-policy').length;
    return {
      active: !closed,
      livePreview: Boolean(currentCfg.livePreview),
      watching: activeViewers > 0,
      url: scrubbedMetaUrl,
      title: scrubbedMetaTitle,
      viewport,
      headed: Boolean(cfg.headed),
      configRestartPending: cfg.headed !== currentCfg.headed || cfg.persistProfile !== currentCfg.persistProfile,
      hostId,
      isLocalHost,
      consoleErrors,
      networkErrors,
      blockedExternalRequests,
    };
  }

  async function capturePreviewFrameNow(isStale = () => false) {
    if (closed || !screencastRunning || !activePageSessionId || browser.cdp.closed) return;
    if (!currentCfg.livePreview || activeViewers <= 0 || capturingPreview) return;
    capturingPreview = true;
    try {
      const width = Math.max(1, viewport.width);
      const height = Math.max(1, viewport.height);
      const scale = Math.min(1, Math.max(0.1, currentCfg.previewMaxWidth / width));
      const params = {
        format: 'jpeg',
        quality: Math.max(20, Math.min(90, Math.trunc(currentCfg.previewQuality))),
        ...(scale < 0.999 ? { clip: { x: 0, y: 0, width, height, scale } } : {}),
      };
      const shot = await browser.cdp.send('Page.captureScreenshot', params, activePageSessionId, {
        timeoutMs: 5000,
      });
      if (isStale() || closed || !screencastRunning || !currentCfg.livePreview || activeViewers <= 0) return;
      const buf = Buffer.from(String(shot?.data || ''), 'base64');
      if (buf.byteLength > 0) {
        lastFrameWriteAt = Date.now();
        previewStore.publishFrameAndState(buf, stateSnapshotPayload());
      }
    } catch {
      // 种子截图失败不影响后续 Screencast 推帧
    } finally {
      capturingPreview = false;
    }
  }

  function clearSeedCapture() {
    if (seedCaptureTimer) {
      clearTimeout(seedCaptureTimer);
      seedCaptureTimer = null;
    }
  }

  function scheduleSeedCapture(delayMs = 0) {
    clearSeedCapture();
    if (closed || !screencastRunning || !currentCfg.livePreview || activeViewers <= 0) return;
    seedCaptureTimer = setTimeout(() => {
      seedCaptureTimer = null;
      void capturePreviewFrameNow();
    }, Math.max(0, delayMs));
    seedCaptureTimer.unref?.();
  }

  async function syncScreencast() {
    if (closed || !activePageSessionId || browser.cdp.closed) return;
    const shouldRun = Boolean(currentCfg.livePreview) && activeViewers > 0;
    if (shouldRun && !screencastRunning) {
      screencastRunning = true;
      let started = false;
      try {
        await browser.cdp.send(
          'Page.startScreencast',
          {
            format: 'jpeg',
            quality: currentCfg.previewQuality,
            maxWidth: currentCfg.previewMaxWidth,
            everyNthFrame: 2,
          },
          activePageSessionId,
          { timeoutMs: 5000 },
        );
        started = true;
      } catch {
        screencastRunning = false;
      }
      previewStore.publishStateOnly(stateSnapshotPayload());
      if (started) {
        // 页面已加载完成后观看者才接入时，Page.startScreencast 在静止页上不会主动推首帧；
        // 先主动截一帧种子图，并在短延迟后再取一帧，保证面板立即可见。
        void capturePreviewFrameNow();
        scheduleSeedCapture(350);
      }
    } else if (!shouldRun && screencastRunning) {
      screencastRunning = false;
      clearSeedCapture();
      await browser.cdp
        .send('Page.stopScreencast', {}, activePageSessionId, { timeoutMs: 3000 })
        .catch(() => {});
      previewStore.clearFrames();
      previewStore.publishStateOnly(stateSnapshotPayload());
    }
  }

  function attachCdpListeners() {
    const unsubs = [];

    unsubs.push(
      browser.cdp.on('Page.frameNavigated', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const frame = params.frame;
        if (frame && !frame.parentId) {
          activeFrameId = frame.id || 'main';
          currentUrl = frame.url || currentUrl;
          scrubbedMetaUrl = '';
          scrubbedMetaTitle = '';
          documentGeneration += 1;
          invalidateRefs();
          if (screencastRunning && activeViewers > 0) {
            scheduleSeedCapture(450);
          }
        }
      }),
    );

    unsubs.push(
      browser.cdp.on('Page.loadEventFired', (_params, sid) => {
        if (sid !== activePageSessionId) return;
        if (screencastRunning && activeViewers > 0) {
          scheduleSeedCapture(150);
        }
      }),
    );

    unsubs.push(
      browser.cdp.on('Runtime.consoleAPICalled', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const level = params.type === 'warning' ? 'warn' : params.type || 'log';
        const text = (params.args ?? [])
          .map(a => (a.value !== undefined ? String(a.value) : a.description || a.type || ''))
          .join(' ')
          .slice(0, 2000);
        pushRing(consoleLogs, { level, text, ts: Date.now() });
      }),
    );

    unsubs.push(
      browser.cdp.on('Runtime.exceptionThrown', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const details = params.exceptionDetails;
        const text = (
          details?.exception?.description ||
          details?.text ||
          'Uncaught page exception'
        ).slice(0, 2000);
        pushRing(consoleLogs, { level: 'error', text, ts: Date.now() });
      }),
    );

    unsubs.push(
      browser.cdp.on('Network.requestWillBeSent', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const req = params.request || {};
        const reqType = params.type || 'Other';
        const entry = {
          requestId: params.requestId,
          method: req.method || 'GET',
          url: String(req.url || ''),
          resourceType: reqType,
          startedAt: Date.now(),
          status: null,
          failed: false,
          errorType: null,
          durationMs: null,
        };
        pendingRequests.set(params.requestId, entry);
        // WebSocket / EventSource 长连接不阻塞页面判稳
        if (reqType !== 'WebSocket' && reqType !== 'EventSource') {
          inflightHttpIds.add(params.requestId);
        }
      }),
    );

    unsubs.push(
      browser.cdp.on('Network.responseReceived', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const entry = pendingRequests.get(params.requestId);
        if (!entry) return;
        const resp = params.response || {};
        entry.status = typeof resp.status === 'number' ? resp.status : null;
        const ct = String(resp.headers?.['content-type'] || resp.headers?.['Content-Type'] || '').toLowerCase();
        const disposition = String(
          resp.headers?.['content-disposition'] || resp.headers?.['Content-Disposition'] || '',
        ).toLowerCase();
        if (disposition.includes('attachment')) entry.downloadAttachment = true;
        if (ct.includes('text/event-stream')) {
          entry.resourceType = 'EventSource';
          inflightHttpIds.delete(params.requestId);
        }
        if (entry.status !== null && entry.status >= 400) {
          entry.failed = true;
          entry.errorType = entry.status === 403 && (isBlockedExternalUrl(entry.url) || isMatchedByLocalProxyBlocked(entry.url))
            ? 'blocked-by-loopback-policy'
            : `http-${entry.status}`;
        }
      }),
    );

    unsubs.push(
      browser.cdp.on('Network.loadingFinished', (params, sid) => {
        if (sid !== activePageSessionId) return;
        inflightHttpIds.delete(params.requestId);
        const entry = pendingRequests.get(params.requestId);
        if (!entry) return;
        pendingRequests.delete(params.requestId);
        entry.durationMs = Date.now() - entry.startedAt;
        pushRing(networkLogs, entry);
      }),
    );

    unsubs.push(
      browser.cdp.on('Network.loadingFailed', (params, sid) => {
        if (sid !== activePageSessionId) return;
        inflightHttpIds.delete(params.requestId);
        const entry = pendingRequests.get(params.requestId);
        if (!entry) return;
        pendingRequests.delete(params.requestId);
        entry.durationMs = Date.now() - entry.startedAt;
        entry.failed = true;
        if (isBlockedExternalUrl(entry.url) || isMatchedByLocalProxyBlocked(entry.url)) {
          entry.errorType = 'blocked-by-loopback-policy';
        } else if (
          params.errorText === 'net::ERR_ABORTED' &&
          entry.resourceType === 'Document' &&
          entry.downloadAttachment
        ) {
          // 附件响应会被浏览器转为下载并中止页面导航；这不是业务网络失败
          entry.failed = false;
          entry.errorType = 'download';
          entry.download = true;
        } else {
          entry.errorType = params.errorText || 'network-error';
        }
        pushRing(networkLogs, entry);
      }),
    );

    unsubs.push(
      browser.cdp.on('Page.downloadWillBegin', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const now = Date.now();
        const url = String(params.url || '');
        pushRing(
          downloadEvents,
          {
            guid: String(params.guid || ''),
            url,
            suggestedFilename: String(params.suggestedFilename || ''),
            frameId: String(params.frameId || ''),
            state: 'inProgress',
            receivedBytes: 0,
            totalBytes: null,
            startedAt: now,
            updatedAt: now,
          },
          50,
        );
        // 无 Content-Disposition 的二进制响应只能靠下载事件回补归类
        for (let i = networkLogs.length - 1; i >= 0; i -= 1) {
          const rec = networkLogs[i];
          if (!rec) continue;
          if (rec.resourceType === 'Document' && rec.errorType === 'net::ERR_ABORTED' && rec.url === url) {
            rec.failed = false;
            rec.errorType = 'download';
            rec.download = true;
            break;
          }
        }
      }),
    );

    unsubs.push(
      browser.cdp.on('Page.downloadProgress', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const guid = String(params.guid || '');
        const entry = downloadEvents.find(d => d.guid === guid);
        if (!entry) return;
        if (typeof params.receivedBytes === 'number') entry.receivedBytes = params.receivedBytes;
        if (typeof params.totalBytes === 'number' && params.totalBytes >= 0) entry.totalBytes = params.totalBytes;
        if (typeof params.state === 'string') entry.state = params.state;
        entry.updatedAt = Date.now();
      }),
    );

    unsubs.push(
      browser.cdp.on('Page.javascriptDialogOpening', (params, sid) => {
        if (sid !== activePageSessionId) return;
        const type = String(params.type || 'alert');
        const message = String(params.message || '').slice(0, 1000);
        const policy = nextDialogPolicy;
        // 默认策略：alert 确认，confirm / prompt / beforeunload 取消（fail-safe，避免误触破坏性操作）
        const accept = policy ? policy.action === 'accept' : type === 'alert';
        const handleParams = { accept };
        if (accept && type === 'prompt') {
          const text = typeof policy?.promptText === 'string'
            ? policy.promptText
            : typeof params.defaultPrompt === 'string'
              ? params.defaultPrompt
              : '';
          handleParams.promptText = text;
        }
        pushRing(dialogEvents, {
          type,
          message,
          action: accept ? 'accepted' : 'dismissed',
          ts: Date.now(),
        });
        void browser.cdp
          .send('Page.handleJavaScriptDialog', handleParams, activePageSessionId, { timeoutMs: 3000 })
          .catch(() => {});
      }),
    );

    unsubs.push(
      browser.cdp.on('Page.screencastFrame', (params, sid) => {
        if (sid !== activePageSessionId) return;
        // 立刻 ack 防止 Chromium 停止推后续帧
        void browser.cdp
          .send('Page.screencastFrameAck', { sessionId: params.sessionId }, activePageSessionId, { timeoutMs: 2000 })
          .catch(() => {});
        if (closed || !screencastRunning || !currentCfg.livePreview || activeViewers <= 0) return;
        const now = Date.now();
        if (now - lastFrameWriteAt < SCREENCAST_MIN_INTERVAL_MS) return;
        lastFrameWriteAt = now;
        try {
          const buf = Buffer.from(params.data || '', 'base64');
          if (buf.byteLength > 0) {
            previewStore.publishFrameAndState(buf, stateSnapshotPayload());
          }
        } catch {
          // 帧写入失败绝不推进 state.json
        }
      }),
    );

    unsubs.push(
      browser.cdp.onClose(() => {
        void instance.close('cdp-disconnected');
      }),
    );

    for (const u of unsubs) cleanupHooks.add(u);
  }

  async function attachToPageTarget(targetId) {
    if (screencastRunning && activePageSessionId) {
      screencastRunning = false;
      await browser.cdp
        .send('Page.stopScreencast', {}, activePageSessionId, { timeoutMs: 2000 })
        .catch(() => {});
    }
    const { sessionId: pageSid } = await browser.cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    activeTargetId = targetId;
    activePageSessionId = pageSid;
    documentGeneration += 1;
    invalidateRefs();

    await Promise.all([
      browser.cdp.send('Page.enable', {}, pageSid),
      browser.cdp.send('Runtime.enable', {}, pageSid),
      browser.cdp.send('Network.enable', {}, pageSid),
      browser.cdp.send('DOM.enable', {}, pageSid),
      browser.cdp.send('Accessibility.enable', {}, pageSid),
      browser.cdp.send('Page.bringToFront', {}, pageSid).catch(() => {}),
      browser.cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false },
        pageSid,
      ),
    ]);
    await syncScreencast();
  }

  const instance = {
    sessionId,
    instanceId,
    hostId,
    isLocalHost,
    projectPath,
    profile,
    browser,
    proxy,
    refAllocator,
    previewStore,
    activeRefs,
    consoleLogs,
    networkLogs,
    dialogEvents,
    downloadEvents,
    inflightHttpIds,

    setNextDialogPolicy(policy) {
      nextDialogPolicy = policy ?? null;
    },

    get closed() {
      return closed;
    },
    get config() {
      return currentCfg;
    },
    get launchConfig() {
      return cfg;
    },
    get pageSessionId() {
      return activePageSessionId;
    },
    get targetId() {
      return activeTargetId;
    },
    get viewport() {
      return viewport;
    },
    get url() {
      return currentUrl;
    },
    get title() {
      return currentTitle;
    },
    get snapshotContext() {
      return {
        sessionId,
        instanceId,
        targetId: activeTargetId,
        frameId: activeFrameId,
        documentId: `doc-${documentGeneration}`,
        snapshotSeq,
      };
    },
    bumpSnapshotSeq() {
      snapshotSeq += 1;
      activeRefs.clear();
      return this.snapshotContext;
    },
    setPageMeta({ url, title, scrubbedUrl, scrubbedTitle }) {
      if (typeof url === 'string') currentUrl = url;
      if (typeof title === 'string') currentTitle = title;
      if (typeof scrubbedUrl === 'string') scrubbedMetaUrl = scrubbedUrl;
      if (typeof scrubbedTitle === 'string') scrubbedMetaTitle = scrubbedTitle;
      if (!closed && (currentCfg.livePreview || activeViewers > 0)) {
        previewStore.publishStateOnly(stateSnapshotPayload());
      }
    },
    async setViewport(width, height) {
      viewport = { width, height };
      if (activePageSessionId) {
        await browser.cdp.send(
          'Emulation.setDeviceMetricsOverride',
          { width, height, deviceScaleFactor: 1, mobile: false },
          activePageSessionId,
        );
      }
    },
    touch() {
      resetIdleTimer();
    },
    applyHotConfig(nextCfg) {
      const prevPreview = currentCfg.livePreview;
      currentCfg = { ...nextCfg };
      resetIdleTimer();
      if (prevPreview !== currentCfg.livePreview) {
        void syncScreencast();
      }
    },
    setActiveViewers(count) {
      activeViewers = Math.max(0, Math.trunc(count));
      void syncScreencast();
    },
    addCleanupHook(fn) {
      if (typeof fn === 'function') cleanupHooks.add(fn);
    },
    attachToPageTarget,

    async initPage() {
      attachCdpListeners();
      const { targetInfos } = await browser.cdp.send('Target.getTargets');
      let page = (targetInfos ?? []).find(t => t.type === 'page');
      if (!page) {
        const created = await browser.cdp.send('Target.createTarget', { url: 'about:blank' });
        page = { targetId: created.targetId };
      }
      await attachToPageTarget(page.targetId);
      resetIdleTimer();

      if (typeof hostCtx.onViewerChange === 'function') {
        const unsubViewer = hostCtx.onViewerChange(PLUGIN_ID, count => {
          instance.setActiveViewers(count);
        });
        cleanupHooks.add(unsubViewer);
      }
    },

    close(reason = 'close') {
      if (closePromise) return closePromise;
      closed = true;
      void reason;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      closePromise = (async () => {
        for (const fn of [...cleanupHooks]) {
          try {
            fn();
          } catch {
            // ignore
          }
        }
        cleanupHooks.clear();
        clearSeedCapture();
        activeRefs.clear();
        screencastRunning = false;

        await browser.close().catch(() => {});
        if (proxy) {
          await proxy.close().catch(() => {});
        }
        previewStore.cleanup();
        releaseProfileLock();
        if (!profile.persistent) {
          try {
            rmSync(profile.dir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
        onClosed?.();
      })();
      return closePromise;
    },
  };

  return instance;
}
