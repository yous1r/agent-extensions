import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('overlay.js 按插件 API v2（SolidJS）加载注册，不依赖 window.workbench.react', () => {
  const code = readFileSync(new URL('../overlay.js', import.meta.url), 'utf8');
  let registered = null;
  let capturedCard = null;
  const sandbox = {
    window: {
      workbench: {
        pluginApiVersion: 2,
        // 宿主 v2 只暴露 Solid 运行时与 h；没有 react
        h: (...args) => {
          const node = { tag: args[0], props: args[1] ?? {}, children: args.slice(2) };
          if (args[0] && args[0].__isCollapsibleOverlayCard) capturedCard = node;
          return node;
        },
        solid: {
          createSignal: (value) => [() => value, () => {}],
          createEffect: (fn, ...rest) => {
            if (typeof fn === 'function') fn();
          },
        },
        ui: { CollapsibleOverlayCard: Object.assign(() => null, { __isCollapsibleOverlayCard: true }) },
        sessionTodos: { createSessionTodos: () => () => null },
        registerChatOverlay: (mod) => {
          registered = mod;
        },
      },
    },
  };

  // 旧版 React 写法会在这里抛：Cannot destructure property 'createElement' of 'react' as it is undefined
  vm.runInNewContext(code, sandbox);

  assert.ok(registered, '模块应调用 registerChatOverlay');
  assert.equal(registered.id, 'session-todos-overlay');
  assert.equal(registered.position, 'above-composer');
  assert.equal(typeof registered.component, 'function');
  assert.equal(code.includes('window.workbench.react'), false, '不得引用已移除的 React 运行时');

  // 回归：未记录手动展开偏好时，待办浮层默认收起（仅显示汇总标题栏）
  const overlayNode = registered.component({ sessionId: 's-default-collapsed' });
  const card = (function find(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.tag && node.tag.__isCollapsibleOverlayCard) return node;
    for (const child of node.children ?? []) {
      const hit = find(child);
      if (hit) return hit;
    }
    return null;
  })(overlayNode);
  assert.ok(card, '应渲染 CollapsibleOverlayCard');
  assert.equal(card.props.open(), false, '默认应为收起状态');
  assert.ok(capturedCard, '应捕获到待办浮层卡片节点');
});
