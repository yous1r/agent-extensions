/**
 * 控制机本地回环 HTTP / WebSocket / CONNECT 隧道代理（FR-7、P0-2）：
 * - 仅监听 127.0.0.1:0（不对局域网暴露）；
 * - 二次回环白名单校验：仅放行 localhost / 127.0.0.0/8 / ::1，
 *   非回环目标返回 403 并经 onBlocked 回调确定性上报 blocked-by-loopback-policy；
 * - 桥接 host.openTunnel({ host, port })，完整处理普通 HTTP、HTTP Upgrade（WebSocket/HMR）、
 *   HTTPS/WSS CONNECT、SSE 流式响应，并严格遵守双向背压（pause/resume + drain）。
 */
import http from 'node:http';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';

function tunnelToDuplex(tunnel) {
  let resumeConsumer = null;
  const duplex = new Duplex({
    read() {
      if (resumeConsumer) {
        const fn = resumeConsumer;
        resumeConsumer = null;
        fn();
      }
    },
    write(chunk, _enc, cb) {
      const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
      tunnel.write(bytes).then(() => cb(), err => cb(err));
    },
    final(cb) {
      tunnel.end().then(() => cb(), err => cb(err));
    },
    destroy(err, cb) {
      if (resumeConsumer) {
        const fn = resumeConsumer;
        resumeConsumer = null;
        fn();
      }
      tunnel.close();
      cb(err);
    },
  });

  tunnel.onData(async chunk => {
    if (duplex.destroyed) return;
    const more = duplex.push(Buffer.from(chunk));
    if (!more && !duplex.destroyed) {
      await new Promise(resolve => {
        resumeConsumer = resolve;
      });
    }
  });
  tunnel.onEnd(() => {
    if (!duplex.destroyed) duplex.push(null);
  });
  tunnel.finished.catch(err => {
    if (!duplex.destroyed) duplex.destroy(err);
  });
  return duplex;
}

export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed === '') return false;
  const host = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (isIP(host) === 4) {
    return host.startsWith('127.');
  }
  return false;
}

export function parseHostPort(authority, defaultPort = 80) {
  if (typeof authority !== 'string' || authority.trim() === '') return null;
  const trimmed = authority.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest === '') return { host, port: defaultPort };
    if (!rest.startsWith(':')) return null;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) return { host: trimmed, port: defaultPort };
  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function writeSocketWithDrain(socket, chunk) {
  if (socket.destroyed || socket.writableEnded) {
    return Promise.reject(new Error('client socket closed'));
  }
  const ok = socket.write(chunk);
  if (ok) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('drain', onDrain);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onErr = err => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('client socket closed during drain'));
    };
    socket.once('drain', onDrain);
    socket.once('error', onErr);
    socket.once('close', onClose);
  });
}

function pipeSocketAndTunnel(clientSocket, tunnel, initialClientBytes) {
  let closed = false;
  const finishAll = () => {
    if (closed) return;
    closed = true;
    tunnel.close();
    if (!clientSocket.destroyed) clientSocket.destroy();
  };

  // 下行：tunnel -> clientSocket（消费者写入并等待 drain 完成后才 resolve，驱动真实下行 WindowUpdate）
  tunnel.onData(async chunk => {
    await writeSocketWithDrain(clientSocket, chunk);
  });
  tunnel.onEnd(() => {
    if (!clientSocket.destroyed && !clientSocket.writableEnded) {
      clientSocket.end();
    }
  });
  tunnel.finished.catch(() => {
    if (!clientSocket.destroyed) clientSocket.destroy();
  });

  // 上行：clientSocket -> tunnel（暂停源 socket，串行 await tunnel.write，再恢复读取实现真实上行背压）
  let writeChain = Promise.resolve();
  if (initialClientBytes && initialClientBytes.byteLength > 0) {
    const copy = new Uint8Array(initialClientBytes);
    writeChain = writeChain.then(() => tunnel.write(copy)).catch(() => finishAll());
  }

  clientSocket.on('data', chunk => {
    if (closed) return;
    clientSocket.pause();
    const copy = new Uint8Array(chunk);
    writeChain = writeChain
      .then(() => tunnel.write(copy))
      .then(() => {
        if (!closed && !clientSocket.destroyed) clientSocket.resume();
      })
      .catch(() => finishAll());
  });

  clientSocket.on('end', () => {
    writeChain = writeChain
      .then(() => tunnel.end())
      .catch(() => finishAll());
  });

  clientSocket.on('error', () => finishAll());
  clientSocket.on('close', () => {
    if (!closed && !tunnel.closed) {
      // 仅在异常中断或尚未完成正常半关闭时取消隧道
      if (!clientSocket.readableEnded || !clientSocket.writableFinished) {
        finishAll();
      }
    }
  });
}

function serializeHttpRequestHead(req, targetUrl) {
  const pathAndQuery = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
  const lines = [`${req.method || 'GET'} ${pathAndQuery} HTTP/${req.httpVersion || '1.1'}`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1] ?? '';
    const lower = name.toLowerCase();
    // 剔除代理专用头，其余（含 Upgrade / Connection / Cookie / SSE Accept）原样保留
    if (lower === 'proxy-connection' || lower === 'proxy-authorization') continue;
    lines.push(`${name}: ${value}`);
  }
  lines.push('', '');
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

export async function createLocalLoopbackProxy({ openTunnel, onBlocked, onTunnelError }) {
  if (typeof openTunnel !== 'function') {
    throw new Error('createLocalLoopbackProxy 需要 openTunnel 函数');
  }

  const activeSockets = new Set();
  const activeTunnels = new Set();

  const server = http.createServer();

  server.on('connection', sock => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });

  // 普通 HTTP（以及经普通端口发出的 SSE）请求
  server.on('request', async (req, res) => {
    let targetUrl;
    try {
      const rawUrl = req.url || '';
      targetUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
        ? new URL(rawUrl)
        : new URL(`http://${req.headers.host || ''}${rawUrl}`);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Invalid proxy target URL');
      return;
    }

    const host = targetUrl.hostname;
    const port = targetUrl.port ? Number(targetUrl.port) : (targetUrl.protocol === 'https:' ? 443 : 80);
    if (!isLoopbackHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      onBlocked?.({ method: req.method || 'GET', target: `${host}:${port}`, url: targetUrl.href });
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Blocked by loopback-only proxy policy');
      return;
    }

    let tunnel;
    try {
      tunnel = await openTunnel({ host, port });
    } catch (err) {
      onTunnelError?.(err, `${host}:${port}`);
      const status = err?.status === 403 ? 403 : 502;
      if (!res.headersSent) {
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`Tunnel error: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    activeTunnels.add(tunnel);
    tunnel.finished.catch(() => {}).finally(() => activeTunnels.delete(tunnel));

    // 使用标准 Duplex 桥接 http.request，完整支持 Keep-Alive、chunked、SSE 流式响应与双向背压
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const tunnelDuplex = tunnelToDuplex(tunnel);

    const upstreamReq = http.request(
      {
        host,
        port,
        method: req.method,
        path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
        headers,
        createConnection: () => tunnelDuplex,
      },
      upstreamRes => {
        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, upstreamRes.headers);
        }
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', err => {
      onTunnelError?.(err, `${host}:${port}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`Upstream proxy error: ${err.message}`);
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });

    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
        tunnel.close();
      }
    });

    req.pipe(upstreamReq);
  });

  // HTTP Upgrade（明文 ws:// / Vite HMR）
  server.on('upgrade', async (req, clientSocket, head) => {
    let targetUrl;
    try {
      const rawUrl = req.url || '';
      targetUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
        ? new URL(rawUrl)
        : new URL(`http://${req.headers.host || ''}${rawUrl}`);
    } catch {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = targetUrl.hostname;
    const port = targetUrl.port ? Number(targetUrl.port) : 80;
    if (!isLoopbackHost(host)) {
      onBlocked?.({ method: 'UPGRADE', target: `${host}:${port}`, url: targetUrl.href });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let tunnel;
    try {
      tunnel = await openTunnel({ host, port });
    } catch (err) {
      onTunnelError?.(err, `${host}:${port}`);
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    activeTunnels.add(tunnel);
    tunnel.finished.catch(() => {}).finally(() => activeTunnels.delete(tunnel));
    const headReq = serializeHttpRequestHead(req, targetUrl);
    const initial = head && head.length > 0 ? Buffer.concat([headReq, head]) : headReq;
    pipeSocketAndTunnel(clientSocket, tunnel, initial);
  });

  // HTTP CONNECT（HTTPS / WSS / Vite HMR over TLS）
  server.on('connect', async (req, clientSocket, head) => {
    const parsed = parseHostPort(req.url || '', 443);
    if (!parsed) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (!isLoopbackHost(parsed.host)) {
      onBlocked?.({ method: 'CONNECT', target: `${parsed.host}:${parsed.port}`, url: `https://${parsed.host}:${parsed.port}` });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let tunnel;
    try {
      tunnel = await openTunnel({ host: parsed.host, port: parsed.port });
    } catch (err) {
      onTunnelError?.(err, `${parsed.host}:${parsed.port}`);
      const status = err?.status === 403 ? '403 Forbidden' : '502 Bad Gateway';
      clientSocket.end(`HTTP/1.1 ${status}\r\n\r\n`);
      return;
    }
    activeTunnels.add(tunnel);
    tunnel.finished.catch(() => {}).finally(() => activeTunnels.delete(tunnel));

    // 仅在目标隧道就绪后才向浏览器回复 200 Connection Established
    try {
      await writeSocketWithDrain(clientSocket, Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'));
    } catch {
      tunnel.close();
      return;
    }
    pipeSocketAndTunnel(clientSocket, tunnel, head);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    proxyUrl: `http://127.0.0.1:${port}`,
    async close() {
      for (const t of [...activeTunnels]) {
        try {
          t.close();
        } catch {
          // ignore
        }
      }
      activeTunnels.clear();
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
