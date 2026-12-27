/**
 * repo-wiki 叙述页生成封装：
 * - 模型调用统一经宿主 ctx.complete（不直连上游、不接触凭据）；
 * - 发送前整段输入（system + prompt）经 ctx.pii fail-closed 扫描；不还原占位符；
 * - 单页超时/取消/输出空/超限/再扫描，全部失败不自动重试；
 * - 输出仅保留 Markdown（代码块外剥除 HTML 标签），按 maxPageBytes 截断并记录 warning。
 */
import { RepoWikiError } from './paths.mjs';
import {
  NARRATIVE_TEMPLATE_VERSION,
  buildNarrativePrompt,
} from './prompts.mjs';
import { truncateUtf8, utf8Bytes } from './util.mjs';
import { wrapRepoWikiMarkdown } from './repowiki.mjs';

export { NARRATIVE_TEMPLATE_VERSION };

const ERROR_MESSAGE_MAX = 180;

function shortMessage(err) {
  const msg = err instanceof Error ? err.message : String(err);
  const clean = msg.replace(/\s+/g, ' ').trim().slice(0, ERROR_MESSAGE_MAX);
  return clean || '未知错误';
}

/** fail-closed PII 扫描：缺能力/抛错/返回非法一律抛 PII_SCAN_FAILED，绝不回退原文 */
export async function scrubWithPii(pii, text) {
  const input = String(text ?? '');
  if (input === '') return '';
  if (!pii || (typeof pii.scanAsync !== 'function' && typeof pii.scan !== 'function')) {
    throw new RepoWikiError('PII_SCAN_FAILED', '宿主 PII 扫描能力不可用，已拒绝输出未脱敏内容');
  }
  let result;
  try {
    result = typeof pii.scanAsync === 'function'
      ? await pii.scanAsync(input)
      : pii.scan(input);
  } catch {
    throw new RepoWikiError('PII_SCAN_FAILED', 'PII 脱敏扫描失败，已拒绝输出未脱敏内容');
  }
  let scrubbed;
  if (typeof result === 'string') scrubbed = result;
  else if (result && typeof result === 'object' && typeof result.text === 'string') scrubbed = result.text;
  else throw new RepoWikiError('PII_SCAN_FAILED', 'PII 脱敏扫描返回结果非法，已拒绝输出未脱敏内容');
  if (typeof scrubbed !== 'string') {
    throw new RepoWikiError('PII_SCAN_FAILED', 'PII 脱敏扫描返回结果非法，已拒绝输出未脱敏内容');
  }
  return scrubbed;
}

/** 仅剥离代码块之外的原始 HTML 标签/注释（代码块内保留并由卡片渲染器转义） */
export function sanitizeMarkdownOutput(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const lines = normalized.split('\n');
  const out = [];
  let inFence = false;
  let fenceMarker = '';
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker[0];
      } else if (marker[0] === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const withoutBlocks = line
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '');
    out.push(withoutBlocks);
  }
  return out.join('\n').trim();
}

export function applyPageBudget(markdown, maxPageBytes) {
  const budget = Number.isFinite(maxPageBytes) ? Math.max(64, Math.trunc(maxPageBytes)) : 131072;
  if (utf8Bytes(markdown) <= budget) return { markdown, truncated: false };
  const note = '\n\n> 说明：本页因单页大小上限已截断。\n';
  const noteBytes = utf8Bytes(note);
  const bodyBudget = Math.max(1, budget - noteBytes);
  const body = truncateUtf8(markdown, bodyBudget);
  return { markdown: `${body}${note}`, truncated: true };
}

export function mergeUsage(total, usage) {
  const acc = total && typeof total === 'object' ? total : { calls: 0 };
  if (!usage || typeof usage !== 'object') return acc;
  acc.calls = (typeof acc.calls === 'number' ? acc.calls : 0) + 1;
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      acc[key] = (typeof acc[key] === 'number' ? acc[key] : 0) + value;
    }
  }
  return acc;
}

/**
 * 生成单页叙述 Markdown。
 * 返回 { markdown, warnings, usage, actualModel, truncated }；失败抛 RepoWikiError（不重试）。
 */
export async function generateNarrativePage(input) {
  const {
    page,
    facts,
    factsDigest,
    excerpts,
    config,
    services,
    signal,
  } = input;
  const timeoutMs = Number.isFinite(input.timeoutMs)
    ? Math.max(50, Math.trunc(input.timeoutMs))
    : Number.isFinite(config?.pageTimeoutMs)
      ? Math.max(1000, Math.trunc(config.pageTimeoutMs))
      : 90000;
  const maxInputBytes = Number.isFinite(input.maxInputBytes)
    ? Math.max(1024, Math.trunc(input.maxInputBytes))
    : Number.isFinite(config?.maxInputBytesPerPage)
      ? config.maxInputBytesPerPage
      : 131072;
  const maxPageBytes = Number.isFinite(input.maxPageBytes)
    ? Math.max(256, Math.trunc(input.maxPageBytes))
    : Number.isFinite(config?.maxPageBytes)
      ? config.maxPageBytes
      : 131072;
  const model = typeof config?.model === 'string' ? config.model.trim() : '';
  const complete = services?.complete;
  const pii = services?.pii;
  if (model === '') throw new RepoWikiError('MODEL_DISABLED', '未配置叙述生成模型');
  if (typeof complete !== 'function') {
    throw new RepoWikiError('MODEL_FAILED', '宿主未提供模型调用能力（ctx.complete）');
  }
  if (signal?.aborted) throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
  const warnings = [];

  const built = buildNarrativePrompt({ page, facts, factsDigest, excerpts, maxBytes: maxInputBytes });
  let scrubbedSystem;
  let scrubbedPrompt;
  try {
    scrubbedSystem = await scrubWithPii(pii, built.system);
    scrubbedPrompt = await scrubWithPii(pii, built.prompt);
  } catch (err) {
    if (err instanceof RepoWikiError) throw err;
    throw new RepoWikiError('PII_SCAN_FAILED', '出站内容脱敏失败，已拒绝调用模型');
  }
  if (signal?.aborted) throw new RepoWikiError('MODEL_ABORTED', '生成已取消');

  const controller = new AbortController();
  let timedOut = false;
  let timer;
  let onOuterAbort;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* ignore */ }
      reject(new RepoWikiError('MODEL_TIMEOUT', `单页生成超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
  });
  const abortPromise = new Promise((_, reject) => {
    onOuterAbort = () => {
      try { controller.abort(); } catch { /* ignore */ }
      reject(new RepoWikiError('MODEL_ABORTED', '生成已取消'));
    };
    if (signal?.aborted) onOuterAbort();
    else signal?.addEventListener?.('abort', onOuterAbort, { once: true });
  });

  const request = {
    model,
    system: scrubbedSystem,
    prompt: scrubbedPrompt,
    ...(typeof config?.thinkingLevel === 'string' && config.thinkingLevel.trim() !== ''
      ? { thinking: true, thinkingLevel: config.thinkingLevel.trim() }
      : {}),
    signal: controller.signal,
  };

  let result;
  try {
    const completePromise = Promise.resolve().then(() => complete(request));
    result = await Promise.race([completePromise, timeoutPromise, abortPromise]);
  } catch (err) {
    if (timedOut || (err instanceof RepoWikiError && err.code === 'MODEL_TIMEOUT')) {
      throw new RepoWikiError('MODEL_TIMEOUT', `单页生成超时（>${timeoutMs}ms）`);
    }
    if (err instanceof RepoWikiError && err.code === 'MODEL_ABORTED') throw err;
    if (signal?.aborted || controller.signal.aborted) {
      throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
    }
    if (err instanceof RepoWikiError) throw err;
    throw new RepoWikiError('MODEL_FAILED', `模型调用失败：${shortMessage(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onOuterAbort !== undefined) signal?.removeEventListener?.('abort', onOuterAbort);
  }

  const rawText = result && typeof result.text === 'string' ? result.text : '';
  let markdown = sanitizeMarkdownOutput(rawText);
  if (markdown === '') throw new RepoWikiError('MODEL_EMPTY', '模型返回空内容');

  const firstBudget = applyPageBudget(markdown, maxPageBytes);
  markdown = firstBudget.markdown;
  let truncated = firstBudget.truncated;
  if (truncated) warnings.push('output-truncated');

  let scannedOutput;
  try {
    scannedOutput = await scrubWithPii(pii, markdown);
  } catch (err) {
    if (err instanceof RepoWikiError) throw err;
    throw new RepoWikiError('PII_SCAN_FAILED', '模型输出脱敏扫描失败，已拒绝生成该页');
  }
  if (scannedOutput !== markdown) {
    markdown = sanitizeMarkdownOutput(scannedOutput);
    if (markdown === '') throw new RepoWikiError('MODEL_EMPTY', '模型输出脱敏后为空');
    warnings.push('output-redacted');
    const secondBudget = applyPageBudget(markdown, maxPageBytes);
    markdown = secondBudget.markdown;
    if (secondBudget.truncated) truncated = true;
  }
  if (utf8Bytes(markdown) > maxPageBytes) {
    const fixed = applyPageBudget(markdown, maxPageBytes);
    markdown = fixed.markdown;
    truncated = true;
  }

  if (page && page.repoWiki === true) {
    const sourcePaths = (Array.isArray(page.sources) ? page.sources : [])
      .filter((s) => !(s && typeof s === 'object' && s.skipped === 'dir'))
      .map((s) => (typeof s === 'string' ? s : s?.path))
      .filter((p) => typeof p === 'string' && p !== '');
    markdown = wrapRepoWikiMarkdown({ title: page.title, markdown, sources: sourcePaths });
    const wrapped = applyPageBudget(markdown, maxPageBytes);
    markdown = wrapped.markdown;
    if (wrapped.truncated) {
      truncated = true;
      if (!warnings.includes('output-truncated')) warnings.push('output-truncated');
    }
  }

  return {
    markdown,
    warnings,
    truncated,
    usage: result && typeof result.usage === 'object' && result.usage !== null ? result.usage : undefined,
    actualModel: result && typeof result.actualModel === 'string' && result.actualModel.trim() !== ''
      ? result.actualModel.trim()
      : model,
  };
}

/**
 * 读取选中源码摘录（有界：文件数/单文件/总量/取消）。读失败/二进制/超大文件跳过并记 warning。
 */
export async function loadExcerpts(project, paths, opts = {}) {
  const maxFiles = Number.isFinite(opts.maxFiles) ? Math.max(0, Math.trunc(opts.maxFiles)) : 6;
  const perFileBytes = Number.isFinite(opts.perFileBytes) ? Math.max(1024, Math.trunc(opts.perFileBytes)) : 8192;
  const totalBytes = Number.isFinite(opts.totalBytes) ? Math.max(1024, Math.trunc(opts.totalBytes)) : 131072;
  const signal = opts.signal;
  const excerpts = [];
  const warnings = [];
  let remaining = totalBytes;
  const list = [...new Set(Array.isArray(paths) ? paths : [])].slice(0, maxFiles);
  for (const rel of list) {
    if (signal?.aborted) throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
    if (remaining <= 64) {
      warnings.push('excerpts-budget-truncated');
      break;
    }
    let res;
    const readLimit = Math.min(64 * 1024, Math.max(perFileBytes, 8192));
    try {
      res = await project.readText(rel, { maxBytes: readLimit, signal });
    } catch (err) {
      if (signal?.aborted || err?.code === 'PLUGIN_PROJECT_TIMEOUT' || err?.name === 'AbortError') {
        throw new RepoWikiError('MODEL_ABORTED', '生成已取消');
      }
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'PLUGIN_BINARY_FILE' || code === 'PLUGIN_PROJECT_TOO_LARGE' || code === 'PLUGIN_PROJECT_NOT_FOUND') {
        warnings.push(`excerpt-skipped:${rel}`);
        continue;
      }
      warnings.push(`excerpt-error:${rel}`);
      continue;
    }
    const text = typeof res?.text === 'string' ? res.text : '';
    if (text === '') continue;
    const headingBytes = utf8Bytes(`### ${rel}\n`) + 16;
    const budget = Math.min(perFileBytes, remaining - headingBytes);
    if (budget <= 32) {
      warnings.push('excerpts-budget-truncated');
      break;
    }
    const clipped = truncateUtf8(text, budget);
    const bytes = utf8Bytes(clipped);
    if (bytes > remaining) {
      warnings.push('excerpts-budget-truncated');
      break;
    }
    excerpts.push({
      path: rel,
      text: clipped,
      bytes,
      truncated: bytes < utf8Bytes(text),
    });
    remaining -= bytes + headingBytes;
  }
  return { excerpts, warnings };
}
