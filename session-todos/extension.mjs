/**
 * session-todos · Pi Agent 扩展入口
 *
 * 能力：
 * 1. 注册 `todo_write` 工具：创建/逐步更新当前会话强绑定的待办列表（<WB_ROOT>/sessions/<sessionId>/todos.json）
 * 2. 订阅 `context` 事件：每轮推理前动态锚定注入当前待办（独立于上下文压缩、不污染历史转录、走宿主 PII 脱敏）
 * 3. 订阅 `agent_end` 事件：记录轮次结束时是否遗留悬空的 `in_progress` 任务，供下一轮温和提醒
 */
import { formatTodoContextBlock, formatTodoToolSummary } from './lib/prompt.mjs';
import { isValidSessionId, readSessionTodos, writeSessionTodos } from './lib/store.mjs';

const TODO_WRITE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['todos'],
  properties: {
    todos: {
      type: 'array',
      description: '完整的当前会话待办事项列表（按执行顺序排列，传空数组表示清空）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['content', 'status'],
        properties: {
          id: {
            type: 'string',
            description: '可选短标识（如 t1、t2）；省略时自动分配',
          },
          content: {
            type: 'string',
            description: '清晰、可验证的任务描述（祈使句）',
          },
          activeForm: {
            type: 'string',
            description: '可选：该任务进行中时显示在收起顶栏的简短描述（如「正在核对测试失败原因」）',
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed'],
            description: '任务状态：pending（待办）、in_progress（进行中，同一时间最多 1 项）、completed（已完成）',
          },
          note: {
            type: 'string',
            description: '可选：简短进展结论或阻塞说明',
          },
        },
      },
    },
  },
};

export default function sessionTodosExtension(pi) {
  /** 记录上一轮结束时仍存在悬空 in_progress 任务的会话，下一轮注入时温和提醒 */
  const danglingSessions = new Set();

  function queryHost() {
    let host = null;
    try {
      pi.events.emit('workbench:get-host', (value) => {
        if (value !== null && typeof value === 'object') host = value;
      });
    } catch {
      // ignore
    }
    return host;
  }

  function resolveDataDir(host) {
    if (typeof host?.dataDir === 'string' && host.dataDir.trim() !== '') return host.dataDir.trim();
    const envRoot = process.env.WB_DATA_ROOT || process.env.WB_ROOT;
    return typeof envRoot === 'string' && envRoot.trim() !== '' ? envRoot.trim() : null;
  }

  function resolveSessionId(ctx, host) {
    const fromCtx = typeof ctx?.sessionManager?.getSessionId === 'function' ? ctx.sessionManager.getSessionId() : '';
    if (isValidSessionId(fromCtx)) return fromCtx;
    const fromHost = typeof host?.getSessionId === 'function' ? host.getSessionId() : '';
    if (isValidSessionId(fromHost)) return fromHost;
    return null;
  }

  pi.registerTool({
    name: 'todo_write',
    label: '更新会话待办',
    description:
      '创建或全量更新与当前会话强绑定的待办事项列表（TODOS），用于规划多步骤开发并持续追踪进度，避免长对话或上下文压缩后遗忘目标。' +
      '每次传入完整待办列表；开始某一步前将其标为 in_progress（同一时间只聚焦 1 项），验证完成后立即标为 completed 并推进下一项。',
    promptSnippet:
      'Plan and step-by-step update the session-bound TODO checklist for multi-step coding tasks to prevent forgetting goals',
    promptGuidelines: [
      '面对多步骤开发、功能实现、重构或复杂排查时，先调用 todo_write 拆解清晰可验证的待办清单；简单问答或单步查询无需创建待办。',
      '严格按待办逐步推进：同一时刻仅保留 1 项 in_progress，完成并验证通过后立即调用 todo_write 标为 completed，再开始下一项；禁止跳过验证或在结尾一次性全部勾选。',
      '若上下文出现【当前会话待办】，必须以该清单为权威进度继续推进，确保所有任务与验收项落完。',
      '收尾硬约束：输出最终答复前必须核对待办状态并实际调用 todo_write；已执行且验证通过的任务必须标为 completed，未完成任务保留 pending/in_progress 并说明原因。禁止仅在思考或正文里声称“已标记完成”而不调用 todo_write，禁止带着仍为 in_progress 的已完成任务直接结束本轮。',
    ],
    parameters: TODO_WRITE_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const host = queryHost();
      const dataDir = resolveDataDir(host);
      const sessionId = resolveSessionId(ctx, host);
      if (dataDir === null || sessionId === null) {
        return {
          content: [{ type: 'text', text: '无法写入会话待办：未获取到有效的工作台数据目录或会话 ID。' }],
          isError: true,
        };
      }

      const rawTodos = Array.isArray(params?.todos) ? params.todos : [];
      const { state, warnings } = writeSessionTodos(dataDir, sessionId, rawTodos);
      danglingSessions.delete(sessionId);

      // 实时通知宿主推送 ChatEvent.todos 到前端悬浮卡片
      try {
        pi.events.emit('workbench:todos-updated', state);
      } catch {
        // ignore
      }

      return {
        content: [{ type: 'text', text: formatTodoToolSummary(state, warnings) }],
        details: {
          kind: 'workbench:session-todos',
          state,
        },
      };
    },
  });

  // 每轮出站前把当前会话待办锚定注入模型可见上下文（不落盘转录，免疫上下文压缩）
  pi.on('context', async ({ messages }, ctx) => {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const host = queryHost();
    const dataDir = resolveDataDir(host);
    const sessionId = resolveSessionId(ctx, host);
    if (dataDir === null || sessionId === null) return;

    const state = readSessionTodos(dataDir, sessionId);
    if (state === null || state.items.length === 0) return;

    const rawBlock = formatTodoContextBlock(state, {
      danglingInProgress: danglingSessions.has(sessionId),
    });
    if (rawBlock === null || rawBlock === '') return;

    const safeBlock =
      typeof host?.scrubText === 'function' ? await host.scrubText(rawBlock) : rawBlock;
    if (typeof safeBlock !== 'string' || safeBlock === '') return;
    if (typeof host?.observeText === 'function') host.observeText(safeBlock);

    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex === -1) return;

    const user = messages[lastUserIndex];
    const nextContent =
      typeof user.content === 'string'
        ? `${safeBlock}\n\n${user.content}`
        : Array.isArray(user.content)
          ? [{ type: 'text', text: `${safeBlock}\n\n` }, ...user.content]
          : user.content;

    const nextMessages = messages.slice();
    nextMessages[lastUserIndex] = { ...user, content: nextContent };
    return { messages: nextMessages };
  });

  // 记录轮次收尾时是否仍有悬空的 in_progress 项，下一轮温和提醒
  pi.on('agent_end', (event, ctx) => {
    if (event?.willRetry === true) return;
    const host = queryHost();
    const dataDir = resolveDataDir(host);
    const sessionId = resolveSessionId(ctx, host);
    if (dataDir === null || sessionId === null) return;
    const state = readSessionTodos(dataDir, sessionId);
    if (state !== null && state.items.some((item) => item.status === 'in_progress')) {
      danglingSessions.add(sessionId);
    } else {
      danglingSessions.delete(sessionId);
    }
  });
}
