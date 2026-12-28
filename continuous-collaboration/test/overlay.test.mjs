import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  scopeOf, belongs, groupRequests, loadRequests, handoffText, previewLatest, rollbackOne,
  detectHandoffReady, shouldAutoHandoff, autoHandoffText, autoContinueText, quickHandoffText, pendingDecisionState,
  handoffCountOf, maxHandoffsOf, handoffLimitReached, maxRoundsOf,
  targetAssistantRoundsOf, targetUserTurnsOf, handoffMinUserTurnsOf, qualificationOf,
  chainStopKey, AUTO_HANDOFF_PREFIX, AUTO_CONTINUE_PREFIX, HANDOFF_RESUME_PROMPT,
} from '../overlay.js';
import { prepareSceneTurn } from '../extension.mjs';

const scope = { sceneId: 'ext-continuous-collaboration', sessionId: 'session-a', convKey: 'view-1',
  hostInstanceId: 'host-A', hostId: 'server', projectPath: '/Case' };
const meta = { ...scope, scene: scope.sceneId, id: scope.sessionId, updatedAt: '1' };
const entries = [
  { role: 'user', text: '修改标题', messageId: 'a' },
  { role: 'assistant', segments: [{ kind: 'thinking', text: 'private' }, { kind: 'text', text: '测试 8/8 通过' }], checkpointId: 'one' },
  { role: 'user', text: '选择 A', answerMessageId: 'd', messageId: 'b' },
  { role: 'assistant', text: 'done', checkpointId: 'two' },
  { role: 'user', text: '补充：再加个断言', messageId: 'c' },
  { role: 'assistant', text: 'done', checkpointId: 'three' },
  { role: 'user', text: 'key=do-not-copy', messageId: 'd' },
  { role: 'assistant', checkpointId: 'hidden', partial: true },
];

test('分页核对同宿主实例、场景及项目，不信任别名、只读视图或跨页变化', async () => {
  assert.deepEqual(scopeOf(scope), scope);
  assert.equal(scopeOf({ ...scope, readonly: true }), null);
  assert.equal(belongs({ ...meta, hostInstanceId: 'host-B' }, scope), false);
  assert.equal(belongs({ ...meta, projectPath: '/case' }, scope), false);
  const page = (start, overrides) => ({ sessionId: scope.sessionId, meta: { ...meta, ...overrides }, start,
    entries: start ? entries.slice(4) : entries.slice(0, 4) });
  const loaded = await loadRequests(scope, async url => page(url.includes('before=4') ? 0 : 4));
  assert.equal(loaded.length, 7);
  assert.doesNotMatch(JSON.stringify(loaded), /private|hidden/);
  for (const mismatch of [{ id: 'other' }, { hostInstanceId: 'host-C' }, { scene: 'coding' }, { updatedAt: '2' }]) {
    await assert.rejects(loadRequests(scope, async url => url.includes('before=4') ? page(0, mismatch) : page(4)), /归属/);
  }
});

test('答复和追加归组，支持手动拆并；交接仅提取可见的测试计数，不复制敏感正文', () => {
  const groups = groupRequests(entries);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].checkpoints, ['three', 'two', 'one']);
  assert.equal(groups[1].checkpoints.length, 0);
  assert.equal(groupRequests(entries, { c: false }).length, 3);
  assert.equal(groupRequests(entries, { d: true }).length, 1);
  assert.match(handoffText(scope, groups[0]), /测试 8\/8/);
  assert.doesNotMatch(handoffText(scope, groups[1]), /private|do-not-copy/);
});

test('只预览最新未回滚的本会话检查点，一次确认只恢复一个，冲突或换场不前移', async () => {
  const done = new Set();
  const group = groupRequests(entries)[0];
  const get = async url => url.includes('/diff') ? { diffs: [{ path: 'file', status: 'modified' }] }
    : { checkpoints: group.checkpoints.map(id => ({ ...scope, id })) };
  const preview = await previewLatest(scope, group, done, get);
  assert.equal(preview.id, 'three');
  const send = async (path, init) => {
    assert.match(path, /three\/rollback$/);
    assert.deepEqual(JSON.parse(init.body), { hostId: 'server' });
    return { restored: ['file'], deleted: [] };
  };
  await assert.rejects(rollbackOne({ ...scope, sessionId: 'session-z' }, preview, group, done, send), /过期/);
  await assert.rejects(rollbackOne(scope, preview, group, done, async () => { throw Error('409'); }), /409/);
  assert.equal(done.size, 0);
  await rollbackOne(scope, preview, group, done, send);
  await assert.rejects(rollbackOne(scope, preview, group, done, send), /过期/);
  assert.equal((await previewLatest(scope, group, done, get)).id, 'two');
  await assert.rejects(previewLatest(scope, group, done, async url => url.includes('/diff')
    ? { diffs: [{ diverged: true }] } : get(url)), /冲突/);
  await assert.rejects(previewLatest({ ...scope, sessionId: 'branch-id' }, group, done, get), /归属/);
});

test('接续仅关联源会话，独立计数且不能用配置变化将历史改发其他模型', () => {
  const config = { targetModel: 'a/m', authorizedShortModel: 'b/m' };
  const plan = prepareSceneTurn({ text: '小需求', config });
  const input = { contextWindow: 50000, estimatedTokens: 4000 };
  plan.beforeRequest(input);
  const { state } = plan.beforeRequest(input);
  const source = { sessionId: scope.sessionId, state };
  const next = prepareSceneTurn({ text: '整体重构', config, source });
  assert.equal(next.model, 'b/m');
  const fresh = next.beforeRequest(input).state;
  assert.equal(fresh.calls, 1);
  assert.equal(fresh.sourceSessionId, scope.sessionId);
  assert.match(prepareSceneTurn({ text: '新会话', config: { ...config, authorizedShortModel: 'c/m' }, source }).deny, /授权/);
});

test('自动交接判断：满足最小助手回复轮次与最小用户交互即可交接，不等待最大允许轮次；保护线兜底', () => {
  const readyRows = [
    { role: 'user', text: '任务一' },
    { role: 'assistant', text: `已完成首阶段并落盘 HANDOFF.md。\n${HANDOFF_RESUME_PROMPT}` },
  ];
  assert.equal(detectHandoffReady(readyRows), true);
  assert.equal(detectHandoffReady([{ role: 'assistant', text: '只是顺便提到了 HANDOFF.md 的路径' }]), false);

  const baseState = { route: 'target', phase: '收口', calls: 78, maxRounds: 86, assistants: 20, userTurns: 2,
    autoHandoff: true, autoHandoffCount: 0, maxAutoHandoffs: 3 };
  const reachedState = { ...baseState, calls: 86 };
  // 历史回看（未经历 busy）不误触
  assert.equal(shouldAutoHandoff({ state: reachedState, rows: readyRows, seenBusy: false, alreadySubmitted: false }).trigger, false);
  // 已提交过不重复触发
  assert.equal(shouldAutoHandoff({ state: reachedState, rows: readyRows, seenBusy: true, alreadySubmitted: true }).trigger, false);

  // 回归（截图场景）：85/90 只是最大允许轮次，最小回复与交互已满足时可直接按 HANDOFF.md 交接，不再自动继续
  const at85 = shouldAutoHandoff({
    state: { ...baseState, calls: 85, maxRounds: 90, assistants: 85 },
    rows: readyRows, seenBusy: true, alreadySubmitted: false,
  });
  assert.deepEqual(at85, { trigger: true, mode: 'handoff-doc' });

  // 最小助手回复未达标（10/15）：提前落盘 HANDOFF.md 返回当前会话继续一轮信号
  const early = shouldAutoHandoff({
    state: { ...baseState, assistants: 10 },
    rows: readyRows, seenBusy: true, alreadySubmitted: false,
  });
  assert.equal(early.trigger, false);
  assert.equal(early.continueCurrent, true);
  assert.equal(early.assistants, 10);
  assert.equal(early.minAssistantRounds, 15);
  assert.match(early.reason, /最小助手回复轮次（10\/15）/);

  // 用户不足 2 轮拦截
  const turn1Blocked = shouldAutoHandoff({ state: { ...baseState, userTurns: 1 }, rows: readyRows, seenBusy: true, alreadySubmitted: false });
  assert.equal(turn1Blocked.trigger, false);
  assert.match(turn1Blocked.reason, /不足 2 轮/);

  // 达到连续自动交接上限拦截
  const limitBlocked = shouldAutoHandoff({ state: { ...reachedState, autoHandoffCount: 3 }, rows: readyRows, seenBusy: true, alreadySubmitted: false });
  assert.equal(limitBlocked.trigger, false);
  assert.match(limitBlocked.reason, /上限/);

  // 最小助手回复与交互满足后，未到最大轮次也允许 handoff-doc
  assert.deepEqual(
    shouldAutoHandoff({ state: baseState, rows: readyRows, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'handoff-doc' },
  );
  // 未写 HANDOFF.md 但触及 95% 仅本地保护线触发 protection-line 兜底
  assert.deepEqual(
    shouldAutoHandoff({ state: { ...baseState, phase: '仅本地' }, rows: entries, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'protection-line' },
  );
  // 达到最大允许轮次时保护线兜底
  assert.deepEqual(
    shouldAutoHandoff({ state: reachedState, rows: entries, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'protection-line' },
  );
});

test('单链最大交接次数：兼容旧状态回退计数，达到上限后阻断自动交接', () => {
  assert.equal(handoffCountOf({ roundNumber: 4 }), 3);
  assert.equal(handoffCountOf({ handoffCount: 2, roundNumber: 9 }), 2);
  assert.equal(maxHandoffsOf({}), 10);
  assert.equal(maxHandoffsOf({ maxHandoffs: 3 }), 3);
  assert.equal(maxHandoffsOf({ maxHandoffs: 0 }), 10);
  assert.equal(maxHandoffsOf({ maxHandoffs: 101 }), 10);
  assert.equal(handoffLimitReached({ handoffCount: 2, maxHandoffs: 2 }), true);
  assert.equal(handoffLimitReached({ roundNumber: 4, maxHandoffs: 3 }), true);
  assert.equal(handoffLimitReached({ roundNumber: 4, maxHandoffs: 4 }), false);
  assert.equal(handoffLimitReached({ handoffCount: 1, maxHandoffs: 2 }), false);

  const readyRows = [
    { role: 'user', text: '任务一' },
    { role: 'assistant', text: `已完成并落盘 HANDOFF.md。\n${HANDOFF_RESUME_PROMPT}` },
  ];
  const blocked = shouldAutoHandoff({
    state: { route: 'target', phase: '收口', calls: 78, userTurns: 2, autoHandoff: true, autoHandoffCount: 0,
      maxAutoHandoffs: 3, handoffCount: 2, maxHandoffs: 2 },
    rows: readyRows, seenBusy: true, alreadySubmitted: false,
  });
  assert.equal(blocked.trigger, false);
  assert.match(blocked.reason, /单链最大交接次数/);
});

test('可配置轮次上限：悬浮卡读取状态 maxRounds（20..90，默认86），达到配置上限触发保护线交接并使用对应文案', () => {
  assert.equal(maxRoundsOf({}), 86);
  assert.equal(maxRoundsOf({ maxRounds: 20 }), 20);
  assert.equal(maxRoundsOf({ maxRounds: 90 }), 90);
  assert.equal(maxRoundsOf({ maxRounds: 19 }), 86);
  assert.equal(maxRoundsOf({ maxRounds: 91 }), 86);

  const state20 = { route: 'target', phase: '收口', calls: 20, maxRounds: 20, assistants: 20, userTurns: 2, autoHandoff: true,
    autoHandoffCount: 0, maxAutoHandoffs: 3 };
  // 即使 phase 尚未更新为仅本地，calls 达到配置上限也触发保护线交接
  assert.deepEqual(
    shouldAutoHandoff({ state: state20, rows: entries, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'protection-line' },
  );
  // 未到配置上限且未落盘 HANDOFF.md 不触发
  assert.equal(
    shouldAutoHandoff({ state: { ...state20, calls: 19 }, rows: entries, seenBusy: true, alreadySubmitted: false }).trigger,
    false,
  );
  const groups = groupRequests(entries);
  const fallback20 = autoHandoffText(scope, groups, entries, { items: [] }, 'protection-line', 20);
  assert.match(fallback20, /20 轮\/220K 保护线/);
  assert.doesNotMatch(fallback20, /86 轮\/220K 保护线/);
  const fallbackDefault = autoHandoffText(scope, groups, entries, { items: [] }, 'protection-line');
  assert.match(fallbackDefault, /86 轮\/220K 保护线/);
});

test('未达最小助手回复轮次自动继续：文案带当前/最小轮次且与宿主 continueCurrent 对接；达标即可交接', () => {
  const readyRows = [
    { role: 'user', text: '任务一' },
    { role: 'assistant', text: `已完成并落盘 HANDOFF.md。\n${HANDOFF_RESUME_PROMPT}` },
  ];
  const state25 = { route: 'target', phase: '预警', calls: 17, maxRounds: 25, assistants: 10, userTurns: 3,
    autoHandoff: true, autoHandoffCount: 0, maxAutoHandoffs: 5 };
  const decision = shouldAutoHandoff({ state: state25, rows: readyRows, seenBusy: true, alreadySubmitted: false });
  assert.equal(decision.trigger, false);
  assert.equal(decision.continueCurrent, true);
  assert.equal(decision.assistants, 10);
  assert.equal(decision.minAssistantRounds, 15);
  assert.match(decision.reason, /10\/15/);
  // 助手回复达到最小值后，即使 calls 远未到 maxRounds 也可交接
  assert.deepEqual(
    shouldAutoHandoff({ state: { ...state25, assistants: 15 }, rows: readyRows, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'handoff-doc' },
  );
  assert.deepEqual(
    shouldAutoHandoff({ state: { ...state25, calls: 25, phase: '仅本地', assistants: 20 }, rows: readyRows, seenBusy: true, alreadySubmitted: false }),
    { trigger: true, mode: 'handoff-doc' },
  );
  const text = autoContinueText(state25);
  assert.ok(text.startsWith(AUTO_CONTINUE_PREFIX));
  assert.match(text, /10\/15/);
  assert.match(text, /最小助手回复轮次/);
  assert.match(text, /不要提前交接/);
  // 【自动继续】消息并入前一个需求，不额外生成需求分组
  const withContinue = groupRequests([
    { role: 'user', text: '继续实现完整功能', messageId: 'u1' },
    { role: 'assistant', text: '阶段回复' },
    { role: 'user', text, messageId: 'u2' },
    { role: 'assistant', text: '继续推进' },
  ]);
  assert.equal(withContinue.length, 1);
  assert.equal(withContinue[0].requests.length, 2);
  const source = readFileSync(new URL('../overlay.js', import.meta.url), 'utf8');
  assert.match(source, /decision\.continueCurrent/);
  assert.match(source, /props\.continueCurrent\(scope, autoContinueText\(state\)\)/);
  assert.match(source, /auto-continue/);
});

test('一键终止自动交接链：同宿主/项目/场景共享终止标记，阻断自动交接且不跨项目误伤', () => {
  assert.equal(chainStopKey(scope), chainStopKey({ ...scope, sessionId: 'session-b' }));
  assert.notEqual(chainStopKey(scope), chainStopKey({ ...scope, projectPath: '/Other' }));
  assert.notEqual(chainStopKey(scope), chainStopKey({ ...scope, hostInstanceId: 'host-B' }));

  const readyRows = [
    { role: 'user', text: '任务一' },
    { role: 'assistant', text: `已完成并落盘 HANDOFF.md。\n${HANDOFF_RESUME_PROMPT}` },
  ];
  const state = { route: 'target', phase: '收口', calls: 86, maxRounds: 86, assistants: 20, userTurns: 2, autoHandoff: true, autoHandoffCount: 0, maxAutoHandoffs: 3 };
  const blocked = shouldAutoHandoff({ state, rows: readyRows, seenBusy: true, alreadySubmitted: false, chainStopped: true });
  assert.equal(blocked.trigger, false);
  assert.match(blocked.reason, /已终止/);
  // 未终止时仍按原条件触发，说明终止标记是额外阻断而不是改变规则本身。
  assert.equal(shouldAutoHandoff({ state, rows: readyRows, seenBusy: true, alreadySubmitted: false, chainStopped: false }).trigger, true);
});

test('一键交接摘要与待确认项校验：不占自动交接前缀，脱敏摘要可由主持人直接触发，待确认状态严格区分', () => {
  const groups = groupRequests(entries);
  const todos = { items: [{ id: 't1', status: 'in_progress', content: '继续修复', note: 'token=secret123456' }] };
  const quick = quickHandoffText(scope, groups, entries, todos, false);
  assert.ok(!quick.startsWith(AUTO_HANDOFF_PREFIX));
  assert.match(quick, /已由主持人一键交接/);
  assert.match(quick, /来源会话：session-a/);
  assert.match(quick, /继续修复/);
  assert.match(quick, /下一步：/);
  assert.doesNotMatch(quick, /secret123456/);
  const doc = quickHandoffText(scope, groups, entries, todos, true);
  assert.ok(doc.startsWith(HANDOFF_RESUME_PROMPT));
  assert.match(doc, /继续修复/);

  assert.equal(pendingDecisionState(undefined), 'unknown');
  assert.equal(pendingDecisionState({ corrupted: true, head: { sessionId: 's', revision: 1, pendingId: null } }), 'unknown');
  assert.equal(pendingDecisionState({ head: { sessionId: 's', revision: 1, pendingId: null } }), 'none');
  assert.equal(pendingDecisionState({ head: { sessionId: 's', revision: 1, pendingId: 'dec_1' } }), 'pending');
  assert.equal(pendingDecisionState({ head: { sessionId: 's', revision: 1 } }), 'unknown');
});

test('悬浮卡已接入待确认项校验与一键交接按钮入口', () => {
  const source = readFileSync(new URL('../overlay.js', import.meta.url), 'utf8');
  assert.match(source, /pendingDecisionState\(decisions\)/);
  assert.match(source, /action\('handoff', '一键交接并开启下一场会话'/);
  assert.match(source, /quickHandoffText\(scope, groups, rows, todos, detectHandoffReady\(rows\)\)/);
  assert.match(source, /已提交或结果未明，请先核对新会话，不重复发送/);
  assert.match(source, /handoffLimitReached\(state\)/);
  assert.match(source, /已达到单链最大交接次数/);
  assert.match(source, /自动交接链已终止，请先点击恢复图标后再一键交接/);
  assert.match(source, /本场助手回复不足/);
});

test('自动交接摘要：handoff-doc 走 HANDOFF.md 接棒指令，protection-line 附本地进度与待办并脱敏', () => {
  const groups = groupRequests(entries);
  const todos = {
    items: [
      { id: 't1', status: 'completed', content: '已完成排查' },
      { id: 't2', status: 'in_progress', content: '修复核心逻辑', note: 'token=secret123456' },
    ],
  };
  const docMsg = autoHandoffText(scope, groups, entries, todos, 'handoff-doc');
  assert.ok(docMsg.startsWith(AUTO_HANDOFF_PREFIX));
  assert.ok(docMsg.includes(HANDOFF_RESUME_PROMPT));
  assert.match(docMsg, /修复核心逻辑/);
  assert.doesNotMatch(docMsg, /secret123456/);

  const fallbackMsg = autoHandoffText(scope, groups, entries, todos, 'protection-line');
  assert.ok(fallbackMsg.startsWith(AUTO_HANDOFF_PREFIX));
  assert.match(fallbackMsg, /86 轮\/220K 保护线/);
  assert.match(fallbackMsg, /修复核心逻辑/);
  assert.doesNotMatch(fallbackMsg, /secret123456/);
});


test('最低合格线与悬浮卡展示：助手/交互最小值可配，未达标判定只针对目标模型场次', () => {
  assert.equal(targetAssistantRoundsOf({}), 15);
  assert.equal(targetAssistantRoundsOf({ targetAssistantRounds: 20 }), 20);
  assert.equal(targetAssistantRoundsOf({ targetAssistantRounds: 91 }), 15);
  assert.equal(targetUserTurnsOf({}), 2);
  assert.equal(targetUserTurnsOf({ targetUserTurns: 3 }), 3);
  assert.equal(targetUserTurnsOf({ targetUserTurns: 11 }), 2);
  assert.equal(handoffMinUserTurnsOf({ targetUserTurns: 1 }), 1);
  assert.equal(handoffMinUserTurnsOf({ targetUserTurns: 3 }), 3);

  assert.equal(qualificationOf({ route: 'short', assistants: 0, userTurns: 0 }), null);
  assert.equal(qualificationOf({ route: 'target', assistants: 14, userTurns: 2 }).qualified, false);
  assert.equal(qualificationOf({ route: 'target', assistants: 15, userTurns: 1 }).qualified, false);
  assert.equal(qualificationOf({ route: 'target', assistants: 15, userTurns: 2 }).qualified, true);
  assert.deepEqual(
    qualificationOf({ route: 'target', assistants: 20, userTurns: 3, targetAssistantRounds: 20, targetUserTurns: 3 }),
    { qualified: true, assistants: 20, userTurns: 3, targetAssistants: 20, targetUserTurns: 3 },
  );
  assert.equal(qualificationOf({ route: 'target', assistants: 19, userTurns: 3, targetAssistantRounds: 20, targetUserTurns: 3 }).qualified, false);
  assert.equal(qualificationOf({ route: 'target', assistants: 20, userTurns: 2, targetAssistantRounds: 20, targetUserTurns: 3 }).qualified, false);

  // 配成 1 轮交互时允许 1 轮后交接；默认仍保持 2 轮安全线
  const readyRows = [
    { role: 'user', text: '任务一' },
    { role: 'assistant', text: `已落盘 HANDOFF.md。\n${HANDOFF_RESUME_PROMPT}` },
  ];
  const oneTurnState = { route: 'target', phase: '收口', calls: 78, maxRounds: 86, assistants: 20, userTurns: 1,
    targetUserTurns: 1, autoHandoff: true, autoHandoffCount: 0, maxAutoHandoffs: 3 };
  assert.deepEqual(shouldAutoHandoff({ state: oneTurnState, rows: readyRows, seenBusy: true, alreadySubmitted: false }), { trigger: true, mode: 'handoff-doc' });
  const source = readFileSync(new URL('../overlay.js', import.meta.url), 'utf8');
  assert.match(source, /交互 \$\{userTurns\}\/\$\{targetUserTurnsOf\(state\)\} 轮/);
  assert.match(source, /助手 \$\{assistants\}\/\$\{targetAssistantRoundsOf\(state\)\}/);
});
