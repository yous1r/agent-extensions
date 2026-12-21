/**
 * browser-automation · Pi Agent 扩展入口：
 * - 通过 `workbench:get-host` 衔接工作台会话宿主（hostId / hostOs / isLocalHost / openTunnel /
 *   scrubTextRequired / authorizeAction / onViewerChange / onSessionDispose）；
 * - 注册 12 个细粒度原子工具与 2 个高频复合工具；
 * - 仅活跃浏览器共享一对 SIGTERM / SIGINT 兜底钩子，常规释放由宿主和 Pi 会话驱动。
 */
import { createBrowserSessionManager } from './lib/session-manager.mjs';
import { createBrowserTools } from './lib/tools.mjs';

// Pi 可重新求值扩展模块，模块级布尔值无法跨副本去重。仅在有活跃实例时让 process 持有注册表。
const SIGNAL_REGISTRY = Symbol.for('workbench.browser-automation.signal-cleanup.v1');

function bindSignalCleanup() {
  const managers = new Set();

  function unbind() {
    process.off('SIGTERM', cleanupAll);
    process.off('SIGINT', cleanupAll);
    delete process[SIGNAL_REGISTRY];
  }

  function cleanupAll() {
    // once 只会移除触发的那个信号；先同时摘掉另一侧，再异步关闭这一批实例。
    unbind();
    for (const manager of managers) void manager.closeAll('process-signal');
  }

  process.once('SIGTERM', cleanupAll);
  process.once('SIGINT', cleanupAll);
  return { managers, unbind };
}

/** 诊断辅助：当前仍有活跃浏览器实例并登记在进程退出兜底表中的管理器数量 */
export function getActiveBrowserManagerCount() {
  return process[SIGNAL_REGISTRY]?.managers.size ?? 0;
}

export default function browserAutomationExtension(pi) {
  const manager = createBrowserSessionManager({
    onActiveCountChange(count) {
      if (count > 0) {
        const registry = process[SIGNAL_REGISTRY] ??= bindSignalCleanup();
        registry.managers.add(manager);
      } else {
        const registry = process[SIGNAL_REGISTRY];
        if (registry?.managers.delete(manager) && registry.managers.size === 0) registry.unbind();
      }
    },
  });

  let disposeHookBound = false;
  function queryHost() {
    let host = null;
    try {
      pi.events.emit('workbench:get-host', value => {
        if (value !== null && typeof value === 'object') host = value;
      });
    } catch {
      // ignore
    }
    if (!disposeHookBound && typeof host?.onSessionDispose === 'function') {
      disposeHookBound = true;
      host.onSessionDispose(() => manager.closeAll('session-dispose'));
    }
    return host ?? {};
  }

  const tools = createBrowserTools({ manager, getHost: queryHost });
  for (const tool of tools) {
    pi.registerTool(tool);
  }

  if (typeof pi?.on === 'function') {
    pi.on('session_shutdown', () => manager.closeAll('session-shutdown'));
  }
}
