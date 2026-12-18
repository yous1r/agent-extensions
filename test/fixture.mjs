import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..');

// 每个用例只在自己的临时仓库和数据目录中写入，隔离开发机的 WB_ROOT。
export function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'wb plugins-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  const data = join(temp, 'data');
  cpSync(join(root, 'scripts'), join(repo, 'scripts'), { recursive: true });
  function cli(...args) {
    return execFileSync(process.execPath, ['scripts/plugin.mjs', ...args], {
      cwd: repo, env: { ...process.env, WB_ROOT: data }, encoding: 'utf8', stdio: 'pipe',
    });
  }
  return { repo, data, cli };
}
