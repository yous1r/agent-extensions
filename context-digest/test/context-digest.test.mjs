import test from 'node:test';
import assert from 'node:assert/strict';
import { activate } from '../index.mjs';
import { selectSummarizeRange } from '../lib/cut.mjs';
import { extractSummary } from '../lib/extractive.mjs';
import { serializeForSummary } from '../lib/serialize.mjs';
import { estimateAfterTokens } from '../lib/tokens.mjs';

function makeEntries(turns, repeat = 1) {
  const entries = [];
  for (let i = 0; i < turns; i += 1) {
    entries.push({
      id: `u${i}`,
      role: 'user',
      text: `第 ${i} 轮需求：必须保留约束 ${i}，不要删掉设计方向${' 细节'.repeat(repeat)}`,
    });
    entries.push({
      id: `a${i}`,
      role: 'assistant',
      text: `第 ${i} 轮结论：采用方案 ${i}，修改 src/file${i}.ts${' 说明'.repeat(repeat)}`,
    });
  }
  return entries;
}

function makeCtx(overrides = {}) {
  const calls = { compactions: [], contextEdits: [], logs: [], fragments: [], archives: [], completes: 0, signals: [] };
  const listeners = new Set();
  const cfgListeners = new Set();
  const cfg = {
    enabled: true,
    thresholdPercent: 70,
    targetPercent: 28,
    keepTurns: 10,
    maxRetries: 2,
    summaryTimeoutMs: 10_000,
    toolOutputMaxBytes: 32 * 1024,
    ...overrides.cfg,
  };
  let entries = overrides.entries ?? makeEntries(12);
  const ctx = {
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    getConfig: () => cfg,
    onChangeConfig: (cb) => {
      cfgListeners.add(cb);
      return () => cfgListeners.delete(cb);
    },
    sessions: {
      onTurnComplete: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getContextUsage: () => overrides.usage,
      isBusy: () => (overrides.busy ? overrides.busy() : false),
      snapshotContext: () => entries,
      appendCompaction: async (sessionId, input) => {
        calls.compactions.push({ sessionId, input });
        return { ok: true };
      },
      compactContextEntries: async (sessionId, edits) => {
        calls.contextEdits.push({ sessionId, edits });
        return { ok: true };
      },
    },
    memory: {
      write: async (input) => {
        calls.fragments.push(input);
        return { id: `frag-${calls.fragments.length}`, ...input };
      },
      writeArchive: async (input) => {
        const doc = { id: `arc-${calls.archives.length + 1}` };
        calls.archives.push({ input, doc });
        return doc;
      },
    },
    pii: { scan: (text) => ({ text: String(text).replace(/secret/gi, '[MASK]'), hits: [] }) },
    complete: async (req) => {
      calls.completes += 1;
      calls.signals.push(req.signal);
      if (overrides.complete) return overrides.complete(req, calls.completes);
      return { text: `## 目标\n摘要 ${req.model}\n约束：保留` };
    },
    appendLog: (entry) => calls.logs.push(entry),
    ...(overrides.contextLedger ? { contextLedger: overrides.contextLedger } : {}),
  };
  return {
    ctx,
    calls,
    cfg,
    setEntries: (next) => {
      entries = next;
    },
    emit: (ev) => {
      for (const cb of [...listeners]) cb(ev);
    },
    emitConfigChange: () => {
      for (const cb of [...cfgListeners]) cb(cfg);
    },
  };
}

const highUsage = { tokens: 7200, contextWindow: 10000, percent: 72 };
const baseEv = {
  sessionId: 's1',
  scene: 'coding',
  projectPath: '/proj/app',
  stopReason: 'end',
  usage: { inputTokens: 7200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  contextUsage: highUsage,
};

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await wait(5);
  }
  return false;
}

test('selectSummarizeRange 保留最近 10 轮原文，切点在 user 消息', () => {
  const entries = makeEntries(12);
  const range = selectSummarizeRange(entries, 10);
  assert.ok(range);
  assert.equal(range.firstKeptEntryId, 'u2');
  assert.equal(range.toSummarize.length, 4);
  assert.equal(range.kept.length, 20);
  assert.equal(selectSummarizeRange(makeEntries(10), 10), null);
  assert.equal(selectSummarizeRange(makeEntries(3), 10), null);
});

test('serializeForSummary 丢弃工具输出正文，只保留工具报错首行', () => {
  const entries = [
    { id: 'u1', role: 'user', text: '用户需求 secret 必须保留' },
    { id: 't1', role: 'toolResult', toolName: 'read', text: '巨大输出正文'.repeat(1000), isError: false },
    { id: 't2', role: 'toolResult', toolName: 'bash', text: 'Error: boom\n详细堆栈', isError: true },
    { id: 'a1', role: 'assistant', text: '结论：采用方案 A' },
  ];
  const text = serializeForSummary(entries);
  assert.match(text, /用户需求/);
  assert.match(text, /工具错误 bash/);
  assert.doesNotMatch(text, /巨大输出正文/);
  assert.match(text, /结论：采用方案 A/);
});

test('extractSummary 保留约束/设计方向/涉及文件', () => {
  const entries = makeEntries(3);
  const summary = extractSummary(entries);
  assert.match(summary, /历史摘要（确定性抽取）/);
  assert.match(summary, /约束条件/);
  assert.match(summary, /设计方向与关键结论/);
  assert.match(summary, /src\/file0\.ts/);
});

test('estimateAfterTokens 不高于压缩前、至少 1', () => {
  assert.equal(estimateAfterTokens(100, 1000, 200, 100), 30);
  assert.ok(estimateAfterTokens(10, 100, 99, 100) <= 10);
  assert.ok(estimateAfterTokens(0, 10, 0, 0) >= 1);
});

test('纯水位锯齿波：低于 thresholdPercent 时即便轮数远超 keepTurns 也严格静默（保 Prompt Cache）', async () => {
  const entries = makeEntries(20);
  entries.push({ id: 't_old', role: 'toolResult', toolName: 'bash', text: 'x'.repeat(5000), isError: false });
  const { ctx, calls, emit } = makeCtx({
    entries,
    cfg: { thresholdPercent: 70, targetPercent: 28, keepTurns: 5 },
  });
  const handle = activate(ctx);
  emit({ ...baseEv, contextUsage: { tokens: 6800, contextWindow: 10000, percent: 68 } });
  await wait(40);
  handle.dispose();
  assert.equal(calls.compactions.length, 0, '静默期禁止 appendCompaction');
  assert.equal(calls.contextEdits.length, 0, '静默期禁止 context_edit 破坏前缀缓存');
  assert.equal(calls.logs.length, 0);
});

test('高水位但轮数不足 keepTurns：仍按水位切分摘要较早轮次（至少保留最后 1 轮）', async () => {
  const entries = [
    { id: 'u0', role: 'user', text: '第 0 轮需求：' + '旧工具调用背景'.repeat(600) },
    { id: 'a0', role: 'assistant', text: '第 0 轮结论：' + '分析结果'.repeat(800) },
    { id: 'u1', role: 'user', text: '第 1 轮需求：继续实现' },
    { id: 'a1', role: 'assistant', text: '第 1 轮结论：完成 A' },
    { id: 'u2', role: 'user', text: '第 2 轮需求：补充测试' },
    { id: 'a2', role: 'assistant', text: '第 2 轮结论：完成 B' },
  ];
  const { ctx, calls, emit } = makeCtx({
    entries,
    cfg: { thresholdPercent: 70, targetPercent: 28, keepTurns: 10 },
  });
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.compactions.length, 1);
  assert.equal(calls.compactions[0].input.firstKeptEntryId, 'u1');
  assert.equal(calls.logs[0].action, 'fallback');
  assert.equal(calls.logs[0].summarizedEntries, 2);
});

test('达到高水位 + 配置小模型：一次性压回目标水位、写 compaction、归档、摘要片段、日志', async () => {
  const { ctx, calls, emit } = makeCtx({ cfg: { summaryModel: 'small/model' } });
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.completes, 1);
  assert.ok(calls.signals[0] instanceof AbortSignal, '应传入硬超时 AbortSignal');
  assert.equal(calls.compactions.length, 1);
  const c = calls.compactions[0];
  assert.equal(c.sessionId, 's1');
  assert.match(c.input.summary, /摘要 small\/model/);
  assert.equal(c.input.tokensBefore, 7200);
  // 归档 + 摘要片段（带归档指针）
  assert.equal(calls.archives.length, 1);
  assert.match(calls.archives[0].input.content, /第 0 轮需求/);
  assert.equal(calls.fragments.length, 1);
  assert.equal(calls.fragments[0].kind, 'summary');
  assert.match(calls.fragments[0].body, /archive: arc-1/);
  // 日志：一次性压回低水位（<= 35% 窗口）
  const log = calls.logs[0];
  assert.equal(log.action, 'digest');
  assert.equal(log.mode, 'model');
  assert.equal(log.model, 'small/model');
  assert.ok(log.ratio > 2, `ratio=${log.ratio}`);
  assert.ok(log.tokensAfter <= 3500, `tokensAfter=${log.tokensAfter}`);
});

test('小模型硬超时：超时立即 Abort 并无感降级到本地摘要，不卡死', async () => {
  let aborted = false;
  const { ctx, calls, emit } = makeCtx({
    cfg: { summaryModel: 'slow/model', maxRetries: 3, summaryTimeoutMs: 2000 },
    complete: (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }),
  });
  const started = Date.now();
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0, 3500));
  handle.dispose();
  const elapsed = Date.now() - started;
  assert.equal(aborted, true, '超时后应立即触发 AbortSignal');
  assert.equal(calls.completes, 1, '超时后直接降级不再多轮重复拖延');
  assert.ok(elapsed < 3200, `elapsed=${elapsed}ms`);
  assert.equal(calls.compactions.length, 1);
  assert.equal(calls.logs[0].action, 'fallback');
  assert.match(calls.logs[0].error ?? '', /超时/);
});

test('后台预热：预热水位只算进内存不破缓存，达到高水位时毫秒级复用且不再重复调模型', async () => {
  const entries = makeEntries(12);
  const { ctx, calls, emit } = makeCtx({
    entries,
    cfg: { summaryModel: 'small/model', thresholdPercent: 70, targetPercent: 28 },
  });
  const handle = activate(ctx);
  // 1) 60% 进入预热区（70 - 12 = 58%）：后台调一次小模型算进内存，绝不写 compaction 或 context_edit
  emit({ ...baseEv, contextUsage: { tokens: 6000, contextWindow: 10000, percent: 60 } });
  assert.ok(await waitFor(() => calls.completes === 1));
  await wait(30);
  assert.equal(calls.compactions.length, 0, '预热期间绝不写回 compaction 破缓存');
  assert.equal(calls.contextEdits.length, 0, '预热期间绝不折叠工具输出破缓存');
  assert.equal(calls.logs.length, 0);

  // 2) 达到 70% 高水位（相同切片指纹）：直接命中预热缓存写回，不再次调用 complete
  emit({ ...baseEv, contextUsage: { tokens: 7100, contextWindow: 10000, percent: 71 } });
  assert.ok(await waitFor(() => calls.logs.length === 1));
  handle.dispose();
  assert.equal(calls.completes, 1, '高水位应命中预热缓存，不再二次调用小模型');
  assert.equal(calls.compactions.length, 1);
  assert.equal(calls.compactions[0].input.details.preheated, true);
  assert.equal(calls.logs[0].action, 'digest');
});

test('复用宿主 ctx.contextLedger：客观账本 + todos + 小模型决策结论合并输出', async () => {
  let receivedModelNotes = '';
  let receivedArchiveId = '';
  let receivedTodos = null;
  const mockLedger = {
    buildSummary(input) {
      receivedModelNotes = input.modelNotes ?? '';
      receivedArchiveId = input.archiveId ?? '';
      receivedTodos = input.todos ?? null;
      return `## 上下文状态账本\n- todos=${input.todos?.length ?? 0}\n- notes=${input.modelNotes ?? ''}\n- arc=${input.archiveId ?? ''}`;
    },
    planSawtooth(input) {
      return {
        range: {
          firstKeptEntryId: input.entries[4].id,
          toSummarize: input.entries.slice(0, 4),
          kept: input.entries.slice(4),
        },
        foldPlan: { edits: [], charsSaved: 0 },
        tokensBefore: input.tokensBefore,
        allChars: 1000,
        tokensPerChar: 7.2,
        targetTokens: 2800,
        hardCapTokens: 5000,
        estimatedTokensAfter: 2500,
        keepTurns: input.keepTurns,
      };
    },
    planToolFolds() {
      return { edits: [], charsSaved: 0 };
    },
    computePreheatPercent: () => 58,
    safeTruncate: (t) => t,
    estimateAfterTokens: () => 2500,
    readSessionTodos: () => [{ id: 't1', content: '升级插件', status: 'in_progress' }],
  };

  const { ctx, calls, emit } = makeCtx({
    cfg: { summaryModel: 'small/model' },
    contextLedger: mockLedger,
  });
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.match(receivedModelNotes, /摘要 small\/model/);
  assert.equal(receivedArchiveId, 'arc-1');
  assert.equal(receivedTodos?.length, 1);
  assert.match(calls.compactions[0].input.summary, /## 上下文状态账本/);
});

test('保留轮里的旧工具输出在高水位一次性批量折叠，压缩比明显提高', async () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求：保留约束` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论` });
    entries.push({ id: `t${i}`, role: 'toolResult', toolName: 'bash', text: 'x'.repeat(4000), isError: false });
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.contextEdits.length, 1);
  const edits = calls.contextEdits[0].edits;
  assert.ok(edits.length > 0);
  for (const edit of edits) {
    assert.match(edit.content, /工具输出已折叠/);
    assert.ok(edit.content.length < 200);
  }
  const log = calls.logs[0];
  assert.ok(log.foldedToolResults > 0);
  assert.ok(log.ratio > 2, `ratio=${log.ratio}`);
  assert.ok(log.savedPercent > 50);
});

test('小模型非超时异常：按 maxRetries 重试后回退本地摘要', async () => {
  const { ctx, calls, emit } = makeCtx({
    cfg: { summaryModel: 'small/model', maxRetries: 2 },
    complete: () => {
      throw new Error('boom');
    },
  });
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.completes, 3);
  assert.equal(calls.compactions.length, 1);
  assert.match(calls.compactions[0].input.summary, /历史摘要（确定性抽取）/);
  const log = calls.logs[0];
  assert.equal(log.action, 'fallback');
  assert.equal(log.mode, 'extractive');
  assert.equal(log.attempts, 3);
  assert.match(log.error ?? '', /已回退本地账本/);
});

test('未配置小模型：直接本地摘要，不调用 complete', async () => {
  const { ctx, calls, emit } = makeCtx();
  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.completes, 0);
  const log = calls.logs[0];
  assert.equal(log.action, 'fallback');
  assert.equal(log.mode, 'extractive');
  assert.equal(log.attempts, 0);
});

test('usage tokens/percent 为 null 时按 snapshot 文本估算，达到阈值仍触发摘要', async () => {
  const { ctx, calls, emit } = makeCtx({ cfg: { thresholdPercent: 1 } });
  const handle = activate(ctx);
  emit({ ...baseEv, contextUsage: { tokens: null, contextWindow: 10000, percent: null } });
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.compactions.length, 1);
  assert.ok(calls.logs[0].tokensBefore > 0);
  assert.equal(calls.logs[0].action, 'fallback');
});

test('只有 1 轮（无多轮历史）高占用时走批量工具折叠，action=fold 且压回硬上限', async () => {
  const entries = [
    { id: 'u0', role: 'user', text: '第 0 轮需求' },
    { id: 'a0', role: 'assistant', text: '第 0 轮结论' },
  ];
  for (let j = 0; j < 10; j += 1) {
    entries.push({ id: `t${j}`, role: 'toolResult', toolName: 'bash', text: 'q'.repeat(4000), isError: false });
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  const handle = activate(ctx);
  emit({ ...baseEv, contextUsage: { tokens: 8000, contextWindow: 10000, percent: 80 } });
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(calls.compactions.length, 0);
  const editedIds = calls.contextEdits[0].edits.map((e) => e.targetId);
  assert.ok(editedIds.includes('t0'));
  assert.ok(editedIds.includes('t1'));
  assert.ok(editedIds.includes('t2'));
  assert.ok(!editedIds.includes('t9'));
  const log = calls.logs[0];
  assert.equal(log.action, 'fold');
  assert.ok(log.tokensAfter <= 6000, `tokensAfter=${log.tokensAfter}`);
});

test('会话忙碌时不写回；dispose 后不再触发', async () => {
  let busy = true;
  const { ctx, calls, emit } = makeCtx({ busy: () => busy });
  const handle = activate(ctx);
  emit(baseEv);
  await wait(30);
  assert.equal(calls.compactions.length, 0);
  busy = false;
  handle.dispose();
  emit(baseEv);
  await wait(30);
  assert.equal(calls.compactions.length, 0);
});

test('优先调用异步 ctx.pii.scanAsync，缺失时回退同步 ctx.pii.scan', async () => {
  let asyncCalls = 0;
  let syncCalls = 0;
  const prompts = [];
  const entries = makeEntries(12);
  entries[0].text = '第 0 轮需求：包含 SECRET_TOKEN 敏感信息，必须保留约束';

  const { ctx, calls, emit } = makeCtx({
    entries,
    cfg: { thresholdPercent: 70, targetPercent: 28, keepTurns: 5, summaryModel: 'demo/small', maxRetries: 0 },
    complete: async (req) => {
      prompts.push(req.prompt);
      return { text: '## 目标\n异步脱敏摘要' };
    },
  });
  ctx.pii = {
    scan: (text) => {
      syncCalls += 1;
      return { text: String(text).replace(/SECRET_TOKEN/g, '[SYNC_MASK]'), hits: [] };
    },
    scanAsync: async (text) => {
      asyncCalls += 1;
      return { text: String(text).replace(/SECRET_TOKEN/g, '[ASYNC_MASK]'), hits: [] };
    },
  };

  const handle = activate(ctx);
  emit(baseEv);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(asyncCalls, 1);
  assert.equal(syncCalls, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\[ASYNC_MASK\]/);
  assert.ok(!prompts[0].includes('SECRET_TOKEN'));
});
