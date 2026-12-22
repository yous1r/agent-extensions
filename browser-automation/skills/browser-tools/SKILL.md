---
name: browser-tools
description: browser-automation 14 个浏览器工具的完整调用参考：参数、@eN 快照引用规则、复合流程优先级、独立授权门禁与 16 KiB/PII 输出约束。
---

# 浏览器自动化工具参考（browser-automation）

本插件在会话中提供 **12 个原子工具 + 2 个高频复合工具**。首次调用任意 `browser_*` 工具时会按需启动控制机浏览器（默认无头 Chrome/Edge），无需提前手动启动。

## 何时用哪个

| 目标 | 优先工具 |
|---|---|
| 页面冒烟巡检（打开 + 判稳 + 白屏 + 异常汇总 + 快照） | `browser_smoke_check` |
| 多字段表单填写并提交 | `browser_fill_and_submit` |
| 打开/跳转页面 | `browser_navigate` |
| 获取可点击/可填写的 `@eN` 引用 | `browser_snapshot` |
| 单步点击、填写、按键、等待 | `browser_click` / `browser_fill` / `browser_press` / `browser_wait` |
| 查看 Console / Network 异常 | `browser_console` / `browser_network` |
| 只读结构化查询 | `browser_eval`（默认 `mode: "structured"`） |
| 截图留证 | `browser_screenshot` |
| 多标签页管理 | `browser_tabs` |
| 释放浏览器、代理、隧道与临时 Profile | `browser_close` |

三个流程型 Skill 可配合使用：`web-smoke-check`（冒烟巡检 SOP）、`web-form-regression`（表单交互回归 SOP）、`web-error-triage`（白屏与接口异常排障 SOP）。

## 通用规则

1. **先快照后操作**：`browser_snapshot` 返回 `@eN` 短引用（会话内单调递增、不复用）。页面跳转、切换标签或重新快照后旧引用立即失效，必须重新调用 `browser_snapshot`，不要猜编号。
2. **结果不确定不重试**：点击/填写/提交期间若取消或超时，结果可能已发生；先用 `browser_snapshot`、`browser_network` 或 `browser_eval`（结构化查询）核验，绝不自动重复提交。
3. **地址边界**：远程会话仅允许访问目标机回环地址（`localhost` / `127.0.0.1` / `::1`）；外部请求会被拦截并归类为 `blocked-by-loopback-policy`，不视为业务故障。
4. **独立授权门禁**：任意 JS（`browser_eval` 的 `mode:"expression"`）、响应正文（`browser_network.responseBodyForRequestId`）、图片外发（`browser_screenshot.includeImage:true`）默认拒绝，必须获得当前会话的独立用户授权。
5. **输出与脱敏**：所有工具文本输出强制经过 `scrubTextRequired`（fail-closed），单次总文本严格 ≤ 16 KiB；`browser_snapshot` 额外受配置 `snapshotMaxBytes`（默认 12 KiB）约束；超长日志/截图保存为受限会话工件，不直接外发原文。
6. **资源回收**：任务结束或长时间不再使用时调用 `browser_close`；空闲超过 `idleTimeoutSec`（默认 300s）也会自动回收。

## 工具速查

### 复合工具

#### `browser_smoke_check`
一键完成：打开 URL → 等待稳定（排除 WS/SSE）→ 白屏检测 → 汇总 Console/Network 异常 → 输出 `@eN` 快照。

- 参数：`url`（必填）、`waitUntil`（`load | domcontentloaded | networkidle`，默认 `networkidle`）、`timeoutMs`（默认 15000）、`captureScreenshot`（默认 false，保存受限本地工件）。
- 示例：`browser_smoke_check({ url: "http://localhost:5173", waitUntil: "networkidle" })`

#### `browser_fill_and_submit`
按字段列表批量填写表单，可选提交并等待稳定，返回最新 URL、新增异常与精简快照。

- 参数：`fields`（必填数组，每项 `{ ref?, selector?, value }`）、`submitRef` / `submitSelector`、`waitAfterMs`（默认 300）。
- 示例：`browser_fill_and_submit({ fields: [{ ref: "@e2", value: "alice" }], submitRef: "@e4" })`

### 原子工具

#### `browser_navigate`
打开或跳转 URL；首次调用自动启动会话浏览器。远程会话仅放行目标机回环地址。URL 触发文件下载（如 release 附件/压缩包）时返回下载文件与状态而非 `net::ERR_ABORTED` 导航失败，当前页面保持不变。

- 参数：`url`（必填）、`waitUntil`（`load | domcontentloaded | networkidle`，默认 `load`）、`viewportWidth`（320..3840）、`viewportHeight`（240..2160）、`timeoutMs`（默认 15000）。

#### `browser_snapshot`
捕获当前页精简交互 ARIA 树，并分配新的 `@eN` 引用；点击/填写前必须先调用。

- 参数：`maxBytes`（可选 2048..32768，仍受 16 KiB 总上限约束）。

#### `browser_click`
按 `@eN` 引用或 CSS 选择器点击元素。

- 参数：`ref`（如 `"@e1"`）或 `selector`（二选一）。

#### `browser_fill`
清空并填写输入框（触发 `input/change` 兼容受控组件），可选按 Enter 提交。

- 参数：`ref` 或 `selector`、`value`（必填）、`submit`（默认 false）。

#### `browser_press`
向当前焦点或指定元素发送按键/组合键（如 `Enter`、`Escape`、`Tab`、`Control+a`）。

- 参数：`key`（必填）、`ref` 或 `selector`（可选，先聚焦目标）。

#### `browser_wait`
等待文本出现/消失、选择器可见、URL 包含子串或固定毫秒数（带总超时）。

- 参数：`text`、`textGone`、`selector`、`urlIncludes`、`ms`（固定等待 ≤ 10000）、`timeoutMs`（默认 8000，上限 30000）。

#### `browser_console`
查询最近收集的 Console 日志（最多 200 条），支持按级别筛选；超长内容脱敏后落盘为工件。

- 参数：`level`（`all | error | warn | log | info`，默认 `all`）、`limit`（默认 50，最大 200）。

#### `browser_network`
查询最近网络请求（默认不采集响应正文与 Cookie/Authorization）；失败请求与 `blocked-by-loopback-policy` 可区分。

- 参数：`failedOnly`、`filter`（URL 子串）、`limit`（默认 50，最大 200）、`responseBodyForRequestId`（需独立用户授权，文本 ≤ 64 KiB）。

#### `browser_screenshot`
截取视口或全页图片，保存为受限会话工件（`0600`，大小与期限受控）。

- 参数：`fullPage`、`format`（`jpeg | png`，默认 jpeg）、`quality`（20..90，默认 70）、`includeImage`（默认 false；true 需独立用户授权才随结果附带图片）。

#### `browser_eval`
默认执行预定义结构化查询；`mode:"expression"` 执行任意 JS 需独立用户授权。

- 参数：`query`（`title | url | text | count | visible | attributes`，默认 `text`）、`selector`、`mode`（`structured | expression`）、`expression`、`timeoutMs`（默认 5000，上限 10000）。
- 示例：`browser_eval({ query: "count", selector: "button[type=submit]" })`

#### `browser_tabs`
列出、新建、切换或关闭当前浏览器实例的标签页。

- 参数：`action`（`list | new | switch | close`，默认 `list`）、`targetId`、`url`。

#### `browser_close`
关闭当前会话浏览器实例并释放本地代理、隧道、临时 Profile 与预览目录。

- 参数：无。
