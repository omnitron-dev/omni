// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH)(
  'a rapid Escape and Enter resumes from the selected option in both fields',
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
      for (const kind of ['select', 'field']) {
        const page = await browser.newPage({ viewport: { width: 320, height: 650 }, serviceWorkers: 'block' });
        page.setDefaultTimeout(5000);
        await page.route('**/*', route => {
          const file = files.get(route.request().url());
          return file ? route.fulfill(file) : route.abort();
        });
        await page.goto(origin + '#' + kind);
        const field = page.getByRole('combobox', { name: 'Topic' });
        await field.waitFor();
        const press = (key: string) => page.keyboard.press(key);
        const focus = () => page.evaluate(() => document.activeElement?.textContent);
        await press('Tab');
        await press('Enter');
        await press('ArrowDown');
        expect(await focus()).toBe('B');
        const old = await page.getByRole('listbox').elementHandle();
        await press('Escape');
        expect(await old.evaluate(node => node.isConnected && document.activeElement?.getAttribute('role') === 'combobox')).toBe(true);
        await press('Enter');
        expect(await old.evaluate(node => node.isConnected)).toBe(false);
        expect(await focus()).toBe('A');
        expect(await page.getByRole('option', { selected: true }).allTextContents()).toEqual(['A']);
        await press('ArrowDown');
        await press('Enter');
        expect(await field.textContent()).toBe('B');
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }, 30_000
);
