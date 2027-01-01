// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'a rapid Escape and Enter resumes from the committed option in fields and page sizes',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://select.invalid/';
    const files = browserAssets(origin, await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false, emptyOutDir: false, minify: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../tests/fixtures/select-focus.tsx') },
      },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      for (const kind of ['select', 'field', 'form', 'table', 'admin']) {
        const size = kind === 'table' || kind === 'admin';
        const [current, next] = size ? ['20', '25'] : ['A', 'B'];
        const page = await browser.newPage({ viewport: { width: 320, height: 650 }, serviceWorkers: 'block' });
        page.setDefaultTimeout(5000);
        await page.route('**/*', route => {
          const file = files.get(route.request().url());
          return file ? route.fulfill(file) : route.abort();
        });
        await page.goto(origin + '#' + kind);
        if (!size) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
        const field = page.getByRole('combobox', { name: size ? /rows per page/i : 'Topic' });
        await field.waitFor();
        const press = (key: string) => page.keyboard.press(key);
        const focus = () => page.evaluate(() => document.activeElement?.textContent);
        if (size) await press('Tab'); // Table viewport precedes pagination.
        await press('Tab');
        await press('Enter');
        await press('ArrowDown');
        expect(await focus(), kind).toBe(next);
        const old = await page.getByRole('listbox').elementHandle();
        await press('Escape');
        expect(await old.evaluate(node => node.isConnected && document.activeElement?.getAttribute('role') === 'combobox')).toBe(true);
        await press('Enter');
        expect(await old.evaluate(node => node.isConnected)).toBe(false);
        expect(await focus(), kind).toBe(current);
        expect(await page.getByRole('option', { selected: true }).allTextContents()).toEqual([current]);
        expect(await page.title()).toBe('0');
        await press('ArrowDown');
        await press('Enter');
        expect(await field.textContent(), kind).toBe(next);
        expect(await page.title()).toBe('1');
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }, 30_000
);
