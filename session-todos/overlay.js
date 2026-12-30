/**
 * session-todos · 对话区悬浮待办组件（Workbench 插件 API v2 · SolidJS）
 *
 * 组合全局原子组件 `window.workbench.ui.CollapsibleOverlayCard` 与
 * `window.workbench.sessionTodos.createSessionTodos(() => props.sessionId)`：
 * - 悬浮在对话内容主体底部之上、紧贴输入框上方
 * - 默认收起（仅展示汇总标题栏）；点击/键盘展开收起，同页面内按 sessionId 记住手动偏好，刷新页面后重置为收起
 * - 全部完成显示「已完成 N 个任务（共 N 个）」+ 删除线完成态；进行中显示脉冲圆点与当前步骤
 *
 * 注意：这是 Solid 组件（props 不解构），动态节点用 window.workbench.h 构建；
 * 宿主插件 API v2 已移除 React 运行时，不要引用。
 */
const { h, solid, registerChatOverlay, ui, sessionTodos } = window.workbench;
const { createEffect, createSignal } = solid;
const { CollapsibleOverlayCard } = ui;

/** 按 sessionId 记忆用户的手动展开/收起偏好（仅当前页面内有效，刷新页面重新加载模块后清空 → 回到默认收起） */
const userOpenPreference = new Map();
const EMPTY_ITEMS = [];

function CheckIcon() {
  return h(
    'svg',
    { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M3.2 8.4l3.1 3.1 6.5-6.8',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  );
}

function PendingIcon() {
  return h(
    'svg',
    { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true' },
    h('circle', {
      cx: '8',
      cy: '8',
      r: '4.6',
      stroke: 'currentColor',
      'stroke-width': '1.4',
    }),
  );
}

function InProgressIcon() {
  return h('span', { class: 'session-todo-dot', 'aria-hidden': 'true' });
}

function summarize(items) {
  let completed = 0;
  let active = null;
  for (const item of items) {
    if (item.status === 'completed') completed += 1;
    else if (item.status === 'in_progress' && active === null) active = item;
  }
  return {
    total: items.length,
    completed,
    allDone: items.length > 0 && completed === items.length,
    active,
  };
}

function activeTextOf(stats) {
  if (!stats.active) return null;
  return stats.active.activeForm || stats.active.content;
}

function summaryLabelOf(stats) {
  return `已完成 ${stats.completed} 个任务（共 ${stats.total} 个）`;
}

function summaryIconKind(stats) {
  if (stats.allDone) return 'done';
  if (stats.active) return 'active';
  return 'pending';
}

function renderSummaryIcon(kind) {
  if (kind === 'done') return CheckIcon();
  if (kind === 'active') return InProgressIcon();
  return PendingIcon();
}

function buildTodoItem(item) {
  const statusClass =
    item.status === 'completed'
      ? 'is-completed'
      : item.status === 'in_progress'
        ? 'is-in-progress'
        : 'is-pending';
  const icon =
    item.status === 'completed' ? CheckIcon() : item.status === 'in_progress' ? InProgressIcon() : PendingIcon();

  return h(
    'li',
    { class: `session-todo-item ${statusClass}` },
    h('span', { class: 'session-todo-item-icon' }, icon),
    h(
      'span',
      { class: 'session-todo-item-body' },
      h('span', { class: 'session-todo-item-text' }, item.content),
      item.note ? h('span', { class: 'session-todo-item-note' }, item.note) : null,
    ),
  );
}

function SessionTodoOverlay(props) {
  const state = sessionTodos.createSessionTodos(() => props.sessionId);
  const items = () => state()?.items ?? EMPTY_ITEMS;
  const stats = () => summarize(items());

  // 默认收起：未记录手动偏好时只显示汇总标题栏，避免悬浮卡片占用对话区
  const preferredOpen = props.sessionId && userOpenPreference.has(props.sessionId)
    ? userOpenPreference.get(props.sessionId)
    : false;
  const [open, setOpen] = createSignal(preferredOpen);

  // 切换会话时恢复该会话的展开/收起偏好（无偏好时保持收起）
  createEffect(
    () => props.sessionId,
    (sessionId) => {
      setOpen(sessionId && userOpenPreference.has(sessionId) ? userOpenPreference.get(sessionId) : false);
    },
  );

  const handleToggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (props.sessionId) userOpenPreference.set(props.sessionId, next);
      return next;
    });
  };

  const summaryIcon = h('span', {
    class: () => `session-todo-summary-icon${stats().allDone ? ' is-done' : stats().active ? ' is-active' : ''}`,
  });
  createEffect(
    () => summaryIconKind(stats()),
    (kind) => {
      summaryIcon.replaceChildren(renderSummaryIcon(kind));
    },
  );

  const summarySub = h(
    'span',
    {
      class: 'session-todo-summary-sub',
      style: () => (stats().active ? '' : 'display:none'),
    },
    () => {
      const activeText = activeTextOf(stats());
      return activeText ? `· ${activeText}` : '';
    },
  );

  const summaryText = h(
    'span',
    {
      class: 'session-todo-summary-text',
      title: () => {
        const s = stats();
        const label = summaryLabelOf(s);
        const activeText = activeTextOf(s);
        return activeText ? `${label} · ${activeText}` : label;
      },
    },
    () => summaryLabelOf(stats()),
    summarySub,
  );

  const list = h('ul', { class: 'session-todo-list', role: 'list' });
  createEffect(
    () => items(),
    (nextItems) => {
      list.replaceChildren(...nextItems.map(buildTodoItem));
    },
  );

  return h(
    'div',
    { style: () => (items().length > 0 ? '' : 'display:none') },
    h(
      CollapsibleOverlayCard,
      {
        open: () => open(),
        onToggle: handleToggle,
        header: [summaryIcon, summaryText],
        ariaLabel: '当前会话待办事项',
        className: 'session-todo-card',
      },
      list,
    ),
  );
}

registerChatOverlay({
  id: 'session-todos-overlay',
  title: '会话待办',
  position: 'above-composer',
  component: SessionTodoOverlay,
});
