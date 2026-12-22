/**
 * 下载导航识别与结果格式化（依赖 Page.navigate.isDownload 与 Page.downloadWillBegin/Progress 事件）：
 * - Chromium 导航到附件/二进制下载链接时会返回 errorText=net::ERR_ABORTED + isDownload=true；
 * - 旧版本或缺少 isDownload 字段时，用导航前快照 + 新下载事件 guid 差量兜底确认；
 * - 普通导航的真实 net::ERR_ABORTED（无新下载事件）仍按原有错误抛出，绝不吞掉失败。
 */

const DOWNLOAD_METADATA_WAIT_MS = 800;

function snapshotDownloadGuids(session) {
  const guids = new Set();
  if (Array.isArray(session?.downloadEvents)) {
    for (const item of session.downloadEvents) {
      if (item && typeof item.guid === 'string' && item.guid !== '') guids.add(item.guid);
    }
  }
  return guids;
}

function findNewDownload(session, beforeGuids) {
  if (!Array.isArray(session?.downloadEvents)) return null;
  for (let i = session.downloadEvents.length - 1; i >= 0; i -= 1) {
    const item = session.downloadEvents[i];
    if (item && typeof item.guid === 'string' && item.guid !== '' && !beforeGuids.has(item.guid)) return item;
  }
  return null;
}

async function waitForNewDownload(session, beforeGuids, timeoutMs, signal) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const found = findNewDownload(session, beforeGuids);
    if (found) return found;
    if (signal?.aborted || Date.now() >= deadline) return null;
    await new Promise(resolve => {
      const timer = setTimeout(finish, 25);
      const onAbort = () => finish();
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/**
 * 统一处理导航到文件下载链接的情况。
 * 返回值：{ kind: 'download', nav, download } 或 { kind: 'page', nav }；
 * 非下载且带 errorText 的导航按 errorPrefix 抛出原始错误。
 */
export async function navigateWithDownloadSupport(
  session,
  url,
  { timeoutMs = 15_000, signal, errorPrefix = '页面导航失败' } = {},
) {
  const beforeGuids = snapshotDownloadGuids(session);
  const nav = await session.browser.cdp.send(
    'Page.navigate',
    { url },
    session.pageSessionId,
    { timeoutMs, signal },
  );
  const isAborted = nav?.errorText === 'net::ERR_ABORTED';
  if (nav?.isDownload === true || isAborted) {
    const found = await waitForNewDownload(
      session,
      beforeGuids,
      Math.min(DOWNLOAD_METADATA_WAIT_MS, Math.max(100, timeoutMs)),
      signal,
    );
    if (found || nav?.isDownload === true) {
      return {
        kind: 'download',
        nav,
        download: found ?? {
          guid: '',
          url,
          suggestedFilename: '',
          state: 'unknown',
          receivedBytes: null,
          totalBytes: null,
        },
      };
    }
  }
  if (nav?.errorText) throw new Error(`${errorPrefix}：${nav.errorText}`);
  return { kind: 'page', nav };
}

export function formatDownloadResult(download, elapsedMs, note) {
  const lines = [`已触发浏览器下载（${Math.max(0, elapsedMs)}ms）`];
  const filename = typeof download?.suggestedFilename === 'string' ? download.suggestedFilename : '';
  lines.push(`文件: ${filename || '(浏览器未提供文件名)'}`);
  const sourceUrl = typeof download?.url === 'string' ? download.url : '';
  if (sourceUrl) lines.push(`来源: ${sourceUrl}`);
  if (download?.state === 'completed') {
    lines.push('下载状态: 已完成');
  } else if (download?.state === 'canceled') {
    lines.push('下载状态: 已取消');
  } else if (download?.state === 'inProgress') {
    const received = typeof download.receivedBytes === 'number' ? download.receivedBytes : null;
    const total = typeof download.totalBytes === 'number' && download.totalBytes > 0 ? download.totalBytes : null;
    lines.push(
      received === null
        ? '下载状态: 下载中'
        : `下载状态: 下载中（已接收 ${received}${total !== null ? ` / ${total}` : ''} 字节）`,
    );
  } else {
    lines.push('下载状态: 浏览器正在后台下载');
  }
  if (note) lines.push(note);
  return lines.join('\n');
}
