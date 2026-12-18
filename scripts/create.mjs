import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkId } from './catalog.mjs';
import { registerPluginMetadata } from './metadata.mjs';

const json = value => `${JSON.stringify(value, null, 2)}\n`;

function template(id, kind) {
  switch (kind) {
    case 'panel': {
      const type = `plugin-${id}`;
      return {
        fields: { contributes: { panels: [{ type, title: id, html: 'panel.html' }] } },
        file: 'panel.html',
        source: `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${id}</title>
<style>body { color-scheme: light dark; font: 16px system-ui; padding: 1rem; }</style>
<h1>${id}</h1>
<p>面板已加载。</p>
</html>
`,
        usage: `在场景布局中引用面板类型 \`${type}\`，打开后应显示“面板已加载”。`,
        test: `import { readFileSync } from 'node:fs';

test('面板包含插件标题', () => {
  const html = readFileSync(new URL('../panel.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<h1>${id}</h1>'));
});`,
      };
    }
    case 'service':
      return {
        fields: { entry: 'index.mjs', permissions: ['session'] },
        file: 'index.mjs',
        source: `export function activate(ctx) {
  const off = ctx.sessions.onTurnComplete(() => ctx.logger.info('[${id}] 对话轮次已完成'));
  return { dispose: off };
}
`,
        usage: '每轮对话结束后在 daemon 日志中输出完成提示，停止服务时取消订阅。',
        test: `import { activate } from '../index.mjs';

test('完成轮次时记录日志，停止时取消订阅', () => {
  let listener;
  const logs = [];
  const service = activate({
    sessions: { onTurnComplete(fn) { listener = fn; return () => { listener = undefined; }; } },
    logger: { info: message => logs.push(message) },
  });
  listener();
  assert.equal(logs.length, 1);
  service.dispose();
  assert.equal(listener, undefined);
});`,
      };
    case 'tool': {
      const name = `hello_${id.replaceAll('-', '_')}`;
      return {
        fields: { contributes: { agentExtension: 'extension.mjs' } },
        file: 'extension.mjs',
        source: `export default function register(pi) {
  pi.registerTool({
    name: '${name}',
    label: '${id}',
    description: '返回 ${id} 的问候语',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { content: [{ type: 'text', text: '你好，来自 ${id}！' }], details: {} };
    },
  });
}
`,
        usage: `新建 Pi 会话并调用 \`${name}\`，工具会返回问候语。`,
        test: `import register from '../extension.mjs';

test('工具注册并返回问候语', async () => {
  let tool;
  register({ registerTool(value) { tool = value; } });
  assert.equal(tool.name, '${name}');
  const result = await tool.execute('test', {});
  assert.equal(result.content[0].text, '你好，来自 ${id}！');
});`,
      };
    }
    default:
      throw new Error('可用模板为 panel、service、tool');
  }
}

export function createPlugin(root, id, kind = 'panel') {
  checkId(id);
  const { fields, file, source, usage, test } = template(id, kind);
  const version = '0.1.0';
  const dir = join(root, id);
  mkdirSync(dir); // 非递归创建，同名目录或联接一律保留。
  mkdirSync(join(dir, 'test'));
  const write = (path, content) => writeFileSync(join(dir, path), content, { flag: 'wx' });
  write(file, source);
  write('package.json', json({
    name: `workbench-plugin-${id}`,
    version,
    private: true,
    type: 'module',
    description: usage,
    license: 'MIT',
    keywords: ['workbench-plugin', kind],
    scripts: { test: 'node --test "test/*.test.mjs"' },
  }));
  write('README.md', `# ${id}\n\n${usage}\n\n入口为 \`${file}\`。在本目录执行 \`npm test\` 运行测试。\n`);
  write(`test/${id}.test.mjs`, `import assert from 'node:assert/strict';\nimport test from 'node:test';\n${test}\n`);
  write('manifest.json', json({ id, kind, apiVersion: 1, version, name: id, ...fields }));
  registerPluginMetadata(root, id, {
    name: id,
    nameEn: id,
    description: usage,
    descriptionEn: `${id} (${kind} plugin for Workbench).`,
    tags: [kind],
    license: 'MIT',
  });
  return dir;
}
