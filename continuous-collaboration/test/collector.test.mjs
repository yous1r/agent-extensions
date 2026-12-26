import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isWorkbench, readQuality, transfer, workbenchPort } from '../collector/bridge.js';
import { cleanBatch } from '../quality.js';

const origin = 'https://free.pirten.com';
const workbench = 'http://localhost:8799/';
const grade = { id: 'grade-012', passed: false, user_turns: 1, assistant_turns: 25,
  reason: '用户交互轮数不足 private-text', graded_at: '2026-10-31T03:00:00Z', ignored: 'do-not-copy' };

/** 仅运行注入函数，在独立测试进程替换浏览器 API。禁止真实联网。 */
function stub(t, name, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => { if (before) Object.defineProperty(globalThis, name, before); else delete globalThis[name]; });
}

function fixture(t) {
  const location = { origin };
  const requests = [];
  const opts = { url: `${origin}/quality`, status: 200, type: 'application/json; charset=utf-8', redirected: false,
    body: { data: { records: [grade] } } };
  stub(t, 'location', location);
  stub(t, 'fetch', async (url, init) => {
    requests.push({ url, init });
    const text = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const { body } = new Response(text);
    return { url: opts.url, status: opts.status, redirected: opts.redirected, headers: new Headers({ 'content-type': opts.type }), body };
  });
  return { opts, requests, location };
}

test('手动动作权限只限当前标签、脚本和单个 HTTPS 域名，固定同源请求；仅输出枚举、数值与判卷 ID 摘要', async t => {
  const manifest = JSON.parse(readFileSync(new URL('../collector/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
  assert.deepEqual(manifest.host_permissions, [`${origin}/*`]);
  assert.ok(!manifest.background && !manifest.content_scripts);
  const { requests, opts } = fixture(t);
  const result = await readQuality();
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, `${origin}/quality`);
  assert.equal(init.method, 'GET');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.cache, 'no-store');
  assert.deepEqual(init.headers, { Accept: 'application/json' });
  assert.deepEqual(result.rows, cleanBatch(result.rows));
  const [row] = result.rows;
  assert.match(row.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(row.at, Date.parse(grade.graded_at));
  assert.equal(row.status, 'fail');
  assert.equal(row.reason, 'user');
  assert.doesNotMatch(JSON.stringify(result), /private-text|do-not-copy|grade-012/);
  opts.body = [{ status: '合格', userTurns: 2, assistantTurns: 20 }];
  assert.deepEqual((await readQuality()).rows[0], { status: 'pass', user: 2, assistant: 20, fingerprint: null, at: null, reason: null });
});

test('不在厂商源、登录失效、重定向、错误类型、响应超限、结构未知或混入坏记录一律不产出数据', async t => {
  const { location, requests, opts } = fixture(t);
  location.origin += '.invalid';
  assert.equal((await readQuality()).error, 'origin');
  assert.equal(requests.length, 0);
  location.origin = origin;
  const baseline = { ...opts };
  for (const patch of [{ status: 401 }, { status: 403 }, { status: 500 }, { redirected: true },
    { url: `${origin}/login` }, { type: 'text/html' }, { body: 'not JSON' }, { body: 'x'.repeat(524289) },
    { body: { code: 401, data: [grade] } }, { body: [] }, { body: { ratio: 0.85 } },
    { body: { records: [grade], items: [grade] } }, { body: Array(201).fill(grade) },
    ...[{ passed: 'no' }, { user_turns: -1 }, { user_turns: 2.5 }, { assistant_turns: null }, { status: 'passed' },
      { id: '../' }, { id: Number.MAX_SAFE_INTEGER + 1 }, { graded_at: '2026-02-30T12:00:00Z' }]
      .map(bad => ({ body: [grade, { ...grade, ...bad }] }))]) {
    Object.assign(opts, baseline, patch);
    const result = await readQuality();
    assert.ok(result.error);
    assert.equal(result.rows, undefined);
  }
});

test('超时取消请求，不把失败当作空结果', async t => {
  stub(t, 'location', { origin });
  stub(t, 'fetch', async (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = readQuality();
  t.mock.timers.tick(10001);
  assert.deepEqual(await result, { error: 'timeout' });
});

test('工作台仅允许固定本机来源；切换窗口、卡片或多个厂商标签时不投递', async t => {
  assert.equal(isWorkbench(workbench), true);
  assert.equal(isWorkbench('http://127.0.0.1:5173/'), true);
  for (const url of ['https://localhost:8799/', 'http://localhost:8799/not-a-workbench', 'http://localhost.invalid:8799/',
    'http://example.invalid:8799/', 'http://localhost:8800/']) assert.equal(isWorkbench(url), false);
  let nonce = crypto.randomUUID();
  const target = { getClientRects: () => [1], getAttribute: () => nonce };
  const doc = { visibilityState: 'visible', querySelectorAll: () => [target] };
  const messages = [];
  stub(t, 'document', doc);
  stub(t, 'location', { origin: new URL(workbench).origin });
  stub(t, 'window', { postMessage: (...args) => messages.push(args) });
  let active = { id: 1, windowId: 77, url: workbench };
  const vendor = { id: 2, url: origin + '/' };
  const tabs = [vendor];
  let beforeDelivery = () => {};
  let queryCount = 0;
  const browser = { tabs: { query: async q => q.active ? [active] : tabs },
    scripting: { async executeScript({ target, world, func, args }) {
      assert.equal(world, 'ISOLATED');
      if (func === readQuality) {
        assert.equal(target.tabId, vendor.id);
        queryCount++;
        beforeDelivery();
        return [{ result: { rows: [{ status: 'pending' }] } }];
      }
      assert.equal(func, workbenchPort);
      return [{ result: func(...args) }];
    } } };
  tabs.push(vendor);
  assert.match(await transfer(browser), /一个厂商/);
  tabs.pop();
  doc.visibilityState = 'hidden';
  assert.match(await transfer(browser), /展开/);
  assert.equal(queryCount, 0);
  doc.visibilityState = 'visible';
  beforeDelivery = () => { nonce = crypto.randomUUID(); };
  assert.match(await transfer(browser), /切换/);
  beforeDelivery = () => { active = { ...active, id: 10 }; };
  assert.match(await transfer(browser), /切换/);
  assert.equal(messages.length, 0);
  beforeDelivery = () => {};
  assert.match(await transfer(browser), /未自动入账/);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0].nonce, nonce);
  assert.equal(messages[0][1], new URL(workbench).origin);
});
