import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { catalog, readPlugin } from '../scripts/catalog.mjs';
import { createPlugin } from '../scripts/create.mjs';
import { fixture } from './fixture.mjs';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

test('三种模板能按目录名列出，且各自的测试可以独立运行', t => {
  const { repo, cli } = fixture(t);
  cli('create', 'my-tool', 'tool');
  cli('create', 'my-service', 'service');
  cli('create', 'my-panel');
  const entries = JSON.parse(cli('list', '--json'));
  assert.deepEqual(entries.map(m => [m.id, m.kind]), [
    ['my-panel', 'panel'], ['my-service', 'service'], ['my-tool', 'tool'],
  ]);
  for (const { id } of entries) {
    const cwd = join(repo, id);
    assert.ok(existsSync(join(cwd, 'README.md')));
    // 独立启动测试运行器，避免继承父进程的 node:test 嵌套标记。
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const report = execFileSync(process.execPath, ['--test', '--test-reporter=tap', `test/${id}.test.mjs`], {
      cwd, env, encoding: 'utf8',
    });
    assert.match(report, /^# pass [1-9]\d*$/m, `${id} 未实际运行测试\n${report}`);
  }
});

test('创建时拒绝非法 id、未知模板和已有目录，保留已有内容', t => {
  const { repo, cli } = fixture(t);
  for (const id of ['../outside', 'Bad-ID', 'com1', 'a', 'x'.repeat(42)]) {
    assert.throws(() => createPlugin(repo, id), /无效插件 id/);
  }
  assert.throws(() => cli('create', 'demo', 'unknown'), /可用模板/);
  const dir = createPlugin(repo, 'demo');
  writeFileSync(join(dir, 'panel.html'), '保留');
  assert.throws(() => cli('create', 'demo'), /EEXIST/);
  assert.equal(readFileSync(join(dir, 'panel.html'), 'utf8'), '保留');
});

test('校验不执行入口，发现错误时报告插件名和字段', t => {
  const { repo, cli } = fixture(t);
  const dir = createPlugin(repo, 'demo', 'service');
  const file = join(dir, 'manifest.json');
  const manifest = readPlugin(repo, 'demo');
  writeFileSync(join(dir, 'index.mjs'), "throw new Error('不能执行入口');");
  cli('validate');
  for (const [patch, error] of [
    [{ id: 'other' }, /manifest.id/], [{ apiVersion: '1' }, /apiVersion/],
    [{ kind: 'unknown' }, /kind/], [{ version: '0.2.0' }, /version/],
    [{ permissions: ['invalid'] }, /permissions/], [{ permissions: ['net', 'net'] }, /permissions/],
    [{ entry: '../outside.mjs' }, /entry/], [{ entry: 'missing.mjs' }, /missing.mjs/],
    [{ contributes: { agentExtension: '/outside.js' } }, /agentExtension/],
  ]) {
    writeFileSync(file, JSON.stringify({ ...manifest, ...patch }));
    assert.throws(() => catalog(repo), error);
  }
  writeFileSync(file, '{');
  assert.throws(() => cli('validate'), /demo.*manifest.json/);
  assert.throws(() => cli('link', 'demo'), /manifest.json/);
});

test('校验 contributes.skills 必须显式指向插件目录内的 SKILL.md 单文件', t => {
  const { repo } = fixture(t);
  const dir = createPlugin(repo, 'demo-skill', 'tool');
  const manifestFile = join(dir, 'manifest.json');
  const base = readPlugin(repo, 'demo-skill');
  mkdirSync(join(dir, 'skills', 'smoke'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'smoke', 'SKILL.md'), '---\nname: smoke\ndescription: ok\n---\n# body\n');
  writeFileSync(join(dir, 'skills', 'smoke', 'other.md'), '# other\n');

  writeFileSync(manifestFile, JSON.stringify({
    ...base,
    contributes: { ...base.contributes, skills: ['skills/smoke/SKILL.md'] },
  }));
  assert.deepEqual(readPlugin(repo, 'demo-skill').contributes.skills, ['skills/smoke/SKILL.md']);

  for (const [badSkills, pattern] of [
    [['skills/smoke'], /SKILL\.md/],
    [['skills/smoke/other.md'], /SKILL\.md/],
    [['../outside/SKILL.md'], /skills/],
    [['skills/missing/SKILL.md'], /ENOENT|文件/],
    [['skills/smoke/SKILL.md', 'skills/smoke/SKILL.md'], /重复/],
  ]) {
    writeFileSync(manifestFile, JSON.stringify({
      ...base,
      contributes: { ...base.contributes, skills: badSkills },
    }));
    assert.throws(() => catalog(repo), pattern);
  }
});

test('拒绝通过插件内部的目录链接指向外部入口', t => {
  const { repo, data } = fixture(t);
  const dir = createPlugin(repo, 'demo', 'service');
  const manifest = readPlugin(repo, 'demo');
  mkdirSync(data);
  writeFileSync(join(data, 'index.mjs'), '');
  symlinkSync(data, join(dir, 'assets'), linkType);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, entry: 'assets/index.mjs' }));
  assert.throws(() => catalog(repo), /插件目录内/);
});

test('扫描仓库时忽略以点开头的隐藏目录（如 .release-tools）', t => {
  const { repo } = fixture(t);
  createPlugin(repo, 'demo');
  mkdirSync(join(repo, '.release-tools'));
  writeFileSync(join(repo, '.release-tools', 'package.json'), '{"name":"tools"}');
  assert.deepEqual(catalog(repo).map(p => p.id), ['demo']);
});

test('校验阻止覆盖内置面板和跨插件重复的面板或浮层', t => {
  const { repo } = fixture(t);
  function contribute(id, type, overlayId) {
    const manifest = readPlugin(repo, id);
    manifest.contributes.panels[0].type = type;
    manifest.contributes.chatOverlays = [{ id: overlayId, title: id, module: 'overlay.js' }];
    writeFileSync(join(repo, id, 'overlay.js'), '');
    writeFileSync(join(repo, id, 'manifest.json'), JSON.stringify(manifest));
  }
  createPlugin(repo, 'plugin-one');
  createPlugin(repo, 'plugin-two');
  contribute('plugin-one', 'custom', 'overlay-one');
  contribute('plugin-two', 'custom', 'overlay-two');
  assert.throws(() => catalog(repo), /面板 type/);
  contribute('plugin-two', 'custom-two', 'overlay-one');
  assert.throws(() => catalog(repo), /浮层 id/);
  contribute('plugin-two', 'chat', 'overlay-two');
  assert.throws(() => catalog(repo), /内置面板/);
});

test('联接命令优先使用显式目录，可重复操作并能清理失效的联接', t => {
  const { repo, data, cli } = fixture(t);
  const dir = createPlugin(repo, 'demo');
  const alternate = join(data, 'alternate');
  const target = join(alternate, 'plugins', 'demo');
  const args = ['demo', '--root', alternate];
  cli('link', ...args);
  cli('link', ...args);
  assert.equal(realpathSync(target), realpathSync(dir));
  assert.ok(!existsSync(join(data, 'plugins')));
  cli('unlink', ...args);
  cli('unlink', ...args);
  assert.ok(existsSync(join(dir, 'manifest.json')));
  cli('link', ...args);
  renameSync(dir, join(repo, 'moved'));
  cli('unlink', ...args);
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
});

test('联接和解除时都保护同名目录、文件和其他来源的链接', t => {
  const { repo, data, cli } = fixture(t);
  const plugins = join(data, 'plugins');
  mkdirSync(plugins, { recursive: true });
  mkdirSync(join(plugins, 'existing-dir'));
  writeFileSync(join(plugins, 'existing-file'), '保留');
  symlinkSync(repo, join(plugins, 'other-link'), linkType);
  for (const id of ['existing-dir', 'existing-file', 'other-link']) {
    createPlugin(repo, id);
    for (const action of ['link', 'unlink']) assert.throws(() => cli(action, id), /拒绝操作/);
  }
  assert.ok(lstatSync(join(plugins, 'existing-dir')).isDirectory());
  assert.equal(readFileSync(join(plugins, 'existing-file'), 'utf8'), '保留');
  assert.equal(realpathSync(join(plugins, 'other-link')), realpathSync(repo));
});
