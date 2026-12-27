import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildModuleGraph,
  extractFileImports,
  moduleKeyOf,
  renderArchitectureMermaid,
  sanitizeMermaidLabel,
} from '../lib/diagrams.mjs';
import { scanProject } from '../lib/scan.mjs';
import { computeFactsDigest, extractFacts, renderFactPages } from '../lib/facts.mjs';
import { buildNarrativePrompt, PROMPT_VERSION } from '../lib/prompts.mjs';
import { createFakeProject } from './helpers.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('extractFileImports：解析 JS/TS、Cargo.toml 与 Python 相对依赖并忽略注释与越界路径', () => {
  const tsCode = [
    '// import foo from "./commented.ts"',
    '/* export * from "../block-comment.ts" */',
    'import type { A } from "../contract/index.ts";',
    'import { run } from "../ai-core/main.ts";',
    'export { helper } from "./util.ts";',
    'const dyn = await import("../sessions/store.ts");',
    'const ext = require("node:fs");',
    'const escape = require("../../../../etc/passwd");',
  ].join('\n');
  assert.deepEqual(extractFileImports('src/daemon/server.ts', tsCode), [
    'src/ai-core/main.ts',
    'src/contract/index.ts',
    'src/daemon/util.ts',
    'src/sessions/store.ts',
  ]);

  const cargo = [
    '[package]',
    'name = "host-core"',
    '[dependencies]',
    'host-protocol = { path = "../host-protocol" }',
    'host-fs = { path = "../host-fs" }',
  ].join('\n');
  assert.deepEqual(extractFileImports('crates/host-core/Cargo.toml', cargo), [
    'crates/host-fs',
    'crates/host-protocol',
  ]);

  const py = [
    'from .utils import clean',
    'from ..core.engine import Runner',
    'import os',
  ].join('\n');
  assert.deepEqual(extractFileImports('src/worker/task.py', py), [
    'src/core/engine',
    'src/worker/utils',
  ]);
});

test('buildModuleGraph & renderArchitectureMermaid：聚合跨模块依赖、排除测试起点、分层 subgraph 且确定性输出', async () => {
  const { project } = createFakeProject({
    'package.json': JSON.stringify({ name: 'demo-workbench', scripts: { dev: 'node src/daemon/main.ts' } }),
    'src/contract/index.ts': 'export const VERSION = 1;\n',
    'src/ai-core/main.ts': 'import { VERSION } from "../contract/index.ts";\nexport const v = VERSION;\n',
    'src/daemon/main.ts': [
      'import { VERSION } from "../contract/index.ts";',
      'import { v } from "../ai-core/main.ts";',
      'console.log(VERSION, v);',
    ].join('\n'),
    'src/daemon/routes.ts': 'import { VERSION } from "../contract/index.ts";\nexport const r = VERSION;\n',
    'crates/host-protocol/Cargo.toml': '[package]\nname = "host-protocol"\nversion = "0.1.0"\n',
    'crates/host-core/Cargo.toml': '[package]\nname = "host-core"\n[dependencies]\nhost-protocol = { path = "../host-protocol" }\n',
    'tests/daemon.test.ts': 'import "../src/daemon/main.ts";\n',
  });

  const snapshot = await scanProject(project, { outputDir: 'docs/repo-wiki' });
  const facts = extractFacts(snapshot, { projectName: 'demo-workbench' });
  const graph = facts.moduleGraph;

  assert.equal(graph.edges.some((e) => e.from === 'tests'), false, '测试目录不作为架构边起点');
  const d2c = graph.edges.find((e) => e.from === 'src/daemon' && e.to === 'src/contract');
  assert.equal(d2c?.weight, 2);
  assert.ok(graph.edges.some((e) => e.from === 'src/daemon' && e.to === 'src/ai-core'));
  assert.ok(graph.edges.some((e) => e.from === 'crates/host-core' && e.to === 'crates/host-protocol'));

  const mmd1 = renderArchitectureMermaid(graph, facts);
  const mmd2 = renderArchitectureMermaid(buildModuleGraph(snapshot, facts), facts);
  assert.equal(mmd1, mmd2, '架构图输出必须完全确定性');
  assert.match(mmd1, /^flowchart TB/);
  assert.match(mmd1, /subgraph g\d+\["src"\]/);
  assert.match(mmd1, /subgraph g\d+\["crates"\]/);
  assert.match(mmd1, /-->\|2\|/);

  // 静态事实页 overview 与 structure 均自动嵌入 mermaid 代码块
  const factPages = renderFactPages({ snapshot, facts, maxPageBytes: 131072 });
  const overview = factPages.find((p) => p.id === 'overview');
  const structure = factPages.find((p) => p.id === 'structure');
  assert.match(overview.markdown, /## 架构与模块依赖图[\s\S]*```mermaid\nflowchart TB/);
  assert.match(structure.markdown, /## 模块依赖拓扑[\s\S]*```mermaid\nflowchart TB/);
  assert.match(structure.markdown, /\| 来源模块 \| 依赖模块 \| 引用数 \|/);
});

test('renderArchitectureMermaid：无跨模块导入时退化为目录与入口拓扑图，且标签安全转义', () => {
  const mmd = renderArchitectureMermaid(
    { nodes: [], edges: [], truncated: false },
    {
      projectName: 'my "unsafe" <repo>',
      directories: [{ path: 'scripts', files: 3, primaryLang: 'JavaScript' }],
      entrypoints: ['scripts/index.js'],
    },
  );
  assert.match(mmd, /^flowchart TB/);
  assert.match(mmd, /root\["my unsafe repo"\]/);
  assert.match(mmd, /scripts \(3 · JavaScript\)/);
  assert.match(mmd, /subgraph entrypoints\["入口候选"\]/);
  assert.equal(sanitizeMermaidLabel('a"b<c>[d]\ne'), 'a b c d e');
  assert.deepEqual(moduleKeyOf('src/daemon/server.ts'), { id: 'src/daemon', group: 'src' });
});

test('buildNarrativePrompt：架构页与 RepoWiki 主题页注入静态依赖边并要求规范 Mermaid 图表', async () => {
  assert.equal(PROMPT_VERSION, 2);
  const { project } = createFakeProject({
    'src/a/index.ts': 'import { b } from "../b/index.ts";\nexport const a = b;\n',
    'src/b/index.ts': 'export const b = 1;\n',
  });
  const snapshot = await scanProject(project, { outputDir: 'docs/repo-wiki' });
  const facts = extractFacts(snapshot, { projectName: 'graph-demo' });
  const digest = computeFactsDigest(facts);

  const archPrompt = buildNarrativePrompt({
    page: { id: 'architecture', file: 'architecture.md', title: '架构总览', kind: 'narrative' },
    facts,
    factsDigest: digest,
    excerpts: [],
    maxBytes: 32768,
  });
  assert.match(archPrompt.system, /```mermaid/);
  assert.match(archPrompt.prompt, /src\/a -> src\/b（1 次引用）/);
  assert.match(archPrompt.prompt, /系统分层与模块依赖架构图/);

  const topicPrompt = buildNarrativePrompt({
    page: { id: 'topic:arch', file: 'content/系统架构.md', title: '系统架构', kind: 'narrative', repoWiki: true },
    facts,
    factsDigest: digest,
    excerpts: [],
    maxBytes: 32768,
  });
  assert.match(topicPrompt.system, /flowchart TB/);
  assert.match(topicPrompt.prompt, /sequenceDiagram/);
  assert.match(topicPrompt.prompt, /src\/a -> src\/b/);
});

test('离线 Mermaid 资产完整性：清单合法、所有分片存在且单文件 < 2 MiB', () => {
  const assetsDir = join(PLUGIN_ROOT, 'assets');
  const manifestPath = join(assetsDir, 'mermaid.manifest.json');
  assert.equal(existsSync(manifestPath), true, '缺少 assets/mermaid.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.package, 'mermaid');
  assert.ok(Array.isArray(manifest.chunks) && manifest.chunks.length > 0);
  let total = 0;
  for (const name of manifest.chunks) {
    assert.match(name, /^[a-zA-Z0-9._-]+$/);
    const filePath = join(assetsDir, name);
    assert.equal(existsSync(filePath), true, `缺少分片文件：${name}`);
    const size = statSync(filePath).size;
    assert.ok(size > 0 && size <= 2 * 1024 * 1024, `分片 ${name} 超出 2 MiB 插件资产上限：${size}`);
    total += Buffer.byteLength(readFileSync(filePath, 'utf8'), 'utf8');
  }
  assert.equal(total, manifest.totalBytes, '分片 UTF-8 总字节数应与 manifest.totalBytes 一致');
});
