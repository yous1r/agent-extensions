/** 把待摘要的原始消息拼成归档 Markdown（写入 memory/archive/<scene>/<id>.md）。 */
export function buildArchiveMarkdown(entries, sessionId) {
  const out = ['# 上下文原文归档', '', `- 会话：${sessionId}`, `- 归档时间：${new Date().toISOString()}`, ''];
  for (const e of entries) {
    if (!e || typeof e.text !== 'string') continue;
    const t = e.text.trim();
    if (!t) continue;
    let label = '其他';
    if (e.role === 'user') label = '用户';
    else if (e.role === 'assistant') label = '助手';
    else if (e.role === 'toolResult') {
      label = `工具${e.toolName ? ` ${e.toolName}` : ''}${e.isError ? '（错误）' : ''}`;
    } else if (e.role === 'compaction') label = '既有摘要';
    out.push(`## ${label}`, '', t, '');
  }
  return out.join('\n').trim();
}
