/**
 * repo-wiki 静态模块依赖解析与确定性 Mermaid 架构图生成（纯函数、零外部依赖）。
 *
 * 职责：
 * - 在扫描期从 JS/TS、Cargo.toml、Python 源码中提取仓库内部相对依赖；
 * - 按逻辑模块（src/<mod>、crates/<crate>、apps/<app>、packages/<pkg>、lib/<mod> 或顶层目录）聚合有向依赖边；
 * - 确定性渲染分层 Mermaid flowchart 架构图（支持 subgraph 分组、边权重、安全转义与规模裁剪）；
 * - 当仓库无跨模块相对导入时，退化为确定性的仓库目录与入口拓扑图，保证任意仓库均能直观呈现结构。
 */
import { posix } from 'node:path';
import { compareStrings } from './util.mjs';

export const MAX_IMPORTS_PER_FILE = 40;
export const MAX_GRAPH_NODES = 24;
export const MAX_GRAPH_EDGES = 48;

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const LAYERED_ROOTS = new Set(['src', 'crates', 'packages', 'apps', 'lib', 'services', 'plugins', 'modules']);
const NON_ARCH_SOURCE_ROOTS = new Set(['test', 'tests', '__tests__', 'docs', 'examples', 'fixtures']);

function lowerBase(relPath) {
  const parts = relPath.split('/');
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function extLower(relPath) {
  const base = lowerBase(relPath);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx);
}

function normalizePosixRel(target) {
  const norm = posix.normalize(String(target ?? '').replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return null;
  }
  return norm.replace(/^\.\//, '');
}

/** 从单个源码文件提取仓库内部相对依赖路径（去重、排序、有上限）。 */
export function extractFileImports(relPath, text) {
  if (typeof relPath !== 'string' || typeof text !== 'string' || text === '') return [];
  const base = lowerBase(relPath);
  const ext = extLower(relPath);
  const dir = posix.dirname(relPath);
  const dirPrefix = dir === '.' ? '' : dir;
  const targets = new Set();

  const addRelative = (spec) => {
    if (targets.size >= MAX_IMPORTS_PER_FILE) return;
    if (typeof spec !== 'string') return;
    const cleaned = spec.trim().split(/[?#]/)[0] ?? '';
    if (!cleaned.startsWith('.')) return;
    const joined = dirPrefix ? posix.join(dirPrefix, cleaned) : cleaned;
    const norm = normalizePosixRel(joined);
    if (norm && norm !== relPath) targets.add(norm);
  };

  if (JS_TS_EXTS.has(ext)) {
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    const patterns = [
      /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]{0,240}?)\bfrom\s*['"]([^'"]+)['"]/g,
      /\bimport\s*['"]([^'"]+)['"]/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(stripped)) !== null) {
        addRelative(m[1]);
        if (targets.size >= MAX_IMPORTS_PER_FILE) break;
      }
      if (targets.size >= MAX_IMPORTS_PER_FILE) break;
    }
  } else if (base === 'cargo.toml') {
    const pathRe = /\bpath\s*=\s*"([^"]+)"/g;
    let m;
    while ((m = pathRe.exec(text)) !== null) {
      const raw = m[1].trim();
      const joined = dirPrefix ? posix.join(dirPrefix, raw) : raw;
      const norm = normalizePosixRel(joined);
      if (norm && norm !== dirPrefix) targets.add(norm);
      if (targets.size >= MAX_IMPORTS_PER_FILE) break;
    }
  } else if (ext === '.py') {
    const pyRe = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b/gm;
    let m;
    while ((m = pyRe.exec(text)) !== null) {
      const dots = m[1].length;
      const mod = m[2].replace(/\./g, '/');
      const ups = dots > 1 ? '../'.repeat(dots - 1) : './';
      addRelative(`${ups}${mod || '.'}`);
      if (targets.size >= MAX_IMPORTS_PER_FILE) break;
    }
  }

  return [...targets].sort(compareStrings);
}

/** 将仓库内相对路径映射为逻辑模块名与顶层分组。 */
export function moduleKeyOf(relPath) {
  const clean = normalizePosixRel(relPath);
  if (!clean) return null;
  const parts = clean.split('/');
  if (parts.length === 1) return { id: '(root)', group: '(root)' };
  const top = parts[0];
  if (LAYERED_ROOTS.has(top) && parts.length >= 2) {
    if (parts.length === 2 && /\.[A-Za-z0-9]{1,8}$/.test(parts[1])) {
      return { id: top, group: top };
    }
    return { id: `${top}/${parts[1]}`, group: top };
  }
  return { id: top, group: top };
}

/** 安全转义 Mermaid 标签文本，防止注入语法字符或 HTML。 */
export function sanitizeMermaidLabel(value, maxLen = 48) {
  const s = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["`<>\[\]{}|\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= maxLen) return s || 'module';
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * 从 ScanSnapshot 与已提取 facts 聚合确定性模块依赖图。
 * 返回 { nodes: Array<{id, group, files, primaryLang}>, edges: Array<{from, to, weight}>, truncated: boolean }
 */
export function buildModuleGraph(snapshot, facts) {
  const files = Array.isArray(snapshot?.files) ? snapshot.files : [];
  const importsMap = snapshot?.imports && typeof snapshot.imports === 'object' ? snapshot.imports : {};

  const modStats = new Map();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || file.skipped !== undefined) continue;
    const mod = moduleKeyOf(file.path);
    if (!mod) continue;
    let stat = modStats.get(mod.id);
    if (!stat) {
      stat = { id: mod.id, group: mod.group, files: 0, langs: new Map() };
      modStats.set(mod.id, stat);
    }
    stat.files += 1;
    const lang = file.lang || 'Other';
    stat.langs.set(lang, (stat.langs.get(lang) ?? 0) + (typeof file.bytes === 'number' ? file.bytes : 1));
  }

  const edgeWeights = new Map();
  const importPaths = Object.keys(importsMap).sort(compareStrings);
  for (const fromPath of importPaths) {
    const fromMod = moduleKeyOf(fromPath);
    if (!fromMod || NON_ARCH_SOURCE_ROOTS.has(fromMod.group.toLowerCase())) continue;
    const targets = importsMap[fromPath];
    if (!Array.isArray(targets)) continue;
    for (const toPath of targets) {
      const toMod = moduleKeyOf(toPath);
      if (!toMod || toMod.id === fromMod.id) continue;
      if (NON_ARCH_SOURCE_ROOTS.has(toMod.group.toLowerCase())) continue;
      if (!modStats.has(toMod.id) && toMod.id === '(root)') continue;
      const key = `${fromMod.id}\0${toMod.id}`;
      edgeWeights.set(key, (edgeWeights.get(key) ?? 0) + 1);
    }
  }

  const allEdges = [...edgeWeights.entries()]
    .map(([key, weight]) => {
      const [from, to] = key.split('\0');
      return { from, to, weight };
    })
    .sort((a, b) => b.weight - a.weight || compareStrings(a.from, b.from) || compareStrings(a.to, b.to));

  const degree = new Map();
  for (const edge of allEdges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + edge.weight);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + edge.weight);
  }

  const activeNodeIds = [...degree.keys()].sort((a, b) => {
    const da = degree.get(a) ?? 0;
    const db = degree.get(b) ?? 0;
    if (db !== da) return db - da;
    return compareStrings(a, b);
  });

  let truncated = false;
  const keptNodeSet = new Set(activeNodeIds.slice(0, MAX_GRAPH_NODES));
  if (activeNodeIds.length > MAX_GRAPH_NODES) truncated = true;

  let edges = allEdges.filter((e) => keptNodeSet.has(e.from) && keptNodeSet.has(e.to));
  if (edges.length > MAX_GRAPH_EDGES) {
    edges = edges.slice(0, MAX_GRAPH_EDGES);
    truncated = true;
  }

  const finalNodeIds = new Set();
  for (const e of edges) {
    finalNodeIds.add(e.from);
    finalNodeIds.add(e.to);
  }

  const nodes = [...finalNodeIds]
    .sort(compareStrings)
    .map((id) => {
      const stat = modStats.get(id);
      const primaryLang = stat
        ? ([...stat.langs.entries()].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))[0]?.[0] ?? 'Other')
        : 'Other';
      return {
        id,
        group: stat?.group ?? (id.includes('/') ? id.split('/')[0] : id),
        files: stat?.files ?? 0,
        primaryLang,
      };
    });

  if (nodes.length === 0 && Array.isArray(facts?.directories) && facts.directories.length > 0) {
    const dirs = facts.directories.slice(0, MAX_GRAPH_NODES);
    if (facts.directories.length > MAX_GRAPH_NODES) truncated = true;
    for (const d of dirs) {
      nodes.push({
        id: d.path,
        group: d.path,
        files: d.files ?? 0,
        primaryLang: d.primaryLang ?? 'Other',
      });
    }
  }

  return { nodes, edges, truncated };
}

/**
 * 将模块依赖图渲染为确定性 Mermaid flowchart 代码（不含围栏）。
 */
export function renderArchitectureMermaid(graph, facts) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const projectLabel = sanitizeMermaidLabel(facts?.projectName || 'Repository', 36);

  if (edges.length > 0 && nodes.length > 0) {
    const lines = ['flowchart TB'];
    const idMap = new Map();
    nodes.forEach((n, idx) => idMap.set(n.id, `m${idx}`));

    const byGroup = new Map();
    for (const n of nodes) {
      const list = byGroup.get(n.group) ?? [];
      list.push(n);
      byGroup.set(n.group, list);
    }
    const groupNames = [...byGroup.keys()].sort(compareStrings);
    let sgIdx = 0;
    for (const group of groupNames) {
      const groupNodes = byGroup.get(group);
      if (groupNodes.length >= 2) {
        const sgId = `g${sgIdx}`;
        sgIdx += 1;
        lines.push(`  subgraph ${sgId}["${sanitizeMermaidLabel(group, 32)}"]`);
        for (const n of groupNodes) {
          const shortName = n.id.startsWith(`${group}/`) ? n.id.slice(group.length + 1) : n.id;
          const label = n.files > 0
            ? `${sanitizeMermaidLabel(shortName, 32)} (${n.files})`
            : sanitizeMermaidLabel(shortName, 32);
          lines.push(`    ${idMap.get(n.id)}["${label}"]`);
        }
        lines.push('  end');
      } else {
        const n = groupNodes[0];
        const label = n.files > 0
          ? `${sanitizeMermaidLabel(n.id, 36)} (${n.files})`
          : sanitizeMermaidLabel(n.id, 36);
        lines.push(`  ${idMap.get(n.id)}["${label}"]`);
      }
    }

    for (const e of edges) {
      const fromId = idMap.get(e.from);
      const toId = idMap.get(e.to);
      if (!fromId || !toId) continue;
      if (e.weight > 1) {
        lines.push(`  ${fromId} -->|${e.weight}| ${toId}`);
      } else {
        lines.push(`  ${fromId} --> ${toId}`);
      }
    }
    return lines.join('\n');
  }

  const dirs = Array.isArray(facts?.directories) ? facts.directories.slice(0, 16) : [];
  const entries = Array.isArray(facts?.entrypoints) ? facts.entrypoints.slice(0, 8) : [];
  const lines = ['flowchart TB', `  root["${projectLabel}"]`];
  if (dirs.length === 0 && entries.length === 0) {
    lines.push('  empty["暂无子目录或模块依赖线索"]');
    lines.push('  root --> empty');
    return lines.join('\n');
  }
  dirs.forEach((d, idx) => {
    const label = `${sanitizeMermaidLabel(d.path, 32)} (${d.files} · ${sanitizeMermaidLabel(d.primaryLang, 16)})`;
    lines.push(`  d${idx}["${label}"]`);
    lines.push(`  root --> d${idx}`);
  });
  if (entries.length > 0) {
    lines.push('  subgraph entrypoints["入口候选"]');
    entries.forEach((ep, idx) => {
      lines.push(`    e${idx}(["${sanitizeMermaidLabel(ep, 36)}"])`);
    });
    lines.push('  end');
    lines.push('  root -.-> entrypoints');
  }
  return lines.join('\n');
}
