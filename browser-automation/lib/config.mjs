/**
 * browser-automation 插件配置规范与热读取（11 项冻结配置项，零外部依赖）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const PLUGIN_ID = 'browser-automation';

export const CONFIG_SCHEMA = {
  headed: {
    type: 'boolean',
    default: false,
    label: '有头模式',
    description: '在控制机弹出真实 Chrome/Edge 窗口（本地与远程开发均支持；有头不放宽远程回环策略）；修改后下次启动生效',
  },
  livePreview: {
    type: 'boolean',
    default: false,
    label: '轻量实时预览',
    description: '允许预览面板有活跃观看者时按需采集 JPEG 帧（≤ 2 fps）；关闭时立即停采，支持热切换',
  },
  persistProfile: {
    type: 'boolean',
    default: false,
    label: '保留登录态',
    description: '持久化浏览器 Profile 目录（保留 Cookie / LocalStorage）；关闭时按会话使用临时目录并自动清理',
  },
  sharedProfileAcrossProjects: {
    type: 'boolean',
    default: false,
    label: '同宿主跨项目复用登录态',
    description: '仅在「保留登录态」开启时生效；false 按宿主+项目隔离，true 仅在同一宿主内跨项目复用（不跨宿主）',
  },
  executablePath: {
    type: 'string',
    default: '',
    maxLength: 1024,
    label: '浏览器可执行文件路径',
    description: '留空自动发现本机 Chrome / Edge / Chromium；填写后优先使用该路径',
  },
  idleTimeoutSec: {
    type: 'number',
    default: 300,
    min: 30,
    max: 3600,
    integer: true,
    label: '空闲回收超时（秒）',
    description: '无工具调用达到该秒数后自动关闭浏览器并回收代理、隧道与临时 Profile',
  },
  viewportWidth: {
    type: 'number',
    default: 1280,
    min: 320,
    max: 3840,
    integer: true,
    label: '默认视口宽度（px）',
  },
  viewportHeight: {
    type: 'number',
    default: 800,
    min: 240,
    max: 2160,
    integer: true,
    label: '默认视口高度（px）',
  },
  snapshotMaxBytes: {
    type: 'number',
    default: 12288,
    min: 2048,
    max: 32768,
    integer: true,
    label: '快照最大字节数',
    description: 'browser_snapshot 的 ARIA 树预算（最终仍受单次工具输出 16 KiB 总上限约束）',
  },
  previewMaxWidth: {
    type: 'number',
    default: 1280,
    min: 320,
    max: 1920,
    integer: true,
    label: '预览帧最大宽度（px）',
  },
  previewQuality: {
    type: 'number',
    default: 60,
    min: 20,
    max: 90,
    integer: true,
    label: '预览帧 JPEG 质量',
  },
};

export const DEFAULT_CONFIG = Object.freeze(
  Object.fromEntries(Object.entries(CONFIG_SCHEMA).map(([k, spec]) => [k, spec.default])),
);

export function clampConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_CONFIG };
  for (const [key, spec] of Object.entries(CONFIG_SCHEMA)) {
    const val = src[key];
    if (val === undefined) continue;
    if (spec.type === 'boolean') {
      if (typeof val === 'boolean') out[key] = val;
    } else if (spec.type === 'number') {
      if (typeof val === 'number' && Number.isFinite(val)) {
        let num = spec.integer ? Math.trunc(val) : val;
        if (spec.min !== undefined) num = Math.max(spec.min, num);
        if (spec.max !== undefined) num = Math.min(spec.max, num);
        out[key] = num;
      }
    } else if (spec.type === 'string') {
      if (typeof val === 'string' && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) {
        out[key] = val.slice(0, spec.maxLength ?? 1024);
      }
    }
  }
  return out;
}

export function configFilePath(dataDir) {
  return join(resolve(dataDir), 'plugins-config', `${PLUGIN_ID}.json`);
}

export function readBrowserConfig(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    return { ...DEFAULT_CONFIG };
  }
  const file = configFilePath(dataDir);
  if (!existsSync(file)) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return clampConfig(parsed);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
