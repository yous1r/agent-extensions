import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MANIFEST_MAX_BYTES,
  MANIFEST_SCHEMA_VERSION,
  MAX_SOURCES_PER_PAGE,
  computeFileSetDigest,
  computeSourceSetDigest,
  createEmptyManifest,
  createPageEntry,
  findManagedPage,
  hashContent,
  isManagedFile,
  normalizeSources,
  parseManifest,
  serializeManifest,
} from '../lib/manifest.mjs';
import { RepoWikiError } from '../lib/paths.mjs';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function validManifest(overrides = {}) {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generator: { pluginId: 'repo-wiki', pluginVersion: '0.1.0', templateVersion: 1, promptVersion: 1 },
    lastAppliedAt: '2026-12-26T00:00:00.000Z',
    lastModel: null,
    pages: [
      {
        id: 'overview',
        file: 'overview.md',
        title: '项目概览',
        kind: 'fact',
        generatedBy: 'static',
        model: null,
        templateVersion: 1,
        generatedAt: '2026-12-26T00:00:00.000Z',
        contentHash: HEX_A,
        bytes: 100,
        sources: [{ path: 'package.json', sha256: HEX_B, bytes: 10 }],
        sourceSetDigest: HEX_A,
        factsDigest: HEX_B,
      },
    ],
    ...overrides,
  };
}

test('parseManifest：missing/corrupt/unsupported 与宽松读取（未知字段忽略、默认值、排序）', () => {
  assert.deepEqual(parseManifest(undefined), { status: 'missing', manifest: null });
  assert.deepEqual(parseManifest(null), { status: 'missing', manifest: null });
  assert.deepEqual(parseManifest(''), { status: 'missing', manifest: null });
  assert.equal(parseManifest('{bad json').status, 'corrupt');
  assert.equal(parseManifest({ schemaVersion: 2, pages: [] }).status, 'unsupported');
  assert.equal(parseManifest({ schemaVersion: 1, pages: 'nope' }).status, 'corrupt');
  assert.equal(parseManifest({ schemaVersion: 1, pages: [] }).status, 'ok');

  const parsed = parseManifest({
    schemaVersion: 1,
    futureField: 'ignored',
    generator: { pluginVersion: '9.9.9', extra: 1 },
    pages: [
      {
        id: 'zeta',
        file: 'structure.md',
        title: '结构',
        kind: 'fact',
        generatedBy: 'static',
        generatedAt: '2026-12-26T00:00:00.000Z',
        contentHash: HEX_A,
        unknownPageField: true,
      },
      {
        id: 'alpha',
        file: 'overview.md',
        title: '概览',
        kind: 'fact',
        generatedBy: 'static',
        generatedAt: '2026-12-26T00:00:00.000Z',
        contentHash: HEX_B,
        bytes: 5,
        sources: [{ path: 'a.ts', sha256: null, bytes: 5, skipped: 'binary' }, { path: '../bad', sha256: null, bytes: 1 }, 'bad'],
        factsDigest: null,
      },
    ],
  });
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.manifest.pages[0].id, 'alpha');
  assert.equal(parsed.manifest.pages[1].id, 'zeta');
  assert.equal(parsed.manifest.pages[0].model, null);
  assert.equal(parsed.manifest.pages[0].templateVersion, 1);
  assert.equal(parsed.manifest.pages[0].sourceSetDigest, null);
  assert.deepEqual(parsed.manifest.pages[0].sources, [{ path: 'a.ts', sha256: null, bytes: 5, skipped: 'binary' }]);
  assert.equal(parsed.manifest.generator.pluginVersion, '9.9.9');
  assert.equal(parsed.manifest.generator.templateVersion, 1);
  assert.equal('futureField' in parsed.manifest, false);
  assert.equal('unknownPageField' in parsed.manifest.pages[1], false);
});

test('parseManifest：非法页面路径/哈希/重复 id 与文件均判 corrupt', () => {
  const base = validManifest();
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], file: 'manifest.json' }] }).status, 'corrupt');
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], file: '../evil.md' }] }).status, 'corrupt');
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], contentHash: 'xyz' }] }).status, 'corrupt');
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], kind: 'other' }] }).status, 'corrupt');
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], generatedBy: 'llm' }] }).status, 'corrupt');
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], id: '../bad' }] }).status, 'corrupt');
  assert.equal(
    parseManifest({ ...base, pages: [{ ...base.pages[0] }, { ...base.pages[0], file: 'structure.md' }] }).status,
    'corrupt',
  );
  assert.equal(
    parseManifest({ ...base, pages: [{ ...base.pages[0] }, { ...base.pages[0], id: 'other' }] }).status,
    'corrupt',
  );
  assert.equal(parseManifest({ ...base, pages: [{ ...base.pages[0], model: 'x/y' }] }).status, 'ok');
});

test('createEmptyManifest / serializeManifest：规范化、往返解析与 512 KiB 硬上限', () => {
  const empty = createEmptyManifest({ pluginVersion: '0.1.0', templateVersion: 2, promptVersion: 3 });
  assert.deepEqual(empty.pages, []);
  assert.equal(empty.generator.templateVersion, 2);
  assert.equal(empty.generator.promptVersion, 3);
  const text = serializeManifest(empty);
  const parsed = parseManifest(text);
  assert.equal(parsed.status, 'ok');
  assert.deepEqual(parsed.manifest, empty);

  const entry = createPageEntry({
    id: 'architecture',
    file: 'architecture.md',
    title: '架构总览',
    kind: 'narrative',
    generatedBy: 'model',
    model: 'provider/model',
    templateVersion: 1,
    generatedAt: '2026-12-26T00:00:00.000Z',
    contentHash: HEX_A,
    bytes: 123,
    sources: [],
    factsDigest: HEX_B,
  });
  assert.equal(entry.model, 'provider/model');
  assert.equal(entry.kind, 'narrative');

  // 构造超 512 KiB 的清单：80 页 × 80 条较长 source path
  const manyPages = [];
  for (let p = 0; p < 80; p += 1) {
    const sources = [];
    for (let s = 0; s < MAX_SOURCES_PER_PAGE; s += 1) {
      sources.push({ path: `src/feature-${p}/module-${s}/very-long-file-name-${'x'.repeat(120)}.ts`, sha256: HEX_A, bytes: 1000 });
    }
    manyPages.push({
      id: `page-${p}`,
      file: `page-${p}.md`,
      title: `页面 ${p}`,
      kind: 'fact',
      generatedBy: 'static',
      generatedAt: '2026-12-26T00:00:00.000Z',
      contentHash: HEX_A,
      sources,
    });
  }
  const big = validManifest({ pages: manyPages });
  assert.throws(
    () => serializeManifest(big),
    (err) => err instanceof RepoWikiError && err.code === 'MANIFEST_TOO_LARGE',
  );
  assert.ok(MANIFEST_MAX_BYTES === 512 * 1024);
});

test('sources 规范化/上限、sourceSetDigest 与受管文件判定', () => {
  const raw = [];
  for (let i = 0; i < 100; i += 1) {
    raw.push({ path: `src/f${String(i).padStart(3, '0')}.ts`, sha256: i % 2 === 0 ? HEX_A : null, bytes: i });
  }
  const normalized = normalizeSources(raw);
  assert.equal(normalized.length, MAX_SOURCES_PER_PAGE);
  assert.equal(normalized[0].path, 'src/f000.ts');
  assert.equal(normalized.every((s) => !s.path.includes('..')), true);
  assert.equal(new Set(normalized.map((s) => s.path)).size, normalized.length);

  const a = computeSourceSetDigest([
    { path: 'b.ts', sha256: HEX_A, bytes: 2 },
    { path: 'a.ts', sha256: HEX_B, bytes: 1 },
  ]);
  const b = computeSourceSetDigest([
    { path: 'a.ts', sha256: HEX_B, bytes: 1 },
    { path: 'b.ts', sha256: HEX_A, bytes: 2 },
  ]);
  assert.equal(a, b);
  assert.notEqual(
    a,
    computeSourceSetDigest([{ path: 'a.ts', sha256: HEX_A, bytes: 1 }, { path: 'b.ts', sha256: HEX_A, bytes: 2 }]),
  );
  assert.equal(computeFileSetDigest([{ path: 'a.ts', sha256: HEX_A, bytes: 1 }]), computeSourceSetDigest([{ path: 'a.ts', sha256: HEX_A, bytes: 1 }]));

  const manifest = validManifest().pages ? { schemaVersion: 1, pages: [createPageEntry(validManifest().pages[0])] } : null;
  assert.equal(findManagedPage(manifest, 'overview.md')?.id, 'overview');
  assert.equal(isManagedFile(manifest, 'overview.md'), true);
  assert.equal(isManagedFile(manifest, 'manifest.json'), true);
  assert.equal(isManagedFile(manifest, 'other.md'), false);
  assert.equal(hashContent('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
});
