import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('overlay.js 按插件 API v2（SolidJS）加载注册，不依赖 window.workbench.react', () => {
  const code = readFileSync(new URL('../overlay.js', import.meta.url), 'utf8');
  let registered = null;
  const sandbox = {
    window: {
      workbench: {
        pluginApiVersion: 2,
        // 宿主 v2 只暴露 Solid 运行时与 h；没有 react
        h: (...args) => ({ tag: args[0] }),
        solid: {
          createSignal: (value) => [() => value, () => {}],
          createEffect: () => {},
        },
        ui: { CollapsibleOverlayCard: () => null },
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
});
