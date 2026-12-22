# browser-automation — 跨本机与远程开发的轻量网页自动化插件

零第三方运行时依赖的 AI Workbench 网页自动化插件：

- **控制机原生 CDP 驱动**：自动发现本机 Chrome / Edge / Chromium（默认 `--headless=new`），无需 Playwright 或在无头远程机安装浏览器/桌面；导航到文件下载链接（如 GitHub Release 附件/压缩包）时通过 `Page.navigate.isDownload` 与 `Page.downloadWillBegin/Progress` 识别为下载成功并返回文件与状态，不误报 `net::ERR_ABORTED` 导航失败或业务网络失败；
- **远程开发零干扰回环穿透**：远程会话下自动启动仅监听 `127.0.0.1:0` 的临时代理，经独立 TLS `host-core` `tunnel.v1`（`net.tunnel`）透明访问远端 `localhost` HTTP / WebSocket（Vite HMR）/ SSE，双层拦截非回环 SSRF 请求并标记 `blocked-by-loopback-policy`；
- **12 个原子工具 + 2 个高频复合工具 + 4 个内置 Skill（3 个 SOP + 1 个工具参考）**：所有工具带 `promptSnippet` / `promptGuidelines` 供系统提示词发现；`@eN` 单调递增不复用 ARIA 快照、16 KiB 最终 UTF-8 防爆预算、强制 PII 脱敏（`scrubTextRequired`，fail-closed）、受限会话工件（`0600`、2 MiB/20 MiB/24h）、高风险能力（图片外发 / 任意 JS / 响应正文）独立授权门禁；
- **轻量实时预览面板（`plugin-browser-preview`）**：支持无头/有头通用预览，基于短期观看租约按需启停 CDP Screencast，先写不可变帧文件再原子更新 `state.json`，抽屉隐藏或暂停立即停采。

## 配置项

在 Workbench「设置 → 插件与扩展 → 轻量网页自动化 → 插件配置」中可调整 11 项参数（落盘 `<WB_ROOT>/plugins-config/browser-automation.json`）：

- `headed`（默认 `false`）：在控制机弹出真实浏览器窗口；
- `livePreview`（默认 `false`）：允许预览面板存在活跃观看者时按需采集 JPEG 帧；
- `persistProfile`（默认 `false`）：保留登录态；
- `sharedProfileAcrossProjects`（默认 `false`）：仅在同一宿主内跨项目复用登录态（不跨宿主）；
- `executablePath` / `idleTimeoutSec` / `viewportWidth` / `viewportHeight` / `snapshotMaxBytes` / `previewMaxWidth` / `previewQuality`。

## 会话与进程退出

仅加载扩展或创建 Pi 会话不会注册进程信号监听。首个浏览器就绪后，同一 AI 核心内的所有会话和扩展副本共享一对 `SIGTERM` / `SIGINT` 监听。最后一个浏览器关闭时移除这对监听；收到任一退出信号时也会同时解绑并触发清理。会话正常释放仍走 `onSessionDispose` / `session_shutdown`，不影响其他会话。

若旧版已报 `MaxListenersExceededWarning`，请更新整个插件（包括 `lib/`），重载插件并刷新页面。等运行中的任务结束后重启 AI 核心，清除旧扩展在原进程中留下的监听。无需调整 Node 的监听上限。

## 测试

```bash
node --test browser-automation/test/*.test.mjs
```
