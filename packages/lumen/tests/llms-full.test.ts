import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDocumentSync, toHtmlSsr } from '@omnitron-dev/lumen-ast';
import {
  buildStaticSite, computeContentHash, computeSriHash, CorpusGraph, defineLumenConfig, generateLlmsFullFiles,
  generateLlmsFullTxt, generateLlmsTxt, loadCorpusFromDirectory, type CorpusDocument,
} from '../src/index.js';
import { verifyGeneration } from '../src/ssg/publish-generation.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lumen-llms-'));
  roots.push(root);
  mkdirSync(join(root, 'docs'));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const prefix = '# Complete Knowledge Graph Corpus\n\n';
const separator = '\n\n---\n\n';
const site = { title: 'Reference', url: 'https://example.org/', baseUrl: 'docs' };
const config = (maxBytes = 4096, locales = ['en']) => defineLumenConfig({
  ...site, locales, llmsFull: { mode: 'split', maxBytes },
});
function document(id: string, source?: string, extra?: Partial<CorpusDocument>): CorpusDocument {
  return { id, title: id, path: id + '.md', hash: id, anchors: [], mathObjects: [], backlinks: [],
    ...(source !== undefined && { ast: parseDocumentSync(source) }), ...extra };
}
function corpus(...docs: CorpusDocument[]) {
  const graph = new CorpusGraph();
  for (const doc of docs) graph.addDocument(doc);
  return graph;
}

describe('LLM text files', () => {
  it('preserves single mode bytes, including headings for documents without an AST', async () => {
    const graph = corpus(
      document('next', '# Next\n\nDetails.', { relations: { dependsOn: ['base'] } }),
      document('base', undefined, { title: 'Начало', path: '/local/path.md', routePath: '/start' }),
    );
    const normal = defineLumenConfig(site);
    const single = defineLumenConfig({ ...site, llmsFull: { mode: 'single' } });
    const expected = prefix + '# Начало' + separator + '# Next\n\nDetails.';
    const index = '# Reference\n\n> High performance documentation system for modern scientific and engineering projects.' +
      '\n\n## Documentation Index\n- [next](https://example.org/docs/next.md): Details.' +
      '\n- [Начало](https://example.org/docs/start.md): Начало';
    for (const mode of [normal, single]) {
      expect(generateLlmsFullFiles(graph, mode)).toEqual({ root: expected, parts: new Map() });
      expect(generateLlmsTxt(graph, mode)).toBe(index);
    }
    expect(generateLlmsFullTxt(graph, config(1))).toBe(expected);
    const files = generateLlmsFullFiles(graph, config());
    expect(files.parts.get('llms-full/en/0001.txt')).toBe(expected);
    expect(files.root).toContain('Начало – next');
    expect(generateLlmsTxt(graph, config())).toContain('](https://example.org/docs/llms-full.txt)');
    expect(generateLlmsTxt(graph, config())).toContain('[Начало](https://example.org/docs/start.md)');
    const output = await buildStaticSite(graph, single);
    expect(output.llmsFullTxt).toBe(expected);
    expect(output.manifest['llms-full.txt']).toBe('llms-full.txt');
  });

  it('counts every UTF-8 byte of the prefix, separator and whole documents', () => {
    const body = 'Ё界🚀'.repeat(60);
    const graph = corpus(document('first', body), document('second', body));
    const single = prefix + body;
    const joined = single + separator + body;
    const bytes = Buffer.byteLength(joined);
    const full = generateLlmsFullFiles(graph, config(bytes));
    expect([...full.parts.values()]).toEqual([joined]);
    expect(full.root).toContain(`(${bytes} bytes)`);
    const split = generateLlmsFullFiles(graph, config(bytes - 1));
    expect([...split.parts.values()]).toEqual([single, single]);
    expect([...generateLlmsFullFiles(graph, config(Buffer.byteLength(single))).parts.values()]).toEqual([single, single]);
    expect(() => generateLlmsFullFiles(graph, config(Buffer.byteLength(single) - 1)))
      .toThrow(`first (en) requires at least ${Buffer.byteLength(single)} UTF-8 bytes`);
    const small = corpus(document('short', 'x'));
    const catalog = generateLlmsFullFiles(small, config());
    const limit = Buffer.byteLength(catalog.root);
    expect(generateLlmsFullFiles(small, config(limit))).toEqual(catalog);
    expect(() => generateLlmsFullFiles(small, config(limit - 1))).toThrow(`index requires ${limit} UTF-8 bytes`);
  });

  it('groups one topological order by configured language including cycles, with no empty groups', () => {
    const options = config(4096, ['pt-br', 'en', 'zh-tw', 'de']);
    const graph = corpus(
      document('last', 'fim', { relations: { dependsOn: ['first'] } }),
      document('cycleA', 'A', { locale: 'en', relations: { dependsOn: ['cycleB'] } }),
      document('chinese', '文', { locale: 'zh-TW' }),
      document('first', 'início', { locale: 'pt-BR' }),
      document('cycleB', 'B', { locale: 'en', relations: { dependsOn: ['cycleA'] } }),
    );
    const files = generateLlmsFullFiles(graph, options);
    expect([...files.parts]).toEqual([
      ['llms-full/pt-br/0001.txt', prefix + 'início' + separator + 'fim'],
      ['llms-full/en/0001.txt', prefix + 'A' + separator + 'B'],
      ['llms-full/zh-tw/0001.txt', prefix + '文'],
    ]);
    expect(files.root).toContain('## pt-br (2 documents)');
    expect(files.root).not.toContain('## de');
    for (const [path, content] of files.parts) {
      expect(files.root).toContain(`](https://example.org/docs/${path}) (${Buffer.byteLength(content)} bytes)`);
    }
    expect(generateLlmsFullFiles(graph, options)).toEqual(files);
    expect(generateLlmsFullFiles(corpus(), options)).toEqual({ root: '# Full text index by language and part', parts: new Map() });
    expect(generateLlmsFullTxt(corpus(), options)).toBe(prefix.trim());
  });

  it('supports sixteen locales in one pass and calls documentIndex once per visible document', () => {
    const locales = ['en', 'ru', 'ar', 'fr', 'pt-br', 'de', 'ja', 'ko', 'tr', 'uk', 'it', 'nl', 'es', 'zh-tw', 'zh-cn', 'hi'];
    const graph = corpus(...locales.map(locale => document(locale, 'A', { locale })));
    const seen: string[] = [];
    const files = generateLlmsFullFiles(graph, {
      ...config(8192, locales), documentIndex: ({ document: doc }) => { seen.push(doc.id); return undefined; },
    });
    expect(seen).toEqual(locales);
    expect([...files.parts.keys()]).toEqual(locales.map(locale => `llms-full/${locale}/0001.txt`));
  });

  it('keeps code blocks intact and renders title markup as text in the catalog', () => {
    const block = '```js\n' + 'let x = 42;\n'.repeat(40) + '```';
    const first = document('one', block, { title: 'A\n\n[wrong](invalid)' });
    const second = document('two', block, { title: '<a href="invalid">link</a>' });
    const files = generateLlmsFullFiles(corpus(first, second), config(600));
    expect([...files.parts.values()]).toEqual([prefix + block, prefix + block]);
    const rendered = toHtmlSsr(parseDocumentSync(files.root));
    expect(rendered.match(/<a href="[^"]+"/g)).toEqual([
      '<a href="https://example.org/docs/llms-full/en/0001.txt"',
      '<a href="https://example.org/docs/llms-full/en/0002.txt"',
    ]);
    expect(rendered).toContain('[wrong](invalid)');
    expect(rendered).toContain('&lt;a href=');
    expect(files.root.match(/^- /gm)).toHaveLength(2);
  });

  it('validates strict options, distinct canonical language tags and document membership', () => {
    for (const maxBytes of [undefined, 0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => defineLumenConfig({ ...site, llmsFull: { mode: 'split', maxBytes: maxBytes! } })).toThrow(/maxBytes/);
    }
    const extra = { mode: 'single' as const, maxBytes: 4096 };
    expect(() => defineLumenConfig({ ...site, llmsFull: extra })).toThrow(/maxBytes/);
    for (const locales of [[], ['pt-br', 'pt-BR'], ['iw', 'he'], [''], ['../escape'], ['%2f'], ['en/gb'], ['en_GB']]) {
      expect(() => config(1024, locales)).toThrow(/locale/i);
    }
    expect(() => defineLumenConfig({ ...site, defaultLocale: 'de', locales: ['en'], llmsFull: { mode: 'split', maxBytes: 4096 } }))
      .toThrow(/defaultLocale/);
    expect(() => generateLlmsFullFiles(corpus(document('home', 'Hi', { locale: 'de' })), config())).toThrow(/Unsupported.*de/);
    expect(() => generateLlmsFullFiles(corpus(document('home', 'Hi', { locale: '..' })), config())).toThrow(/locale/);
  });

  it('omits private documents and titles inferred before a restricted heading was removed', async () => {
    const rootDir = fixture();
    const hidden = '# HIDDEN_FIRST {access="confidential"}\n\nHIDDEN_BODY [Secret](/HIDDEN_TARGET)\n\n';
    writeFileSync(join(rootDir, 'docs/story.md'), hidden + '# Public\n\nVisible.');
    writeFileSync(join(rootDir, 'docs/empty.md'), hidden);
    writeFileSync(join(rootDir, 'docs/title.md'), '---\ntitle: Explicit\n---\n' + hidden + '# Other');
    writeFileSync(join(rootDir, 'docs/HIDDEN_ROUTE.md'), '---\ntitle: HIDDEN_TITLE\naccess: confidential\n---\nHIDDEN_DOCUMENT');
    const options = config();
    const { graph } = await loadCorpusFromDirectory(rootDir, options);
    expect(graph.getDocument('story')!.title).toContain('HIDDEN_FIRST');
    const listing = generateLlmsTxt(graph, options);
    expect(listing).toContain('[Public]');
    expect(listing).toContain('[empty]');
    expect(listing).toContain('[Explicit]');
    const files = generateLlmsFullFiles(graph, options);
    const build = await buildStaticSite(graph, options, { rootDir });
    expect(build.llmsFullTxt).toEqual(files.root);
    expect(build.llmsTxt).toEqual(listing);
    expect([listing, files.root, ...files.parts.values(), ...build.mirrors.values()].join('\n')).not.toContain('HIDDEN');
    expect([...files.parts.values()].join('')).toContain('Visible.');
    expect(generateLlmsTxt(graph, options, { roles: ['admin'] })).toContain('HIDDEN_FIRST');
    const direct = corpus(document('standalone', hidden + '# Visible', { title: 'HIDDEN_FIRST' }));
    expect(generateLlmsFullFiles(direct, options).root).toContain('— Visible');
    expect(generateLlmsTxt(direct, options)).not.toContain('HIDDEN');
  });

  it('publishes the very same resolved Markdown, inventories every part and drops old generations', async () => {
    const rootDir = fixture();
    const outDir = join(rootDir, 'out');
    const opts = { rootDir, outDir, writeToDisk: true };
    const single = defineLumenConfig(site);
    const first = document('a', '# A', { routePath: '/' });
    const second = document('b', '# B\n\nКонтент.', { routePath: '/manual', locale: 'ru' });
    const graph = corpus(first, second);
    const seen: string[] = [];
    const split = defineLumenConfig({
      ...site, locales: ['en', 'ru'], llmsFull: { mode: 'split', maxBytes: 2048 },
      documentIndex: ({ document }) => {
        seen.push(document.id);
        return document.id === 'a' ? ['b'] : undefined;
      },
    });
    const read = (path: string) => readFileSync(join(outDir, path), 'utf8');
    await buildStaticSite(graph, single, opts);
    const original = read('llms-full.txt');
    expect(existsSync(join(outDir, 'llms-full'))).toBe(false);
    const build = await buildStaticSite(graph, split, opts);
    expect(seen).toEqual(['a', 'b']);
    const proof = verifyGeneration(outDir);
    expect(read('llms-full.txt')).toBe(build.llmsFullTxt);
    expect(read('llms-full.txt')).not.toContain('Контент');
    expect(read('llms.txt')).toContain('https://example.org/docs/llms-full.txt');
    expect(read('index.md')).toContain('[b](/docs/manual)');
    for (const [lang, mirror] of [['en', 'index.md'], ['ru', 'manual.md']] as const) {
      const path = `llms-full/${lang}/0001.txt`;
      const content = prefix + read(mirror).trim();
      expect(read(path)).toBe(content);
      expect(build.assets.get(path)).toBe(content);
      expect(build.writtenFiles).toContain(path);
      expect(build.manifest[path]).toEqual({
        path, sizeBytes: Buffer.byteLength(content), sri: computeSriHash(content), hash: computeContentHash(content),
      });
      expect(proof.files[path]).toEqual({ bytes: Buffer.byteLength(content), sha256: computeContentHash(content, 0) });
    }
    await buildStaticSite(graph, split, opts);
    expect(verifyGeneration(outDir)).toEqual(proof);
    await expect(buildStaticSite(graph, config(32, ['en', 'ru']), opts)).rejects.toThrow(/llmsFull/);
    await expect(buildStaticSite(graph, config(110, ['en', 'ru']), opts)).rejects.toThrow(/index requires/);
    const publicPart = join(rootDir, 'public/llms-full/en');
    mkdirSync(publicPart, { recursive: true });
    writeFileSync(join(publicPart, '0001.txt'), 'Unrelated public file');
    await expect(buildStaticSite(graph, { ...split, publicDir: 'public' }, opts)).rejects.toThrow(/Output collision/);
    expect(verifyGeneration(outDir)).toEqual(proof);
    await buildStaticSite(corpus(first), config(), { ...opts, previousManifest: build.manifest, carryPreviousBuildForward: true });
    expect(existsSync(join(outDir, 'llms-full/ru'))).toBe(false);
    expect(read('asset-manifest.json')).not.toContain('llms-full/ru');
    await buildStaticSite(graph, single, opts);
    expect(read('llms-full.txt')).toBe(original);
    expect(existsSync(join(outDir, 'llms-full'))).toBe(false);
    expect(Object.keys(verifyGeneration(outDir).files).some(path => path.startsWith('llms-full/'))).toBe(false);
  });

  it('refuses route, mirror directory and asset collisions even without disk output', async () => {
    for (const routePath of ['/llms-full.txt', '/llms-full/en/0001.txt', '/llms-full/en/0001%2Etxt', '/llms-full/en/0001.txt/child']) {
      await expect(buildStaticSite(corpus(document('page', '# Hello', { routePath })), config())).rejects.toThrow(/Output collision/);
    }
    const graph = corpus(document('page', '# Hello'));
    for (const path of ['llms.txt', 'llms-full.txt', 'llms-full/en', 'llms-full/en/0001.txt', 'llms-full/en/0001.txt/file']) {
      await expect(buildStaticSite(graph, config(), { clientAssets: new Map([[path, 'other']]) })).rejects.toThrow(/Output collision/);
    }
  });
});
