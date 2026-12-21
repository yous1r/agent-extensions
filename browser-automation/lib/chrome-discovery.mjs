/**
 * 跨平台控制机浏览器自动发现（Chrome / Edge / Chromium），零外部依赖、绝不自动下载。
 */
import { accessSync, constants, existsSync } from 'node:fs';
import { join } from 'node:path';

function isExecutableFile(p) {
  if (typeof p !== 'string' || p.trim() === '') return false;
  try {
    if (!existsSync(p)) return false;
    accessSync(p, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function candidateBrowserPaths({ platform = process.platform, env = process.env } = {}) {
  const candidates = [];
  if (platform === 'win32') {
    const programFiles = env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData ? [join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
      join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Chromium', 'Application', 'chrome.exe')] : []),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
    );
  }
  return candidates;
}

export function discoverBrowserExecutable({
  executablePath = '',
  env = process.env,
  platform = process.platform,
  checkExists = isExecutableFile,
} = {}) {
  const explicit = typeof executablePath === 'string' ? executablePath.trim() : '';
  if (explicit !== '') {
    if (checkExists(explicit)) return explicit;
    throw new Error(`配置的浏览器路径不存在或不可执行：${explicit}`);
  }

  const fromEnv = typeof env.WB_BROWSER_PATH === 'string' ? env.WB_BROWSER_PATH.trim() : '';
  if (fromEnv !== '') {
    if (checkExists(fromEnv)) return fromEnv;
    throw new Error(`环境变量 WB_BROWSER_PATH 指向的浏览器不可执行：${fromEnv}`);
  }

  for (const candidate of candidateBrowserPaths({ platform, env })) {
    if (checkExists(candidate)) return candidate;
  }

  throw new Error(
    '未在本机发现可用的 Chrome / Edge / Chromium 浏览器。请安装后重试，或在「设置 → 插件与扩展 → 网页自动化」中填写 executablePath。',
  );
}
