---
name: web-smoke-check
description: 对本机或远程回环 Web 服务执行标准冒烟巡检：验证页面可达、白屏、Console/Network 报错与关键交互结构。
---

# Web 页面冒烟巡检流程

当需要验证前端页面或全栈 Web 服务是否可正常渲染和交互时，按以下顺序执行：

1. **确认目标地址**：优先使用用户或项目配置中的本地/远端回环地址（如 `http://localhost:5173`）。远程会话仅支持目标机回环地址，不要尝试访问外部域名。
2. **执行一键冒烟**：调用 `browser_smoke_check({ url, waitUntil: "networkidle" })`。
   - 优先使用该复合工具代替多轮零散调用；
   - 如需留证截图，传 `captureScreenshot: true`（默认存为受限会话工件）。
3. **核对巡检结果**：
   - 检查是否疑似白屏；
   - 区分业务接口失败与 `blocked-by-loopback-policy`（远程离线策略对外部 CDN 的正常拦截，不视为远端业务故障）；
   - 若存在 Console error 或业务网络失败，再按需调用 `browser_console({ level: "error" })` 或 `browser_network({ failedOnly: true })` 查看详情。
4. **验证关键入口**：必要时使用快照中的 `@eN` 引用执行 1~2 步只读导航或查询确认核心视图可用。
5. **汇报与收尾**：给出结构化结论（URL、加载耗时、白屏判定、错误摘要与建议修复点）；任务完成后如不再需要浏览器，调用 `browser_close` 释放资源。
