import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const VALID_STATUSES = ['pending', 'in_progress', 'completed'];
export const MAX_TODO_ITEMS = 50;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;

export function isValidSessionId(id) {
  return typeof id === 'string' && SESSION_ID_PATTERN.test(id);
}

export function todosFilePath(root, sessionId) {
  return join(root, 'sessions', sessionId, 'todos.json');
}

function writeAtomicSync(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * 规范化待办列表并执行单点聚焦约束：
 * - 过滤空 content 项、自动补全并去重 id
 * - 同一时刻最多保留 1 条 `in_progress`，多余的降级为 `pending` 并返回提示文案
 */
export function normalizeTodoItems(raw) {
  if (!Array.isArray(raw)) return { items: [], warnings: [] };
  const items = [];
  const warnings = [];
  const seen = new Set();
  let inProgressCount = 0;

  for (let i = 0; i < raw.length; i += 1) {
    if (items.length >= MAX_TODO_ITEMS) {
      warnings.push(`待办条数超过上限 ${MAX_TODO_ITEMS}，已截断多余条目`);
      break;
    }
    const entry = raw[i];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const content = typeof entry.content === 'string' ? entry.content.trim() : '';
    if (content === '') continue;

    let status = VALID_STATUSES.includes(entry.status) ? entry.status : 'pending';
    if (status === 'in_progress') {
      inProgressCount += 1;
      if (inProgressCount > 1) {
        status = 'pending';
      }
    }

    let id =
      typeof entry.id === 'string' && entry.id.trim() !== ''
        ? entry.id.trim().slice(0, 48)
        : `t${items.length + 1}`;
    if (seen.has(id)) {
      let suffix = 2;
      while (seen.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    seen.add(id);

    const activeForm =
      typeof entry.activeForm === 'string' && entry.activeForm.trim() !== ''
        ? entry.activeForm.trim()
        : undefined;
    const note =
      typeof entry.note === 'string' && entry.note.trim() !== ''
        ? entry.note.trim()
        : undefined;

    items.push({
      id,
      content,
      status,
      ...(activeForm === undefined ? {} : { activeForm }),
      ...(note === undefined ? {} : { note }),
    });
  }

  if (inProgressCount > 1) {
    warnings.push('同一时间建议只聚焦 1 项进行中任务，已将其余进行中项保持为 pending，请逐项推进');
  }

  return { items, warnings };
}

export function readSessionTodos(root, sessionId) {
  if (typeof root !== 'string' || root.trim() === '' || !isValidSessionId(sessionId)) return null;
  const file = todosFilePath(root, sessionId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return null;
    const { items } = normalizeTodoItems(parsed.items);
    const revision =
      typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) && parsed.revision >= 1
        ? Math.trunc(parsed.revision)
        : 1;
    const updatedAt =
      typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim() !== ''
        ? parsed.updatedAt
        : new Date().toISOString();
    return {
      version: 1,
      sessionId,
      revision,
      updatedAt,
      items,
    };
  } catch {
    return null;
  }
}

export function writeSessionTodos(root, sessionId, rawItems, opts = {}) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('缺少工作台数据根目录，无法持久化会话待办');
  }
  if (!isValidSessionId(sessionId)) {
    throw new Error(`非法会话 id: ${String(sessionId)}`);
  }
  const prev = readSessionTodos(root, sessionId);
  const { items, warnings } = normalizeTodoItems(rawItems);
  const state = {
    version: 1,
    sessionId,
    revision: (prev?.revision ?? 0) + 1,
    updatedAt: opts.now ?? new Date().toISOString(),
    items,
  };
  writeAtomicSync(todosFilePath(root, sessionId), `${JSON.stringify(state, null, 2)}\n`);
  return { state, warnings };
}
