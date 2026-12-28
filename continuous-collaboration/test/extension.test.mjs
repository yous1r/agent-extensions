import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  prepareSceneTurn, phaseOf, calibrateEstimatedTokens, maxRoundsOf, roundThresholdsOf,
  targetAssistantRoundsOf, targetUserTurnsOf, handoffMinUserTurnsOf, expectedStopKindOf,
  AUTO_HANDOFF_PREFIX, AUTO_CONTINUE_PREFIX, HANDOFF_RESUME_PROMPT, TARGET_WINDOW, TARGET_MAX_CALLS,
  MIN_ROUND_LIMIT, MAX_ROUND_LIMIT, DEFAULT_TARGET_ASSISTANT_ROUNDS, DEFAULT_TARGET_USER_TURNS,
} from '../extension.mjs';

const config = { targetModel: 'primary/model', authorizedShortModel: 'backup/model' };
const start = (text, previous, overrides) => prepareSceneTurn({ text, previous, config: { ...config, ...overrides } });
const next = { estimatedTokens: 1000, contextWindow: 500000 };

test('首轮备用显式授权、正文指示与旧会话授权撤销', () => {
  for (const authorizedShortModel of ['', 'primary/another', 'PRIMARY/other', 'bare']) {
    assert.match(start('按钮变蓝', undefined, { authorizedShortModel }).deny, /授权/);
  }
  assert.equal(start('【本次目标】按钮变蓝').model, 'primary/model');
  assert.equal(start('完整实现功能').model, 'primary/model');
  assert.equal(start('审视当前项目并给中肯的意见，有什么不足应该如何优化，欠缺什么功能').model, 'primary/model');
  assert.equal(start('修复登录页切换标签后滚动位置丢失的问题').model, 'primary/model');
  assert.equal(start(HANDOFF_RESUME_PROMPT).model, 'primary/model');
  assert.equal(start('把登录按钮颜色改成蓝色').model, 'backup/model');
  assert.equal(start('【本次备用】完整实现功能').model, 'backup/model');
  const plan = start('按钮变蓝');
  const { state } = plan.beforeRequest(next);
  assert.equal(state.model, 'backup/model');
  assert.equal(state.userTurns, 1);
  assert.equal(start('追加：改成红色', state).model, 'backup/model');
  assert.match(start('【本次目标】换模型', state).deny, /不能改发/);
  assert.match(start('追加', state, { authorizedShortModel: '' }).deny, /授权/);
  assert.match(start('追加', { ...state, calls: -1 }).deny, /损坏/);
  assert.match(prepareSceneTurn({ config, text: '追加', resumed: true }).deny, /缺失/);
});

test('实测校准估算：避免字节/2 虚高 2.5 倍导致仅 4 次调用就被误判 184K 提前停下', () => {
  // 无校准时原样返回；校准系数夹紧在 0.35~1.0
  assert.equal(calibrateEstimatedTokens(184000, undefined), 184000);
  assert.equal(calibrateEstimatedTokens(184000, 450), 82800);
  assert.equal(calibrateEstimatedTokens(184000, 100), 184000);

  const plan = start('审视当前项目并给中肯的意见');
  // 第 1 次调用：原始估算 100K，但上游实测只有 38K（约 0.38 倍）
  const r1 = plan.beforeRequest({ estimatedTokens: 100000, contextWindow: 250000 });
  assert.equal(r1.stop, undefined);
  assert.equal(r1.state.used, 100000);
  const a1 = plan.afterAssistant({ inputTokens: 37000, outputTokens: 1000 });
  assert.equal(a1.state.used, 38000);
  assert.equal(a1.state.source, 'measured');
  // 校准系数 = ceil(38000 * 1100 / 100000) = 418 permille（0.418 倍）
  assert.equal(a1.state.calibPermille, 418);

  // 第 2 次调用：原始估算涨到 184177（旧逻辑会直接误判 184K 收口/停下），校准后约 77K（正常）
  const r2 = plan.beforeRequest({ estimatedTokens: 184177, contextWindow: 250000 });
  assert.equal(r2.stop, undefined);
  assert.equal(r2.state.used, Math.ceil((184177 * 418) / 1000));
  assert.equal(r2.state.phase, '正常');
});

test('圆桌预算：220K 上下文与 <90 轮（86 轮硬停），第 1 轮渐进软引导不粗暴打断正文', () => {
  assert.equal(TARGET_WINDOW, 220000);
  assert.equal(TARGET_MAX_CALLS, 86);
  for (const [calls, used, phase] of [
    [59, 153999, '正常'], [60, 0, '预警'], [0, 154000, '预警'],
    [72, 0, '收口'], [71, 176000, '收口'], [80, 0, '最终交接'], [0, 198000, '最终交接'],
    [85, 208999, '最终交接'], [86, 0, '仅本地'], [0, 209000, '仅本地'],
  ]) {
    assert.equal(phaseOf({ calls, used, window: TARGET_WINDOW }), phase);
  }
  // 第 1 轮用户提问：20 次调用起提醒阶段收口请主持人确认，但不在 50 次强行抛错掐断模型回复
  const turn1 = start('需求文档');
  assert.match(turn1.systemPrompt, /圆桌会议/);
  assert.match(turn1.systemPrompt, /HANDOFF\.md/);
  assert.match(turn1.systemPrompt, /建议发送：/);
  assert.match(turn1.systemPrompt, /不得代为发送或伪造互动/);
  const initialHint = turn1.hint();
  assert.match(initialHint, /第 1 场/);
  assert.match(initialHint, /本场上限 86 次/);
  assert.doesNotMatch(initialHint, /已预记/, 'hint 不得包含每请求递增的 calls 计数');
  let wrappedHint;
  let state1;
  for (let i = 1; i <= 25; i++) {
    const r = turn1.beforeRequest(next);
    assert.equal(r.state.calls, i);
    assert.equal(r.state.userTurns, 1);
    assert.equal(r.state.roundNumber, 1);
    assert.equal(r.state.window, TARGET_WINDOW);
    assert.equal(r.stop, undefined);
    if (i < 20) {
      assert.equal(turn1.hint(), initialHint, `第 ${i} 次调用未到阶段收口阈值，hint 应保持不变`);
    } else if (i === 20) {
      wrappedHint = turn1.hint();
      assert.notEqual(wrappedHint, initialHint);
      assert.match(wrappedHint, /请立刻阶段收口.*第 2 轮/);
    } else {
      assert.equal(turn1.hint(), wrappedHint, `第 ${i} 次调用仍处于收口引导区间，hint 应保持不变`);
    }
    if (i !== 2) state1 = turn1.afterAssistant({ inputTokens: 1100, outputTokens: 40 }).state;
    else state1 = r.state;
  }

  // 第 2 轮主持人确认：正常继续直至 72 轮收口和 86 轮保护线（严格 < 90 轮）
  const turn2 = start('确认方案，继续实现', state1);
  assert.equal(turn2.model, config.targetModel);
  for (let i = 26; i <= 86; i++) {
    const r = turn2.beforeRequest(next);
    assert.equal(r.state.calls, i);
    assert.equal(r.state.userTurns, 2);
    assert.equal(r.stop, undefined);
    if (i === 72) {
      assert.match(turn2.hint(), /HANDOFF\.md/);
      assert.match(start('新任务', r.state).deny, /收口/);
      assert.equal(start('【收尾】测试', r.state).model, config.targetModel);
    }
    turn2.afterAssistant({ inputTokens: 1100, outputTokens: 40 });
  }
  const blocked = turn2.beforeRequest(next);
  assert.match(blocked.stop, /保护线/);
  assert.equal(blocked.state.calls, 86);
  assert.equal(blocked.state.assistants, 85);
  assert.equal(blocked.state.window, TARGET_WINDOW);
  assert.match(start('【收尾】验收', blocked.state).deny, /保护线/);

  const small = start('小改');
  assert.equal(small.beforeRequest({ estimatedTokens: 9499, contextWindow: 10000 }).state.calls, 1);
  const smallNext = small.beforeRequest({ estimatedTokens: 9500, contextWindow: 10000 });
  assert.equal(smallNext.stop, undefined, '备用模型不套用目标模型 220K/86 轮保护线');
  assert.equal(smallNext.state.phase, '备用模型（不适用目标模型上限）');
});

test('圆桌轮次上限可配 20~90：阈值按比例缩放、非法值回落默认 86、达到配置上限后硬停并自动交接', () => {
  assert.equal(TARGET_MAX_CALLS, 86);
  assert.equal(MIN_ROUND_LIMIT, 20);
  assert.equal(MAX_ROUND_LIMIT, 90);
  assert.equal(maxRoundsOf({}), 86);
  assert.equal(maxRoundsOf({ maxRounds: 20 }), 20);
  assert.equal(maxRoundsOf({ maxRounds: 90 }), 90);
  for (const bad of [19, 91, 45.5, '45', -1, null]) {
    assert.equal(maxRoundsOf({ maxRounds: bad }), 86, `非法 maxRounds=${String(bad)} 应回落 86`);
  }
  assert.deepEqual(roundThresholdsOf(86), [[60, 70], [72, 80], [80, 90], [86, 95]]);
  assert.deepEqual(roundThresholdsOf(20), [[14, 70], [17, 80], [19, 90], [20, 95]]);
  assert.deepEqual(roundThresholdsOf(90), [[63, 70], [75, 80], [84, 90], [90, 95]]);

  // 20 轮：调用阈值 14/17/19/20，上下文百分比阈值仍为 70/80/90/95
  for (const [calls, used, phase] of [
    [13, 0, '正常'], [14, 0, '预警'], [0, 154000, '预警'],
    [17, 0, '收口'], [16, 175999, '预警'], [0, 176000, '收口'], [19, 0, '最终交接'], [0, 198000, '最终交接'],
    [19, 208999, '最终交接'], [20, 0, '仅本地'], [0, 209000, '仅本地'],
  ]) {
    assert.equal(phaseOf({ calls, used, window: TARGET_WINDOW, maxRounds: 20 }), phase);
  }

  const plan = start('整体重构', undefined, { maxRounds: 20 });
  assert.match(plan.systemPrompt, /17~19 轮自动交接规范/);
  assert.match(plan.systemPrompt, /20 轮硬上限/);
  const initial20Hint = plan.hint();
  assert.match(initial20Hint, /本场上限 20 次/);
  assert.doesNotMatch(initial20Hint, /已预记/);
  let wrapped = false;
  for (let i = 1; i <= 20; i++) {
    const r = plan.beforeRequest(next);
    assert.equal(r.stop, undefined);
    assert.equal(r.state.calls, i);
    assert.equal(r.state.maxRounds, 20);
    if (i < 5) assert.equal(plan.hint(), initial20Hint, `第 ${i} 次调用未到 20 轮缩放的收口阈值，hint 应保持不变`);
    if (!wrapped && i >= 5) {
      assert.match(plan.hint(), /请立刻阶段收口.*第 2 轮/);
      wrapped = true;
    }
    plan.afterAssistant({ inputTokens: 1000, outputTokens: 20 });
  }
  assert.equal(wrapped, true);
  const blocked = plan.beforeRequest(next);
  assert.match(blocked.stop, /20 轮\/220K 保护线/);
  assert.equal(blocked.state.calls, 20);
  assert.equal(blocked.state.phase, '仅本地');
  assert.equal(blocked.state.maxRounds, 20);

  // 90 轮上限同样生效，达到 90 前允许、之后硬停
  const plan90 = start('整体重构', undefined, { maxRounds: 90 });
  for (let i = 1; i <= 90; i++) {
    const r = plan90.beforeRequest(next);
    assert.equal(r.stop, undefined);
    plan90.afterAssistant({ inputTokens: 1000, outputTokens: 20 });
  }
  const blocked90 = plan90.beforeRequest(next);
  assert.match(blocked90.stop, /90 轮\/220K 保护线/);
  assert.equal(blocked90.state.calls, 90);
  assert.equal(blocked90.state.phase, '仅本地');

  // 非法配置回落默认 86
  const invalid = start('整体重构', undefined, { maxRounds: 19 });
  assert.match(invalid.systemPrompt, /86 轮硬上限/);
  assert.equal(invalid.beforeRequest(next).state.maxRounds, 86);

  // 旧会话缺少 maxRounds 时按 86 校验通过；配置变更到有效范围后下一轮按新上限更新状态
  const legacy = start('整体重构');
  const legacyState = legacy.beforeRequest(next).state;
  delete legacyState.maxRounds;
  const migrated = start('继续实现', legacyState, { maxRounds: 20 });
  assert.equal(migrated.deny, undefined);
  assert.equal(migrated.beforeRequest(next).state.maxRounds, 20);

  // 插件 manifest 声明 maxRounds（20..90 整数，默认 86）
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.config.schema.maxRounds.type, 'number');
  assert.equal(manifest.config.schema.maxRounds.default, 86);
  assert.equal(manifest.config.schema.maxRounds.min, 20);
  assert.equal(manifest.config.schema.maxRounds.max, 90);
  assert.equal(manifest.config.schema.maxRounds.integer, true);
});

test('自动继续续推：允许收口阶段留在当前会话，且不增加真实主持人交互轮数', () => {
  const cfg = { ...config, maxRounds: 25 };
  const first = prepareSceneTurn({ text: '整体重构', config: cfg });
  const s1 = first.beforeRequest(next).state;
  const second = prepareSceneTurn({ text: '确认方案，继续实现', config: cfg, previous: s1 });
  const s2 = second.beforeRequest(next).state;
  assert.equal(s2.userTurns, 2);
  assert.equal(s2.calls, 2);
  const earlyCalls = 21;
  const earlyPhase = phaseOf({ ...s2, calls: earlyCalls, maxRounds: 25 });
  assert.equal(earlyPhase, '收口');
  const earlyState = { ...s2, calls: earlyCalls, maxRounds: 25, phase: earlyPhase };
  const continued = prepareSceneTurn({
    text: `${AUTO_CONTINUE_PREFIX}当前助手回复 8/15，尚未达到本场最小助手回复轮次；请留在当前会话继续推进未完成任务。`,
    config: cfg,
    previous: earlyState,
  });
  assert.equal(continued.deny, undefined);
  const nextState = continued.beforeRequest(next).state;
  assert.equal(nextState.userTurns, 2, '自动继续不是新的真实主持人交互');
  assert.equal(nextState.calls, 22);
  assert.equal(nextState.roundNumber, s2.roundNumber);
  assert.equal(nextState.handoffCount, s2.handoffCount);
  assert.equal(nextState.maxRounds, 25);
  assert.equal(nextState.phase, phaseOf(nextState));
  // 备用模型场次不接受自动继续前缀
  const shortPlan = start('按钮变蓝');
  const shortState = shortPlan.beforeRequest(next).state;
  assert.match(
    prepareSceneTurn({ text: `${AUTO_CONTINUE_PREFIX}继续`, config, previous: shortState }).deny,
    /仅目标模型/,
  );
});

test('圆桌多场自动接棒：强制校验 userTurns >= 2、递增场次 roundNumber 与连续上限，手工交接重置计数', () => {
  const t1 = start('整体重构');
  const s1 = t1.beforeRequest(next).state;
  assert.equal(s1.roundNumber, 1);
  assert.equal(s1.handoffCount, 0);
  assert.equal(s1.maxHandoffs, 10);
  // 源场次仅 1 轮交互：禁止自动开启下一场
  assert.match(
    prepareSceneTurn({ text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`, config, source: { sessionId: 'sess-1', state: s1 } }).deny,
    /不足 2 轮/,
  );

  // 第 2 轮完成后，还需助手回复达到最小轮次（默认 15）才允许自动开启第 2 场
  const t2 = start('继续实现', s1);
  let s2 = t2.beforeRequest(next).state;
  assert.equal(s2.userTurns, 2);
  assert.match(
    prepareSceneTurn({ text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`, config, source: { sessionId: 'sess-1', state: s2 } }).deny,
    /助手回复不足 15 轮/,
  );
  for (let i = 0; i < 15; i++) {
    s2 = t2.beforeRequest(next).state;
    s2 = t2.afterAssistant({}).state;
  }
  assert.equal(s2.assistants, 15);
  assert.equal(s2.calls, 17);
  assert.ok(s2.calls < s2.maxRounds, '尚未接近最大允许轮次也应允许自动交接，maxRounds 不是必须跑满的目标');

  const auto1 = prepareSceneTurn({
    text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
    config: { ...config, maxAutoHandoffs: 2 },
    source: { sessionId: 'sess-1', state: s2 },
  });
  assert.equal(auto1.model, config.targetModel);
  const a1s1 = auto1.beforeRequest(next).state;
  assert.equal(a1s1.autoHandoffCount, 1);
  assert.equal(a1s1.roundNumber, 2);
  assert.equal(a1s1.sourceSessionId, 'sess-1');

  const t3 = start('继续', a1s1, { maxAutoHandoffs: 2 });
  let a1s2 = t3.beforeRequest(next).state;
  for (let i = 0; i < 15; i++) {
    a1s2 = t3.beforeRequest(next).state;
    a1s2 = t3.afterAssistant({}).state;
  }
  const auto2 = prepareSceneTurn({
    text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
    config: { ...config, maxAutoHandoffs: 2 },
    source: { sessionId: 'sess-2', state: a1s2 },
  });
  const t4 = start('继续', auto2.beforeRequest(next).state, { maxAutoHandoffs: 2 });
  let a2s2 = t4.beforeRequest(next).state;
  for (let i = 0; i < 15; i++) {
    a2s2 = t4.beforeRequest(next).state;
    a2s2 = t4.afterAssistant({}).state;
  }
  assert.equal(a2s2.autoHandoffCount, 2);
  assert.equal(a2s2.roundNumber, 3);

  // 超过 maxAutoHandoffs=2 后拒绝继续自动接棒
  assert.match(
    prepareSceneTurn({
      text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
      config: { ...config, maxAutoHandoffs: 2 },
      source: { sessionId: 'sess-3', state: a2s2 },
    }).deny,
    /连续自动接棒上限/,
  );

  // 关闭 autoHandoff 开关时同样拒绝自动接棒
  assert.match(
    prepareSceneTurn({
      text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
      config: { ...config, autoHandoff: false },
      source: { sessionId: 'sess-1', state: s2 },
    }).deny,
    /连续自动接棒上限/,
  );

  // 人工手工交接不受上限限制，重置 autoHandoffCount 为 0 但延续场次号
  const manual = prepareSceneTurn({
    text: '请按交接继续剩余验证',
    config: { ...config, maxAutoHandoffs: 2 },
    source: { sessionId: 'sess-3', state: a2s2 },
  });
  const mState = manual.beforeRequest(next).state;
  assert.equal(mState.autoHandoffCount, 0);
  assert.equal(mState.roundNumber, 4);
  assert.equal(mState.handoffCount, 3);
});

test('单链最大交接次数：自动/一键/手工交接累计受限，达到后拒绝继续且可提高配置', () => {
  const cfg = { ...config, maxHandoffs: 2 };
  const s1 = start('整体重构', undefined, { maxHandoffs: 2 }).beforeRequest(next).state;
  assert.equal(s1.handoffCount, 0);
  assert.equal(s1.maxHandoffs, 2);
  const s1b = start('继续实现', s1, { maxHandoffs: 2 }).beforeRequest(next).state;

  // 第 1 次手工交接：计数变为 1
  const first = prepareSceneTurn({ text: '请按交接继续', config: cfg, source: { sessionId: 'sess-1', state: s1b } });
  assert.equal(first.deny, undefined);
  const h1 = first.beforeRequest(next).state;
  assert.equal(h1.handoffCount, 1);
  assert.equal(h1.roundNumber, 2);
  assert.equal(h1.maxHandoffs, 2);

  // 第 2 次交接（任意模式）计数变为 2
  const second = prepareSceneTurn({ text: '继续', config: cfg, source: { sessionId: 'sess-2', state: h1 } });
  assert.equal(second.deny, undefined);
  const h2 = second.beforeRequest(next).state;
  assert.equal(h2.handoffCount, 2);
  assert.equal(h2.roundNumber, 3);

  // 达到 maxHandoffs=2 后，手工与自动交接均被总上限拒绝（即使 maxAutoHandoffs 仍有余量）
  assert.match(
    prepareSceneTurn({ text: '继续', config: cfg, source: { sessionId: 'sess-3', state: h2 } }).deny,
    /单链最大交接次数（2 次）/,
  );
  assert.match(
    prepareSceneTurn({
      text: `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
      config: cfg,
      source: { sessionId: 'sess-3', state: h2 },
    }).deny,
    /单链最大交接次数（2 次）/,
  );

  // 提高上限后可继续交接并保留既有计数
  const raised = prepareSceneTurn({ text: '继续', config: { ...config, maxHandoffs: 3 }, source: { sessionId: 'sess-3', state: h2 } });
  assert.equal(raised.deny, undefined);
  const raisedState = raised.beforeRequest(next).state;
  assert.equal(raisedState.handoffCount, 3);
  assert.equal(raisedState.maxHandoffs, 3);

  // 非法/缺失配置回退默认 10；新建独立任务链从 0 重新计数
  assert.equal(start('整体重构', undefined, { maxHandoffs: 0 }).beforeRequest(next).state.maxHandoffs, 10);
  assert.equal(start('整体重构', undefined, { maxHandoffs: 101 }).beforeRequest(next).state.maxHandoffs, 10);
});

test('目标模型与备用模型按各自配置独立透传思考强度，留空或非法值不覆盖', () => {
  assert.equal(start('【本次目标】按钮变蓝').thinkingLevel, 'medium');
  assert.equal(start('按钮变蓝').thinkingLevel, 'medium');
  assert.equal(
    start('【本次目标】按钮变蓝', undefined, { targetThinkingLevel: 'max', authorizedShortThinkingLevel: 'low' }).thinkingLevel,
    'max',
  );
  assert.equal(
    start('按钮变蓝', undefined, { targetThinkingLevel: 'max', authorizedShortThinkingLevel: 'low' }).thinkingLevel,
    'low',
  );
  assert.equal(
    start('【本次目标】按钮变蓝', undefined, { targetThinkingLevel: '  ultra  ' }).thinkingLevel,
    'ultra',
  );
  assert.equal(
    start('【本次目标】按钮变蓝', undefined, { targetThinkingLevel: 'bad value' }).deny,
    '配置的思考强度无效，请清空或从模型支持的档位中选择。',
  );
});


test('最小助手/交互线可配 1..90/1..10：缺省与非法值回落默认 15/2，写入状态并驱动提示', () => {
  assert.equal(DEFAULT_TARGET_ASSISTANT_ROUNDS, 15);
  assert.equal(DEFAULT_TARGET_USER_TURNS, 2);
  assert.equal(targetAssistantRoundsOf({}), 15);
  assert.equal(targetAssistantRoundsOf({ targetAssistantRounds: 18 }), 18);
  assert.equal(targetAssistantRoundsOf({ targetAssistantRounds: 90 }), 90);
  for (const bad of [0, 91, 1.5, '18', null]) {
    assert.equal(targetAssistantRoundsOf({ targetAssistantRounds: bad }), 15, `非法助手目标 ${String(bad)} 回落 15`);
  }
  assert.equal(targetUserTurnsOf({}), 2);
  assert.equal(targetUserTurnsOf({ targetUserTurns: 1 }), 1);
  assert.equal(targetUserTurnsOf({ targetUserTurns: 5 }), 5);
  for (const bad of [0, 11, 2.5, '3', null]) {
    assert.equal(targetUserTurnsOf({ targetUserTurns: bad }), 2, `非法交互目标 ${String(bad)} 回落 2`);
  }
  assert.equal(handoffMinUserTurnsOf({ targetUserTurns: 1 }), 1);
  assert.equal(handoffMinUserTurnsOf({ targetUserTurns: 5 }), 5);
  assert.equal(handoffMinUserTurnsOf({}), 2);

  const cfg = { ...config, targetAssistantRounds: 20, targetUserTurns: 3 };
  const plan = prepareSceneTurn({ text: '整体重构', config: cfg });
  assert.match(plan.systemPrompt, /至少完成 3 次真实主持人交互、20 条助手回复/);
  const s1 = plan.beforeRequest(next).state;
  assert.equal(s1.targetAssistantRounds, 20);
  assert.equal(s1.targetUserTurns, 3);
  // 未达 3 次交互前，收口阶段仍放行主持人新输入（不锁死）
  const s2 = start('继续实现', s1, { targetAssistantRounds: 20, targetUserTurns: 3 }).beforeRequest(next).state;
  assert.equal(s2.userTurns, 2);
  assert.equal(s2.targetAssistantRounds, 20);
  assert.equal(s2.targetUserTurns, 3);
  // 旧状态缺字段兼容，下一次发送按新配置落盘
  const legacyState = { ...s1 };
  delete legacyState.targetAssistantRounds;
  delete legacyState.targetUserTurns;
  const migrated = start('继续实现', legacyState, { targetAssistantRounds: 18, targetUserTurns: 4 });
  assert.equal(migrated.deny, undefined);
  assert.equal(migrated.beforeRequest(next).state.targetAssistantRounds, 18);
  assert.equal(migrated.beforeRequest(next).state.targetUserTurns, 4);

  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.config.schema.targetAssistantRounds.type, 'number');
  assert.equal(manifest.config.schema.targetAssistantRounds.default, 15);
  assert.equal(manifest.config.schema.targetAssistantRounds.min, 1);
  assert.equal(manifest.config.schema.targetAssistantRounds.max, 90);
  assert.equal(manifest.config.schema.targetAssistantRounds.integer, true);
  assert.equal(manifest.config.schema.targetUserTurns.type, 'number');
  assert.equal(manifest.config.schema.targetUserTurns.default, 2);
  assert.equal(manifest.config.schema.targetUserTurns.min, 1);
  assert.equal(manifest.config.schema.targetUserTurns.max, 10);
  assert.equal(manifest.config.schema.targetUserTurns.integer, true);
});

test('达到上限轮次或上下文超限按预期终止：expectedStop 标记 halted 且不产生错误路径', () => {
  assert.equal(expectedStopKindOf('目标模型已到 86 轮/220K 保护线，本次未发送。请按纪要交接至下一场圆桌。'), 'limit');
  assert.equal(expectedStopKindOf('目标模型已到保护线，请使用本地交接整理。'), 'limit');
  for (const message of [
    'context_length_exceeded: input too long',
    'This model\'s maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.',
    'prompt is too long: 210000 tokens > 200000 maximum',
    'The input token count (250000) exceeds the maximum number of tokens allowed (200000)',
    '上下文长度超出最大限制',
    '输入超过最大上下文窗口',
  ]) {
    assert.equal(expectedStopKindOf(message), 'context', message);
  }
  assert.equal(expectedStopKindOf('场景计量保存失败，已停止请求'), null);
  assert.equal(expectedStopKindOf('Upstream returned 503'), null);
  assert.equal(expectedStopKindOf('场景仅允许文本，已阻止媒体或附件出站'), null);

  const plan = start('整体重构');
  for (let i = 1; i <= 86; i++) {
    const r = plan.beforeRequest(next);
    assert.equal(r.stop, undefined);
    plan.afterAssistant({ inputTokens: 1000, outputTokens: 20 });
  }
  const blocked = plan.beforeRequest(next);
  assert.match(blocked.stop, /保护线/);
  const expectedLimit = plan.expectedStop(blocked.stop);
  assert.equal(expectedLimit.state.halted, 'limit');
  assert.equal(expectedLimit.state.phase, '仅本地');
  assert.equal(phaseOf(expectedLimit.state), '仅本地');

  const plan2 = start('整体重构');
  const s1 = plan2.beforeRequest(next).state;
  const expectedContext = plan2.expectedStop('context_length_exceeded');
  assert.equal(expectedContext.state.halted, 'context');
  assert.equal(expectedContext.state.phase, '仅本地');
  assert.equal(phaseOf({ ...expectedContext.state, maxRounds: 86 }), '仅本地');
  // 预期终止后的旧场次不再接收新请求
  assert.match(start('继续', expectedContext.state).deny, /保护线/);
  // 备用模型场次不按目标模型上限/上下文保护分类
  const shortPlan = start('按钮变蓝');
  assert.equal(shortPlan.expectedStop('context_length_exceeded'), null);
  assert.equal(shortPlan.expectedStop(`目标模型已到 86 轮/220K 保护线`), null);
  assert.equal(start('继续', s1).deny, undefined);
});


test('运行中插话统计：onUserSteer 逐条计入真实用户交互，不重复累加调用/助手计数', () => {
  const plan = start('整体重构');
  const s1 = plan.beforeRequest(next).state;
  assert.equal(s1.userTurns, 1);
  assert.equal(s1.calls, 1);
  assert.equal(s1.assistants, 0);
  const steer1 = plan.onUserSteer({ text: '先核对控制台接入，不要直接走 godot' }).state;
  assert.equal(steer1.userTurns, 2);
  assert.equal(steer1.calls, 1, '插话受理本身不虚增模型调用数');
  assert.equal(steer1.assistants, 0);
  assert.equal(steer1.phase, phaseOf({ ...steer1, maxRounds: steer1.maxRounds }));
  const r2 = plan.beforeRequest(next).state;
  assert.equal(r2.calls, 2, '插话后的下一次模型出站才计调用');
  assert.equal(r2.userTurns, 2);
  const a2 = plan.afterAssistant({}).state;
  assert.equal(a2.assistants, 1);
  assert.equal(a2.userTurns, 2);
  // 第二条插话继续逐条 +1，不影响 calls/assistants 既有值
  const steer2 = plan.onUserSteer({ text: '接口按项目现有风格保持一致' }).state;
  assert.equal(steer2.userTurns, 3);
  assert.equal(steer2.calls, 2);
  assert.equal(steer2.assistants, 1);
  // 备用模型场次同样统计真实输入
  const shortPlan = start('按钮变蓝');
  shortPlan.beforeRequest(next);
  assert.equal(shortPlan.onUserSteer({ text: '改成红色' }).state.userTurns, 2);
});
