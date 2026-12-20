import { expect } from '@playwright/test';
import { createBrowserTest } from './browser-fixture.js';

const term = 'ArchiveSearchToken';
const test = createBrowserTest('search.html', { source: true }).extend({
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
async function intercept(context, extension, statuses, { siteUrl, retryAfter = '0' } = {}) {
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
  for (const extension of ['.pf_index', '.pf_filter']) {
    for (const { statuses, fails, retryAfter, debounced } of scenarios) {
      const method = debounced ? 'debouncedSearch' : 'search';
      const responses = statuses.join(' then ') + (retryAfter ? ' Retry-After ' + retryAfter : '');
      test(`${mode} ${method} enforces the ${extension} retry budget on ${responses}`, async ({ page, context, siteUrl }) => {
        const calls = await intercept(context, extension, statuses, { retryAfter });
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
          const urls = await Promise.all(response.results.map(async result => (await result.data()).url));
          return { mode: response.search_environment, urls };
        }, { query: term, debounced });
        try {
          if (fails) {
            expect(await search()).toEqual({ error: 'LUMEN_INDEX_UNAVAILABLE' });
            expect(calls).toEqual({ attempts: statuses.length, fragments: 0 });
            if (retryAfter) return;
          }
          // Includes a fresh independent search on the same instance after
          // permanent failure. Only the unavailable shard should be fetched again.
          expect(await search()).toEqual({ mode, urls: ['/docs'] });
          expect(calls.attempts).toBe(statuses.length + 1);
        } finally {
          await instance.evaluate(api => api.destroy());
          await instance.dispose();
        }
      });
    }
  }

  test(`${mode} shows a localized unavailable index, recovers the same query and distinguishes a true miss`, async ({ page, context, url, siteUrl }) => {
    if (noWorker) await page.addInitScript(() => { window.Worker = undefined; });
    const calls = await intercept(context, '.pf_index', [503, 503], { siteUrl });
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
    expect(calls).toEqual({ attempts: 2, fragments: 0 });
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
