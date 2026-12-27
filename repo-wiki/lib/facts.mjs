/**
 * repo-wiki 静态事实层：从 ScanSnapshot 确定性抽取架构/技术栈事实并渲染事实层 Markdown。
 * 所有数组显式排序、模板不包含时间戳/随机数，保证同输入同输出。
 */
import { computeFileSetDigest, computeSourceSetDigest } from './manifest.mjs';
import { buildModuleGraph, renderArchitectureMermaid } from './diagrams.mjs';
import { MAX_MODULE_PAGES, MAX_FLOW_PAGES, joinPosix } from './paths.mjs';
import {
  canonicalJson,
  codeSpan,
  compareStrings,
  escapeCell,
  sha256Hex,
  utf8Bytes,
  truncateUtf8,
} from './util.mjs';

export const FACT_TEMPLATE_VERSION = 2;
export const FACT_PAGES_ORDER = ['index', 'overview', 'tech-stack', 'structure', 'onboarding', 'files'];
export const MAX_FACTS_DEPENDENCIES = 200;

const FRAMEWORK_HINTS = new Map(Object.entries({
  react: 'React',
  'react-dom': 'React',
  vue: 'Vue',
  svelte: 'Svelte',
  'solid-js': 'SolidJS',
  next: 'Next.js',
  nuxt: 'Nuxt',
  '@angular/core': 'Angular',
  express: 'Express',
  fastify: 'Fastify',
  koa: 'Koa',
  '@nestjs/core': 'NestJS',
  vite: 'Vite',
  webpack: 'Webpack',
  rollup: 'Rollup',
  esbuild: 'esbuild',
  jest: 'Jest',
  vitest: 'Vitest',
  mocha: 'Mocha',
  tailwindcss: 'Tailwind CSS',
  electron: 'Electron',
  typescript: 'TypeScript',
  tokio: 'Tokio',
  axum: 'Axum',
  actix: 'Actix',
  'actix-web': 'Actix Web',
  rocket: 'Rocket',
  serde: 'Serde',
  django: 'Django',
  flask: 'Flask',
  fastapi: 'FastAPI',
  pytest: 'pytest',
  gin: 'Gin',
  gorilla: 'Gorilla Mux',
  fiber: 'Fiber',
  'spring-boot': 'Spring Boot',
  rails: 'Ruby on Rails',
  laravel: 'Laravel',
  flutter: 'Flutter',
  'three': 'three.js',
  d3: 'D3',
}));

function manifestErrorSafe(err) {
  return err instanceof Error ? err.message : String(err);
}

function lowerBase(relPath) {
  const parts = relPath.split('/');
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function isManifestFileName(base) {
  return base === 'package.json' || base === 'cargo.toml' || base === 'go.mod' ||
    base === 'pyproject.toml' || base === 'requirements.txt' || base === 'gemfile' || base === 'composer.json';
}

function detectCargoManifest(text, path) {
  const info = { path, kind: 'cargo', name: null, version: null, deps: [] };
  let section = '';
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    const quoted = /^"(.*)"$/.exec(val);
    if (quoted) val = quoted[1];
    if (section === 'package') {
      if (key === 'name') info.name = val.slice(0, 120);
      else if (key === 'version') info.version = val.slice(0, 64);
    } else if (section === 'dependencies' || section === 'dev-dependencies' || section === 'build-dependencies') {
      if (info.deps.length >= MAX_FACTS_DEPENDENCIES) continue;
      info.deps.push({ name: key.slice(0, 120), versionSpec: val.slice(0, 80), scope: section, manifest: path });
    }
  }
  return info;
}

function detectGoManifest(text, path) {
  const info = { path, kind: 'go', name: null, version: null, deps: [] };
  let inRequire = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (line === '') continue;
    const mod = /^module\s+(\S+)/.exec(line);
    if (mod) {
      info.name = mod[1].slice(0, 160);
      continue;
    }
    const gov = /^go\s+(\S+)/.exec(line);
    if (gov) {
      info.version = gov[1].slice(0, 32);
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      inRequire = true;
      continue;
    }
    if (inRequire && line === ')') {
      inRequire = false;
      continue;
    }
    const req = inRequire ? /^(\S+)\s+(\S+)/.exec(line) : /^require\s+(\S+)\s+(\S+)/.exec(line);
    if (req && info.deps.length < MAX_FACTS_DEPENDENCIES) {
      info.deps.push({ name: req[1].slice(0, 160), versionSpec: req[2].slice(0, 64), scope: 'require', manifest: path });
    }
  }
  return info;
}

function detectPythonManifest(text, path, kind) {
  const info = { path, kind, name: null, version: null, deps: [] };
  if (kind === 'requirements') {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      if (line === '' || line.startsWith('-')) continue;
      if (info.deps.length >= MAX_FACTS_DEPENDENCIES) break;
      const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
      if (m) info.deps.push({ name: m[1], versionSpec: m[2].trim().slice(0, 80), scope: 'requirements', manifest: path });
    }
    return info;
  }
  const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(text);
  const verMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(text);
  if (nameMatch) info.name = nameMatch[1].slice(0, 160);
  if (verMatch) info.version = verMatch[1].slice(0, 64);
  return info;
}

function detectComposerManifest(text, path) {
  const info = { path, kind: 'composer', name: null, version: null, deps: [] };
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (typeof parsed.name === 'string') info.name = parsed.name.slice(0, 160);
    if (typeof parsed.version === 'string') info.version = parsed.version.slice(0, 64);
    const req = parsed.require;
    if (req && typeof req === 'object' && !Array.isArray(req)) {
      for (const key of Object.keys(req).sort().slice(0, MAX_FACTS_DEPENDENCIES)) {
        info.deps.push({ name: String(key).slice(0, 160), versionSpec: String(req[key]).slice(0, 80), scope: 'require', manifest: path });
      }
    }
  }
  return info;
}

function detectPackageJson(text, path) {
  const info = { path, kind: 'node', name: null, version: null, deps: [], scripts: [], main: null, bin: [] };
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return info;
  if (typeof parsed.name === 'string') info.name = parsed.name.slice(0, 160);
  if (typeof parsed.version === 'string') info.version = parsed.version.slice(0, 64);
  if (typeof parsed.main === 'string') info.main = parsed.main.slice(0, 200);
  if (typeof parsed.bin === 'string') info.bin.push(parsed.bin.slice(0, 200));
  else if (parsed.bin && typeof parsed.bin === 'object' && !Array.isArray(parsed.bin)) {
    for (const key of Object.keys(parsed.bin).sort().slice(0, 40)) info.bin.push(String(parsed.bin[key]).slice(0, 200));
  }
  if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
    for (const key of Object.keys(parsed.scripts).sort()) {
      const val = parsed.scripts[key];
      if (typeof val === 'string') info.scripts.push({ name: key.slice(0, 80), command: val.replace(/\s+/g, ' ').trim().slice(0, 300), manifest: path });
    }
  }
  const scopes = [
    ['dependencies', 'dependencies'],
    ['devDependencies', 'dev'],
    ['peerDependencies', 'peer'],
    ['optionalDependencies', 'optional'],
  ];
  for (const [field, scope] of scopes) {
    const group = parsed[field];
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    for (const key of Object.keys(group).sort()) {
      if (info.deps.length >= MAX_FACTS_DEPENDENCIES) break;
      info.deps.push({ name: String(key).slice(0, 160), versionSpec: String(group[key]).slice(0, 80), scope, manifest: path });
    }
  }
  return info;
}

function detectTests(files) {
  const out = [];
  for (const file of files) {
    const p = file.path;
    const base = lowerBase(p);
    if (
      /^(tests?|__tests__)\//.test(p) ||
      /\.(test|spec)\.(js|ts|tsx|jsx|mjs|cjs|py|rb|go)$/.test(base) ||
      /_test\.go$/.test(base) ||
      /^test_.*\.py$/.test(base) ||
      /_test\.py$/.test(base)
    ) {
      out.push(p);
      if (out.length >= 200) break;
    }
  }
  return out.sort(compareStrings);
}

function detectCi(files) {
  const out = [];
  for (const file of files) {
    const p = file.path;
    const base = lowerBase(p);
    if (
      (p.startsWith('.github/workflows/') && /\.(ya?ml)$/.test(base)) ||
      p === '.gitlab-ci.yml' ||
      base.startsWith('dockerfile') ||
      base.startsWith('docker-compose') ||
      base === 'makefile' ||
      base === 'justfile'
    ) {
      out.push(p);
    }
  }
  return out.sort(compareStrings).slice(0, 50);
}

function detectEntrypoints(files, packageInfo) {
  const fileSet = new Set(files.map((f) => f.path));
  const out = new Set();
  if (packageInfo) {
    if (packageInfo.main) {
      const normalized = packageInfo.main.replace(/^\.\//, '');
      if (fileSet.has(normalized)) out.add(normalized);
    }
    for (const bin of packageInfo.bin) {
      const normalized = bin.replace(/^\.\//, '');
      if (fileSet.has(normalized)) out.add(normalized);
    }
  }
  for (const file of files) {
    const p = file.path;
    if (
      /^src\/(index|main)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/.test(p) ||
      /^(index|main)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/.test(p) ||
      /^(app|server)\.(ts|tsx|js|jsx|mjs|cjs|py)$/.test(p) ||
      /^bin\/[^/]+$/.test(p) ||
      /^cmd\/[^/]+\/main\.go$/.test(p)
    ) {
      out.add(p);
    }
  }
  return [...out].sort(compareStrings).slice(0, 20);
}

function detectLockfiles(files) {
  const names = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'cargo.lock', 'poetry.lock', 'uv.lock', 'gemfile.lock', 'composer.lock', 'go.sum']);
  return files
    .filter((f) => names.has(lowerBase(f.path)))
    .map((f) => f.path)
    .sort(compareStrings);
}

function topDirectories(entries, files) {
  const dirs = new Map();
  for (const entry of entries) {
    if (entry.type !== 'dir') continue;
    if (entry.path.includes('/')) continue;
    dirs.set(entry.path, { path: entry.path, files: 0, bytes: 0, langs: new Map() });
  }
  for (const file of files) {
    if (!file.path.includes('/')) continue;
    const top = file.path.split('/')[0];
    if (!dirs.has(top)) dirs.set(top, { path: top, files: 0, bytes: 0, langs: new Map() });
    const cur = dirs.get(top);
    cur.files += 1;
    cur.bytes += file.bytes ?? 0;
    cur.langs.set(file.lang, (cur.langs.get(file.lang) ?? 0) + 1);
  }
  return [...dirs.values()]
    .map((d) => {
      const langs = [...d.langs.entries()].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]));
      return { path: d.path, files: d.files, bytes: d.bytes, primaryLang: langs[0]?.[0] ?? 'Other' };
    })
    .sort((a, b) => compareStrings(a.path, b.path));
}

function detectDocs(files) {
  const out = [];
  for (const file of files) {
    const p = file.path;
    if (!/\.(md|mdx|txt)$/i.test(p)) continue;
    if (p.includes('/')) {
      if (p.startsWith('docs/') && p.split('/').length >= 2) out.push(p);
    } else {
      out.push(p);
    }
  }
  return out.sort(compareStrings).slice(0, 100);
}

export function extractFacts(snapshot, opts = {}) {
  const files = Array.isArray(snapshot?.files) ? [...snapshot.files].sort((a, b) => compareStrings(a.path, b.path)) : [];
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const texts = snapshot?.texts && typeof snapshot.texts === 'object' ? snapshot.texts : {};
  const projectName = typeof opts.projectName === 'string' && opts.projectName.trim() !== '' ? opts.projectName.trim() : '';
  const manifests = [];
  const scripts = [];
  const dependencies = [];
  const unparsed = [];

  for (const file of files) {
    const base = lowerBase(file.path);
    if (!isManifestFileName(base)) continue;
    const text = texts[file.path];
    if (typeof text !== 'string') {
      if (file.skipped !== undefined) unparsed.push(file.path);
      continue;
    }
    try {
      if (base === 'package.json') {
        const info = detectPackageJson(text, file.path);
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
        scripts.push(...info.scripts);
        dependencies.push(...info.deps);
      } else if (base === 'cargo.toml') {
        const info = detectCargoManifest(text, file.path);
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
        dependencies.push(...info.deps);
      } else if (base === 'go.mod') {
        const info = detectGoManifest(text, file.path);
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
        dependencies.push(...info.deps);
      } else if (base === 'pyproject.toml') {
        const info = detectPythonManifest(text, file.path, 'python');
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
      } else if (base === 'requirements.txt') {
        const info = detectPythonManifest(text, file.path, 'requirements');
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
        dependencies.push(...info.deps);
      } else if (base === 'gemfile') {
        manifests.push({ path: file.path, kind: 'ruby', name: null, version: null });
      } else if (base === 'composer.json') {
        const info = detectComposerManifest(text, file.path);
        manifests.push({ path: info.path, kind: info.kind, name: info.name, version: info.version });
        dependencies.push(...info.deps);
      }
    } catch {
      unparsed.push(file.path);
    }
  }

  manifests.sort((a, b) => compareStrings(a.path, b.path));
  scripts.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.manifest, b.manifest) || compareStrings(a.command, b.command));
  dependencies.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.scope, b.scope) || compareStrings(a.manifest, b.manifest));
  if (dependencies.length > MAX_FACTS_DEPENDENCIES) dependencies.length = MAX_FACTS_DEPENDENCIES;
  unparsed.sort(compareStrings);

  const packageInfo = manifests.some((m) => m.kind === 'node')
    ? (() => {
        const packageFile = files.find((f) => lowerBase(f.path) === 'package.json' && typeof texts[f.path] === 'string');
        if (!packageFile) return null;
        try {
          return detectPackageJson(texts[packageFile.path], packageFile.path);
        } catch {
          return null;
        }
      })()
    : null;
  const entrypoints = detectEntrypoints(files, packageInfo);
  const lockfiles = detectLockfiles(files);
  const tests = detectTests(files);
  const ci = detectCi(files);
  const docs = detectDocs(files);
  const directories = topDirectories(entries, files);
  const frameworksSet = new Set();
  for (const dep of dependencies) {
    const hint = FRAMEWORK_HINTS.get(dep.name.toLowerCase());
    if (hint) frameworksSet.add(hint);
  }
  const languages = Array.isArray(snapshot?.stats?.languages)
    ? snapshot.stats.languages.map((l) => ({ lang: l.lang, files: l.files, bytes: l.bytes }))
    : [];
  const totalBytes = languages.reduce((sum, l) => sum + l.bytes, 0);
  const facts = {
    projectName,
    languages,
    manifests,
    scripts,
    dependencies,
    frameworks: [...frameworksSet].sort(compareStrings),
    entrypoints,
    lockfiles,
    tests,
    ci,
    docs,
    directories,
    totals: {
      files: files.length,
      bytes: totalBytes,
      languages: languages.length,
      directories: directories.length,
    },
    truncated: snapshot?.truncated === true,
    unparsed,
  };
  facts.moduleGraph = buildModuleGraph(snapshot, facts);
  return facts;
}

export function computeFactsDigest(facts, templateVersion = FACT_TEMPLATE_VERSION) {
  return sha256Hex(canonicalJson({ templateVersion, facts }));
}

function renderTable(headers, rows) {
  const lines = [];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of rows) {
    lines.push(`| ${row.map((cell) => escapeCell(cell)).join(' | ')} |`);
  }
  return lines.join('\n');
}

function listLines(items, prefix = '- ') {
  if (!items || items.length === 0) return `${prefix}无`;
  return items.map((item) => `${prefix}${item}`).join('\n');
}

function formatNumber(n) {
  return Number.isFinite(n) ? String(Math.trunc(n)) : '0';
}

function sharePercent(bytes, total) {
  if (!total || total <= 0) return '0.0%';
  return `${((bytes / total) * 100).toFixed(1)}%`;
}

export function buildSourceRefs(snapshot, paths) {
  const fileMap = new Map();
  for (const file of snapshot?.files ?? []) fileMap.set(file.path, file);
  const unique = [...new Set((paths ?? []).filter((p) => typeof p === 'string' && p !== ''))].sort(compareStrings).slice(0, 80);
  const out = [];
  for (const path of unique) {
    const file = fileMap.get(path);
    if (file === undefined) {
      out.push({ path, sha256: null, bytes: 0, skipped: 'missing' });
    } else {
      out.push({
        path: file.path,
        sha256: typeof file.sha256 === 'string' ? file.sha256 : null,
        bytes: typeof file.bytes === 'number' ? file.bytes : 0,
        ...(file.skipped === undefined ? {} : { skipped: file.skipped }),
      });
    }
  }
  return out;
}

function renderOverview(facts) {
  const lines = [];
  lines.push(`# 项目概览${facts.projectName ? `：${facts.projectName}` : ''}`);
  lines.push('');
  lines.push('> 本页由静态扫描生成，内容可离线复现；若源码变化请更新 Wiki。');
  lines.push('');
  lines.push('## 规模');
  lines.push('');
  lines.push(`- 文件总数：${formatNumber(facts.totals.files)}`);
  lines.push(`- 总字节：${formatNumber(facts.totals.bytes)}`);
  lines.push(`- 语言数：${formatNumber(facts.totals.languages)}`);
  lines.push(`- 顶层目录数：${formatNumber(facts.totals.directories)}`);
  if (facts.truncated) lines.push('- 说明：扫描达到文件/条目预算上限，结果已截断。');
  lines.push('');
  lines.push('## 架构与模块依赖图');
  lines.push('');
  const archMermaid = renderArchitectureMermaid(facts.moduleGraph, facts);
  lines.push('```mermaid');
  lines.push(archMermaid);
  lines.push('```');
  if (facts.moduleGraph?.edges?.length > 0) {
    const truncNote = facts.moduleGraph.truncated ? '（已按依赖权重裁剪核心模块）' : '';
    lines.push(`\n> 由静态源码导入与路径依赖解析生成，共 ${facts.moduleGraph.nodes.length} 个模块、${facts.moduleGraph.edges.length} 条跨模块依赖${truncNote}。`);
  } else {
    lines.push('\n> 未检测到跨模块相对导入，已按顶层目录与入口线索生成结构拓扑图。');
  }
  lines.push('');
  lines.push('## 语言分布');
  lines.push('');
  if (facts.languages.length === 0) {
    lines.push('未识别到可统计的语言文件。');
  } else {
    lines.push(renderTable(
      ['语言', '文件数', '字节数', '占比'],
      facts.languages.map((l) => [l.lang, formatNumber(l.files), formatNumber(l.bytes), sharePercent(l.bytes, facts.totals.bytes)]),
    ));
  }
  lines.push('');
  lines.push('## 顶层目录');
  lines.push('');
  if (facts.directories.length === 0) {
    lines.push('- 无子目录');
  } else {
    lines.push(renderTable(
      ['目录', '文件数', '字节数', '主要语言'],
      facts.directories.map((d) => [codeSpan(d.path), formatNumber(d.files), formatNumber(d.bytes), d.primaryLang]),
    ));
  }
  lines.push('');
  lines.push('## 入口候选');
  lines.push('');
  lines.push(listLines(facts.entrypoints.map((p) => codeSpan(p))));
  lines.push('');
  lines.push('## 清单文件');
  lines.push('');
  if (facts.manifests.length === 0) {
    lines.push('- 未发现常见依赖/构建清单');
  } else {
    lines.push(renderTable(
      ['清单', '类型', '名称', '版本'],
      facts.manifests.map((m) => [codeSpan(m.path), m.kind, m.name ?? '-', m.version ?? '-']),
    ));
  }
  if (facts.unparsed.length > 0) {
    lines.push('');
    lines.push('## 未完整解析项');
    lines.push('');
    lines.push(listLines(facts.unparsed.map((p) => codeSpan(p))));
  }
  return `${lines.join('\n')}\n`;
}

function renderTechStack(facts) {
  const lines = [];
  lines.push('# 技术栈');
  lines.push('');
  lines.push('> 由清单、脚本与文件线索静态推断，具体版本/命令以源码与锁文件为准。');
  lines.push('');
  lines.push('## 语言与框架');
  lines.push('');
  if (facts.languages.length === 0) lines.push('- 未识别语言');
  else {
    lines.push(renderTable(
      ['语言', '文件数', '字节数'],
      facts.languages.slice(0, 30).map((l) => [l.lang, formatNumber(l.files), formatNumber(l.bytes)]),
    ));
  }
  lines.push('');
  lines.push('框架/工具线索：');
  lines.push('');
  lines.push(listLines(facts.frameworks));
  lines.push('');
  lines.push('## 包管理与锁文件');
  lines.push('');
  lines.push(listLines(facts.lockfiles.map((p) => codeSpan(p))));
  const managers = facts.lockfiles.length === 0
    ? []
    : [...new Set(facts.lockfiles.map((p) => {
        const b = lowerBase(p);
        if (b === 'pnpm-lock.yaml') return 'pnpm';
        if (b === 'yarn.lock') return 'yarn';
        if (b === 'package-lock.json') return 'npm';
        if (b === 'cargo.lock') return 'Cargo';
        if (b === 'poetry.lock' || b === 'uv.lock') return b === 'poetry.lock' ? 'Poetry' : 'uv';
        if (b === 'composer.lock') return 'Composer';
        if (b === 'gemfile.lock') return 'Bundler';
        if (b === 'go.sum') return 'Go modules';
        return b;
      }))].sort(compareStrings);
  if (managers.length > 0) lines.push(`推断包管理工具：${managers.join('、')}`);
  lines.push('');
  lines.push('## 脚本');
  lines.push('');
  if (facts.scripts.length === 0) {
    lines.push('- 未发现脚本');
  } else {
    lines.push(renderTable(
      ['脚本', '命令', '来源'],
      facts.scripts.slice(0, 80).map((s) => [s.name, s.command, codeSpan(s.manifest)]),
    ));
  }
  lines.push('');
  lines.push('## 依赖清单（截断至最多 200 项）');
  lines.push('');
  if (facts.dependencies.length === 0) {
    lines.push('- 未发现依赖项');
  } else {
    lines.push(renderTable(
      ['依赖', '版本约束', '范围', '来源'],
      facts.dependencies.map((d) => [d.name, d.versionSpec, d.scope, codeSpan(d.manifest)]),
    ));
  }
  lines.push('');
  lines.push('## CI / 容器 / 构建线索');
  lines.push('');
  lines.push(listLines(facts.ci.map((p) => codeSpan(p))));
  return `${lines.join('\n')}\n`;
}

function renderStructure(facts) {
  const lines = [];
  lines.push('# 目录与模块地图');
  lines.push('');
  lines.push('## 顶层目录');
  lines.push('');
  if (facts.directories.length === 0) {
    lines.push('- 无子目录');
  } else {
    lines.push(renderTable(
      ['目录', '文件数', '字节数', '主要语言'],
      facts.directories.map((d) => [codeSpan(d.path), formatNumber(d.files), formatNumber(d.bytes), d.primaryLang]),
    ));
  }
  lines.push('');
  lines.push('## 模块依赖拓扑');
  lines.push('');
  lines.push('```mermaid');
  lines.push(renderArchitectureMermaid(facts.moduleGraph, facts));
  lines.push('```');
  if (facts.moduleGraph?.edges?.length > 0) {
    lines.push('');
    lines.push(renderTable(
      ['来源模块', '依赖模块', '引用数'],
      facts.moduleGraph.edges.slice(0, 30).map((e) => [codeSpan(e.from), codeSpan(e.to), formatNumber(e.weight)]),
    ));
  }
  lines.push('');
  lines.push('## 入口候选');
  lines.push('');
  lines.push(listLines(facts.entrypoints.map((p) => codeSpan(p))));
  lines.push('');
  lines.push('## 清单文件');
  lines.push('');
  lines.push(listLines(facts.manifests.map((m) => `${codeSpan(m.path)}（${m.kind}）`)));
  lines.push('');
  lines.push('## 测试落点');
  lines.push('');
  lines.push(`测试文件共 ${facts.tests.length} 个（最多展示 50 个）：`);
  lines.push('');
  lines.push(listLines(facts.tests.slice(0, 50).map((p) => codeSpan(p))));
  lines.push('');
  lines.push('## 文档文件');
  lines.push('');
  lines.push(listLines(facts.docs.slice(0, 50).map((p) => codeSpan(p))));
  lines.push('');
  lines.push('> 模块页（`modules/*.md`）与流程页（`flows/*.md`）在配置模型后按目录/入口线索生成（上限分别为 12 / 6 页）。');
  return `${lines.join('\n')}\n`;
}

function renderOnboarding(facts) {
  const lines = [];
  lines.push('# 入门与本地开发');
  lines.push('');
  lines.push('> 以下命令由清单/脚本/CI 线索静态推断，未执行任何命令；请结合 README 与实际环境核对。');
  lines.push('');
  lines.push('## 安装与运行');
  lines.push('');
  const cmds = [];
  const nodeManager = facts.lockfiles.some((p) => lowerBase(p) === 'pnpm-lock.yaml')
    ? 'pnpm'
    : facts.lockfiles.some((p) => lowerBase(p) === 'yarn.lock')
      ? 'yarn'
      : 'npm';
  if (facts.lockfiles.some((p) => lowerBase(p) === 'pnpm-lock.yaml')) cmds.push('pnpm install');
  else if (facts.lockfiles.some((p) => lowerBase(p) === 'package-lock.json')) cmds.push('npm ci');
  else if (facts.lockfiles.some((p) => lowerBase(p) === 'yarn.lock')) cmds.push('yarn install');
  else if (facts.manifests.some((m) => m.kind === 'node')) cmds.push('npm install');
  if (facts.manifests.some((m) => m.kind === 'cargo')) cmds.push('cargo build');
  if (facts.manifests.some((m) => m.kind === 'go')) cmds.push('go build ./...');
  if (facts.manifests.some((m) => m.kind === 'requirements')) cmds.push('pip install -r requirements.txt');
  for (const script of facts.scripts.slice(0, 40)) {
    if (script.name === 'test') cmds.push(nodeManager === 'npm' ? 'npm test' : `${nodeManager} test`);
    else if (script.name === 'start') cmds.push(nodeManager === 'npm' ? 'npm start' : `${nodeManager} start`);
    else if (script.name === 'build') cmds.push(nodeManager === 'npm' ? 'npm run build' : `${nodeManager} build`);
    else if (script.name === 'dev') cmds.push(nodeManager === 'npm' ? 'npm run dev' : `${nodeManager} dev`);
  }
  if (facts.ci.some((p) => lowerBase(p) === 'makefile')) cmds.push('make');
  if (facts.tests.length > 0 && facts.manifests.some((m) => m.kind === 'cargo')) cmds.push('cargo test');
  if (facts.tests.length > 0 && facts.manifests.some((m) => m.kind === 'go')) cmds.push('go test ./...');
  const uniqueCmds = [...new Set(cmds)].sort(compareStrings);
  lines.push(uniqueCmds.length === 0 ? '- 未从清单/脚本推断出常用命令' : listLines(uniqueCmds.map((c) => codeSpan(c))));
  lines.push('');
  lines.push('## 脚本清单');
  lines.push('');
  if (facts.scripts.length === 0) {
    lines.push('- 无脚本');
  } else {
    lines.push(renderTable(
      ['脚本', '命令', '来源'],
      facts.scripts.slice(0, 40).map((s) => [s.name, s.command, codeSpan(s.manifest)]),
    ));
  }
  lines.push('');
  lines.push('## 关键配置文件');
  lines.push('');
  const configFiles = [...new Set([
    ...facts.manifests.map((m) => m.path),
    ...facts.lockfiles,
    ...facts.ci,
  ])].sort(compareStrings).slice(0, 80);
  lines.push(listLines(configFiles.map((p) => codeSpan(p))));
  lines.push('');
  lines.push('> 配置文件内容不在本页展示，避免泄露凭据或本机信息。');
  return `${lines.join('\n')}\n`;
}

function renderFilesPage(snapshot, facts, maxPageBytes) {
  const lines = [];
  lines.push('# 文件索引');
  lines.push('');
  if (facts.truncated) lines.push('> 扫描达到预算上限，文件列表已截断。');
  if (snapshot.treeTruncated) lines.push('> 目录树达到条目上限，部分条目未纳入扫描。');
  lines.push('');
  const footer = '\n> 因页面大小预算，文件索引已截断。\n';
  let used = utf8Bytes(lines.join('\n'));
  const budget = Math.max(1024, (Number.isFinite(maxPageBytes) ? maxPageBytes : 131072) - 1024);
  let count = 0;
  for (const file of snapshot.files ?? []) {
    const skip = file.skipped ? `（未读取：${file.skipped}）` : '';
    const line = `- ${codeSpan(file.path)} — ${file.lang} · ${formatNumber(file.bytes)} B${skip}`;
    const add = utf8Bytes(line) + 1;
    if (used + add + utf8Bytes(footer) > budget) {
      lines.push('');
      lines.push(`> 因页面大小预算，文件索引已截断：仅列出前 ${count} / ${snapshot.files.length} 个文件。`);
      return `${lines.join('\n')}\n`;
    }
    lines.push(line);
    used += add;
    count += 1;
  }
  if (count === 0) lines.push('- 无纳入扫描的文件');
  return `${lines.join('\n')}\n`;
}

export function renderIndexPage(opts) {
  const projectName = typeof opts?.projectName === 'string' ? opts.projectName : '';
  const pages = Array.isArray(opts?.pages) ? opts.pages : [];
  const lines = [];
  lines.push(`# ${projectName ? `${projectName} ` : ''}仓库 Wiki`);
  lines.push('');
  lines.push('> 本 Wiki 由 repo-wiki 插件生成：事实层来自确定性静态扫描，叙述层来自可选模型归纳；请以源码为准。');
  lines.push('');
  const factsPages = pages.filter((p) => p.kind === 'fact');
  const narrativePages = pages.filter((p) => p.kind === 'narrative');
  if (factsPages.length > 0) {
    lines.push('## 事实层');
    lines.push('');
    for (const p of factsPages) lines.push(`- [${p.title}](${p.file}) — \`${p.file}\``);
    lines.push('');
  }
  lines.push('## 叙述层');
  lines.push('');
  if (narrativePages.length === 0) {
    lines.push('- 尚未配置模型或未生成叙述页（仅静态事实层）。');
  } else {
    for (const p of narrativePages) lines.push(`- [${p.title}](${p.file}) — \`${p.file}\``);
  }
  lines.push('');
  lines.push('## 生成说明');
  lines.push('');
  lines.push(`- 页面数量：${pages.length}（事实层 ${factsPages.length} / 叙述层 ${narrativePages.length}）`);
  lines.push('- 增量元数据与源文件指纹记录在 `manifest.json`。');
  return `${lines.join('\n')}\n`;
}

/**
 * 渲染静态事实层页面（不含时间戳，same input same output）。
 * @param {{ snapshot: object, facts: object, factsDigest: string, projectName?: string, maxPageBytes?: number, maxModulePages?: number, maxFlowPages?: number }} opts
 */
export function renderFactPages(opts) {
  const { snapshot, facts } = opts;
  const factsDigest = typeof opts.factsDigest === 'string' ? opts.factsDigest : computeFactsDigest(facts);
  const projectName = typeof opts.projectName === 'string' ? opts.projectName : (facts.projectName ?? '');
  const maxPageBytes = Number.isFinite(opts.maxPageBytes) ? opts.maxPageBytes : 131072;
  const fileSetDigest = computeFileSetDigest(snapshot.files ?? []);
  const manifestPaths = facts.manifests.map((m) => m.path);
  const sourcesFor = (paths) => buildSourceRefs(snapshot, paths);

  const pageDefs = [
    {
      id: 'index',
      file: 'index.md',
      title: 'Wiki 导航',
      markdown: '', // filled after page list built
      sources: [],
      sourceSetDigest: null,
    },
    {
      id: 'overview',
      file: 'overview.md',
      title: '项目概览',
      markdown: renderOverview(facts),
      sources: sourcesFor([...manifestPaths, ...facts.entrypoints, ...(facts.docs.includes('README.md') ? ['README.md'] : [])]),
      sourceSetDigest: fileSetDigest,
    },
    {
      id: 'tech-stack',
      file: 'tech-stack.md',
      title: '技术栈',
      markdown: renderTechStack(facts),
      sources: sourcesFor([...manifestPaths, ...facts.lockfiles, ...facts.ci]),
      sourceSetDigest: fileSetDigest,
    },
    {
      id: 'structure',
      file: 'structure.md',
      title: '目录与模块地图',
      markdown: renderStructure(facts),
      sources: sourcesFor([...manifestPaths, ...facts.entrypoints, ...facts.tests.slice(0, 70)]),
      sourceSetDigest: fileSetDigest,
    },
    {
      id: 'onboarding',
      file: 'onboarding.md',
      title: '入门与本地开发',
      markdown: renderOnboarding(facts),
      sources: sourcesFor([...manifestPaths, ...facts.lockfiles, ...facts.ci]),
      sourceSetDigest: fileSetDigest,
    },
    {
      id: 'files',
      file: 'files.md',
      title: '文件索引',
      markdown: renderFilesPage(snapshot, facts, maxPageBytes),
      sources: [],
      sourceSetDigest: fileSetDigest,
    },
  ];

  const indexDef = pageDefs[0];
  indexDef.markdown = renderIndexPage({
    projectName,
    pages: pageDefs.map((p) => ({ id: p.id, file: p.file, title: p.title, kind: 'fact' })),
  });

  return pageDefs.map((p) => ({
    id: p.id,
    file: p.file,
    title: p.title,
    kind: 'fact',
    generatedBy: 'static',
    model: null,
    templateVersion: FACT_TEMPLATE_VERSION,
    markdown: p.id === 'index' ? p.markdown : truncateUtf8(p.markdown, maxPageBytes),
    sources: p.sources,
    sourceSetDigest: p.id === 'files' || p.id === 'overview' || p.id === 'tech-stack' || p.id === 'structure' || p.id === 'onboarding'
      ? p.sourceSetDigest
      : null,
    factsDigest,
  }));
}

export { manifestErrorSafe };
