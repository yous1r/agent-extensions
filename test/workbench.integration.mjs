import assert from 'node:assert/strict';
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
    if (agentExtension) extensions.push(join(dir, agentExtension));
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
  assert.equal(host.skills().length, 3);
  assert.equal(host.authorizedSkills().length, 3);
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
    assert.equal(plugins.skills().length, 3);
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
  assert.deepEqual(loaded.map(p => p.manifest.id), ['browser-automation', 'context-digest', 'session-todos']);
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
  });
  await loader.start();
  try {
    assert.deepEqual(issues, []);
    assert.equal(listeners.size, 1);
    const [overlay] = host.chatOverlays();
    assert.equal(overlay.id, 'session-todos-overlay');
    assert.ok(resolvePluginAsset(pluginsDir, overlay.pluginId, overlay.module));
    assert.equal(host.agentExtensions().length, 2);
    assert.deepEqual(host.panels().map(p => p.type), ['plugin-browser-preview']);
    assert.ok(resolvePluginAsset(pluginsDir, 'browser-automation', 'panel.js'));
    // 真实解包后的 3 份 SKILL.md 必须完整存在且非空，并带有 frontmatter
    const packedSkills = host.authorizedSkills();
    assert.equal(packedSkills.length, 3);
    for (const sk of packedSkills) {
      const content = readFileSync(sk.filePath, 'utf8');
      assert.match(content, /^---\r?\nname:\s+\S+/);
      assert.ok(sk.sha256.length === 64);
    }
  } finally {
    await loader.stop();
  }
});
