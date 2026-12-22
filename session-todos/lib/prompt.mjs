/**
 * 待办上下文锚定注入 & 工具回执渲染（缓解长对话/压缩后的模型失忆）。
 */

export const MAX_INJECT_BYTES = 2048;

function byteLen(str) {
  return Buffer.byteLength(str, 'utf8');
}

export function summarizeCounts(items) {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const item of items) {
    if (item.status === 'completed') completed += 1;
    else if (item.status === 'in_progress') inProgress += 1;
    else pending += 1;
  }
  return { total: items.length, completed, inProgress, pending };
}

function formatLine(item) {
  const marker = item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[>]' : '[ ]';
  const suffix = item.status === 'in_progress' ? ' (进行中)' : '';
  const note = item.note ? ` — ${item.note}` : '';
  return `- ${marker} ${item.id}: ${item.content}${suffix}${note}`;
}

/**
 * 生成每轮注入模型可见上下文的待办锚定块（不写入历史转录）。
 * - 全部完成时退潮为 1 行极简提示，避免旧计划干扰新话题
 * - 超出字节预算时优先保留进行中与待办项，折叠已完成项
 */
export function formatTodoContextBlock(state, opts = {}) {
  if (!state || !Array.isArray(state.items) || state.items.length === 0) return null;
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 256 ? opts.maxBytes : MAX_INJECT_BYTES;
  const counts = summarizeCounts(state.items);

  if (counts.completed === counts.total) {
    return `【当前会话待办】上一阶段的 ${counts.total} 项任务已全部完成；若本轮开启新的多步骤开发任务，请调用 todo_write 重新规划并覆盖待办列表。`;
  }

  const headLines = [
    '【当前会话待办（系统实时同步；状态变化立即调用 todo_write，输出最终答复前必须调用 todo_write 完成收尾更新）】',
    `进度：已完成 ${counts.completed} / 共 ${counts.total}（进行中 ${counts.inProgress}，待办 ${counts.pending}）`,
  ];
  if (opts.danglingInProgress === true && counts.inProgress > 0) {
    headLines.push(
      '⚠ 上一轮结束时仍有任务处于「进行中」：若本轮确认完成必须立即调用 todo_write 标为 completed 后再答复，禁止只口头声称完成。',
    );
  }

  const fullBody = [...headLines, ...state.items.map(formatLine)].join('\n');
  if (byteLen(fullBody) <= maxBytes) return fullBody;

  // 超预算：优先保留未完成项（in_progress + pending），已完成项压成计数行
  const unfinished = state.items.filter((item) => item.status !== 'completed');
  const lines = [...headLines];
  if (counts.completed > 0) {
    lines.push(`- [x] （已省略 ${counts.completed} 条已完成任务）`);
  }
  let omitted = 0;
  for (const item of unfinished) {
    const candidate = formatLine(item);
    const next = [...lines, candidate].join('\n');
    if (byteLen(next) + 48 > maxBytes) {
      omitted += 1;
      continue;
    }
    lines.push(candidate);
  }
  if (omitted > 0) {
    lines.push(`- [ ] （另有 ${omitted} 条待办因长度预算已省略）`);
  }
  return lines.join('\n');
}

/** `todo_write` 工具返回值：向模型回显当前进度与下一步聚焦项 */
export function formatTodoToolSummary(state, warnings = []) {
  const counts = summarizeCounts(state.items);
  if (counts.total === 0) {
    return '已清空当前会话待办列表。';
  }
  const active = state.items.find((item) => item.status === 'in_progress');
  const nextPending = state.items.find((item) => item.status === 'pending');

  const lines = [`待办已更新（rev ${state.revision}）：已完成 ${counts.completed} / 共 ${counts.total}`];
  if (counts.completed === counts.total) {
    lines.push('全部任务已完成。');
  } else {
    if (active) lines.push(`当前进行中：[${active.id}] ${active.content}`);
    if (nextPending) lines.push(`下一项待办：[${nextPending.id}] ${nextPending.content}`);
  }
  for (const w of warnings) lines.push(`注意：${w}`);
  return lines.join('\n');
}
