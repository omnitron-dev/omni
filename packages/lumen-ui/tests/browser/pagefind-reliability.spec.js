import { expect } from '@playwright/test';
import { createBrowserTest, importConsumer } from './browser-fixture.js';

const term = 'ArchiveSearchToken';
const groupedUrls = ['/one', '/two'];

const test = createBrowserTest('search.html', { source: true }).extend({
  // Force two distinct hits to share one native fragment. Serve only the
  // resulting data files, keeping the SSG consumer's actual JS, Worker and WASM.
  groupedFiles: [async ({}, use) => {
    const pagefind = await importConsumer('pagefind', new URL('../../../lumen/package.json', import.meta.url));
    const { index, errors } = await pagefind.createIndex({ keepIndexUrl: true, maxFragments: 1 });
    const assets = new Map();
    try {
      expect(errors).toEqual([]);
      for (const url of groupedUrls) {
        const content = `<html lang="en"><body data-pagefind-filter="language:en">${term} ${url}</body></html>`;
        expect((await index.addHTMLFile({ url, content })).errors).toEqual([]);
      }
      const result = await index.getFiles();
      expect(result.errors).toEqual([]);
      expect(result.files.filter(file => file.path.endsWith('.pf_fragment'))).toHaveLength(1);
      for (const { path, content } of result.files) {
        if (path === 'pagefind-entry.json' || path.includes('.pf_')) assets.set('/pagefind/' + path, Buffer.from(content));
      }
    } finally {
      await index?.deleteIndex();
      await pagefind.close();
    }
    await use(assets);
  }, { scope: 'worker' }],
  checkErrors: [async ({ page, context }, use) => {
    const errors = [];
    context.on('weberror', error => errors.push(error.error().message));
    page.on('console', message => {
      if (/Uncaught \(in promise\)|Unhandled promise rejection/i.test(message.text())) errors.push(message.text());
    });
    await use();
    expect(errors).toEqual([]);
  }, { auto: true }],
});

// Fail only one shard. Keep the actual SSG output, WASM, filter metadata and
// fragments, including for requests issued inside the dedicated worker.
async function intercept(context, extension, statuses, { siteUrl, retryAfter = '0', assets } = {}) {
  const calls = { attempts: 0, fragments: 0 };
  let target;
  await context.route('**/pagefind/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('.pf_fragment')) calls.fragments++;
    if (url.pathname.endsWith(extension)) {
      target ??= url.pathname;
      if (target === url.pathname) {
        const status = statuses[calls.attempts++];
        if (status) return route.fulfill({ status, body: 'Unavailable', headers: { 'Retry-After': retryAfter } });
      }
    }
    if (assets?.has(url.pathname)) return route.fulfill({ body: assets.get(url.pathname) });
    // The Vite dialog fixture and the generated site use separate loopback
    // ports. Relay the static files under the dialog's own origin and CSP.
    if (siteUrl) return route.fulfill({ response: await route.fetch({
      url: new URL(url.pathname + url.search, siteUrl).href,
    }) });
    return route.continue();
  });
  return calls;
}

const scenarios = [
  { statuses: [503] },
  { statuses: [503, 503], fails: true },
  { statuses: [404], fails: true },
  { statuses: [503], fails: true, retryAfter: '120' },
  // A rejected preload must settle while the debounce timer is pending.
  // The final search must not open another pair of attempts.
  { statuses: [503, 503], fails: true, debounced: true },
];

for (const noWorker of [false, true]) {
  const mode = noWorker ? 'mainthread' : 'webworker';
  test(`${mode} starts the index during debounce and stays offline during composition`, async ({ page, context, url, siteUrl }) => {
    if (noWorker) await page.addInitScript(() => { window.Worker = undefined; });
    const requests = [];
    context.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/pagefind/')) requests.push(request.url());
    });
    await intercept(context, '.pf_index', [], { siteUrl });
    await page.clock.install({ time: new Date('2025-01-01T00:00:00Z') });
    await page.goto(url + '?locale=ja');
    await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'ドキュメント', exact: true }).click();
    const query = dialog.getByRole('searchbox');
    await page.clock.pauseAt(new Date('2025-01-01T00:05:00Z'));
    await query.dispatchEvent('compositionstart');
    await query.fill(term);
    await page.clock.runFor(300);
    expect(requests).toEqual([]);
    await query.dispatchEvent('compositionend');
    // No timer ticks between compositionend and the metadata request.
    await expect.poll(() => requests.find(url => url.includes('/pagefind-entry.json'))).toMatch(/\?ts=[a-f0-9]{64}$/);
    expect(requests.some(url => /\.pf_(index|filter|fragment)$/.test(url))).toBe(false);
    await page.clock.resume();
    await expect(dialog.getByRole('link')).toHaveAttribute('href', '/docs');
    expect(page.workers().some(worker => worker.url().includes('pagefind-worker'))).toBe(!noWorker);
    expect(requests.filter(url => url.includes('/pagefind-entry.json'))).toHaveLength(1);
  });

  for (const { extension, grouped } of [
    { extension: '.pf_index' }, { extension: '.pf_filter' },
    { extension: '.pf_fragment' }, { extension: '.pf_fragment', grouped: true },
  ]) {
    const fragment = extension === '.pf_fragment';
    const urls = grouped ? groupedUrls : ['/docs'];
    for (const { statuses, fails, retryAfter, debounced } of scenarios) {
      if (fragment && debounced) continue;
      const method = debounced ? 'debouncedSearch' : 'search';
      const responses = statuses.join(' then ') + (retryAfter ? ' Retry-After ' + retryAfter : '');
      test(`${mode} ${method} enforces the ${grouped ? 'grouped ' : ''}${extension} retry budget on ${responses}`, async ({ page, context, siteUrl, groupedFiles }) => {
        const calls = await intercept(context, extension, statuses, { retryAfter, assets: grouped ? groupedFiles : undefined });
        await page.goto(siteUrl);
        const instance = await page.evaluateHandle(async noWorker => {
          const pagefind = await import('/pagefind/pagefind.js');
          return pagefind.createInstance({ noWorker });
        }, noWorker);
        const search = () => instance.evaluate(async (api, { query, debounced }) => {
          let response;
          try {
            const options = { filters: { language: 'en' }, verbose: true };
            response = debounced ? await api.debouncedSearch(query, options, 200) : await api.search(query, options);
          } catch (error) {
            return { error: error.message };
          }
          const hits = await Promise.allSettled(response.results.map(async result => (await result.data()).url));
          const failures = hits.filter(hit => hit.status === 'rejected').length;
          if (failures) return { failures };
          return { mode: response.search_environment, urls: hits.map(hit => hit.value).sort() };
        }, { query: term, debounced });
        try {
          if (fails) {
            expect(await search()).toEqual(fragment ? { failures: urls.length } : { error: 'LUMEN_INDEX_UNAVAILABLE' });
            expect(calls).toEqual({ attempts: statuses.length, fragments: fragment ? statuses.length : 0 });
            if (retryAfter) return;
          }
          // Includes a fresh independent search on the same instance after
          // permanent failure. Only the unavailable shard should be fetched again.
          expect(await search()).toEqual({ mode, urls });
          // A warm repeat should reuse the successful load, including a group.
          if (fragment) expect(await search()).toEqual({ mode, urls });
          const attempts = statuses.length + 1;
          expect(calls).toEqual({ attempts, fragments: fragment ? attempts : 1 });
        } finally {
          await instance.evaluate(api => api.destroy());
          await instance.dispose();
        }
      });
    }
  }

  for (const extension of ['.pf_index', '.pf_fragment']) {
    test(`${mode} shows a localized ${extension} error, recovers the same query and distinguishes a true miss`, async ({ page, context, url, siteUrl }) => {
      if (noWorker) await page.addInitScript(() => { window.Worker = undefined; });
      const calls = await intercept(context, extension, [503, 503], { siteUrl });
      await page.goto(url + '?locale=ja');
      await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('tab', { name: 'ドキュメント', exact: true }).click();
      const query = dialog.getByRole('searchbox');
      await query.fill(term);
      await expect(dialog.getByRole('alert')).toHaveText('検索インデックスを読み込めません。接続を確認してもう一度お試しください。');
      await expect(dialog.getByRole('status')).toHaveText('検索できません');
      await expect(dialog).not.toContainText('に一致する結果はありません');
      await expect(dialog.getByRole('link')).toHaveCount(0);
      expect(calls).toEqual({ attempts: 2, fragments: extension === '.pf_fragment' ? 2 : 0 });
      expect(page.workers().some(worker => worker.url().includes('pagefind-worker'))).toBe(!noWorker);

      await query.clear();
      await expect(dialog.getByRole('status')).toHaveText('検索キーワードを入力してください');
      await query.fill(term);
      await expect(dialog.getByRole('link')).toHaveAttribute('href', '/docs');
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      expect(calls.attempts).toBe(3);

      const missing = '"neverindexedzqq"';
      await query.fill(missing);
      await expect(dialog).toContainText(`「${missing}」に一致する結果はありません。`);
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      await expect(dialog.getByRole('link')).toHaveCount(0);
    });
  }
}
