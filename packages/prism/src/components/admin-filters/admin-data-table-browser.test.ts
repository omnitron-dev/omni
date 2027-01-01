// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')('keeps keyboard focus across inert refresh only for the same row', async () => {
  const { build } = await import('vite');
  const { chromium } = await import('@playwright/test');
  const origin = 'https://table.invalid/';
  const files = browserAssets(origin, await build({
    configFile: false, publicDir: false, logLevel: 'error',
    build: {
      write: false, emptyOutDir: false, minify: false,
      rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/admin-data-focus.tsx') },
    },
  }));
  const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
  try {
    for (const width of [320, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 570 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      await page.goto(origin);
      const region = page.getByRole('region', { name: 'Items' });
      const read = (state: string) => page.evaluate(async value => {
        dispatchEvent(new CustomEvent('read', { detail: value }));
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
      }, state);
      const press = (key: string) => page.keyboard.press(key);
      const focused = (target: typeof region) => target.evaluate(node => document.activeElement === node);
      await region.waitFor();
      await press('Tab');
      await press('End');
      const last = page.getByRole('row', { name: 'b', exact: true });
      expect(await focused(last)).toBe(true);
      await read('busy');
      expect(await focused(region)).toBe(true);
      await read('ready');
      expect(await focused(last)).toBe(true);
      await press('Enter');
      expect(await page.title()).toBe('one/b');
      await read('busy');
      await press('Tab');
      await read('ready');
      expect(await focused(page.getByRole('button', { name: 'After table' }))).toBe(true);
      await press('Shift+Tab');
      await press('End');
      await read('busy');
      await read('replace');
      expect(await focused(region)).toBe(true);
      // Same id and label, different composite rowKey. The replacement
      // must require a new explicit navigation before it can be opened.
      await press('Enter');
      expect(await page.title()).toBe('one/b');
      await press('End');
      await press('Enter');
      expect(await page.title()).toBe('two/b');
      await read('replace-busy');
      expect(await focused(region)).toBe(true);
      await read('checks');
      await press('Tab');
      await press('Tab');
      const checkbox = page.getByRole('checkbox', { name: 'select row' }).first();
      expect(await focused(checkbox)).toBe(true);
      await read('checks-busy');
      expect(await focused(region)).toBe(true);
      await read('checks');
      expect(await focused(checkbox)).toBe(true);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 30_000);
