/**
 * context-digest —— workbench 的后台上下文摘要服务插件（kind: service）。
 *
 * 触发：主对话一轮结束且上下文占用 >= 阈值（默认 50%）才动作。
 * 动作：保留最近 keepTurns（>=5，默认 10）轮原文，把更早的历史精简成摘要；
 *       1) 先经 PII 脱敏交给单独配置的小模型总结（失败按 maxRetries 重试）
 *       2) 小模型失败/未配置 → 确定性抽取摘要兜底
 *       3) 摘要写进引擎会话（compaction 条目），影响后续所有轮
 *       4) 保留轮里较早的工具输出用 context_edit 折叠成短占位，必要时在高压下继续折叠更近的旧工具输出
 *       5) 原始消息归档到 memory/archive，摘要写成 kind=summary 记忆片段（带归档指针）
 *       6) 写一条日志（时间/操作/压缩比/详情），状态栏图标悬停可见
 *
 * 不依赖主对话模型；同会话单飞，不阻塞对话，写回前再确认会话空闲。
 */
import { buildModelPrompt, serializeForSummary, SYSTEM_PROMPT, truncate } from './lib/serialize.mjs';
import { extractSummary } from './lib/extractive.mjs';
import { buildArchiveMarkdown } from './lib/archive.mjs';
import { estimateAfterTokens } from './lib/tokens.mjs';

const MIN_KEEP_TURNS = 5;
const MAX_SUMMARY_CHARS = 1600;
/** 最近 N 轮里的工具输出优先保留原文；更早但仍属于「保留轮」的工具输出用短占位折叠（只影响模型上下文投影） */
const KEEP_FULL_TOOL_TURNS = 2;
/** 需要继续折叠保留轮里的工具输出时，至少保留最近 N 条大工具输出的原文 */
const KEEP_RECENT_TOOL_RESULTS = 8;
/** 小于该字符数的工具输出不值得折叠，避免占位文本比原文还长 */
const MIN_FOLD_CHARS = 400;
const FOLD_ERROR_PREVIEW_CHARS = 240;
/**
 * 无 provider usage（例如 compaction 后首轮就溢出）时的兜底 token 估算：
 * snapshot 文本不含 thinking / system / 工具声明，中文 tokenizer 约 1~2 字符/token，
 * 这里按 2 字符/token 保守估算，宁可多压缩也不要漏触发。
 */
const FALLBACK_CHARS_PER_TOKEN = 2;
/** 压缩后估算目标：阈值的一半左右，但限制在窗口的 8%~45% */
const SOFT_TARGET_OF_THRESHOLD = 0.6;
const SOFT_TARGET_MIN_RATIO = 0.08;
const SOFT_TARGET_MAX_RATIO = 0.45;
/** 硬上限：保留轮 + 折叠后仍高于窗口 60% 时，继续摘要更近的轮次（至少保留最后 1 轮） */
const HARD_CAP_RATIO = 0.6;

const inFlight = new Set();

function isoNow() {
  return new Date().toISOString();
}
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function projectNameOf(projectPath) {
  const parts = String(projectPath ?? '')
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}
function entryChars(entry) {
  return entry && typeof entry.text === 'string' ? entry.text.length : 0;
}
function sumChars(entries) {
  return entries.reduce((n, e) => n + entryChars(e), 0);
}
/** 返回每个 user 消息在 entries 里的下标（轮次切点） */
function userTurnIndexes(entries) {
  const out = [];
  if (!Array.isArray(entries)) return out;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i] && entries[i].role === 'user') out.push(i);
  }
  return out;
}
/** 按指定条目下标切分「待摘要 / 保留」；切点必须落在 user 消息上且不能是首条 */
function selectSummarizeRangeAt(entries, cutIndex) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isInteger(cutIndex) || cutIndex <= 0 || cutIndex >= entries.length) return null;
  if (!entries[cutIndex] || entries[cutIndex].role !== 'user') return null;
  return {
    firstKeptEntryId: entries[cutIndex].id,
    toSummarize: entries.slice(0, cutIndex),
    kept: entries.slice(cutIndex),
  };
}
function usableTokens(usage) {
  return typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0
    ? usage.tokens
    : null;
}
function usablePercent(usage) {
  return typeof usage?.percent === 'number' && Number.isFinite(usage.percent) ? usage.percent : null;
}

export function activate(ctx) {
  const off = ctx.sessions.onTurnComplete((ev) => {
    void handleTurn(ctx, ev).catch((err) => {
      ctx.logger?.warn?.(`context-digest 处理异常: ${errorText(err)}`);
    });
  });
  return {
    dispose() {
      off();
    },
  };
}

async function handleTurn(ctx, ev) {
  const cfg = ctx.getConfig();
  if (!cfg.enabled) return;
  if (!ev || typeof ev.sessionId !== 'string') return;
  if (inFlight.has(ev.sessionId)) return;

  // 事件没带 usage 或 usage 的 tokens/percent 为空（Pi compaction 后尚未有新一轮有效用量时
  // 会返回 null）→ 尝试问会话池要实时读数
  let usage = ev.contextUsage;
  if (
    (!usage || typeof usage.contextWindow !== 'number' || usage.contextWindow <= 0 || usableTokens(usage) === null) &&
    typeof ctx.sessions?.getContextUsage === 'function'
  ) {
    try {
      const live = ctx.sessions.getContextUsage(ev.sessionId);
      if (live && typeof live.contextWindow === 'number' && live.contextWindow > 0) usage = live;
    } catch {
      // 拿不到实时读数就沿用事件里的
    }
  }
  if (!usage || typeof usage.contextWindow !== 'number' || !(usage.contextWindow > 0)) return;

  const tokensNow = usableTokens(usage);
  const percentKnown = usablePercent(usage) ?? (tokensNow === null ? null : (tokensNow / usage.contextWindow) * 100);
  if (percentKnown !== null && percentKnown < cfg.thresholdPercent) return;

  inFlight.add(ev.sessionId);
  const startedAt = Date.now();
  try {
    await runDigest(ctx, ev, cfg, startedAt, usage);
  } catch (err) {
    ctx.appendLog({
      at: isoNow(),
      sessionId: ev.sessionId,
      scene: ev.scene,
      action: 'error',
      tokensBefore: Math.round(tokensNow ?? 0),
      durationMs: Date.now() - startedAt,
      error: errorText(err),
    });
  } finally {
    inFlight.delete(ev.sessionId);
  }
}

async function runDigest(ctx, ev, cfg, startedAt, usage) {
  if (ctx.sessions.isBusy(ev.sessionId)) return;
  const entries = ctx.sessions.snapshotContext(ev.sessionId);
  if (!Array.isArray(entries) || entries.length === 0) return;

  const contextWindow = usage.contextWindow;
  const allChars = sumChars(entries);
  const usageTokens = usableTokens(usage);
  // 没有真实 usage 时按 snapshot 字符数保守估算（见 FALLBACK_CHARS_PER_TOKEN 注释）
  const tokensBefore = Math.max(1, Math.round(usageTokens ?? Math.ceil(allChars / FALLBACK_CHARS_PER_TOKEN)));
  const percent = (tokensBefore / contextWindow) * 100;
  if (percent < cfg.thresholdPercent) return;

  const keepTurns = Math.max(MIN_KEEP_TURNS, Math.trunc(Number(cfg.keepTurns) || MIN_KEEP_TURNS));
  const tokensPerChar = Math.max(0.0001, tokensBefore / Math.max(1, allChars));
  const thresholdTokens = (contextWindow * cfg.thresholdPercent) / 100;
  const softTargetTokens = Math.min(
    contextWindow * SOFT_TARGET_MAX_RATIO,
    Math.max(contextWindow * SOFT_TARGET_MIN_RATIO, thresholdTokens * SOFT_TARGET_OF_THRESHOLD),
  );
  const hardCapTokens = contextWindow * HARD_CAP_RATIO;

  const userIdx = userTurnIndexes(entries);
  let cutPos = userIdx.length - keepTurns;
  let range = cutPos > 0 ? selectSummarizeRangeAt(entries, userIdx[cutPos]) : null;

  /*
   * 选择切点 + 折叠方案：
   * - 默认保留最近 keepTurns 轮；
   * - 先折叠保留轮里较早的工具输出；
   * - 若折叠后估算仍高于窗口 60%，继续把更近的轮次划入摘要范围（至少保留最后 1 轮），
   *   避免「保留 10 轮本身就占满上下文」导致摘要只省 1~2%。
   */
  let keptEntries = range ? range.kept : entries;
  let foldPlan = { edits: [], charsSaved: 0 };
  for (;;) {
    keptEntries = range ? range.kept : entries;
    const keptChars = sumChars(keptEntries);
    // 摘要最多替换掉被摘要条目的原文长度（小会话里不要把 MAX_SUMMARY_CHARS 当成凭空增加的大文本）
    const summaryCharsEst = range
      ? Math.min(MAX_SUMMARY_CHARS, sumChars(range.toSummarize))
      : 0;
    const targetKeptChars = Math.max(0, softTargetTokens / tokensPerChar - summaryCharsEst);
    foldPlan = planToolResultFolds(keptEntries, { targetChars: targetKeptChars });
    const afterChars = Math.max(0, keptChars - foldPlan.charsSaved) + summaryCharsEst;
    const afterTokens = afterChars * tokensPerChar;
    if (afterTokens <= hardCapTokens || range === null || cutPos >= userIdx.length - 1) break;
    cutPos += 1;
    range = selectSummarizeRangeAt(entries, userIdx[cutPos]);
  }
  if (range === null && foldPlan.edits.length === 0) return;

  const toSummarize = range ? range.toSummarize : [];
  keptEntries = range ? range.kept : entries;
  const keptChars = sumChars(keptEntries);
  const maxRetries = Math.max(0, Math.trunc(Number(cfg.maxRetries) || 0));
  let summary = '';
  let mode = 'extractive';
  let usedModel;
  let attempts = 0;
  let lastError;

  if (toSummarize.length > 0) {
    // 1) 摘要：配置了小模型就先走模型（失败按 maxRetries 重试），否则/最终失败走确定性抽取
    const serialized = serializeForSummary(toSummarize);
    const model = typeof cfg.summaryModel === 'string' ? cfg.summaryModel.trim() : '';
    if (model !== '' && serialized.trim() !== '') {
      const scanned =
        typeof ctx.pii.scanAsync === 'function'
          ? await ctx.pii.scanAsync(serialized)
          : ctx.pii.scan(serialized);
      const prompt = buildModelPrompt(scanned.text);
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        attempts += 1;
        try {
          const res = await ctx.complete({ model, system: SYSTEM_PROMPT, prompt });
          const text = typeof res?.text === 'string' ? res.text.trim() : '';
          if (text !== '') {
            summary = text;
            mode = 'model';
            usedModel = model;
            break;
          }
          lastError = '模型返回空摘要';
        } catch (err) {
          lastError = errorText(err);
        }
        if (attempt < maxRetries) await sleep(50 * (attempt + 1));
      }
    }
    if (summary === '') {
      summary = extractSummary(toSummarize);
      mode = 'extractive';
      usedModel = undefined;
    }
    summary = truncate(summary, MAX_SUMMARY_CHARS);

    // 2) 写回前再次确认会话空闲（模型调用期间用户可能发了新一轮）
    if (ctx.sessions.isBusy(ev.sessionId)) {
      ctx.appendLog({
        at: isoNow(),
        sessionId: ev.sessionId,
        scene: ev.scene,
        action: 'busy',
        mode,
        tokensBefore,
        durationMs: Date.now() - startedAt,
        attempts,
      });
      return;
    }

    // 用实际摘要长度重新计算折叠方案，尽量把估算压到 softTarget 以内；
    // 若最近保留的工具输出本身仍把上下文顶过硬上限（60% 窗口），继续折叠最旧的受保护工具输出
    const targetKeptChars = Math.max(0, softTargetTokens / tokensPerChar - summary.length);
    const hardKeptChars = Math.max(0, hardCapTokens / tokensPerChar - summary.length);
    foldPlan = planToolResultFolds(keptEntries, { targetChars: targetKeptChars, hardChars: hardKeptChars });

    // 3) 写进引擎会话（compaction 条目）：后续所有轮都按「摘要 + 最近保留轮」构造上下文
    const applied = await ctx.sessions.appendCompaction(ev.sessionId, {
      summary,
      firstKeptEntryId: range.firstKeptEntryId,
      tokensBefore,
      details: {
        source: 'context-digest',
        mode,
        model: usedModel ?? null,
        keptTurns: keepTurns,
        summarizedEntries: toSummarize.length,
        at: isoNow(),
      },
    });
    if (!applied || applied.ok !== true) {
      ctx.appendLog({
        at: isoNow(),
        sessionId: ev.sessionId,
        scene: ev.scene,
        action: 'error',
        mode,
        tokensBefore,
        durationMs: Date.now() - startedAt,
        attempts,
        error: applied?.error ?? 'appendCompaction 失败',
      });
      return;
    }
  }

  // 3.5) 保留轮里的工具输出用短占位折叠（只改模型上下文投影，不改原始转录）。
  // 只剩折叠路径（没有可摘要旧轮次）时也要守住硬上限，必要时折叠最近工具输出。
  const foldFinal =
    toSummarize.length > 0
      ? foldPlan
      : planToolResultFolds(keptEntries, { targetChars: 0, hardChars: Math.max(0, hardCapTokens / tokensPerChar) });
  let foldedToolResults = 0;
  let foldedCharsSaved = 0;
  if (foldFinal.edits.length > 0 && typeof ctx.sessions.compactContextEntries === 'function') {
    try {
      const folded = await ctx.sessions.compactContextEntries(ev.sessionId, foldFinal.edits);
      if (folded && folded.ok === true) {
        foldedToolResults = foldFinal.edits.length;
        foldedCharsSaved = foldFinal.charsSaved;
      } else {
        ctx.logger?.warn?.(`context-digest 折叠工具输出失败: ${folded?.error ?? '未知原因'}`);
      }
    } catch (err) {
      ctx.logger?.warn?.(`context-digest 折叠工具输出失败: ${errorText(err)}`);
    }
  }

  // 4) 记忆联动：原文归档到 memory/archive，摘要写成 kind=summary 片段（带归档指针）
  let archiveId;
  let fragment;
  if (toSummarize.length > 0) {
    archiveId = await safeArchive(ctx, ev, toSummarize);
    fragment = await safeWriteSummary(ctx, ev, summary, archiveId);
  }

  // 5) 压缩比（估算：按字符占比折算 tokens；keptChars 已扣除折叠掉的工具输出）
  const keptCharsAfter = Math.max(0, keptChars - foldedCharsSaved);
  const tokensAfter = estimateAfterTokens(tokensBefore, Math.max(1, allChars), keptCharsAfter, summary.length);
  const ratio = tokensBefore / Math.max(1, tokensAfter);
  const savedPercent = Math.max(0, Math.round((1 - tokensAfter / tokensBefore) * 100));

  const hasCompaction = toSummarize.length > 0;
  ctx.appendLog({
    at: isoNow(),
    sessionId: ev.sessionId,
    scene: ev.scene,
    action: hasCompaction ? (mode === 'model' ? 'digest' : 'fallback') : 'fold',
    ...(hasCompaction ? { mode } : {}),
    ...(usedModel === undefined ? {} : { model: usedModel }),
    tokensBefore,
    tokensAfter,
    ratio: Number(ratio.toFixed(2)),
    savedPercent,
    durationMs: Date.now() - startedAt,
    attempts,
    summarizedEntries: toSummarize.length,
    keptEntries: keptEntries.length,
    keepTurns,
    ...(foldedToolResults > 0 ? { foldedToolResults } : {}),
    ...(foldedCharsSaved > 0 ? { foldedCharsSaved } : {}),
    ...(archiveId === undefined ? {} : { archiveId }),
    ...(fragment === undefined ? {} : { summaryId: fragment.id }),
    ...(lastError !== undefined && mode !== 'model' && hasCompaction ? { error: `模型摘要失败，已回退抽取：${lastError}` } : {}),
  });
}

function buildFoldPlaceholder(entry) {
  if (!entry || entry.role !== 'toolResult' || typeof entry.text !== 'string') return null;
  if (entry.id === undefined || entry.text.length <= MIN_FOLD_CHARS) return null;
  const original = entry.text;
  const toolName = typeof entry.toolName === 'string' && entry.toolName !== '' ? entry.toolName : 'tool';
  let placeholder;
  if (entry.isError === true) {
    const firstLine = (original.split(/\r?\n/)[0] ?? '').trim();
    const preview = truncate(firstLine, FOLD_ERROR_PREVIEW_CHARS);
    placeholder = `[工具输出已折叠：${toolName} 执行失败（原 ${original.length} 字符）] ${preview}`.trim();
  } else {
    placeholder = `[工具输出已折叠：${toolName}（原 ${original.length} 字符）；如需查看请重新执行该工具]`;
  }
  return placeholder.length < original.length ? placeholder : null;
}

/**
 * 保留轮里的工具输出折叠方案：
 * 1) 先折叠最近 KEEP_FULL_TOOL_TURNS 轮之前的工具输出（原有行为）；
 * 2) 若估算仍超过 targetChars，再从较旧的保留轮工具输出开始继续折叠，
 *    通常保留最近 KEEP_RECENT_TOOL_RESULTS 条大工具输出原文，便于继续手头工作；
 * 3) 若折叠后仍超过 hardChars（硬上限），从最旧的受保护工具输出继续折叠，直到压回硬上限
 *    （单个最新输出就超限时也会被折叠，避免下一轮直接 context_length_exceeded）。
 */
function planToolResultFolds(kept, options = {}) {
  const targetChars = Number.isFinite(options.targetChars) ? Math.max(0, options.targetChars) : Infinity;
  const hardChars = Number.isFinite(options.hardChars) ? Math.max(0, options.hardChars) : Infinity;
  const userIdx = userTurnIndexes(kept);
  const keepFullFrom =
    userIdx.length > KEEP_FULL_TOOL_TURNS ? userIdx[userIdx.length - KEEP_FULL_TOOL_TURNS] : 0;

  const candidates = [];
  for (let i = 0; i < kept.length; i += 1) {
    const entry = kept[i];
    const placeholder = buildFoldPlaceholder(entry);
    if (placeholder === null) continue;
    candidates.push({
      index: i,
      entry,
      placeholder,
      saved: entry.text.length - placeholder.length,
    });
  }

  const chosen = new Map();
  let charsSaved = 0;
  for (const c of candidates) {
    if (c.index < keepFullFrom) {
      chosen.set(c.index, c);
      charsSaved += c.saved;
    }
  }

  const keptChars = sumChars(kept);
  const remaining = candidates.filter((c) => c.index >= keepFullFrom);
  const foldableRecent = remaining.slice(0, Math.max(0, remaining.length - KEEP_RECENT_TOOL_RESULTS));
  for (const c of foldableRecent) {
    if (keptChars - charsSaved <= targetChars) break;
    chosen.set(c.index, c);
    charsSaved += c.saved;
  }

  // 高压兜底：仍高于硬上限时，连最近的受保护工具输出也按从旧到新继续折叠
  const protectedRecent = remaining.slice(Math.max(0, remaining.length - KEEP_RECENT_TOOL_RESULTS));
  for (const c of protectedRecent) {
    if (keptChars - charsSaved <= hardChars) break;
    chosen.set(c.index, c);
    charsSaved += c.saved;
  }

  const edits = candidates
    .filter((c) => chosen.has(c.index))
    .map((c) => ({ targetId: c.entry.id, content: c.placeholder }));
  return { edits, charsSaved };
}

async function safeArchive(ctx, ev, entries) {
  try {
    const content = buildArchiveMarkdown(entries, ev.sessionId);
    const project = projectNameOf(ev.projectPath);
    const doc = await ctx.memory.writeArchive({
      scene: ev.scene,
      ...(project === '' ? {} : { project }),
      sessionId: ev.sessionId,
      title: `上下文原文归档 ${ev.sessionId.slice(0, 12)} ${isoNow()}`,
      content,
    });
    return doc?.id;
  } catch (err) {
    ctx.logger?.warn?.(`context-digest 写归档失败: ${errorText(err)}`);
    return undefined;
  }
}

async function safeWriteSummary(ctx, ev, summary, archiveId) {
  try {
    const lines = summary.split('\n');
    const pointer = archiveId === undefined ? null : `archive: ${archiveId}`;
    const bodyLines =
      pointer === null ? lines : [lines[0] ?? '上下文摘要', '', pointer, '', ...lines.slice(1)];
    const project = projectNameOf(ev.projectPath);
    const fragment = await ctx.memory.write({
      scene: ev.scene,
      ...(project === '' ? {} : { project }),
      kind: 'summary',
      body: bodyLines.join('\n'),
      tags: ['context-digest', ev.sessionId],
      source: ev.sessionId,
    });
    return fragment;
  } catch (err) {
    ctx.logger?.warn?.(`context-digest 写摘要记忆片段失败: ${errorText(err)}`);
    return undefined;
  }
}
