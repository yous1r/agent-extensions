# context-digest（workbench service 插件）

后台把主对话的历史上下文精简为摘要的 workbench 插件。以 `kind: "service"` 接入工作台插件宿主，
声明 `entry: "index.mjs"`，由 daemon 启动后常驻；不依赖主对话模型。

## 行为

- 主对话一轮结束且上下文占用 ≥ 阈值（默认 50%）才动作；仅主对话（会话池里的会话）。
- 保留最近 `keepTurns`（至少 5，默认 10）轮原文，把更早的历史交给摘要器：
  1. 先经宿主 PII 脱敏（`ctx.pii.scan`），再交给单独配置的小模型（`summaryModel`）总结；失败按 `maxRetries` 重试；
  2. 小模型失败 / 未配置 → 确定性抽取摘要兜底（不依赖模型）；
  3. 摘要写进引擎会话（compaction 条目），后续所有轮生效；
  4. 保留轮里除最近 2 轮外的旧工具输出按条目用 `context_edit` 折叠成短占位（只影响模型上下文投影，不改原始转录/界面）；高压下若最近 2 轮的工具输出本身仍超过窗口硬上限，会从最旧的受保护工具输出继续折叠，直到压回 60% 窗口；
  5. 原始消息归档到 `memory/archive/<scene>/<archiveId>.md`，摘要写成 `kind: "summary"` 记忆片段（正文带 `archive: <archiveId>` 指针）；
  6. 写日志（时间 / 操作 / 压缩比 / 折叠工具数 / 详情），宿主状态栏图标悬停可见，支持一键复制完整详情。
- 同会话单飞、不阻塞对话；写回前再次确认会话空闲。

## 目录

- `index.mjs`：`activate(ctx)`，订阅 `sessions.onTurnComplete`
- `lib/cut.mjs`：按 keepTurns 切分「待摘要 / 保留」
- `lib/serialize.mjs`：序列化待摘要消息（丢弃工具输出正文，保留工具报错首行）+ 小模型提示词
- `lib/extractive.mjs`：确定性抽取摘要（约束 / 需求 / 设计方向 / 文件 / 待办）
- `lib/archive.mjs`：原文归档 Markdown
- `lib/tokens.mjs`：token 估算与压缩比
- `test/context-digest.test.mjs`：`node --test`

## 接入方式

仓库 `D:\workbench-plugins\context-digest` 通过目录联接（junction）挂到工作台数据根的插件目录：

```
D:\workbench\.wb-data\plugins\context-digest  →  D:\workbench-plugins\context-digest
```

重新建立联接（Windows，无需管理员）：

```powershell
cmd /c mklink /J "D:\workbench\.wb-data\plugins\context-digest" "D:\workbench-plugins\context-digest"
```

## 测试

```bash
node --test test/*.test.mjs
```
