/** 序列化待摘要消息 + 小模型提示词。 */
const MAX_USER_CHARS = 4000;
const MAX_ASSISTANT_CHARS = 2000;
const MAX_ERROR_CHARS = 600;

export function truncate(text, max) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export const SYSTEM_PROMPT = [
  '你是对话压缩器。把给定的对话历史压缩成结构化中文摘要（Markdown）。',
  '必须保留：用户的约束条件、需求、设计方向与关键结论；涉及的文件路径与命令；未完成事项与下一步。',
  '可以丢弃：工具输出正文（绝大多数无价值）、重复内容、寒暄与过程性细节。',
  '占位符（双大括号包裹的 KIND_xxxxxxxx 形式）必须原样保留，不要改写、不要在中间插入空格。',
  '只输出摘要本身，不要续写对话，不要提问。',
].join('\n');

export function serializeForSummary(entries) {
  const lines = [];
  for (const e of entries) {
    if (!e || typeof e.text !== 'string') continue;
    const t = e.text.trim();
    if (e.role === 'user') {
      if (t) lines.push(`[用户]\n${truncate(t, MAX_USER_CHARS)}`);
    } else if (e.role === 'assistant') {
      if (t) lines.push(`[助手]\n${truncate(t, MAX_ASSISTANT_CHARS)}`);
    } else if (e.role === 'toolResult') {
      // 工具输出正文丢弃；只保留报错首行
      if (e.isError === true && t) {
        const first = t.split(/\r?\n/)[0] ?? '';
        lines.push(`[工具错误 ${e.toolName ?? ''}] ${truncate(first, MAX_ERROR_CHARS)}`);
      }
    } else if (e.role === 'compaction') {
      if (t) lines.push(`[已有摘要]\n${t}`);
    }
  }
  return lines.join('\n\n');
}

export function buildModelPrompt(serialized) {
  return [
    '请把下面这段对话历史压缩成结构化摘要（Markdown）：',
    '必须保留：约束条件、需求、设计方向与关键结论、涉及文件/命令、未完成事项。',
    '可丢弃：工具输出正文、重复内容、寒暄与过程细节。',
    '只输出摘要本身，不要续写对话。',
    '',
    serialized,
  ].join('\n');
}
