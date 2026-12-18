/** 粗略 token 估算（4 字符 ≈ 1 token）与压缩后 token 估算。 */
export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length === 0) return 0;
  return Math.max(1, Math.ceil(s.length / 4));
}

/**
 * 估算压缩后的上下文 token：
 * 原上下文 tokensBefore 按字符占比折算——保留部分（keptChars）与新摘要（summaryChars）
 * 占总字符（allChars）的比例就是压缩后残留比例。
 */
export function estimateAfterTokens(tokensBefore, allChars, keptChars, summaryChars) {
  const before = Math.max(1, Number.isFinite(tokensBefore) ? tokensBefore : 0);
  const total = Math.max(1, allChars);
  const keepRatio = Math.min(1, Math.max(0, (keptChars + summaryChars) / total));
  const after = Math.max(1, Math.round(before * keepRatio));
  return Math.min(before, after);
}
