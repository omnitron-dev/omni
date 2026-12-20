import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { createBrowserTest } from './browser-fixture.js';

const term = 'ArchiveSearchToken';

// A fulfilled Playwright route buffers the body. Relay the actual Vite dialog
// and generated Pagefind files under one origin so the browser sees a real
// HTTP 200 and a partial transfer before the test closes the connection.
const test = createBrowserTest('search.html', { source: true }).extend({
  stream: async ({ url, siteUrl, context }, provide) => {
    const statuses = [];
    const held = [];
    const errors = [];
    let target;
    const stream = { attempts: 0, hold: 0, suffix: '', statuses };
    async function serve(req, res) {
      const { pathname, search } = new URL(req.url, url);
      const origin = new URL(pathname.startsWith('/pagefind/') ? siteUrl : url).origin;
      const source = await fetch(origin + pathname + search, { redirect: 'error' });
      const body = Buffer.from(await source.arrayBuffer());
      res.statusCode = source.status;
      for (const header of ['content-type', 'content-security-policy']) {
        if (source.headers.has(header)) res.setHeader(header, source.headers.get(header));
      }
      res.setHeader('Content-Length', body.length);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      if (stream.suffix && pathname.endsWith(stream.suffix)) target ??= pathname;
      if (pathname === target && ++stream.attempts <= stream.hold) {
        const split = Math.floor(body.length / 2);
        if (!split) throw new Error('Expected a nonempty Pagefind asset');
        held.push({ abort: () => res.destroy(), finish: () => res.end(body.subarray(split)) });
        res.write(body.subarray(0, split));
      } else res.end(body);
    }
    const server = createServer((req, res) => {
      serve(req, res).catch(error => {
        errors.push(error.message);
        res.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    stream.url = 'http://127.0.0.1:' + server.address().port + '/search.html?locale=ja';
    context.on('response', response => {
      if (new URL(response.url()).pathname === target) statuses.push(response.status());
    });
    context.on('weberror', error => errors.push(error.error().message));
    stream.partial = async attempt => {
      await expect.poll(() => statuses.length).toBe(attempt);
      expect(statuses.at(-1)).toBe(200);
      return held[attempt - 1];
    };
    try {
      await provide(stream);
      expect(errors).toEqual([]);
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
});

async function openSearch(page, stream, noWorker) {
  if (noWorker) await page.addInitScript(() => { window.Worker = undefined; });
  await page.goto(stream.url);
  await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'ドキュメント', exact: true }).click();
  await dialog.getByRole('searchbox').fill(term);
  return dialog;
}

for (const noWorker of [false, true]) {
  const mode = noWorker ? 'mainthread' : 'webworker';
  for (const suffix of ['.pagefind', '.pf_meta', '.pf_index']) {
    for (const cuts of [1, 2]) {
      test(mode + ' recovers from ' + cuts + ' interrupted 200 bodies for ' + suffix, async ({ page, stream }) => {
        stream.suffix = suffix;
        stream.hold = cuts;
        const dialog = await openSearch(page, stream, noWorker);
        for (let attempt = 1; attempt <= cuts; attempt++) (await stream.partial(attempt)).abort();

        if (cuts === 2) {
          await expect(dialog.getByRole('alert')).toHaveText('検索インデックスを読み込めません。接続を確認してもう一度お試しください。');
          await expect(dialog.getByRole('status')).toHaveText('検索できません');
          await expect(dialog.getByRole('link')).toHaveCount(0);
          expect(stream.attempts).toBe(2);
          const input = dialog.getByRole('searchbox');
          await input.clear();
          await expect(dialog.getByRole('status')).toHaveText('検索キーワードを入力してください');
          await input.fill(term);
        }
        await expect(dialog.getByRole('link')).toHaveAttribute('href', '/docs');
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        expect(stream.attempts).toBe(cuts + 1);
        expect(stream.statuses).toEqual(Array(cuts + 1).fill(200));
        expect(page.workers().some(worker => worker.url().includes('pagefind-worker'))).toBe(!noWorker);
      });
    }
  }

  test(mode + ' accepts a slow WASM transfer without restarting it at five seconds', async ({ page, stream }) => {
    stream.suffix = '.pagefind';
    stream.hold = 1;
    const dialog = await openSearch(page, stream, noWorker);
    const part = await stream.partial(1);
    await delay(5250);
    await expect(dialog.getByRole('status')).toHaveText('検索中…');
    expect(stream.attempts).toBe(1);
    part.finish();
    await expect(dialog.getByRole('link')).toHaveAttribute('href', '/docs');
    expect(stream.attempts).toBe(1);
    expect(page.workers().some(worker => worker.url().includes('pagefind-worker'))).toBe(!noWorker);
  });
}
