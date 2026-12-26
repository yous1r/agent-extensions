import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  collectPluginFiles, createTarGz, extractTarGz, packPluginDir, sha256Hex,
} from '../scripts/archive.mjs';
import { catalog, readPlugin } from '../scripts/catalog.mjs';
import { createPlugin } from '../scripts/create.mjs';
import {
  aggregateCatalog,
  buildReleaseManifest,
  loadCatalogMetadata,
  parsePluginTag,
  validateCatalogIndex,
  validateCatalogMetadata,
} from '../scripts/metadata.mjs';
import {
  changedPlugins,
  packSelectedPlugins,
  planReleases,
  resolvePluginFromTag,
  startLocalPreviewServer,
  verifyReleaseDir,
} from '../scripts/release.mjs';
import { compareSemver, isValidSemver } from '../scripts/semver.mjs';
import { fixture, root } from './fixture.mjs';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function makeRawTarEntry(rawName, contentBuf, typeflag = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(rawName, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  const pad = contentBuf.length % 512 === 0 ? 0 : 512 - (contentBuf.length % 512);
  return Buffer.concat([header, contentBuf, Buffer.alloc(pad, 0), Buffer.alloc(1024, 0)]);
}

test('SemVer 校验与版本比较遵循规范', () => {
  for (const ok of ['0.1.0', '1.0.0', '2.10.3', '1.0.0-alpha.1', '1.0.0-beta']) {
    assert.equal(isValidSemver(ok), true, ok);
  }
  for (const bad of ['', '1.0', 'v1.0.0', '01.0.0', '1.0.0.0', '1.0.0-01', 'abc']) {
    assert.equal(isValidSemver(bad), false, bad);
  }
  const versions = ['1.0.0-beta.2', '1.0.0', '0.9.10', '1.0.0-alpha.1', '1.0.0-beta.11', '2.0.0'];
  versions.sort(compareSemver);
  assert.deepEqual(versions, ['0.9.10', '1.0.0-alpha.1', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0', '2.0.0']);
});

test('发布标签解析与 manifest 版本强一致校验', () => {
  assert.deepEqual(parsePluginTag('session-todos-v0.1.0'), {
    id: 'session-todos',
    version: '0.1.0',
    tag: 'session-todos-v0.1.0',
  });
  assert.deepEqual(parsePluginTag('my-v2-plugin-v1.2.3-beta.1'), {
    id: 'my-v2-plugin',
    version: '1.2.3-beta.1',
    tag: 'my-v2-plugin-v1.2.3-beta.1',
  });
  for (const bad of ['v0.1.0', 'catalog', 'session-todos-0.1.0', 'session-todos-v1.0', 'Bad-v0.1.0']) {
    assert.throws(() => parsePluginTag(bad), /发布标签|无效插件 id/);
  }

  const currentVersion = readPlugin(root, 'session-todos').version;
  const resolved = resolvePluginFromTag(root, `session-todos-v${currentVersion}`);
  assert.equal(resolved.id, 'session-todos');
  assert.equal(resolved.version, currentVersion);
  assert.throws(() => resolvePluginFromTag(root, 'session-todos-v9.9.9'), /不一致/);
  assert.throws(() => resolvePluginFromTag(root, 'unknown-plugin-v0.1.0'), /未知插件/);
});

test('changedPlugins 仅检测 manifest.json 版本号变化或新增的插件', t => {
  const temp = mkdtempSync(join(tmpdir(), 'wb-changed-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd: temp,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  const writePlugin = (id, version) => {
    mkdirSync(join(temp, id), { recursive: true });
    writeFileSync(join(temp, id, 'manifest.json'), `${JSON.stringify({ id, version }, null, 2)}\n`);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };

  git('init', '-q');
  writePlugin('alpha', '0.1.0');
  writePlugin('beta', '0.1.0');
  const first = commit('init');
  assert.deepEqual(changedPlugins({ root: temp, base: '0'.repeat(40), head: first }), []);

  writePlugin('alpha', '0.2.0');
  writePlugin('gamma', '0.1.0');
  const second = commit('bump alpha, add gamma');
  assert.deepEqual(changedPlugins({ root: temp, base: first, head: second }), ['alpha', 'gamma']);
  // before 为全零（首次推送）或不可达（强推）时回退到 head 的父提交。
  assert.deepEqual(changedPlugins({ root: temp, base: '0'.repeat(40), head: second }), ['alpha', 'gamma']);
  assert.deepEqual(changedPlugins({ root: temp, base: 'f'.repeat(40), head: second }), ['alpha', 'gamma']);

  writeFileSync(join(temp, 'README.md'), 'docs\n');
  const third = commit('docs only');
  assert.deepEqual(changedPlugins({ root: temp, base: second, head: third }), []);

  rmSync(join(temp, 'beta'), { recursive: true, force: true });
  const fourth = commit('remove beta');
  assert.deepEqual(changedPlugins({ root: temp, base: third, head: fourth }), []);

  // 直接比较非相邻提交时仍按版本号差异判定。
  assert.deepEqual(changedPlugins({ root: temp, base: first, head: fourth }), ['alpha', 'gamma']);
});

test('确定性打包排除测试与隐藏文件，两次打包 SHA-256 完全一致，且拒绝符号链接', t => {
  const { repo, data } = fixture(t);
  const dir = createPlugin(repo, 'demo-pack', 'tool');
  writeFileSync(join(dir, '.gitignore'), 'ignored\n');
  writeFileSync(join(dir, 'extra.test.mjs'), 'export {};\n');
  writeFileSync(join(dir, 'debug.log'), 'log\n');

  const files = collectPluginFiles(dir).map(f => f.path);
  assert.ok(files.includes('manifest.json'));
  assert.ok(files.includes('extension.mjs'));
  assert.ok(files.includes('package.json'));
  assert.ok(files.includes('README.md'));
  assert.ok(!files.some(f => f.startsWith('test/') || f.includes('.gitignore') || f.endsWith('.test.mjs') || f.endsWith('.log')));

  const first = packPluginDir(dir);
  const second = packPluginDir(dir);
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.size, second.size);
  assert.equal(Buffer.compare(first.buffer, second.buffer), 0);

  // 遇到符号链接时立即拒绝打包。
  mkdirSync(data, { recursive: true });
  symlinkSync(data, join(dir, 'linked'), linkType);
  assert.throws(() => collectPluginFiles(dir), /符号链接/);
});

test('支持 package.json files 白名单并强制包含 manifest.json', t => {
  const { repo } = fixture(t);
  const dir = createPlugin(repo, 'white-list', 'panel');
  writeFileSync(join(dir, 'unused.txt'), 'not included');
  const pkgPath = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  writeFileSync(pkgPath, JSON.stringify({ ...pkg, files: ['panel.html'] }, null, 2));

  const files = collectPluginFiles(dir).map(f => f.path);
  assert.ok(files.includes('panel.html'));
  assert.ok(files.includes('manifest.json'));
  assert.ok(!files.includes('unused.txt'));
});

test('安全解包拦截哈希篡改、路径穿越、绝对路径、符号链接与硬链接', t => {
  const temp = mkdtempSync(join(tmpdir(), 'wb-sec-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const validArchive = createTarGz([{ path: 'manifest.json', data: Buffer.from('{}') }]);
  assert.throws(
    () => extractTarGz(validArchive, join(temp, 'bad-sha'), { expectedSha256: '0'.repeat(64) }),
    /SHA-256/,
  );

  for (const [label, rawName, typeflag, expected] of [
    ['相对穿越', '../escape.txt', '0', /非法路径段/],
    ['绝对路径', '/etc/passwd', '0', /绝对路径/],
    ['Windows 盘符', 'C:/evil.txt', '0', /绝对路径/],
    ['反斜杠', 'a\\b.txt', '0', /反斜杠/],
    ['符号链接', 'link.js', '2', /不允许的链接/],
    ['硬链接', 'hard.js', '1', /不允许的链接/],
  ]) {
    const evilGz = gzipSync(makeRawTarEntry(rawName, Buffer.from('x'), typeflag));
    assert.throws(
      () => extractTarGz(evilGz, join(temp, label)),
      expected,
      `未拦截恶意条目：${label}`,
    );
  }
});

test('catalog/metadata.json 严禁提前写入未发布版本号或 Release 链接，且校验与仓库插件一致', t => {
  // 先校验真实仓库当前元数据合法。
  const realPlugins = catalog(root);
  const realMeta = validateCatalogMetadata(root, realPlugins);
  assert.equal(realMeta.schemaVersion, 1);

  const { repo } = fixture(t);
  mkdirSync(join(repo, 'catalog'), { recursive: true });
  writeFileSync(join(repo, 'catalog', 'metadata.json'), JSON.stringify({
    schemaVersion: 1,
    source: { id: 'demo-source', name: 'Demo 源', description: '', repository: '' },
    plugins: {},
  }, null, 2));

  // createPlugin 会自动登记策划元数据，不包含 version 或 releaseManifest。
  createPlugin(repo, 'alpha-tool', 'tool');
  const loaded = loadCatalogMetadata(repo, { required: true });
  assert.ok(loaded.plugins['alpha-tool']);
  assert.equal(loaded.plugins['alpha-tool'].version, undefined);
  assert.equal(loaded.plugins['alpha-tool'].releaseManifest, undefined);
  validateCatalogMetadata(repo, catalog(repo));

  // 若有人手工往 metadata.json 塞入未发布的 version 或 releaseManifest，立即拦截。
  loaded.plugins['alpha-tool'].releaseManifest = 'https://github.com/o/r/releases/download/alpha-tool-v0.1.0/workbench-plugin.json';
  writeFileSync(join(repo, 'catalog', 'metadata.json'), JSON.stringify(loaded, null, 2));
  assert.throws(() => loadCatalogMetadata(repo, { required: true }), /不允许包含已发布字段/);
});

test('aggregateCatalog 仅按已发布版本聚合，按 SemVer 降序选最新版本并保留历史 versions', () => {
  const mkRelease = (version, publishedAt) => ({
    releaseManifestUrl: `https://github.com/org/repo/releases/download/session-todos-v${version}/workbench-plugin.json`,
    manifest: buildReleaseManifest({
      manifest: {
        id: 'session-todos',
        version,
        apiVersion: 1,
        kind: 'tool',
        name: '会话待办',
        permissions: ['session'],
        contributes: { agentExtension: 'extension.mjs' },
      },
      repository: 'https://github.com/org/repo',
      sourceCommit: 'a'.repeat(40),
      publishedAt,
      archiveUrl: `https://github.com/org/repo/releases/download/session-todos-v${version}/session-todos-${version}.tar.gz`,
      sha256: 'b'.repeat(64),
      size: 2048,
      fileCount: 5,
    }),
  });

  const index = aggregateCatalog({
    source: { id: 'workbench-official', name: '官方源', description: 'desc', repository: 'https://github.com/org/repo' },
    metadataPlugins: {
      'session-todos': {
        name: '会话待办事项',
        nameEn: 'Session Todos',
        description: '更新后的中文简介',
        descriptionEn: 'Updated English summary',
        tags: ['todo', 'session'],
      },
    },
    releases: [
      mkRelease('1.0.0', '2026-04-01T00:00:00.000Z'),
      mkRelease('1.2.0', '2026-04-15T00:00:00.000Z'),
      mkRelease('1.1.0', '2026-04-08T00:00:00.000Z'),
    ],
  });

  validateCatalogIndex(index);
  assert.equal(index.plugins.length, 1);
  assert.equal(index.plugins[0].version, '1.2.0');
  assert.equal(index.plugins[0].description, '更新后的中文简介');
  assert.deepEqual(index.plugins[0].versions.map(v => v.version), ['1.2.0', '1.1.0', '1.0.0']);
  assert.equal(index.plugins[0].versions[2].sha256, 'b'.repeat(64));
  assert.equal(index.plugins[0].versions[2].size, 2048);
});

test('协议 v1.1 扩展：区分 JS/HTML 面板摘要、保留历史版本独立摘要/兼容性/撤回标记并向后兼容旧 v1', () => {
  const htmlRel = {
    releaseManifestUrl: 'https://github.com/org/repo/releases/download/demo-panel-v1.0.0/workbench-plugin.json',
    manifest: buildReleaseManifest({
      manifest: {
        id: 'demo-panel',
        version: '1.0.0',
        apiVersion: 1,
        kind: 'panel',
        name: '演示面板',
        contributes: { panels: [{ type: 'demo-p', title: '演示', html: 'panel.html' }] },
      },
      repository: 'https://github.com/org/repo',
      sourceCommit: '1'.repeat(40),
      publishedAt: '2026-04-01T00:00:00.000Z',
      archiveUrl: 'https://github.com/org/repo/releases/download/demo-panel-v1.0.0/demo-panel-1.0.0.tar.gz',
      sha256: '1'.repeat(64),
      size: 1024,
      fileCount: 3,
      deprecated: '旧版请升级至 2.0.0',
    }),
  };
  const jsRel = {
    releaseManifestUrl: 'https://github.com/org/repo/releases/download/demo-panel-v2.0.0/workbench-plugin.json',
    manifest: buildReleaseManifest({
      manifest: {
        id: 'demo-panel',
        version: '2.0.0',
        apiVersion: 1,
        kind: 'panel',
        name: '演示面板',
        contributes: { panels: [{ type: 'demo-p', title: '演示', module: 'panel.js' }] },
      },
      repository: 'https://github.com/org/repo',
      sourceCommit: '2'.repeat(40),
      publishedAt: '2026-04-10T00:00:00.000Z',
      archiveUrl: 'https://github.com/org/repo/releases/download/demo-panel-v2.0.0/demo-panel-2.0.0.tar.gz',
      sha256: '2'.repeat(64),
      size: 2048,
      fileCount: 4,
      compatibility: { workbench: '>=0.2.0', frontendApi: 2 },
      changelog: '升级至前端 API v2',
    }),
  };

  assert.equal(htmlRel.manifest.contributes.htmlPanelCount, 1);
  assert.equal(htmlRel.manifest.contributes.jsPanelCount, 0);
  assert.equal(jsRel.manifest.contributes.htmlPanelCount, 0);
  assert.equal(jsRel.manifest.contributes.jsPanelCount, 1);

  const index = aggregateCatalog({
    source: { id: 'workbench-official', name: '官方源', description: '', repository: 'https://github.com/org/repo' },
    releases: [htmlRel, jsRel],
  });
  validateCatalogIndex(index);
  const p = index.plugins[0];
  assert.deepEqual(p.compatibility, { workbench: '>=0.2.0', frontendApi: 2 });
  assert.equal(p.changelog, '升级至前端 API v2');
  assert.equal(p.versions[0].sha256, '2'.repeat(64));
  assert.equal(p.versions[1].sha256, '1'.repeat(64));
  assert.equal(p.versions[1].size, 1024);
  assert.equal(p.versions[1].deprecated, '旧版请升级至 2.0.0');

  // 向后兼容：旧 v1 索引（无新可选字段）依然通过校验。
  const legacy = structuredClone(index);
  delete legacy.plugins[0].compatibility;
  delete legacy.plugins[0].changelog;
  delete legacy.plugins[0].contributes.jsPanelCount;
  delete legacy.plugins[0].contributes.htmlPanelCount;
  for (const v of legacy.plugins[0].versions) {
    delete v.sha256;
    delete v.size;
    delete v.compatibility;
    delete v.deprecated;
  }
  validateCatalogIndex(legacy);
});

test('按需单插件 plan、pack 与 verify 完整闭环，并拦截被篡改的归档', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'wb-pack-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const plan = planReleases({
    root,
    pluginsSpec: 'session-todos',
    repository: 'demo-org/workbench-plugins',
  });
  assert.equal(plan.plugins.length, 1);
  assert.equal(plan.plugins[0].id, 'session-todos');
  assert.equal(plan.plugins[0].tag, `session-todos-v${readPlugin(root, 'session-todos').version}`);
  assert.throws(() => planReleases({ root, pluginsSpec: 'not-exist' }), /未知插件/);

  const packed = packSelectedPlugins({
    root,
    pluginsSpec: 'session-todos',
    outDir,
    repository: 'demo-org/workbench-plugins',
    sourceCommit: 'c'.repeat(40),
  });
  assert.equal(packed.results.length, 1);
  assert.ok(existsSync(packed.results[0].archiveFile));
  assert.ok(existsSync(packed.results[0].manifestFile));

  const verified = verifyReleaseDir(outDir);
  assert.equal(verified.length, 1);
  assert.equal(verified[0].id, 'session-todos');
  assert.equal(verified[0].sha256, sha256Hex(readFileSync(packed.results[0].archiveFile)));

  // 篡改归档任一字节后，verify 必须失败。
  const tampered = Buffer.from(readFileSync(packed.results[0].archiveFile));
  tampered[tampered.length - 1] ^= 0xff;
  writeFileSync(packed.results[0].archiveFile, tampered);
  assert.throws(() => verifyReleaseDir(outDir), /SHA-256/);
});

test('本地预览 HTTP 源完整闭环：plugins.json → releaseManifest → .tar.gz 下载与安全解包', async t => {
  const previewDir = mkdtempSync(join(tmpdir(), 'wb-preview-'));
  const installDir = mkdtempSync(join(tmpdir(), 'wb-install-'));
  t.after(() => {
    rmSync(previewDir, { recursive: true, force: true });
    rmSync(installDir, { recursive: true, force: true });
  });

  const running = await startLocalPreviewServer({
    root,
    pluginsSpec: 'all',
    outDir: previewDir,
    port: 0,
  });
  t.after(() => running.close());

  const catalogRes = await fetch(running.catalogUrl);
  assert.equal(catalogRes.status, 200);
  const index = validateCatalogIndex(await catalogRes.json());
  assert.deepEqual(index.plugins.map(p => p.id), [
    'browser-automation', 'context-digest', 'continuous-collaboration', 'repo-wiki', 'session-todos',
  ]);

  for (const entry of index.plugins) {
    const manifestRes = await fetch(entry.releaseManifest);
    assert.equal(manifestRes.status, 200);
    const releaseManifest = await manifestRes.json();
    assert.equal(releaseManifest.archive.sha256, entry.archive.sha256);

    const archiveRes = await fetch(releaseManifest.archive.url);
    assert.equal(archiveRes.status, 200);
    const archiveBuf = Buffer.from(await archiveRes.arrayBuffer());
    const targetPluginDir = join(installDir, entry.id);
    extractTarGz(archiveBuf, targetPluginDir, { expectedSha256: releaseManifest.archive.sha256 });
    const parsed = readPlugin(installDir, entry.id);
    assert.equal(parsed.version, entry.version);
    if (entry.id === 'continuous-collaboration') {
      assert.equal(parsed.kind, 'scene-template');
      assert.equal(parsed.contributes.scenes[0].id, 'ext-continuous-collaboration');
      assert.equal(parsed.contributes.scenes[0].textOnly, true);
      assert.ok(existsSync(join(targetPluginDir, 'collector', 'manifest.json')));
    }
    if (entry.id === 'browser-automation') {
      assert.equal(parsed.contributes.skills.length, 4);
      assert.equal(entry.contributes.skillCount, 4);
    }
  }
});
