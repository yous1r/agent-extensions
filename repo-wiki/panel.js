/**
 * repo-wiki · 仓库 Wiki 卡片面板（Workbench 插件 API v2 / SolidJS，自包含零外部依赖）。
 *
 * 关键契约：
 * - 只使用 window.workbench（solid 最小运行时子集 / h / api / apiBlob / usePanelVisible）；
 * - 按当前 tab 的 (hostId, projectPath) 绑定项目，切换项目丢弃旧请求（序号校验），
 *   面板隐藏或卸载立即停止作业轮询与内容加载；
 * - 只读浏览 + 预览控制：生成/增量/全量重建（按钮触发，模型调用前确认）、取消、刷新、
 *   当前 Wiki / 暂存预览切换、应用写入（冲突确认覆盖）、放弃预览、覆盖手改页重新生成；
 * - 安全 Markdown 渲染：不使用 innerHTML，所有内容以文本节点/受控元素构建，链接协议白名单，
 *   源码路径引用可点击展开片段（经 /api/file?hostId=）；
 * - 操作按钮全部纯 SVG 图标 + title / aria-label。
 */
const wb = window.workbench;
if (!wb || wb.pluginApiVersion !== 2) {
  throw new Error('repo-wiki 面板需要 Workbench Plugin API v2');
}

const { createSignal, createEffect, onSettled } = wb.solid;
const h = wb.h;
const PLUGIN_ID = 'repo-wiki';
const API_BASE = `/api/plugins/${PLUGIN_ID}/projects`;
const POLL_MS = 800;
const SOURCE_CHECK_MS = 30_000;
const PANEL_STYLE_ID = 'repo-wiki-panel-styles';
const TEST_HOOK =
  typeof window !== 'undefined' &&
  window.__repoWikiTestHook !== null &&
  typeof window.__repoWikiTestHook === 'object'
    ? window.__repoWikiTestHook
    : null;

const DEFAULT_CONFIG_UI = {
  model: '',
  thinkingLevel: '',
  outputDir: '.qoder/repowiki/zh',
  autoUpdate: false,
  maxModelPagesPerRun: 24,
  pageTimeoutMs: 90000,
  maxInputBytesPerPage: 131072,
  maxPageBytes: 131072,
  scanMaxFiles: 5000,
};

const PANEL_CSS = `
.repo-wiki-panel{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg-elev-2,#1f1f22);color:var(--text-strong,#f2f2f2);font:13px/1.55 var(--sans,system-ui,sans-serif);border-radius:var(--radius,8px);overflow:hidden}
.repo-wiki-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-bottom:1px solid var(--border,#3a3a3e);background:var(--bg-panel-head,var(--bg-elev-2,#1f1f22));flex-wrap:wrap}
.repo-wiki-title-row{display:flex;align-items:center;gap:8px;min-width:0}
.repo-wiki-title{font-weight:600;white-space:nowrap}
.repo-wiki-badge{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--border,#3a3a3e);color:var(--text-dim,#a0a0a8);white-space:nowrap}
.repo-wiki-badge.fresh{color:var(--ok,#4cc38a);border-color:var(--ok-border,#2d6b4d);background:var(--ok-bg,#16271f)}
.repo-wiki-badge.stale{color:var(--warn,#e0b341);border-color:var(--warn-border,#6b5a2d);background:var(--warn-bg,#2a2517)}
.repo-wiki-badge.error{color:var(--err,#ef6b6b);border-color:var(--err-border,#6b2d2d);background:var(--err-bg,#2a1717)}
.repo-wiki-badge.preview{color:var(--accent,#6aa6ff);border-color:var(--accent-border,#2d4a6b);background:var(--accent-soft,#17202a)}
.repo-wiki-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.repo-wiki-body{display:flex;flex:1;min-height:0}
.repo-wiki-sidebar{width:220px;min-width:150px;max-width:45%;display:flex;flex-direction:column;border-right:1px solid var(--border,#3a3a3e);background:var(--bg-elev,#1a1a1d);min-height:0}
.repo-wiki-search-wrap{padding:6px}
.repo-wiki-search{width:100%;box-sizing:border-box;background:var(--bg-input,#141416);color:var(--text-strong,#f2f2f2);border:1px solid var(--border,#3a3a3e);border-radius:var(--radius-sm,6px);padding:4px 6px;font:inherit}
.repo-wiki-nav{flex:1;overflow:auto;padding:2px 4px 8px;min-height:0}
.repo-wiki-nav-item{display:flex;align-items:center;gap:6px;width:100%;text-align:left;background:transparent;border:1px solid transparent;color:var(--text,#e4e4e8);border-radius:var(--radius-sm,6px);padding:4px 6px;cursor:pointer;font:inherit}
.repo-wiki-nav-item:hover{background:var(--bg-hover,#26262b)}
.repo-wiki-nav-item.selected{background:var(--bg-active,#2c2c33);border-color:var(--border-strong,#4a4a50);color:var(--text-strong,#fff)}
.repo-wiki-nav-item.nav-depth-0{padding-left:6px}
.repo-wiki-nav-item.nav-depth-1{padding-left:18px}
.repo-wiki-nav-item.nav-depth-2{padding-left:30px}
.repo-wiki-nav-item.nav-depth-3{padding-left:42px}
.repo-wiki-nav-item.nav-depth-4{padding-left:54px}
.repo-wiki-nav-item.nav-depth-5{padding-left:66px}
.repo-wiki-article blockquote.repo-wiki-cite{background:var(--bg-elev,#1a1a1d);border-left:3px solid var(--accent-border,#2d4a6b);padding:4px 10px;border-radius:var(--radius-sm,6px)}
.repo-wiki-article blockquote.repo-wiki-cite p{margin:0.25em 0}
.repo-wiki-article blockquote.repo-wiki-cite ul{margin:0.2em 0}
.repo-wiki-article a.repo-wiki-source-link{cursor:pointer}
.repo-wiki-nav-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.repo-wiki-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--text-faint,#6a6a72)}
.repo-wiki-dot.fresh{background:var(--ok,#4cc38a)}
.repo-wiki-dot.stale,.repo-wiki-dot.user-modified,.repo-wiki-dot.missing-file{background:var(--warn,#e0b341)}
.repo-wiki-dot.failed,.repo-wiki-dot.error{background:var(--err,#ef6b6b)}
.repo-wiki-dot.preview-action-create,.repo-wiki-dot.preview-action-update{background:var(--accent,#6aa6ff)}
.repo-wiki-dot.model-disabled{background:var(--text-faint,#6a6a72)}
.repo-wiki-dot.unknown{background:var(--text-faint,#6a6a72)}
.repo-wiki-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column}
.repo-wiki-main-head{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border-soft,#2e2e32);flex-wrap:wrap}
.repo-wiki-page-title{font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.repo-wiki-view-toggle{display:flex;gap:2px;align-items:center}
.repo-wiki-article{flex:1;overflow:auto;padding:10px 14px;min-height:0;word-break:break-word}
.repo-wiki-article h1,.repo-wiki-article h2,.repo-wiki-article h3,.repo-wiki-article h4,.repo-wiki-article h5,.repo-wiki-article h6{margin:0.8em 0 0.4em;line-height:1.3}
.repo-wiki-article h1{font-size:1.35em}
.repo-wiki-article h2{font-size:1.18em;border-bottom:1px solid var(--border-soft,#2e2e32);padding-bottom:3px}
.repo-wiki-article h3{font-size:1.05em}
.repo-wiki-article p{margin:0.5em 0;white-space:pre-wrap}
.repo-wiki-article ul,.repo-wiki-article ol{margin:0.4em 0;padding-left:1.4em}
.repo-wiki-article li{margin:0.15em 0}
.repo-wiki-article code{font-family:var(--mono,ui-monospace,monospace);background:var(--bg-code,#17171a);border:1px solid var(--border-soft,#2e2e32);border-radius:4px;padding:0 3px;font-size:0.92em}
.repo-wiki-article pre{background:var(--bg-code,#17171a);border:1px solid var(--border,#3a3a3e);border-radius:var(--radius-sm,6px);padding:8px 10px;overflow:auto;margin:0.6em 0}
.repo-wiki-article pre code{border:0;background:transparent;padding:0}
.repo-wiki-article table{border-collapse:collapse;margin:0.6em 0;max-width:100%;display:block;overflow:auto}
.repo-wiki-article th,.repo-wiki-article td{border:1px solid var(--border,#3a3a3e);padding:3px 6px;text-align:left;vertical-align:top}
.repo-wiki-article th{background:var(--bg-elev,#1a1a1d)}
.repo-wiki-article blockquote{margin:0.5em 0;padding:2px 10px;border-left:3px solid var(--border-strong,#4a4a50);color:var(--text-dim,#a0a0a8)}
.repo-wiki-article a{color:var(--accent,#6aa6ff);text-decoration:none}
.repo-wiki-article a:hover{text-decoration:underline}
.repo-wiki-source-ref{cursor:pointer;color:var(--accent,#6aa6ff)}
.repo-wiki-source-ref:hover{text-decoration:underline}
.repo-wiki-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border-radius:var(--radius-sm,6px);border:1px solid transparent;background:transparent;color:var(--text-dim,#a0a0a8);cursor:pointer}
.repo-wiki-icon-btn:hover:not(:disabled){background:var(--bg-hover,#26262b);color:var(--text-strong,#fff)}
.repo-wiki-icon-btn.active{background:var(--accent-soft,#17202a);color:var(--accent,#6aa6ff);border-color:var(--accent-border,#2d4a6b)}
.repo-wiki-icon-btn:disabled{opacity:0.45;cursor:not-allowed}
.repo-wiki-notices{display:flex;flex-direction:column;gap:0}
.repo-wiki-banner{display:flex;align-items:center;gap:8px;padding:5px 10px;border-bottom:1px solid var(--border-soft,#2e2e32);font-size:12px;flex-wrap:wrap}
.repo-wiki-banner.error{color:var(--err,#ef6b6b);background:var(--err-bg,#2a1717)}
.repo-wiki-banner.warn{color:var(--warn,#e0b341);background:var(--warn-bg,#2a2517)}
.repo-wiki-banner.info{color:var(--text-dim,#a0a0a8);background:var(--bg-elev,#1a1a1d)}
.repo-wiki-banner.preview{color:var(--accent,#6aa6ff);background:var(--accent-soft,#17202a)}
.repo-wiki-banner-text{flex:1;min-width:120px}
.repo-wiki-empty{padding:18px;color:var(--text-dim,#a0a0a8)}
.repo-wiki-source-view{border:1px solid var(--border,#3a3a3e);border-radius:var(--radius-sm,6px);margin:0 0 8px;background:var(--bg-code,#17171a)}
.repo-wiki-source-head{display:flex;align-items:center;gap:6px;padding:4px 6px;border-bottom:1px solid var(--border-soft,#2e2e32);font-size:12px}
.repo-wiki-source-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono,monospace)}
.repo-wiki-source-body{margin:0;padding:8px 10px;overflow:auto;max-height:260px;font-family:var(--mono,monospace);font-size:12px;white-space:pre}
.repo-wiki-confirm-overlay{position:absolute;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;padding:12px;z-index:10}
.repo-wiki-confirm{background:var(--bg-elev-3,#242428);border:1px solid var(--border-strong,#4a4a50);border-radius:var(--radius,8px);box-shadow:var(--shadow-md,0 8px 24px rgba(0,0,0,.4));max-width:440px;width:100%;padding:12px 14px;max-height:90%;overflow:auto}
.repo-wiki-confirm-title{font-weight:600;margin-bottom:6px}
.repo-wiki-confirm-lines{margin:0 0 10px;padding-left:1.1em;color:var(--text,#e4e4e8)}
.repo-wiki-confirm-actions{display:flex;justify-content:flex-end;gap:4px}
.repo-wiki-diagram{border:1px solid var(--border,#3a3a3e);border-radius:var(--radius-sm,6px);margin:0.75em 0;background:var(--bg-elev,#1a1a1d);overflow:hidden}
.repo-wiki-diagram-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--border-soft,#2e2e32);background:var(--bg-panel-head,var(--bg-elev-2,#1f1f22));font-size:12px}
.repo-wiki-diagram-label{display:inline-flex;align-items:center;gap:6px;color:var(--text-dim,#a0a0a8);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.repo-wiki-diagram-zoom{font-size:11px;color:var(--text-faint,#8a8a94);font-family:var(--mono,ui-monospace,monospace)}
.repo-wiki-diagram-viewport{overflow:auto;padding:12px;max-height:560px;background:var(--bg-elev,#0d0d0f)}
.repo-wiki-diagram-canvas{display:inline-block;transform-origin:0 0;min-width:100%}
.repo-wiki-diagram-canvas svg{display:block;max-width:none;height:auto;margin:0 auto;background:transparent}
.repo-wiki-diagram-canvas.fit{display:block;width:100%;min-width:0}
.repo-wiki-diagram-canvas.fit svg{width:100%;max-width:100%;height:auto}
.repo-wiki-diagram-status{padding:18px 12px;text-align:center;color:var(--text-dim,#a0a0a8);font-size:12px}
.repo-wiki-diagram-error{padding:6px 10px;border-bottom:1px solid var(--border-soft,#2e2e32);color:var(--warn,#e0b341);background:var(--warn-bg,#2a2517);font-size:12px}
.repo-wiki-diagram pre.repo-wiki-code-block{margin:0;border:0;border-radius:0}
.repo-wiki-narrow .repo-wiki-sidebar{width:170px}
@media (max-width:640px){.repo-wiki-sidebar{width:150px;min-width:110px}.repo-wiki-article{padding:8px}}
`;

function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (typeof document.getElementById === 'function' && document.getElementById(PANEL_STYLE_ID)) return;
  if (typeof document.createElement !== 'function' || !document.head || typeof document.head.appendChild !== 'function') {
    return;
  }
  try {
    const style = document.createElement('style');
    style.id = PANEL_STYLE_ID;
    style.textContent = PANEL_CSS;
    document.head.appendChild(style);
  } catch {
    // 样式注入失败不影响功能
  }
}

/* ------------------------------- 安全 Markdown 渲染 ------------------------------- */

const SOURCE_EXT_RE = /(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|html|vue|svelte|rs|go|py|java|kt|rb|php|toml|yaml|yml|sh|sql|proto)$/i;

function looksLikeSourceRef(raw) {
  const s = String(raw ?? '').trim();
  if (s === '' || s.length > 260 || /\s/.test(s) || s.includes('://')) return false;
  const cleaned = s.replace(/:\d+(?:-\d+)?$/, '');
  if (cleaned.startsWith('/') || cleaned.includes('..') || /^[A-Za-z]:/.test(cleaned)) return false;
  if (cleaned.startsWith('//')) return false;
  return /^(?:[\w.@-]+\/)*[\w.@-]+\.[a-z0-9]+$/i.test(cleaned) && SOURCE_EXT_RE.test(cleaned);
}

function sourceRefPath(raw) {
  return String(raw ?? '').trim().replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '');
}

function sourceRange(raw) {
  const match = /^L?(\d+)(?:-L?(\d+))?$/i.exec(raw ?? '');
  if (!match) return {};
  return { startLine: Number(match[1]), endLine: Number(match[2] ?? match[1]) };
}

function headingAnchor(text) {
  return String(text).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-');
}

function classifyLink(raw) {
  const url = String(raw ?? '').trim();
  if (url === '' || /[\x00-\x1f\x7f]/.test(url)) return { kind: 'unsafe' };
  if (url.startsWith('#')) {
    try {
      const anchor = decodeURIComponent(url.slice(1));
      if (anchor) return { kind: 'anchor', anchor };
    } catch {
      // Malformed percent escape.
    }
    return { kind: 'unsafe' };
  }
  if (/^file:\/\//i.test(url)) {
    const rest = url.replace(/^file:\/\//i, '');
    const hashIdx = rest.indexOf('#');
    const rawFile = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const anchor = hashIdx >= 0 ? rest.slice(hashIdx + 1) : '';
    let decoded;
    try {
      decoded = decodeURIComponent(rawFile);
    } catch {
      decoded = rawFile;
    }
    if (decoded === '' || decoded.startsWith('/') || decoded.startsWith('\\') || decoded.includes('..') || /^[A-Za-z]:/.test(decoded)) {
      return { kind: 'unsafe' };
    }
    return { kind: 'source', file: decoded, hash: anchor };
  }
  if (/^(?:javascript|data|vbscript|blob):/i.test(url)) return { kind: 'unsafe' };
  if (url.startsWith('//')) return { kind: 'unsafe' };
  if (/^https?:\/\//i.test(url)) return { kind: 'external', href: url };
  if (/^mailto:/i.test(url)) return { kind: 'external', href: url };
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return { kind: 'unsafe' };
  if (url.startsWith('/') || url.includes('..') || url.startsWith('\\')) return { kind: 'unsafe' };
  const hashIdx = url.indexOf('#');
  const file = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  if (file === '') return { kind: 'unsafe' };
  return { kind: 'internal', href: '#', file };
}

function parseInline(text, opts) {
  const src = String(text ?? '');
  const out = [];
  const re = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`+[^`\n]*?`+|\[[^\]\n]+\]\([^)\n]*\))/g;
  let last = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    if (match.index > last) out.push(src.slice(last, match.index));
    const tok = match[0];
    if (tok.startsWith('**')) {
      out.push(h('strong', {}, tok.slice(2, -2)));
    } else if (tok.startsWith('*')) {
      out.push(h('em', {}, tok.slice(1, -1)));
    } else if (tok.startsWith('`')) {
      const content = tok.replace(/^`+/, '').replace(/`+$/, '');
      if (looksLikeSourceRef(content) && typeof opts.onSourceRef === 'function') {
        const clean = sourceRefPath(content);
        out.push(
          h(
            'code',
            {
              class: 'repo-wiki-source-ref',
              role: 'button',
              tabindex: 0,
              title: `查看源码片段：${clean}`,
              'aria-label': `查看源码片段：${clean}`,
              onClick: (event) => {
                event?.preventDefault?.();
                opts.onSourceRef(content);
              },
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') {
                  event?.preventDefault?.();
                  opts.onSourceRef(content);
                }
              },
            },
            content,
          ),
        );
      } else {
        out.push(h('code', { class: 'repo-wiki-inline-code' }, content));
      }
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]*)\)$/.exec(tok);
      if (linkMatch) {
        const label = linkMatch[1];
        const cls = classifyLink(linkMatch[2]);
        if (cls.kind === 'external') {
          out.push(
            h(
              'a',
              { href: cls.href, target: '_blank', rel: 'noopener noreferrer', class: 'repo-wiki-link' },
              label,
            ),
          );
        } else if (cls.kind === 'internal') {
          out.push(
            h(
              'a',
              {
                href: '#',
                class: 'repo-wiki-link',
                title: `打开 Wiki 页面：${cls.file}`,
                onClick: (event) => {
                  event?.preventDefault?.();
                  opts.onWikiLink?.(cls.file);
                },
              },
              label,
            ),
          );
        } else if (cls.kind === 'anchor') {
          out.push(h('a', {
            href: '#' + encodeURIComponent(cls.anchor),
            class: 'repo-wiki-link',
            onClick: (event) => {
              event?.preventDefault?.();
              const article = event?.currentTarget?.closest?.('.repo-wiki-article');
              const target = Array.from(article?.querySelectorAll('[data-wiki-anchor]') ?? [])
                .find((node) => node.getAttribute('data-wiki-anchor') === cls.anchor);
              target?.scrollIntoView?.({ block: 'start' });
            },
          }, label));
        } else if (cls.kind === 'source') {
          out.push(
            h(
              'a',
              {
                href: '#',
                class: 'repo-wiki-source-link',
                title: `查看源码片段：${cls.file}${cls.hash ? ` #${cls.hash}` : ''}`,
                onClick: (event) => {
                  event?.preventDefault?.();
                  opts.onSourceRef?.(cls.file, sourceRange(cls.hash));
                },
                onKeyDown: (event) => {
                  if (event?.key === 'Enter' || event?.key === ' ') {
                    event?.preventDefault?.();
                    opts.onSourceRef?.(cls.file, sourceRange(cls.hash));
                  }
                },
              },
              label,
            ),
          );
        } else {
          out.push(label);
        }
      } else {
        out.push(tok);
      }
    }
    last = match.index + tok.length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

function splitTableRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const s = String(line).trim();
  if (!s.includes('|') && !s.includes('-')) return false;
  const cells = splitTableRow(s);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/* ---------------------------- 离线 Mermaid 图表渲染 ---------------------------- */

const MERMAID_ASSET_BASE = `/api/plugin-assets/${PLUGIN_ID}/assets`;
const MERMAID_MAX_SOURCE_CHARS = 65536;
const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'marker', 'style', 'title', 'desc',
  'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'use',
]);
const ALLOWED_SVG_ATTR_RE = /^(?:id|class|style|viewbox|width|height|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|d|points|fill|fill-opacity|fill-rule|stroke|stroke-width|stroke-dasharray|stroke-dashoffset|stroke-linecap|stroke-linejoin|stroke-opacity|opacity|transform|font-family|font-size|font-weight|font-style|text-anchor|dominant-baseline|alignment-baseline|dx|dy|marker-start|marker-mid|marker-end|markerwidth|markerheight|markerunits|refx|refy|orient|preserveaspectratio|clip-path|mask|offset|stop-color|stop-opacity|gradientunits|gradienttransform|spreadmethod|xmlns|xmlns:xlink|role|aria-label|aria-roledescription|aria-hidden|data-[a-z0-9_-]+)$/i;

let mermaidRuntimePromise = null;
let mermaidRenderSeq = 0;

function classifyMermaidType(code) {
  const lines = String(code ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '' || line.startsWith('%%')) continue;
    if (/^(?:flowchart|graph)\b/i.test(line)) return '架构 / 流程图';
    if (/^sequenceDiagram\b/i.test(line)) return '时序图';
    if (/^classDiagram\b/i.test(line)) return '类图';
    if (/^stateDiagram\b/i.test(line)) return '状态图';
    if (/^erDiagram\b/i.test(line)) return 'ER 图';
    if (/^mindmap\b/i.test(line)) return '思维导图';
    if (/^gantt\b/i.test(line)) return '甘特图';
    if (/^pie\b/i.test(line)) return '占比图';
    if (/^gitGraph\b/i.test(line)) return 'Git 分支图';
    if (/^C4/i.test(line)) return 'C4 架构图';
    if (/^architecture-beta\b/i.test(line)) return '架构图';
    break;
  }
  return 'Mermaid 图表';
}

function detectMermaidTheme() {
  try {
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-elev-2').trim()
        || getComputedStyle(document.body).backgroundColor
        || '';
      const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(bg);
      if (rgb) {
        const lum = (Number(rgb[1]) * 299 + Number(rgb[2]) * 587 + Number(rgb[3]) * 114) / 1000;
        if (lum >= 140) return 'default';
      }
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(bg);
      if (hex) {
        const hval = hex[1].length === 3
          ? hex[1].split('').map((c) => c + c).join('')
          : hex[1];
        const r = parseInt(hval.slice(0, 2), 16);
        const g = parseInt(hval.slice(2, 4), 16);
        const b = parseInt(hval.slice(4, 6), 16);
        if ((r * 299 + g * 587 + b * 114) / 1000 >= 140) return 'default';
      }
    }
  } catch {
    // 主题探测失败默认暗色
  }
  return 'dark';
}

function buildMermaidConfig(theme) {
  const isDark = theme === 'dark';
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    theme: 'base',
    darkMode: isDark,
    flowchart: { useMaxWidth: false, htmlLabels: false },
    sequence: { useMaxWidth: false },
    themeVariables: isDark
      ? {
          darkMode: true,
          background: '#0d0d0f',
          primaryColor: '#1a2330',
          primaryTextColor: '#e5e5e7',
          primaryBorderColor: '#4a6b94',
          secondaryColor: '#151922',
          secondaryTextColor: '#e5e5e7',
          secondaryBorderColor: '#343b48',
          tertiaryColor: '#12151c',
          tertiaryTextColor: '#e5e5e7',
          tertiaryBorderColor: '#2c313c',
          mainBkg: '#1a2330',
          nodeBkg: '#1a2330',
          nodeBorder: '#4a6b94',
          nodeTextColor: '#e5e5e7',
          textColor: '#e5e5e7',
          titleColor: '#fafafa',
          lineColor: '#7c96b8',
          arrowheadColor: '#7c96b8',
          clusterBkg: '#12151c',
          clusterBorder: '#343b48',
          edgeLabelBackground: '#151922',
          labelBackground: '#151922',
          actorBkg: '#1a2330',
          actorBorder: '#4a6b94',
          actorTextColor: '#e5e5e7',
          signalColor: '#7c96b8',
          signalTextColor: '#e5e5e7',
          noteBkgColor: '#201a0c',
          noteBorderColor: '#493a15',
          noteTextColor: '#e5b553',
          fontFamily: '-apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", Roboto, sans-serif',
          fontSize: '13px',
        }
      : {
          darkMode: false,
          background: '#ffffff',
          primaryColor: '#eef4ff',
          primaryTextColor: '#1e2430',
          primaryBorderColor: '#6d93c9',
          secondaryColor: '#f5f7fb',
          secondaryTextColor: '#1e2430',
          secondaryBorderColor: '#c3cedf',
          tertiaryColor: '#f6f8fc',
          tertiaryTextColor: '#1e2430',
          tertiaryBorderColor: '#cbd5e1',
          mainBkg: '#eef4ff',
          nodeBkg: '#eef4ff',
          nodeBorder: '#6d93c9',
          nodeTextColor: '#1e2430',
          textColor: '#1e2430',
          titleColor: '#111827',
          lineColor: '#5a7394',
          arrowheadColor: '#5a7394',
          clusterBkg: '#f6f8fc',
          clusterBorder: '#cbd5e1',
          edgeLabelBackground: '#ffffff',
          labelBackground: '#ffffff',
          fontFamily: '-apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", Roboto, sans-serif',
          fontSize: '13px',
        },
  };
}

function configureMermaid(api) {
  if (!api || typeof api.initialize !== 'function') return;
  const theme = detectMermaidTheme();
  api.initialize(buildMermaidConfig(theme));
}

async function loadMermaidRuntime() {
  if (TEST_HOOK && TEST_HOOK.mermaid) {
    configureMermaid(TEST_HOOK.mermaid);
    return TEST_HOOK.mermaid;
  }
  if (typeof globalThis !== 'undefined' && globalThis.mermaid && typeof globalThis.mermaid.render === 'function') {
    configureMermaid(globalThis.mermaid);
    return globalThis.mermaid;
  }
  if (mermaidRuntimePromise) return mermaidRuntimePromise;
  mermaidRuntimePromise = (async () => {
    if (typeof wb.apiBlob !== 'function') {
      throw new Error('当前宿主不支持离线加载 Mermaid 资产');
    }
    const manifestBlob = await wb.apiBlob(`${MERMAID_ASSET_BASE}/mermaid.manifest.json`);
    const manifestText = await manifestBlob.text();
    const manifest = JSON.parse(manifestText);
    const chunks = Array.isArray(manifest?.chunks) ? manifest.chunks : [];
    if (chunks.length === 0) throw new Error('Mermaid 离线资产清单为空');
    const blobs = await Promise.all(
      chunks.map((name) => {
        if (typeof name !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(name)) {
          throw new Error(`非法 Mermaid 资产名：${String(name)}`);
        }
        return wb.apiBlob(`${MERMAID_ASSET_BASE}/${encodeURIComponent(name)}`);
      }),
    );
    const scriptBlob = new Blob(blobs, { type: 'text/javascript; charset=utf-8' });
    const blobUrl = URL.createObjectURL(scriptBlob);
    try {
      await new Promise((resolve, reject) => {
        if (typeof document === 'undefined' || !document.head) {
          reject(new Error('无可用 DOM 环境加载 Mermaid'));
          return;
        }
        const script = document.createElement('script');
        script.type = 'text/javascript';
        script.src = blobUrl;
        script.onload = () => {
          script.remove();
          resolve();
        };
        script.onerror = () => {
          script.remove();
          reject(new Error('Mermaid 离线脚本执行失败'));
        };
        document.head.appendChild(script);
      });
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    const api = globalThis.mermaid;
    if (!api || typeof api.render !== 'function') {
      throw new Error('Mermaid 运行时初始化失败');
    }
    configureMermaid(api);
    return api;
  })();
  try {
    return await mermaidRuntimePromise;
  } catch (err) {
    mermaidRuntimePromise = null;
    throw err;
  }
}

function sanitizeSvgCss(cssText) {
  return String(cssText ?? '')
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/url\s*\(\s*['"]?\s*(?:https?:|javascript:|data:)[^)]*\)/gi, '');
}

/** 零 innerHTML 安全解析与白名单克隆 SVG 节点，拒绝 script/foreignObject/事件属性/外链。 */
function sanitizeSvgMarkup(svgText, doc) {
  const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
  const ParserCtor = typeof DOMParser !== 'undefined' ? DOMParser : null;
  if (!targetDoc || !ParserCtor || typeof targetDoc.createElementNS !== 'function') {
    return null;
  }
  const parsed = new ParserCtor().parseFromString(String(svgText ?? ''), 'image/svg+xml');
  const root = parsed?.documentElement;
  if (!root || String(root.nodeName).toLowerCase() !== 'svg') return null;
  if (parsed.querySelector && parsed.querySelector('parsererror')) return null;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const cloneSafe = (node) => {
    if (node.nodeType === 3) {
      return targetDoc.createTextNode(node.nodeValue || '');
    }
    if (node.nodeType !== 1) return null;
    const tag = String(node.localName || node.nodeName).toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tag)) return null;
    const el = targetDoc.createElementNS(SVG_NS, node.localName || tag);
    if (node.attributes) {
      for (const attr of Array.from(node.attributes)) {
        const name = String(attr.name || '');
        const lower = name.toLowerCase();
        if (lower.startsWith('on')) continue;
        const val = String(attr.value || '');
        if (lower === 'href' || lower === 'xlink:href') {
          if (/^#[A-Za-z0-9_.:-]+$/.test(val.trim())) {
            el.setAttribute(name, val.trim());
          }
          continue;
        }
        if (!ALLOWED_SVG_ATTR_RE.test(lower)) continue;
        if (lower === 'style') {
          el.setAttribute('style', sanitizeSvgCss(val));
          continue;
        }
        if (/javascript:/i.test(val)) continue;
        el.setAttribute(name, val);
      }
    }
    if (tag === 'style') {
      el.textContent = sanitizeSvgCss(node.textContent || '');
      return el;
    }
    for (const child of Array.from(node.childNodes || [])) {
      const safeChild = cloneSafe(child);
      if (safeChild) el.appendChild(safeChild);
    }
    return el;
  };
  return cloneSafe(root);
}

function renderMermaidBlock(code, opts = {}) {
  const hh = opts.h ?? h;
  const source = String(code ?? '').trim();
  const label = classifyMermaidType(source);
  const [svgNode, setSvgNode] = createSignal(null);
  const [svgFallbackText, setSvgFallbackText] = createSignal('');
  const [renderError, setRenderError] = createSignal('');
  const [loading, setLoading] = createSignal(true);
  const [showSource, setShowSource] = createSignal(false);
  const [zoom, setZoom] = createSignal(1);
  const [fitWidth, setFitWidth] = createSignal(false);

  const clampZoom = (v) => Math.max(0.5, Math.min(2.5, Math.round(v * 100) / 100));

  onSettled(() => {
    let cancelled = false;
    if (source === '') {
      setLoading(false);
      setRenderError('Mermaid 图表内容为空');
      return () => { cancelled = true; };
    }
    if (source.length > MERMAID_MAX_SOURCE_CHARS) {
      setLoading(false);
      setRenderError('图表源码超过单图渲染上限，已切换源码视图');
      return () => { cancelled = true; };
    }
    (async () => {
      try {
        const api = await loadMermaidRuntime();
        if (cancelled) return;
        configureMermaid(api);
        mermaidRenderSeq += 1;
        const renderId = `repo-wiki-mmd-${mermaidRenderSeq}`;
        const res = await api.render(renderId, source);
        if (cancelled) return;
        const svgText = typeof res === 'string' ? res : (typeof res?.svg === 'string' ? res.svg : '');
        if (!svgText) throw new Error('Mermaid 未返回 SVG 内容');
        const safeNode = sanitizeSvgMarkup(svgText);
        if (safeNode) {
          setSvgNode(safeNode);
          const vb = String(safeNode.getAttribute?.('viewBox') || '').trim().split(/[\s,]+/).map(Number);
          const svgWidth = vb.length === 4 && Number.isFinite(vb[2]) ? vb[2] : Number(safeNode.getAttribute?.('width') || 0);
          if (svgWidth > 900) setFitWidth(true);
        } else if (typeof DOMParser === 'undefined') {
          // 无 DOMParser 的纯测试环境保留状态标记
          setSvgFallbackText(svgText);
        } else {
          throw new Error('SVG 安全净化失败');
        }
        setRenderError('');
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setRenderError(msg.slice(0, 160) || '渲染失败');
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  });

  return hh(
    'div',
    { class: 'repo-wiki-diagram', 'data-mermaid-block': 'true' },
    hh(
      'div',
      { class: 'repo-wiki-diagram-head' },
      hh(
        'span',
        { class: 'repo-wiki-diagram-label' },
        label,
        hh('span', { class: 'repo-wiki-diagram-zoom' }, () => (fitWidth() ? '适应' : `${Math.round(zoom() * 100)}%`)),
      ),
      hh(
        'span',
        { class: 'repo-wiki-actions' },
        iconButton({
          icon: 'zoomOut',
          title: '缩小图表',
          label: '缩小图表',
          onClick: () => {
            setFitWidth(false);
            setZoom((z) => clampZoom(z - 0.2));
          },
        }),
        iconButton({
          icon: 'zoomIn',
          title: '放大图表',
          label: '放大图表',
          onClick: () => {
            setFitWidth(false);
            setZoom((z) => clampZoom(z + 0.2));
          },
        }),
        iconButton({
          icon: 'fitWidth',
          title: '适应画布宽度',
          label: '适应画布宽度',
          active: false,
          onClick: () => setFitWidth((v) => !v),
        }),
        iconButton({
          icon: 'resetZoom',
          title: '重置缩放为 100%',
          label: '重置缩放',
          onClick: () => {
            setFitWidth(false);
            setZoom(1);
          },
        }),
        iconButton({
          icon: 'code',
          title: '切换 Mermaid 源码 / 图表视图',
          label: '切换源码视图',
          active: false,
          onClick: () => setShowSource((v) => !v),
        }),
        iconButton({
          icon: 'copy',
          title: '复制 Mermaid 源码',
          label: '复制图表源码',
          onClick: () => opts.onCopy?.(source),
        }),
      ),
    ),
    () => {
      if (showSource()) {
        return hh('pre', { class: 'repo-wiki-code-block', 'data-lang': 'mermaid' }, hh('code', {}, source));
      }
      if (loading()) {
        return hh('div', { class: 'repo-wiki-diagram-status' }, '正在渲染架构图…');
      }
      if (renderError()) {
        return hh(
          'div',
          { class: 'repo-wiki-diagram-fallback' },
          hh('div', { class: 'repo-wiki-diagram-error', role: 'status' }, `图表渲染失败（已降级显示源码）：${renderError()}`),
          hh('pre', { class: 'repo-wiki-code-block', 'data-lang': 'mermaid' }, hh('code', {}, source)),
        );
      }
      const node = svgNode();
      const isFit = fitWidth();
      const scale = zoom();
      if (node) {
        return hh(
          'div',
          { class: 'repo-wiki-diagram-viewport' },
          hh(
            'div',
            isFit
              ? { class: 'repo-wiki-diagram-canvas fit' }
              : { class: 'repo-wiki-diagram-canvas', style: `transform: scale(${scale}); width: ${Math.round(100 / Math.min(scale, 1))}%` },
            node,
          ),
        );
      }
      return hh(
        'div',
        { class: 'repo-wiki-diagram-viewport', 'data-mermaid-rendered': 'true' },
        hh('div', { class: 'repo-wiki-diagram-status' }, svgFallbackText() ? '图表已渲染' : '暂无图形'),
      );
    },
  );
}

function renderMarkdownSafe(markdown, opts = {}) {
  const hh = opts.h ?? h;
  const inlineOpts = {
    onWikiLink: opts.onWikiLink,
    onSourceRef: opts.onSourceRef,
  };
  const text = String(markdown ?? '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const lines = text.split('\n');
  const nodes = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '') {
      i += 1;
      continue;
    }
    // RepoWiki <cite> 引用块（受控渲染为引用区块，不创建原始 HTML 元素）
    if (trimmed === '<cite>') {
      const citeLines = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== '</cite>') {
        citeLines.push(lines[i].trim());
        i += 1;
      }
      if (i < lines.length) i += 1;
      const citeChildren = [];
      let bulletItems = [];
      const flushBullets = () => {
        if (bulletItems.length > 0) {
          citeChildren.push(hh('ul', { class: 'repo-wiki-cite-list' }, bulletItems.map((item) => hh('li', {}, parseInline(item, inlineOpts)))));
          bulletItems = [];
        }
      };
      for (const cl of citeLines) {
        if (cl.startsWith('- ')) {
          bulletItems.push(cl.slice(2));
        } else if (cl !== '') {
          flushBullets();
          citeChildren.push(hh('p', {}, parseInline(cl, inlineOpts)));
        }
      }
      flushBullets();
      nodes.push(hh('blockquote', { class: 'repo-wiki-cite' }, ...citeChildren));
      continue;
    }
    // 围栏代码块
    const fenceOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceOpen) {
      const marker = fenceOpen[1][0];
      const lang = fenceOpen[2].trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i].trim();
        if (candidate.startsWith(marker.repeat(3)) && candidate.replace(new RegExp(`^${marker === '`' ? '`' : '~'}+`), '').trim() === '') {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      if (lang.toLowerCase() === 'mermaid' && opts.renderMermaid === true) {
        nodes.push(renderMermaidBlock(codeLines.join('\n'), { h: hh, onCopy: opts.onCopy }));
      } else {
        nodes.push(
          hh('pre', { class: 'repo-wiki-code-block', ...(lang ? { 'data-lang': lang } : {}) },
            hh('code', {}, codeLines.join('\n'))),
        );
      }
      continue;
    }
    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(6, heading[1].length);
      nodes.push(hh(`h${level}`, { class: 'repo-wiki-heading', 'data-wiki-anchor': headingAnchor(heading[2]) }, parseInline(heading[2], inlineOpts)));
      i += 1;
      continue;
    }
    // 分割线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      nodes.push(hh('hr', {}));
      i += 1;
      continue;
    }
    // 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      nodes.push(
        hh(
          'table',
          { class: 'repo-wiki-table' },
          hh('thead', {}, hh('tr', {}, headers.map((cell) => hh('th', {}, parseInline(cell, inlineOpts))))),
          hh(
            'tbody',
            {},
            rows.map((row) => hh('tr', {}, row.map((cell) => hh('td', {}, parseInline(cell, inlineOpts))))),
          ),
        ),
      );
      continue;
    }
    // 引用块
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      nodes.push(hh('blockquote', {}, hh('p', {}, parseInline(quoteLines.join('\n'), inlineOpts))));
      continue;
    }
    // 列表（无序/有序，仅一层）
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
        i += 1;
      }
      nodes.push(
        hh(
          ordered ? 'ol' : 'ul',
          {},
          items.map((item) => hh('li', {}, parseInline(item, inlineOpts))),
        ),
      );
      continue;
    }
    // 段落：连续普通行
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (curTrim === '') break;
      if (/^(`{3,}|~{3,})/.test(curTrim)) break;
      if (/^#{1,6}\s+/.test(cur)) break;
      if (/^\s*([-*+]|\d+[.)])\s+/.test(cur)) break;
      if (/^>\s?/.test(curTrim)) break;
      if (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      nodes.push(hh('p', {}, parseInline(paraLines.join('\n'), inlineOpts)));
    } else {
      i += 1;
    }
  }
  return nodes;
}

/* --------------------------------- 卡片控制器 --------------------------------- */

function normalizeHostId(raw) {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : 'local';
}

function errMessageOf(err) {
  const raw =
    err && typeof err === 'object' && typeof err.message === 'string'
      ? err.message
      : typeof err === 'string'
        ? err
        : '请求失败';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 300) || '请求失败';
}

function clockUuid() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // ignore
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
}

function orderNavHierarchy(pages) {
  const hasHierarchy = pages.some((p) => p.parentId !== null && p.parentId !== undefined) ||
    pages.some((p) => Number.isInteger(p.depth) && p.depth > 0);
  if (!hasHierarchy) {
    return [...pages].sort((a, b) => pageRank(a.id, a.kind) - pageRank(b.id, b.kind) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  }
  const byId = new Map(pages.map((p) => [p.id, p]));
  const childrenMap = new Map();
  const roots = [];
  for (const p of pages) {
    if (p.parentId && byId.has(p.parentId) && p.parentId !== p.id) {
      const list = childrenMap.get(p.parentId) ?? [];
      list.push(p);
      childrenMap.set(p.parentId, list);
    } else {
      roots.push(p);
    }
  }
  const cmp = (a, b) => {
    const ao = Number.isFinite(a.order) ? a.order : null;
    const bo = Number.isFinite(b.order) ? b.order : null;
    if (ao !== null && bo !== null && ao !== bo) return ao - bo;
    if (ao !== null && bo === null) return -1;
    if (ao === null && bo !== null) return 1;
    return 0;
  };
  const out = [];
  const seen = new Set();
  const visit = (p, depth) => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    out.push({ ...p, navDepth: depth });
    const kids = [...(childrenMap.get(p.id) ?? [])].sort(cmp);
    for (const k of kids) visit(k, depth + 1);
  };
  roots.sort(cmp);
  for (const r of roots) visit(r, 0);
  for (const p of pages) if (!seen.has(p.id)) visit(p, 0);
  return out;
}

function pageRank(id, kind) {
  const fixed = ['index', 'overview', 'tech-stack', 'structure', 'onboarding', 'files', 'architecture'];
  const idx = fixed.indexOf(id);
  if (idx >= 0) return idx;
  if (kind === 'narrative' && id.startsWith('module:')) return 20;
  if (kind === 'narrative' && id.startsWith('flow:')) return 21;
  if (id === 'glossary') return 22;
  return 30;
}

function statusTextOf(status) {
  if (!status) return '检测中';
  if (status.configError) return '配置有误';
  if (status.imported === true && status.manifestStatus === 'missing') return '待建立基线';
  if (status.freshness === 'not-generated') return '未生成';
  if (status.freshness === 'unknown') return '判断不可用';
  if (status.freshness === 'fresh') return '最新';
  if (status.freshness === 'stale') {
    return status.stalePages && status.stalePages.length > 0 ? `${status.stalePages.length} 页过期` : '有过期页';
  }
  return '检测中';
}

function pageStatusLabel(status) {
  switch (status) {
    case 'fresh': return '最新';
    case 'stale': return '过期';
    case 'user-modified': return '已手改';
    case 'missing-file': return '文件缺失';
    case 'model-disabled': return '仅静态（未启用模型）';
    case 'unknown': return '判断不可用';
    default: return '';
  }
}

function actionLabel(action) {
  switch (action) {
    case 'create': return '新增';
    case 'update': return '更新';
    case 'unchanged': return '未变';
    case 'skip-user-modified': return '跳过（手改/同名文件）';
    case 'failed': return '失败';
    case 'deferred': return '延后';
    case 'model-disabled': return '仅静态';
    default: return action || '';
  }
}

function previewSummaryText(preview) {
  if (!preview) return '';
  const result = preview.result || {};
  const summary = result.summary || {};
  const pages = Array.isArray(result.pages) ? result.pages : [];
  const counts = {
    create: summary.create ?? pages.filter((p) => p.action === 'create').length,
    update: summary.update ?? pages.filter((p) => p.action === 'update').length,
    unchanged: summary.unchanged ?? pages.filter((p) => p.action === 'unchanged').length,
    skip: summary.skipUserModified ?? pages.filter((p) => p.action === 'skip-user-modified').length,
    failed: summary.failed ?? pages.filter((p) => p.action === 'failed').length,
    deferred: summary.deferred ?? pages.filter((p) => p.action === 'deferred').length,
    delete: summary.delete ?? 0,
  };
  const parts = [
    `新增 ${counts.create}`,
    `更新 ${counts.update}`,
    `未变 ${counts.unchanged}`,
    `跳过 ${counts.skip}`,
  ];
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`);
  if (counts.deferred > 0) parts.push(`延后 ${counts.deferred}`);
  if (counts.delete > 0) parts.push(`将删除 ${counts.delete}`);
  return `预览待应用：${parts.join(' · ')}`;
}

function countOccurrences(text, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (q === '' || typeof text !== 'string' || text === '') return 0;
  const hay = text.toLowerCase();
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = hay.indexOf(q, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + q.length;
  }
  return count;
}

function createPanelController(props, panelVisibleAccessor) {
  ensureStyles();
  const panelVisible = typeof panelVisibleAccessor === 'function' ? panelVisibleAccessor : () => true;
  const [docVisible, setDocVisible] = createSignal(
    typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [status, setStatus] = createSignal(null);
  const [statusLoading, setStatusLoading] = createSignal(false);
  const [statusError, setStatusError] = createSignal('');
  const [jobs, setJobs] = createSignal([]);
  const [pluginConfig, setPluginConfig] = createSignal({ ...DEFAULT_CONFIG_UI });
  const [activeJobId, setActiveJobId] = createSignal(null);
  const [activeJob, setActiveJob] = createSignal(null);
  const [previewJob, setPreviewJob] = createSignal(null);
  const [jobError, setJobError] = createSignal('');
  const [lastApplyResult, setLastApplyResult] = createSignal(null);
  const [selectedPageId, setSelectedPageId] = createSignal('index');
  const [viewMode, setViewMode] = createSignal('current');
  const [currentContent, setCurrentContent] = createSignal(null);
  const [previewContent, setPreviewContent] = createSignal(null);
  const [searchQuery, setSearchQuery] = createSignal('');
  const [sourceView, setSourceView] = createSignal(null);
  const [confirmModal, setConfirmModal] = createSignal(null);
  const [toast, setToast] = createSignal('');
  const [submitting, setSubmitting] = createSignal(false);

  let disposed = false;
  let contextGen = 0;
  let statusSeq = 0;
  let jobsSeq = 0;
  let contentSeq = 0;
  let sourceSeq = 0;
  let toastTimer = null;
  let docListener = null;
  let contentCache = {};
  let previewCache = {};
  let jobsSynced = false;
  let autoAttemptKey = null;
  let previousProjectKey = null;
  const terminalHandled = new Set();

  const win = typeof window !== 'undefined' ? window : globalThis;
  function setWinTimeout(fn, ms) {
    const fnTimer = typeof win.setTimeout === 'function' ? win.setTimeout : setTimeout;
    const id = fnTimer(fn, ms);
    if (id && typeof id.unref === 'function') id.unref();
    return id;
  }
  function clearWinTimeout(id) {
    if (id === null || id === undefined) return;
    const fnClear = typeof win.clearTimeout === 'function' ? win.clearTimeout : clearTimeout;
    try {
      fnClear(id);
    } catch {
      // ignore
    }
  }
  function setWinInterval(fn, ms) {
    const fnTimer = typeof win.setInterval === 'function' ? win.setInterval : setInterval;
    const id = fnTimer(fn, ms);
    if (id && typeof id.unref === 'function') id.unref();
    return id;
  }
  function clearWinInterval(id) {
    if (id === null || id === undefined) return;
    const fnClear = typeof win.clearInterval === 'function' ? win.clearInterval : clearInterval;
    try {
      fnClear(id);
    } catch {
      // ignore
    }
  }

  function showToast(text) {
    setToast(String(text ?? ''));
    if (toastTimer !== null) clearWinTimeout(toastTimer);
    toastTimer = setWinTimeout(() => {
      toastTimer = null;
      setToast('');
    }, 2600);
  }

  function currentContext() {
    const tab = props?.tab || {};
    const hostId = normalizeHostId(tab.hostId);
    const projectPath = typeof tab.projectPath === 'string' ? tab.projectPath : '';
    return { hostId, projectPath, key: `${hostId}\u0000${projectPath}` };
  }

  function isVisible() {
    return panelVisible() === true && docVisible() === true;
  }

  function packProjectQuery(ctx, extra) {
    const params = new URLSearchParams();
    params.set('hostId', ctx.hostId);
    params.set('projectPath', ctx.projectPath);
    if (extra) for (const [k, v] of Object.entries(extra)) params.set(k, String(v));
    return params.toString();
  }

  function resetForContext() {
    statusSeq += 1;
    jobsSeq += 1;
    contentSeq += 1;
    sourceSeq += 1;
    setStatus(null);
    setStatusLoading(false);
    setStatusError('');
    setJobs([]);
    setPreviewJob(null);
    setActiveJobId(null);
    setActiveJob(null);
    setJobError('');
    setSubmitting(false);
    setLastApplyResult(null);
    setSelectedPageId('index');
    setViewMode('current');
    setCurrentContent(null);
    setPreviewContent(null);
    contentCache = {};
    previewCache = {};
    jobsSynced = false;
    setSearchQuery('');
    setSourceView(null);
    setConfirmModal(null);
    terminalHandled.clear();
  }

  async function loadConfig(gen) {
    try {
      const res = await wb.api(`/api/plugins/${PLUGIN_ID}/config`);
      if (disposed || gen !== contextGen || !res || typeof res !== 'object') return;
      const values = res.values && typeof res.values === 'object' ? res.values : {};
      setPluginConfig({ ...DEFAULT_CONFIG_UI, ...values });
      void maybeAutoUpdate(gen, currentContext());
    } catch {
      // 配置读取失败保留默认值；状态查询仍会给出配置摘要
    }
  }

  function lastPreviewFromJobs(list) {
    const candidates = (Array.isArray(list) ? list : []).filter(
      (j) => j && j.op === 'generate' && j.stagedAvailable === true,
    );
    if (candidates.length === 0) return null;
    return candidates[0];
  }

  async function refreshJobs(gen, ctx) {
    const seq = ++jobsSeq;
    jobsSynced = false;
    try {
      const res = await wb.api(`${API_BASE}/jobs?${packProjectQuery(ctx, { limit: 20 })}`);
      if (disposed || gen !== contextGen || seq !== jobsSeq) return;
      const list = Array.isArray(res?.jobs) ? res.jobs : [];
      setJobs(list);
      const active = list.find((j) => j && (j.status === 'queued' || j.status === 'running'));
      if (active) {
        setActiveJobId(active.jobId);
      }
      const latestPreview = lastPreviewFromJobs(list);
      if (latestPreview === null) {
        jobsSynced = true;
        // 预览可能已消费/丢弃/清理：仅在当前预览 job 不在列表或 stagedAvailable=false 时清空
        const current = previewJob();
        if (current !== null) {
          const still = list.find((j) => j.jobId === current.jobId);
          if (still === undefined || still.stagedAvailable !== true) setPreviewJob(null);
        }
        void maybeAutoUpdate(gen, ctx);
        return;
      }
      try {
        const detail = await wb.api(`${API_BASE}/jobs/${encodeURIComponent(latestPreview.jobId)}`);
        if (disposed || gen !== contextGen || seq !== jobsSeq) return;
        if (detail && detail.staged && detail.staged.available) setPreviewJob(detail);
        else setPreviewJob(null);
        jobsSynced = true;
      } catch {
        // 列表已有暂存预览，详情加载失败时仍阻止自动提交新作业。
      }
      void maybeAutoUpdate(gen, ctx);
    } catch (err) {
      if (disposed || gen !== contextGen || seq !== jobsSeq) return;
      setJobError(errMessageOf(err));
    }
  }

  function navPagesAll() {
    const st = status();
    const preview = previewJob();
    const stagedFiles = new Set(
      preview && preview.staged && Array.isArray(preview.staged.files)
        ? preview.staged.files.map((f) => f.path)
        : [],
    );
    const previewResultPages = new Map(
      (preview?.result?.pages || [])
        .filter((p) => p && p.id && p.kind !== 'artifact' && p.file !== 'meta/repowiki-metadata.json')
        .map((p) => [p.id, p]),
    );
    const map = new Map();
    const statusPages = Array.isArray(st?.pages) ? st.pages : [];
    for (const page of statusPages) {
      if (!page || !page.id || page.kind === 'artifact' || page.file === 'meta/repowiki-metadata.json') continue;
      const prev = previewResultPages.get(page.id);
      const previewAvailable = prev && stagedFiles.has(prev.file) && (prev.action === 'create' || prev.action === 'update');
      map.set(page.id, {
        id: page.id,
        file: page.file,
        title: page.title || page.file,
        kind: page.kind || 'fact',
        generatedBy: page.generatedBy,
        model: page.model,
        status: page.status,
        path: page.path,
        updatedAt: page.updatedAt,
        description: page.description ?? '',
        parentId: page.parentId ?? prev?.parentId ?? null,
        depth: Number.isInteger(page.depth) ? page.depth : (Number.isInteger(prev?.depth) ? prev.depth : 0),
        order: Number.isInteger(page.order) ? page.order : (Number.isInteger(prev?.order) ? prev.order : null),
        previewAvailable: Boolean(previewAvailable),
        previewFile: previewAvailable ? prev.file : null,
        previewAction: prev?.action,
        isPreviewOnly: false,
      });
    }
    for (const prev of previewResultPages.values()) {
      if (map.has(prev.id)) continue;
      if ((prev.action !== 'create' && prev.action !== 'update') || !stagedFiles.has(prev.file)) continue;
      map.set(prev.id, {
        id: prev.id,
        file: prev.file,
        title: prev.title || prev.file,
        kind: prev.kind || 'narrative',
        generatedBy: prev.generatedBy,
        model: prev.model,
        status: null,
        path: null,
        updatedAt: null,
        description: prev.description ?? '',
        parentId: prev.parentId ?? null,
        depth: Number.isInteger(prev.depth) ? prev.depth : 0,
        order: Number.isInteger(prev.order) ? prev.order : null,
        previewAvailable: true,
        previewAction: prev.action,
        isPreviewOnly: true,
      });
    }
    const pages = [...map.values()];
    return orderNavHierarchy(pages);
  }

  function navPages() {
    const all = navPagesAll();
    const q = searchQuery().trim().toLowerCase();
    if (q === '') return all;
    const preview = previewJob();
    return all.filter((page) => {
      if (`${page.title} ${page.id} ${page.file}`.toLowerCase().includes(q)) return true;
      if (typeof contentCache[page.file] === 'string' && contentCache[page.file].toLowerCase().includes(q)) return true;
      const previewKey = preview && `${preview.jobId}:${page.previewFile ?? page.file}`;
      if (previewKey && typeof previewCache[previewKey] === 'string') {
        if (previewCache[previewKey].toLowerCase().includes(q)) return true;
      }
      return false;
    });
  }

  function selectedNavEntry() {
    const pages = navPagesAll();
    const id = selectedPageId();
    const found = pages.find((p) => p.id === id);
    if (found !== undefined) return found;
    const preferred = pages.find((p) => p.id === 'index') ?? pages.find((p) => p.id === 'overview') ?? pages[0] ?? null;
    return preferred;
  }

  function selectPage(id) {
    setSelectedPageId(id);
    closeSourceRef();
  }

  function onWikiLink(file) {
    const all = navPagesAll();
    const clean = String(file ?? '').replace(/^\.?\//, '');
    const hit = all.find((p) => p.file === clean || p.file.endsWith(`/${clean}`));
    if (hit) {
      selectPage(hit.id);
      return;
    }
    showToast(`未找到页面：${clean}`);
  }

  function effectiveViewModeForPage(page) {
    if (!page) return 'current';
    const preview = previewJob();
    if (viewMode() === 'preview' && preview && page.previewAvailable) return 'preview';
    return 'current';
  }

  /* -------- 内容加载 effect -------- */
  createEffect(
    () => {
      const ctx = currentContext();
      const page = selectedNavEntry();
      const preview = previewJob();
      const mode = effectiveViewModeForPage(page);
      return {
        gen: contextGen,
        hostId: ctx.hostId,
        projectPath: ctx.projectPath,
        pageId: page?.id ?? null,
        file: (mode === 'preview' ? page?.previewFile ?? page?.file : page?.file) ?? null,
        path: page?.path ?? null,
        mode,
        previewJobId: preview?.jobId ?? null,
        visible: isVisible(),
      };
    },
    (deps) => {
      contentSeq += 1;
      const seq = contentSeq;
      if (disposed || deps.gen !== contextGen) return;
      if (deps.file === null) {
        setCurrentContent(null);
        setPreviewContent(null);
        return;
      }
      if (!deps.visible) {
        // 隐藏时暂停内容加载；保留已有内容供恢复时显示
        return;
      }
      if (deps.mode === 'preview') {
        if (deps.previewJobId === null) return;
        const cacheKey = `${deps.previewJobId}:${deps.file}`;
        if (typeof previewCache[cacheKey] === 'string') {
          setPreviewContent({
            file: deps.file,
            jobId: deps.previewJobId,
            text: previewCache[cacheKey],
            loading: false,
            error: '',
            truncated: false,
          });
          return;
        }
        setPreviewContent({ file: deps.file, jobId: deps.previewJobId, text: '', loading: true, error: '', truncated: false });
        const url = `${API_BASE}/jobs/${encodeURIComponent(deps.previewJobId)}/staged?path=${encodeURIComponent(deps.file)}`;
        Promise.resolve()
          .then(() => wb.apiBlob(url))
          .then((blob) => blob.text())
          .then((text) => {
            if (disposed || seq !== contentSeq || deps.gen !== contextGen) return;
            previewCache[cacheKey] = text;
            setPreviewContent({
              file: deps.file,
              jobId: deps.previewJobId,
              text,
              loading: false,
              error: '',
              truncated: false,
            });
          })
          .catch((err) => {
            if (disposed || seq !== contentSeq || deps.gen !== contextGen) return;
            setPreviewContent({
              file: deps.file,
              jobId: deps.previewJobId,
              text: '',
              loading: false,
              error: errMessageOf(err),
              truncated: false,
            });
          });
        return;
      }
      // 当前 Wiki 内容
      if (typeof contentCache[deps.file] === 'string') {
        setCurrentContent({ file: deps.file, text: contentCache[deps.file], loading: false, error: '', truncated: false });
        return;
      }
      if (deps.path === null) {
        setCurrentContent({ file: deps.file, text: '', loading: false, error: '', truncated: false });
        return;
      }
      setCurrentContent({ file: deps.file, text: '', loading: true, error: '', truncated: false });
      const url = `/api/file?path=${encodeURIComponent(deps.path)}&hostId=${encodeURIComponent(deps.hostId)}`;
      Promise.resolve()
        .then(() => wb.api(url))
        .then((res) => {
          if (disposed || seq !== contentSeq || deps.gen !== contextGen) return;
          const text = typeof res?.text === 'string' ? res.text : '';
          if (res?.binary === true) {
            setCurrentContent({ file: deps.file, text: '', loading: false, error: '二进制文件不支持预览', truncated: false });
            return;
          }
          contentCache[deps.file] = text;
          setCurrentContent({ file: deps.file, text, loading: false, error: '', truncated: res?.truncated === true });
        })
        .catch((err) => {
          if (disposed || seq !== contentSeq || deps.gen !== contextGen) return;
          setCurrentContent({ file: deps.file, text: '', loading: false, error: errMessageOf(err), truncated: false });
        });
    },
  );

  /* -------- 上下文与可见性 effect -------- */
  createEffect(
    () => {
      const ctx = currentContext();
      const visible = isVisible();
      return { key: `${ctx.key}\u0000${visible ? '1' : '0'}`, visible, ctx };
    },
    (deps) => {
      contextGen += 1;
      const gen = contextGen;
      if (disposed) return;
      if (previousProjectKey !== deps.ctx.key) autoAttemptKey = null;
      previousProjectKey = deps.ctx.key;
      resetForContext();
      if (!deps.visible || deps.ctx.projectPath === '') return;
      void loadConfig(gen);
      void refreshStatus(gen, deps.ctx);
      void refreshJobs(gen, deps.ctx);
    },
  );

  /* -------- 可见时定期检查源码改动 -------- */
  createEffect(
    () => ({ key: currentContext().key, visible: isVisible(), enabled: pluginConfig().autoUpdate === true }),
    ({ visible, enabled }) => {
      const ctx = currentContext();
      if (disposed || !visible || !enabled || !ctx.projectPath) return;
      const gen = contextGen;
      let checking = false;
      const timer = setWinInterval(async () => {
        if (disposed || gen !== contextGen || checking || statusLoading() || activeJobId() || submitting()) return;
        checking = true;
        jobsSynced = false;
        try {
          await refreshStatus(gen, ctx);
          if (!disposed && gen === contextGen) await refreshJobs(gen, ctx);
        } finally {
          checking = false;
        }
      }, SOURCE_CHECK_MS);
      return () => clearWinInterval(timer);
    },
  );

  /* -------- 活动作业轮询 effect -------- */
  createEffect(
    () => ({
      jobId: activeJobId(),
      visible: isVisible(),
      gen: contextGen,
    }),
    (deps) => {
      if (disposed || deps.jobId === null || !deps.visible) return;
      const gen = deps.gen;
      const jobId = deps.jobId;
      let timer = null;
      let polling = false;
      const ctx = currentContext();
      const pollOnce = async () => {
        if (disposed || gen !== contextGen || activeJobId() !== jobId || polling) return;
        polling = true;
        try {
          const snapshot = await wb.api(`${API_BASE}/jobs/${encodeURIComponent(jobId)}`);
          polling = false;
          if (disposed || gen !== contextGen || activeJobId() !== jobId) return;
          if (!snapshot || typeof snapshot !== 'object') return;
          setActiveJob(snapshot);
          if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(snapshot.status)) {
            const key = `${gen}:${jobId}`;
            if (terminalHandled.has(key)) return;
            terminalHandled.add(key);
            setActiveJobId(null);
            handleTerminalJob(snapshot, gen, ctx);
          }
        } catch {
          polling = false;
          // 轮询临时失败：保持活动状态，下一次继续；不盲目重发作业
        }
      };
      void pollOnce();
      timer = setWinInterval(() => void pollOnce(), POLL_MS);
      return () => {
        if (timer !== null) clearWinInterval(timer);
        timer = null;
      };
    },
  );

  function handleTerminalJob(snapshot, gen, ctx) {
    if (snapshot.op === 'apply') {
      const result = snapshot.result && typeof snapshot.result === 'object' ? snapshot.result : null;
      if (result !== null) setLastApplyResult(result);
      if (snapshot.status === 'failed') {
        setJobError(snapshot.error?.message || '应用失败');
      } else if (snapshot.status === 'cancelled' || snapshot.status === 'interrupted') {
        setJobError(snapshot.status === 'cancelled' ? '应用已取消' : '应用已中断');
      } else if (result !== null && result.consumed === true) {
        setJobError('');
        setPreviewJob(null);
        setPreviewContent(null);
        setViewMode('current');
        setLastApplyResult(null);
        showToast(`应用完成：写入 ${Array.isArray(result.applied) ? result.applied.length : 0} 页`);
      } else if (result !== null && ((result.conflicts && result.conflicts.length > 0) || (result.deletionConflicts && result.deletionConflicts.length > 0) || (result.failedPages && result.failedPages.length > 0) || (result.failedDeletes && result.failedDeletes.length > 0))) {
        setJobError('');
      } else {
        setJobError('');
      }
      void refreshStatus(gen, ctx);
      void refreshJobs(gen, ctx);
      return;
    }
    // generate
    if (snapshot.status === 'succeeded') {
      const stagedPaths = snapshot.staged && snapshot.staged.available && Array.isArray(snapshot.staged.files)
        ? snapshot.staged.files.map((f) => String(f.path || ''))
        : [];
      const stagedMarker = stagedPaths.some((p) => p === '_preview.json' || p.endsWith('.md') || p === 'meta/repowiki-metadata.json');
      const result = snapshot.result && typeof snapshot.result === 'object' ? snapshot.result : {};
      const summary = result.summary && typeof result.summary === 'object' ? result.summary : {};
      const manifestOnly = stagedPaths.includes('manifest.json') &&
        (result.manifestChanged === true || (summary.create ?? 0) > 0 || (summary.update ?? 0) > 0 || (summary.delete ?? 0) > 0);
      const staged = stagedMarker || manifestOnly;
      if (staged) {
        setPreviewJob(snapshot);
        setViewMode('preview');
        setJobError('');
        const changed = (snapshot.result?.pages || []).find((p) => (p.action === 'create' || p.action === 'update') && p.kind !== 'artifact');
        if (changed && changed.id) setSelectedPageId(changed.id);
      } else {
        setJobError('');
        const modelDisabledCount = Number(summary.modelDisabled ?? 0);
        const warnings = Array.isArray(result.warnings) ? result.warnings : [];
        if (warnings.includes('scan-truncated') || warnings.includes('scan-read-error')) {
          showToast('源码扫描未完成，本轮未生成更新预览');
        } else if (Number(summary.skipUserModified ?? 0) > 0) {
          showToast('已保留手改页面，本轮未生成更新预览');
        } else if (modelDisabledCount > 0) {
          showToast(`${modelDisabledCount} 个过期主题需配置叙述生成模型后才能更新，已保留旧页`);
        } else {
          showToast('已是最新，无需应用');
        }
      }
    } else if (snapshot.status === 'cancelled' || snapshot.status === 'interrupted') {
      setJobError(snapshot.status === 'cancelled' ? '生成已取消' : '生成已中断');
    } else {
      setJobError(snapshot.error?.message || '生成失败');
    }
    void refreshStatus(gen, ctx);
    void refreshJobs(gen, ctx);
  }

  async function refreshStatus(gen, ctx) {
    if (disposed || gen !== contextGen) return;
    const seq = ++statusSeq;
    setStatusLoading(true);
    setStatusError('');
    try {
      const res = await wb.api(`${API_BASE}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hostId: ctx.hostId,
          projectPath: ctx.projectPath,
          method: 'status',
          params: {},
        }),
      });
      if (disposed || gen !== contextGen || seq !== statusSeq) return;
      const result = res && typeof res === 'object' && res.result && typeof res.result === 'object' ? res.result : null;
      if (result === null) throw new Error('状态查询返回非法结果');
      setStatus(result);
      setStatusLoading(false);
      if (result.configError && result.configError.message) setStatusError(String(result.configError.message));
      const navIds = new Set(navPagesAll().map((p) => p.id));
      if (navIds.size > 0 && !navIds.has(selectedPageId())) {
        const ordered = navPagesAll().map((p) => p.id);
        const preferred = ['index', 'overview'].find((x) => navIds.has(x)) ?? ordered[0];
        if (preferred) setSelectedPageId(preferred);
      }
      void maybeAutoUpdate(gen, ctx);
    } catch (err) {
      if (disposed || gen !== contextGen || seq !== statusSeq) return;
      setStatusLoading(false);
      setStatusError(errMessageOf(err));
    }
  }

  async function refreshAll() {
    if (disposed) return;
    const ctx = currentContext();
    const gen = contextGen;
    if (ctx.projectPath === '') return;
    await Promise.allSettled([loadConfig(gen), refreshStatus(gen, ctx), refreshJobs(gen, ctx)]);
  }

  function maybeAutoUpdate(gen, ctx) {
    if (disposed || gen !== contextGen) return;
    if (pluginConfig().autoUpdate !== true) return;
    if (!isVisible()) return;
    if (jobsSynced !== true) return;
    if (activeJobId() !== null || submitting()) return;
    if (previewJob() !== null) return;
    if (ctx.projectPath === '') return;
    const st = status();
    if (!st || st.configError || statusError()) return;
    const importedBaseline = st.imported === true && st.manifestStatus === 'missing';
    const needsUpdate = importedBaseline || st.freshness === 'stale' || st.freshness === 'not-generated';
    if (!needsUpdate) return;
    if (st.modelDisabled && st.sourceChanges === 0 && st.pendingPages?.length &&
      st.stalePages?.every((id) => st.pendingPages.includes(id)) && !st.warnings?.includes('apply-incomplete')) return;
    const key = [
      ctx.key,
      st.freshness ?? '',
      st.generatedAt ?? '',
      st.manifestStatus ?? '',
      st.updateKey ?? '',
      Array.isArray(st.stalePages) ? st.stalePages.join(',') : '',
      st.modelDisabled === true ? '1' : '0',
    ].join('|');
    if (autoAttemptKey === key) return;
    autoAttemptKey = key;
    showToast('检测到代码或 Wiki 状态变化，正在自动准备增量更新预览…');
    void startJob('generate', { mode: 'incremental' });
  }

  function openConfirm(modal) {
    setConfirmModal(modal);
  }
  function closeConfirm() {
    setConfirmModal(null);
  }

  async function startJob(op, params) {
    if (disposed || submitting()) return;
    const ctx = currentContext();
    if (ctx.projectPath === '') {
      setJobError('缺少项目路径，无法启动作业');
      return;
    }
    if (activeJobId() !== null) {
      setJobError('已有活动作业，请等待完成或取消');
      return;
    }
    const gen = contextGen;
    const clientRequestId = clockUuid();
    setSubmitting(true);
    setJobError('');
    try {
      const res = await wb.api(`${API_BASE}/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hostId: ctx.hostId,
          projectPath: ctx.projectPath,
          op,
          params: params ?? {},
          clientRequestId,
        }),
      });
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      const jobId = typeof res?.jobId === 'string' ? res.jobId : null;
      if (jobId === null) throw new Error('作业创建响应缺少 jobId');
      setLastApplyResult(null);
      setActiveJobId(jobId);
      void refreshJobs(gen, ctx);
    } catch (err) {
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      setJobError(errMessageOf(err));
      // 结果不明/可能已受理：先核对作业列表（refreshJobs 会恢复活动作业或最新预览），不自动重发
      try {
        await refreshJobs(gen, ctx);
      } catch {
        // 核对失败保持错误提示，由用户手动刷新
      }
    }
  }

  async function cancelActiveJob() {
    const jobId = activeJobId();
    if (jobId === null || submitting()) return;
    const ctx = currentContext();
    const gen = contextGen;
    setSubmitting(true);
    setJobError('');
    try {
      await wb.api(`${API_BASE}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      showToast('已请求取消作业');
      void refreshJobs(gen, ctx);
    } catch (err) {
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      setJobError(errMessageOf(err));
    }
  }

  async function discardPreviewNow() {
    const preview = previewJob();
    if (preview === null || activeJobId() !== null) return;
    const ctx = currentContext();
    const gen = contextGen;
    setSubmitting(true);
    setJobError('');
    try {
      await wb.api(`${API_BASE}/jobs/${encodeURIComponent(preview.jobId)}/staged`, { method: 'DELETE' });
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      setPreviewJob(null);
      setPreviewContent(null);
      setViewMode('current');
      setLastApplyResult(null);
      showToast('已放弃预览');
      void refreshStatus(gen, ctx);
      void refreshJobs(gen, ctx);
    } catch (err) {
      if (disposed || gen !== contextGen) return;
      setSubmitting(false);
      setJobError(errMessageOf(err));
    }
  }

  function currentModel() {
    const cfgModel = pluginConfig().model;
    if (typeof cfgModel === 'string' && cfgModel.trim() !== '') return cfgModel.trim();
    const st = status();
    return st && st.config && typeof st.config.model === 'string' ? st.config.model.trim() : '';
  }

  function requestGenerate(mode, overwriteUserModified = false) {
    if (activeJobId() !== null || submitting()) return;
    const ctx = currentContext();
    if (ctx.projectPath === '') {
      setJobError('缺少项目路径，无法生成');
      return;
    }
    const model = currentModel();
    const maxPages = Number.isFinite(Number(pluginConfig().maxModelPagesPerRun))
      ? Math.max(1, Math.trunc(Number(pluginConfig().maxModelPagesPerRun)))
      : 24;
    const st = status();
    const staleNarr = Array.isArray(st?.pages)
      ? st.pages.filter((p) => p.kind === 'narrative' && p.status === 'stale').length
      : 0;
    const preview = previewJob();
    const needsConfirm = mode === 'full' || overwriteUserModified || model !== '';
    const start = () => {
      closeConfirm();
      void startJob('generate', {
        mode,
        ...(overwriteUserModified ? { overwriteUserModified: true } : {}),
      });
    };
    if (!needsConfirm) {
      start();
      return;
    }
    const lines = [];
    if (mode === 'full') {
      lines.push('全量重建将重新扫描并生成全部受管页面，生成结果先进入暂存预览。');
      lines.push('手改页面默认跳过；如需覆盖，可在生成预览后显式确认“覆盖手改页重新生成”。');
    } else if (overwriteUserModified) {
      lines.push('将以显式覆盖模式重新生成：已手改或同名的受管页面会被覆盖为新的生成内容。');
      lines.push('生成结果先进入暂存预览；应用写入前不会修改仓库文件，也不会自动提交 git。');
    } else {
      lines.push('将增量检查仓库并在暂存区生成预览；应用前不会修改仓库文件。');
    }
    if (model !== '') {
      lines.push(`叙述生成模型：${model}；本轮最多 ${maxPages} 页叙述调用（超出标记为延后）。`);
      if (staleNarr > 0) lines.push(`当前标记过期的叙述页：${staleNarr} 页。`);
    } else {
      lines.push('当前未配置叙述生成模型：仅生成静态事实层，不发起模型调用。');
    }
    if (preview !== null) lines.push('已有未应用预览：新预览完成后将作为最新预览展示。');
    openConfirm({
      title: mode === 'full' ? '确认全量重建' : overwriteUserModified ? '确认覆盖手改页重新生成' : '确认生成预览',
      lines,
      actions: [
        { label: '确认', icon: 'check', title: '确认生成', onClick: start },
        { label: '取消', icon: 'close', title: '取消', onClick: closeConfirm },
      ],
    });
  }

  function requestApply(overwritePageIds) {
    const preview = previewJob();
    if (preview === null || activeJobId() !== null || submitting()) return;
    const result = preview.result || {};
    const pages = Array.isArray(result.pages) ? result.pages : [];
    const writes = pages.filter((p) => p.action === 'create' || p.action === 'update');
    const changed = writes.filter((p) => p.kind !== 'artifact');
    const createCount = changed.filter((p) => p.action === 'create').length;
    const updateCount = changed.filter((p) => p.action === 'update').length;
    const overwriteCount = changed.filter((p) => p.overwrite === true).length;
    const manifestLocation = result.outputDir === DEFAULT_CONFIG_UI.outputDir
      ? '宿主项目状态中的受管清单'
      : 'Wiki 受管清单';
    const lines = [
      `将应用 ${changed.length} 页（新增 ${createCount} / 更新 ${updateCount}）并更新${manifestLocation}；不执行 Git 提交。`,
    ];
    if (writes.some((p) => p.kind === 'artifact')) lines.push('将写入主题元数据 meta/repowiki-metadata.json。');
    if (result.cleanupLegacyManifest === true) {
      lines.push('应用完成后，将尝试移除内容未变且归属本插件的旧 manifest.json。');
    }
    if (overwriteCount > 0) lines.push(`其中 ${overwriteCount} 页为显式覆盖手改/同名文件。`);
    if (Array.isArray(overwritePageIds) && overwritePageIds.length > 0) {
      const files = pages.filter((p) => overwritePageIds.includes(p.id)).map((p) => p.file);
      lines.push(`显式覆盖冲突页：${files.join('、') || overwritePageIds.join('、')}`);
    }
    if (Array.isArray(result.deletions) && result.deletions.length > 0) {
      lines.push(`将删除过期受管页 ${result.deletions.length} 页（仅内容哈希未变时）。`);
    }
    const run = () => {
      closeConfirm();
      void startJob('apply', {
        previewJobId: preview.jobId,
        ...(Array.isArray(overwritePageIds) && overwritePageIds.length > 0 ? { overwritePageIds } : {}),
      });
    };
    openConfirm({
      title: '确认应用预览',
      lines,
      actions: [
        { label: '确认', icon: 'check', title: '确认应用写入', onClick: run },
        { label: '取消', icon: 'close', title: '取消', onClick: closeConfirm },
      ],
    });
  }

  function requestOverwriteConflicts() {
    const result = lastApplyResult();
    const preview = previewJob();
    if (!result || !preview) return;
    const conflicts = Array.isArray(result.conflicts) ? result.conflicts : [];
    if (conflicts.length === 0) return;
    const ids = conflicts.map((c) => c.pageId);
    const lines = [
      `以下 ${conflicts.length} 页在预览后被修改或属于非受管同名文件，覆盖后旧内容不可恢复：`,
      ...conflicts.map((c) => `${c.file}（${c.reason === 'unmanaged-existing' ? '非受管同名文件' : '预览后被修改'}）`),
    ];
    openConfirm({
      title: '确认覆盖冲突页',
      lines,
      actions: [
        {
          label: '覆盖',
          icon: 'overwrite',
          title: '确认覆盖冲突页',
          onClick: () => {
            closeConfirm();
            void startJob('apply', { previewJobId: preview.jobId, overwritePageIds: ids });
          },
        },
        { label: '取消', icon: 'close', title: '取消', onClick: closeConfirm },
      ],
    });
  }

  function requestRetryApply() {
    const preview = previewJob();
    if (!preview) return;
    requestApply(undefined);
  }

  function requestDiscardPreview() {
    const preview = previewJob();
    if (!preview || activeJobId() !== null) return;
    openConfirm({
      title: '确认放弃预览',
      lines: ['将删除该暂存预览草稿；当前仓库中已应用的 Wiki 不受影响。'],
      actions: [
        {
          label: '放弃',
          icon: 'trash',
          title: '确认放弃预览',
          onClick: () => {
            closeConfirm();
            void discardPreviewNow();
          },
        },
        { label: '取消', icon: 'close', title: '取消', onClick: closeConfirm },
      ],
    });
  }

  function openSourceRef(relPath, range = sourceRange(/:(\d+(?:-\d+)?)$/.exec(relPath)?.[1])) {
    const clean = sourceRefPath(relPath);
    if (!clean) return;
    const ctx = currentContext();
    const gen = contextGen;
    const seq = ++sourceSeq;
    setSourceView({ path: clean, loading: true, text: '', error: '', truncated: false });
    Promise.resolve()
      .then(() => wb.api(API_BASE + '/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostId: ctx.hostId, projectPath: ctx.projectPath, method: 'source', params: { path: clean, ...range } }),
      }))
      .then(({ result: res } = {}) => {
        if (disposed || gen !== contextGen || seq !== sourceSeq) return;
        if (res?.binary === true || typeof res?.text !== 'string') {
          setSourceView({ path: clean, loading: false, text: '', error: '二进制或不可预览文件', truncated: false });
          return;
        }
        setSourceView({
          path: clean,
          loading: false,
          text: res.text,
          error: '',
          truncated: res?.truncated === true,
        });
      })
      .catch((err) => {
        if (disposed || gen !== contextGen || seq !== sourceSeq) return;
        setSourceView({ path: clean, loading: false, text: '', error: errMessageOf(err), truncated: false });
      });
  }

  function closeSourceRef() {
    sourceSeq += 1;
    setSourceView(null);
  }

  function copyToClipboard(text) {
    const value = String(text ?? '');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        const result = navigator.clipboard.writeText(value);
        if (result && typeof result.catch === 'function') result.catch(() => {});
        showToast(`已复制：${value.length > 100 ? `${value.slice(0, 100)}…` : value}`);
        return;
      }
    } catch {
      // ignore
    }
    showToast('复制失败：剪贴板不可用');
  }

  function refreshView() {
    void refreshAll();
  }

  function setViewModeSafe(mode) {
    if (mode !== 'current' && mode !== 'preview') return;
    setViewMode(mode);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    contextGen += 1;
    contentSeq += 1;
    sourceSeq += 1;
    if (toastTimer !== null) {
      clearWinTimeout(toastTimer);
      toastTimer = null;
    }
    if (docListener !== null && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', docListener);
      docListener = null;
    }
  }

  function mountLifecycle() {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      docListener = () => setDocVisible(document.visibilityState !== 'hidden');
      document.addEventListener('visibilitychange', docListener);
    }
    return () => dispose();
  }

  return {
    // state accessors
    docVisible,
    setDocVisible,
    status,
    statusLoading,
    statusError,
    jobs,
    pluginConfig,
    activeJobId,
    activeJob,
    previewJob,
    jobError,
    setJobError,
    lastApplyResult,
    selectedPageId,
    viewMode,
    currentContent,
    previewContent,
    searchQuery,
    setSearchQuery,
    sourceView,
    confirmModal,
    toast,
    submitting,
    // derived/read helpers
    isVisible,
    navPages,
    navPagesAll,
    selectedNavEntry,
    effectiveViewModeForPage,
    currentModel,
    previewSummaryText: () => previewSummaryText(previewJob()),
    previewHasStagedFor: (page) => Boolean(page && previewJob() && page.previewAvailable),
    // actions
    refreshView,
    selectPage,
    setViewModeSafe,
    onWikiLink,
    requestGenerate,
    requestApply,
    requestOverwriteConflicts,
    requestRetryApply,
    requestDiscardPreview,
    openConfirm,
    closeConfirm,
    cancelActiveJob,
    openSourceRef,
    closeSourceRef,
    copyToClipboard,
    showToast,
    mountLifecycle,
    dispose,
    _internals: {
      currentContext,
      refreshAll,
      refreshStatus,
      refreshJobs,
      navPagesAll,
    },
  };
}

/* ----------------------------------- 图标 ----------------------------------- */

const ICONS = {
  refresh: 'M13 8a5 5 0 1 1-1.45-3.54M13 2.5v3h-3',
  generate: 'M8 1.5l1.35 3.45L13 6.5l-3.65 1.55L8 11.5 6.65 8.05 3 6.5l3.65-1.55L8 1.5zM12.5 11v3M11 12.5h3',
  fullRebuild: 'M2.5 6.5A6 6 0 0 1 13 5M13.5 2.5v3h-3M13.5 9.5A6 6 0 0 1 3 11M2.5 13.5v-3h3',
  stop: 'M5 5h6v6H5z',
  check: 'M2.5 8.5l3.3 3.3 7.7-7.6',
  close: 'M4 4l8 8M12 4l-8 8',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8h5.8l.6-8M6.8 7v3.5M9.2 7v3.5',
  preview: 'M1.5 8s2.6-4.2 6.5-4.2S14.5 8 14.5 8s-2.6 4.2-6.5 4.2S1.5 8 1.5 8zM8 6.2A1.8 1.8 0 1 0 8 9.8a1.8 1.8 0 0 0 0-3.6z',
  current: 'M3 2.5h6l4 4v7H3zM9 2.5v4h4',
  overwrite: 'M13 8a5 5 0 1 1-1.45-3.54M13 2.5v3h-3M8 5.5v3M8 10.5v.2',
  copy: 'M5.5 5.5h7v7h-7zM3.5 10.5h-1v-7h7v1',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.7 10.7L14 14',
  info: 'M8 1.8A6.2 6.2 0 1 0 8 14.2A6.2 6.2 0 0 0 8 1.8zM8 7.2v3.6M8 5.2v.2',
  zoomIn: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.7 10.7L14 14M7 4.8v4.4M4.8 7h4.4',
  zoomOut: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.7 10.7L14 14M4.8 7h4.4',
  fitWidth: 'M2.5 3.5v9M13.5 3.5v9M5.5 8h5M7 6L5 8l2 2M9 6l2 2-2 2',
  resetZoom: 'M3 6V3h3M13 6V3h-3M3 10v3h3M13 10v3h-3',
  code: 'M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3.5l-2 9',
};

function iconSvg(name) {
  const d = ICONS[name] || ICONS.info;
  return h(
    'svg',
    {
      width: '15',
      height: '15',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('path', { d }),
  );
}

function iconButton({ icon, title, label, onClick, disabled = false, active = false, className = '' }) {
  const accessibleLabel = label || title || '操作';
  const tooltip = title || accessibleLabel;
  return h(
    'button',
    {
      type: 'button',
      class: `repo-wiki-icon-btn${active ? ' active' : ''}${className ? ` ${className}` : ''}`,
      title: tooltip,
      'aria-label': accessibleLabel,
      'aria-pressed': active ? 'true' : undefined,
      disabled: disabled === true,
      onClick: (event) => {
        event?.preventDefault?.();
        if (disabled === true) return;
        onClick?.(event);
      },
    },
    iconSvg(icon),
  );
}

/* ------------------------------- 视图渲染 ------------------------------- */

function statusBadgeClass(status) {
  if (!status) return '';
  if (status.configError) return 'error';
  if (status.imported === true && status.manifestStatus === 'missing') return 'stale';
  if (status.freshness === 'fresh') return 'fresh';
  if (status.freshness === 'stale') return 'stale';
  if (status.freshness === 'not-generated') return '';
  return '';
}

function renderStatusBadges(c) {
  const nodes = [];
  const st = c.status();
  const active = c.activeJob();
  const activeId = c.activeJobId();
  const preview = c.previewJob();
  const loading = c.statusLoading();
  const err = c.statusError();
  let badgeText = statusTextOf(st);
  let badgeClass = statusBadgeClass(st);
  if (err) {
    badgeText = '状态查询失败';
    badgeClass = 'error';
  } else if (loading) {
    badgeText = '检测中…';
  }
  if (activeId !== null) {
    const phase = active?.phase ? `·${active.phase}` : '';
    const prog = active?.progress && typeof active.progress === 'object' && active.progress.total
      ? ` ${active.progress.done ?? 0}/${active.progress.total}`
      : '';
    badgeText = `${active?.op === 'apply' ? '应用中' : '生成中'}${phase}${prog}`;
    badgeClass = 'preview';
  }
  if (!st || !st.configError) {
    nodes.push(h('span', { class: `repo-wiki-badge ${badgeClass}`.trim(), title: `Wiki 状态：${statusTextOf(st)}` }, badgeText));
  }
  if (preview !== null && activeId === null) {
    nodes.push(h('span', { class: 'repo-wiki-badge preview', title: '存在尚未应用的预览草稿' }, '待应用预览'));
  }
  const model = c.currentModel();
  nodes.push(
    h(
      'span',
      { class: 'repo-wiki-badge', title: model ? `叙述生成模型：${model}` : '模型未配置：仅生成静态事实层' },
      model ? `模型：${model}` : '仅静态事实层',
    ),
  );
  return nodes;
}

function renderToolbar(c) {
  const busy = () => c.submitting() || c.activeJobId() !== null;
  const nodes = [];
  nodes.push(
    iconButton({
      icon: 'refresh',
      title: '刷新状态与预览',
      label: '刷新',
      disabled: c.statusLoading() || c.submitting(),
      onClick: () => c.refreshView(),
    }),
  );
  nodes.push(
    iconButton({
      icon: 'generate',
      title: c.status() && c.status().freshness === 'not-generated' ? '生成 Wiki 预览' : '增量更新 Wiki 预览',
      label: c.status() && c.status().freshness === 'not-generated' ? '生成 Wiki' : '增量更新',
      disabled: busy(),
      onClick: () => c.requestGenerate('incremental', false),
    }),
  );
  nodes.push(
    iconButton({
      icon: 'fullRebuild',
      title: '全量重建 Wiki 预览（需确认）',
      label: '全量重建',
      disabled: busy(),
      onClick: () => c.requestGenerate('full', false),
    }),
  );
  if (c.activeJobId() !== null) {
    nodes.push(
      iconButton({
        icon: 'stop',
        title: '取消当前作业',
        label: '取消作业',
        disabled: c.submitting(),
        onClick: () => void c.cancelActiveJob(),
      }),
    );
  }
  return nodes;
}

function renderNotices(c) {
  const nodes = [];
  const statusError = c.statusError();
  if (statusError) {
    nodes.push(
      h('div', { class: 'repo-wiki-banner error', role: 'alert' },
        h('span', { class: 'repo-wiki-banner-text' }, `错误：${statusError}`)),
    );
  }
  const st = c.status();
  if (st && st.imported === true && st.manifestStatus === 'missing' && !statusError) {
    nodes.push(
      h('div', { class: 'repo-wiki-banner info', role: 'status' },
        h('span', { class: 'repo-wiki-banner-text' },
          '检测到已有 RepoWiki 产出（尚未建立增量基线）：生成预览可接管已有主题页并持续增量更新，应用前不会改动文件。')),
    );
  } else if (st && st.freshness === 'unknown' && !statusError) {
    const warnings = Array.isArray(st.warnings) ? st.warnings.join('、') : '';
    nodes.push(
      h('div', { class: 'repo-wiki-banner warn', role: 'status' },
        h('span', { class: 'repo-wiki-banner-text' },
          `无法快速判断新鲜度，建议点击生成预览更新${warnings ? `（${warnings}）` : ''}。`)),
    );
  }
  if (st && st.configError && st.configError.message && !statusError) {
    nodes.push(
      h('div', { class: 'repo-wiki-banner error', role: 'alert' },
        h('span', { class: 'repo-wiki-banner-text' }, `配置错误：${st.configError.message}`)),
    );
  }
  const jobError = c.jobError();
  if (jobError) {
    nodes.push(
      h('div', { class: 'repo-wiki-banner error', role: 'alert' },
        h('span', { class: 'repo-wiki-banner-text' }, `作业失败：${jobError}`)),
    );
  }
  const preview = c.previewJob();
  if (preview !== null) {
    const result = preview.result || {};
    const pages = Array.isArray(result.pages) ? result.pages : [];
    const skipped = pages.filter((p) => p.action === 'skip-user-modified');
    const busy = c.submitting() || c.activeJobId() !== null;
    const actions = [
      iconButton({
        icon: 'check',
        title: '应用写入预览内容到仓库',
        label: '应用写入',
        disabled: busy,
        onClick: () => c.requestApply(undefined),
      }),
      iconButton({
        icon: 'overwrite',
        title: '覆盖手改/同名文件并重新生成预览',
        label: '覆盖手改页重新生成',
        disabled: busy || skipped.length === 0,
        onClick: () => c.requestGenerate('incremental', true),
      }),
      iconButton({
        icon: 'trash',
        title: '放弃当前预览草稿',
        label: '放弃预览',
        disabled: busy,
        onClick: () => c.requestDiscardPreview(),
      }),
    ];
    nodes.push(
      h('div', { class: 'repo-wiki-banner preview', role: 'status' },
        h('span', { class: 'repo-wiki-banner-text' }, c.previewSummaryText()),
        h('span', { class: 'repo-wiki-actions' }, actions)),
    );
  }
  const applyResult = c.lastApplyResult();
  if (applyResult !== null) {
    const conflicts = Array.isArray(applyResult.conflicts) ? applyResult.conflicts : [];
    const deletionConflicts = Array.isArray(applyResult.deletionConflicts) ? applyResult.deletionConflicts : [];
    const failed = [
      ...(Array.isArray(applyResult.failedPages) ? applyResult.failedPages : []),
      ...(Array.isArray(applyResult.failedDeletes) ? applyResult.failedDeletes : []),
    ];
    const appliedCount = Array.isArray(applyResult.applied) ? applyResult.applied.length : 0;
    const alreadyCount = Array.isArray(applyResult.alreadyApplied) ? applyResult.alreadyApplied.length : 0;
    if (conflicts.length > 0 || deletionConflicts.length > 0 || failed.length > 0) {
      const text = [
        `已应用 ${appliedCount} 页（已是最新 ${alreadyCount} 页）`,
        conflicts.length > 0 ? `冲突未覆盖 ${conflicts.length} 页` : '',
        deletionConflicts.length > 0 ? `删除冲突 ${deletionConflicts.length} 页` : '',
        failed.length > 0 ? `失败 ${failed.length} 页` : '',
      ].filter(Boolean).join(' · ');
      const actions = [];
      if (conflicts.length > 0) {
        actions.push(
          iconButton({
            icon: 'overwrite',
            title: '确认覆盖冲突页后重新应用',
            label: '覆盖冲突页',
            disabled: c.submitting() || c.activeJobId() !== null,
            onClick: () => c.requestOverwriteConflicts(),
          }),
        );
      }
      if (failed.length > 0 || deletionConflicts.length > 0) {
        actions.push(
          iconButton({
            icon: 'refresh',
            title: '重试应用当前预览',
            label: '重试应用',
            disabled: c.submitting() || c.activeJobId() !== null,
            onClick: () => c.requestRetryApply(),
          }),
        );
      }
      const details = [
        ...conflicts.map((x) => `${x.file}（${x.reason === 'unmanaged-existing' ? '非受管同名文件' : '预览后被修改'}）`),
        ...deletionConflicts.map((x) => `${x.file}（删除冲突）`),
        ...failed.map((x) => `${x.file}（${x.errorMessage || x.errorCode || '写入失败'}）`),
      ];
      nodes.push(
        h('div', { class: 'repo-wiki-banner warn', role: 'status' },
          h('span', { class: 'repo-wiki-banner-text' }, `${text}：${details.join('；')}`),
          h('span', { class: 'repo-wiki-actions' }, actions)),
      );
    }
  }
  const toastText = c.toast();
  if (toastText) {
    nodes.push(
      h('div', { class: 'repo-wiki-banner info', role: 'status', 'aria-live': 'polite' },
        h('span', { class: 'repo-wiki-banner-text' }, toastText)),
    );
  }
  return nodes;
}

function renderNavItems(c) {
  const pages = c.navPages();
  const selected = c.selectedNavEntry();
  const items = pages.map((page) => {
    const isSelected = selected && selected.id === page.id;
    const navDepth = Math.min(5, Math.max(0, Number.isFinite(page.navDepth) ? page.navDepth : (Number.isFinite(page.depth) ? page.depth : 0)));
    const depthClass = `nav-depth-${navDepth}`;
    const dotStatus = page.previewAvailable && c.viewMode() === 'preview'
      ? `preview-action-${page.previewAction || 'update'}`
      : page.status || 'unknown';
    const statusTitle = page.previewAvailable
      ? `${pageStatusLabel(page.status)}${page.previewAction ? ` · 预览：${actionLabel(page.previewAction)}` : ''}`
      : pageStatusLabel(page.status);
    return h(
      'button',
      {
        type: 'button',
        class: `repo-wiki-nav-item ${depthClass}${isSelected ? ' selected' : ''}`,
        title: `${page.title}（${page.file}）${statusTitle ? ` · ${statusTitle}` : ''}`,
        'aria-current': isSelected ? 'page' : undefined,
        onClick: () => c.selectPage(page.id),
      },
      h('span', { class: `repo-wiki-dot ${dotStatus}`, 'aria-hidden': 'true' }),
      h('span', { class: 'repo-wiki-nav-title' }, page.title),
    );
  });
  if (items.length === 0) items.push(h('div', { class: 'repo-wiki-empty' }, '暂无页面'));
  return items;
}

function renderSourceView(c) {
  const sv = c.sourceView();
  if (!sv) return null;
  const body = sv.loading
    ? h('pre', { class: 'repo-wiki-source-body' }, '加载中…')
    : sv.error
      ? h('pre', { class: 'repo-wiki-source-body' }, `读取失败：${sv.error}`)
      : h('pre', { class: 'repo-wiki-source-body' }, sv.text || '（空文件）');
  const actions = [
    iconButton({
      icon: 'copy',
      title: '复制源码路径',
      label: '复制路径',
      onClick: () => c.copyToClipboard(sv.path),
    }),
    iconButton({
      icon: 'close',
      title: '关闭源码片段',
      label: '关闭源码片段',
      onClick: () => c.closeSourceRef(),
    }),
  ];
  return h(
    'div',
    { class: 'repo-wiki-source-view', role: 'region', 'aria-label': `源码片段：${sv.path}` },
    h('div', { class: 'repo-wiki-source-head' },
      h('span', { class: 'repo-wiki-source-path' }, sv.path),
      h('span', { class: 'repo-wiki-actions' }, actions)),
    h('div', {}, body),
    sv.truncated ? h('div', { class: 'repo-wiki-banner warn' }, '文件较大，仅显示前 512 KiB 片段。') : null,
  );
}

function renderMainHead(c, page) {
  if (!page) return null;
  const preview = c.previewJob();
  const canPreview = Boolean(preview && page.previewAvailable);
  const mode = c.effectiveViewModeForPage(page);
  const st = c.status();
  const search = c.searchQuery().trim();
  const currentText = c.currentContent()?.file === page.file ? c.currentContent()?.text : '';
  const previewText = c.previewContent()?.file === page.file ? c.previewContent()?.text : '';
  const contentForSearch = mode === 'preview' ? previewText : currentText;
  const matchCount = search ? countOccurrences(contentForSearch, search) : 0;
  const meta = [];
  const pageStatus = page.previewAvailable && mode === 'preview'
    ? `预览稿：${actionLabel(page.previewAction)}`
    : pageStatusLabel(page.status);
  if (pageStatus) meta.push(pageStatus);
  if (page.updatedAt) meta.push(`更新于 ${page.updatedAt}`);
  if (page.generatedBy) {
    if (page.generatedBy === 'model') meta.push(`模型：${page.model || '未知'}`);
    else if (page.generatedBy === 'imported') meta.push('RepoWiki 导入');
    else meta.push('静态事实层');
  }
  if (search) meta.push(`当前页匹配 ${matchCount} 处`);
  const toggles = [];
  if (canPreview) {
    toggles.push(
      iconButton({
        icon: 'current',
        title: '查看当前仓库版本',
        label: '查看当前版本',
        active: mode === 'current',
        onClick: () => c.setViewModeSafe('current'),
      }),
      iconButton({
        icon: 'preview',
        title: '查看生成的预览稿',
        label: '查看预览稿',
        active: mode === 'preview',
        onClick: () => c.setViewModeSafe('preview'),
      }),
    );
  }
  return h(
    'div',
    { class: 'repo-wiki-main-head' },
    h('span', { class: 'repo-wiki-page-title', title: page.file }, page.title),
    h('span', { class: 'repo-wiki-badge' }, meta.filter(Boolean).join(' · ')),
    toggles.length > 0 ? h('span', { class: 'repo-wiki-view-toggle' }, toggles) : null,
  );
}

function renderMainPane(c) {
  const page = c.selectedNavEntry();
  const sourceView = c.sourceView();
  if (!page && !sourceView) {
    const st = c.status();
    const loading = c.statusLoading();
    let text = '尚未生成仓库 Wiki，点击工具栏的生成按钮创建预览。';
    if (loading) text = '正在检测仓库 Wiki 状态…';
    else if (c.statusError()) text = `状态查询失败：${c.statusError()}`;
    else if (st && st.configError) text = `配置错误：${st.configError.message}`;
    else if (st && st.freshness === 'unknown') text = '无法快速判断 Wiki 状态；点击生成按钮预览更新内容。';
    return h(
      'section',
      { class: 'repo-wiki-main', 'aria-label': 'Wiki 预览' },
      h('div', { class: 'repo-wiki-empty' }, text),
    );
  }
  const mode = c.effectiveViewModeForPage(page);
  const content = mode === 'preview' ? c.previewContent() : c.currentContent();
  let articleBody;
  if (sourceView) {
    articleBody = renderSourceView(c);
  } else if (content && content.loading) {
    articleBody = h('div', { class: 'repo-wiki-empty' }, '正在加载页面内容…');
  } else if (content && content.error) {
    articleBody = h('div', { class: 'repo-wiki-empty' }, `页面加载失败：${content.error}`);
  } else if (content && typeof content.text === 'string') {
    articleBody = h(
      'article',
      { class: 'repo-wiki-article' },
      renderMarkdownSafe(content.text, {
        h,
        renderMermaid: true,
        onCopy: (text) => c.copyToClipboard(text),
        onWikiLink: (file) => c.onWikiLink(file),
        onSourceRef: (rel, range) => c.openSourceRef(rel, range),
      }),
      content.truncated
        ? h('div', { class: 'repo-wiki-banner warn' }, '页面内容较大，仅显示前 512 KiB 预览。')
        : null,
    );
  } else {
    articleBody = h('div', { class: 'repo-wiki-empty' }, '暂无内容');
  }
  return h(
    'section',
    { class: 'repo-wiki-main', 'aria-label': 'Wiki 预览' },
    renderMainHead(c, page),
    articleBody,
  );
}

function renderConfirmModal(c) {
  const modal = c.confirmModal();
  if (!modal) return null;
  const actions = (modal.actions || []).map((action) =>
    iconButton({
      icon: action.icon || 'check',
      title: action.title || action.label || '确认',
      label: action.label || action.title || '确认',
      onClick: () => action.onClick?.(),
    }),
  );
  return h(
    'div',
    { class: 'repo-wiki-confirm-overlay', role: 'presentation' },
    h(
      'div',
      {
        class: 'repo-wiki-confirm',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': modal.title || '确认',
        onKeyDown: (event) => {
          if (event?.key === 'Escape') {
            event?.preventDefault?.();
            c.closeConfirm();
          }
        },
      },
      h('div', { class: 'repo-wiki-confirm-title' }, modal.title || '确认'),
      h(
        'ul',
        { class: 'repo-wiki-confirm-lines' },
        (modal.lines || []).map((line) => h('li', {}, line)),
      ),
      h('div', { class: 'repo-wiki-confirm-actions' }, actions),
    ),
  );
}

function RepoWikiPanel(props) {
  const panelVisible = typeof wb.usePanelVisible === 'function' ? wb.usePanelVisible() : () => true;
  const c = createPanelController(props, panelVisible);
  onSettled(() => c.mountLifecycle());
  return h(
    'div',
    { class: 'repo-wiki-panel', 'aria-label': '仓库 Wiki' },
    h(
      'header',
      { class: 'repo-wiki-header' },
      h('div', { class: 'repo-wiki-title-row' },
        h('span', { class: 'repo-wiki-title' }, '仓库 Wiki'),
        () => renderStatusBadges(c)),
      h('div', { class: 'repo-wiki-actions' }, () => renderToolbar(c)),
    ),
    h('div', { class: 'repo-wiki-notices', 'aria-live': 'polite' }, () => renderNotices(c)),
    h('div', { class: 'repo-wiki-body' },
      h('aside', { class: 'repo-wiki-sidebar', 'aria-label': 'Wiki 页面导航' },
        h('div', { class: 'repo-wiki-search-wrap' },
          h('input', {
            type: 'search',
            class: 'repo-wiki-search',
            placeholder: '搜索页面 / 已加载内容…',
            'aria-label': '搜索 Wiki 页面',
            value: () => c.searchQuery(),
            onInput: (event) => c.setSearchQuery(event?.target?.value ?? ''),
          })),
        h('nav', { class: 'repo-wiki-nav' }, () => renderNavItems(c))),
      () => renderMainPane(c)),
    () => renderConfirmModal(c),
  );
}

wb.registerPanel({
  type: 'plugin-repo-wiki',
  title: '仓库 Wiki',
  component: RepoWikiPanel,
});

if (TEST_HOOK) {
  TEST_HOOK.renderMarkdownSafe = renderMarkdownSafe;
  TEST_HOOK.classifyLink = classifyLink;
  TEST_HOOK.looksLikeSourceRef = looksLikeSourceRef;
  TEST_HOOK.sourceRefPath = sourceRefPath;
  TEST_HOOK.previewSummaryText = previewSummaryText;
  TEST_HOOK.createPanelController = createPanelController;
  TEST_HOOK.RepoWikiPanel = RepoWikiPanel;
  TEST_HOOK.DEFAULT_CONFIG_UI = DEFAULT_CONFIG_UI;
  TEST_HOOK.classifyMermaidType = classifyMermaidType;
  TEST_HOOK.buildMermaidConfig = buildMermaidConfig;
  TEST_HOOK.sanitizeSvgMarkup = sanitizeSvgMarkup;
  TEST_HOOK.renderMermaidBlock = renderMermaidBlock;
  TEST_HOOK.loadMermaidRuntime = loadMermaidRuntime;
}
