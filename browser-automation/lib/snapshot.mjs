/**
 * `@eN` 压缩 ARIA 快照引擎与会话内单调高水位引用表（P1-4）：
 * - 按会话持久化高水位 `ref-counter.json`（原子写），确保新快照、页面跳转或实例重启后
 *   绝不重复分配旧 `@eN` 编号（可跳号，绝不回退）；
 * - 仅为本次实际输出到文本的引用保留映射 `ref -> { sessionId, instanceId, targetId, frameId, documentId, snapshotSeq, backendDOMNodeId }`；
 * - 过滤 ignored / 纯布局容器，隐藏密码输入框的值，按脱敏后最终 UTF-8 字节预算按完整节点截断，
 *   绝不切断多字节字符或 PII 占位符。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PLUGIN_ID } from './config.mjs';

export const TOOL_TOTAL_TEXT_BUDGET_BYTES = 16 * 1024; // 16 KiB

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'switch',
  'slider',
  'spinbutton',
  'treeitem',
]);

const LANDMARK_ROLES = new Set([
  'heading',
  'main',
  'navigation',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'banner',
  'contentinfo',
  'form',
  'region',
  'table',
  'row',
  'cell',
  'columnheader',
  'list',
  'listitem',
  'article',
  'img',
  'StaticText',
]);

function writeAtomicSync(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    for (let i = 0; i < 5; i += 1) {
      try {
        renameSync(tmp, file);
        renamed = true;
        return;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || i === 4) throw err;
      }
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 会话内单调递增高水位分配器（重启可跳号不回退；无法确认高水位时拒绝分配）。
 */
export function createSessionRefAllocator(dataDir, sessionId) {
  const counterFile =
    typeof dataDir === 'string' && dataDir.trim() !== ''
      ? join(resolve(dataDir), 'plugin-state', PLUGIN_ID, 'counters', `${sessionId}.json`)
      : null;

  let nextRef = 1;
  let reservedUntil = 0;
  const BLOCK_SIZE = 128;

  if (counterFile && existsSync(counterFile)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(counterFile, 'utf8'));
    } catch {
      throw new Error('无法确认当前会话的 @eN 高水位计数（计数器文件损坏），已拒绝分配引用');
    }
    if (!Number.isSafeInteger(parsed?.highWater) || parsed.highWater < 0) {
      throw new Error('无法确认当前会话的 @eN 高水位计数（格式非法），已拒绝分配引用');
    }
    nextRef = parsed.highWater + 1;
    reservedUntil = parsed.highWater;
  }

  function reserve(count) {
    const need = Math.max(1, count);
    if (nextRef + need - 1 <= reservedUntil) return;
    const newHighWater = nextRef + Math.max(need, BLOCK_SIZE) - 1;
    if (counterFile) {
      writeAtomicSync(counterFile, JSON.stringify({ sessionId, highWater: newHighWater }));
    }
    reservedUntil = newHighWater;
  }

  return {
    allocate() {
      reserve(1);
      const id = nextRef;
      nextRef += 1;
      return `@e${id}`;
    },
    peekNext() {
      return nextRef;
    },
  };
}

function axString(prop) {
  if (!prop) return '';
  if (typeof prop === 'string') return prop;
  if (typeof prop.value === 'string') return prop.value;
  if (typeof prop.value === 'number' || typeof prop.value === 'boolean') return String(prop.value);
  return '';
}

function axPropertyMap(node) {
  const map = new Map();
  for (const prop of node?.properties ?? []) {
    if (prop && typeof prop.name === 'string') {
      map.set(prop.name, prop.value?.value);
    }
  }
  return map;
}

function isPasswordNode(node, propMap) {
  const role = axString(node?.role).toLowerCase();
  if (role !== 'textbox') return false;
  if (propMap.get('protected') === true) return true;
  const name = axString(node?.name).toLowerCase();
  return /password|密码|passcode|secret/.test(name);
}

/**
 * 构建带 `@eN` 引用的精简交互 ARIA 树：
 * - `scrubFn` 为强制脱敏回调（P0-4）；
 * - `maxBytes` 为本快照可用最大 UTF-8 字节数（由 `min(snapshotMaxBytes, 16384 - overhead)` 计算）；
 * - 仅为实际写入最终输出的节点保留引用映射。
 */
export async function buildAriaSnapshot({
  nodes,
  allocator,
  context,
  scrubFn,
  maxBytes = 12288,
}) {
  if (typeof scrubFn !== 'function') {
    throw new Error('buildAriaSnapshot 必须提供强制脱敏回调 scrubFn');
  }
  const budget = Math.max(0, Math.min(maxBytes, TOOL_TOTAL_TEXT_BUDGET_BYTES));
  const nodeById = new Map();
  for (const n of nodes ?? []) {
    if (n && n.nodeId !== undefined) nodeById.set(n.nodeId, n);
  }

  const root = (nodes ?? []).find(n => !n.parentId) ?? (nodes ?? [])[0];
  if (!root) {
    return { text: '(空页面)', refs: new Map(), totalNodes: 0, omittedNodes: 0, bytes: Buffer.byteLength('(空页面)', 'utf8') };
  }

  const candidateLines = [];
  const visited = new Set();

  function walk(nodeId, depth) {
    if (visited.has(nodeId) || depth > 24) return;
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) return;

    const role = axString(node.role);
    const roleLower = role.toLowerCase();
    const name = axString(node.name).replace(/\s+/g, ' ').trim();
    const propMap = axPropertyMap(node);
    const isInteractive = INTERACTIVE_ROLES.has(roleLower);
    const isLandmark = LANDMARK_ROLES.has(role) || LANDMARK_ROLES.has(roleLower);
    const skipSelf = node.ignored === true || (!isInteractive && !(isLandmark && (name !== '' || roleLower === 'dialog' || roleLower === 'alert')));

    let childDepth = depth;
    if (!skipSelf) {
      let valuePart = '';
      if (isInteractive) {
        if (isPasswordNode(node, propMap)) {
          valuePart = ' value="[REDACTED]"';
        } else {
          const val = axString(node.value).replace(/\s+/g, ' ').trim();
          if (val !== '') valuePart = ` value=${JSON.stringify(val.slice(0, 120))}`;
        }
      }
      const flags = [];
      if (propMap.get('disabled') === true) flags.push('disabled');
      if (propMap.get('checked') === 'true' || propMap.get('checked') === true) flags.push('checked');
      if (propMap.get('selected') === true) flags.push('selected');
      if (propMap.get('expanded') === true) flags.push('expanded');
      if (propMap.get('required') === true) flags.push('required');

      candidateLines.push({
        depth: Math.min(depth, 10),
        role: roleLower === 'statictext' ? 'text' : roleLower,
        name: name.slice(0, 160),
        valuePart,
        flags,
        isInteractive,
        backendDOMNodeId: node.backendDOMNodeId,
      });
      childDepth = depth + 1;
    }

    for (const cid of node.childIds ?? []) {
      walk(cid, childDepth);
    }
  }

  walk(root.nodeId, 0);

  // 对全部候选节点先批量脱敏（避免逐行千次 IPC），再按完整节点行计量 UTF-8 预算
  const rawTexts = candidateLines.map(item => {
    const indent = '  '.repeat(item.depth);
    const nameStr = item.name ? ` ${JSON.stringify(item.name)}` : '';
    const flagStr = item.flags.length > 0 ? ` (${item.flags.join(', ')})` : '';
    return `${indent}- ${item.role}${nameStr}${item.valuePart}${flagStr}`;
  });

  const SENTINEL = '\u001eWB_SNAP_LINE\u001e';
  const joinedRaw = rawTexts.join(SENTINEL);
  const scrubbedJoined = joinedRaw.length === 0 ? '' : await scrubFn(joinedRaw);
  const scrubbedLines = joinedRaw.length === 0 ? [] : scrubbedJoined.split(SENTINEL);

  const outLines = [];
  const refs = new Map();
  let usedBytes = 0;
  let omittedNodes = 0;
  const reserveForOmissionNotice = 64;

  for (let i = 0; i < candidateLines.length; i += 1) {
    const meta = candidateLines[i];
    const baseLine = (scrubbedLines[i] ?? '').replace(/[\r\n]+/g, ' ');
    let refTag = '';
    let refId = null;
    if (meta.isInteractive && typeof meta.backendDOMNodeId === 'number') {
      refId = allocator.allocate();
      refTag = ` [${refId}]`;
    }
    const line = `${baseLine}${refTag}`;
    const lineBytes = Buffer.byteLength(outLines.length === 0 ? line : `\n${line}`, 'utf8');
    const remainingNodes = candidateLines.length - i;
    const neededTail = remainingNodes > 1 ? reserveForOmissionNotice : 0;

    if (usedBytes + lineBytes + neededTail > budget) {
      omittedNodes = remainingNodes;
      break;
    }

    outLines.push(line);
    usedBytes += lineBytes;
    if (refId !== null) {
      refs.set(refId, {
        ref: refId,
        sessionId: context.sessionId,
        instanceId: context.instanceId,
        targetId: context.targetId,
        frameId: context.frameId,
        documentId: context.documentId,
        snapshotSeq: context.snapshotSeq,
        backendDOMNodeId: meta.backendDOMNodeId,
        role: meta.role,
      });
    }
  }

  if (omittedNodes > 0) {
    const notice = `... (已按预算省略 ${omittedNodes} 个节点)`;
    const noticeBytes = Buffer.byteLength(outLines.length === 0 ? notice : `\n${notice}`, 'utf8');
    if (usedBytes + noticeBytes <= budget) {
      outLines.push(notice);
      usedBytes += noticeBytes;
    }
  }

  const text = outLines.length > 0 ? outLines.join('\n') : '(无可见语义节点)';
  return {
    text,
    refs,
    totalNodes: candidateLines.length,
    omittedNodes,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

/**
 * 校验 `@eN` 引用是否仍属于当前会话、实例、标签页、文档与最新快照。
 */
export function resolveActiveRef(refTable, ref, current) {
  if (typeof ref !== 'string' || !/^@e\d+$/.test(ref.trim())) {
    return { ok: false, error: `无效元素引用格式：${String(ref)}（应为 @e1、@e2…）` };
  }
  const key = ref.trim();
  const entry = refTable.get(key);
  if (!entry) {
    return { ok: false, error: `引用 ${key} 已过期或不存在，请重新调用 browser_snapshot 获取最新页面快照` };
  }
  if (
    entry.sessionId !== current.sessionId ||
    entry.instanceId !== current.instanceId ||
    entry.targetId !== current.targetId ||
    entry.frameId !== current.frameId ||
    entry.documentId !== current.documentId ||
    entry.snapshotSeq !== current.snapshotSeq
  ) {
    return { ok: false, error: `引用 ${key} 已随页面跳转、切换标签或重新快照失效，请重新调用 browser_snapshot` };
  }
  return { ok: true, entry };
}

/**
 * 按字节上限安全截断最终脱敏 UTF-8 文本，保证不切断多字节字符或 `{{...}}` PII 占位符。
 */
export function truncateUtf8Safe(text, maxBytes, suffix = '\n... (已按 16 KiB 预算截断)') {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const limit = Math.max(0, maxBytes - suffixBytes);
  if (limit === 0) return suffix.slice(0, maxBytes);

  // 按 Unicode 码点逐步累加，不切断 surrogate pair / UTF-8 多字节序列
  let endIdx = 0;
  let acc = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (acc + b > limit) break;
    acc += b;
    endIdx += ch.length;
  }
  let cut = text.slice(0, endIdx);
  // 若截断点正好落在未闭合的 `{{...` PII 占位符中间，退回到 `{{` 之前
  const lastOpen = cut.lastIndexOf('{{');
  if (lastOpen !== -1 && cut.indexOf('}}', lastOpen) === -1) {
    cut = cut.slice(0, lastOpen);
  }
  return `${cut}${suffix}`;
}
