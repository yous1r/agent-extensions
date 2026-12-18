/**
 * 选择「要摘要的旧消息」范围：
 * - 保留最近 keepTurns 轮（一轮 = 1 条 user 消息及其后的 assistant/tool 条目）原文
 * - 之前的全部作为待摘要对象
 * - 切点落在 user 消息上（firstKeptEntryId 指向该 user 条目）
 */

function entryChars(entry) {
  return entry && typeof entry.text === 'string' ? entry.text.length : 0;
}

/** 返回每个 user 消息在 entries 里的下标（轮次切点） */
export function userTurnIndexes(entries) {
  const out = [];
  if (!Array.isArray(entries)) return out;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i] && entries[i].role === 'user') out.push(i);
  }
  return out;
}

/** 按指定条目下标切分「待摘要 / 保留」；切点必须落在 user 消息上且不能是首条 */
export function selectSummarizeRangeAt(entries, cutIndex) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isInteger(cutIndex) || cutIndex <= 0 || cutIndex >= entries.length) return null;
  if (!entries[cutIndex] || entries[cutIndex].role !== 'user') return null;
  return {
    firstKeptEntryId: entries[cutIndex].id,
    toSummarize: entries.slice(0, cutIndex),
    kept: entries.slice(cutIndex),
  };
}

export function selectSummarizeRange(entries, keepTurns, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const keep = Math.max(1, Math.trunc(Number(keepTurns) || 0));
  const userIdx = userTurnIndexes(entries);
  if (userIdx.length <= keep) return null;
  let pos = userIdx.length - keep;
  let cut = userIdx[pos];
  // 自适应保护：保留轮原文已经超过 char 预算时，继续向新轮推进切点（至少保留最后 1 轮）
  const maxKeptChars = Number(options.maxKeptChars);
  if (Number.isFinite(maxKeptChars) && maxKeptChars >= 0) {
    const keptCharsFrom = (start) => {
      let n = 0;
      for (let i = start; i < entries.length; i += 1) n += entryChars(entries[i]);
      return n;
    };
    while (pos < userIdx.length - 1 && keptCharsFrom(cut) > maxKeptChars) {
      pos += 1;
      cut = userIdx[pos];
    }
  }
  if (cut === undefined || cut <= 0) return null;
  return {
    firstKeptEntryId: entries[cut].id,
    toSummarize: entries.slice(0, cut),
    kept: entries.slice(cut),
  };
}
