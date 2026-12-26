/** 仅随工具栏弹窗执行。注入函数必须自包含，不能闭包引用扩展环境或在页面主世界执行。 */
export async function readQuality() {
  const origin = 'https://free.pirten.com';
  const url = origin + '/quality';
  const limit = 512 * 1024;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const fail = () => { throw new Error('schema'); };
  function one(obj, keys, optional = false) {
    const present = keys.filter(key => Object.hasOwn(obj, key));
    if (present.length === 0 && optional) return undefined;
    if (present.length !== 1) fail();
    return obj[present[0]];
  }
  function count(value) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000000) fail();
    return value;
  }
  function time(value) {
    if (value == null) return null;
    let ms;
    if (Number.isSafeInteger(value)) ms = value < 10000000000 ? value * 1000 : value;
    else if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
      const date = Date.parse(value.slice(0, 10));
      if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== value.slice(0, 10)) fail();
      ms = Date.parse(value);
    }
    if (!Number.isSafeInteger(ms) || ms < 946684800000 || ms >= 4102444800000) fail();
    return ms;
  }
  function reasonOf(reason) {
    if (reason == null) return 'other';
    if (typeof reason !== 'string' || reason.length > 2048) fail();
    if (/用户|提问|user.?turn/i.test(reason)) return 'user';
    if (/助手|assistant.?turn/i.test(reason)) return 'assistant';
    if (/上下文|调用上限|context|budget/i.test(reason)) return 'budget';
    return 'other';
  }
  async function normalize(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail();
    const value = one(row, ['passed', 'status', 'verdict', 'qualified']);
    const status = [true, 'pass', 'passed', '合格', '通过'].includes(value) ? 'pass'
      : [false, 'fail', 'failed', '不合格', '未通过'].includes(value) ? 'fail'
        : ['pending', '待判卷', '未判卷'].includes(value) ? 'pending' : fail();
    const user = count(one(row, ['user_turns', 'userTurns']));
    const assistant = count(one(row, ['assistant_turns', 'assistantTurns']));
    const reason = status === 'fail' ? reasonOf(one(row, ['reason', 'failure_reason'], true)) : null;
    const at = time(one(row, ['graded_at', 'gradedAt', 'evaluated_at'], true));
    const id = one(row, ['record_id', 'evaluation_id', 'id'], true);
    let fingerprint = null;
    if (id != null) {
      if (!(typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) && !(Number.isSafeInteger(id) && id >= 0)) fail();
      // 仅判卷 ID 参与去重；不接受账号、session_id、Cookie 等作为替代键。
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`grade:${id}`));
      fingerprint = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    }
    return { status, user, assistant, reason, at, fingerprint };
  }
  try {
    if (location.origin !== origin) return { error: 'origin' };
    const response = await fetch(url, {
      method: 'GET', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) return { error: 'login' };
    if (response.status !== 200 || response.redirected || response.url !== url || location.origin !== origin ||
        !/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
      return { error: 'response' };
    }
    if (Number(response.headers.get('content-length')) > limit) return { error: 'limit' };
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let raw = '';
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return { error: 'limit' };
      raw += decoder.decode(value, { stream: true });
    }
    const json = JSON.parse(raw + decoder.decode());
    let rows = json;
    for (let depth = 0; depth < 2 && !Array.isArray(rows); depth++) {
      if (!rows || typeof rows !== 'object' || rows.success === false || rows.error ||
          ('code' in rows && ![0, 200].includes(rows.code))) fail();
      rows = one(rows, ['records', 'items', 'list', 'results', 'data']);
    }
    if (!Array.isArray(rows) || !rows.length) return { error: 'schema' };
    if (rows.length > 200) return { error: 'limit' };
    const cleaned = await Promise.all(rows.map(normalize));
    if (controller.signal.aborted || location.origin !== origin) return { error: 'response' };
    return { rows: cleaned };
  } catch {
    return { error: controller.signal.aborted ? 'timeout' : 'schema' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** 仅工作台隔离世界；前后两次核验同一可见接收卡，切换页面或视图不投递。 */
export function workbenchPort(expectedOrigin, nonce, rows) {
  if (location.origin !== expectedOrigin || document.visibilityState !== 'visible') return null;
  const targets = [...document.querySelectorAll('[data-cc-quality-port]')].filter(el => el.getClientRects().length);
  const ready = targets.length === 1 ? targets[0].getAttribute('data-cc-quality-port') : '';
  if (!/^[a-f0-9-]{36}$/.test(ready)) return null;
  if (!nonce) return ready;
  if (nonce !== ready) return null;
  window.postMessage({ type: 'cc:quality:1', nonce, rows }, expectedOrigin);
  return true;
}

export const isWorkbench = href => {
  try {
    const url = new URL(href);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) &&
      ['8799', '5173'].includes(url.port) && !url.username && !url.password && url.pathname === '/';
  } catch { return false; }
};

export async function transfer(browser) {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !isWorkbench(tab.url)) return '请在本机工作台标签点击扩展。';
  const origin = new URL(tab.url).origin;
  async function execute(tabId, func, args) {
    const [out] = await browser.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func, args });
    return out?.result;
  }
  const nonce = await execute(tab.id, workbenchPort, [origin]);
  if (!nonce) return '请在目标模型的会话展开「判卷核对」，保持一张卡片可见。';
  const tabs = await browser.tabs.query({ url: 'https://free.pirten.com/*', windowId: tab.windowId });
  if (tabs.length !== 1 || !tabs[0].id || new URL(tabs[0].url).origin !== 'https://free.pirten.com') {
    return '请在同一窗口只保留一个厂商标签，亲自完成登录。';
  }
  const result = await execute(tabs[0].id, readQuality, []);
  if (!result?.rows) {
    const errors = { login: '请先在厂商标签登录。', limit: '返回数据超限，未导入。', timeout: '查询超时，未导入。' };
    return errors[result?.error] ?? '登录状态、接口或明细结构无法确认。请核对或手工录入。';
  }
  const [current] = await browser.tabs.query({ active: true, currentWindow: true });
  if (current?.id !== tab.id || !isWorkbench(current.url) || new URL(current.url).origin !== origin ||
      !await execute(tab.id, workbenchPort, [origin, nonce, result.rows])) return '目标已切换，未送出。';
  return `已送出 ${result.rows.length} 条预览，请回工作台核对；未自动入账。`;
}
