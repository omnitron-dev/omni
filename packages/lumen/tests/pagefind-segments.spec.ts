import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pagefind from 'pagefind';
import { parseDocumentSync } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../src/config/define.js';
import { CorpusGraph } from '../src/corpus/graph.js';
import { computeContentHash, computeSriHash } from '../src/manifest/hashing.js';
import { pagefindClients } from '../src/search/pagefind-clients.js';
import { pagefindSegmentAssets, segmentRules } from '../src/search/pagefind-segments.js';
import { buildStaticSite } from '../src/ssg/ssg-engine.js';

const phrase = 'フィールドインジェクション';
const other = 'アーティキュレーション';
const prefix = '/nested/pagefind/';
const bytes = (s: string) => new TextEncoder().encode(s);
const file = (path: string, content: Uint8Array) => ({ path, content });

afterEach(() => { vi.unstubAllGlobals(); });

describe('Japanese token boundaries', () => {
  it('keeps only minimal differences and omits conflicting spans in either input order', () => {
    // Deliberately give the generated index different boundaries from ICU.
    const text = '公\u200b園';
    const left = '東京\u200bの\u200b公\u200b園';
    expect(segmentRules([text, left, left], 'ja')).toEqual(['公|園']);
    expect(segmentRules([text, '公園', left], 'ja')).toEqual([]);
    expect(segmentRules([left, '公園', text, text], 'ja')).toEqual([]);
    expect(segmentRules([left, '公園'], 'ja')).toEqual([]);
    expect(segmentRules(['東京\u200bの\u200b公園', 'English only'], 'ja')).toEqual([]);
  });

  it('does not split a token that agrees with ICU inside a longer span', () => {
    const split = '公\u200b園';
    const intact = '東京\u200bの\u200b公園';
    expect(segmentRules([split], 'ja')).toEqual(['公|園']);
    expect(segmentRules([split, intact], 'ja')).toEqual([]);
    expect(segmentRules([intact, split, split], 'ja')).toEqual([]);
  });

  it('normalizes combining marks without joining punctuation or splitting a supplementary ideograph', () => {
    expect(segmentRules(['カ\u3099\u200bラ\u200bス', 'カ\u3099,ラ.ス', '𠮷'], 'ja')).toEqual(['ガ|ラ|ス']);
  });

  it('rejects malformed, mixed or incomplete native fragments', () => {
    const entry = file('pagefind-entry.json', bytes('{"languages":{"ja":{"page_count":1}}}'));
    const group = 'fragment/ja_group_example.pf_fragment';
    const pf = (content: string) => file(group, gzipSync(content));
    expect(() => pagefindSegmentAssets([entry])).toThrow('Incomplete');
    expect(() => pagefindSegmentAssets([entry, pf('{}')])).toThrow('format');
    expect(() => pagefindSegmentAssets([entry, pf('pagefind_dcd{"en_a":{}}')])).toThrow('Mixed');
    expect(() => pagefindSegmentAssets([entry, pf('pagefind_dcd{"ja_a":{"meta":{}}}')])).toThrow('content');
  });

  it('only publishes projected text and binds updated and removed pages to the current manifest', async () => {
    const config = defineLumenConfig({ title: 'Sample', defaultLocale: 'ja', locales: ['ja'] });
    const graph = (visible: string) => {
      const items = new CorpusGraph();
      [visible, other].forEach((text, i) => items.addDocument({
        id: String(i), path: i + '.md', title: 'Sample', anchors: [], hash: computeContentHash(text),
        mathObjects: [], backlinks: [], ast: parseDocumentSync('# 見出し\n\n' + text),
        ...(i ? { frontmatter: { access: 'confidential' } } : {}),
      }));
      return items;
    };
    const result = await buildStaticSite(graph(phrase), config);
    const paths = (site: typeof result) => [...site.assets.keys()].filter(s => s.includes('lumen-segments.'));
    const [path] = paths(result);
    expect(path).toMatch(/^pagefind\/lumen-segments\.ja\.[a-f0-9]{16}\.json$/);
    const content = String(result.assets.get(path!));
    expect(content).toContain(phrase);
    expect(content).not.toContain(other);
    expect(JSON.parse(content)).toMatchObject({
      schema: 1, language: 'ja', index: computeContentHash(result.assets.get('pagefind/pagefind-entry.json')!, 0),
    });
    const manifest = JSON.parse(String(result.assets.get('asset-manifest.json')));
    expect(manifest[path!].sri).toBe(computeSriHash(content));
    const updated = await buildStaticSite(graph(phrase + '。\n\n異なる内容'), config);
    expect(paths(updated)).not.toContain(path);
    const removed = await buildStaticSite(graph('Plain text'), config);
    expect(paths(removed)).not.toContain(path);
    const repeat = await buildStaticSite(graph(phrase), config);
    expect(paths(repeat)).toEqual([path]);
    expect(repeat.assets.get(path!)).toBe(content);
  });
});

async function build(grouped = false) {
  const { index } = await pagefind.createIndex(grouped ? { maxFragments: 1 } : {});
  if (!index) throw Error('Missing Pagefind index');
  try {
    for (const [i, locale] of ['ja', 'ja', 'ja-JP', 'en'].entries()) {
      const content = '<html lang="' + locale + '"><body>Marker ' + phrase + '</body></html>';
      expect((await index.addHTMLFile({ url: '/item-' + i, content })).errors).toEqual([]);
    }
    const { files, errors } = await index.getFiles();
    expect(errors).toEqual([]);
    const assets = pagefindSegmentAssets(files);
    const { main, worker } = pagefindClients(files, assets);
    const data = new Map(files.map(f => [prefix + f.path, f.content]));
    for (const asset of assets) data.set(prefix + asset.path, bytes(asset.content));
    return { assets, main, worker, data };
  } finally {
    await index.deleteIndex();
    await pagefind.close();
  }
}

async function client(site: Awaited<ReturnType<typeof build>>, language = 'ja') {
  const location = new URL('https://docs.example/nested/');
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', { location });
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => language }) });
  const requests: string[] = [];
  const respond = vi.fn(async (path: string) => new Response(site.data.get(path) as BodyInit));
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url, location).pathname;
    requests.push(path);
    if (!site.data.has(path)) throw Error('Unexpected request ' + path);
    return respond(path);
  });
  const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(site.main).toString('base64');
  const runtime = await import(/* @vite-ignore */ moduleUrl);
  const api = await runtime.createInstance({ basePath: '/nested/pagefind/', noWorker: true });
  return { api, respond, requests, tables: () => requests.filter(s => s.includes('lumen-segments.')) };
}

describe('generated Pagefind clients', () => {
  it('binds the worker tag, supports actual grouped fragments and coalesces concurrent loads', async () => {
    const site = await build(true);
    expect(site.assets.map(asset => asset.language)).toEqual(['ja', 'ja-jp']);
    expect([...site.data.keys()].filter(s => s.includes('/ja_group_'))).toHaveLength(1);
    expect(site.main).toContain('pagefind-worker.js?v=' + computeContentHash(site.worker, 16));
    for (const script of [site.main, site.worker]) {
      expect(script).toContain(site.assets[0]!.digest);
      expect(script).toContain('await this.lumenWords(');
    }
    const { api, tables, requests } = await client(site);
    try {
      await api.search('Marker');
      expect(tables()).toEqual([]);
      const all = await Promise.all([api.search(phrase), api.search('"' + phrase + '"')]);
      for (const batch of all) expect(batch.results).toHaveLength(2);
      await Promise.all(all[0].results.map((hit: { data(): Promise<unknown> }) => hit.data()));
      expect(requests.filter(path => path.endsWith('.pf_fragment'))).toHaveLength(1);
      await api.search(phrase);
      expect(tables()).toEqual([prefix + site.assets[0]!.path]);
    } finally { await api.destroy(); }
  });

  it.each(['en', 'ja-JP', 'ja-CA'])('uses only the index selected by Pagefind for %s', async language => {
    const site = await build();
    const { api, tables } = await client(site, language);
    try {
      await api.search(phrase);
      const key = language === 'ja-JP' ? 'ja-jp' : 'ja';
      const asset = site.assets.find(a => a.language === key)!;
      expect(tables()).toEqual(language === 'en' ? [] : [prefix + asset.path]);
    } finally { await api.destroy(); }
  });

  it('rejects altered table bytes and drops failed promises so the same dialog can recover', async () => {
    const site = await build();
    const { api, tables } = await client(site);
    const path = prefix + site.assets[0]!.path;
    try {
      site.data.set(path, bytes(site.assets[0]!.content + ' '));
      await expect(api.search(phrase)).rejects.toThrow('LUMEN_INDEX_MISMATCH');
      site.data.set(path, bytes(site.assets[0]!.content));
      expect((await api.search(phrase)).results).toHaveLength(2);
      expect(tables()).toEqual([path, path]);
    } finally { await api.destroy(); }
  });

  it('rejects an external entry from another build before fetching rules', async () => {
    const site = await build();
    const path = prefix + 'pagefind-entry.json';
    site.data.set(path, bytes(new TextDecoder().decode(site.data.get(path)) + '\n'));
    const { api, tables } = await client(site);
    try {
      await expect(api.search(phrase)).rejects.toThrow('LUMEN_INDEX_MISMATCH');
      expect(tables()).toHaveLength(0);
    } finally { await api.destroy(); }
  });

  it('retries one transient error and releases the load after a persistent outage', async () => {
    const site = await build();
    const { api, tables, respond } = await client(site);
    const outage = () => new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
    const first = respond.getMockImplementation()!;
    let remaining = 3;
    respond.mockImplementation(async path => path.includes('lumen-segments.') && remaining-- > 0
      ? outage() : first(path));
    try {
      await expect(api.search(phrase)).rejects.toThrow();
      expect(tables()).toHaveLength(2);
      expect((await api.search(phrase)).results).toHaveLength(2);
      expect(tables()).toHaveLength(4);
    } finally { await api.destroy(); }
  });

  it('preserves native fallback if Intl.Segmenter is absent at runtime or during the build', async () => {
    const site = await build();
    const { api, tables } = await client(site);
    const intl = Object.create(Intl);
    Object.defineProperty(intl, 'Segmenter', { value: undefined });
    vi.stubGlobal('Intl', intl);
    try {
      expect((await api.search(phrase)).results).toHaveLength(2);
      expect(tables()).toHaveLength(0);
      expect(pagefindSegmentAssets([file('pagefind-entry.json', bytes('{}'))])).toEqual([]);
    } finally { await api.destroy(); }
  });
});
