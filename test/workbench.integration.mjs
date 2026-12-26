import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { extractTarGz } from '../scripts/archive.mjs';
import { catalog } from '../scripts/catalog.mjs';
import { packSelectedPlugins } from '../scripts/release.mjs';
import { fixture, root } from './fixture.mjs';

const workbench = resolve(process.env.WB_WORKBENCH_DIR || join(root, '../workbench'));
function fromWorkbench(file) {
  const path = join(workbench, 'src', file);
  assert.ok(existsSync(path), `找不到 ${path}，请将 WB_WORKBENCH_DIR 设为 Workbench 源码目录`);
  return import(pathToFileURL(path).href);
}
const { createPluginHost } = await fromWorkbench('plugin-host/index.ts');
const { createServiceLoader, resolveServiceEntry } = await fromWorkbench('plugin-host/service.ts');
const { resolvePluginAsset } = await fromWorkbench('creations/index.ts');

test('所有仓库插件都能被 Workbench 识别，声明的入口和前端资源均可解析', () => {
  const host = createPluginHost({ dir: root });
  const plugins = catalog(root);
  const loaded = host.list();
  assert.deepEqual(loaded.map(p => p.manifest.id), plugins.map(p => p.id));
  const extensions = [];
  for (const [index, manifest] of plugins.entries()) {
    const { ok, error, dir, manifest: parsed } = loaded[index];
    assert.ok(ok, error);
    assert.equal(parsed.kind, manifest.kind);
    assert.deepEqual(parsed.permissions, manifest.permissions);
    if (manifest.kind === 'service') {
      assert.equal(resolveServiceEntry(dir, parsed.entry), join(dir, manifest.entry));
    }
    const { panels = [], chatOverlays = [], agentExtension, skills = [] } = manifest.contributes ?? {};
    if (manifest.id === 'continuous-collaboration') {
      assert.equal(parsed.contributes.scenes[0].id, 'ext-continuous-collaboration');
      assert.equal(parsed.contributes.agentExtension, 'extension.mjs');
      assert.ok(!host.agentExtensions().includes(join(dir, agentExtension)));
    } else if (agentExtension) {
      extensions.push(join(dir, agentExtension));
    }
    assert.deepEqual(parsed.contributes?.panels ?? [], panels);
    assert.deepEqual(parsed.contributes?.chatOverlays ?? [], chatOverlays);
    assert.deepEqual(parsed.contributes?.skills ?? [], skills);
    for (const item of [...panels, ...chatOverlays]) {
      for (const file of [item.module, item.html].filter(Boolean)) {
        assert.equal(resolvePluginAsset(root, manifest.id, file), join(dir, file));
      }
    }
  }
  assert.deepEqual(host.agentExtensions(), extensions);
  assert.equal(host.skills().length, 5);
  assert.equal(host.authorizedSkills().length, 5);
});

test('通过联接装入现有插件与三类模板，重载替换服务订阅，卸载后移除所有贡献', async t => {
  const { repo, data, cli } = fixture(t);
  for (const id of ['browser-automation', 'context-digest', 'session-todos']) {
    cpSync(join(root, id), join(repo, id), {
      recursive: true, filter: file => !['.git', 'node_modules', 'test'].includes(basename(file)),
    });
  }
  for (const kind of ['panel', 'service', 'tool']) cli('create', `demo-${kind}`, kind);
  const dir = join(data, 'plugins');
  const plugins = createPluginHost({ dir });
  const listeners = new Set();
  const issues = [];
  const logger = { info() {}, warn: msg => issues.push(msg), error: msg => issues.push(msg) };
  const context = {
    logger,
    sessions: { onTurnComplete(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
  };
  const loader = createServiceLoader({ plugins, context, logger });
  await loader.start();
  try {
    assert.deepEqual(plugins.list(), []);
    const ids = catalog(repo).map(p => p.id);
    for (const id of ids) cli('link', id);
    assert.deepEqual((await plugins.reload()).added, ids);
    await loader.reload();
    assert.deepEqual(issues, []);
    assert.equal(listeners.size, 2);
    assert.ok(plugins.list().every(p => p.ok));
    const panelTypes = plugins.panels().map(p => p.type);
    assert.deepEqual(panelTypes, ['plugin-browser-preview', 'plugin-demo-panel']);
    assert.ok(resolvePluginAsset(dir, 'browser-automation', 'panel.js'));
    assert.ok(resolvePluginAsset(dir, 'demo-panel', 'panel.html'));
    assert.equal(plugins.skills().length, 4);
    const [overlay] = plugins.chatOverlays();
    assert.equal(overlay.id, 'session-todos-overlay');
    assert.ok(resolvePluginAsset(dir, overlay.pluginId, overlay.module));
    const tools = [];
    for (const file of plugins.agentExtensions()) {
      const { default: register } = await import(pathToFileURL(file).href);
      register({ events: { emit() {} }, registerTool(tool) { tools.push(tool.name); }, on() {} });
    }
    assert.ok(tools.includes('hello_demo_tool'));
    assert.ok(tools.includes('todo_write'));
    assert.ok(tools.includes('browser_navigate'));
    assert.ok(tools.includes('browser_smoke_check'));
    assert.equal(tools.length, 16);

    const oldListeners = [...listeners];
    const file = join(repo, 'demo-service', 'manifest.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...manifest, name: '更新后的服务' }));
    assert.deepEqual((await plugins.reload()).changed, ['demo-service']);
    await loader.reload();
    assert.equal(listeners.size, 2);
    assert.equal(oldListeners.filter(fn => listeners.has(fn)).length, 1);

    for (const id of ids) cli('unlink', id);
    assert.deepEqual((await plugins.reload()).removed, ids);
    await loader.reload();
    assert.deepEqual(issues, []);
    assert.equal(listeners.size, 0);
    assert.deepEqual(plugins.panels(), []);
    assert.deepEqual(plugins.agentExtensions(), []);
    assert.deepEqual(plugins.chatOverlays(), []);
    assert.deepEqual(plugins.skills(), []);
  } finally {
    await loader.stop();
  }
});

test('打包生成的 .tar.gz 解压到独立插件目录后可被真实 Workbench 宿主完整加载', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'wb-packed-host-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const distDir = join(temp, 'releases');
  const pluginsDir = join(temp, 'plugins');

  const packed = packSelectedPlugins({
    root,
    pluginsSpec: 'all',
    outDir: distDir,
    repository: 'demo-org/workbench-plugins',
    sourceCommit: 'd'.repeat(40),
  });

  for (const item of packed.results) {
    const archiveBuf = readFileSync(item.archiveFile);
    extractTarGz(archiveBuf, join(pluginsDir, item.id), {
      expectedSha256: item.releaseManifest.archive.sha256,
    });
  }

  const host = createPluginHost({ dir: pluginsDir });
  const loaded = host.list();
  assert.deepEqual(loaded.map(p => p.manifest.id), [
    'browser-automation', 'context-digest', 'continuous-collaboration', 'repo-wiki', 'session-todos',
  ]);
  assert.ok(loaded.every(p => p.ok));

  const listeners = new Set();
  const issues = [];
  const logger = { info() {}, warn: msg => issues.push(msg), error: msg => issues.push(msg) };
  const loader = createServiceLoader({
    plugins: host,
    context: {
      logger,
      sessions: { onTurnComplete(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
    },
    logger,
    createPluginContext: (plugin, base) => ({
      ...base,
      plugin: {
        pluginId: plugin.manifest.id,
        getConfig: () => ({}),
        register() {},
        dispose() {},
      },
    }),
  });
  await loader.start();
  try {
    assert.deepEqual(issues, []);
    assert.equal(listeners.size, 1);
    const overlays = host.chatOverlays();
    assert.deepEqual(overlays.map(item => item.id), ['work', 'quality', 'session-todos-overlay']);
    for (const item of overlays.slice(0, 2)) {
      assert.equal(item.pluginId, 'continuous-collaboration');
      assert.ok(resolvePluginAsset(pluginsDir, item.pluginId, item.module));
    }
    const overlay = overlays[2];
    assert.equal(overlay.id, 'session-todos-overlay');
    assert.ok(resolvePluginAsset(pluginsDir, overlay.pluginId, overlay.module));
    assert.equal(host.agentExtensions().length, 2);
    assert.deepEqual(host.panels().map(p => p.type), ['plugin-browser-preview', 'plugin-repo-wiki']);
    assert.ok(resolvePluginAsset(pluginsDir, 'browser-automation', 'panel.js'));
    // 真实解包后的 5 份 SKILL.md 必须完整存在且非空，并带有 frontmatter
    const packedSkills = host.authorizedSkills();
    assert.equal(packedSkills.length, 5);
    for (const sk of packedSkills) {
      const content = readFileSync(sk.filePath, 'utf8');
      assert.match(content, /^---\r?\nname:\s+\S+/);
      assert.ok(sk.sha256.length === 64);
    }
  } finally {
    await loader.stop();
  }
});

test('browser-automation/panel.js 在主仓真实 solid-js@2（--conditions=browser）下高频切换与卸载零泄露', () => {
  const panelFile = join(root, 'browser-automation', 'panel.js');
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import vm from 'node:vm';
    import * as Solid from 'solid-js';

    const panelSrc = readFileSync(${JSON.stringify(panelFile)}, 'utf8');
    const settle = async () => {
      await new Promise((r) => setImmediate(r));
      Solid.flush();
      await new Promise((r) => setImmediate(r));
      Solid.flush();
    };

    let seq = 0;
    let frame = 0;
    let postCount = 0;
    let delayPost = false;
    const pendingPosts = [];
    const intervals = new Map();
    const timeouts = new Map();
    const leases = new Set();
    const urls = new Set();
    const docListeners = new Set();
    let panelComponent = null;
    let disposeRoot = null;

    const [visible, setVisible] = Solid.createSignal(true);
    const [sid, setSid] = Solid.createSignal('sess-a');

    const wb = {
      pluginApiVersion: 2,
      solid: Solid,
      h: () => ({ style: {} }),
      usePanelVisible: () => visible,
      registerPanel: (mod) => { panelComponent = mod.component; },
      api: async (path, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        if (method === 'POST' && path.endsWith('/viewers')) {
          postCount += 1;
          const id = 'l-' + (++seq);
          if (delayPost) await new Promise((r) => pendingPosts.push(r));
          leases.add(id);
          return { leaseId: id, ttlMs: 6000 };
        }
        if (method === 'DELETE' && path.includes('/viewers/')) {
          leases.delete(decodeURIComponent(path.split('/').at(-1)));
          return { ok: true };
        }
        if (method === 'PATCH') return { ok: true };
        frame += 1;
        const m = /\\/sessions\\/([^/]+)\\/state\\.json$/.exec(path);
        return {
          sessionId: m ? decodeURIComponent(m[1]) : sid(),
          instanceId: 'inst-1',
          active: true,
          livePreview: true,
          frameSeq: frame,
          frameFile: 'frame-inst-1-' + frame + '.jpg',
        };
      },
      apiBlob: async () => ({ size: 8 }),
    };

    vm.runInNewContext(panelSrc, {
      window: {
        workbench: wb,
        setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
      },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => timeouts.delete(id),
      document: {
        visibilityState: 'visible',
        addEventListener: (ev, fn) => { if (ev === 'visibilitychange') docListeners.add(fn); },
        removeEventListener: (ev, fn) => { if (ev === 'visibilitychange') docListeners.delete(fn); },
      },
      URL: {
        createObjectURL: () => { const u = 'blob:' + (++seq); urls.add(u); return u; },
        revokeObjectURL: (u) => urls.delete(u),
      },
      Image: class { set src(_v) { this.onload?.(); } },
      AbortController,
    });

    assert.equal(typeof panelComponent, 'function');
    Solid.createRoot((dispose) => {
      disposeRoot = dispose;
      panelComponent({ tab: { get sessionId() { return sid(); } } });
    });
    await settle();
    assert.equal(intervals.size, 2);
    assert.equal(leases.size, 1);

    for (let i = 0; i < 20; i += 1) {
      setVisible(false);
      await settle();
      assert.equal(intervals.size, 0);
      assert.equal(leases.size, 0);
      setVisible(true);
      await settle();
      assert.equal(intervals.size, 2);
      assert.equal(leases.size, 1);
      if (i % 5 === 0) {
        setSid(i % 10 === 0 ? 'sess-b' : 'sess-a');
        await settle();
        assert.equal(intervals.size, 2);
        assert.equal(leases.size, 1);
      }
    }

    // 慢 POST + 2s renewTick 不得并发重复申请，隐藏后延迟返回立刻释放
    setVisible(false);
    await settle();
    delayPost = true;
    const beforePosts = postCount;
    setVisible(true);
    await settle();
    assert.equal(postCount, beforePosts + 1);
    const renew = [...intervals.values()].find((x) => x.ms === 2000);
    assert.ok(renew);
    renew.fn();
    await settle();
    assert.equal(postCount, beforePosts + 1);
    setVisible(false);
    await settle();
    for (const r of pendingPosts.splice(0)) r();
    await settle();
    assert.equal(leases.size, 0);

    disposeRoot();
    await settle();
    assert.equal(intervals.size, 0);
    assert.equal(timeouts.size, 0);
    assert.equal(leases.size, 0);
    assert.equal(urls.size, 0);
    assert.equal(docListeners.size, 0);
    console.log('SOLID2_PANEL_OK');
  `;

  const result = spawnSync(
    process.execPath,
    ['--conditions=browser', '--input-type=module', '-e', script],
    { cwd: workbench, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `real solid-js@2 panel test failed:\n${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /SOLID2_PANEL_OK/);
});
