import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { catalog, checkId, readPlugin } from './catalog.mjs';
import { createPlugin } from './create.mjs';
import { validateCatalogMetadata } from './metadata.mjs';

const root = resolve(import.meta.dirname, '..');
const usage = `npm run plugin -- list [--json]
npm run plugin -- validate
npm run plugin -- create <id> [panel|service|tool]
npm run plugin -- link <id> [--root <WB_ROOT>]
npm run plugin -- unlink <id> [--root <WB_ROOT>]`;

function dataRoot(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--root' || !args[1].trim())) {
    throw new Error(usage);
  }
  const explicit = args[1] || process.env.WB_ROOT;
  if (explicit) return resolve(explicit);
  const fallback = resolve(root, '../workbench/.wb-data');
  if (!existsSync(fallback)) throw new Error('未找到 Workbench 数据目录，请设置 WB_ROOT 或指定 --root');
  return fallback;
}

function changeLink(action, id, args) {
  checkId(id);
  const source = join(root, id);
  const target = join(dataRoot(args), 'plugins', id);
  const current = lstatSync(target, { throwIfNoEntry: false });
  // 只操作直接指向本仓库的链接，源目录已移走时也可以解除旧联接。
  if (current && (!current.isSymbolicLink() ||
      relative(source, resolve(dirname(target), readlinkSync(target))) !== '')) {
    throw new Error(`拒绝操作已有目录、文件或其他来源的链接 ${target}`);
  }
  if (action === 'unlink') {
    if (current) unlinkSync(target);
    console.log(`${current ? '已解除联接' : '未联接'} ${target}`);
    return;
  }
  readPlugin(root, id);
  if (!current) {
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
  }
  console.log(`${current ? '联接已存在' : '已联接'} ${target} → ${source}`);
}

function main([command, ...args]) {
  switch (command) {
    case undefined:
    case '--help':
      return console.log(usage);
    case 'list': {
      if (args.length > 1 || (args.length && args[0] !== '--json')) break;
      const entries = catalog(root);
      if (args.length) return console.log(JSON.stringify(entries, null, 2));
      for (const { id, name, kind, version } of entries) console.log(`${id}\t${kind}\t${version}\t${name}`);
      return;
    }
    case 'validate': {
      if (args.length) break;
      const plugins = catalog(root);
      validateCatalogMetadata(root, plugins);
      return console.log(`已校验 ${plugins.length} 个插件`);
    }
    case 'create':
      if (args.length < 1 || args.length > 2) break;
      return console.log(`已创建 ${createPlugin(root, ...args)}`);
    case 'link':
    case 'unlink':
      if (!args.length) break;
      return changeLink(command, args[0], args.slice(1));
  }
  throw new Error(usage);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
