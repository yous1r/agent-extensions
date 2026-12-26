import assert from 'node:assert/strict';
import test from 'node:test';
import { scanProject } from '../lib/scan.mjs';
import {
  computeFactsDigest,
  extractFacts,
  renderFactPages,
  renderIndexPage,
} from '../lib/facts.mjs';
import { computeFileSetDigest } from '../lib/manifest.mjs';
import { createFakeProject } from './helpers.mjs';

function sampleRepo() {
  return {
    'package.json': JSON.stringify({
      name: 'demo-repo',
      version: '1.2.3',
      main: 'src/index.ts',
      scripts: { build: 'tsc -p tsconfig.json', test: 'vitest run', start: 'node dist/index.js' },
      dependencies: { react: '^18.2.0', express: '^4.18.0' },
      devDependencies: { typescript: '^5.4.0', vitest: '^1.6.0' },
    }),
    'src/index.ts': "import { add } from './utils/math.ts';\nexport const app = add(1, 2);\n",
    'src/utils/math.ts': 'export function add(a: number, b: number) { return a + b; }\n',
    'src/main.rs': 'fn main() {}\n',
    'tests/math.test.ts': "import { add } from '../src/utils/math.ts';\n",
    'Cargo.toml': '[package]\nname = "demo-rs"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n',
    'go.mod': 'module example.com/demo\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.9.0\n',
    'README.md': '# Demo Repo\n',
    '.github/workflows/ci.yml': 'name: ci\n',
    'Dockerfile': 'FROM node:22\n',
    'Makefile': 'test:\n\techo ok\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'logo.png': 'not-really-png',
    'big.txt': 'x'.repeat(300 * 1024),
    '.git/config': '[core]\n',
    'node_modules/foo/index.js': 'module.exports = 1;\n',
    'dist/bundle.js': 'console.log(1);\n',
    '.env': 'API_KEY=secret-value\n',
    '.env.local': 'TOKEN=secret\n',
    'secrets/token.txt': 'top-secret\n',
    'certs/server.pem': 'PRIVATE KEY\n',
    'credentials.json': '{"secret":"x"}',
    '.npmrc': '//registry/:_authToken=secret\n',
    'docs/repo-wiki/old.md': '# old generated\n',
  };
}

test('scanProject：排除忽略/敏感/输出目录，跳过二进制/锁文件/大文件，结果确定且支持截断预算', async () => {
  const publicFiles = { ...sampleRepo() };
  const { project, readCalls } = createFakeProject(publicFiles);
  const snapshot = await scanProject(project, {
    outputDir: 'docs/repo-wiki',
    maxFiles: 100,
  });

  const scannedPaths = snapshot.files.map((f) => f.path);
  assert.ok(scannedPaths.includes('package.json'));
  assert.ok(scannedPaths.includes('src/index.ts'));
  assert.ok(scannedPaths.includes('tests/math.test.ts'));
  // 忽略/敏感/输出目录不进入 entries/files，也不被读取
  const entryPaths = snapshot.entries.map((e) => e.path);
  for (const excluded of [
    '.git', '.git/config', 'node_modules', 'node_modules/foo/index.js', 'dist', 'dist/bundle.js',
    '.env', '.env.local', 'secrets/token.txt', 'certs/server.pem', 'credentials.json', '.npmrc',
    'docs/repo-wiki', 'docs/repo-wiki/old.md',
  ]) {
    assert.equal(entryPaths.includes(excluded), false, `entry should be excluded: ${excluded}`);
    assert.equal(scannedPaths.includes(excluded), false, `file should be excluded: ${excluded}`);
  }
  assert.equal(readCalls.some((c) => c.rel.includes('.env') || c.rel.includes('secrets')), false);

  // 二进制/锁文件/大文件被跳过且不读取内容
  const byPath = new Map(snapshot.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('logo.png').skipped, 'binary');
  assert.equal(byPath.get('pnpm-lock.yaml').skipped, 'lockfile');
  assert.equal(byPath.get('big.txt').skipped, 'too-large');
  const skipReasons = new Map(snapshot.skipped.map((s) => [s.path, s.reason]));
  assert.equal(skipReasons.get('logo.png'), 'binary');
  assert.equal(skipReasons.get('pnpm-lock.yaml'), 'lockfile');
  assert.equal(skipReasons.get('big.txt'), 'too-large');
  assert.equal(readCalls.some((c) => c.rel === 'logo.png' || c.rel === 'big.txt' || c.rel === 'pnpm-lock.yaml'), false);

  // 只保留有限关键文本
  assert.equal(typeof snapshot.texts['package.json'], 'string');
  assert.equal(typeof snapshot.texts['src/index.ts'], 'string');
  assert.equal(typeof snapshot.texts['README.md'], 'string');
  assert.equal(typeof snapshot.texts['Cargo.toml'], 'string');
  assert.equal(snapshot.texts['tests/math.test.ts'], undefined);

  // 语言统计：按字节倒序，TypeScript 3 个文本文件；跳过项不计入
  const tsStat = snapshot.stats.languages.find((l) => l.lang === 'TypeScript');
  assert.ok(tsStat);
  assert.equal(tsStat.files, 3);
  assert.ok(snapshot.stats.languages.some((l) => l.lang === 'Rust'));
  for (let i = 1; i < snapshot.stats.languages.length; i += 1) {
    assert.ok(snapshot.stats.languages[i - 1].bytes >= snapshot.stats.languages[i].bytes);
  }
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.treeTruncated, false);
  assert.equal(snapshot.files.length, byPath.size);

  // 两次扫描（除 scannedAt）完全一致
  const snapshot2 = await scanProject(project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  assert.deepEqual({ ...snapshot, scannedAt: '' }, { ...snapshot2, scannedAt: '' });
  assert.equal(JSON.stringify(snapshot.files), JSON.stringify(snapshot2.files));

  // maxFiles 截断预算（clamp min 100）：构造 105 个文件
  const many = {};
  for (let i = 0; i < 105; i += 1) many[`src/f${String(i).padStart(3, '0')}.ts`] = `export const v = ${i};\n`;
  const fakeMany = createFakeProject(many);
  const truncatedSnap = await scanProject(fakeMany.project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  assert.equal(truncatedSnap.truncated, true);
  assert.equal(truncatedSnap.files.length, 100);
});

test('extractFacts：解析清单/脚本/依赖/入口/测试/CI/顶层目录，确定性摘要且解析失败不崩溃', async () => {
  const { project } = createFakeProject(sampleRepo());
  const snapshot = await scanProject(project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  const facts = extractFacts(snapshot, { projectName: 'demo-repo' });
  assert.equal(facts.projectName, 'demo-repo');
  assert.ok(facts.languages.some((l) => l.lang === 'TypeScript'));

  const manifestKinds = new Map(facts.manifests.map((m) => [m.path, m.kind]));
  assert.equal(manifestKinds.get('package.json'), 'node');
  assert.equal(manifestKinds.get('Cargo.toml'), 'cargo');
  assert.equal(manifestKinds.get('go.mod'), 'go');
  assert.equal(facts.lockfiles.includes('pnpm-lock.yaml'), true);

  assert.deepEqual(facts.scripts.map((s) => s.name), ['build', 'start', 'test']);
  assert.equal(facts.scripts.find((s) => s.name === 'test').command, 'vitest run');
  const deps = new Map(facts.dependencies.map((d) => [d.name, d]));
  assert.equal(deps.get('react').versionSpec, '^18.2.0');
  assert.equal(deps.get('react').scope, 'dependencies');
  assert.equal(deps.get('typescript').scope, 'dev');
  assert.equal(deps.get('serde').scope, 'dependencies');
  assert.equal(deps.get('github.com/gin-gonic/gin').scope, 'require');
  assert.ok(facts.frameworks.includes('React'));
  assert.ok(facts.frameworks.includes('Express'));
  assert.ok(facts.entrypoints.includes('src/index.ts'));
  assert.ok(facts.tests.includes('tests/math.test.ts'));
  assert.ok(facts.ci.includes('.github/workflows/ci.yml'));
  assert.ok(facts.ci.includes('Dockerfile'));
  assert.ok(facts.docs.includes('README.md'));
  const srcDir = facts.directories.find((d) => d.path === 'src');
  assert.ok(srcDir);
  assert.equal(srcDir.files, 3);
  assert.equal(srcDir.primaryLang, 'TypeScript');

  const digest1 = computeFactsDigest(facts);
  const digest2 = computeFactsDigest(extractFacts(snapshot, { projectName: 'demo-repo' }));
  assert.equal(digest1, digest2);
  assert.equal(digest1.length, 64);

  // 解析失败只记录 unparsed，不抛错
  const bad = createFakeProject({ 'package.json': '{bad json', 'src/app.ts': 'export {};\n' });
  const badSnap = await scanProject(bad.project, { maxFiles: 100 });
  const badFacts = extractFacts(badSnap);
  assert.deepEqual(badFacts.unparsed, ['package.json']);
  assert.equal(badFacts.manifests.length, 0);
  assert.ok(badFacts.totals.files >= 2);
});

test('renderFactPages：事实层页面确定性、预算截断、源码引用与不泄露敏感文件', async () => {
  const { project } = createFakeProject(sampleRepo());
  const snapshot = await scanProject(project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  const facts = extractFacts(snapshot, { projectName: 'demo-repo' });
  const digest = computeFactsDigest(facts);
  const pages = renderFactPages({ snapshot, facts, factsDigest: digest, projectName: 'demo-repo', maxPageBytes: 65536 });

  assert.deepEqual(pages.map((p) => p.id), ['index', 'overview', 'tech-stack', 'structure', 'onboarding', 'files']);
  for (const page of pages) {
    assert.equal(page.kind, 'fact');
    assert.equal(page.generatedBy, 'static');
    assert.equal(page.model, null);
    assert.equal(page.factsDigest, digest);
    assert.ok(page.markdown.startsWith('# '), `${page.id} heading`);
    assert.equal(Buffer.byteLength(page.markdown, 'utf8') <= 65536, true);
  }
  const byId = new Map(pages.map((p) => [p.id, p]));
  assert.match(byId.get('overview').markdown, /demo-repo/);
  assert.match(byId.get('overview').markdown, /src\/index\.ts/);
  assert.match(byId.get('tech-stack').markdown, /React/);
  assert.match(byId.get('tech-stack').markdown, /pnpm-lock\.yaml/);
  assert.match(byId.get('onboarding').markdown, /pnpm install/);
  assert.match(byId.get('onboarding').markdown, /pnpm test/);
  assert.match(byId.get('structure').markdown, /tests\/math\.test\.ts/);
  assert.match(byId.get('files').markdown, /src\/index\.ts/);
  assert.match(byId.get('files').markdown, /未读取：binary/);
  assert.deepEqual(byId.get('files').sources, []);
  const fileSetDigest = computeFileSetDigest(snapshot.files);
  for (const id of ['overview', 'tech-stack', 'structure', 'onboarding', 'files']) {
    assert.equal(byId.get(id).sourceSetDigest, fileSetDigest);
  }
  assert.equal(byId.get('index').sourceSetDigest, null);

  // 敏感文件/内容不出现在任何页面
  const allText = pages.map((p) => p.markdown).join('\n');
  for (const forbidden of ['.env.local', 'secrets/token.txt', 'certs/server.pem', 'credentials.json', 'API_KEY', 'top-secret']) {
    assert.equal(allText.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  // 确定性：同输入同输出
  const pages2 = renderFactPages({ snapshot, facts, factsDigest: digest, projectName: 'demo-repo', maxPageBytes: 65536 });
  assert.deepEqual(
    pages.map((p) => ({ id: p.id, markdown: p.markdown, sources: p.sources, sourceSetDigest: p.sourceSetDigest })),
    pages2.map((p) => ({ id: p.id, markdown: p.markdown, sources: p.sources, sourceSetDigest: p.sourceSetDigest })),
  );

  // 页面大小上限截断：小预算下每页仍不超过上限
  const small = renderFactPages({ snapshot, facts, factsDigest: digest, projectName: 'demo-repo', maxPageBytes: 2400 });
  for (const page of small) {
    assert.equal(Buffer.byteLength(page.markdown, 'utf8') <= 2400, true, `${page.id} exceeds budget`);
  }
  // files 页大清单小预算触发截断说明
  const manyRepo = {};
  for (let i = 0; i < 60; i += 1) manyRepo[`src/module-${String(i).padStart(2, '0')}.ts`] = `export const v${i} = ${i};
`;
  const manyFake = createFakeProject(manyRepo);
  const manySnap = await scanProject(manyFake.project, { outputDir: 'docs/repo-wiki', maxFiles: 100 });
  const manyFacts = extractFacts(manySnap, { projectName: 'many' });
  const manyDigest = computeFactsDigest(manyFacts);
  const manySmall = renderFactPages({ snapshot: manySnap, facts: manyFacts, factsDigest: manyDigest, projectName: 'many', maxPageBytes: 2048 });
  const smallFiles = manySmall.find((p) => p.id === 'files');
  assert.equal(Buffer.byteLength(smallFiles.markdown, 'utf8') <= 2048, true);
  assert.match(smallFiles.markdown, /截断/);

  // index 渲染支持追加叙述页
  const index = renderIndexPage({
    projectName: 'demo-repo',
    pages: [
      { id: 'overview', file: 'overview.md', title: '项目概览', kind: 'fact' },
      { id: 'architecture', file: 'architecture.md', title: '架构总览', kind: 'narrative' },
      { id: 'module:core', file: 'modules/core.md', title: '核心模块', kind: 'narrative' },
    ],
  });
  assert.match(index, /\[项目概览\]\(overview\.md\)/);
  assert.match(index, /\[架构总览\]\(architecture\.md\)/);
  assert.match(index, /modules\/core\.md/);
  assert.match(index, /事实层 1 \/ 叙述层 2/);
});
