import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { gunzipSync } from 'node:zlib';
import { parseDocumentSync, toHtmlSsr } from '@omnitron-dev/lumen-ast';
import { CorpusGraph } from '../src/corpus/graph.js';
import { defineLumenConfig } from '../src/config/define.js';
import { buildSearchIndex } from '../src/search/index-builder.js';
import { computeContentHash } from '../src/manifest/hashing.js';
import { pagefindClients } from '../src/search/pagefind-clients.js';
import { buildStaticSite } from '../src/ssg/ssg-engine.js';
import { generateRouteMirrors } from '../src/ai/route-mirrors.js';

function corpus(locales: Array<string | undefined>): CorpusGraph {
  const graph = new CorpusGraph();
  locales.forEach((locale, i) => {
    graph.addDocument({ id: `guide-${i}`, path: `guide-${i}.md`, title: `Guide ${i}`,
      hash: `fixture-${i}`, anchors: [], mathObjects: [], backlinks: [],
      ...(locale === undefined ? {} : { locale }), ast: parseDocumentSync(`# Guide ${i}\n\nNeedle.`) });
  });
  return graph;
}

describe('Pagefind language indexes', () => {
  it('indexes the same words, excerpts and anchors as highlighted HTML', async () => {
    const graph = corpus(['en']);
    const ast = parseDocumentSync([
      '# Guide 0', '', 'Before.', '', '```ts',
      'const result = x < y && "日本語"; // [!code focus]', '', 'result.trim();', '```',
      '', '```ts twoslash', '// @errors: 2322', 'const v: number = "<tag>";', '//    ^?', '```',
      '', '## After', '', 'Still searchable.',
    ].join('\n'));
    graph.getAllDocuments()[0]!.ast = ast;
    const { files } = await buildSearchIndex(graph);
    const pagefind = await import('pagefind');
    const { index } = await pagefind.createIndex({ keepIndexUrl: true });
    try {
      if (!index) throw Error('Missing Pagefind index');
      const { errors } = await index.addHTMLFile({
        url: '/guide-0',
        content: `<html lang="en"><body data-pagefind-filter="language:en">${toHtmlSsr(ast)}</body></html>`,
      });
      expect(errors).toEqual([]);
      const reference = await index.getFiles();
      expect(reference.errors).toEqual([]);
      const shards = reference.files.filter(file => /\.(pf_fragment|pf_index|pf_meta)$/.test(file.path));
      expect(shards.some(file => file.path.endsWith('.pf_fragment'))).toBe(true);
      for (const { path, content } of shards) {
        expect(files['pagefind/' + path], path).toEqual(content);
      }
    } finally {
      await index?.deleteIndex();
      await pagefind.close();
    }
  });

  it('invalidates the metadata URL on entry changes, including sites without a segmentation table', async () => {
    const generate = async (locales: string[]) => {
      const { files } = await buildSearchIndex(corpus(locales));
      const digest = computeContentHash(files['pagefind/pagefind-entry.json']!, 0);
      expect(files['pagefind/pagefind.js']).toContain('metaCacheTag="' + digest + '"');
      return digest;
    };
    const original = await generate(['en']);
    expect(await generate(['en'])).toBe(original);
    expect(await generate(['en', 'fr'])).not.toBe(original);
  });

  it.each([false, true])('scopes the entry tag to the bundled index and respects overrides (noWorker=%s)', async noWorker => {
    const { files } = await buildSearchIndex(corpus(['en']));
    const digest = computeContentHash(files['pagefind/pagefind-entry.json']!, 0);
    const location = new URL('https://manual.example/nested/');
    const requests: string[] = [];
    const assets = new Map(Object.entries(files).map(([name, content]) => [name.split('/').at(-1), content]));
    const fetch = async (input: string) => {
      const url = new URL(input, location);
      const name = url.pathname.split('/').at(-1);
      if (name === 'pagefind-entry.json') requests.push(url.pathname + url.search);
      if (!assets.has(name)) throw Error('Unexpected request ' + url.pathname);
      return new Response(assets.get(name) as BodyInit);
    };
    // Run the actual generated worker in a separate realm, with an in-memory
    // message port and the same offline assets as the main thread.
    const workerFetch = vi.fn(fetch);
    type Listener = (event: { data: unknown }) => void;
    class LocalWorker {
      private receive!: Listener;
      private send!: Listener;
      constructor() {
        const self = {
          addEventListener: (_event: string, callback: Listener) => { this.send = callback; },
          postMessage: (data: unknown) => this.receive({ data: structuredClone(data) }),
        };
        runInNewContext(new TextDecoder().decode(files['pagefind/pagefind-worker.js'] as Uint8Array), {
          self, fetch: workerFetch, location, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout,
          AbortController, Blob, Response,
        });
      }
      addEventListener(event: string, callback: Listener) {
        if (event === 'message') this.receive = callback;
      }
      postMessage(data: unknown) { this.send({ data: structuredClone(data) }); }
      terminate() {}
    }
    vi.stubGlobal('Worker', LocalWorker);
    vi.stubGlobal('location', location);
    vi.stubGlobal('window', { location });
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'en' }) });
    vi.stubGlobal('fetch', fetch);
    try {
      // Give an in-memory ESM the origin and prefix of a deployed client.
      const path = new URL('pagefind/pagefind.js', location);
      const source = String(files['pagefind/pagefind.js']).replaceAll('import.meta.url', JSON.stringify(path.href));
      const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#' + noWorker;
      const runtime = await import(/* @vite-ignore */ moduleUrl);
      await runtime.options({ noWorker });
      await runtime.filters();
      await runtime.mergeIndex('/other/');
      await runtime.mergeIndex('/tagged/', { metaCacheTag: 'secondary' });
      await runtime.destroy();
      await runtime.options({ noWorker, metaCacheTag: '' });
      await runtime.filters();
      await runtime.destroy();
      for (const opts of [{}, { basePath: '/external/' }, { metaCacheTag: 'explicit' }]) {
        const instance = runtime.createInstance({ noWorker, ...opts });
        await instance.filters();
        await instance.destroy();
      }
      const own = '/nested/pagefind/pagefind-entry.json?ts=';
      expect(requests).toEqual([
        own + digest, expect.stringMatching(/^\/other\/pagefind-entry\.json\?ts=\d+$/),
        '/tagged/pagefind-entry.json?ts=secondary', own, own + digest,
        expect.stringMatching(/^\/external\/pagefind-entry\.json\?ts=\d+$/), own + 'explicit',
      ]);
      const workerEntries = workerFetch.mock.calls.filter(([input]) => input.includes('pagefind-entry.json'));
      expect(workerEntries).toHaveLength(noWorker ? 0 : requests.length);
    } finally { vi.unstubAllGlobals(); }
  });

  it('binds the generated module to the adapted worker bytes', async () => {
    const { files } = await buildSearchIndex(corpus(['ja']));
    const worker = files['pagefind/pagefind-worker.js']!;
    const main = files['pagefind/pagefind.js']!;
    expect(main).toContain('pagefind-worker.js?v=' + computeContentHash(worker, 16));
    for (const script of [main, worker]) {
      const text = typeof script === 'string' ? script : new TextDecoder().decode(script);
      expect(text).toContain('LUMEN_INDEX_UNAVAILABLE');
      expect(text).toContain('this.lumenFetchShard(queued.input)');
    }
  });

  it('keeps individual and grouped fragment retries inside the shared fetch queue', async () => {
    const pagefind = await import('pagefind');
    const { index } = await pagefind.createIndex({ maxFragments: 1 });
    try {
      if (!index) throw Error('Missing Pagefind index');
      for (const url of ['/one', '/two']) {
        const { errors } = await index.addHTMLFile({
          url, content: `<html lang="en"><body>Find this page ${url}</body></html>`,
        });
        expect(errors).toEqual([]);
      }
      const { files, errors } = await index.getFiles();
      expect(errors).toEqual([]);
      expect(files.filter(file => file.path.endsWith('.pf_fragment'))).toHaveLength(1);
      const { worker, main } = pagefindClients(files);
      for (const client of [main, worker]) expect(client).toContain('index|filter|fragment');

      // A future loader bypassing the queue must be rejected before shipping.
      for (const path of ['pagefind.js', 'pagefind-worker.js']) {
        for (const key of ['hash', 'groupHash']) {
          const changed = files.map(file => {
            if (file.path !== path) return file;
            const source = new TextDecoder().decode(file.content);
            const call = 'this.throttledFetch(`${this.basePath}fragment/${' + key + '}.pf_fragment`)';
            return { path, content: new TextEncoder().encode(source.replace(call, 'fetch(url)')) };
          });
          expect(() => pagefindClients(changed)).toThrow('Unexpected Pagefind shard loader');
        }
      }
    } finally {
      await index?.deleteIndex();
      await pagefind.close();
    }
  });

  it('refuses an incomplete or changed runtime before publication', () => {
    const file = (path: string, source: string) => ({ path, content: new TextEncoder().encode(source) });
    const changed = file('pagefind-worker.js', 'pagefind_version="1.6.0"');
    expect(() => pagefindClients([])).toThrow('Expected one');
    expect(() => pagefindClients([changed, changed])).toThrow('Expected one');
    expect(() => pagefindClients([changed])).toThrow('Unexpected Pagefind shard loader');
    expect(() => pagefindClients([file('pagefind-worker.js', 'pagefind_version="2.0.0"')])).toThrow('Unsupported');
  });

  it('keeps document languages separate and applies the default only to unlabelled documents', async () => {
    const config = defineLumenConfig({ title: 'Guide', locales: ['en', 'fr'], defaultLocale: 'en' });
    const result = await buildSearchIndex(corpus(['en', 'FR', undefined]), config);
    const bytes = result.files['pagefind/pagefind-entry.json']!;
    const entry = JSON.parse(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
    expect(Object.keys(entry.languages).sort()).toEqual(['en', 'fr']);
    expect(entry.languages.en.page_count).toBe(2);
    expect(entry.languages.fr.page_count).toBe(1);
  });

  it.each(['en" data-pagefind-ignore="all', '', 'en_US'])('rejects invalid document language %j', async locale => {
    await expect(buildSearchIndex(corpus([locale]))).rejects.toThrow();
  });
});

it('links HTML, search and the agent index to the same Markdown files below a deployment prefix', async () => {
  const graph = corpus(['en', 'en', 'en', 'en']);
  const [home, nested, renamed, custom] = graph.getAllDocuments();
  home!.path = 'index.mdx';
  nested!.path = 'docs\\reference\\index.mdx';
  renamed!.path = 'docs/guide.md';
  renamed!.frontmatter = { slug: 'first-steps' };
  custom!.routePath = '/release/overview';
  const config = defineLumenConfig({ title: 'Guide', url: 'https://manual.example', baseUrl: '/help/' });
  const site = await buildStaticSite(graph, config);
  const search = await buildSearchIndex(graph, config);
  const routes = ['/', '/docs/reference', '/docs/first-steps', '/release/overview'];
  expect([...site.pages.keys()].sort()).toEqual([...routes].sort());
  expect(search.entries.map(entry => entry.url).sort()).toEqual(routes.map(route => '/help' + route).sort());
  for (const route of routes) {
    const file = route === '/' ? '/index.md' : route + '.md';
    expect(site.mirrors.get(file)).toEqual(expect.stringContaining('Guide'));
    expect(site.llmsTxt).toContain(`(https://manual.example/help${file})`);
  }
  expect(site.llmsTxt).not.toContain('/.md)');
});

it('resolves absolute pages and their mirrors even when a caller supplied no routePath', () => {
  const graph = corpus(['en', 'en']);
  const [home, page] = graph.getAllDocuments();
  home!.path = 'index.mdx';
  home!.anchors = ['welcome'];
  page!.path = 'guides/intro.pdx';
  page!.frontmatter = { slug: 'setup' };
  expect(graph.resolveAnchor('/#welcome', page!.id)).toEqual({ resolved: true, targetDocId: home!.id, anchor: 'welcome' });
  expect(graph.resolveAnchor('#welcome', page!.id).resolved).toBe(false);
  for (const href of ['/guides/setup', '/guides/setup/', '/guides/setup.md', './guides/intro.pdx']) {
    expect(graph.resolveLink(home!.id, href)).toEqual({ resolved: true, targetDocId: page!.id });
  }
  expect(graph.resolveLink(page!.id, '/index.md')).toEqual({ resolved: true, targetDocId: home!.id });
});

it('rejects a collision between the root mirror and an explicitly routed index', () => {
  const graph = corpus(['en', 'en']);
  const docs = graph.getAllDocuments();
  docs[0]!.routePath = '/';
  docs[1]!.routePath = '/index';
  expect(() => generateRouteMirrors(graph)).toThrow(/index\.md/);
});

it.each([false, true])('publishes relocatable Pagefind routes and public result URLs with trailingSlash=%s', async trailingSlash => {
  const graph = corpus(['en', 'en', 'en', 'en']);
  const routes = ['/', '/intro', '/manual/nested', '/standalone.html'];
  for (const [index, doc] of graph.getAllDocuments().entries()) doc.routePath = routes[index]!;
  const config = defineLumenConfig({ title: 'Manual', baseUrl: '/manual/', trailingSlash });
  const result = await buildSearchIndex(graph, config);
  const canonical = ['/', trailingSlash ? '/intro/' : '/intro', trailingSlash ? '/manual/nested/' : '/manual/nested', '/standalone.html'];
  expect(result.entries.map(entry => entry.url).sort()).toEqual(canonical.map(route => '/manual' + route).sort());
  const paths = Object.entries(result.files).filter(([name]) => name.endsWith('.pf_fragment')).map(([, bytes]) => {
    const fragment = gunzipSync(bytes).toString();
    return JSON.parse(fragment.slice('pagefind_dcd'.length)).url;
  });
  expect(paths.sort()).toEqual(canonical.sort());
});

it('publishes only projected title and level-one heading aliases by language, with deployed URLs', async () => {
  const graph = corpus(['ja', 'zh', 'ja']);
  const [one, two, hidden] = graph.getAllDocuments();
  one!.ast = parseDocumentSync('# 検証**手順**\n\n## その他');
  two!.ast = parseDocumentSync('# 验证步骤');
  hidden!.frontmatter = { access: 'confidential' };
  const config = defineLumenConfig({ title: 'Manual', baseUrl: '/docs/', trailingSlash: true });
  const { files } = await buildSearchIndex(graph, config);
  const runtime = String(files['pagefind/pagefind.js']);
  const directory = JSON.parse(runtime.match(/export const lumenTitleIndexes = (.*);/)![1]!);
  expect(Object.keys(directory).sort()).toEqual(['ja', 'zh']);
  expect(JSON.parse(String(files['pagefind/' + directory.ja]))).toEqual([['/docs/guide-0/', 'Guide 0', '検証手順']]);
  expect(JSON.parse(String(files['pagefind/' + directory.zh]))).toEqual([['/docs/guide-1/', 'Guide 1', '验证步骤']]);
});

it('streams the same visible Pagefind files as the complete search API without changing the input AST', async () => {
  const graph = corpus(['ja', 'en', 'en']);
  const [first, second, hidden] = graph.getAllDocuments();
  first!.ast = parseDocumentSync('# 検証手順\n\n[Guide](./guide-1.md)');
  second!.ast = parseDocumentSync('# Intro\n\nNeedle.');
  hidden!.frontmatter = { access: 'confidential' };
  const original = structuredClone(first!.ast);
  const config = defineLumenConfig({ title: 'Docs', baseUrl: '/help/', trailingSlash: true });
  const site = await buildStaticSite(graph, config);
  expect(first!.ast).toEqual(original);
  expect(site.pages.get('/guide-0')).toContain('href="/help/guide-1/"');
  const search = await buildSearchIndex(graph, config);
  expect(search.entries.map(entry => entry.id)).toEqual(['guide-0', 'guide-1']);
  expect(search.entries[1]!.tokens).toContain('needle');
  const assets = Object.fromEntries([...site.assets].filter(([name]) => name.startsWith('pagefind/')));
  expect(Object.keys(assets).sort()).toEqual(Object.keys(search.files).sort());
  for (const [name, data] of Object.entries(search.files)) {
    expect(Buffer.from(assets[name]!).equals(Buffer.from(data)), name).toBe(true);
  }
});
