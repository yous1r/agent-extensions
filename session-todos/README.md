# session-todos（workbench 会话待办插件）

与会话强绑定的待办事项（TODOS）插件：指导多步骤功能开发、逐步更新进度，并在每轮推理前动态锚定注入上下文，缓解长对话与上下文压缩带来的模型失忆。

## 核心特性

1. **会话强绑定持久化**：落盘至 `<WB_ROOT>/sessions/<sessionId>/todos.json`（原子写 + 单调递增 `revision`），随会话切换、刷新重连、归档、删除、分支（fork）完整联动。
2. **工具驱动逐步推进**：向模型注册 `todo_write` 工具，执行单点聚焦约束（同一时刻仅 1 项 `in_progress`）并返回进度回执。
3. **每轮上下文防失忆锚定**：通过 Pi `context` 钩子动态注入当前待办（≤ 2KB 预算、不写入历史转录、走宿主 PII 脱敏），在 `context-digest` 或 Pi 自动压缩后依然保持目标清晰；全部完成后自动退潮为极简提示。
4. **对话区悬浮折叠展示**：通过 `contributes.chatOverlays` 挂载到对话内容主体底部之上、输入框上方（插件 API v2 · SolidJS，使用 `window.workbench.h` / `window.workbench.solid`，复用全局 `CollapsibleOverlayCard` 原语），默认收起（仅显示汇总标题栏，避免占用对话区），支持点击/键盘展开/收起并记忆会话偏好、完成态删除线与实时同步。

## 目录结构

- `manifest.json`：插件清单（声明 `agentExtension` 与 `chatOverlays`）
- `extension.mjs`：Pi 扩展入口（`todo_write` 工具 + `context` 锚定注入 + `agent_end` 悬空提醒）
- `lib/store.mjs`：会话待办原子读写与规范化校验
- `lib/prompt.mjs`：上下文锚定块与工具回执格式化
- `overlay.js`：前端悬浮待办组件（SolidJS 组件，插件 API v2）
- `test/session-todos.test.mjs`：`node:test` 单元测试

## 接入方式

通过 Windows 目录联接（junction）挂到工作台插件目录：

```powershell
cmd /c mklink /J "D:\workbench\.wb-data\plugins\session-todos" "D:\workbench-plugins\session-todos"
```

## 测试

```bash
node --test test/*.test.mjs
```
