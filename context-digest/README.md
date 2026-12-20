# context-digest（workbench service 插件）

后台以**锯齿波（Sawtooth）纯水位策略**管理主对话上下文的 workbench 插件。以 `kind: "service"` 接入工作台插件宿主，
声明 `entry: "index.mjs"`，由 daemon 启动后常驻；不依赖主对话模型。

## 行为

- **静默期（占用 < `thresholdPercent`，默认 70%）**：
  - 严格 Append-Only：不写回 `compaction`，也不执行 `context_edit` 折叠，让连续多轮 100% 吃满 Prompt Cache；
  - 若配置了 `summaryModel` 且占用进入预热水位（高水位下方约 12%），仅在后台内存异步预计算旧轮次决策摘要，绝不改写会话历史。
- **复位期（占用 ≥ `thresholdPercent`）**：
  - 一次性把上下文压回 `targetPercent`（默认 28%，约 25%–30%），`keepTurns`（至少 5，默认 10）仅作最大保留轮数上限（不再单独触发压缩），高压下至少保留最后 1 轮：
    1. 原文归档到 `memory/archive/<scene>/<archiveId>.md`；
    2. 若配置了 `summaryModel`：优先命中预热缓存毫秒复用；未命中时经宿主 PII 脱敏（`ctx.pii.scanAsync` / `scan`）后带严格硬超时（`summaryTimeoutMs`，默认 10 秒）调用小模型提炼决策结论；超时或失败自动降级纯本地状态账本；
    3. 复用宿主 `ctx.contextLedger` 生成 5 分区锚定状态账本（目标与约束、权威 Todos、文件/命令账本、关键决策与结论、归档索引），一次性写回 `compaction`；
    4. 同步对保留轮中的旧工具输出执行一次批量 `context_edit` 折叠，压回目标低水位；
    5. 摘要写成 `kind: "summary"` 记忆片段（正文带 `archive: <archiveId>` 指针）；
    6. 写日志（时间 / 操作 / 压缩比 / 折叠工具数 / 详情），宿主状态栏图标悬停可见。
- 同会话单飞、不阻塞对话；写回前再次确认会话空闲。

## 测试

```bash
node --test test/*.test.mjs
```
