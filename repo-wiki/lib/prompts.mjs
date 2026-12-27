/**
 * repo-wiki 叙述层提示词与上下文装配（受字节预算约束、纯函数可测）。
 */
import { truncateUtf8 } from './util.mjs';

export const PROMPT_VERSION = 2;
export const NARRATIVE_TEMPLATE_VERSION = 1;

const MERMAID_GUIDELINES = [
  '图表规范（Mermaid）：',
  '- 架构、模块、流程类页面必须至少输出 1 个 ```mermaid 代码块，直观展示模块分层、依赖方向或调用链路。',
  '- 架构/组件拓扑优先使用 `flowchart TB`（配合 `subgraph` 分层）或 `flowchart LR`；调用/事件链路优先使用 `sequenceDiagram`。',
  '- Mermaid 节点 ID 仅使用 ASCII 字母数字下划线（如 `web`、`daemon`），所有中文或含符号的标签用双引号包裹（如 `daemon["Daemon 守护进程"]`）；禁止在 Mermaid 中嵌入 HTML 标签（如 `<br/>`）或未闭合引号。',
  '- 图中的模块名与依赖关系必须严格来自事实摘要与源码摘录，不得编造不存在的组件或调用边。',
].join('\n');

export const SYSTEM_PROMPT = [
  '你是代码仓库文档整理助手，为仓库 Wiki 撰写中文叙述页面。',
  '必须遵守：',
  '1. 只依据提供的事实摘要与源码摘录作答；不确定或未提供的内容明确写“未知/未提供”，不得编造依赖、命令、路径或行为。',
  '2. 只输出 Markdown 正文（标题、段落、列表、表格、代码块、mermaid 图表），不要输出 HTML 标签或脚本。',
  '3. 引用源码时使用源码摘录中给出的相对路径（可带行号范围），不要编造绝对路径或本机路径。',
  '4. 不输出任何密钥、token、环境变量值或其他敏感信息；如摘录中出现脱敏占位符，保持原样不要推测原文。',
  '5. 关键事实（依赖版本、脚本命令、目录结构、静态模块依赖边）以事实摘要为准；不要修改或扩展事实清单。',
  MERMAID_GUIDELINES,
].join('\n');

export const REPOWIKI_SYSTEM_PROMPT = [
  '你是代码仓库文档整理助手，为 RepoWiki 撰写中文知识主题页面。',
  '必须遵守：',
  '1. 只依据提供的事实摘要、页面说明与源码摘录作答；不确定或未提供的内容明确写“未知/未提供”，不得编造依赖、命令、路径或行为。',
  '2. 只输出 Markdown 正文：从与页面标题一致的一级标题开始；不要输出 <cite> 引用块和“## 目录”章节（由系统自动注入），不要输出 HTML 标签或脚本。',
  '3. 用清晰的 ## / ### 章节组织内容；除纯术语/清单页外，必须输出至少 1 个规范的 ```mermaid 代码块直观表达结构、依赖或调用时序。',
  '4. 引用源码统一使用 Markdown 链接：[相对路径:起始行-结束行](file://相对路径#L起始行-L结束行)，行号取自下方源码摘录左侧显示的行号；不要编造绝对路径或本机路径。在每个主要小节末尾用“**章节来源**”列出该节引用，例如：',
  '   **章节来源**',
  '   - [src/index.ts:1-12](file://src/index.ts#L1-L12)',
  '5. 不输出任何密钥、token、环境变量值或其他敏感信息；如摘录中出现脱敏占位符，保持原样不要推测原文。',
  '6. 关键事实（依赖版本、脚本命令、目录结构、静态模块依赖边）以事实摘要为准；不要修改或扩展事实清单。',
  MERMAID_GUIDELINES,
].join('\n');

function codeFence(text) {
  const s = String(text);
  const matches = s.match(/`{3,}/g) ?? [];
  let longest = 0;
  for (const m of matches) longest = Math.max(longest, m.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${s}\n${fence}`;
}

function numberedCodeFence(text) {
  const lines = String(text ?? '').split('\n');
  const numbered = lines.map((line, i) => `${i + 1}: ${line}`).join('\n');
  const matches = numbered.match(/`{3,}/g) ?? [];
  let longest = 0;
  for (const m of matches) longest = Math.max(longest, m.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${numbered}\n${fence}`;
}

export function buildFactsSummary(facts) {
  const lines = [];
  lines.push(`项目：${facts.projectName || '（未命名仓库）'}`);
  lines.push(`规模：${facts.totals.files} 个可读/纳入文件，${facts.totals.bytes} 字节，${facts.totals.languages} 种语言，${facts.totals.directories} 个顶层目录`);
  if (facts.truncated) lines.push('注意：扫描因预算截断，以下事实不完整。');
  lines.push('');
  lines.push('语言分布（按字节倒序，最多 8 项）：');
  for (const l of facts.languages.slice(0, 8)) lines.push(`- ${l.lang}: ${l.files} 文件 / ${l.bytes} 字节`);
  lines.push('');
  lines.push(`框架/工具线索：${facts.frameworks.length ? facts.frameworks.join('、') : '无'}`);
  lines.push('');
  lines.push('清单文件：');
  if (facts.manifests.length === 0) lines.push('- 无');
  for (const m of facts.manifests.slice(0, 10)) {
    lines.push(`- ${m.path}（${m.kind}${m.name ? `，name=${m.name}` : ''}${m.version ? `，version=${m.version}` : ''}）`);
  }
  lines.push('');
  lines.push('脚本（最多 20 项）：');
  if (facts.scripts.length === 0) lines.push('- 无');
  for (const s of facts.scripts.slice(0, 20)) lines.push(`- ${s.name}: ${s.command}`);
  lines.push('');
  lines.push('依赖（最多 30 项，name@spec [scope]）：');
  if (facts.dependencies.length === 0) lines.push('- 无');
  for (const d of facts.dependencies.slice(0, 30)) lines.push(`- ${d.name}@${d.versionSpec} [${d.scope}]`);
  lines.push('');
  lines.push('入口候选：');
  if (facts.entrypoints.length === 0) lines.push('- 无');
  for (const p of facts.entrypoints.slice(0, 15)) lines.push(`- ${p}`);
  lines.push('');
  lines.push('顶层目录（最多 15 项）：');
  if (facts.directories.length === 0) lines.push('- 无');
  for (const d of facts.directories.slice(0, 15)) lines.push(`- ${d.path}: ${d.files} 文件，主要语言 ${d.primaryLang}`);
  const graphEdges = Array.isArray(facts.moduleGraph?.edges) ? facts.moduleGraph.edges : [];
  if (graphEdges.length > 0) {
    lines.push('');
    lines.push('静态解析的模块间依赖关系（from -> to，最多 30 条，供绘制架构图依据）：');
    for (const e of graphEdges.slice(0, 30)) {
      lines.push(`- ${e.from} -> ${e.to}（${e.weight} 次引用）`);
    }
  }
  lines.push('');
  lines.push(`测试文件：共 ${facts.tests.length} 个（示例：${facts.tests.slice(0, 5).join('、') || '无'}）`);
  lines.push(`文档文件：共 ${facts.docs.length} 个（示例：${facts.docs.slice(0, 5).join('、') || '无'}）`);
  lines.push(`CI/容器线索：${facts.ci.slice(0, 10).join('、') || '无'}`);
  return lines.join('\n');
}

function pageInstruction(page) {
  if (page.repoWiki === true) {
    const desc = typeof page.description === 'string' && page.description !== '' && page.description !== page.id
      ? `主题说明：${page.description}\n`
      : '';
    return `${desc}请撰写《${page.title}》主题页面：基于事实摘要与源码摘录说明该主题的职责、关键实现、交互关系与注意事项，使用清晰的 ## 章节组织内容，并包含至少 1 张规范的 Mermaid 图（架构/模块结构用 flowchart TB + subgraph，核心调用/事件链路用 sequenceDiagram）直观呈现逻辑。`;
  }
  if (page.id === 'architecture') {
    return '请撰写《架构总览》：说明项目定位、主要模块与职责边界、模块间依赖方向与数据流、关键入口与运行形态、可观察到的设计取舍与潜在风险。必须在文中输出 1 张「系统分层与模块依赖架构图」（```mermaid flowchart TB 配合 subgraph，严格依据静态模块依赖关系与源码）以及 1 张「核心运行/数据流图」（```mermaid flowchart LR 或 sequenceDiagram）。';
  }
  if (page.kind === 'narrative' && page.id.startsWith('module:')) {
    return `请撰写${page.title}页面：概述模块职责与边界、关键文件/入口与对外接口、依赖关系、测试落点与维护注意事项。必须输出至少 1 张 \`\`\`mermaid 架构/依赖图（flowchart TB 或 LR）直观展示该模块内部组件与上下游依赖。`;
  }
  if (page.kind === 'narrative' && page.id.startsWith('flow:')) {
    return `请撰写${page.title}页面：按步骤描述触发入口、调用链路（引用源码相对路径）、涉及模块与数据、异常与边界处理。必须输出至少 1 张 \`\`\`mermaid 时序图（sequenceDiagram）或流程图（flowchart TD）直观呈现完整调用链路。`;
  }
  if (page.id === 'glossary') {
    return '请撰写《术语表》：列出项目领域术语、缩写与关键概念在本项目中的含义，按主题分组，可引用相关源码/文档路径。';
  }
  return `请撰写《${page.title}》页面，基于事实摘要与源码摘录说明其职责、关键路径与注意事项，并按需附 \`\`\`mermaid 结构图或流程图。`;
}

/**
 * 装配叙述页提示词：事实摘要 + 受预算源码摘录，整体（含 system）按 maxBytes 截断。
 * RepoWiki 模式下源码摘录附带行号并指示 RepoWiki 引用格式。
 */
export function buildNarrativePrompt({ page, facts, factsDigest, excerpts, maxBytes }) {
  const repoWiki = page?.repoWiki === true;
  const system = repoWiki ? REPOWIKI_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const budget = Number.isFinite(maxBytes) ? Math.max(1024, maxBytes) : 131072;
  const headerLines = [
    `# 页面：${page.title}`,
    `页面文件：${page.file}`,
    `事实摘要指纹：${factsDigest}`,
  ];
  if (repoWiki && typeof page.description === 'string' && page.description !== '') {
    headerLines.push(`主题说明：${page.description}`);
  }
  headerLines.push('', pageInstruction(page), '', '## 事实摘要', buildFactsSummary(facts), '', '## 源码摘录');
  const header = headerLines.join('\n');
  const footer = repoWiki
    ? [
        '',
        '## 输出要求',
        `- 输出中文 Markdown 正文，从一级标题 \`# ${page.title}\` 开始。`,
        '- 不要输出 <cite> 引用块和“## 目录”章节（系统会自动注入）。',
        '- 必须包含至少 1 张规范的 ```mermaid 图（架构/依赖用 flowchart TB + subgraph，调用/事件流用 sequenceDiagram），节点 ID 用 ASCII，中文标签用双引号包裹。',
        '- 使用 ## 章节组织内容；引用源码使用 [相对路径:起-止](file://相对路径#L起-L止)，行号取自源码摘录左侧行号。',
        '- 每个主要小节末尾附 **章节来源** 列表，列出该节引用的源码链接。',
        '- 不要输出敏感信息；不要编造事实摘要之外的内容。',
      ].join('\n')
    : [
        '',
        '## 输出要求',
        '- 输出中文 Markdown 正文，从一级标题开始。',
        '- 除术语表外，必须包含至少 1 张规范的 ```mermaid 架构图/流程图/时序图，节点 ID 用 ASCII，中文标签用双引号包裹，不编造不存在的模块。',
        '- 引用源码使用上方摘录中的相对路径（必要时标行号），不要引用未提供的文件。',
        '- 不要输出敏感信息；不要编造事实摘要之外的内容。',
      ].join('\n');
  const systemBytes = Buffer.byteLength(system, 'utf8');
  const promptBudget = Math.max(512, budget - systemBytes);
  const fixedBytes = Buffer.byteLength(header, 'utf8') + Buffer.byteLength(footer, 'utf8');
  if (fixedBytes >= promptBudget) {
    const prompt = truncateUtf8(`${header}\n${footer}`, promptBudget);
    return { system, prompt };
  }
  let remaining = promptBudget - fixedBytes;
  const parts = [header];
  for (const ex of excerpts ?? []) {
    if (remaining <= 64) {
      parts.push('\n> 源码摘录因输入预算已截断。');
      break;
    }
    const heading = `\n### ${ex.path}${ex.truncated ? '（摘录截断）' : ''}\n`;
    const headingBytes = Buffer.byteLength(heading, 'utf8');
    if (headingBytes + 16 > remaining) {
      parts.push('\n> 源码摘录因预算已截断。');
      break;
    }
    remaining -= headingBytes;
    const contentBudget = Math.min(ex.text ? Buffer.byteLength(ex.text, 'utf8') : 0, remaining - 8, 8192);
    const bodyBudget = Math.max(0, contentBudget);
    let body = truncateUtf8(ex.text ?? '', bodyBudget);
    if (Buffer.byteLength(body, 'utf8') < Buffer.byteLength(ex.text ?? '', 'utf8')) {
      body += '\n（摘录已截断）';
    }
    const block = `${heading}${repoWiki ? numberedCodeFence(body) : codeFence(body)}\n`;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (blockBytes > remaining) {
      parts.push('\n> 源码摘录因预算已截断。');
      break;
    }
    parts.push(block);
    remaining -= blockBytes;
  }
  parts.push(footer);
  const prompt = truncateUtf8(parts.join(''), promptBudget);
  return { system, prompt };
}
