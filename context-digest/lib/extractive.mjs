/** 确定性抽取式摘要（不依赖模型）：小模型失败或未配置时兜底。 */
import { truncate } from './serialize.mjs';

const CONSTRAINT_RE = /(约束|要求|必须|不得|不要|禁止|规范|规则|约定|兼容|不能|只能)/;
const DESIGN_RE = /(设计|方向|方案|架构|接口|决定|结论|采用|选择|改为|定义|目标|原则)/;
const TODO_RE = /(待办|下一步|接下来|未完成|TODO|todo|后续|尚未)/;
const PATH_RE =
  /(?:[A-Za-z]:\[^\s，,。;；"']+|(?:\.{1,2}\/|\/)?[\w.-]+(?:\/[\w.-]+)+\.\w+|[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|css|html|py|go|rs|java|yml|yaml|sh))/g;

function splitLines(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = item.slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function extractSummary(entries) {
  const userLines = [];
  const constraintLines = [];
  const designLines = [];
  const todoLines = [];
  const files = new Set();
  const prevSummaries = [];
  for (const e of entries) {
    if (!e || typeof e.text !== 'string') continue;
    const text = e.text.trim();
    if (!text) continue;
    if (e.role === 'compaction') {
      prevSummaries.push(text);
      continue;
    }
    if (e.role === 'toolResult') continue;
    if (e.role === 'user' || e.role === 'assistant') {
      for (const l of splitLines(text)) {
        const line = truncate(l, 200);
        if (e.role === 'user') userLines.push(line);
        if (CONSTRAINT_RE.test(l)) constraintLines.push(line);
        if (DESIGN_RE.test(l)) designLines.push(line);
        if (TODO_RE.test(l)) todoLines.push(line);
      }
      for (const m of text.match(PATH_RE) ?? []) files.add(m);
    }
  }
  const out = ['## 历史摘要（确定性抽取）'];
  if (prevSummaries.length > 0) {
    out.push('### 之前的摘要');
    for (const s of prevSummaries.slice(-2)) out.push(truncate(s, 1200));
    out.push('');
  }
  const u = dedupe(userLines).slice(0, 12);
  if (u.length > 0) out.push('### 用户需求与消息', ...u.map((l) => `- ${l}`), '');
  const c = dedupe(constraintLines).slice(0, 12);
  if (c.length > 0) out.push('### 约束条件', ...c.map((l) => `- ${l}`), '');
  const d = dedupe(designLines).slice(0, 12);
  if (d.length > 0) out.push('### 设计方向与关键结论', ...d.map((l) => `- ${l}`), '');
  const t = dedupe(todoLines).slice(0, 8);
  if (t.length > 0) out.push('### 待办 / 下一步', ...t.map((l) => `- ${l}`), '');
  if (files.size > 0) out.push('### 涉及文件', ...[...files].slice(0, 20).map((f) => `- ${f}`), '');
  if (out.length === 1) out.push('- （没有可抽取的文本内容）');
  return out.join('\n').trim();
}
