/**
 * browser-automation · Pi Agent 扩展入口：
 * - 通过 `workbench:get-host` 衔接工作台会话宿主（hostId / hostOs / isLocalHost / openTunnel /
 *   scrubTextRequired / authorizeAction / onViewerChange / onSessionDispose）；
 * - 注册 12 个细粒度原子工具与 2 个高频复合工具；
 * - 注册 SIGTERM / SIGINT 兜底清理钩子，结合宿主 onSessionDispose 确保浏览器子进程零残留。
 */
import { createBrowserSessionManager } from './lib/session-manager.mjs';
import { createBrowserTools } from './lib/tools.mjs';

export default function browserAutomationExtension(pi) {
  const manager = createBrowserSessionManager();

  function queryHost() {
    let host = null;
    try {
      pi.events.emit('workbench:get-host', value => {
        if (value !== null && typeof value === 'object') host = value;
      });
    } catch {
      // ignore
    }
    return host ?? {};
  }

  const tools = createBrowserTools({ manager, getHost: queryHost });
  for (const tool of tools) {
    pi.registerTool(tool);
  }

  const cleanupOnSignal = () => {
    void manager.closeAll('process-signal');
  };
  process.once('SIGTERM', cleanupOnSignal);
  process.once('SIGINT', cleanupOnSignal);
}
