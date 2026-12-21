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
 * - 实例切换作废旧租约并清屏重申；切会话、隐藏、暂停或卸载立即停止轮询、取消在途请求、
 *   释放租约与 Blob URL；
 * - 操作按钮全采用纯 SVG 图标 + title / aria-label（无文字按钮）。
 */
const wb = window.workbench;
if (!wb || wb.pluginApiVersion !== 2) {
  throw new Error('browser-automation 预览面板需要 Workbench Plugin API v2');
}

const { createEffect, createSignal, onCleanup, onSettled } = wb.solid;
const { h } = wb;

const PLUGIN_ID = 'browser-automation';
const POLL_MS = 700;
const RENEW_MS = 2000;

function iconSvg(pathD) {
  return h('svg', {
    width: '14',
    height: '14',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.4',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }, h('path', { d: pathD }));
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

  function setFrameBlob(blob, key) {
    const nextUrl = blob ? URL.createObjectURL(blob) : null;
    const prev = currentObjectUrl;
    currentObjectUrl = nextUrl;
    renderedKey = key || '';
    setFrameUrl(nextUrl);
    if (prev) URL.revokeObjectURL(prev);
  }

  function clearDisplay() {
    setState(null);
    setErrorText('');
    setFrameBlob(null, '');
  }

  onSettled(() => {
    const onVis = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      setFrameBlob(null, '');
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
      let pollSeq = 0;
      let inFlightAbort = null;
      let pollTimer = null;
      let renewTimer = null;

      const base = `/api/plugin-state/${PLUGIN_ID}/sessions/${encodeURIComponent(sessionId)}`;

      const releaseLease = () => {
        const id = leaseId;
        leaseId = null;
        leaseInstanceId = null;
        if (!id) return;
        void wb.api(`${base}/viewers/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      };

      if (!visible) {
        return;
      }

      const acquireLease = async instanceId => {
        try {
          const res = await wb.api(`${base}/viewers`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(instanceId ? { instanceId } : {}),
          });
          if (disposed) {
            if (res?.leaseId) {
              void wb.api(`${base}/viewers/${encodeURIComponent(res.leaseId)}`, { method: 'DELETE' }).catch(() => {});
            }
            return;
          }
          leaseId = res?.leaseId || null;
          leaseInstanceId = instanceId || null;
        } catch {
          // 忽略租约暂时不可用
        }
      };

      const renewLease = async () => {
        if (disposed) return;
        if (!leaseId) {
          await acquireLease(leaseInstanceId);
          return;
        }
        try {
          await wb.api(`${base}/viewers/${encodeURIComponent(leaseId)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(leaseInstanceId ? { instanceId: leaseInstanceId } : {}),
          });
        } catch {
          leaseId = null;
          await acquireLease(leaseInstanceId);
        }
      };

      const pollOnce = async () => {
        if (disposed) return;
        const seq = ++pollSeq;
        if (inFlightAbort) inFlightAbort.abort();
        const ac = new AbortController();
        inFlightAbort = ac;

        try {
          const snap = await wb.api(`${base}/state.json`, { signal: ac.signal });
          if (disposed || seq !== pollSeq) return;
          if (!snap || snap.sessionId !== sessionId) return;

          // 实例切换：作废旧租约、清屏并按新实例重新申请租约
          if (leaseInstanceId && snap.instanceId && leaseInstanceId !== snap.instanceId) {
            releaseLease();
            setFrameBlob(null, '');
            void acquireLease(snap.instanceId);
          } else if (!leaseInstanceId && snap.instanceId) {
            leaseInstanceId = snap.instanceId;
          }

          setErrorText('');
          const frameFile = typeof snap.frameFile === 'string' ? snap.frameFile : '';
          const frameKey = `${snap.instanceId || ''}:${snap.frameSeq || 0}:${frameFile}`;
          if (snap.active && snap.livePreview && frameFile && frameKey !== renderedKey) {
            if (!/^[a-zA-Z0-9._-]+$/.test(frameFile)) {
              setState(snap);
              return;
            }
            const blob = await wb.apiBlob(`${base}/${encodeURIComponent(frameFile)}`, { signal: ac.signal });
            if (disposed || seq !== pollSeq) return;
            setFrameBlob(blob, frameKey);
            setState(snap);
          } else {
            if (!snap.active || !snap.livePreview) {
              setFrameBlob(null, '');
            }
            setState(snap);
          }
        } catch (err) {
          if (disposed || seq !== pollSeq || ac.signal.aborted) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('HTTP 404')) {
            // 会话尚未启动浏览器或帧已回收：显示空闲态
            setState(null);
            setFrameBlob(null, '');
            setErrorText('');
          } else {
            setErrorText(msg);
          }
        }
      };

      void acquireLease(null).then(() => pollOnce());
      pollTimer = window.setInterval(() => void pollOnce(), POLL_MS);
      renewTimer = window.setInterval(() => void renewLease(), RENEW_MS);

      onCleanup(() => {
        disposed = true;
        pollSeq += 1;
        if (pollTimer) clearInterval(pollTimer);
        if (renewTimer) clearInterval(renewTimer);
        if (inFlightAbort) inFlightAbort.abort();
        releaseLease();
      });
    },
  );

  // 切会话立即清空旧画面
  createEffect(
    () => props.tab?.sessionId || '',
    () => {
      clearDisplay();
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
    // 顶部栏：模式/宿主徽标 + 暂停/恢复与手动刷新纯图标按钮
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
    // URL 与标题栏
    () => {
      const s = state();
      if (!s || !s.active) return null;
      return h(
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
          title: `${s.title || ''} ${s.url || ''}`,
        },
        `${s.title ? `${s.title} — ` : ''}${s.url || '(已隐藏/脱敏)'}`,
      );
    },
    // 主画面区
    h(
      'div',
      {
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
      () => {
        if (!props.tab?.sessionId) {
          return h('div', { style: { color: 'var(--text-dim)', 'text-align': 'center' } }, '请先发起会话后再查看浏览器实时预览');
        }
        if (paused()) {
          return h('div', { style: { color: 'var(--text-dim)', 'text-align': 'center' } }, '实时预览已暂停（后端已停止推帧），点击上方播放图标恢复');
        }
        if (errorText()) {
          return h('div', { style: { color: 'var(--danger)', 'text-align': 'center' } }, errorText());
        }
        const s = state();
        if (!s || !s.active) {
          return h('div', { style: { color: 'var(--text-dim)', 'text-align': 'center', 'line-height': '1.6' } }, '当前会话尚未启动浏览器。当 AI 调用 browser_navigate / browser_smoke_check 时画面将自动出现。');
        }
        if (!s.livePreview) {
          return h(
            'div',
            { style: { color: 'var(--text-dim)', 'text-align': 'center', 'line-height': '1.6' } },
            '轻量实时预览已关闭。可在「设置 → 插件与扩展 → 网页自动化 → 插件配置」中开启 livePreview。',
          );
        }
        const url = frameUrl();
        if (!url) {
          return h('div', { style: { color: 'var(--text-dim)' } }, '等待首帧画面…');
        }
        return h('img', {
          src: url,
          alt: '浏览器实时预览帧',
          style: {
            'max-width': '100%',
            'max-height': '100%',
            'object-fit': 'contain',
            'border-radius': '4px',
          },
        });
      },
    ),
  );
}

wb.registerPanel({
  type: 'plugin-browser-preview',
  title: '浏览器预览',
  component: BrowserPreviewPanel,
});
