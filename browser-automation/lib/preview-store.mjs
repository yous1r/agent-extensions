/**
 * 版本化实时预览帧存储（P1-3）：
 * - 目录：`<WB_ROOT>/plugin-state/browser-automation/sessions/<sessionId>/`；
 * - 先原子写不可变 `frame-<instanceId>-<frameSeq>.jpg`，再原子替换 `state.json`
 *   作为唯一发布点，避免前端两个 HTTP 请求读到旧图配新状态；
 * - 与上一帧字节完全相同的静止画面只刷新状态元数据、不推进帧号，避免客户端无谓换帧重绘；
 * - 保留最近若干帧（默认 8 帧）并自动回收更早的旧帧，避免客户端先读 state.json 再取帧时
 *   因新帧快速推进导致目标帧被提前删除（404 闪烁）；停采或销毁时清理预览目录。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PLUGIN_ID } from './config.mjs';

function writeAtomicSync(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmp, file);
        renamed = true;
        return;
      } catch (err) {
        const code = err?.code;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || attempt === 4) throw err;
        const until = Date.now() + (attempt + 1) * 2;
        while (Date.now() < until) { /* short backoff */ }
      }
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
}

export function previewSessionDir(dataDir, sessionId) {
  return join(resolve(dataDir), 'plugin-state', PLUGIN_ID, 'sessions', sessionId);
}

export function createPreviewStore(dataDir, sessionId, instanceId) {
  const dir = previewSessionDir(dataDir, sessionId);
  const MAX_RETAINED_FRAMES = 8;
  let frameSeq = 0;
  let lastFrameFile = null;
  const recentFrameFiles = [];
  let lastJpegBuffer = null;
  let closed = false;

  function ensureDir() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  function pruneOldFrames() {
    if (!existsSync(dir)) return;
    const keep = new Set(recentFrameFiles.filter(Boolean));
    try {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('frame-') || !name.endsWith('.jpg')) continue;
        if (keep.has(name)) continue;
        try {
          unlinkSync(join(dir, name));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  function publishStateOnly(statePayload) {
    if (closed) return;
    ensureDir();
    const fullState = {
      ...statePayload,
      sessionId,
      instanceId,
      frameSeq,
      frameFile: lastFrameFile,
      updatedAt: new Date().toISOString(),
    };
    writeAtomicSync(join(dir, 'state.json'), JSON.stringify(fullState), 0o600);
  }

  return {
    get frameSeq() {
      return frameSeq;
    },
    get frameFile() {
      return lastFrameFile;
    },

    publishFrameAndState(jpegBuffer, statePayload) {
      if (closed) return null;
      const incoming = Buffer.isBuffer(jpegBuffer) ? jpegBuffer : Buffer.from(jpegBuffer ?? []);
      // 画面字节完全相同（静止页重复采样）只刷新元数据，不推进帧号，避免前端反复换帧
      if (lastJpegBuffer !== null && lastJpegBuffer.length === incoming.length && lastJpegBuffer.equals(incoming)) {
        publishStateOnly(statePayload);
        return null;
      }
      ensureDir();
      const nextSeq = frameSeq + 1;
      const frameFile = `frame-${instanceId}-${nextSeq}.jpg`;
      // 1) 先原子写不可变帧文件，失败绝不推进 state.json
      writeAtomicSync(join(dir, frameFile), incoming, 0o600);
      // 2) 再原子替换 state.json 作为唯一发布点
      frameSeq = nextSeq;
      lastFrameFile = frameFile;
      lastJpegBuffer = Buffer.from(incoming);
      recentFrameFiles.push(frameFile);
      while (recentFrameFiles.length > MAX_RETAINED_FRAMES) recentFrameFiles.shift();
      const fullState = {
        ...statePayload,
        sessionId,
        instanceId,
        frameSeq,
        frameFile,
        updatedAt: new Date().toISOString(),
      };
      writeAtomicSync(join(dir, 'state.json'), JSON.stringify(fullState), 0o600);
      pruneOldFrames();
      return { frameSeq, frameFile };
    },

    publishStateOnly,

    clearFrames() {
      lastFrameFile = null;
      lastJpegBuffer = null;
      recentFrameFiles.length = 0;
      pruneOldFrames();
    },

    cleanup() {
      closed = true;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}
