/**
 * repo-wiki · Workbench service 插件入口。
 *
 * 通过宿主注入的 ctx.plugin（插件项目作业桥）注册：
 * - queries.status（只读状态/新鲜度检测）
 * - jobs.generate / jobs.apply（后台生成暂存与受控写盘）
 * 模型调用统一走宿主 ctx.complete，出站内容经 ctx.pii fail-closed 扫描；插件不接触 Provider 凭据。
 */
import { createHandlers } from './lib/jobs.mjs';

export function activate(ctx) {
  if (!ctx || !ctx.plugin) {
    throw new Error('宿主未提供插件项目作业桥（需要包含 plugin-project 的 Workbench 版本）');
  }
  const services = {
    complete: ctx.complete,
    pii: ctx.pii,
    logger: ctx.logger,
  };
  const handlers = createHandlers(services);
  ctx.plugin.register(handlers);
  return {
    dispose() {
      // 作业中止与处理器注销由宿主 service loader 调用 ctx.plugin.dispose() 统一处理；
      // 插件自身不需要额外清理（模型调用随 signal 中止）。
    },
  };
}
