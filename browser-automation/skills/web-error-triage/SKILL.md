---
name: web-error-triage
description: 排查前端白屏、脚本报错与接口异常：收集首个 Console 异常与失败网络请求，区分外部策略拦截并关联源码定位根因。
---

# 前端白屏与接口异常排障流程

当页面出现白屏、组件崩溃、按钮无响应或接口报错时，按以下顺序定位根因：

1. **复现并收集现场**：调用 `browser_smoke_check({ url })` 触发页面加载并获取初始快照与错误计数。
2. **提取首个根因错误**：
   - 调用 `browser_console({ level: "error" })`，优先关注时间最早的异常（后续报错常为级联副产物）；
   - 调用 `browser_network({ failedOnly: true })`，过滤掉 `blocked-by-loopback-policy`，聚焦 4xx/5xx 或连接拒绝的业务接口。
3. **最小化结构化排查**：
   - 使用 `browser_eval({ query: "text" | "visible" | "count", selector })` 核对根挂载容器与关键节点状态；
   - 不要在未经用户明确授权时尝试执行任意页面 JS 或读取敏感响应正文。
4. **回链项目源码并回归验证**：
   - 结合报错堆栈、请求路径与项目代码定位根因并修复；
   - 修复后重新运行 `browser_smoke_check` 确认白屏与对应报错清零，必要时调用 `browser_screenshot` 留存本地工件。
