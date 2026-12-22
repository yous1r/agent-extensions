/**
 * 12 个细粒度原子工具 + 2 个高频复合工具实现（FR-8、P0-4、P1-4、P1-5）：
 * - 所有返回给模型的文本与文本工件强制通过 host.scrubTextRequired（绝不静默回退普通 scrubText）；
 * - 图片外发、响应正文读取、任意 JS 求值分别校验独立用户授权 host.authorizeAction；
 * - 最终工具文本输出严格 ≤ 16 KiB UTF-8，快照预算自动减去其他报告字节开销；
 * - 取消或超时区分未派发 vs 已派发结果未知，绝不自动重试写操作。
 */
import { MAX_INLINE_IMAGE_BYTES, saveSessionArtifact } from './artifacts.mjs';
import { formatDownloadResult, navigateWithDownloadSupport } from './downloads.mjs';
import {
  TOOL_TOTAL_TEXT_BUDGET_BYTES,
  buildAriaSnapshot,
  resolveActiveRef,
  truncateUtf8Safe,
} from './snapshot.mjs';

function makeScrubber(hostCtx) {
  return async text => {
    const str = String(text ?? '');
    if (str.length === 0) return '';
    if (typeof hostCtx?.scrubTextRequired !== 'function') {
      throw new Error('宿主未提供强制 PII 扫描能力（scrubTextRequired），已拒绝输出未脱敏原文');
    }
    let out;
    try {
      out = await hostCtx.scrubTextRequired(str);
    } catch {
      throw new Error('强制 PII 脱敏扫描失败或不可用，已拒绝输出未脱敏原文');
    }
    if (typeof out !== 'string') {
      throw new Error('强制 PII 脱敏扫描返回无效结果，已拒绝输出未脱敏原文');
    }
    return out;
  };
}

async function checkAuthorization(hostCtx, action, scope) {
  if (typeof hostCtx?.authorizeAction !== 'function') return false;
  try {
    return Boolean(await hostCtx.authorizeAction(action, scope));
  } catch {
    return false;
  }
}

async function safeTextResult(scrub, text, details = {}) {
  const scrubbed = await scrub(text);
  const bounded = truncateUtf8Safe(scrubbed, TOOL_TOTAL_TEXT_BUDGET_BYTES);
  return {
    content: [{ type: 'text', text: bounded }],
    details,
  };
}

async function waitForCondition(fn, { timeoutMs = 8000, intervalMs = 100, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (signal?.aborted) {
      throw new Error('操作已取消（等待中止）');
    }
    const ok = await fn();
    if (ok) return true;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, intervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('操作已取消（等待中止）'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  return false;
}

async function waitPageSettled(session, waitUntil = 'load', timeoutMs = 10_000, signal) {
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  const deadline = Date.now() + timeoutMs;
  const want = waitUntil || 'load';
  let idleSince = null;

  await waitForCondition(
    async () => {
      const r = await cdp
        .send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sid, { timeoutMs: 3000, signal })
        .catch(() => ({ result: { value: 'loading' } }));
      const ready = r?.result?.value;
      const domReady = ready === 'interactive' || ready === 'complete';
      const loaded = ready === 'complete';
      if (want === 'domcontentloaded') return domReady;
      if (want === 'load') return loaded;
      // networkidle：排除已建立的 WebSocket / SSE，仅看普通 HTTP 在途数为 0 持续 400ms
      if (loaded && session.inflightHttpIds.size === 0) {
        if (idleSince === null) idleSince = Date.now();
        return Date.now() - idleSince >= 400;
      }
      idleSince = null;
      return Date.now() >= deadline;
    },
    { timeoutMs, intervalMs: 100, signal },
  );
}

async function fetchPageMeta(session, scrub, signal) {
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  const r = await cdp
    .send(
      'Runtime.evaluate',
      {
        expression: 'JSON.stringify({ url: location.href, title: document.title || "" })',
        returnByValue: true,
      },
      sid,
      { timeoutMs: 3000, signal },
    )
    .catch(() => ({ result: { value: '{}' } }));
  let url = session.url;
  let title = session.title;
  try {
    const parsed = JSON.parse(r?.result?.value || '{}');
    if (typeof parsed.url === 'string') url = parsed.url;
    if (typeof parsed.title === 'string') title = parsed.title;
  } catch {
    // ignore
  }
  const scrubbedUrl = await scrub(url);
  const scrubbedTitle = await scrub(title);
  session.setPageMeta({ url, title, scrubbedUrl, scrubbedTitle });
  return { url, title, scrubbedUrl, scrubbedTitle };
}

async function resolveElementCenter(session, { ref, selector }, signal) {
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  let backendNodeId = null;

  if (typeof ref === 'string' && ref.trim() !== '') {
    const checked = resolveActiveRef(session.activeRefs, ref, session.snapshotContext);
    if (!checked.ok) throw new Error(checked.error);
    backendNodeId = checked.entry.backendDOMNodeId;
  } else if (typeof selector === 'string' && selector.trim() !== '') {
    const doc = await cdp.send('DOM.getDocument', { depth: 1 }, sid, { timeoutMs: 5000, signal });
    const q = await cdp.send(
      'DOM.querySelector',
      { nodeId: doc.root?.nodeId, selector: selector.trim() },
      sid,
      { timeoutMs: 5000, signal },
    );
    if (!q?.nodeId) {
      throw new Error(`未找到匹配选择器 ${selector} 的元素`);
    }
    const desc = await cdp.send('DOM.describeNode', { nodeId: q.nodeId }, sid, { timeoutMs: 5000, signal });
    backendNodeId = desc?.node?.backendNodeId ?? null;
  } else {
    throw new Error('必须提供元素引用 ref（如 @e1）或 CSS 选择器 selector');
  }

  if (typeof backendNodeId !== 'number') {
    throw new Error('无法定位目标元素的 DOM 节点，请重新调用 browser_snapshot');
  }

  await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, sid, { timeoutMs: 5000, signal }).catch(() => {});
  const box = await cdp.send('DOM.getBoxModel', { backendNodeId }, sid, { timeoutMs: 5000, signal });
  const quad = box?.model?.content ?? box?.model?.border;
  if (!Array.isArray(quad) || quad.length < 8) {
    throw new Error('目标元素不可见或没有布局盒模型，无法交互');
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  return { backendNodeId, x, y };
}

const INPUT_DISPATCH_TIMEOUT_MS = 10_000;

async function withDialogPolicy(session, params, fn) {
  const hasPolicy = params?.dialogAction === 'accept' || params?.dialogAction === 'dismiss';
  const beforeLen = Array.isArray(session.dialogEvents) ? session.dialogEvents.length : 0;
  if (hasPolicy && typeof session.setNextDialogPolicy === 'function') {
    session.setNextDialogPolicy({
      action: params.dialogAction,
      promptText: typeof params.dialogPromptText === 'string' ? params.dialogPromptText : undefined,
    });
  }
  try {
    const result = await fn();
    const dialogs = Array.isArray(session.dialogEvents) ? session.dialogEvents.slice(beforeLen) : [];
    return { result, dialogs };
  } finally {
    if (hasPolicy && typeof session.setNextDialogPolicy === 'function') {
      session.setNextDialogPolicy(null);
    }
  }
}

function formatDialogSummary(dialogs) {
  if (!Array.isArray(dialogs) || dialogs.length === 0) return '';
  const items = dialogs.map(d => `[${d.type}/${d.action}] ${d.message || '(空)'}`);
  return `\n触发弹窗（已自动处理）: ${items.join(' | ')}`;
}

async function clickTarget(session, target, signal) {
  const { backendNodeId, x, y } = await resolveElementCenter(session, target, signal);
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  // 派发前再次检查取消，派发后若中途取消需明确告知结果不确定
  if (signal?.aborted) throw new Error('操作已取消（尚未派发点击）');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sid, { timeoutMs: INPUT_DISPATCH_TIMEOUT_MS, signal });
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
    sid,
    { timeoutMs: INPUT_DISPATCH_TIMEOUT_MS, signal },
  );
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
    sid,
    { timeoutMs: INPUT_DISPATCH_TIMEOUT_MS, signal },
  );
  return { backendNodeId, x: Math.round(x), y: Math.round(y) };
}

async function fillTarget(session, target, value, submit, signal) {
  const { backendNodeId } = await resolveElementCenter(session, target, signal);
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  if (signal?.aborted) throw new Error('操作已取消（尚未派发填表）');
  await cdp.send('DOM.focus', { backendNodeId }, sid, { timeoutMs: 5000, signal });
  // 先清空现有值并派发标准 input/change 事件，兼容 React / Solid / Vue 受控输入
  const resolved = await cdp.send('DOM.resolveNode', { backendNodeId }, sid, { timeoutMs: 5000, signal });
  const objectId = resolved?.object?.objectId;
  if (objectId) {
    await cdp.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: `function(val) {
          const proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && desc.set) desc.set.call(this, val);
          else this.value = val;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
        }`,
        arguments: [{ value: String(value) }],
      },
      sid,
      { timeoutMs: 5000, signal },
    );
  } else {
    await cdp.send('Input.insertText', { text: String(value) }, sid, { timeoutMs: 5000, signal });
  }
  if (submit) {
    await sendKeyPress(session, 'Enter', signal);
  }
  return { backendNodeId };
}

async function sendKeyPress(session, keySpec, signal) {
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  const parts = String(keySpec || '').split('+').map(s => s.trim()).filter(Boolean);
  const key = parts[parts.length - 1] || 'Enter';
  let modifiers = 0;
  for (const mod of parts.slice(0, -1)) {
    const lower = mod.toLowerCase();
    if (lower === 'alt') modifiers |= 1;
    else if (lower === 'control' || lower === 'ctrl') modifiers |= 2;
    else if (lower === 'meta' || lower === 'cmd') modifiers |= 4;
    else if (lower === 'shift') modifiers |= 8;
  }
  const keyMap = {
    Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
    Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
    Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
    ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  };
  const info = keyMap[key] ?? { code: key.length === 1 ? `Key${key.toUpperCase()}` : key, text: key.length === 1 && modifiers === 0 ? key : undefined };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, ...info }, sid, { timeoutMs: INPUT_DISPATCH_TIMEOUT_MS, signal });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, ...info }, sid, { timeoutMs: INPUT_DISPATCH_TIMEOUT_MS, signal });
}

async function captureSnapshotWithBudget(session, scrub, overheadBytes, maxBytesOverride, signal) {
  const cdp = session.browser.cdp;
  const sid = session.pageSessionId;
  const ax = await cdp.send('Accessibility.getFullAXTree', {}, sid, { timeoutMs: 10_000, signal });
  const ctx = session.bumpSnapshotSeq();
  const configured = maxBytesOverride ?? session.config.snapshotMaxBytes;
  const effectiveMax = Math.min(configured, Math.max(0, TOOL_TOTAL_TEXT_BUDGET_BYTES - overheadBytes));
  const snap = await buildAriaSnapshot({
    nodes: ax?.nodes ?? [],
    allocator: session.refAllocator,
    context: ctx,
    scrubFn: scrub,
    maxBytes: effectiveMax,
  });
  for (const [k, v] of snap.refs.entries()) {
    session.activeRefs.set(k, v);
  }
  return snap;
}

export function createBrowserTools({ manager, getHost }) {
  async function withSafeTool(run) {
    const hostCtx = getHost();
    const scrub = makeScrubber(hostCtx);
    try {
      return await run({ hostCtx, scrub });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 脱敏失败本身不得二次调用已失效的 scrub，直接返回固定安全文案
      if (msg.includes('强制 PII 脱敏') || msg.includes('scrubTextRequired')) {
        return {
          content: [{ type: 'text', text: `错误：${msg}` }],
          isError: true,
        };
      }
      try {
        const safeErr = await scrub(`错误：${msg}`);
        return {
          content: [{ type: 'text', text: truncateUtf8Safe(safeErr, 2048) }],
          isError: true,
        };
      } catch {
        return {
          content: [{ type: 'text', text: '错误：工具执行失败且脱敏服务不可用，已拒绝输出未脱敏详情' }],
          isError: true,
        };
      }
    }
  }

  return [
    {
      name: 'browser_navigate',
      label: '打开网页',
      description: '在当前会话的控制机浏览器中打开或跳转 URL（远程开发自动经 host-core 回环隧道穿透）。',
      promptSnippet: 'Open or navigate the session browser to a URL (local or remote-loopback only)',
      promptGuidelines: [
        '需要打开网页或切换地址时先用 browser_navigate；新会话首次调用会自动启动浏览器，远程会话仅放行目标机回环地址。',
        'URL 触发文件下载（如 release 附件）时工具返回下载文件与状态而非报错；不要因下载未渲染页面而重复导航。',
        '导航后要点击/填写元素，先调用 browser_snapshot 获取最新 @eN 引用。',
      ],
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: '目标 URL（远程会话仅放行 localhost / 127.0.0.1 / ::1）' },
          waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'], description: '默认 load' },
          viewportWidth: { type: 'number', description: '可选视口宽度（320..3840）' },
          viewportHeight: { type: 'number', description: '可选视口高度（240..2160）' },
          timeoutMs: { type: 'number', description: '加载超时（默认 15000ms）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const url = String(params?.url ?? '').trim();
          if (!/^https?:\/\//i.test(url) && url !== 'about:blank') {
            throw new Error('仅支持 http:// 或 https:// URL');
          }
          const session = await manager.ensureSession(hostCtx);
          if (typeof params?.viewportWidth === 'number' && typeof params?.viewportHeight === 'number') {
            await session.setViewport(
              Math.max(320, Math.min(3840, Math.trunc(params.viewportWidth))),
              Math.max(240, Math.min(2160, Math.trunc(params.viewportHeight))),
            );
          }
          const t0 = Date.now();
          const navOutcome = await navigateWithDownloadSupport(session, url, {
            timeoutMs: params?.timeoutMs ?? 15_000,
            signal,
          });
          if (navOutcome.kind === 'download') {
            const elapsedMs = Date.now() - t0;
            return safeTextResult(
              scrub,
              formatDownloadResult(
                navOutcome.download,
                elapsedMs,
                '说明: 该 URL 返回文件下载而非可渲染页面，当前页面保持不变。',
              ),
              {
                download: true,
                elapsedMs,
                downloadState: navOutcome.download.state,
                receivedBytes: navOutcome.download.receivedBytes,
                totalBytes: navOutcome.download.totalBytes,
              },
            );
          }
          await waitPageSettled(session, params?.waitUntil ?? 'load', params?.timeoutMs ?? 15_000, signal);
          const meta = await fetchPageMeta(session, scrub, signal);
          const elapsedMs = Date.now() - t0;
          const consoleErrors = session.consoleLogs.filter(e => e.level === 'error').length;
          const networkErrors = session.networkLogs.filter(e => e.failed && e.errorType !== 'blocked-by-loopback-policy').length;
          const blockedExt = session.networkLogs.filter(e => e.errorType === 'blocked-by-loopback-policy').length;
          const lines = [
            `已打开页面（${elapsedMs}ms）`,
            `URL: ${meta.scrubbedUrl}`,
            `标题: ${meta.scrubbedTitle || '(无标题)'}`,
            `模式: ${session.launchConfig.headed ? '有头' : '无头'} | 宿主: ${session.isLocalHost ? '本机' : `远程(${session.hostId})`}`,
            `异常统计: Console error=${consoleErrors}, 业务网络失败=${networkErrors}, 外部策略拦截=${blockedExt}`,
          ];
          if (session.launchConfig.headed !== session.config.headed || session.launchConfig.persistProfile !== session.config.persistProfile) {
            lines.push('提示：启动期配置已变更，调用 browser_close 后重新打开浏览器生效。');
          }
          return safeTextResult(scrub, lines.join('\n'), { elapsedMs, consoleErrors, networkErrors, blockedExt });
        });
      },
    },

    {
      name: 'browser_snapshot',
      label: '页面 ARIA 快照',
      description: '捕获当前页的精简交互 ARIA 树并分配单调不复用的 @eN 短引用（按最终 16 KiB 与 snapshotMaxBytes 预算截断）；点击/填写前先用本工具获取引用。',
      promptSnippet: 'Capture a compact ARIA snapshot with @eN element refs for click/fill targets',
      promptGuidelines: [
        '点击或填写前先调用 browser_snapshot 获取 @eN 引用；页面跳转、切换标签或重新快照后旧引用立即失效，必须重新快照。',
      ],
      parameters: {
        type: 'object',
        properties: {
          maxBytes: { type: 'number', description: '可选快照上限（2048..32768，仍受 16 KiB 总上限约束）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const meta = await fetchPageMeta(session, scrub, signal);
          const header = `页面快照 | URL: ${meta.scrubbedUrl} | 标题: ${meta.scrubbedTitle || '(无标题)'}\n\n`;
          const headerBytes = Buffer.byteLength(header, 'utf8');
          const snap = await captureSnapshotWithBudget(
            session,
            scrub,
            headerBytes + 64,
            typeof params?.maxBytes === 'number' ? params.maxBytes : undefined,
            signal,
          );
          const fullText = truncateUtf8Safe(`${header}${snap.text}`, TOOL_TOTAL_TEXT_BUDGET_BYTES);
          return {
            content: [{ type: 'text', text: fullText }],
            details: { refs: snap.refs.size, totalNodes: snap.totalNodes, omittedNodes: snap.omittedNodes },
          };
        });
      },
    },

    {
      name: 'browser_click',
      label: '点击元素',
      description: '按 @eN 引用或 CSS 选择器点击元素；若中途取消则明确报告结果不确定，绝不自动重试。',
      promptSnippet: 'Click an element by @eN ref from the latest snapshot or CSS selector',
      promptGuidelines: [
        '优先使用最新 browser_snapshot 的 @eN 引用；取消或超时导致结果不确定时绝不自动重试，先用快照/网络日志核验。',
      ],
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '来自最新 browser_snapshot 的短引用（如 @e1）' },
          selector: { type: 'string', description: 'CSS 选择器（无 ref 时使用）' },
          dialogAction: { type: 'string', enum: ['accept', 'dismiss'], description: '可选：本次点击若触发 alert/confirm/prompt 弹窗时的处理动作（默认 alert 确认、confirm/prompt 取消）' },
          dialogPromptText: { type: 'string', description: '可选：dialogAction=accept 且触发 prompt 弹窗时填入的文本' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const { result: pos, dialogs } = await withDialogPolicy(session, params, () =>
            clickTarget(session, { ref: params?.ref, selector: params?.selector }, signal),
          );
          return safeTextResult(
            scrub,
            `已点击目标 ${params?.ref || params?.selector}（坐标 ${pos.x}, ${pos.y}）${formatDialogSummary(dialogs)}`,
            { ...pos, dialogs },
          );
        });
      },
    },

    {
      name: 'browser_fill',
      label: '填写输入框',
      description: '清空并填写 @eN 或 CSS 选择器指向的输入框（触发 input/change 兼容受控组件），可选按 Enter 提交。',
      promptSnippet: 'Clear and fill an input by @eN ref or selector, optionally submit with Enter',
      promptGuidelines: [
        '填写前先确保使用最新快照的 @eN 引用；结果不确定时不要盲目重复填写或提交。',
      ],
      parameters: {
        type: 'object',
        required: ['value'],
        properties: {
          ref: { type: 'string', description: '短引用（如 @e2）' },
          selector: { type: 'string', description: 'CSS 选择器' },
          value: { type: 'string', description: '要填入的文本' },
          submit: { type: 'boolean', description: '填完后是否发送 Enter 提交' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          await fillTarget(session, { ref: params?.ref, selector: params?.selector }, params.value, Boolean(params?.submit), signal);
          return safeTextResult(
            scrub,
            `已填写目标 ${params?.ref || params?.selector}（${String(params.value).length} 字符${params?.submit ? '，已触发 Enter 提交' : ''}）`,
          );
        });
      },
    },

    {
      name: 'browser_press',
      label: '发送按键',
      description: '向当前焦点或指定元素发送按键（如 Enter、Escape、Tab、Control+a）。',
      promptSnippet: 'Send a key or key combo (Enter, Escape, Tab, Control+a) to the focused element',
      parameters: {
        type: 'object',
        required: ['key'],
        properties: {
          key: { type: 'string', description: '按键名或组合键（如 Enter、Escape、Tab、Control+a）' },
          ref: { type: 'string', description: '可选先聚焦的目标引用' },
          selector: { type: 'string', description: '可选先聚焦的选择器' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          if (params?.ref || params?.selector) {
            const { backendNodeId } = await resolveElementCenter(session, { ref: params?.ref, selector: params?.selector }, signal);
            await session.browser.cdp.send('DOM.focus', { backendNodeId }, session.pageSessionId, { timeoutMs: 5000, signal });
          }
          const { dialogs } = await withDialogPolicy(session, params, () => sendKeyPress(session, params.key, signal));
          return safeTextResult(scrub, `已发送按键 ${params.key}${formatDialogSummary(dialogs)}`, { dialogs });
        });
      },
    },

    {
      name: 'browser_wait',
      label: '等待页面状态',
      description: '等待文本出现/消失、选择器可见/隐藏、URL 包含子串或短时稳定（带总超时，不因 WS/SSE 永久挂起）。',
      promptSnippet: 'Wait for text/selector/URL conditions or a fixed delay with bounded timeout',
      promptGuidelines: [
        '优先使用条件等待（text / textGone / selector / urlIncludes），避免无意义的长 sleep。',
      ],
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '等待页面出现该文本' },
          textGone: { type: 'string', description: '等待页面不再包含该文本' },
          selector: { type: 'string', description: '等待匹配该 CSS 选择器的元素存在且可见' },
          urlIncludes: { type: 'string', description: '等待当前 URL 包含该子串' },
          ms: { type: 'number', description: '固定等待毫秒数（上限 10000）' },
          timeoutMs: { type: 'number', description: '条件等待超时（默认 8000ms，上限 30000ms）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const timeoutMs = Math.max(200, Math.min(30_000, Number(params?.timeoutMs ?? 8000)));
          if (typeof params?.ms === 'number' && !params?.text && !params?.textGone && !params?.selector && !params?.urlIncludes) {
            const waitMs = Math.max(0, Math.min(10_000, Math.trunc(params.ms)));
            await new Promise(resolve => setTimeout(resolve, waitMs));
            return safeTextResult(scrub, `已等待 ${waitMs}ms`);
          }
          const matched = await waitForCondition(
            async () => {
              const expr = `(() => {
                const body = document.body ? (document.body.innerText || '') : '';
                if (${JSON.stringify(params?.text ?? null)} && !body.includes(${JSON.stringify(params?.text ?? '')})) return false;
                if (${JSON.stringify(params?.textGone ?? null)} && body.includes(${JSON.stringify(params?.textGone ?? '')})) return false;
                if (${JSON.stringify(params?.urlIncludes ?? null)} && !location.href.includes(${JSON.stringify(params?.urlIncludes ?? '')})) return false;
                const sel = ${JSON.stringify(params?.selector ?? null)};
                if (sel) {
                  const el = document.querySelector(sel);
                  if (!el) return false;
                  const rect = el.getBoundingClientRect();
                  if (rect.width === 0 && rect.height === 0) return false;
                }
                return true;
              })()`;
              const r = await session.browser.cdp.send(
                'Runtime.evaluate',
                { expression: expr, returnByValue: true },
                session.pageSessionId,
                { timeoutMs: 3000, signal },
              );
              return r?.result?.value === true;
            },
            { timeoutMs, intervalMs: 120, signal },
          );
          if (!matched) throw new Error(`等待条件超时（${timeoutMs}ms）`);
          return safeTextResult(scrub, '等待条件已满足');
        });
      },
    },

    {
      name: 'browser_console',
      label: '查询 Console 日志',
      description: '查询当前会话最近收集的浏览器 Console 日志（最多 200 条），支持按级别筛选与超长脱敏落盘。',
      promptSnippet: 'Read recent browser console logs filtered by level',
      parameters: {
        type: 'object',
        properties: {
          level: { type: 'string', enum: ['all', 'error', 'warn', 'log', 'info'], description: '默认 all' },
          limit: { type: 'number', description: '返回条数上限（默认 50，最大 200）' },
        },
      },
      async execute(_id, params) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const lvl = params?.level || 'all';
          const limit = Math.max(1, Math.min(200, Math.trunc(Number(params?.limit ?? 50))));
          const filtered = session.consoleLogs.filter(e => lvl === 'all' || e.level === lvl).slice(-limit);
          if (filtered.length === 0) {
            return safeTextResult(scrub, `Console 日志为空（筛选 level=${lvl}）`, { count: 0 });
          }
          const rawLines = filtered.map(e => `[${e.level}] ${e.text}`).join('\n');
          const scrubbed = await scrub(rawLines);
          if (Buffer.byteLength(scrubbed, 'utf8') > 12_000 && hostCtx.dataDir) {
            const saved = saveSessionArtifact(hostCtx.dataDir, session.sessionId, 'console', 'log', scrubbed);
            const head = truncateUtf8Safe(scrubbed, 10_000, `\n... (完整脱敏日志已保存为会话工件 ${saved.artifactRef})`);
            return { content: [{ type: 'text', text: head }], details: { count: filtered.length, artifactRef: saved.artifactRef } };
          }
          return {
            content: [{ type: 'text', text: truncateUtf8Safe(scrubbed, TOOL_TOTAL_TEXT_BUDGET_BYTES) }],
            details: { count: filtered.length },
          };
        });
      },
    },

    {
      name: 'browser_network',
      label: '查询网络请求',
      description: '查询最近网络请求（默认不采集响应正文与 Cookie/Authorization；外部非回环拦截归类为 blocked-by-loopback-policy）。获取指定响应正文需独立用户授权。',
      promptSnippet: 'Inspect recent network requests/failures; response body needs explicit user authorization',
      promptGuidelines: [
        'browser_network 默认不返回响应正文与敏感头；获取 responseBodyForRequestId 必须先获得用户独立授权。',
      ],
      parameters: {
        type: 'object',
        properties: {
          failedOnly: { type: 'boolean', description: '仅显示失败请求' },
          filter: { type: 'string', description: 'URL 子串过滤' },
          limit: { type: 'number', description: '返回条数上限（默认 50，最大 200）' },
          responseBodyForRequestId: { type: 'string', description: '可选：经独立授权获取指定 requestId 的文本响应正文' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          if (typeof params?.responseBodyForRequestId === 'string' && params.responseBodyForRequestId.trim() !== '') {
            const reqId = params.responseBodyForRequestId.trim();
            const allowed = await checkAuthorization(hostCtx, 'browser_network_response_body', {
              sessionId: session.sessionId,
              instanceId: session.instanceId,
              requestId: reqId,
            });
            if (!allowed) {
              throw new Error('获取网络响应正文需要当前会话的独立用户授权（默认拒绝）');
            }
            const bodyRes = await session.browser.cdp.send(
              'Network.getResponseBody',
              { requestId: reqId },
              session.pageSessionId,
              { timeoutMs: 5000, signal },
            );
            if (bodyRes?.base64Encoded) {
              throw new Error('目标响应正文为二进制内容，拒绝作为文本返回');
            }
            const textBody = String(bodyRes?.body ?? '');
            if (Buffer.byteLength(textBody, 'utf8') > 64 * 1024) {
              throw new Error('响应正文超过 64 KiB 安全上限，已拒绝返回');
            }
            return safeTextResult(scrub, `请求 ${reqId} 响应正文：\n${textBody}`, { requestId: reqId });
          }

          const failedOnly = Boolean(params?.failedOnly);
          const kw = typeof params?.filter === 'string' ? params.filter.trim().toLowerCase() : '';
          const limit = Math.max(1, Math.min(200, Math.trunc(Number(params?.limit ?? 50))));
          const rows = session.networkLogs
            .filter(r => (!failedOnly || r.failed) && (!kw || r.url.toLowerCase().includes(kw)))
            .slice(-limit);
          if (rows.length === 0) {
            return safeTextResult(scrub, '网络请求记录为空', { count: 0 });
          }
          const lines = rows.map(r => {
            const st = r.status !== null ? String(r.status) : 'ERR';
            const err = r.errorType ? ` [${r.errorType}]` : '';
            const dur = r.durationMs !== null ? ` ${r.durationMs}ms` : '';
            return `${r.method} ${st}${err}${dur} ${r.url} (id=${r.requestId})`;
          });
          return safeTextResult(scrub, lines.join('\n'), { count: rows.length });
        });
      },
    },

    {
      name: 'browser_screenshot',
      label: '页面截图',
      description: '截取当前视口或全页图片并存为受限会话工件；仅当 includeImage=true 且获得用户独立授权时才随结果附带压缩图片。',
      promptSnippet: 'Capture viewport/full-page screenshot artifact; inline image to model requires explicit authorization',
      promptGuidelines: [
        'browser_screenshot 默认只保存本地工件；includeImage:true 会把图片发给模型，必须先获得用户独立授权。',
      ],
      parameters: {
        type: 'object',
        properties: {
          fullPage: { type: 'boolean', description: '是否全页截图，默认 false' },
          format: { type: 'string', enum: ['jpeg', 'png'], description: '默认 jpeg' },
          quality: { type: 'number', description: 'JPEG 质量 20..90，默认 70' },
          includeImage: { type: 'boolean', description: '请求将图片返回给模型（需另行用户独立授权，默认 false）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const format = params?.format === 'png' ? 'png' : 'jpeg';
          const quality = Math.max(20, Math.min(90, Math.trunc(Number(params?.quality ?? 70))));
          const shot = await session.browser.cdp.send(
            'Page.captureScreenshot',
            {
              format,
              ...(format === 'jpeg' ? { quality } : {}),
              ...(params?.fullPage ? { captureBeyondViewport: true } : {}),
            },
            session.pageSessionId,
            { timeoutMs: 15_000, signal },
          );
          const base64 = String(shot?.data || '');
          const imgBuf = Buffer.from(base64, 'base64');
          if (imgBuf.byteLength === 0) throw new Error('截图返回空图像数据');

          const saved = hostCtx.dataDir
            ? saveSessionArtifact(hostCtx.dataDir, session.sessionId, 'screenshot', format === 'png' ? 'png' : 'jpg', imgBuf)
            : { artifactRef: '(memory-only)', bytes: imgBuf.byteLength };

          const content = [];
          let imageIncluded = false;
          if (params?.includeImage === true) {
            const allowed = await checkAuthorization(hostCtx, 'browser_screenshot_inline_image', {
              sessionId: session.sessionId,
              instanceId: session.instanceId,
              artifactRef: saved.artifactRef,
              bytes: imgBuf.byteLength,
            });
            if (!allowed) {
              throw new Error('将页面截图发送给模型需要当前会话的独立用户授权（截图不属于已脱敏文本，已拒绝外发，工件仍已本地保存：' + saved.artifactRef + '）');
            }
            if (imgBuf.byteLength > MAX_INLINE_IMAGE_BYTES) {
              throw new Error(`截图体积 ${imgBuf.byteLength} 字节超过模型附图上限（${MAX_INLINE_IMAGE_BYTES} 字节），请降低质量或视口尺寸`);
            }
            imageIncluded = true;
          }

          const summary = await scrub(
            `截图已保存为受限会话工件：${saved.artifactRef}（${format.toUpperCase()}，${imgBuf.byteLength} 字节，视口 ${session.viewport.width}x${session.viewport.height}）`,
          );
          content.push({ type: 'text', text: summary });
          if (imageIncluded) {
            content.push({
              type: 'image',
              data: base64,
              mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
            });
          }
          return {
            content,
            details: { artifactRef: saved.artifactRef, bytes: imgBuf.byteLength, imageIncluded },
          };
        });
      },
    },

    {
      name: 'browser_eval',
      label: '页面结构化查询 / 受权求值',
      description: '默认仅执行预定义结构化查询（title/url/text/count/visible/attributes）；执行任意 JS（mode="expression"）具有副作用，必须获得独立用户授权。',
      promptSnippet: 'Run predefined structured queries (title/url/text/count/visible/attributes); arbitrary JS needs explicit authorization',
      promptGuidelines: [
        'browser_eval 默认用 structured 预定义查询；mode:"expression" 执行任意 JS 有副作用，必须先获得用户独立授权。',
      ],
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            enum: ['title', 'url', 'text', 'count', 'visible', 'attributes'],
            description: '预定义结构化查询类型（默认 text）',
          },
          selector: { type: 'string', description: '结构化查询目标 CSS 选择器' },
          mode: { type: 'string', enum: ['structured', 'expression'], description: '默认 structured；expression 需独立授权' },
          expression: { type: 'string', description: '仅 mode="expression" 且获独立用户授权时允许执行的 JS 表达式' },
          timeoutMs: { type: 'number', description: '超时（默认 5000ms，上限 10000ms）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const timeoutMs = Math.max(500, Math.min(10_000, Math.trunc(Number(params?.timeoutMs ?? 5000))));
          const mode = params?.mode === 'expression' || (params?.expression && !params?.query) ? 'expression' : 'structured';

          if (mode === 'expression') {
            const expr = String(params?.expression ?? '').trim();
            if (expr === '') throw new Error('mode="expression" 必须提供 expression');
            const allowed = await checkAuthorization(hostCtx, 'browser_eval_js', {
              sessionId: session.sessionId,
              instanceId: session.instanceId,
              expressionPreview: expr.slice(0, 120),
            });
            if (!allowed) {
              throw new Error('执行任意页面 JS 可能产生副作用，需要当前会话的独立用户授权（请改用结构化 query 或先获得授权）');
            }
            const evalRes = await session.browser.cdp.send(
              'Runtime.evaluate',
              { expression: expr, returnByValue: true, awaitPromise: true, timeout: timeoutMs },
              session.pageSessionId,
              { timeoutMs: timeoutMs + 1000, signal },
            );
            if (evalRes?.exceptionDetails) {
              throw new Error(`JS 求值异常：${evalRes.exceptionDetails.text || 'exception'}`);
            }
            const val = evalRes?.result?.value;
            const serialized = typeof val === 'string' ? val : JSON.stringify(val ?? null, null, 2);
            return safeTextResult(scrub, serialized);
          }

          // 预定义结构化查询（固定模板，不拼接用户任意代码）
          const qType = params?.query || 'text';
          const sel = typeof params?.selector === 'string' ? params.selector : '';
          const structuredExpr = `(() => {
            const q = ${JSON.stringify(qType)};
            const sel = ${JSON.stringify(sel)};
            if (q === 'title') return document.title || '';
            if (q === 'url') return location.href;
            if (q === 'count') return sel ? document.querySelectorAll(sel).length : 0;
            const el = sel ? document.querySelector(sel) : document.body;
            if (!el) return null;
            if (q === 'text') return (el.innerText || el.textContent || '').slice(0, 12000);
            if (q === 'visible') {
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
            }
            if (q === 'attributes') {
              const out = {};
              for (const a of el.attributes || []) {
                if (/password|token|secret|cookie/i.test(a.name)) continue;
                out[a.name] = a.value;
              }
              return out;
            }
            return null;
          })()`;
          const res = await session.browser.cdp.send(
            'Runtime.evaluate',
            { expression: structuredExpr, returnByValue: true, timeout: timeoutMs },
            session.pageSessionId,
            { timeoutMs: timeoutMs + 1000, signal },
          );
          const val = res?.result?.value;
          return safeTextResult(scrub, typeof val === 'string' ? val : JSON.stringify(val ?? null, null, 2));
        });
      },
    },

    {
      name: 'browser_tabs',
      label: '标签页管理',
      description: '列出、新建、切换或关闭当前浏览器实例的标签页。',
      promptSnippet: 'List, open, switch, or close browser tabs in the session browser',
      promptGuidelines: [
        '切换或关闭标签后旧 @eN 引用失效，需要重新调用 browser_snapshot。',
      ],
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'new', 'switch', 'close'], description: '默认 list' },
          targetId: { type: 'string', description: 'switch / close 时的目标 targetId' },
          url: { type: 'string', description: 'new 时可选打开的 URL' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const session = await manager.ensureSession(hostCtx);
          const action = params?.action || 'list';
          const cdp = session.browser.cdp;
          if (action === 'new') {
            const url = typeof params?.url === 'string' && params.url.trim() !== '' ? params.url.trim() : 'about:blank';
            const created = await cdp.send('Target.createTarget', { url }, undefined, { timeoutMs: 8000, signal });
            await session.attachToPageTarget(created.targetId);
            return safeTextResult(scrub, `已新建并切换到标签页 ${created.targetId}`);
          }
          if (action === 'switch') {
            const tid = String(params?.targetId ?? '').trim();
            if (!tid) throw new Error('switch 需要提供 targetId');
            await session.attachToPageTarget(tid);
            return safeTextResult(scrub, `已切换到标签页 ${tid}`);
          }
          if (action === 'close') {
            const tid = String(params?.targetId ?? session.targetId ?? '').trim();
            if (!tid) throw new Error('缺少要关闭的 targetId');
            await cdp.send('Target.closeTarget', { targetId: tid }, undefined, { timeoutMs: 5000, signal });
            const { targetInfos } = await cdp.send('Target.getTargets', {}, undefined, { timeoutMs: 5000, signal });
            const nextPage = (targetInfos ?? []).find(t => t.type === 'page' && t.targetId !== tid);
            if (nextPage) await session.attachToPageTarget(nextPage.targetId);
            return safeTextResult(scrub, `已关闭标签页 ${tid}`);
          }
          const { targetInfos } = await cdp.send('Target.getTargets', {}, undefined, { timeoutMs: 5000, signal });
          const pages = (targetInfos ?? []).filter(t => t.type === 'page');
          const lines = pages.map(
            p => `${p.targetId === session.targetId ? '*' : ' '} [${p.targetId}] ${p.title || '(无标题)'} — ${p.url}`,
          );
          return safeTextResult(scrub, lines.join('\n') || '(无标签页)', { count: pages.length });
        });
      },
    },

    {
      name: 'browser_close',
      label: '关闭浏览器',
      description: '关闭当前会话的浏览器实例、本地代理、隧道与临时 Profile，并清理预览目录。',
      promptSnippet: 'Close the session browser and release proxy/tunnel/temp profile/preview resources',
      promptGuidelines: [
        '任务结束或不再需要浏览器时调用 browser_close 释放资源。',
      ],
      parameters: { type: 'object', properties: {} },
      async execute() {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const sid = hostCtx.getSessionId?.();
          if (!sid) return safeTextResult(scrub, '当前会话无活跃浏览器实例');
          const existed = await manager.closeSession(sid, 'tool-browser-close');
          return safeTextResult(scrub, existed ? '已关闭当前会话的浏览器实例并释放代理、隧道与临时资源' : '当前会话未启动浏览器实例');
        });
      },
    },

    /* ---------------- 2 个高频复合流程工具 ---------------- */

    {
      name: 'browser_smoke_check',
      label: '页面冒烟巡检（复合）',
      description: '一键完成：打开 URL → 等待稳定（排除 WS/SSE）→ 白屏检测 → 汇总 Console/Network 异常 → 输出 @eN 快照（严格遵守 16 KiB 总预算与强制 PII 脱敏）。',
      promptSnippet: 'One-step smoke check: open URL, wait stable, detect blank page, summarize console/network errors, return @eN snapshot',
      promptGuidelines: [
        '页面冒烟巡检优先使用 browser_smoke_check 复合工具，避免多轮零散调用；需要留证可传 captureScreenshot:true。',
      ],
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: '待巡检 URL' },
          waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'], description: '默认 networkidle' },
          timeoutMs: { type: 'number', description: '默认 15000ms' },
          captureScreenshot: { type: 'boolean', description: '是否同步保存本地受限截图工件（默认 false）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const url = String(params?.url ?? '').trim();
          if (!/^https?:\/\//i.test(url)) throw new Error('browser_smoke_check 仅支持 http:// 或 https:// URL');
          const session = await manager.ensureSession(hostCtx);
          const t0 = Date.now();
          const navOutcome = await navigateWithDownloadSupport(session, url, {
            timeoutMs: params?.timeoutMs ?? 15_000,
            signal,
            errorPrefix: '导航失败',
          });
          if (navOutcome.kind === 'download') {
            const elapsedMs = Date.now() - t0;
            return safeTextResult(
              scrub,
              formatDownloadResult(
                navOutcome.download,
                elapsedMs,
                '说明: 该 URL 返回文件下载而非可渲染页面，已跳过白屏检测与页面快照采集。',
              ),
              {
                download: true,
                elapsedMs,
                downloadState: navOutcome.download.state,
                receivedBytes: navOutcome.download.receivedBytes,
                totalBytes: navOutcome.download.totalBytes,
              },
            );
          }
          await waitPageSettled(session, params?.waitUntil ?? 'networkidle', params?.timeoutMs ?? 15_000, signal);
          const meta = await fetchPageMeta(session, scrub, signal);

          // 白屏 / 根容器内容检测
          const blankEval = await session.browser.cdp
            .send(
              'Runtime.evaluate',
              {
                expression: '(() => { const t = (document.body?.innerText || "").trim(); return { textLen: t.length, children: document.body?.children?.length || 0 }; })()',
                returnByValue: true,
              },
              session.pageSessionId,
              { timeoutMs: 3000, signal },
            )
            .catch(() => ({ result: { value: { textLen: 0, children: 0 } } }));
          const blankInfo = blankEval?.result?.value || { textLen: 0, children: 0 };
          const possibleBlank = blankInfo.textLen === 0 && blankInfo.children === 0;

          const consoleErrors = session.consoleLogs.filter(e => e.level === 'error').slice(-10);
          const bizNetErrors = session.networkLogs
            .filter(r => r.failed && r.errorType !== 'blocked-by-loopback-policy')
            .slice(-10);
          const blockedExt = session.networkLogs.filter(r => r.errorType === 'blocked-by-loopback-policy').length;

          let artifactLine = '';
          if (params?.captureScreenshot === true && hostCtx.dataDir) {
            const shot = await session.browser.cdp.send(
              'Page.captureScreenshot',
              { format: 'jpeg', quality: 65 },
              session.pageSessionId,
              { timeoutMs: 10_000, signal },
            );
            const buf = Buffer.from(String(shot?.data || ''), 'base64');
            if (buf.byteLength > 0) {
              const saved = saveSessionArtifact(hostCtx.dataDir, session.sessionId, 'smoke', 'jpg', buf);
              artifactLine = `\n截图工件: ${saved.artifactRef} (${saved.bytes} bytes)`;
            }
          }

          const rawReportHead = [
            `冒烟巡检报告（${Date.now() - t0}ms）`,
            `URL: ${meta.scrubbedUrl}`,
            `标题: ${meta.scrubbedTitle || '(无标题)'}`,
            `白屏检查: ${possibleBlank ? '疑似白屏（body 文本与子元素均为空）' : `正常（文本 ${blankInfo.textLen} 字，顶层节点 ${blankInfo.children} 个）`}`,
            `Console error (${consoleErrors.length}): ${consoleErrors.map(e => e.text.slice(0, 140)).join(' | ') || '无'}`,
            `业务网络失败 (${bizNetErrors.length}): ${bizNetErrors.map(r => `${r.method} ${r.status ?? 'ERR'} ${r.url}`).join(' | ') || '无'}`,
            `外部策略拦截: ${blockedExt}${artifactLine}`,
            '',
            '--- 页面快照 ---',
          ].join('\n');

          const scrubbedHead = truncateUtf8Safe(await scrub(rawReportHead), 6144);
          const headBytes = Buffer.byteLength(`${scrubbedHead}\n`, 'utf8');
          const snap = await captureSnapshotWithBudget(session, scrub, headBytes + 64, undefined, signal);
          const full = truncateUtf8Safe(`${scrubbedHead}\n${snap.text}`, TOOL_TOTAL_TEXT_BUDGET_BYTES);
          return {
            content: [{ type: 'text', text: full }],
            details: {
              possibleBlank,
              consoleErrorCount: consoleErrors.length,
              networkErrorCount: bizNetErrors.length,
              blockedExternalCount: blockedExt,
            },
          };
        });
      },
    },

    {
      name: 'browser_fill_and_submit',
      label: '批量填表与提交（复合）',
      description: '按字段列表批量填写表单并可选点击提交按钮与等待稳定，返回最新 URL、新增异常与精简快照；取消或结果未知时绝不自动重提。',
      promptSnippet: 'Fill multiple form fields and optionally submit, returning updated URL, errors, and snapshot',
      promptGuidelines: [
        '多字段表单回归优先使用 browser_fill_and_submit；提交取消或结果未知时绝不自动重提，先核验业务状态。',
      ],
      parameters: {
        type: 'object',
        required: ['fields'],
        properties: {
          fields: {
            type: 'array',
            description: '表单字段列表',
            items: {
              type: 'object',
              required: ['value'],
              properties: {
                ref: { type: 'string' },
                selector: { type: 'string' },
                value: { type: 'string' },
              },
            },
          },
          submitRef: { type: 'string', description: '可选提交按钮引用' },
          submitSelector: { type: 'string', description: '可选提交按钮选择器' },
          waitAfterMs: { type: 'number', description: '提交后额外稳定等待毫秒数（默认 300ms）' },
        },
      },
      async execute(_id, params, signal) {
        return withSafeTool(async ({ hostCtx, scrub }) => {
          const fields = Array.isArray(params?.fields) ? params.fields : [];
          if (fields.length === 0) throw new Error('fields 不能为空');
          const session = await manager.ensureSession(hostCtx);
          const beforeConsole = session.consoleLogs.length;
          const beforeNet = session.networkLogs.length;

          for (const f of fields) {
            if (signal?.aborted) throw new Error('填表过程已取消（部分字段可能已修改，请先核验页面状态，勿盲目重提）');
            await fillTarget(session, { ref: f?.ref, selector: f?.selector }, f?.value ?? '', false, signal);
          }

          if (params?.submitRef || params?.submitSelector) {
            await clickTarget(session, { ref: params?.submitRef, selector: params?.submitSelector }, signal);
            await waitPageSettled(session, 'networkidle', 8000, signal).catch(() => {});
            const extraWait = Math.max(0, Math.min(3000, Math.trunc(Number(params?.waitAfterMs ?? 300))));
            if (extraWait > 0) await new Promise(resolve => setTimeout(resolve, extraWait));
          }

          const meta = await fetchPageMeta(session, scrub, signal);
          const newErrors = session.consoleLogs.slice(beforeConsole).filter(e => e.level === 'error').length;
          const newNetFails = session.networkLogs
            .slice(beforeNet)
            .filter(r => r.failed && r.errorType !== 'blocked-by-loopback-policy').length;

          const head = truncateUtf8Safe(
            await scrub(
              `表单操作完成（填写 ${fields.length} 项${params?.submitRef || params?.submitSelector ? '并提交' : ''}）\nURL: ${meta.scrubbedUrl}\n新增 Console error: ${newErrors} | 新增网络失败: ${newNetFails}\n\n--- 提交后快照 ---`,
            ),
            4096,
          );
          const snap = await captureSnapshotWithBudget(session, scrub, Buffer.byteLength(`${head}\n`, 'utf8') + 64, undefined, signal);
          return {
            content: [{ type: 'text', text: truncateUtf8Safe(`${head}\n${snap.text}`, TOOL_TOTAL_TEXT_BUDGET_BYTES) }],
            details: { filled: fields.length, newErrors, newNetFails },
          };
        });
      },
    },
  ];
}
