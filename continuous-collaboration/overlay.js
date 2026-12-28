/** 单文件 Blob 模块。只使用宿主已核验的当前作用域；不把聊天内容或差异存进浏览器。 */
const ID = 'continuous-collaboration';
export const AUTO_HANDOFF_PREFIX = '【自动交接】';
export const AUTO_CONTINUE_PREFIX = '【自动继续】';
export const HANDOFF_RESUME_PROMPT = '请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。';

const samePath = path => typeof path !== 'string' ? null : /^[a-z]:[\\/]/i.test(path)
  ? path.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase() : path.replace(/\/+$/, '') || '/';
const sid = /^[a-zA-Z0-9_-]{8,80}$/;
const checkpoint = /^[a-zA-Z0-9_-]{1,128}$/;
const host = entry => entry.hostInstanceId || (!entry.hostId || entry.hostId === 'local' ? 'local' : undefined);
const seenBusyKeys = new Set();

export function scopeOf(props) {
  if (props.readonly || !props.hostInstanceId || !props.projectPath || !props.convKey ||
      props.sceneId !== `ext-${ID}` || !sid.test(props.sessionId ?? '')) return null;
  const { hostInstanceId, projectPath, sceneId, convKey, sessionId, hostId } = props;
  return { hostInstanceId, projectPath, sceneId, convKey, sessionId, hostId: hostId || 'local' };
}

function scopeKey(scope) {
  return JSON.stringify([scope.hostInstanceId, samePath(scope.projectPath), scope.sceneId, scope.sessionId]);
}

/** 自动交接链级标记：同一宿主实例/项目/场景在当前标签共享，不随自动开启的新会话丢失。 */
export function chainStopKey(scope) {
  return `cc:chain-stop:${JSON.stringify([scope.hostInstanceId, samePath(scope.projectPath), scope.sceneId])}`;
}

const DEFAULT_MAX_HANDOFFS = 10;
const MAX_HANDOFFS_LIMIT = 100;
const DEFAULT_ROUND_LIMIT = 86;
const MIN_ROUND_LIMIT = 20;
const MAX_ROUND_LIMIT = 90;
const DEFAULT_TARGET_ASSISTANT_ROUNDS = 15;
const MIN_TARGET_ASSISTANT_ROUNDS = 1;
const MAX_TARGET_ASSISTANT_ROUNDS = 90;
const DEFAULT_TARGET_USER_TURNS = 2;
const MIN_TARGET_USER_TURNS = 1;
const MAX_TARGET_USER_TURNS = 10;

/** 单场最大允许轮次；缺省或非法值回退默认 86（有效范围 20..90）。 */
export function maxRoundsOf(state) {
  const raw = state?.maxRounds;
  return Number.isSafeInteger(raw) && raw >= MIN_ROUND_LIMIT && raw <= MAX_ROUND_LIMIT ? raw : DEFAULT_ROUND_LIMIT;
}

/** 最小助手回复轮次（最低合格/交接线）；缺省或非法值回退默认 15（1..90）。 */
export function targetAssistantRoundsOf(state) {
  const raw = state?.targetAssistantRounds;
  return Number.isSafeInteger(raw) && raw >= MIN_TARGET_ASSISTANT_ROUNDS && raw <= MAX_TARGET_ASSISTANT_ROUNDS
    ? raw : DEFAULT_TARGET_ASSISTANT_ROUNDS;
}

/** 最小用户交互轮次（最低合格/交接线）；缺省或非法值回退默认 2（1..10）。 */
export function targetUserTurnsOf(state) {
  const raw = state?.targetUserTurns;
  return Number.isSafeInteger(raw) && raw >= MIN_TARGET_USER_TURNS && raw <= MAX_TARGET_USER_TURNS
    ? raw : DEFAULT_TARGET_USER_TURNS;
}

/** 交接所需的最小真实交互轮数：直接采用配置的最小交互目标（默认 2）。 */
export function handoffMinUserTurnsOf(state) {
  return targetUserTurnsOf(state);
}

/** 目标模型场次的合格判定：助手回复轮次与主持人交互轮次均须达到配置的最小值。 */
export function qualificationOf(state) {
  if (!state || state.route !== 'target') return null;
  const assistants = Number.isSafeInteger(state.assistants) ? state.assistants : 0;
  const userTurns = Number.isSafeInteger(state.userTurns) ? state.userTurns : (state.calls > 0 ? 1 : 0);
  const targetAssistants = targetAssistantRoundsOf(state);
  const targetUserTurns = targetUserTurnsOf(state);
  return {
    qualified: assistants >= targetAssistants && userTurns >= targetUserTurns,
    assistants,
    userTurns,
    targetAssistants,
    targetUserTurns,
  };
}

/** 单链累计交接次数；旧状态无该字段时按轮次号回退估算（第 N 场已交接 N-1 次）。 */
export function handoffCountOf(state) {
  if (Number.isSafeInteger(state?.handoffCount) && state.handoffCount >= 0) return state.handoffCount;
  const round = Number.isSafeInteger(state?.roundNumber) && state.roundNumber > 0 ? state.roundNumber : 1;
  return Math.max(0, round - 1);
}

/** 单链最大交接次数配置；缺省或非法值回退默认 10。 */
export function maxHandoffsOf(state) {
  const raw = state?.maxHandoffs;
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= MAX_HANDOFFS_LIMIT ? raw : DEFAULT_MAX_HANDOFFS;
}

export function handoffLimitReached(state) {
  return handoffCountOf(state) >= maxHandoffsOf(state);
}

export function belongs(entry, scope) {
  return !!entry && host(entry) === scope.hostInstanceId && samePath(entry.projectPath) === samePath(scope.projectPath);
}

function visible(entry) {
  return entry.text ?? entry.segments?.filter(part => part.kind === 'text').map(part => part.text).join('') ?? '';
}

function scrubSnippet(text, maxChars) {
  const cleaned = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/(?:sk-[A-Za-z0-9_-]{12,}|(?:token|api[_-]?key|secret|password)\s*[:=]\s*[^\s,;'"`]{6,})/giu, '[已脱敏]')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

// 保留需求标题供本机查看；交接不直接拼接回复、报错、工具或任意用户原文。
export function groupRequests(entries, overrides = {}) {
  const groups = [];
  let current;
  for (const row of entries) {
    if (row.partial) continue;
    if (row.role === 'user') {
      const text = visible(row).trim();
      const id = row.messageId || `line-${row.index}`;
      const auto = !!row.answerMessageId || text.startsWith(AUTO_CONTINUE_PREFIX) || /^(?:追加|补充|再补充|继续上次|接上条|追改|更正|同一需求)(?:[：:，,\s]|$)/u.test(text);
      const merge = Object.hasOwn(overrides, id) ? overrides[id] === true : auto;
      if (!current || !merge) {
        current = { id, title: text.slice(0, 76), requests: [], checkpoints: [], completed: 0, failed: 0, checks: [] };
        groups.push(current);
      }
      current.requests.push({ id, merged: current.requests.length > 0, title: text.slice(0, 60) });
    } else if (row.role === 'assistant' && current) {
      if (row.error) current.failed++;
      else current.completed++;
      if (checkpoint.test(row.checkpointId ?? '') && !current.checkpoints.includes(row.checkpointId)) {
        current.checkpoints.unshift(row.checkpointId);
      }
      // 只提取明确公布的测试数字，不读取工具输出，更不能把“回复结束”写成“验收通过”。
      const test = /(?:测试|用例|单测)[：:\s]*(\d{1,6})\s*\/\s*(\d{1,6})\s*(?:通过|成功)/u.exec(visible(row));
      if (test) current.checks.push(`${test[1]}/${test[2]}`);
    }
  }
  return groups;
}

export function handoffText(scope, group) {
  const goal = group.title.replace(/^【本次(?:目标|备用)】/u, '').trim();
  const safeGoal = /^[\p{Script=Han}，。、：？！\s]{1,60}$/u.test(goal) && !/密[钥码]|账号|令牌|凭据/u.test(goal);
  return [
    `来源：${scope.sessionId} · 需求 ${group.id}（检查点留在原会话）`,
    `目标：${safeGoal ? goal : '请补充脱敏后的任务目标'}`,
    `已有进度：${group.completed} 条正常回复，${group.failed} 条错误，${group.checkpoints.length} 个检查点。请补充已完成项。`,
    `验证：${group.checks.length ? `回复报告测试 ${group.checks.at(-1)} 通过，需复核` : '未提取到明确测试结果，请核对'}`,
    '风险：先确认工作区状态，勿重复执行结果未明的操作。',
    '待办与下一步：',
  ].join('\n');
}

/** 检测最新一条助手回复是否已明确落盘 HANDOFF.md 并要求新开会话接棒。 */
export function detectHandoffReady(rows) {
  if (!Array.isArray(rows) || !rows.length) return false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.partial || row?.role !== 'assistant') continue;
    const text = visible(row).trim();
    if (!text) continue;
    if (!/HANDOFF\.md/i.test(text)) return false;
    return text.includes(HANDOFF_RESUME_PROMPT) ||
      /(?:已(?:落盘|写入|创建|更新|生成|保存)[^。\n]{0,24}HANDOFF\.md|HANDOFF\.md[^。\n]{0,24}已(?:落盘|写入|创建|更新|生成|保存)|请新开会话)/u.test(text);
  }
  return false;
}

/**
 * 判断本轮刚结束后是否触发自动交接：
 * - 必须刚在本视图从 busy 变为 idle（浏览历史绝不误触）；
 * - 目标模型必须已完成 ≥2 轮用户交互，严禁把 1 轮会话直接切走；
 * - 未超过连续自动交接上限且尚未提交过。
 */
export function shouldAutoHandoff({ state, rows, seenBusy, alreadySubmitted, chainStopped = false }) {
  if (!seenBusy || alreadySubmitted) return { trigger: false };
  if (chainStopped) return { trigger: false, reason: '自动交接链已终止，本会话不再自动开启下一场' };
  if (!state || state.route !== 'target' || state.autoHandoff === false) return { trigger: false };
  if (handoffLimitReached(state)) {
    return { trigger: false, reason: `已达到单链最大交接次数（${maxHandoffsOf(state)} 次），停止自动交接` };
  }
  const readyDoc = detectHandoffReady(rows);
  const calls = Number.isSafeInteger(state.calls) ? state.calls : 0;
  const maxRounds = maxRoundsOf(state);
  const hitLimit = state.phase === '仅本地' || calls >= maxRounds;
  const userTurns = Number.isSafeInteger(state.userTurns) ? state.userTurns : (calls > 0 ? 1 : 0);
  const minUserTurns = handoffMinUserTurnsOf(state);
  if (userTurns < minUserTurns) {
    return { trigger: false, reason: `用户交互不足 ${minUserTurns} 轮，请先在当前会话完成第 ${minUserTurns} 轮交互后再交接` };
  }
  if (!hitLimit) {
    if (!readyDoc) return { trigger: false };
    const assistants = Number.isSafeInteger(state.assistants) ? state.assistants : 0;
    const minAssistantRounds = targetAssistantRoundsOf(state);
    if (assistants < minAssistantRounds) {
      return {
        trigger: false,
        continueCurrent: true,
        assistants,
        minAssistantRounds,
        reason: `尚未达到本场最小助手回复轮次（${assistants}/${minAssistantRounds}），暂不交接，继续当前会话一轮`,
      };
    }
    // 最小助手回复与最小用户交互均满足：随时可按 HANDOFF.md 交接，无需等待单场最大允许轮次。
  }
  const count = Number.isSafeInteger(state.autoHandoffCount) ? state.autoHandoffCount : 0;
  const limit = Number.isSafeInteger(state.maxAutoHandoffs) ? state.maxAutoHandoffs : 5;
  if (count >= limit) {
    return { trigger: false, reason: `已达连续自动接棒上限（${limit} 场），请主持人核对后手工交接` };
  }
  return { trigger: true, mode: readyDoc ? 'handoff-doc' : 'protection-line' };
}

function formatTodoLines(todos) {
  const items = Array.isArray(todos?.items) ? todos.items : [];
  if (!items.length) return '';
  const icon = status => status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '○';
  const lines = items.slice(0, 12).map(item => {
    const note = item.note ? `（${scrubSnippet(item.note, 80)}）` : '';
    return `- [${icon(item.status)}] ${scrubSnippet(item.content, 100)}${note}`;
  });
  return lines.join('\n');
}

/** 校验单会话决策状态响应：none = 无待确认；pending = 有待确认项；unknown = 结构不完整或损坏。 */
export function pendingDecisionState(decisions) {
  if (!decisions || typeof decisions !== 'object' || decisions.corrupted === true) return 'unknown';
  const head = decisions.head;
  if (!head || typeof head !== 'object' || typeof head.sessionId !== 'string' ||
      !Number.isSafeInteger(head.revision) || head.revision < 0 ||
      !(head.pendingId === null || (typeof head.pendingId === 'string' && head.pendingId !== ''))) return 'unknown';
  return head.pendingId === null ? 'none' : 'pending';
}

/** 一键交接首条消息：人工点击触发，不使用自动交接前缀（不占用自动接棒次数），仍仅携带脱敏摘要。 */
export function quickHandoffText(scope, groups, rows, todos, handoffReady = false) {
  const todoBlock = formatTodoLines(todos);
  const activeGroup = Array.isArray(groups) && groups.length ? groups[groups.length - 1] : undefined;
  const goalText = activeGroup
    ? scrubSnippet(activeGroup.title.replace(/^【(?:本次目标|本次备用|自动交接|自动继续)】/u, ''), 200)
    : '请结合当前工作区与历史继续未完成任务';
  let latestAssistant = '';
  if (Array.isArray(rows)) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]?.partial || rows[i]?.role !== 'assistant') continue;
      const text = visible(rows[i]).trim();
      if (text) { latestAssistant = scrubSnippet(text, 800); break; }
    }
  }
  const parts = [
    handoffReady
      ? HANDOFF_RESUME_PROMPT
      : '请承接上一场圆桌继续执行并验证（已由主持人一键交接，原检查点保留在原会话；若项目根目录已有 HANDOFF.md 请优先阅读核对）。',
    `来源会话：${scope.sessionId}（原检查点保留在原会话）`,
    `议题目标：${goalText}`,
  ];
  if (latestAssistant) parts.push(`最近阶段进展：\n${latestAssistant}`);
  if (todoBlock) parts.push(`待办清单：\n${todoBlock}`);
  if (activeGroup?.checks?.length) {
    parts.push(`验证记录：回复报告测试 ${activeGroup.checks.at(-1)} 通过，请按需复核`);
  }
  parts.push('下一步：请先核对 git status 与当前代码进度，直接从进行中/未完成项继续；完成首阶段核对或阶段改动后向主持人汇报确认，直至全部验收闭环。');
  return parts.join('\n\n');
}

/** 构造未达到最小助手回复轮次时的当前会话自动续推消息（不算一次真实主持人交互）。 */
export function autoContinueText(state) {
  const assistants = Number.isSafeInteger(state?.assistants) ? state.assistants : 0;
  const minAssistantRounds = targetAssistantRoundsOf(state);
  return `${AUTO_CONTINUE_PREFIX}当前助手回复 ${assistants}/${minAssistantRounds}，尚未达到本场最小助手回复轮次；请留在当前会话继续推进未完成任务，不要提前交接或重复写入 HANDOFF.md，达到最小轮次并满足最小用户交互后再按纪要交接。`;
}

/** 构造自动交接首条消息：优先按 HANDOFF.md 接棒，95% 突发撞线时附纯本地结构化进度兜底。 */
export function autoHandoffText(scope, groups, rows, todos, mode, maxRounds = DEFAULT_ROUND_LIMIT) {
  const roundLimit = Number.isSafeInteger(maxRounds) && maxRounds >= MIN_ROUND_LIMIT && maxRounds <= MAX_ROUND_LIMIT
    ? maxRounds : DEFAULT_ROUND_LIMIT;
  const todoBlock = formatTodoLines(todos);
  if (mode === 'handoff-doc') {
    const parts = [
      `${AUTO_HANDOFF_PREFIX}${HANDOFF_RESUME_PROMPT}`,
      `来源会话：${scope.sessionId}（原检查点保留在原会话）`,
    ];
    if (todoBlock) parts.push(`当前待办快照：\n${todoBlock}`);
    return parts.join('\n\n');
  }
  const activeGroup = Array.isArray(groups) && groups.length ? groups[groups.length - 1] : undefined;
  const goalText = activeGroup
    ? scrubSnippet(activeGroup.title.replace(/^【(?:本次目标|本次备用|自动交接|自动继续)】/u, ''), 200)
    : '请结合当前工作区与历史继续未完成任务';
  let latestAssistant = '';
  if (Array.isArray(rows)) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]?.partial || rows[i]?.role !== 'assistant') continue;
      const t = visible(rows[i]).trim();
      if (t) { latestAssistant = scrubSnippet(t, 800); break; }
    }
  }
  const parts = [
    `${AUTO_HANDOFF_PREFIX}上一场圆桌触及 ${roundLimit} 轮/220K 保护线，已自动整理本地纪要开启下一场，请承接继续执行并验证（若项目根目录已有 HANDOFF.md 请优先阅读核对）：`,
    `来源场次：${scope.sessionId}（原检查点保留在原会话）`,
    `议题目标：${goalText}`,
  ];
  if (latestAssistant) parts.push(`最近阶段进展：\n${latestAssistant}`);
  if (todoBlock) parts.push(`待办清单：\n${todoBlock}`);
  if (activeGroup?.checks?.length) {
    parts.push(`验证记录：回复报告测试 ${activeGroup.checks.at(-1)} 通过，请按需复核`);
  }
  parts.push('下一步：请先核对 git status 与当前代码进度，直接从进行中/未完成项继续；完成首阶段核对或阶段改动后向主持人汇报确认，直至全部验收闭环。');
  return parts.join('\n\n');
}

export async function loadRequests(scope, get) {
  let before;
  let updated;
  let rows = [];
  const path = `/api/sessions/${scope.sessionId}/transcript?compact=1&preview=1&limit=100`;
  for (let page = 0; page < 12; page++) {
    const data = await get(path + (before == null ? '' : `&before=${before}`));
    const meta = data.meta;
    if (data.sessionId !== scope.sessionId || meta?.id !== scope.sessionId || meta.scene !== scope.sceneId ||
        !belongs(meta, scope) || (updated && updated !== meta.updatedAt) || !Array.isArray(data.entries) ||
        !Number.isSafeInteger(data.start) || data.start < 0 || (before != null && data.start >= before)) {
      throw new Error('会话归属或版本变化，请刷新');
    }
    updated = meta.updatedAt;
    rows = data.entries.filter(e => !e.partial).map((e, index) => ({ role: e.role, text: visible(e).slice(0, 4096),
      messageId: e.messageId, answerMessageId: e.answerMessageId, index: data.start + index,
      error: !!e.error, checkpointId: e.checkpointId })).concat(rows);
    if (!data.start) return rows;
    before = data.start;
  }
  throw new Error('历史过长，未完整核验，已停止归组');
}

export async function previewLatest(scope, group, done, get) {
  const id = group.checkpoints.find(value => !done.has(value));
  if (!checkpoint.test(id ?? '')) throw new Error('没有可核对的检查点');
  const query = new URLSearchParams({ hostId: scope.hostId, projectPath: scope.projectPath, limit: '200' });
  const list = await get(`/api/checkpoints?${query}`);
  const cp = list.checkpoints.find(item => item.id === id);
  if (!belongs(cp, scope) || cp.sessionId !== scope.sessionId) throw new Error('无法核验检查点归属，停止回滚');
  const { diffs } = await get(`/api/checkpoints/${id}/diff?hostId=${encodeURIComponent(scope.hostId)}`);
  if (!Array.isArray(diffs) || !diffs.length || diffs.some(d => d.diverged)) throw new Error('文件冲突或差异不可用，停止回滚');
  return { id, diffs, key: scopeKey(scope), groupId: group.id };
}

export async function rollbackOne(scope, preview, group, done, send) {
  if (!preview || preview.key !== scopeKey(scope) || preview.groupId !== group.id ||
      group.checkpoints.find(id => !done.has(id)) !== preview.id) throw new Error('预览已过期');
  const result = await send(`/api/checkpoints/${preview.id}/rollback`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hostId: scope.hostId }),
  });
  if (!Array.isArray(result?.restored) || !Array.isArray(result?.deleted)) throw new Error('结果未知，请核对文件');
  done.add(preview.id);
}

const icons = {
  refresh: 'M13 7a5 5 0 1 0 0 3M13 3v4H9', link: 'M6 10l4-4M5 8L3 10a2.1 2.1 0 003 3l2-2M8 5l2-2a2.1 2.1 0 013 3l-2 2',
  split: 'M3 2v12M8 3h5v4M8 13h5V9', view: 'M1 8Q8-2 15 8Q8 18 1 8ZM6 8a2 2 0 104 0a2 2 0 10-4 0',
  undo: 'M3 4v4h4M3 8a5 5 0 1 1 2 5', send: 'M2 2l12 6-12 6 2-6-2-6M4 8h10',
  note: 'M3 2h7l3 3v9H3ZM6 7h4M6 10h4', close: 'M3 3l10 10M3 13L13 3',
  stop: 'M4 4h8v8H4Z', play: 'M4 3l8 5-8 5Z', handoff: 'M2 8h9M8 5l3 3-3 3M13 3v10',
};

function stored(key, fallback) {
  try { return JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; }
}

export default function Collaboration(props) {
  const { h, api, ui, sessionTodos, solid: { createEffect, createSignal } } = window.workbench;
  const [open, setOpen] = createSignal(false);
  const [summary, setSummary] = createSignal('纯文本 · 首次短需求需授权备用模型');
  const [revision, refresh] = createSignal(0);
  const content = h('div', { class: 'plugin-scene-content' });
  const reload = () => refresh(n => n + 1);
  const action = (name, title, onClick) => h('button', { type: 'button', class: 'btn btn-sm btn-ghost', title,
    'aria-label': title, onClick }, h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
    h('path', { d: icons[name], stroke: 'currentColor', 'stroke-width': 1.4, fill: 'none', 'stroke-linecap': 'round' })));
  const row = (...nodes) => h('div', { class: 'plugin-scene-row' }, ...nodes);
  const hint = text => h('div', { class: 'muted' }, text);
  createEffect(() => ({ scope: scopeOf(props), busy: props.busy, open: open(), rev: revision() }), view => {
    const { scope } = view;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && !!scope && scopeKey(scope) === scopeKey(scopeOf(props) ?? {}) &&
      props.convKey === scope.convKey && props.busy === view.busy && props.hostId === scope.hostId;
    const call = async (path, options = {}) => {
      if (!current()) throw new Error('视图已切换');
      const value = await api(path, { ...options, signal });
      if (!current()) throw new Error('视图已切换');
      return value;
    };
    let timer;
    const cleanup = () => { controller.abort(); clearTimeout(timer); };
    const info = '圆桌会议 · 仅文本。每场控制在 220K 上下文与配置的最大允许轮次（20~90）内；达到最小助手回复轮次与最小用户交互次数即可按纪要交接，不必等到最大轮次；支持运行中插话引导方向（实时计入交互轮次）、一键交接、保护线自动交接与一键终止自动交接链。';
    content.replaceChildren(hint(info));
    if (!scope) {
      setSummary('圆桌会议 · 首次短需求需授权备用模型');
      return cleanup;
    }
    const sKey = scopeKey(scope);
    const chainStop = chainStopKey(scope);
    const chainStopped = () => stored(chainStop, false) === true;
    function stopChain() {
      if (!current()) return;
      sessionStorage.setItem(chainStop, JSON.stringify(true));
      seenBusyKeys.delete(sKey);
      if (props.busy && typeof props.abortTurn === 'function') {
        try { props.abortTurn(); } catch { /* 即使中止请求失败，也保留自动交接链终止标记。 */ }
      }
      reload();
    }
    function resumeChain() {
      if (!current()) return;
      sessionStorage.removeItem(chainStop);
      reload();
    }
    const chainButton = () => chainStopped()
      ? action('play', '恢复自动交接链', resumeChain)
      : action('stop', '一键终止自动会话（中止当前轮并关闭自动交接链）', stopChain);
    if (view.busy && !chainStopped()) seenBusyKeys.add(sKey);
    const justFinished = !view.busy && seenBusyKeys.has(sKey);

    setSummary('圆桌会议 · 正在核对预算' + (chainStopped() ? ' · 自动已终止' : ''));
    const notice = h('div', { role: 'status' });
    const list = h('div', { class: 'plugin-scene-content' });
    const review = h('div', { class: 'plugin-scene-content' });
    const origin = hint('');
    content.append(origin, row(action('refresh', '重新核对当前会话', reload),
      action('handoff', '一键交接并开启下一场会话', () => void quickHandoff()),
      chainButton(), notice), review, list);
    const key = `cc:${sKey}`;
    let latestState;
    const autoKey = `${key}:auto-handoff`;
    const overrides = stored(`${key}:groups`, {});
    const done = new Set(stored(`${key}:done`, []));
    let locked = false;
    const safeAction = fn => async () => {
      if (!current() || locked || props.busy) return;
      locked = true;
      try { await fn(); } catch {
        if (current()) {
          review.replaceChildren();
          notice.textContent = '操作停止：请核对归属、冲突或受理状态，未自动重试。';
        }
      } finally { locked = false; }
    };
    const close = () => review.replaceChildren();
    async function quickHandoff() {
      if (!current() || locked) return;
      if (props.busy) { notice.textContent = '执行中，结束后再一键交接。'; return; }
      if (chainStopped()) { notice.textContent = '自动交接链已终止，请先点击恢复图标后再一键交接。'; return; }
      if (typeof props.continueFrom !== 'function') { notice.textContent = '当前宿主未提供交接口，无法一键交接。'; return; }
      const state = latestState;
      if (!state) { notice.textContent = '正在核对当前会话，请稍候再试。'; return; }
      if (state.route !== 'target') { notice.textContent = '仅目标模型场次支持一键交接。'; return; }
      if (handoffLimitReached(state)) {
        notice.textContent = `已达到单链最大交接次数（${maxHandoffsOf(state)} 次），请提高插件配置或新建独立任务链。`; return;
      }
      const userTurns = Number.isSafeInteger(state.userTurns) ? state.userTurns : (state.calls > 0 ? 1 : 0);
      const minUserTurns = handoffMinUserTurnsOf(state);
      if (userTurns < minUserTurns) {
        notice.textContent = `本场主持人交互不足 ${minUserTurns} 轮，请先完成第 ${minUserTurns} 轮真实交互后再一键交接。`; return;
      }
      const assistants = Number.isSafeInteger(state.assistants) ? state.assistants : 0;
      const minAssistantRounds = targetAssistantRoundsOf(state);
      if (assistants < minAssistantRounds) {
        notice.textContent = `本场助手回复不足 ${minAssistantRounds} 轮，请先完成至少 ${minAssistantRounds} 轮助手回复后再一键交接。`; return;
      }
      const quickKey = `${key}:quick-handoff`;
      if (stored(quickKey, 'ready') !== 'ready') {
        notice.textContent = '已提交或结果未明，请先核对新会话，不重复发送。'; return;
      }
      locked = true;
      try {
        const query = new URLSearchParams({ projectPath: scope.projectPath, sceneId: scope.sceneId });
        if (scope.hostId && scope.hostId !== 'local') query.set('hostId', scope.hostId);
        const decisions = await call(`/api/sessions/${scope.sessionId}/decisions?${query.toString()}`);
        if (!current()) return;
        const pending = pendingDecisionState(decisions);
        if (pending === 'unknown') { notice.textContent = '未能核对待确认项，已停止一键交接。'; return; }
        if (pending === 'pending') {
          notice.textContent = '当前会话仍有待确认项，请先在底部待确认队列点击删除图标移出后再一键交接。'; return;
        }
        const rows = await loadRequests(scope, call);
        if (!current()) return;
        let todos = sessionTodos?.get?.(scope.sessionId) ?? null;
        if (!todos && sessionTodos?.fetch) todos = await sessionTodos.fetch(scope.sessionId).catch(() => null);
        if (!current()) return;
        const groups = groupRequests(rows, overrides);
        const text = quickHandoffText(scope, groups, rows, todos, detectHandoffReady(rows));
        sessionStorage.setItem(quickKey, JSON.stringify('unknown'));
        notice.textContent = '正在一键交接并开启下一场…';
        const status = await props.continueFrom(scope, text);
        if (status === 'rejected') {
          sessionStorage.removeItem(quickKey);
          if (current()) notice.textContent = '一键交接未受理（可能存在待确认项或配置变化），请核对后重试。';
          return;
        }
        if (status === 'unknown') {
          if (current()) notice.textContent = '一键交接结果未知，请先核对新会话，未自动重试。';
          return;
        }
        seenBusyKeys.delete(sKey);
        if (current()) notice.textContent = '已一键交接并开启下一场圆桌接棒。';
      } catch {
        sessionStorage.removeItem(quickKey);
        if (current()) notice.textContent = '无法完成一键交接，请核对会话状态与待确认项后重试。';
      } finally {
        locked = false;
      }
    }
    function handoff(group) {
      if (latestState && handoffLimitReached(latestState)) {
        notice.textContent = `已达到单链最大交接次数（${maxHandoffsOf(latestState)} 次），请提高插件配置或新建独立任务链。`; return;
      }
      const pendingKey = `${key}:handoff:${group.id}`;
      if (stored(pendingKey, 'ready') !== 'ready') {
        notice.textContent = '已提交或结果未明，请先核对新会话，不重复发送。';
        return;
      }
      const draft = h('textarea', { class: 'textarea', rows: 8, 'aria-label': '编辑纯文本交接', value: handoffText(scope, group) });
      review.replaceChildren(hint('逐项核对并补充下一步；确认后仅发送编辑后的文字，新会话独立计量。'), draft,
        row(action('close', '放弃交接', close), action('send', '确认新建会话并发送交接', safeAction(async () => {
          const text = draft.value.trim();
          if (!text || text.endsWith('待办与下一步：')) { notice.textContent = '请先补充下一步。'; return; }
          if (!props.continueFrom || stored(pendingKey, 'ready') !== 'ready' ||
              !window.confirm('确认将预览文字发到同一项目的新会话？')) return;
          sessionStorage.setItem(pendingKey, JSON.stringify('unknown'));
          const status = await props.continueFrom(scope, text);
          if (status === 'rejected') sessionStorage.removeItem(pendingKey);
          if (current()) notice.textContent = status === 'rejected' ? '未受理，请核对配置。' : '请核对新会话。';
        }))));
      draft.focus();
    }
    async function preview(group) {
      close();
      const result = await previewLatest(scope, group, done, call);
      if (!current()) return;
      const diff = result.diffs.map(d => `${d.path} · ${d.status}\n写前：\n${d.before ?? '无'}\n当前：\n${d.after ?? '无'}`).join('\n\n');
      review.replaceChildren(hint(`最新待回滚：${result.id}。每次只恢复一轮，不含 Shell 写入。`),
        h('pre', { class: 'scroll' }, diff), row(action('close', '关闭差异', close),
          action('undo', '确认回滚这一轮', safeAction(async () => {
            if (!window.confirm(`确认回滚检查点 ${result.id}？`)) return;
            close();
            await rollbackOne(scope, result, group, done, call);
            if (!current()) return;
            sessionStorage.setItem(`${key}:done`, JSON.stringify([...done]));
            reload();
          }))));
    }
    function render(rows) {
      const groups = groupRequests(rows, overrides);
      const turns = groups.reduce((n, group) => n + group.requests.length, 0);
      notice.textContent = `${groups.length} 个需求 · 用户输入 ${turns} 次（非有效提问判定）` + (chainStopped() ? ' · 自动交接已终止' : '');
      const first = groups[0]?.id;
      list.replaceChildren(...groups.reverse().map(group => {
        const remaining = group.checkpoints.filter(id => !done.has(id));
        return h('details', null, h('summary', null, `${group.title} · ${group.requests.length} 轮 · ${remaining.length} 个检查点`),
          ...group.requests.map(req => row(req.title, req.id !== first ? action(req.merged ? 'split' : 'link',
            req.merged ? '从本轮拆为独立需求' : '并入上一需求', safeAction(() => {
              overrides[req.id] = !req.merged;
              sessionStorage.setItem(`${key}:groups`, JSON.stringify(overrides));
              close(); render(rows);
            })) : null)),
          row(hint(group.failed ? `有 ${group.failed} 条错误，请核对` : '请查看回复确认交付情况'),
            remaining.length ? action('view', '按倒序预览下一检查点', safeAction(() => preview(group))) : null,
            action('note', '编辑交接草稿', safeAction(() => handoff(group)))));
      }));
    }
    async function tryAutoHandoff(state, rows) {
      if (locked) return false;
      const decision = shouldAutoHandoff({
        state,
        rows,
        seenBusy: justFinished,
        alreadySubmitted: stored(autoKey, 'ready') !== 'ready',
        chainStopped: chainStopped(),
      });
      if (decision.continueCurrent) {
        if (typeof props.continueCurrent !== 'function') {
          if (current()) notice.textContent = decision.reason || '尚未达到最小助手回复轮次，请继续当前会话一轮后再交接。';
          return false;
        }
        const continueKey = `${key}:auto-continue`;
        const token = `${decision.assistants}:${decision.minAssistantRounds}`;
        if (stored(continueKey, '') === token) return false;
        locked = true;
        seenBusyKeys.delete(sKey);
        sessionStorage.setItem(continueKey, JSON.stringify(token));
        try {
          if (current()) notice.textContent = decision.reason || '尚未达到最小助手回复轮次，正在继续当前会话一轮…';
          const status = await props.continueCurrent(scope, autoContinueText(state));
          if (status === 'rejected') {
            sessionStorage.removeItem(continueKey);
            if (current()) notice.textContent = '自动继续当前会话未受理（可能存在待确认项或配置变化），请手动继续一轮。';
            return false;
          }
          if (status === 'unknown') {
            if (current()) notice.textContent = '自动继续结果未知，请先核对当前会话，未自动重试。';
            return false;
          }
          if (current()) notice.textContent = '未达到最小助手回复轮次，已自动继续当前会话一轮；达到最小轮次与最小交互次数后再交接。';
          return true;
        } catch {
          sessionStorage.removeItem(continueKey);
          if (current()) notice.textContent = '自动继续当前会话失败，请核对后手动继续一轮。';
          return false;
        } finally {
          locked = false;
        }
      }
      if (!decision.trigger) {
        if (decision.reason && current()) notice.textContent = decision.reason;
        return false;
      }
      if (!props.continueFrom) return false;
      locked = true;
      seenBusyKeys.delete(sKey);
      sessionStorage.setItem(autoKey, JSON.stringify('submitted'));
      try {
        let todos = sessionTodos?.get?.(scope.sessionId) ?? null;
        if (!todos && sessionTodos?.fetch) {
          todos = await sessionTodos.fetch(scope.sessionId).catch(() => null);
        }
        if (!current()) return false;
        const groups = groupRequests(rows, overrides);
        const limit = maxRoundsOf(state);
        const text = autoHandoffText(scope, groups, rows, todos, decision.mode, limit);
        setSummary(decision.mode === 'handoff-doc'
          ? '圆桌会议 · 检测到 HANDOFF.md 纪要，正在自动开启下一场…'
          : `圆桌会议 · 触及 ${limit} 轮/220K 保护线，正在自动整理纪要开启下一场…`);
        const status = await props.continueFrom(scope, text);
        if (status === 'rejected') {
          sessionStorage.removeItem(autoKey);
          if (current()) notice.textContent = '自动开启下一场未受理（可能存在待确认决策或配置变化），请核对后手工交接。';
          return false;
        }
        if (current()) notice.textContent = '已自动开启下一场圆桌接棒。';
        return true;
      } catch {
        sessionStorage.removeItem(autoKey);
        if (current()) notice.textContent = '自动交接失败，请核对后手工交接。';
        return false;
      } finally {
        locked = false;
      }
    }
    async function update() {
      let state;
      try {
        const res = await call(`/api/plugin-state/${ID}/sessions/${scope.sessionId}/scene.json`);
        if (!current()) return;
        state = res.state;
        latestState = state;
        const source = state.source === 'measured' ? '实测' : '估算';
        const userTurns = Number.isSafeInteger(state.userTurns) ? state.userTurns : (state.calls > 0 ? 1 : 0);
        const assistants = Number.isSafeInteger(state.assistants) ? state.assistants : 0;
        const roundNo = Number.isSafeInteger(state.roundNumber) && state.roundNumber > 0 ? state.roundNumber : 1;
        const roundTag = state.route === 'target' ? `第 ${roundNo} 场 · ` : '';
        setSummary(`${roundTag}${state.phase} · ${state.model} · 交互 ${userTurns}/${targetUserTurnsOf(state)} 轮 · 交接 ${handoffCountOf(state)}/${maxHandoffsOf(state)} · 调用 ${state.calls}/${maxRoundsOf(state)} · 助手 ${assistants}/${targetAssistantRoundsOf(state)} · ${source} ${state.used}/${state.window}${chainStopped() ? ' · 自动已终止' : ''}`);
        if (state.sourceSessionId && view.open) {
          origin.textContent = `接棒自 ${state.sourceSessionId}（第 ${roundNo} 场），原检查点未迁移`;
        }
      } catch {
        if (current()) setSummary('圆桌会议 · 暂无可核对的计量');
      }
      if (!current()) return;
      if (view.busy) {
        notice.textContent = chainStopped() ? '执行中；自动交接链已终止，收尾后不会开启下一场。' : '执行中，结束后可核对需求和交接。';
        timer = setTimeout(update, 4000);
        return;
      }
      const needCheckAuto = justFinished && state?.route === 'target' && state.autoHandoff !== false && !chainStopped();
      if (view.open || needCheckAuto) {
        try {
          const rows = await loadRequests(scope, call);
          if (!current()) return;
          if (view.open) render(rows);
          if (needCheckAuto) {
            const handedOff = await tryAutoHandoff(state, rows);
            if (!handedOff) seenBusyKeys.delete(sKey);
          }
        } catch {
          seenBusyKeys.delete(sKey);
          if (current() && view.open) notice.textContent = '未能核验完整转录，请刷新。';
        }
      }
    }
    void update();
    return cleanup;
  });
  return h(ui.CollapsibleOverlayCard, { open, onToggle: () => setOpen(value => !value),
    header: h('span', null, summary), ariaLabel: '圆桌会议 · 议程、预算与纪要交接', maxBodyHeight: '40vh' }, content);
}
