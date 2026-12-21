/**
 * 受限会话工件存储（FR-8、§4）：
 * - 目录：`<WB_ROOT>/sessions/<sessionId>/browser-artifacts/`（与预览目录、Profile 严格分离）；
 * - 目录权限 0700、文件原子写 0600；
 * - 硬限值：单件 ≤ 2 MiB、每会话总量 ≤ 20 MiB、保存期 24h；写入前自动清扫过期项并校验余量；
 * - 对模型仅返回会话相对工件标识（如 `browser-artifacts/shot-1.jpg`），不返回可直接经普通文件工具绕过图片授权的绝对路径。
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const MAX_ARTIFACT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SESSION_ARTIFACTS_BYTES = 20 * 1024 * 1024;
export const ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_INLINE_IMAGE_BYTES = 512 * 1024;

export function artifactsDirForSession(dataDir, sessionId) {
  return join(resolve(dataDir), 'sessions', sessionId, 'browser-artifacts');
}

export function pruneExpiredArtifacts(dir, now = Date.now()) {
  if (!existsSync(dir)) return { totalBytes: 0, removed: 0 };
  let totalBytes = 0;
  let removed = 0;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return { totalBytes: 0, removed: 0 };
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > ARTIFACT_TTL_MS) {
        unlinkSync(full);
        removed += 1;
      } else {
        totalBytes += st.size;
      }
    } catch {
      // ignore
    }
  }
  return { totalBytes, removed };
}

export function saveSessionArtifact(dataDir, sessionId, prefix, ext, content) {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  if (buf.byteLength > MAX_ARTIFACT_FILE_BYTES) {
    throw new Error(`工件大小 ${buf.byteLength} 字节超过单件上限（${MAX_ARTIFACT_FILE_BYTES} 字节）`);
  }
  const dir = artifactsDirForSession(dataDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { totalBytes } = pruneExpiredArtifacts(dir);
  if (totalBytes + buf.byteLength > MAX_SESSION_ARTIFACTS_BYTES) {
    throw new Error(`当前会话浏览器工件总大小已达上限（${MAX_SESSION_ARTIFACTS_BYTES} 字节），请清理后重试`);
  }
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'artifact';
  const safeExt = String(ext).replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'bin';
  const fileName = `${safePrefix}-${Date.now()}-${randomUUID().slice(0, 8)}.${safeExt}`;
  const target = join(dir, fileName);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, target);
    renamed = true;
    try {
      chmodSync(target, 0o600);
    } catch {
      // ignore on Windows
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
  return {
    artifactRef: `browser-artifacts/${fileName}`,
    fileName,
    bytes: buf.byteLength,
  };
}
