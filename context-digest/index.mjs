/**
 * context-digest —— workbench 的后台上下文锯齿波摘要服务插件（kind: service）。
 *
 * 锯齿波（Sawtooth）策略（保 Prompt Cache 优先 + 永不触发厂商数分钟远程压缩）：
 * - 静默期（占用 < thresholdPercent，默认 70%）：
 *   严格 Append-Only，绝不执行 appendCompaction 或 context_edit，让连续几十轮 100% 吃满前缀缓存；
 *   若配置了 summaryModel 且占用进入预热区，仅在后台内存异步预计算旧轮次决策摘要（绝不写回会话）。
 * - 复位期（占用 >= thresholdPercent）：
 *   一次性把历史深压回 targetPercent（默认 28%，约 25%–30%），同步完成：
 *   1) 优先复用主仓库 `ctx.contextLedger` 的 5 分区锚定状态账本 + 锯齿波规划器；
 *   2) 如配置了 summaryModel，带严格硬超时（summaryTimeoutMs，默认 10s）调小模型提炼决策结论，
 *      命中预热缓存时毫秒复用；超时或失败自动按 maxRetries 重试并无感降级纯本地账本；
 *   3) 一次写回 compaction + 一次批量折叠保留轮旧工具输出；
 *   4) 原始消息归档至 memory/archive，摘要写成 kind=summary 记忆片段（带归档指针）；
 *   5) 写入日志（时间/操作/压缩比/折叠统计/详情），状态栏图标悬停可见。
 */
import { createHash } from 'node:crypto';
import { buildModelPrompt, serializeForSummary, SYSTEM_PROMPT, truncate } from './lib/serialize.mjs';
import { extractSummary } from './lib/extractive.mjs';
import { buildArchiveMarkdown } from './lib/archive.mjs';
import { estimateAfterTokens as fallbackEstimateAfterTokens } from './lib/tokens.mjs';
import { selectSummarizeRangeAt, userTurnIndexes } from './lib/cut.mjs';

const MIN_KEEP_TURNS = 5;
const DEFAULT_THRESHOLD_PERCENT = 70;
const DEFAULT_TARGET_PERCENT = 28;
const DEFAULT_SUMMARY_TIMEOUT_MS = 10_000;
const MAX_SUMMARY_CHARS = 4800;
const KEEP_FULL_TOOL_TURNS = 2;
const KEEP_RECENT_TOOL_RESULTS = 8;
const MIN_FOLD_CHARS = 400;
const FOLD_ERROR_PREVIEW_CHARS = 240;
/** 无 provider usage 时的保守字符/token 估算，避免漏触发 */
const FALLBACK_CHARS_PER_TOKEN = 2;
/** 预热内存缓存：最多 32 个会话、15 分钟过期 */
const PREHEAT_CACHE_MAX = 32;
const PREHEAT_CACHE_TTL_MS = 15 * 60 * 1000;

const inFlight = new Set();
const preheatInFlight = new Set();
const preheatCache = new Map();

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
function usableTokens(usage) {
  return typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0
    ? usage.tokens
    : null;
}

function fingerprintEntries(entries) {
  const h = createHash('sha256');
  for (const e of entries) {
    h.update(String(e?.id ?? ''));
    h.update('\0');
    h.update(String(e?.role ?? ''));
    h.update('\0');
    h.update(String(typeof e?.text === 'string' ? e.text.length : 0));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 24);
}

function getPreheat(sessionId) {
  const item = preheatCache.get(sessionId);
  if (!item) return null;
  if (Date.now() - item.createdAt > PREHEAT_CACHE_TTL_MS) {
    preheatCache.delete(sessionId);
    return null;
  }
  return item;
}

function setPreheat(sessionId, entry) {
  preheatCache.delete(sessionId);
  preheatCache.set(sessionId, entry);
  if (preheatCache.size > PREHEAT_CACHE_MAX) {
    const oldest = preheatCache.keys().next().value;
    if (oldest !== undefined) preheatCache.delete(oldest);
  }
}

export function activate(ctx) {
  const offTurn = ctx.sessions.onTurnComplete((ev) => {
    void handleTurn(ctx, ev).catch((err) => {
      ctx.logger?.warn?.(`context-digest 处理异常: ${errorText(err)}`);
    });
  });
  const offCfg =
    typeof ctx.onChangeConfig === 'function'
      ? ctx.onChangeConfig(() => {
          // 摘要模型或水位参数变更后清空预热缓存，防止复用旧模型产物
          preheatCache.clear();
        })
      : () => {};
  return {
    dispose() {
      offTurn();
      offCfg();
      preheatCache.clear();
    },
  };
}

function resolveThresholdPercent(cfg) {
  const raw = Number(cfg?.thresholdPercent);
  return Number.isFinite(raw) && raw >= 1 && raw <= 99 ? Math.trunc(raw) : DEFAULT_THRESHOLD_PERCENT;
}

function resolveTargetPercent(cfg, thresholdPercent) {
  const raw = Number(cfg?.targetPercent);
  const base = Number.isFinite(raw) && raw >= 5 && raw <= 95 ? Math.trunc(raw) : DEFAULT_TARGET_PERCENT;
  const maxAllowed = thresholdPercent > 5 ? thresholdPercent - 1 : thresholdPercent;
  return Math.min(base, maxAllowed);
}

function resolveSummaryTimeoutMs(cfg) {
  const raw = Number(cfg?.summaryTimeoutMs);
  if (!Number.isFinite(raw)) return DEFAULT_SUMMARY_TIMEOUT_MS;
  return Math.min(60_000, Math.max(2_000, Math.trunc(raw)));
}

function computePreheatPercentFallback(thresholdPercent, targetPercent) {
  const hi = Math.min(99, Math.max(1, Math.trunc(thresholdPercent)));
  const lo = Math.min(hi - 1, Math.max(1, Math.trunc(targetPercent)));
  if (hi - lo < 12) return null;
  const candidate = Math.max(lo + 10, hi - 12);
  return candidate < hi ? candidate : null;
}

async function handleTurn(ctx, ev) {
  const cfg = ctx.getConfig();
  if (!cfg || !cfg.enabled) return;
  if (!ev || typeof ev.sessionId !== 'string') return;
  if (inFlight.has(ev.sessionId)) return;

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

async function callSummaryModelWithTimeout(ctx, { model, prompt, timeoutMs, maxRetries }) {
  let attempts = 0;
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    attempts += 1;
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`摘要小模型超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    try {
      const res = await ctx.complete({
        model,
        system: SYSTEM_PROMPT,
        prompt,
        signal: ac.signal,
      });
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      if (text !== '') {
        return { ok: true, text, attempts };
      }
      lastError = '模型返回空摘要';
    } catch (err) {
      lastError = timedOut ? `摘要模型超时（>${timeoutMs}ms）` : errorText(err);
      // 明确超时后立即降级到本地账本，不再反复重试拖延耗时
      if (timedOut) break;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxRetries) await sleep(50 * (attempt + 1));
  }
  return { ok: false, attempts, error: lastError };
}

/**
 * 静默期后台预热（仅写内存缓存，绝不调用 appendCompaction 或 context_edit，不破 Prompt Cache）。
 */
async function maybePreheatSummary(ctx, ev, cfg, entries, tokensBefore, contextWindow, thresholdPercent, targetPercent) {
  const model = typeof cfg.summaryModel === 'string' ? cfg.summaryModel.trim() : '';
  if (model === '') return;
  if (preheatInFlight.has(ev.sessionId)) return;

  const preheatPercent =
    typeof ctx.contextLedger?.computePreheatPercent === 'function'
      ? ctx.contextLedger.computePreheatPercent(thresholdPercent, targetPercent)
      : computePreheatPercentFallback(thresholdPercent, targetPercent);
  if (preheatPercent === null) return;

  const percent = (tokensBefore / contextWindow) * 100;
  if (percent < preheatPercent || percent >= thresholdPercent) return;

  const keepTurns = Math.max(MIN_KEEP_TURNS, Math.trunc(Number(cfg.keepTurns) || MIN_KEEP_TURNS));
  const previewPlan = planSawtoothWithFallback(ctx, {
    entries,
    tokensBefore,
    contextWindow,
    thresholdPercent,
    targetPercent,
    keepTurns,
    force: true,
  });
  if (!previewPlan || !previewPlan.range || previewPlan.range.toSummarize.length === 0) return;

  const toSummarize = previewPlan.range.toSummarize;
  const fp = fingerprintEntries(toSummarize);
  const existing = getPreheat(ev.sessionId);
  if (existing && existing.model === model && existing.fingerprint === fp) return;

  const serialized = serializeForSummary(toSummarize);
  if (serialized.trim() === '') return;

  preheatInFlight.add(ev.sessionId);
  try {
    const scanned =
      typeof ctx.pii.scanAsync === 'function'
        ? await ctx.pii.scanAsync(serialized)
        : ctx.pii.scan(serialized);
    const prompt = buildModelPrompt(scanned.text);
    const res = await callSummaryModelWithTimeout(ctx, {
      model,
      prompt,
      timeoutMs: resolveSummaryTimeoutMs(cfg),
      maxRetries: 0,
    });
    if (res.ok && !ctx.sessions.isBusy(ev.sessionId)) {
      setPreheat(ev.sessionId, {
        model,
        fingerprint: fp,
        lastEntryId: toSummarize[toSummarize.length - 1]?.id ?? '',
        summarizedCount: toSummarize.length,
        text: res.text,
        createdAt: Date.now(),
      });
    }
  } catch {
    // 预热失败静默忽略，不影响主对话与后续高水位正常流程
  } finally {
    preheatInFlight.delete(ev.sessionId);
  }
}

async function runDigest(ctx, ev, cfg, startedAt, usage) {
  if (ctx.sessions.isBusy(ev.sessionId)) return;
  const entries = ctx.sessions.snapshotContext(ev.sessionId);
  if (!Array.isArray(entries) || entries.length === 0) return;

  const contextWindow = usage.contextWindow;
  const allChars = sumChars(entries);
  const usageTokens = usableTokens(usage);
  const tokensBefore = Math.max(1, Math.round(usageTokens ?? Math.ceil(allChars / FALLBACK_CHARS_PER_TOKEN)));
  const percent = (tokensBefore / contextWindow) * 100;

  const thresholdPercent = resolveThresholdPercent(cfg);
  const targetPercent = resolveTargetPercent(cfg, thresholdPercent);
  const keepTurns = Math.max(MIN_KEEP_TURNS, Math.trunc(Number(cfg.keepTurns) || MIN_KEEP_TURNS));

  // 纯水位锯齿波：未达到高水位时严格静默（Append-Only，100% 保护 Prompt Cache）
  if (percent < thresholdPercent) {
    // 可选后台预热：仅算进内存，绝不写回会话
    void maybePreheatSummary(ctx, ev, cfg, entries, tokensBefore, contextWindow, thresholdPercent, targetPercent);
    return;
  }

  const plan = planSawtoothWithFallback(ctx, {
    entries,
    tokensBefore,
    contextWindow,
    thresholdPercent,
    targetPercent,
    keepTurns,
  });
  if (plan === null) return;

  const range = plan.range;
  const toSummarize = range ? range.toSummarize : [];
  const keptEntries = range ? range.kept : entries;
  const keptChars = sumChars(keptEntries);
  const maxRetries = Math.max(0, Math.trunc(Number(cfg.maxRetries) || 0));
  const timeoutMs = resolveSummaryTimeoutMs(cfg);

  let summary = '';
  let mode = 'extractive';
  let usedModel;
  let attempts = 0;
  let lastError;
  let preheatedHit = false;
  let archiveId;

  if (toSummarize.length > 0) {
    // 先把待摘要原文归档，让状态账本的「归档索引」直接带上本次 archiveId
    archiveId = await safeArchive(ctx, ev, toSummarize);

    let modelNotes;
    const model = typeof cfg.summaryModel === 'string' ? cfg.summaryModel.trim() : '';
    if (model !== '') {
      const fp = fingerprintEntries(toSummarize);
      const cached = getPreheat(ev.sessionId);
      // 命中策略：精确指纹匹配，或预热切片是本次待摘要的稳定前缀（>=70% 覆盖），增量部分交给本地账本毫秒补齐
      const prefixMatched =
        cached !== null &&
        cached.model === model &&
        (cached.fingerprint === fp ||
          (cached.summarizedCount > 0 &&
            cached.summarizedCount <= toSummarize.length &&
            cached.summarizedCount / toSummarize.length >= 0.7 &&
            fingerprintEntries(toSummarize.slice(0, cached.summarizedCount)) === cached.fingerprint));
      if (prefixMatched) {
        modelNotes = cached.text;
        mode = 'model';
        usedModel = model;
        preheatedHit = true;
        preheatCache.delete(ev.sessionId);
      } else {
        const serialized = serializeForSummary(toSummarize);
        if (serialized.trim() !== '') {
          const scanned =
            typeof ctx.pii.scanAsync === 'function'
              ? await ctx.pii.scanAsync(serialized)
              : ctx.pii.scan(serialized);
          const prompt = buildModelPrompt(scanned.text);
          const res = await callSummaryModelWithTimeout(ctx, {
            model,
            prompt,
            timeoutMs,
            maxRetries,
          });
          attempts = res.attempts;
          if (res.ok) {
            modelNotes = res.text;
            mode = 'model';
            usedModel = model;
          } else {
            lastError = res.error;
          }
        }
      }
    }

    // 统一产出 5 分区锚定状态账本：客观事实（目标/Todos/文件命令/归档）本地直出，小模型结论并入决策区
    const todos =
      typeof ctx.contextLedger?.readSessionTodos === 'function'
        ? ctx.contextLedger.readSessionTodos(ev.sessionId) ?? undefined
        : undefined;
    if (typeof ctx.contextLedger?.buildSummary === 'function') {
      summary = ctx.contextLedger.buildSummary({
        entries: toSummarize,
        ...(todos === undefined ? {} : { todos }),
        ...(modelNotes === undefined ? {} : { modelNotes }),
        ...(archiveId === undefined ? {} : { archiveId }),
        maxChars: MAX_SUMMARY_CHARS,
      });
    } else if (modelNotes !== undefined) {
      summary = truncate(modelNotes, MAX_SUMMARY_CHARS);
    } else {
      summary = truncate(extractSummary(toSummarize), MAX_SUMMARY_CHARS);
    }

    // 写回前再次确认会话空闲（模型调用期间用户可能发了新一轮）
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

    const applied = await ctx.sessions.appendCompaction(ev.sessionId, {
      summary,
      firstKeptEntryId: range.firstKeptEntryId,
      tokensBefore,
      details: {
        source: 'context-digest',
        mode,
        model: usedModel ?? null,
        preheated: preheatedHit,
        keptTurns: keepTurns,
        targetPercent,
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
    preheatCache.delete(ev.sessionId);
  }

  // 根据最终实际摘要长度重算折叠计划，一次性把保留轮工具输出压回目标低水位
  const targetKeptChars = Math.max(0, plan.targetTokens / plan.tokensPerChar - summary.length);
  const hardKeptChars = Math.max(0, plan.hardCapTokens / plan.tokensPerChar - summary.length);
  const foldFinal =
    typeof ctx.contextLedger?.planToolFolds === 'function'
      ? ctx.contextLedger.planToolFolds(keptEntries, { targetChars: targetKeptChars, hardChars: hardKeptChars })
      : planToolResultFoldsFallback(keptEntries, { targetChars: targetKeptChars, hardChars: hardKeptChars });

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

  let fragment;
  if (toSummarize.length > 0) {
    fragment = await safeWriteSummary(ctx, ev, summary, archiveId);
  }

  const keptCharsAfter = Math.max(0, keptChars - foldedCharsSaved);
  const tokensAfter =
    typeof ctx.contextLedger?.estimateAfterTokens === 'function'
      ? ctx.contextLedger.estimateAfterTokens(tokensBefore, Math.max(1, allChars), keptCharsAfter, summary.length)
      : fallbackEstimateAfterTokens(tokensBefore, Math.max(1, allChars), keptCharsAfter, summary.length);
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
    ...(lastError !== undefined && mode !== 'model' && hasCompaction
      ? { error: `模型摘要失败，已回退本地账本：${lastError}` }
      : {}),
  });
}

/* ------------------------------------------------------------------ */
/* 老版本宿主兼容兜底（ctx.contextLedger 缺省时使用）                    */
/* ------------------------------------------------------------------ */

function planSawtoothWithFallback(ctx, input) {
  if (typeof ctx.contextLedger?.planSawtooth === 'function') {
    return ctx.contextLedger.planSawtooth({ ...input, maxSummaryChars: MAX_SUMMARY_CHARS });
  }
  const { entries, contextWindow, thresholdPercent, targetPercent, keepTurns, force } = input;
  if (!Array.isArray(entries) || entries.length === 0 || !(contextWindow > 0)) return null;
  const allChars = Math.max(1, sumChars(entries));
  const tokensBefore = Math.max(1, Math.round(input.tokensBefore));
  const percent = (tokensBefore / contextWindow) * 100;
  if (force !== true && percent < thresholdPercent) return null;

  const safeTarget = Math.min(Math.max(5, targetPercent), Math.max(5, thresholdPercent - 1));
  const targetTokens = (contextWindow * safeTarget) / 100;
  const hardCapTokens = Math.min(
    contextWindow * 0.65,
    Math.max(targetTokens * 1.35, (contextWindow * Math.max(safeTarget, thresholdPercent - 10)) / 100),
  );
  const tokensPerChar = Math.max(0.0001, tokensBefore / allChars);
  const userIdx = userTurnIndexes(entries);
  const turns = userIdx.length;

  let cutPos = turns > 1 ? Math.max(1, turns - keepTurns) : -1;
  let range = cutPos > 0 && cutPos < turns ? selectSummarizeRangeAt(entries, userIdx[cutPos]) : null;
  let foldPlan = { edits: [], charsSaved: 0 };
  let estimatedTokensAfter = tokensBefore;

  for (;;) {
    const keptEntries = range ? range.kept : entries;
    const keptChars = sumChars(keptEntries);
    const summaryCharsEst = range ? Math.min(MAX_SUMMARY_CHARS, Math.ceil(sumChars(range.toSummarize) * 0.25)) : 0;
    const targetKeptChars = Math.max(0, targetTokens / tokensPerChar - summaryCharsEst);
    const hardKeptChars = Math.max(0, hardCapTokens / tokensPerChar - summaryCharsEst);
    foldPlan = planToolResultFoldsFallback(keptEntries, { targetChars: targetKeptChars, hardChars: hardKeptChars });
    const keptAfter = Math.max(0, keptChars - foldPlan.charsSaved);
    estimatedTokensAfter = fallbackEstimateAfterTokens(tokensBefore, allChars, keptAfter, summaryCharsEst);
    if (estimatedTokensAfter <= targetTokens || range === null || cutPos >= turns - 1) break;
    cutPos += 1;
    range = selectSummarizeRangeAt(entries, userIdx[cutPos]);
  }
  if (range === null && foldPlan.edits.length === 0) return null;
  return {
    range,
    foldPlan,
    tokensBefore,
    allChars,
    tokensPerChar,
    targetTokens,
    hardCapTokens,
    estimatedTokensAfter,
    keepTurns,
  };
}

function buildFoldPlaceholderFallback(entry) {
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

function planToolResultFoldsFallback(kept, options = {}) {
  const targetChars = Number.isFinite(options.targetChars) ? Math.max(0, options.targetChars) : Infinity;
  const hardChars = Number.isFinite(options.hardChars) ? Math.max(0, options.hardChars) : Infinity;
  const userIdx = userTurnIndexes(kept);
  const keepFullFrom =
    userIdx.length > KEEP_FULL_TOOL_TURNS ? userIdx[userIdx.length - KEEP_FULL_TOOL_TURNS] : 0;

  const candidates = [];
  for (let i = 0; i < kept.length; i += 1) {
    const entry = kept[i];
    const placeholder = buildFoldPlaceholderFallback(entry);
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
