import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OUTPUT_DIR,
  RepoWikiError,
  assertSafePageFile,
  shortHash,
  slugify,
  validateOutputDir,
  normalizeRelPath,
  isUnderDir,
  joinPosix,
  moduleFilePath,
  flowFilePath,
} from '../lib/paths.mjs';

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof RepoWikiError && err.code === code);
}

test('validateOutputDir：默认值、合法相对路径与保护目录/越界/非法输入拒绝', () => {
  assert.equal(DEFAULT_OUTPUT_DIR, '.qoder/repowiki/zh');
  assert.equal(validateOutputDir(undefined), DEFAULT_OUTPUT_DIR);
  assert.equal(validateOutputDir(null), DEFAULT_OUTPUT_DIR);
  assert.equal(validateOutputDir(''), DEFAULT_OUTPUT_DIR);
  assert.equal(validateOutputDir('docs/repo-wiki'), 'docs/repo-wiki');
  assert.equal(validateOutputDir('.qoder/repowiki/zh'), '.qoder/repowiki/zh');
  assert.equal(validateOutputDir('.qoder\\repowiki\\zh'), '.qoder/repowiki/zh');
  assert.equal(validateOutputDir('wiki'), 'wiki');
  assert.equal(validateOutputDir('docs\\repo-wiki'), 'docs/repo-wiki');
  assert.equal(validateOutputDir('  docs/repo-wiki  '), 'docs/repo-wiki');

  expectCode(() => validateOutputDir('.'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('./wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('../wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('docs/../wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('/abs/wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('C:/wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('\\\\host\\share'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('docs//wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('docs/wiki/'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('docs/\0wiki'), 'PATH_INVALID');
  expectCode(() => validateOutputDir('.git'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('.git/hooks'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('node_modules/pkg'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('docs/.wb-data'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('manifest.json'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('docs/con'), 'OUTPUT_DIR_INVALID');
  expectCode(() => validateOutputDir('docs/bad:name'), 'OUTPUT_DIR_INVALID');
});

test('normalizeRelPath：拒绝绝对路径/UNC/NUL/空段/..，规范化反斜杠', () => {
  assert.equal(normalizeRelPath('docs/repo-wiki/overview.md'), 'docs/repo-wiki/overview.md');
  assert.equal(normalizeRelPath('docs\\repo-wiki\\overview.md'), 'docs/repo-wiki/overview.md');
  expectCode(() => normalizeRelPath(''), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('/a/b'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('C:\\a'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('//host/share'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('../a'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('a/../b'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('a//b'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('a/b/'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath('a/\0b'), 'PATH_INVALID');
  expectCode(() => normalizeRelPath(123), 'PATH_INVALID');
});

test('slugify / shortHash：确定性、合法字符与中文/符号兜底', () => {
  assert.equal(slugify('My Module'), 'my-module');
  assert.equal(slugify('  Core  UI  '), 'core-ui');
  assert.equal(slugify('a_b.c'), 'a-b-c');
  assert.equal(slugify('___'), `page-${shortHash('___', 8)}`);
  const zh = slugify('核心模块');
  assert.match(zh, /^page-[0-9a-f]{8}$/);
  assert.equal(zh, slugify('核心模块'));
  assert.equal(slugify('x'.repeat(80)).length <= 40, true);
  assert.equal(shortHash('abc'), shortHash('abc'));
  assert.equal(shortHash('abc').length, 8);
  assert.notEqual(shortHash('abc'), shortHash('abd'));
});

test('assertSafePageFile：仅允许根目录/ modules / flows / RepoWiki content 下的安全 Markdown 页面名', () => {
  assert.equal(assertSafePageFile('overview.md'), 'overview.md');
  assert.equal(assertSafePageFile('modules/core-ui.md'), 'modules/core-ui.md');
  assert.equal(assertSafePageFile('flows/login-flow.md'), 'flows/login-flow.md');
  assert.equal(assertSafePageFile('content/项目概览与核心概念.md'), 'content/项目概览与核心概念.md');
  assert.equal(
    assertSafePageFile('content/内置插件详解/repo-wiki（仓库 Wiki）/模型叙述层生成/模型叙述层生成.md'),
    'content/内置插件详解/repo-wiki（仓库 Wiki）/模型叙述层生成/模型叙述层生成.md',
  );
  expectCode(() => assertSafePageFile('manifest.json'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('note.txt'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('../escape.md'), 'PATH_INVALID');
  expectCode(() => assertSafePageFile('other/page.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('modules/X.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('modules/.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('modules/a/b.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('.hidden.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('content/.hidden.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('content/a/con.md'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('content/a/note.txt'), 'PAGE_FILE_INVALID');
  expectCode(() => assertSafePageFile('meta/repowiki-metadata.json'), 'PAGE_FILE_INVALID');
});

test('路径拼接与工具', () => {
  assert.equal(joinPosix('docs/repo-wiki', 'overview.md'), 'docs/repo-wiki/overview.md');
  assert.equal(joinPosix('', 'a.md'), 'a.md');
  assert.equal(isUnderDir('docs/repo-wiki/a.md', 'docs/repo-wiki'), true);
  assert.equal(isUnderDir('docs/repo-wiki2/a.md', 'docs/repo-wiki'), false);
  assert.equal(moduleFilePath('core-ui'), 'modules/core-ui.md');
  assert.equal(flowFilePath('login'), 'flows/login.md');
});
