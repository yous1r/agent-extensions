/** 自包含 Blob 模块：不从模型轮次推导判卷，不把判卷、原始响应或页面发给模型。 */
const ID = 'continuous-collaboration';
const MAX_BATCH = 200;
const MAX_HISTORY = 500;
const labels = { pass: '合格', fail: '未通过', pending: '未判卷' };
const reasons = { user: '用户轮次', assistant: '助手轮次', budget: '预算', other: '其他或未知' };
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000;
const validTime = value => Number.isSafeInteger(value) && value >= 946684800000 && value < 4102444800000;
const sessionId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(value);

function check(value, message = '未识别完整判卷明细，请检查字段和数量。') {
  if (!value) throw new Error(message);
}

function cleanRow(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const { status, user, assistant, reason, at, fingerprint } = row;
  check(typeof status === 'string' && Object.hasOwn(labels, status) && count(user) && count(assistant));
  check(status === 'fail' ? typeof reason === 'string' && Object.hasOwn(reasons, reason) : reason === null);
  check(at === null || validTime(at));
  check(fingerprint === null || (typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint)));
  return { status, user, assistant, reason, at, fingerprint };
}

/** 严格整批校验：任何一条结构不符均不导入，尤其不能只留下通过的条目。 */
export function cleanBatch(rows) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= MAX_BATCH);
  return Array.from(rows, cleanRow);
}

export function acceptEvent(event, port, origin, self) {
  if (!port || event.source !== self || event.origin !== origin || event.data?.type !== 'cc:quality:1' ||
      event.data.nonce !== port) return null;
  return cleanBatch(event.data.rows);
}

/** 可逐条或多条录入，按展示顺序（新到旧）；只存固定枚举，不保留自由输入的原因原文。 */
export function parseManual(text) {
  check(typeof text === 'string' && text.length <= 32768);
  const lines = text.trim().replace(/\r?\n\s*原因[：:]/gu, ' 原因：').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  check(lines.length > 0 && lines.length <= MAX_BATCH, '请一次输入 1～200 条。');
  return cleanBatch(lines.map((line, index) => {
    const match = /^(合格|通过|不合格|未通过|未判卷|待判卷)\s+用户\s*(\d{1,7})\s*轮[\s·,，]+助手\s*(\d{1,7})\s*轮(?:\s+原因[：:]\s*(.{1,256}))?$/u.exec(line);
    check(match, `第 ${index + 1} 条格式不符，未入账。`);
    const [, verdict, user, assistant, detail = ''] = match;
    const status = ['合格', '通过'].includes(verdict) ? 'pass' : verdict.endsWith('判卷') ? 'pending' : 'fail';
    check(status === 'fail' || !detail, '仅未通过记录可以填写失败原因。');
    const reason = /用户|提问/u.test(detail) ? 'user' : /助手/u.test(detail) ? 'assistant'
      : /预算|上下文|调用上限/u.test(detail) ? 'budget' : 'other';
    return { status, user: Number(user), assistant: Number(assistant), at: null, fingerprint: null,
      reason: status === 'fail' ? reason : null };
  }));
}

/** 通道由受控本机会话状态给出，决不从跨页消息取项目、模型或宿主。 */
export function qualityKey(scope, state) {
  check(scope.sceneId === `ext-${ID}` && sessionId(scope.sessionId) && scope.hostInstanceId && scope.projectPath &&
    ['short', 'target'].includes(state.route) && typeof state.model === 'string' && /^[\w.-]+\/\S+$/.test(state.model));
  const project = /^[a-z]:[\\/]/i.test(scope.projectPath)
    ? scope.projectPath.toLowerCase().replace(/[\\/]+/g, '/').replace(/\/$/, '') : scope.projectPath;
  return `cc:quality:1:${JSON.stringify([scope.sceneId, scope.hostInstanceId, project, state.route, state.model.split('/')[0]])}`;
}

export function readHistory(raw) {
  if (raw === null) return [];
  check(typeof raw === 'string' && raw.length <= 256 * 1024);
  const records = JSON.parse(raw);
  check(Array.isArray(records) && records.length <= MAX_HISTORY);
  const seen = new Set();
  return records.map(row => {
    const value = cleanRow(row);
    check(validTime(row.imported) && (row.session === null || sessionId(row.session)));
    check(!value.fingerprint || !seen.has(value.fingerprint));
    if (value.fingerprint) seen.add(value.fingerprint);
    check(row.method === 'manual' || row.method === 'query');
    return { ...value, imported: row.imported, session: row.session, method: row.method };
  });
}

function sameCounts(a, b) {
  return a.user === b.user && a.assistant === b.assistant;
}

export function reviewBatch(history, rows) {
  const checked = cleanBatch(rows);
  const seen = new Map(history.filter(r => r.fingerprint).map(r => [r.fingerprint, r]));
  return checked.map((row, index) => {
    const previous = row.fingerprint && seen.get(row.fingerprint);
    const update = previous && previous.status === 'pending' && row.status !== 'pending';
    if (previous && !update) {
      check(previous.status === row.status && sameCounts(previous, row) && previous.reason === row.reason,
        '相同判卷 ID 的结果冲突，停止整批录入，请核对。');
      return { row, kind: 'duplicate' };
    }
    if (row.fingerprint) seen.set(row.fingerprint, row);
    const suspect = [...history, ...checked.slice(0, index)].some(old =>
      (!row.fingerprint || !old.fingerprint) && sameCounts(old, row));
    return { row, kind: update ? 'update' : suspect ? 'suspect' : 'new' };
  });
}

export function applyBatch(history, rows, { method, now, exclude = new Set(), associate, session }) {
  check(method === 'query' || method === 'manual');
  check(validTime(now));
  const reviews = reviewBatch(history, rows);
  if (associate != null) check(sessionId(session) && reviews[associate] && !exclude.has(associate) &&
    reviews[associate].kind !== 'duplicate', '请选择一条可关联记录。');
  let next = history.slice();
  for (const [i, { row, kind }] of reviews.entries()) {
    if (kind === 'duplicate' || exclude.has(i)) continue;
    const pos = row.fingerprint ? next.findIndex(old => old.fingerprint === row.fingerprint) : -1;
    const previous = pos < 0 ? null : next.splice(pos, 1)[0];
    check(!previous || previous.status === 'pending');
    const linked = i === associate ? session : previous?.session ?? null;
    check(!previous?.session || previous.session === linked, '原记录属于另一会话。');
    next.push({ ...row, imported: now, session: linked, method });
  }
  // 相同时间沿用接口顺序；没有时间的条目仅按录入时间排序，界面始终标示这一局限。
  return next.sort((a, b) => (b.at ?? b.imported) - (a.at ?? a.imported)).slice(0, MAX_HISTORY);
}

export function stats(history, size) {
  const graded = history.filter(r => r.status !== 'pending').slice(0, size);
  const passed = graded.filter(r => r.status === 'pass').length;
  const failures = {};
  for (const row of graded) {
    if (row.status === 'fail') failures[row.reason] = (failures[row.reason] ?? 0) + 1;
  }
  const ratio = graded.length ? passed / graded.length : null;
  return { total: graded.length, passed, failed: graded.length - passed, ratio, failures,
    pending: history.filter(row => row.status === 'pending').length,
    goal: graded.length < size ? '样本不足' : ratio >= 0.9 ? '达到目标' : ratio >= 0.85 ? '达到最低线' : '低于最低线' };
}

function describe(history, size) {
  const s = stats(history, size);
  const rate = s.ratio == null ? '暂无判卷' : `${(100 * s.ratio).toFixed(1)}%`;
  const failures = Object.entries(s.failures).map(([k, n]) => `${reasons[k]} ${n}`).join('、');
  return `近 ${size} 条：${s.passed}/${s.total} 合格 · ${rate} · ${s.goal} · 失败 ${s.failed}${failures ? `（${failures}）` : ''}`;
}

export default function Quality(props) {
  const { h, solid, ui, api, usePanelVisible } = window.workbench;
  const visible = usePanelVisible();
  const [open, setOpen] = solid.createSignal(false);
  const [revision, refresh] = solid.createSignal(0);
  const [headline, setHeadline] = solid.createSignal('判卷核对 · 仅本机预览');
  const area = h('div', { class: 'plugin-scene-content' });
  const line = (...nodes) => h('div', { class: 'plugin-scene-row' }, ...nodes);
  const note = text => h('div', { class: 'muted' }, text);
  const action = (title, path, onClick) => h('button', { class: 'btn btn-sm btn-ghost', type: 'button',
    title, 'aria-label': title, onClick }, h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
    h('path', { d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round' })));
  const reload = () => refresh(n => n + 1);
  solid.createEffect(() => ({ open: open(), visible: visible(), rev: revision(), busy: props.busy, readonly: props.readonly,
    sessionId: props.sessionId, hostInstanceId: props.hostInstanceId, projectPath: props.projectPath,
    sceneId: props.sceneId, convKey: props.convKey }), scope => {
    setHeadline('判卷核对 · 仅本机预览');
    area.replaceChildren();
    if (!scope.open || !scope.visible || scope.readonly) return;
    if (scope.busy || !sessionId(scope.sessionId)) {
      area.append(note('请等待当前会话完成首轮，再展开核对。'));
      return;
    }
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && open() && visible() && !props.readonly && !props.busy &&
      props.sessionId === scope.sessionId && props.hostInstanceId === scope.hostInstanceId &&
      props.projectPath === scope.projectPath && props.sceneId === scope.sceneId && props.convKey === scope.convKey;
    const notice = h('div', { role: 'status' }, '正在核对当前厂商…');
    area.append(notice);
    let stopReceiving = () => {};
    const close = () => { abort.abort(); stopReceiving(); };
    async function load() {
      const { state } = await api(`/api/plugin-state/${ID}/sessions/${scope.sessionId}/scene.json`, { signal: abort.signal });
      if (!current()) return;
      const key = qualityKey(scope, state);
      const raw = localStorage.getItem(key);
      const history = readHistory(raw);
      const provider = state.model.split('/')[0];
      const channel = state.route === 'target' ? '目标' : '备用';
      const channelName = `${channel} · ${provider}`;
      const pending = stats(history, 100).pending;
      setHeadline(`判卷核对 · ${channelName} · 已录 ${history.length} · 未判 ${pending}`);
      const preview = h('div', { class: 'plugin-scene-content' });
      const input = h('textarea', { class: 'textarea', rows: 3, maxlength: 32768, 'aria-label': '手动录入脱敏判卷，按新到旧',
        placeholder: '未通过 用户1轮·助手20轮 原因：用户交互轮数不足\n合格 用户2轮·助手18轮' });
      const reset = action('放弃当前预览并重新读取', 'M13 7a5 5 0 1 0 0 3M13 3v4H9', reload);
      notice.textContent = state.route === 'target' ? '在同一窗口另一个标签登录厂商，返回此页点击伴随扩展图标。' : '备用模型仅支持手工录入。';
      const header = h('div', { class: 'plugin-scene-content' }, note(`${channelName} · ${scope.projectPath}`),
        note(describe(history, 20)), note(describe(history, 100)),
        note(`未判卷 ${pending} 条，不入分母。仅统计已确认样本，可能缺页；缺时间按录入顺序。`));
      const manual = action('预览手工判卷', 'M1 8Q8-2 15 8Q8 18 1 8ZM6 8a2 2 0 104 0a2 2 0 10-4 0', () => {
        if (!current()) return;
        try { show(parseManual(input.value), 'manual'); } catch (error) { notice.textContent = error.message; }
      });
      area.replaceChildren(header, line(notice, reset), input, line(note('手工备用 · 一行一条，新到旧'), manual), preview);
      function show(rows, method) {
        const reviews = reviewBatch(history, rows);
        stopReceiving();
        manual.disabled = true;
        input.value = '';
        input.hidden = true;
        const exclude = new Set();
        const associate = new Set();
        let saving = false;
        const controls = reviews.map(({ row, kind }, i) => {
          const duplicate = kind === 'duplicate';
          const status = { duplicate: '已重复，不再录入', suspect: '轮数相同，需核对', update: '更新未判记录', new: '待核对' }[kind];
          const toggle = (text, selection) => h('label', null, h('input', { type: 'checkbox', disabled: duplicate,
            onChange: e => { if (e.currentTarget.checked) selection.add(i); else selection.delete(i); } }), text);
          return line(`${i + 1}. ${labels[row.status]} · 用户 ${row.user} / 助手 ${row.assistant}`,
            row.reason ? reasons[row.reason] : '', row.at ? new Date(row.at).toLocaleString() : '时间未知',
            row.fingerprint ? `#${row.fingerprint.slice(0, 8)}` : '无可靠 ID', status,
            duplicate ? null : toggle('重复或非本项目，排除', exclude), duplicate ? null : toggle('关联本会话', associate));
        });
        const verify = h('input', { type: 'checkbox' });
        const save = action('确认将核对后的判卷记入本机历史', 'M2 8l4 4 8-8', async () => {
          if (!current() || saving) return;
          if (!verify.checked || associate.size > 1) {
            notice.textContent = '请确认归属与重复项，最多关联一条到当前会话。'; return;
          }
          saving = true;
          const commit = () => {
            if (!current()) return;
            check(localStorage.getItem(key) === raw, '历史已更新，请刷新后重新核对。');
            const next = applyBatch(history, rows, { method, now: Date.now(), exclude,
              session: scope.sessionId, associate: [...associate][0] });
            localStorage.setItem(key, JSON.stringify(next));
            reload();
          };
          try {
            if (navigator.locks) await navigator.locks.request(key, commit);
            else commit();
          } catch {
            if (current()) notice.textContent = '保存失败或历史已变更，请刷新后重新核对。';
          } finally { saving = false; }
        });
        notice.textContent = `${method === 'query' ? '扩展送达' : '手工'} ${reviews.length} 条，尚未入账。`;
        preview.replaceChildren(...controls, line(h('label', null, verify,
          `我已核对 ${channelName}、项目归属、重复项及缺口`), save));
      }
      if (state.route !== 'target') return;
      const port = crypto.randomUUID();
      const receive = event => {
        if (!current() || document.visibilityState !== 'visible') return;
        try {
          const rows = acceptEvent(event, port, window.location.origin, window);
          if (rows) show(rows, 'query');
        } catch { notice.textContent = '明细不完整或 ID 冲突，未导入，请核对或手工录入。'; }
      };
      stopReceiving = () => {
        window.removeEventListener('message', receive);
        if (area.dataset.ccQualityPort === port) delete area.dataset.ccQualityPort;
      };
      area.dataset.ccQualityPort = port;
      window.addEventListener('message', receive);
    }
    void load().catch(() => {
      if (current()) area.replaceChildren(note('计量或本机历史不可用，未写入。'), action('重新读取', 'M13 7a5 5 0 1 0 0 3M13 3v4H9', reload));
    });
    return close;
  });
  return h(ui.CollapsibleOverlayCard, { open, onToggle: () => setOpen(value => !value),
    header: h('span', null, headline), ariaLabel: '判卷核对', maxBodyHeight: '40vh' }, area);
}
