import { createHash } from 'node:crypto';

export function sha256Hex(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : Buffer.from(text)).digest('hex');
}

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 内存假项目句柄：tree/readText/stat/writeText/deleteFile/state/gitState/resolvePath，
 * 覆盖 scan/facts/plan/generate/apply/status 纯逻辑测试（不访问真实文件系统）。
 */
export function createFakeProject(filesInput, opts = {}) {
  const files = new Map();
  const dirs = new Set();
  for (const [path, raw] of Object.entries(filesInput)) {
    if (typeof raw === 'string') {
      files.set(path, { text: raw, bytes: Buffer.byteLength(raw, 'utf8'), mtimeMs: 1000 });
    } else {
      files.set(path, {
        text: raw.text ?? '',
        bytes: raw.declaredSize ?? Buffer.byteLength(raw.text ?? '', 'utf8'),
        mtimeMs: raw.mtimeMs ?? 1000,
        missingText: raw.missingText === true,
      });
    }
  }
  for (const [path] of files) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  if (opts.extraDirs) for (const d of opts.extraDirs) dirs.add(d);

  let entries = [];
  function rebuildEntries() {
    entries = [];
    for (const d of dirs) entries.push({ path: d, type: 'dir', mtimeMs: 1000 });
    for (const [path, meta] of files) {
      entries.push({ path, type: 'file', size: meta.bytes, mtimeMs: meta.mtimeMs });
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  rebuildEntries();

  const treeCalls = [];
  const readCalls = [];
  const writes = [];
  const deletes = [];
  const stateStore = new Map();
  let mtimeClock = 5000;
  const failWrites = new Set();
  const options = {
    treeTruncated: opts.treeTruncated === true,
    gitChangedPaths: opts.gitChangedPaths ?? [],
  };

  function ensureDirs(rel) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }

  function setFile(rel, text, meta = {}) {
    const content = typeof text === 'string' ? text : String(text);
    files.set(rel, {
      text: content,
      bytes: Buffer.byteLength(content, 'utf8'),
      mtimeMs: meta.mtimeMs ?? (mtimeClock += 10),
      missingText: meta.missingText === true,
    });
    ensureDirs(rel);
    rebuildEntries();
  }

  function removeFile(rel) {
    files.delete(rel);
    rebuildEntries();
  }

  function assertScope(rel, scopeDir) {
    if (scopeDir !== undefined) {
      const prefix = `${String(scopeDir).replace(/\/+$/, '')}/`;
      if (!rel.startsWith(prefix)) throw makeErr('PLUGIN_PROJECT_PATH_DENIED', 'outside scopeDir');
    }
  }

  const project = {
    hostId: 'local',
    projectPath: '/fake/project',
    writable: true,
    resolvePath(rel) {
      return `/fake/project/${rel}`;
    },
    async tree(treeOpts = {}) {
      treeCalls.push(treeOpts);
      const max = typeof treeOpts.maxEntries === 'number' ? treeOpts.maxEntries : 5000;
      const depth = typeof treeOpts.maxDepth === 'number' ? treeOpts.maxDepth : 8;
      const filtered = entries.filter((e) => e.path.split('/').length <= depth);
      return {
        entries: filtered.slice(0, max),
        truncated: options.treeTruncated || filtered.length > max,
      };
    },
    async readText(rel, readOpts = {}) {
      readCalls.push({ rel, opts: readOpts });
      const meta = files.get(rel);
      if (meta === undefined) throw makeErr('PLUGIN_PROJECT_NOT_FOUND', `missing ${rel}`);
      if (meta.missingText) throw makeErr('PLUGIN_PROJECT_IO', 'simulated read error');
      const maxBytes = typeof readOpts.maxBytes === 'number' ? readOpts.maxBytes : 1024 * 1024;
      if (meta.bytes > maxBytes) throw makeErr('PLUGIN_PROJECT_TOO_LARGE', 'too large');
      if (meta.text.includes('\0')) throw makeErr('PLUGIN_BINARY_FILE', 'binary');
      return {
        text: meta.text,
        bytes: Buffer.byteLength(meta.text, 'utf8'),
        sha256: sha256Hex(meta.text),
        mtimeMs: meta.mtimeMs,
      };
    },
    async stat(rel) {
      const meta = files.get(rel);
      if (meta === undefined) {
        if (dirs.has(rel)) return { exists: true, type: 'dir', mtimeMs: 1000 };
        return { exists: false };
      }
      return { exists: true, type: 'file', size: meta.bytes, mtimeMs: meta.mtimeMs };
    },
    async gitState() {
      return {
        isRepo: options.gitChangedPaths.length > 0,
        changedPaths: [...options.gitChangedPaths],
        truncated: false,
      };
    },
    async writeText(rel, content, writeOpts = {}) {
      assertScope(rel, writeOpts.scopeDir);
      if (failWrites.has(rel) || failWrites.has('*')) throw makeErr('PLUGIN_PROJECT_IO', `simulated write failure: ${rel}`);
      const text = String(content);
      const bytes = Buffer.byteLength(text, 'utf8');
      const maxBytes = typeof writeOpts.maxBytes === 'number' ? writeOpts.maxBytes : 512 * 1024;
      if (bytes > maxBytes) throw makeErr('PLUGIN_PROJECT_TOO_LARGE', 'too large');
      const created = !files.has(rel);
      const mtimeMs = (mtimeClock += 10);
      setFile(rel, text, { mtimeMs });
      const result = {
        path: `/fake/project/${rel}`,
        bytes,
        sha256: sha256Hex(text),
        mtimeMs,
        created,
      };
      writes.push({ rel, content: text, ...result });
      return result;
    },
    async deleteFile(rel, delOpts = {}) {
      assertScope(rel, delOpts.scopeDir);
      if (!files.has(rel)) return { deleted: false };
      const meta = files.get(rel);
      files.delete(rel);
      rebuildEntries();
      deletes.push({ rel, bytes: meta.bytes });
      return { deleted: true };
    },
    state: {
      async get(key) {
        if (!stateStore.has(key)) return null;
        try {
          return JSON.parse(stateStore.get(key));
        } catch {
          return null;
        }
      },
      async set(key, value) {
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024) {
          throw makeErr('PLUGIN_PROJECT_TOO_LARGE', 'state too large');
        }
        stateStore.set(key, text);
      },
      async delete(key) {
        stateStore.delete(key);
      },
    },
  };

  return {
    project,
    files,
    get entries() {
      return entries;
    },
    dirs,
    treeCalls,
    readCalls,
    writes,
    deletes,
    stateStore,
    options,
    failWrites,
    setFile,
    removeFile,
  };
}

/** 模拟宿主作业上下文（generate/apply 共用；暂存区在内存 Map 中） */
export function createFakeJobCtx({
  project,
  config = {},
  params = {},
  previewStaged = null,
  previewJobId = null,
  jobId = 'job_test_00000001',
  op = 'generate',
} = {}) {
  const staged = new Map();
  const progress = [];
  const consumed = [];
  const controller = new AbortController();
  if (previewStaged !== null) {
    for (const [rel, content] of Object.entries(previewStaged)) staged.set(rel, content);
  }
  const storedPreview = new Map();
  if (previewStaged !== null && previewJobId !== null) {
    for (const [rel, content] of Object.entries(previewStaged)) storedPreview.set(rel, content);
  }
  function listStagedOf(id) {
    const map = id === jobId ? staged : (id === previewJobId ? storedPreview : null);
    if (map === null) return [];
    return [...map.keys()].sort().map((rel) => ({
      path: rel,
      bytes: Buffer.byteLength(map.get(rel), 'utf8'),
      sha256: sha256Hex(map.get(rel)),
    }));
  }
  function readStagedOf(id, rel) {
    const map = id === jobId ? staged : (id === previewJobId ? storedPreview : null);
    if (map === null || !map.has(rel)) throw makeErr('PLUGIN_PROJECT_NOT_FOUND', `staged missing ${rel}`);
    return map.get(rel);
  }
  const jobCtx = {
    jobId,
    op,
    pluginId: 'repo-wiki',
    hostId: 'local',
    projectPath: '/fake/project',
    params,
    config,
    project,
    signal: controller.signal,
    progress(update) {
      progress.push(update);
    },
    async stageFile(relPath, content) {
      if (controller.signal.aborted) throw makeErr('PLUGIN_JOB_CONFLICT', 'aborted');
      staged.set(relPath, content);
      return { path: relPath, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256Hex(content) };
    },
    async listStaged(id) {
      return listStagedOf(id);
    },
    async readStaged(id, rel) {
      return readStagedOf(id, rel);
    },
    async consumeStaged(id) {
      consumed.push(id);
      if (id === previewJobId) storedPreview.clear();
      if (id === jobId) staged.clear();
    },
    _staged: staged,
    _storedPreview: storedPreview,
    _progress: progress,
    _controller: controller,
    _consumed: consumed,
  };
  return jobCtx;
}
