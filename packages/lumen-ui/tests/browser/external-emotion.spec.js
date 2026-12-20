import { expect } from '@playwright/test';
import { dirname } from 'node:path';
import { createBrowserTest, withBrowserModules } from './browser-fixture.js';

const entry = 'external-emotion.html';
const test = createBrowserTest(entry, {
  source: true,
  plugins: [{
    name: 'ssg-external-emotion',
    enforce: 'post',
    async generateBundle(_, bundle) {
      // Vite compiles only the client. Serve the actual SSG HTML, stylesheet
      // assets and script order, including any modules preceding that client.
      const client = Object.values(bundle).find(file => file.type === 'chunk' && file.isEntry);
      const [site, bundled] = await withBrowserModules(async (load, loadFixture) => {
        const [{ CorpusGraph, buildStaticSite, defineLumenConfig }, { parseDocument }, { Layout }] =
          await Promise.all([load('@omnitron-dev/lumen'), load('@omnitron-dev/lumen-ast'), loadFixture()]);
        const corpus = new CorpusGraph();
        corpus.addDocument({
          id: 'reading', title: 'Reading', path: 'reading.md', ast: await parseDocument('# Reading'),
          hash: 'reading', anchors: [], mathObjects: [], backlinks: [],
        });
        const config = { title: 'Reading', externalSsrStyles: true, theme: { layout: Layout } };
        return Promise.all([
          buildStaticSite(corpus, defineLumenConfig(config),
            { clientAssets: new Map([[client.fileName, client.code]]), clientScripts: [client.fileName] }),
          buildStaticSite(corpus, defineLumenConfig({ ...config, clientEntry: 'external-emotion.tsx' }),
            { rootDir: dirname(client.facadeModuleId) }),
        ]);
      }, new URL('./external-emotion.tsx', import.meta.url));
      bundle[entry].source = site.pages.get('/reading');
      this.emitFile({ type: 'asset', fileName: 'bundled.html', source: bundled.pages.get('/reading') });
      for (const [fileName, source] of new Map([...site.assets, ...bundled.assets])) {
        if (fileName !== client.fileName) this.emitFile({ type: 'asset', fileName, source });
      }
    },
  }],
});

for (const file of [entry, 'bundled.html']) {
  test(`uncached external styles survive activation and Global changes in ${file}`, async ({ page, url }) => {
    await checkStyles(page, new URL(file, url).href);
  });
}

async function checkStyles(page, url) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const css = [];
  const gate = Promise.withResolvers();
  await page.setViewportSize({ width: 320, height: 610 });
  await page.route('**/*.js', async route => { await gate.promise; await route.continue(); });
  await page.route('**/lumen-ssr.*.css', async route => {
    css.push(route.request().url());
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'cache-control': 'no-store' } });
  });
  const rail = page.locator('#rail');
  const globals = page.locator('head > style[data-emotion="rail-global"]');
  let initial;
  let requests;
  try {
    await page.goto(url, { waitUntil: 'commit' });
    await expect(rail).toHaveCSS('color', 'rgb(255, 0, 0)');
    await expect(page.locator('head > style[data-lumen-ssr][data-emotion^="rail-global "]')).toHaveCount(3);
    await expect(page.locator('head > style[data-lumen-ssr][data-emotion^="rail "]')).toHaveCount(1);
    await rail.focus();
    initial = await rail.evaluate(node => {
      window.scrollTo(0, 720);
      node.scrollLeft = node.scrollWidth;
      const sample = () => {
        const box = node.getBoundingClientRect();
        return { top: box.top, x: box.x, width: box.width, height: box.height, y: scrollY,
          left: node.scrollLeft, focus: document.activeElement === node, color: getComputedStyle(node).color };
      };
      window.samples = [];
      const tick = () => { window.samples.push(sample()); window.frame = requestAnimationFrame(tick); };
      tick();
      return sample();
    });
    expect(initial.left).toBeGreaterThan(0);
    expect(initial.focus).toBe(true);
    requests = [...css];
    expect(new Set(requests).size).toBeGreaterThanOrEqual(3);
  } finally {
    gate.resolve();
  }
  await expect(page.locator('body')).toHaveAttribute('data-ready', 'yes');
  await page.waitForLoadState('load');
  await expect(page.locator('head > style[data-lumen-ssr]')).toHaveCount(0);
  const frames = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    cancelAnimationFrame(window.frame);
    return window.samples;
  });
  expect(css).toEqual(requests);
  expect(frames.length).toBeGreaterThan(1);
  for (const frame of frames) expect(frame).toEqual(initial);
  await expect(rail).toBeFocused();
  await expect(globals).toHaveCount(3);
  // A, B, A must become A, C, A with the last A still winning. Removing
  // successive instances reveals C, then A, then the component fallback.
  await page.getByText('Change middle').click();
  await expect(rail).toHaveCSS('color', 'rgb(255, 0, 0)');
  for (const [remaining, color] of [[2, 'rgb(128, 0, 128)'], [1, 'rgb(255, 0, 0)'], [0, 'rgb(0, 128, 0)']]) {
    await page.getByText('Remove last').click();
    await expect(globals).toHaveCount(remaining);
    await expect(rail).toHaveCSS('color', color);
  }
  expect(css).toEqual(requests);
  expect(errors).toEqual([]);
}
