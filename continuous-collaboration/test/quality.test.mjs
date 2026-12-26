import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptEvent, applyBatch, cleanBatch, parseManual, qualityKey, readHistory, reviewBatch, stats } from '../quality.js';

const now = Date.parse('2026-11-10T08:00:00Z');
const options = { method: 'manual', now };
const pass = { status: 'pass', user: 3, assistant: 21, reason: null, at: null, fingerprint: null };
const fail = { ...pass, status: 'fail', reason: 'user' };
const pending = { ...pass, status: 'pending' };
const fingerprint = '0'.repeat(64);

test('手录严格整批解析；错误行、异常数据或损坏历史不视为空，也不保留原文', () => {
  const rows = parseManual('未通过 用户1轮·助手25轮\n原因：用户交互不足 private\n合格 用户3轮·助手21轮\n待判卷 用户3轮·助手21轮');
  assert.deepEqual(rows, [{ ...fail, user: 1, assistant: 25 }, pass, pending]);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.deepEqual(parseManual('合格 用户3轮，助手21轮'), [pass]);
  assert.throws(() => parseManual('合格 用户3轮·助手21轮\n未通过 ???'), /第 2 条/);
  for (const bad of [[], {}, [null], [pass, { ...fail, user: -1 }], [pass, { ...fail, assistant: '2' }],
    [{ ...pass, reason: 'text' }], [{ ...fail, reason: 'not-known' }], [{ ...pending, fingerprint: 'abc' }],
    [{ ...pending, at: -1 }], Array(201).fill(pass)]) assert.throws(() => cleanBatch(bad));
  assert.deepEqual(readHistory(null), []);
  for (const bad of ['[', 'null', '{}', '[{}]']) assert.throws(() => readHistory(bad));
});

test('同源、同窗口、已展开端口、消息类型缺一不可；跨宿主/项目/通道/厂商隔离', () => {
  const self = {};
  const origin = 'http://localhost:8799';
  const port = 'current';
  const data = { type: 'cc:quality:1', nonce: port, rows: [{ ...pass, secret: 'ignore' }] };
  const event = { source: self, origin, data };
  assert.deepEqual(acceptEvent(event, port, origin, self), [pass]);
  for (const patch of [{ source: {} }, { origin: 'http://localhost:5173' }, { data: { ...data, type: 'wrong' } },
    { data: { ...data, nonce: 'stale' } }]) assert.equal(acceptEvent({ ...event, ...patch }, port, origin, self), null);
  const scope = { sceneId: 'ext-continuous-collaboration', sessionId: 'session-a', hostInstanceId: 'A', projectPath: '/Case' };
  const state = { model: 'a/m', route: 'target' };
  const key = qualityKey(scope, state);
  assert.notEqual(key, qualityKey({ ...scope, projectPath: '/case' }, state));
  assert.notEqual(key, qualityKey({ ...scope, hostInstanceId: 'B' }, state));
  assert.notEqual(key, qualityKey(scope, { ...state, model: 'b/m' }));
  assert.notEqual(key, qualityKey(scope, { ...state, route: 'short' }));
  assert.equal(key, qualityKey({ ...scope, sessionId: 'session-b' }, { ...state, model: 'a/m2' }));
  assert.throws(() => qualityKey({ ...scope, sceneId: 'coding' }, state));
});

test('可靠 ID 批内及跨次去重，待判转终态；不覆盖失败，不按相同轮数自动合并', () => {
  const a = { ...fail, fingerprint };
  const b = { ...pass, fingerprint };
  const original = applyBatch([], [{ ...pending, fingerprint }], { ...options, associate: 0, session: 'session-a' });
  assert.deepEqual(reviewBatch(original, [a, a]).map(r => r.kind), ['update', 'duplicate']);
  assert.equal(original[0].status, 'pending');
  const history = applyBatch(original, [a, a], { ...options, method: 'query' });
  assert.equal(history.length, 1);
  assert.equal(history[0].session, 'session-a');
  assert.deepEqual(readHistory(JSON.stringify(history)), history);
  assert.throws(() => applyBatch(history, [b], options), /冲突/);
  assert.throws(() => applyBatch(original, [b], { ...options, associate: 0, session: 'session-b' }), /另一会话/);
  assert.equal(reviewBatch(history, [a])[0].kind, 'duplicate');
  assert.deepEqual(reviewBatch(history, [fail, pass]).map(r => r.kind), ['suspect', 'suspect']);
  assert.equal(applyBatch(history, [fail, pass], options).length, 3);
  assert.equal(applyBatch(history, [fail, pass], { ...options, exclude: new Set([1]) }).length, 2);
  assert.throws(() => applyBatch(history, [fail, pass], { ...options, exclude: new Set([1]), associate: 1, session: 'session-c' }));
});

test('按判卷时间倒序；待判不入分母，20/100 边界、失败原因、样本缺口和保留上限', () => {
  assert.equal(stats([], 20).ratio, null);
  assert.equal(stats([pending, pass], 20).goal, '样本不足');
  for (const size of [20, 100]) {
    for (const [rate, goal] of [[0.8, '低于最低线'], [0.85, '达到最低线'], [0.9, '达到目标']]) {
      const rows = Array.from({ length: size }, (_, i) => ({ ...(i < size * rate ? pass : fail), at: now - i }));
      const history = applyBatch([], [{ ...fail, at: now - size }, pending, ...rows.reverse()], options);
      const data = stats(history, size);
      assert.equal(data.ratio, rate);
      assert.equal(data.passed, size * rate);
      assert.equal(data.total, size);
      assert.equal(data.pending, 1);
      assert.equal(data.failures.user, size - size * rate);
      assert.equal(data.goal, goal);
    }
  }
  let history = [];
  for (let i = 0; i < 3; i++) history = applyBatch(history, Array(200).fill(fail), { ...options, now: now + i });
  assert.equal(history.length, 500);
  assert.equal(history[0].imported, now + 2);
});
