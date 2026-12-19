import test from 'node:test';
import assert from 'node:assert/strict';
import { activate } from '../index.mjs';
import { selectSummarizeRange } from '../lib/cut.mjs';
import { extractSummary } from '../lib/extractive.mjs';
import { serializeForSummary } from '../lib/serialize.mjs';
import { estimateAfterTokens } from '../lib/tokens.mjs';

function makeEntries(turns) {
  const entries = [];
  for (let i = 0; i < turns; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求：必须保留约束 ${i}，不要删掉设计方向` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论：采用方案 ${i}，修改 src/file${i}.ts` });
  }
  return entries;
}

function makeCtx(overrides = {}) {
  const calls = { compactions: [], contextEdits: [], logs: [], fragments: [], archives: [], completes: 0 };
  const listeners = new Set();
  const cfg = { enabled: true, thresholdPercent: 50, keepTurns: 10, maxRetries: 2, ...overrides.cfg };
  const entries = overrides.entries ?? makeEntries(12);
  const ctx = {
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    getConfig: () => cfg,
    onChangeConfig: () => () => {},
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
      if (overrides.complete) return overrides.complete(req, calls.completes);
      return { text: `## 目标\n摘要 ${req.model}\n约束：保留` };
    },
    appendLog: (entry) => calls.logs.push(entry),
  };
  return {
    ctx,
    calls,
    cfg,
    emit: (ev) => {
      for (const cb of [...listeners]) cb(ev);
    },
  };
}

const usage = { tokens: 6000, contextWindow: 10000, percent: 60 };
const ev = {
  sessionId: 's1',
  scene: 'coding',
  projectPath: '/proj/app',
  stopReason: 'end',
  usage: { inputTokens: 6000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  contextUsage: usage,
};

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitFor(fn, timeoutMs = 1500) {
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
  // 恰好 10 轮：无可摘要
  assert.equal(selectSummarizeRange(makeEntries(10), 10), null);
  // 少于 10 轮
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

test('低于阈值不触发', async () => {
  const { ctx, calls, emit } = makeCtx();
  activate(ctx);
  emit({ ...ev, contextUsage: { tokens: 3000, contextWindow: 10000, percent: 30 } });
  await wait(30);
  assert.equal(calls.compactions.length, 0);
  assert.equal(calls.logs.length, 0);
});

test('达到阈值 + 配置小模型：写 compaction、归档、摘要片段、日志', async () => {
  const { ctx, calls, emit } = makeCtx({ cfg: { summaryModel: 'small/model' } });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.completions ?? calls.completes, 1);
  assert.equal(calls.compactions.length, 1);
  const c = calls.compactions[0];
  assert.equal(c.sessionId, 's1');
  assert.equal(c.input.firstKeptEntryId, 'u2');
  assert.match(c.input.summary, /摘要 small\/model/);
  assert.equal(c.input.tokensBefore, 6000);
  // 归档 + 摘要片段（带归档指针）
  assert.equal(calls.archives.length, 1);
  assert.match(calls.archives[0].input.content, /第 0 轮需求/);
  assert.equal(calls.fragments.length, 1);
  assert.equal(calls.fragments[0].kind, 'summary');
  assert.match(calls.fragments[0].body, /archive: arc-1/);
  // 日志：动作 = digest，模型模式，带压缩比
  const log = calls.logs[0];
  assert.equal(log.action, 'digest');
  assert.equal(log.mode, 'model');
  assert.equal(log.model, 'small/model');
  assert.ok(log.ratio > 1);
  assert.equal(log.summarizedEntries, 4);
  assert.equal(log.keptEntries, 20);
  assert.equal(log.keepTurns, 10);
  assert.ok(typeof log.tokensAfter === 'number' && log.tokensAfter < log.tokensBefore);
});

test('保留轮里的旧工具输出用 context_edit 折叠，最近 2 轮保持原文，压缩比明显提高', async () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求：保留约束` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论` });
    entries.push({ id: `t${i}`, role: 'toolResult', toolName: 'bash', text: 'x'.repeat(4000), isError: false });
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.contextEdits.length, 1);
  const edits = calls.contextEdits[0].edits;
  // 保留轮为 2..11，最近 2 轮(10,11)保持原文，只折叠 2..9 的工具输出（t0/t1 在摘要范围，不动）
  assert.deepEqual(edits.map((e) => e.targetId), ['t2','t3','t4','t5','t6','t7','t8','t9']);
  for (const edit of edits) {
    assert.match(edit.content, /工具输出已折叠/);
    assert.ok(edit.content.length < 200);
  }
  const log = calls.logs[0];
  assert.equal(log.foldedToolResults, 8);
  assert.ok(log.ratio > 2, `ratio=${log.ratio}`);
  assert.ok(log.savedPercent > 50);
});

test('小模型失败：按 maxRetries 重试后回退确定性抽取摘要', async () => {
  const { ctx, calls, emit } = makeCtx({
    cfg: { summaryModel: 'small/model', maxRetries: 2 },
    complete: () => {
      throw new Error('boom');
    },
  });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.completes, 3); // 1 + 2 次重试
  assert.equal(calls.compactions.length, 1);
  assert.match(calls.compactions[0].input.summary, /历史摘要（确定性抽取）/);
  const log = calls.logs[0];
  assert.equal(log.action, 'fallback');
  assert.equal(log.mode, 'extractive');
  assert.equal(log.attempts, 3);
  assert.match(log.error ?? '', /已回退抽取/);
});

test('未配置小模型：直接确定性抽取，不调用 complete', async () => {
  const { ctx, calls, emit } = makeCtx();
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.completes, 0);
  const log = calls.logs[0];
  assert.equal(log.action, 'fallback');
  assert.equal(log.mode, 'extractive');
  assert.equal(log.attempts, 0);
});

test('usage tokens/percent 为 null 时按 snapshot 文本估算，仍能触发摘要', async () => {
  const { ctx, calls, emit } = makeCtx({ cfg: { thresholdPercent: 1 } });
  activate(ctx);
  emit({ ...ev, contextUsage: { tokens: null, contextWindow: 10000, percent: null } });
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.compactions.length, 1);
  const log = calls.logs[0];
  assert.ok(log.tokensBefore > 0);
  assert.equal(log.action, 'fallback');
});

test('保留轮本身过高（>60% 窗口）时继续摘要更近轮次，至少保留最后 1 轮', async () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    // 前 2 轮很小，后面 10 轮都很大：保留 10 轮会占掉 >60% 窗口
    const body = i < 2 ? 's' : 'x'.repeat(1000);
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮 ${body}` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `结论 ${body}` });
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  activate(ctx);
  emit({ ...ev, contextUsage: { tokens: 6500, contextWindow: 10000, percent: 65 } });
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.compactions.length, 1);
  // 默认保留 10 轮从 u2 开始，硬上限触发后继续推进切点（不会停在 u2）
  assert.notEqual(calls.compactions[0].input.firstKeptEntryId, 'u2');
  assert.ok(calls.logs[0].keptEntries < 20, `keptEntries=${calls.logs[0].keptEntries}`);
});

test('高压下继续折叠最近 2 轮里的旧工具输出，但保留最新 8 条大工具输出原文', async () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论` });
    if (i >= 10) {
      for (let j = 0; j < 10; j += 1) {
        entries.push({ id: `t${i}_${j}`, role: 'toolResult', toolName: 'bash', text: 'y'.repeat(4000), isError: false });
      }
    }
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  const edits = calls.contextEdits[0]?.edits ?? [];
  const editedIds = edits.map((e) => e.targetId);
  // 最近 2 轮共 20 条工具输出：从最旧的开始继续折叠，但始终保留最新 8 条大工具输出原文
  assert.ok(editedIds.length >= 10, `edited=${editedIds.length}`);
  assert.ok(editedIds.includes('t10_0'));
  for (let j = 2; j < 10; j += 1) {
    assert.ok(!editedIds.includes(`t11_${j}`), `t11_${j} 应保留原文`);
  }
});

test('没有可摘要的旧轮次（<= keepTurns）时只折叠工具输出，日志 action=fold', async () => {
  const entries = [];
  for (let i = 0; i < 4; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论` });
    entries.push({ id: `t${i}`, role: 'toolResult', toolName: 'bash', text: 'z'.repeat(4000), isError: false });
  }
  const { ctx, calls, emit } = makeCtx({ entries, cfg: { keepTurns: 5 } });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.compactions.length, 0);
  assert.equal(calls.contextEdits.length, 1);
  assert.deepEqual(calls.contextEdits[0].edits.map((e) => e.targetId), ['t0', 't1']);
  const log = calls.logs[0];
  assert.equal(log.action, 'fold');
  assert.equal(log.summarizedEntries, 0);
  assert.ok(log.savedPercent > 0);
});

test('硬上限兜底：最近保留的工具输出本身超限时，从最旧开始继续折叠直到压回 60% 窗口', async () => {
  const entries = [];
  for (let i = 0; i < 5; i += 1) {
    entries.push({ id: `u${i}`, role: 'user', text: `第 ${i} 轮需求` });
    entries.push({ id: `a${i}`, role: 'assistant', text: `第 ${i} 轮结论` });
  }
  // 最后一轮塞 10 条超大工具输出：保留最近 8 条原文仍会超过 60% 硬上限
  entries.push({ id: 'u5', role: 'user', text: '第 5 轮需求' });
  entries.push({ id: 'a5', role: 'assistant', text: '第 5 轮结论' });
  for (let j = 0; j < 10; j += 1) {
    entries.push({ id: `t5_${j}`, role: 'toolResult', toolName: 'bash', text: 'q'.repeat(4000), isError: false });
  }
  const { ctx, calls, emit } = makeCtx({ entries });
  activate(ctx);
  emit({ ...ev, contextUsage: { tokens: 8000, contextWindow: 10000, percent: 80 } });
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.compactions.length, 0);
  const editedIds = calls.contextEdits[0].edits.map((e) => e.targetId);
  assert.ok(editedIds.includes('t5_0'));
  assert.ok(editedIds.includes('t5_1'));
  // 最近 8 条原本受保护；为了守住硬上限需要继续折叠最旧的 t5_2，但最新几条仍保留原文
  assert.ok(editedIds.includes('t5_2'), `edited=${editedIds.join(',')}`);
  assert.ok(!editedIds.includes('t5_9'));
  const log = calls.logs[0];
  assert.equal(log.action, 'fold');
  assert.ok(log.tokensAfter <= 6000, `tokensAfter=${log.tokensAfter}`);
});

test('keepTurns 下限 5：传 3 仍然保留 5 轮，传 5 正常保存', async () => {
  const { ctx, calls, emit } = makeCtx({ cfg: { keepTurns: 3 } });
  activate(ctx);
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  assert.equal(calls.compactions[0].input.firstKeptEntryId, 'u7');
  assert.equal(calls.logs[0].keepTurns, 5);

  const five = makeCtx({ cfg: { keepTurns: 5 } });
  activate(five.ctx);
  five.emit(ev);
  assert.ok(await waitFor(() => five.calls.logs.length > 0));
  assert.equal(five.calls.compactions[0].input.firstKeptEntryId, 'u7');
  assert.equal(five.calls.logs[0].keepTurns, 5);
});

test('会话忙碌时不写回', async () => {
  let busy = true;
  const { ctx, calls, emit } = makeCtx({ busy: () => busy });
  activate(ctx);
  emit(ev);
  await wait(30);
  assert.equal(calls.compactions.length, 0);
  busy = false;
});

test('dispose 取消订阅', async () => {
  const { ctx, calls, emit } = makeCtx();
  const handle = activate(ctx);
  handle.dispose();
  emit(ev);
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
    cfg: { thresholdPercent: 50, keepTurns: 5, summaryModel: 'demo/small', maxRetries: 0 },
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
  emit(ev);
  assert.ok(await waitFor(() => calls.logs.length > 0));
  handle.dispose();
  assert.equal(asyncCalls, 1);
  assert.equal(syncCalls, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\[ASYNC_MASK\]/);
  assert.ok(!prompts[0].includes('SECRET_TOKEN'));
});
