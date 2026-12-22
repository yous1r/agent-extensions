import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeTodoItems, readSessionTodos, writeSessionTodos } from '../lib/store.mjs';
import { formatTodoContextBlock, formatTodoToolSummary } from '../lib/prompt.mjs';
import sessionTodosExtension from '../extension.mjs';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'wb-session-todos-'));
}

function createFakePi(host) {
  const tools = new Map();
  const handlers = new Map();
  const emitted = [];
  const events = {
    on() {
      return () => {};
    },
    emit(channel, payload) {
      emitted.push({ channel, payload });
      if (channel === 'workbench:get-host' && typeof payload === 'function') {
        payload(host);
      }
    },
  };
  return {
    tools,
    handlers,
    emitted,
    pi: {
      events,
      registerTool(def) {
        tools.set(def.name, def);
      },
      on(name, fn) {
        handlers.set(name, fn);
      },
    },
  };
}

test('normalizeTodoItems 规范化字段并执行单点聚焦约束', () => {
  const { items, warnings } = normalizeTodoItems([
    { content: '  第一步  ', status: 'in_progress' },
    { id: 't1', content: '第二步', status: 'in_progress', note: '等待第一步' },
    { content: '', status: 'pending' },
    { id: 't3', content: '第三步', status: 'completed', activeForm: '正在执行第三步' },
  ]);

  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((x) => ({ id: x.id, status: x.status, content: x.content })),
    [
      { id: 't1', status: 'in_progress', content: '第一步' },
      { id: 't1_2', status: 'pending', content: '第二步' },
      { id: 't3', status: 'completed', content: '第三步' },
    ],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /聚焦 1 项/);
});

test('writeSessionTodos / readSessionTodos 按 sessionId 强绑定且递增 revision', () => {
  const root = makeTempRoot();
  try {
    const sidA = 'session_alpha_001';
    const sidB = 'session_beta_0002';

    assert.equal(readSessionTodos(root, sidA), null);

    const first = writeSessionTodos(root, sidA, [
      { id: 't1', content: '分析代码', status: 'in_progress' },
      { id: 't2', content: '编写实现', status: 'pending' },
    ]);
    assert.equal(first.state.revision, 1);
    assert.equal(first.state.sessionId, sidA);

    const second = writeSessionTodos(root, sidA, [
      { id: 't1', content: '分析代码', status: 'completed' },
      { id: 't2', content: '编写实现', status: 'in_progress' },
    ]);
    assert.equal(second.state.revision, 2);

    // 另一会话完全隔离
    assert.equal(readSessionTodos(root, sidB), null);
    const loadedA = readSessionTodos(root, sidA);
    assert.equal(loadedA?.revision, 2);
    assert.equal(loadedA?.items[0].status, 'completed');
    assert.equal(loadedA?.items[1].status, 'in_progress');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('formatTodoContextBlock 支持未完成锚定、悬空提醒、超预算折叠与全部完成退潮', () => {
  const activeState = {
    version: 1,
    sessionId: 'session_12345678',
    revision: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: [
      { id: 't1', content: '完成调研', status: 'completed' },
      { id: 't2', content: '实现插件', status: 'in_progress' },
      { id: 't3', content: '运行测试', status: 'pending' },
    ],
  };

  const block = formatTodoContextBlock(activeState, { danglingInProgress: true });
  assert.ok(block);
  assert.match(block, /已完成 1 \/ 共 3/);
  assert.match(block, /输出最终答复前必须调用 todo_write/);
  assert.match(block, /上一轮结束时仍有任务处于「进行中」/);
  assert.match(block, /禁止只口头声称完成/);
  assert.match(block, /\[>\] t2: 实现插件 \(进行中\)/);

  const doneBlock = formatTodoContextBlock({
    ...activeState,
    items: activeState.items.map((x) => ({ ...x, status: 'completed' })),
  });
  assert.ok(doneBlock);
  assert.match(doneBlock, /3 项任务已全部完成/);

  // 超预算时保留未完成项、折叠已完成项
  const largeItems = [
    ...Array.from({ length: 12 }, (_, idx) => ({
      id: `done_${idx}`,
      content: `已完成的很长任务描述 ${'A'.repeat(60)} ${idx}`,
      status: 'completed',
    })),
    { id: 'active_1', content: '关键进行中任务', status: 'in_progress' },
    { id: 'todo_1', content: '关键待办任务', status: 'pending' },
  ];
  const compact = formatTodoContextBlock({ ...activeState, items: largeItems }, { maxBytes: 512 });
  assert.ok(compact);
  assert.ok(Buffer.byteLength(compact, 'utf8') <= 512);
  assert.match(compact, /已省略 12 条已完成任务/);
  assert.match(compact, /关键进行中任务/);
});

test('extension.mjs 端到端：todo_write 落盘通知 + context 注入脱敏 + agent_end 悬空提醒', async () => {
  const root = makeTempRoot();
  const sid = 'session_ext_test_1';
  const observed = [];
  const host = {
    dataDir: root,
    getSessionId: () => sid,
    // 真实宿主经 Rust host-pii 脱敏时返回 Promise；插件 context 钩子必须 await 后再使用
    scrubText: async (text) => text.replace(/SECRET_KEY/g, '{{API_KEY_12345678}}'),
    observeText: (text) => observed.push(text),
  };
  const { pi, tools, handlers, emitted } = createFakePi(host);
  sessionTodosExtension(pi);

  try {
    const todoTool = tools.get('todo_write');
    assert.ok(todoTool, '应该注册 todo_write 工具');
    assert.ok(
      todoTool.promptGuidelines.some((line) => line.includes('收尾硬约束') && line.includes('输出最终答复前') && line.includes('实际调用 todo_write')),
      '工具提示词必须包含最终答复前的 todo_write 收尾硬约束',
    );
    const ctx = { sessionManager: { getSessionId: () => sid } };

    const res = await todoTool.execute(
      'call_1',
      {
        todos: [
          { id: 't1', content: '排查 SECRET_KEY 配置', status: 'in_progress' },
          { id: 't2', content: '补充单元测试', status: 'pending' },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.kind, 'workbench:session-todos');
    assert.equal(res.details?.state?.revision, 1);
    assert.ok(emitted.some((e) => e.channel === 'workbench:todos-updated'));

    // 模拟本轮结束时 t1 仍为 in_progress → 触发 agent_end 标记
    const onAgentEnd = handlers.get('agent_end');
    assert.ok(onAgentEnd);
    onAgentEnd({ willRetry: false }, ctx);

    // 下一轮 context 钩子：注入待办块 + 执行 PII 脱敏 + 登记 observeText
    const onContext = handlers.get('context');
    assert.ok(onContext);
    const out = await onContext({ messages: [{ role: 'user', content: '继续下一步' }] }, ctx);
    assert.ok(out && Array.isArray(out.messages));
    const injected = out.messages[0].content;
    assert.match(injected, /当前会话待办/);
    assert.match(injected, /\{\{API_KEY_12345678\}\}/);
    assert.ok(!injected.includes('SECRET_KEY'), '注入待办前必须经过 PII 脱敏');
    assert.match(injected, /输出最终答复前必须调用 todo_write/);
    assert.match(injected, /上一轮结束时仍有任务处于「进行中」/);
    assert.match(injected, /禁止只口头声称完成/);
    assert.match(injected, /继续下一步$/);
    assert.equal(observed.length, 1);
    assert.equal(typeof observed[0], 'string', 'observeText 只能收到已脱敏的字符串而不是 Promise');

    // 工具摘要检查
    const summary = formatTodoToolSummary(res.details.state);
    assert.match(summary, /已完成 0 \/ 共 2/);
    assert.match(summary, /当前进行中：\[t1\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extension.mjs 兼容同步 scrubText 宿主实现', async () => {
  const root = makeTempRoot();
  const sid = 'session_sync_scrub_1';
  const observed = [];
  const host = {
    dataDir: root,
    getSessionId: () => sid,
    scrubText: (text) => text.replace(/SYNC_SECRET/g, '{{TOKEN_sync1234}}'),
    observeText: (text) => observed.push(text),
  };
  const { pi, tools, handlers } = createFakePi(host);
  sessionTodosExtension(pi);
  try {
    const todoTool = tools.get('todo_write');
    const ctx = { sessionManager: { getSessionId: () => sid } };
    await todoTool.execute('call_sync', { todos: [{ id: 't1', content: '保护 SYNC_SECRET', status: 'in_progress' }] }, undefined, undefined, ctx);
    const out = await handlers.get('context')({ messages: [{ role: 'user', content: '继续' }] }, ctx);
    assert.ok(out && Array.isArray(out.messages));
    assert.match(out.messages[0].content, /\{\{TOKEN_sync1234\}\}/);
    assert.ok(!out.messages[0].content.includes('SYNC_SECRET'));
    assert.equal(observed.length, 1);
    assert.equal(typeof observed[0], 'string');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
