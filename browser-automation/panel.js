/**
 * browser-automation · 轻量只读实时预览面板（Workbench Plugin API v2 / SolidJS）
 *
 * 关键契约：
 * - 从 `props.tab.sessionId` 响应式读取当前会话 ID（严禁解构 props）；
 * - 仅在面板挂载、浏览器标签页可见（document.visibilityState === 'visible'）、
 *   抽屉可见（window.workbench.usePanelVisible()() === true）且用户未暂停时：
 *   1) 通过 POST/PATCH/DELETE `/api/plugin-state/browser-automation/sessions/:sid/viewers`
 *      维护短期观看租约（每 2s 续租），由后端按需启停 CDP Screencast；
 *   2) 每 700ms 轮询 `state.json`，仅当 `instanceId + frameSeq` 变化时用
 *      `window.workbench.apiBlob(...)` 拉取不可变 `frame-<instanceId>-<frameSeq>.jpg` 转 Blob URL；
 * - 固定 DOM 骨架与持久 `<img>` 节点：元数据变化不销毁图像节点，新帧先预加载再替换 src，
 *   避免每 700ms 重建 DOM 导致画面闪烁；
 * - 实例切换作废旧租约并清屏重申；切会话、隐藏、暂停或卸载立即停止轮询、取消在途请求、
 *   释放租约与 Blob URL；
 * - 操作按钮全采用纯 SVG 图标 + title / aria-label（无文字按钮）。
 */
const wb = window.workbench;
if (!wb || wb.pluginApiVersion !== 2) {
  throw new Error('browser-automation 预览面板需要 Workbench Plugin API v2');
}

const { createEffect, createSignal, onSettled } = wb.solid;
const { h } = wb;

const PLUGIN_ID = 'browser-automation';
const POLL_MS = 700;
const RENEW_MS = 2000;
// 自动化浏览器（无头/受控 Chrome）里打开 Workbench 自身时，若再启用预览面板会形成
// “预览里套预览”的自反馈循环：每一帧更新都会改变页面从而触发下一帧，画面持续抖动。
// 仅在最外层真实用户浏览器启用实时预览；自动化页面内只显示静态说明。
const AUTOMATED_BROWSER = typeof navigator !== 'undefined' && Boolean(navigator.webdriver);

function iconSvg(pathD) {
  return h(
    'svg',
    {
      width: '14',
      height: '14',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: pathD }),
  );
}

function stateSignature(s) {
  if (!s) return '';
  return JSON.stringify({
    active: s.active,
    livePreview: s.livePreview,
    headed: s.headed,
    isLocalHost: s.isLocalHost,
    hostId: s.hostId,
    consoleErrors: s.consoleErrors,
    networkErrors: s.networkErrors,
    blockedExternalRequests: s.blockedExternalRequests,
    url: s.url,
    title: s.title,
    instanceId: s.instanceId,
  });
}

function BrowserPreviewPanel(props) {
  const panelVisible = typeof wb.usePanelVisible === 'function' ? wb.usePanelVisible() : () => true;
  const [docVisible, setDocVisible] = createSignal(document.visibilityState === 'visible');
  const [paused, setPaused] = createSignal(false);
  const [state, setState] = createSignal(null);
  const [frameUrl, setFrameUrl] = createSignal(null);
  const [errorText, setErrorText] = createSignal('');
  const [refreshTick, setRefreshTick] = createSignal(0);

  let currentObjectUrl = null;
  let renderedKey = '';
  let panelDisposed = false;
  const staleTimers = new Set();

  function scheduleRevoke(url, delayMs = 800) {
    if (!url) return;
    const revoke = () => {
      if (url && url !== currentObjectUrl) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    };
    if (delayMs <= 0) {
      revoke();
      return;
    }
    const timer = setTimeout(() => {
      staleTimers.delete(timer);
      revoke();
    }, delayMs);
    staleTimers.add(timer);
  }

  function clearFrameUrl() {
    renderedKey = '';
    setFrameUrl(null);
    for (const timer of staleTimers) clearTimeout(timer);
    staleTimers.clear();
    const old = currentObjectUrl;
    currentObjectUrl = null;
    if (old) scheduleRevoke(old, 0);
  }

  function setFrameBlob(blob, key, isStale) {
    if (!blob) {
      clearFrameUrl();
      return;
    }
    const nextUrl = URL.createObjectURL(blob);
    const preload = new Image();
    preload.onload = () => {
      if (panelDisposed || (isStale && isStale()) || renderedKey === key) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      const prev = currentObjectUrl;
      currentObjectUrl = nextUrl;
      renderedKey = key;
      setFrameUrl(nextUrl);
      if (prev) scheduleRevoke(prev, 800);
    };
    preload.onerror = () => {
      URL.revokeObjectURL(nextUrl);
    };
    preload.src = nextUrl;
  }

  function clearDisplay() {
    setState(null);
    setErrorText('');
    clearFrameUrl();
  }

  onSettled(() => {
    const onVis = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVis);
    return () => {
      panelDisposed = true;
      document.removeEventListener('visibilitychange', onVis);
      for (const timer of staleTimers) clearTimeout(timer);
      staleTimers.clear();
      if (currentObjectUrl) {
        try {
          URL.revokeObjectURL(currentObjectUrl);
        } catch {
          // ignore
        }
        currentObjectUrl = null;
      }
    };
  });

  createEffect(
    () => ({
      sessionId: props.tab?.sessionId || '',
      visible: panelVisible() && docVisible() && !paused(),
      tick: refreshTick(),
    }),
    ({ sessionId, visible }) => {
      if (!sessionId) {
        clearDisplay();
        return;
      }

      // 切会话时立刻重置，绝不保留上一会话残留画面
      let disposed = false;
      let leaseId = null;
      let leaseInstanceId = null;
      let leaseGen = 0;
      let acquireInFlight = null;
      let renewInFlight = false;
      let pollSeq = 0;
      let inFlightAbort = null;
      let pollTimer = null;
      let renewTimer = null;
      let lastStateSig = '';

      const base = `/api/plugin-state/${PLUGIN_ID}/sessions/${encodeURIComponent(sessionId)}`;

      const deleteLeaseById = id => {
        if (!id) return;
        void wb.api(`${base}/viewers/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      };

      const releaseLease = () => {
        leaseGen += 1;
        acquireInFlight = null;
        const id = leaseId;
        leaseId = null;
        leaseInstanceId = null;
        deleteLeaseById(id);
      };

      if (!visible) {
        return;
      }
      if (AUTOMATED_BROWSER) {
        return;
      }

      const acquireLease = instanceId => {
        if (disposed) return Promise.resolve();
        if (acquireInFlight) return acquireInFlight;
        const gen = leaseGen;
        const pending = (async () => {
          try {
            const res = await wb.api(`${base}/viewers`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(instanceId ? { instanceId } : {}),
            });
            const nextId = res?.leaseId || null;
            if (disposed || gen !== leaseGen) {
              deleteLeaseById(nextId);
              return;
            }
            if (leaseId && leaseId !== nextId) {
              deleteLeaseById(leaseId);
            }
            leaseId = nextId;
            leaseInstanceId = instanceId || null;
          } catch {
            // 忽略租约暂时不可用
          } finally {
            if (acquireInFlight === pending) acquireInFlight = null;
          }
        })();
        acquireInFlight = pending;
        return pending;
      };

      const renewLease = async () => {
        if (disposed || acquireInFlight || renewInFlight) return;
        if (!leaseId) {
          await acquireLease(leaseInstanceId);
          return;
        }
        const currentId = leaseId;
        const gen = leaseGen;
        renewInFlight = true;
        try {
          await wb.api(`${base}/viewers/${encodeURIComponent(currentId)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(leaseInstanceId ? { instanceId: leaseInstanceId } : {}),
          });
        } catch {
          if (disposed || gen !== leaseGen || leaseId !== currentId) return;
          leaseId = null;
          await acquireLease(leaseInstanceId);
        } finally {
          renewInFlight = false;
        }
      };

      const pollOnce = async () => {
        if (disposed) return;
        const seq = ++pollSeq;
        if (inFlightAbort) inFlightAbort.abort();
        const ac = new AbortController();
        inFlightAbort = ac;
        const isStale = () => disposed || seq !== pollSeq;

        try {
          let snap;
          try {
            snap = await wb.api(`${base}/state.json`, { signal: ac.signal });
          } catch (err) {
            if (isStale() || ac.signal.aborted) return;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('HTTP 404')) {
              // 会话尚未启动浏览器：显示空闲态
              if (lastStateSig !== '') {
                lastStateSig = '';
                setState(null);
              }
              clearFrameUrl();
              setErrorText('');
            } else {
              setErrorText(msg);
            }
            return;
          }
          if (isStale() || !snap || snap.sessionId !== sessionId) return;

          // 实例切换：作废旧租约、清屏并按新实例重新申请租约
          if (leaseInstanceId && snap.instanceId && leaseInstanceId !== snap.instanceId) {
            releaseLease();
            clearFrameUrl();
            void acquireLease(snap.instanceId);
          } else if (!leaseInstanceId && snap.instanceId) {
            leaseInstanceId = snap.instanceId;
          }

          setErrorText('');
          const sig = stateSignature(snap);
          if (sig !== lastStateSig) {
            lastStateSig = sig;
            setState(snap);
          }

          const frameFile = typeof snap.frameFile === 'string' ? snap.frameFile : '';
          const frameKey = `${snap.instanceId || ''}:${snap.frameSeq || 0}:${frameFile}`;
          if (snap.active && snap.livePreview && frameFile && frameKey !== renderedKey) {
            if (!/^[a-zA-Z0-9._-]+$/.test(frameFile)) return;
            try {
              const blob = await wb.apiBlob(`${base}/${encodeURIComponent(frameFile)}`, { signal: ac.signal });
              if (isStale()) return;
              setFrameBlob(blob, frameKey, isStale);
            } catch (err) {
              if (isStale() || ac.signal.aborted) return;
              const msg = err instanceof Error ? err.message : String(err);
              // 帧文件在轮询间隙被更新的帧回收（404）时保留上一帧画面，等下次轮询重试，不清屏不闪回占位
              if (!msg.includes('HTTP 404')) setErrorText(msg);
            }
          } else if (!snap.active || !snap.livePreview) {
            if (renderedKey !== '') clearFrameUrl();
          }
        } finally {
          if (inFlightAbort === ac) inFlightAbort = null;
        }
      };

      // 从暂停/隐藏恢复时不强制清掉旧帧，但重新拉一次状态
      void acquireLease(null).then(() => pollOnce());
      pollTimer = window.setInterval(() => void pollOnce(), POLL_MS);
      renewTimer = window.setInterval(() => void renewLease(), RENEW_MS);

      // SolidJS v2：createEffect 副作用阶段无 reactive owner，必须通过 return () => { ... } 返回清理函数
      return () => {
        if (disposed) return;
        disposed = true;
        pollSeq += 1;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (renewTimer) {
          clearInterval(renewTimer);
          renewTimer = null;
        }
        if (inFlightAbort) {
          inFlightAbort.abort();
          inFlightAbort = null;
        }
        releaseLease();
      };
    },
  );

  // 切会话立即清空旧画面
  createEffect(
    () => props.tab?.sessionId || '',
    () => {
      clearDisplay();
    },
  );

  const showImage = () => {
    if (AUTOMATED_BROWSER) return false;
    if (!props.tab?.sessionId || paused() || errorText()) return false;
    const s = state();
    return Boolean(s && s.active && s.livePreview && frameUrl());
  };

  const placeholderText = () => {
    if (AUTOMATED_BROWSER) return '自动化浏览器内不显示实时预览（避免自预览递归）';
    if (!props.tab?.sessionId) return '请先发起会话后再查看浏览器实时预览';
    if (paused()) return '实时预览已暂停（后端已停止推帧），点击上方播放图标恢复';
    if (errorText()) return errorText();
    const s = state();
    if (!s || !s.active) {
      return '当前会话尚未启动浏览器。当 AI 调用 browser_navigate / browser_smoke_check 时画面将自动出现。';
    }
    if (!s.livePreview) {
      return '轻量实时预览已关闭。可在「设置 → 插件与扩展 → 网页自动化 → 插件配置」中开启 livePreview。';
    }
    if (!frameUrl()) return '等待首帧画面…';
    return '';
  };

  // 持久 DOM 骨架：<img> 节点创建一次，只更新 src 属性，避免状态轮询重建节点导致闪屏
  const placeholderEl = h(
    'div',
    {
      style: {
        color: 'var(--text-dim)',
        'text-align': 'center',
        'line-height': '1.6',
        padding: '0 12px',
      },
    },
    () => placeholderText(),
  );

  const imageEl = h('img', {
    alt: '浏览器实时预览帧',
    src: () => frameUrl() || undefined,
    hidden: () => !showImage(),
    style: {
      'max-width': '100%',
      'max-height': '100%',
      'object-fit': 'contain',
      'border-radius': '4px',
    },
  });

  const metaEl = h(
    'div',
    {
      class: 'mono',
      style: {
        padding: '6px 8px',
        'border-radius': '6px',
        border: '1px solid var(--border-soft)',
        background: 'var(--bg-panel)',
        overflow: 'hidden',
        'text-overflow': 'ellipsis',
        'white-space': 'nowrap',
      },
      hidden: () => {
        const s = state();
        return !s || !s.active;
      },
      title: () => {
        const s = state();
        return s && s.active ? `${s.title || ''} ${s.url || ''}` : '';
      },
    },
    () => {
      const s = state();
      if (!s || !s.active) return '';
      return `${s.title ? `${s.title} — ` : ''}${s.url || '(已隐藏/脱敏)'}`;
    },
  );

  return h(
    'div',
    {
      class: 'wb-browser-preview',
      style: {
        display: 'flex',
        'flex-direction': 'column',
        height: '100%',
        padding: '10px',
        gap: '8px',
        'box-sizing': 'border-box',
        color: 'var(--text)',
        'font-size': '12px',
      },
    },
    h(
      'div',
      {
        style: {
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '6px',
          'flex-wrap': 'wrap',
        },
      },
      h(
        'div',
        { style: { display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' } },
        () => {
          const s = state();
          if (!s || !s.active) {
            return h('span', { class: 'chip' }, '空闲');
          }
          return [
            h('span', { class: 'chip' }, s.headed ? '有头' : '无头'),
            h('span', { class: 'chip' }, s.isLocalHost ? '本机' : `远程 · ${s.hostId}`),
            h('span', { class: 'chip', title: 'Console 错误数' }, `Console ${s.consoleErrors ?? 0}`),
            h('span', { class: 'chip', title: '业务网络失败数' }, `Net ${s.networkErrors ?? 0}`),
            s.blockedExternalRequests > 0
              ? h('span', { class: 'chip', title: '远程回环策略拦截的外部请求数' }, `拦截 ${s.blockedExternalRequests}`)
              : null,
          ];
        },
      ),
      h(
        'div',
        { style: { display: 'flex', 'align-items': 'center', gap: '4px' } },
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: () => (paused() ? '恢复实时预览（重新申请观看租约）' : '暂停实时预览（立即停止采集）'),
            'aria-label': () => (paused() ? '恢复实时预览' : '暂停实时预览'),
            onClick: () => setPaused(v => !v),
          },
          () => (paused() ? iconSvg('M5 3.5l8 4.5-8 4.5z') : iconSvg('M5 3.5v9M11 3.5v9')),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: '手动刷新状态',
            'aria-label': '手动刷新状态',
            onClick: () => setRefreshTick(v => v + 1),
          },
          iconSvg('M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v3h-3'),
        ),
      ),
    ),
    metaEl,
    h(
      'div',
      {
        class: 'wb-browser-preview-stage',
        style: {
          flex: '1',
          'min-height': '160px',
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'center',
          border: '1px solid var(--border-soft)',
          'border-radius': '8px',
          background: 'var(--bg-panel)',
          overflow: 'hidden',
          padding: '8px',
        },
      },
      placeholderEl,
      imageEl,
    ),
  );
}

wb.registerPanel({
  type: 'plugin-browser-preview',
  title: '浏览器预览',
  component: BrowserPreviewPanel,
});
