import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { defineLumenConfig } from '../config/define.js';
import { loadCorpusFromDirectory, runLumenCli } from '../cli/index.js';
import { generateLlmsFullTxt } from '../ai/llms-full.js';
import { generateRouteMirrors } from '../ai/route-mirrors.js';
import { buildStaticSite } from './ssg-engine.js';
import { linksGate } from '../gates/builtins/links.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lumen-site-'));
  roots.push(root);
  for (const directory of ['docs/guide', 'pages', 'public']) mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(
    join(root, 'docs/guide/start.mdx'),
    '---\ntitle: Start\nslug: /manual/start\n---\n# Start\n\n[Next](./index.md#next)\n'
  );
  writeFileSync(join(root, 'docs/guide/index.md'), '---\ntitle: Next\n---\n# Next\n');
  writeFileSync(join(root, 'pages/index.md'), '---\ntitle: Home\n---\n# Home\n\n[Start](/manual/start)\n');
  writeFileSync(join(root, 'docs/private.md'), '---\ntitle: Secret\naccess: confidential\n---\n# Secret\n');
  writeFileSync(join(root, 'public/logo.bin'), Uint8Array.from([0, 255, 12, 128]));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ordinary site build', () => {
  it.each([false, true])('canonical URLs match actual trailingSlash=%s output under the site base', async (trailingSlash) => {
    const root = fixture();
    writeFileSync(join(root, 'docs/landing.md'), '---\nslug: /landing.html\n---\n# Landing\n');
    const config = defineLumenConfig({
      title: 'Site', pagesDir: 'pages', url: 'https://docs.example.test', baseUrl: '/product/', trailingSlash,
    });
    const { graph } = await loadCorpusFromDirectory(root, config);
    const outDir = join(root, 'out');
    const result = await buildStaticSite(graph, config, { rootDir: root, outDir, writeToDisk: true });
    const html = result.pages.get('/manual/start');
    expect(html).toContain(`<link rel="canonical" href="https://docs.example.test/product/manual/start${trailingSlash ? '/' : ''}"`);
    expect(readFileSync(join(outDir, trailingSlash ? 'manual/start/index.html' : 'manual/start.html'), 'utf8')).toBe(html);
    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<link rel="canonical" href="https://docs.example.test/product/"');
    expect(readFileSync(join(outDir, 'landing.html'), 'utf8')).toContain('<link rel="canonical" href="https://docs.example.test/product/landing.html"');
    expect(result.manifest['routes/landing.html.html']).toMatchObject({ path: 'landing.html' });
  });

  it('uses an audience-projected document index once for both Markdown outputs without duplicating layout links', async () => {
    const root = fixture();
    const seen: string[] = [];
    const config = defineLumenConfig({
      title: 'Library', pagesDir: 'pages', baseUrl: '/books', trailingSlash: true,
      documentIndex: ({ document, documents }) => {
        expect(documents.some(doc => doc.title === 'Secret')).toBe(false);
        seen.push(document.id);
        if (document.title !== 'Home') return;
        return ['Next', 'Start'].map(title => documents.find(doc => doc.title === title)!.id);
      },
    });
    const { graph } = await loadCorpusFromDirectory(root, config);
    const original = JSON.stringify(graph.getAllDocuments());
    const result = await buildStaticSite(graph, config, { rootDir: root });
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    const index = result.mirrors.get('/index.md')!;
    expect(index).toBe(result.mirrors.get('/'));
    expect(index).toContain('[Next](/books/docs/guide/)');
    expect(index.lastIndexOf('[Start](/books/manual/start/)')).toBeGreaterThan(index.indexOf('[Next]'));
    expect(result.llmsFullTxt).toContain(index.trim());
    expect(result.llmsFullTxt).not.toContain('Secret');
    expect(result.pages.get('/')).not.toContain('/books/docs/guide/');
    expect(JSON.stringify(graph.getAllDocuments())).toBe(original);
  });

  it('rejects missing, restricted, repeated or self-referencing index entries', async () => {
    const root = fixture();
    const config = defineLumenConfig({ title: 'Library', pagesDir: 'pages' });
    const { graph } = await loadCorpusFromDirectory(root, config);
    const id = (title: string) => graph.getAllDocuments().find(doc => doc.title === title)!.id;
    for (const ids of [['missing'], [id('Secret')], [id('Next'), id('Next')], [id('Home')]]) {
      const options = { ...config, documentIndex: ({ document }: { document: { title: string } }) =>
        document.title === 'Home' ? ids : undefined };
      expect(() => generateRouteMirrors(graph, options)).toThrow(/distinct, visible/);
      expect(() => generateLlmsFullTxt(graph, options)).toThrow(/distinct, visible/);
    }
  });

  it('distinguishes source links from the public Markdown mirrors of custom and root routes', async () => {
    const root = fixture();
    writeFileSync(join(root, 'docs/guide/index.md'), '# Next\n\n[Reader](./start.mdx)\n\n[Mirror](/manual/start.md)\n\n[Home mirror](/index.md)');
    const config = defineLumenConfig({ title: 'Site', pagesDir: 'pages', baseUrl: '/product/' });
    const { graph } = await loadCorpusFromDirectory(root, config);
    const result = await buildStaticSite(graph, config, { rootDir: root });
    const html = result.pages.get('/docs/guide');
    expect(html).toContain('href="/product/manual/start">Reader</a>');
    expect(html).toContain('href="/product/manual/start.md">Mirror</a>');
    expect(html).toContain('href="/product/index.md">Home mirror</a>');
    expect(result.mirrors.get('/docs/guide.md')).toContain('[Mirror](/product/manual/start.md)');
    expect(result.mirrors.get('/index.md')).toContain('# Home');
    expect(result.mirrors.get('/manual/start.md')).toContain('# Start');
  });

  it('preserves routes, source-relative links, binary assets and audience boundaries through a custom layout', async () => {
    const root = fixture();
    const observedTitles: string[] = [];
    const config = defineLumenConfig({
      title: 'Site',
      pagesDir: 'pages',
      publicDir: 'public',
      theme: {
        layout: ({ children, documents }) => {
          observedTitles.push(...documents.map((doc) => doc.title));
          return React.createElement('main', { id: 'manual' }, children);
        },
      },
    });
    const { graph, astDiagnostics } = await loadCorpusFromDirectory(root, config);
    expect(astDiagnostics).toEqual([]);
    const result = await buildStaticSite(graph, config, {
      rootDir: root,
      outDir: join(root, 'out'),
      writeToDisk: true,
    });
    expect([...result.pages.keys()].sort()).toEqual(['/', '/docs/guide', '/manual/start']);
    expect(result.pages.get('/manual/start')).toContain('href="/docs/guide#next"');
    expect(result.pages.get('/manual/start')?.match(/<h1\b/g)).toHaveLength(1);
    expect(result.pages.get('/manual/start')).toContain('id="manual"');
    expect(observedTitles).not.toContain('Secret');
    expect([...readFileSync(join(root, 'out/logo.bin'))]).toEqual([0, 255, 12, 128]);
    expect(result.mirrors.get('/manual/start.md')).toContain('/docs/guide#next');
  });

  it('reports duplicate and traversing routes instead of silently losing documents', async () => {
    const root = fixture();
    writeFileSync(join(root, 'docs/duplicate.md'), '---\nslug: /manual/start\n---\n# Duplicate');
    writeFileSync(join(root, 'docs/escape.md'), '---\nslug: /../escape\n---\n# Escape');
    const { astDiagnostics } = await loadCorpusFromDirectory(root, defineLumenConfig({ title: 'Site' }));
    expect(astDiagnostics.filter((diagnostic) => diagnostic.code === 'LUMEN_INVALID_ROUTE')).toHaveLength(2);
  });

  it('allows reciprocal navigation while checking declared dependency cycles', async () => {
    const root = fixture();
    writeFileSync(join(root, 'docs/guide/index.md'), '# Next\n\n[Start](./start.mdx)');
    const config = defineLumenConfig({ title: 'Site', pagesDir: 'pages' });
    const { graph } = await loadCorpusFromDirectory(root, config);
    const result = await linksGate.run({
      graph,
      config,
      documents: graph.getAllDocuments(),
      reportDiagnostic: () => {},
    });
    expect(result.passed).toBe(true);
  });

  it('refuses broken links from the real build CLI before producing output', async () => {
    const root = fixture();
    writeFileSync(join(root, 'docs/broken.md'), '# Broken\n\n[Missing](./missing.md)');
    await expect(runLumenCli(['build', '--root', root])).rejects.toThrow('ERR_BROKEN_LINK');
  });
});
