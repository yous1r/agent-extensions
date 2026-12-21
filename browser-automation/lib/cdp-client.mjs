/**
 * 零依赖原生 CDP 客户端（Node.js 22+ 原生 WebSocket）与浏览器子进程管理器：
 * - 仅向浏览器子进程传递白名单必要系统环境变量，剥离 WB_* / HOST_CORE_TOKEN 等内部凭据；
 * - 从 stderr 解析回环 DevTools WebSocket 地址（15s 超时），日志绝不打印调试 URL；
 * - 支持多目标平坦会话（Target.attachToTarget({ flatten: true })）、命令超时与 AbortSignal；
 * - 关闭时优先 Browser.close，超时后按平台回收子进程树（Windows taskkill / POSIX SIGKILL）。
 */
import { execFile, spawn } from 'node:child_process';

const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/devtools\/browser\/[^\s]+)/i;

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
]);

export function buildSafeBrowserEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k.startsWith('WB_') || k.startsWith('HOST_CORE_') || k.startsWith('PI_')) continue;
    if (SAFE_ENV_KEYS.has(k)) out[k] = v;
  }
  return out;
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
  return Promise.resolve();
}

export function connectCdpWebSocket(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 15_000 } = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('当前 Node.js 运行时缺少原生 WebSocket，需要 Node.js >= 22');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocketImpl(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('连接浏览器 CDP WebSocket 超时'));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener?.('open', onOpen);
      ws.removeEventListener?.('error', onErr);
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(createCdpClient(ws));
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('连接浏览器 CDP WebSocket 失败'));
    };
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onErr);
  });
}

export function createCdpClient(ws) {
  let nextId = 1;
  let closed = false;
  const pending = new Map();
  const listeners = new Map(); // eventName -> Set<(params, sessionId) => void>
  const closeListeners = new Set();

  function failAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    for (const [id, entry] of [...pending]) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  ws.addEventListener('message', ev => {
    let msg;
    try {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method} 失败: ${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const subs = listeners.get(msg.method);
      if (subs) {
        for (const cb of [...subs]) {
          try {
            cb(msg.params ?? {}, msg.sessionId);
          } catch {
            // 隔离单监听异常
          }
        }
      }
      const anySubs = listeners.get('*');
      if (anySubs) {
        for (const cb of [...anySubs]) {
          try {
            cb(msg.method, msg.params ?? {}, msg.sessionId);
          } catch {
            // ignore
          }
        }
      }
    }
  });

  const handleClose = () => {
    if (closed) return;
    closed = true;
    failAllPending('CDP 连接已关闭');
    for (const cb of [...closeListeners]) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    closeListeners.clear();
  };

  ws.addEventListener('close', handleClose);
  ws.addEventListener('error', handleClose);

  return {
    get closed() {
      return closed;
    },

    send(method, params = {}, sessionId, { timeoutMs = 15_000, signal } = {}) {
      if (closed) return Promise.reject(new Error(`CDP 连接已关闭，无法执行 ${method}`));
      if (signal?.aborted) return Promise.reject(new Error(`CDP ${method} 已被取消`));

      const id = nextId++;
      const payload = { id, method, params };
      if (typeof sessionId === 'string' && sessionId !== '') payload.sessionId = sessionId;

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          cleanup();
          reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          pending.delete(id);
          cleanup();
          reject(new Error(`CDP ${method} 已被取消（操作可能已在浏览器中派发，结果不确定）`));
        };
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        pending.set(id, { method, resolve, reject, cleanup });
        try {
          ws.send(JSON.stringify(payload));
        } catch (err) {
          pending.delete(id);
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },

    on(eventName, cb) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
        if (set.size === 0) listeners.delete(eventName);
      };
    },

    onClose(cb) {
      if (closed) {
        queueMicrotask(cb);
        return () => {};
      }
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },

    close() {
      if (closed) return;
      closed = true;
      failAllPending('CDP 连接已主动关闭');
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

export async function launchChromiumBrowser({
  executablePath,
  userDataDir,
  headed = false,
  proxyUrl = null,
  viewportWidth = 1280,
  viewportHeight = 800,
  startupTimeoutMs = 15_000,
  spawnImpl = spawn,
  connectCdpImpl = connectCdpWebSocket,
  killProcessTreeImpl = killProcessTree,
}) {
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--metrics-recording-only',
    `--window-size=${viewportWidth},${viewportHeight}`,
  ];
  if (!headed) {
    args.push('--headless=new', '--disable-gpu');
  }
  if (proxyUrl) {
    args.push(`--proxy-server=${proxyUrl}`, '--proxy-bypass-list=<-loopback>');
  }
  args.push('about:blank');

  const child = spawnImpl(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: buildSafeBrowserEnv(process.env),
    windowsHide: !headed,
  });

  let exited = child.exitCode !== null;
  const exitPromise = exited
    ? Promise.resolve()
    : new Promise(resolve => {
        child.once('exit', () => {
          exited = true;
          resolve();
        });
      });

  const wsUrl = await new Promise((resolve, reject) => {
    let settled = false;
    let stderrTail = '';

    const detachStartupListeners = () => {
      child.stderr?.off('data', onStderrData);
      child.off('error', onStartupError);
      child.off('exit', onStartupExit);
    };

    const finish = (err, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachStartupListeners();
      if (err) {
        reject(err);
      } else {
        // 就绪后排空 stderr 管道，避免缓冲区写满阻塞浏览器进程或保留启动期闭包
        child.stderr?.resume?.();
        resolve(url);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      void killProcessTreeImpl(child.pid).catch(() => {});
      finish(new Error(`浏览器启动超时（${startupTimeoutMs}ms）`));
    }, startupTimeoutMs);
    timer.unref?.();

    const onStderrData = chunk => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-4096);
      const match = stderrTail.match(DEVTOOLS_WS_RE);
      if (match?.[1]) {
        finish(null, match[1]);
      }
    };

    const onStartupError = err => {
      finish(new Error(`无法启动浏览器进程: ${err.message}`));
    };

    const onStartupExit = (code, signal) => {
      finish(new Error(`浏览器在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`));
    };

    child.stderr?.on('data', onStderrData);
    child.once('error', onStartupError);
    child.once('exit', onStartupExit);
  });

  let cdp;
  try {
    cdp = await connectCdpImpl(wsUrl, { timeoutMs: startupTimeoutMs });
  } catch (err) {
    if (!exited && child.exitCode === null && child.pid) {
      await killProcessTreeImpl(child.pid).catch(() => {});
    }
    throw err;
  }

  return {
    pid: child.pid,
    cdp,
    child,
    async close({ gracefulTimeoutMs = 1500 } = {}) {
      try {
        if (!cdp.closed) {
          await cdp.send('Browser.close', {}, undefined, { timeoutMs: Math.min(1000, gracefulTimeoutMs) }).catch(() => {});
        }
      } finally {
        cdp.close();
      }
      if (!exited) {
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            const t = setTimeout(resolve, gracefulTimeoutMs);
            t.unref?.();
          }),
        ]);
      }
      if (!exited && child.pid) {
        await killProcessTreeImpl(child.pid);
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            const t = setTimeout(resolve, 600);
            t.unref?.();
          }),
        ]);
      }
    },
  };
}
