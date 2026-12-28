import { createFakeProject, createFakeJobCtx, sha256Hex } from './helpers.mjs';
import { NATIVE_MANIFEST_STATE_KEY, runApply, runGenerate, runStatus } from '../lib/jobs.mjs';
import { DEFAULT_OUTPUT_DIR } from '../lib/paths.mjs';

export const PREVIEW_JOB_ID = 'job_preview_0001';
export const LEGACY_OUTPUT_DIR = 'docs/repo-wiki';

function withLegacyDefault(config) {
  return { ...(config ?? {}), outputDir: config?.outputDir ?? LEGACY_OUTPUT_DIR };
}

export function flowFiles() {
  return {
    'package.json': JSON.stringify({
      name: 'demo-repo',
      version: '1.0.0',
      main: 'src/index.ts',
      scripts: { test: 'vitest run', build: 'tsc' },
      dependencies: { express: '^4.18.0' },
    }),
    'src/index.ts': "import { add } from './utils/math.ts';\nexport const app = add(1, 2);\n",
    'src/utils/math.ts': 'export function add(a, b) { return a + b; }\n',
    'src/utils/logger.ts': 'export function log(x) { console.log(x); }\n',
    'src/routes.ts': 'export const routes = [];\n',
    'tests/math.test.ts': 'test("add", () => {});\n',
    'README.md': '# Demo\n',
  };
}

export function identityPii(recorder) {
  return {
    scanAsync: async (text) => {
      recorder?.push(text);
      return { text };
    },
  };
}

export function makeServices(opts = {}) {
  const requests = [];
  const piiTexts = [];
  const complete = opts.complete ?? ((req) => {
    requests.push(req);
    const title = /# 页面：(.+)/.exec(req.prompt)?.[1] ?? '页面';
    return { text: `# ${title}\n\n模拟生成内容。\n\n源码：\`src/index.ts\`。\n`, usage: { inputTokens: 10, outputTokens: 5 } };
  });
  return {
    services: {
      complete: async (req) => {
        if (opts.complete === undefined) return complete(req);
        requests.push(req);
        return complete(req);
      },
      pii: opts.pii ?? identityPii(piiTexts),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    },
    requests,
    piiTexts,
  };
}

export async function generatePreview({ fake, config = {}, services, params = {}, jobId = 'job_gen_0001' }) {
  const jobCtx = createFakeJobCtx({ project: fake.project, config: withLegacyDefault(config), params, jobId, op: 'generate' });
  const result = await runGenerate(jobCtx, services);
  return {
    result,
    staged: Object.fromEntries(jobCtx._staged),
    jobCtx,
  };
}

export async function applyPreview({
  fake,
  config = {},
  staged,
  overwritePageIds,
  previewJobId = PREVIEW_JOB_ID,
  jobId = 'job_apply_0001',
}) {
  const jobCtx = createFakeJobCtx({
    project: fake.project,
    config: withLegacyDefault(config),
    params: { previewJobId, ...(overwritePageIds === undefined ? {} : { overwritePageIds }) },
    previewStaged: staged,
    previewJobId,
    jobId,
    op: 'apply',
  });
  const result = await runApply(jobCtx);
  return { result, jobCtx };
}

export async function queryStatus({ fake, config = {} }) {
  const controller = new AbortController();
  return runStatus({
    method: 'status',
    hostId: 'local',
    projectPath: '/fake/project',
    params: {},
    config: withLegacyDefault(config),
    project: fake.project,
    signal: controller.signal,
  });
}

export function wikiFile(fake, file, config = {}) {
  const outputDir = config.outputDir ?? 'docs/repo-wiki';
  return fake.files.get(`${outputDir}/${file}`);
}

export function wikiText(fake, file, config = {}) {
  return wikiFile(fake, file, config)?.text;
}

export function writeWiki(fake, file, text, config = {}) {
  const outputDir = config.outputDir ?? 'docs/repo-wiki';
  fake.setFile(`${outputDir}/${file}`, text, { mtimeMs: Date.now() });
}

export function parseWikiManifest(fake, config = {}) {
  const state = (config.outputDir === DEFAULT_OUTPUT_DIR) ? JSON.parse(fake.stateStore.get(NATIVE_MANIFEST_STATE_KEY) ?? 'null') : null;
  const text = state?.text ?? wikiText(fake, 'manifest.json', config);
  if (typeof text !== 'string') return null;
  return JSON.parse(text);
}

export { createFakeProject, sha256Hex };
