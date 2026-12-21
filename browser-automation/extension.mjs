/**
 * browser-automation · Pi Agent 扩展入口：
 * - 通过 `workbench:get-host` 衔接工作台会话宿主（hostId / hostOs / isLocalHost / openTunnel /
 *   scrubTextRequired / authorizeAction / onViewerChange / onSessionDispose）；
 * - 注册 12 个细粒度原子工具与 2 个高频复合工具；
 * - 注册 SIGTERM / SIGINT 兜底清理钩子，结合宿主 onSessionDispose 确保浏览器子进程零残留。
 */
import { createBrowserSessionManager } from './lib/session-manager.mjs';
import { createBrowserTools } from './lib/tools.mjs';

const activeManagers = new Set();
let signalHandlersBound = false;

function ensureProcessSignalCleanup() {
  if (signalHandlersBound) return;
  signalHandlersBound = true;
  const cleanupAll = () => {
    for (const mgr of [...activeManagers]) {
      activeManagers.delete(mgr);
      void mgr.closeAll('process-signal');
    }
  };
  process.once('SIGTERM', cleanupAll);
  process.once('SIGINT', cleanupAll);
}

/** 诊断辅助：当前仍有活跃浏览器实例并登记在进程退出兜底表中的管理器数量 */
export function getActiveBrowserManagerCount() {
  return activeManagers.size;
}

export default function browserAutomationExtension(pi) {
  ensureProcessSignalCleanup();

  let manager;
  manager = createBrowserSessionManager({
    onActiveCountChange(count) {
      if (count > 0) {
        activeManagers.add(manager);
      } else {
        activeManagers.delete(manager);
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
      host.onSessionDispose(() => {
        activeManagers.delete(manager);
        return manager.closeAll('session-dispose');
      });
    }
    return host ?? {};
  }

  const tools = createBrowserTools({ manager, getHost: queryHost });
  for (const tool of tools) {
    pi.registerTool(tool);
  }

  if (typeof pi?.on === 'function') {
    pi.on('session_shutdown', () => {
      activeManagers.delete(manager);
      return manager.closeAll('session-shutdown');
    });
  }
}
