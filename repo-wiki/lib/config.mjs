/**
 * repo-wiki 插件配置解析：默认值 + 宿主 schema 校验后的运行时夹取（每次查询/作业启动读取快照）。
 */
import { DEFAULT_OUTPUT_DIR, validateOutputDir } from './paths.mjs';
import { clampInt } from './util.mjs';

export const PLUGIN_VERSION = '0.3.0';

export const CONFIG_DEFAULTS = Object.freeze({
  model: '',
  thinkingLevel: '',
  outputDir: DEFAULT_OUTPUT_DIR,
  autoUpdate: false,
  maxModelPagesPerRun: 24,
  pageTimeoutMs: 90000,
  maxInputBytesPerPage: 131072,
  maxPageBytes: 131072,
  scanMaxFiles: 5000,
});

export function resolveConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const model = typeof src.model === 'string' ? src.model.trim().slice(0, 255) : '';
  const thinkingLevel = typeof src.thinkingLevel === 'string' ? src.thinkingLevel.trim().slice(0, 64) : '';
  const outputDir = validateOutputDir(src.outputDir);
  return {
    model,
    thinkingLevel,
    outputDir,
    repoWikiLayout: /(?:^|\/)repowiki\/zh$/i.test(outputDir),
    autoUpdate: src.autoUpdate === true,
    maxModelPagesPerRun: clampInt(src.maxModelPagesPerRun, CONFIG_DEFAULTS.maxModelPagesPerRun, 1, 100),
    pageTimeoutMs: clampInt(src.pageTimeoutMs, CONFIG_DEFAULTS.pageTimeoutMs, 10000, 300000),
    maxInputBytesPerPage: clampInt(src.maxInputBytesPerPage, CONFIG_DEFAULTS.maxInputBytesPerPage, 16384, 524288),
    maxPageBytes: clampInt(src.maxPageBytes, CONFIG_DEFAULTS.maxPageBytes, 8192, 524288),
    scanMaxFiles: clampInt(src.scanMaxFiles, CONFIG_DEFAULTS.scanMaxFiles, 100, 20000),
  };
}
