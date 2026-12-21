import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isValidSemver } from './semver.mjs';

// 与 Workbench 的资源路由保持一致，另排除 Windows 设备名。
export function checkId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(id) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) {
    throw new Error(`无效插件 id ${id}，请使用 2–41 位小写字母、数字和连字符，以字母或数字开头`);
  }
}

const kinds = new Set(['panel', 'tool', 'skill', 'provider', 'scene-template', 'theme', 'service']);
const permissions = new Set(['fs:read', 'fs:write', 'proc:spawn', 'net', 'git', 'session']);
const builtins = new Set(['chat', 'file-tree', 'review', 'memory', 'pii', 'git', 'terminal', 'cost',
  'creator-studio', 'subagents', 'plugins', 'app-drawer']);

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

const text = value => typeof value === 'string' && value.trim().length > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkFile(dir, field, path, extension) {
  requireValue(text(path) && path === path.trim() && extension.test(path) &&
    !path.includes('..') && !/[\\:?#\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.'), `${field} 路径或扩展名无效 (${path})`);
  const file = join(dir, path);
  const rel = relative(realpathSync(dir), realpathSync(file));
  requireValue(!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && statSync(file).isFile(),
    `${field} 必须指向插件目录内的文件 (${path})`);
  return file;
}

function readJson(dir, name) {
  const file = checkFile(dir, name, name, /\.json$/);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${name} 读取失败，${error.message}`);
  }
}

function checkContributions(dir, contributes, panelTypes, overlayIds) {
  requireValue(record(contributes), 'contributes 必须是对象');
  const { panels = [], chatOverlays = [], agentExtension, skills = [] } = contributes;
  requireValue(Array.isArray(panels) && Array.isArray(chatOverlays) && Array.isArray(skills),
    'panels、chatOverlays 和 skills 必须是数组');
  if (agentExtension !== undefined) checkFile(dir, 'agentExtension', agentExtension, /\.(?:[cm]?js|ts)$/i);
  const seenSkills = new Set();
  for (const skill of skills) {
    requireValue(text(skill) && skill === skill.trim() && !seenSkills.has(skill), `skills 包含无效或重复项 (${skill})`);
    const parts = skill.split('/');
    requireValue(parts[parts.length - 1] === 'SKILL.md', `skills 每项必须显式指向单个 SKILL.md 文件 (${skill})`);
    checkFile(dir, 'skills', skill, /(?:^|\/)SKILL\.md$/);
    seenSkills.add(skill);
  }
  for (const panel of panels) {
    requireValue(text(panel?.type) && text(panel.title), '面板缺少 type 或 title');
    requireValue(!panelTypes.has(panel.type), `面板 type 重复或与内置面板冲突 (${panel.type})`);
    panelTypes.add(panel.type);
    requireValue(panel.module !== undefined || panel.html !== undefined, `${panel.type} 缺少 module 或 html`);
    if (panel.module !== undefined) checkFile(dir, 'panel.module', panel.module, /\.js$/i);
    if (panel.html !== undefined) checkFile(dir, 'panel.html', panel.html, /\.html$/i);
    if (panel.defaultSize !== undefined) {
      requireValue(Number.isFinite(panel.defaultSize?.w) && Number.isFinite(panel.defaultSize?.h), '面板 defaultSize 需要数值 w 和 h');
    }
  }
  for (const overlay of chatOverlays) {
    requireValue(text(overlay?.id) && text(overlay.title), '浮层缺少 id 或 title');
    const id = overlay.id.trim();
    requireValue(!overlayIds.has(id), `浮层 id 重复 (${id})`);
    overlayIds.add(id);
    requireValue(overlay.position === undefined || overlay.position === 'above-composer', `浮层 ${id} 的 position 无效`);
    checkFile(dir, 'chatOverlay.module', overlay.module, /\.js$/i);
  }
}

export function readPlugin(root, id, panelTypes = new Set(builtins), overlayIds = new Set()) {
  checkId(id);
  const dir = join(root, id);
  const manifest = readJson(dir, 'manifest.json');
  requireValue(record(manifest) && manifest.id === id, `manifest.id 必须与目录名 ${id} 相同`);
  requireValue(manifest.apiVersion === 1, 'apiVersion 必须为数字 1');
  requireValue(kinds.has(manifest.kind), `不支持的 kind (${manifest.kind})`);
  requireValue(text(manifest.name) && text(manifest.version), '缺少 name 或 version');
  requireValue(isValidSemver(manifest.version), `version 必须是合法 SemVer (${manifest.version})`);
  const { permissions: requested = [], contributes = {} } = manifest;
  requireValue(Array.isArray(requested) && requested.every(p => permissions.has(p)) &&
    new Set(requested).size === requested.length, 'permissions 包含未知或重复的权限');
  if (manifest.kind === 'service') checkFile(dir, 'entry', manifest.entry, /\.[cm]?js$/i);
  checkContributions(dir, contributes, panelTypes, overlayIds);
  if (manifest.kind === 'panel') requireValue(contributes.panels?.length, 'panel 插件缺少 contributes.panels');
  if (lstatSync(join(dir, 'package.json'), { throwIfNoEntry: false })) {
    const pkg = readJson(dir, 'package.json');
    requireValue(pkg?.version === manifest.version, 'package.json 与 manifest.json 的 version 不一致');
  }
  return manifest;
}

// 仅遍历一级目录。列出和检查插件时不执行入口代码。
export function catalog(root) {
  const panels = new Set(builtins);
  const overlays = new Set();
  const plugins = [];
  const errors = [];
  for (const name of readdirSync(root).sort()) {
    if (name.startsWith('.')) continue;
    const dir = join(root, name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (!lstatSync(join(dir, 'manifest.json'), { throwIfNoEntry: false }) &&
        !lstatSync(join(dir, 'package.json'), { throwIfNoEntry: false })) continue;
    try {
      plugins.push(readPlugin(root, name, panels, overlays));
    } catch (error) {
      errors.push(`${name} — ${error.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  if (!plugins.length) throw new Error('仓库里没有插件');
  return plugins;
}
