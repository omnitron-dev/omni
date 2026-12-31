// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'keeps the country list and keyboard focus inside a 320 × 450 dialog while scrolling to the last option',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://field.invalid/';
    const files = browserAssets(
      origin,
      await build({
        configFile: false,
        publicDir: false,
        logLevel: 'error',
        build: {
          write: false,
          emptyOutDir: false,
          minify: false,
          cssCodeSplit: false,
          rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/field-dialog.tsx') },
        },
      })
    );
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 450 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(5_000);
      await page.route('**/*', (route) => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      await page.goto(origin);
      const dialog = page.getByRole('dialog', { name: 'Address' });
      expect(await dialog.getAttribute('aria-modal')).toBe('true');
      for (const address of ['Shipping', 'Billing']) {
        const input = dialog.getByRole('combobox', { name: address + ' country' });
        await input.click();
        const list = dialog.getByRole('listbox');
        await list.waitFor();
        expect(await input.getAttribute('aria-controls')).toBe(await list.getAttribute('id'));
        expect(await list.evaluate((el) => el.scrollTop === 0 && el.scrollHeight > el.clientHeight)).toBe(true);
        const last = list.getByRole('option', { name: 'Japan' });
        await page.keyboard.press('End');
        expect(await input.getAttribute('aria-activedescendant')).toBe(await last.getAttribute('id'));
        expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(
          await last.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
          })
        ).toBe(true);
        await page.keyboard.press('Enter');
        await list.waitFor({ state: 'detached' });
        expect(await input.evaluate((el) => document.activeElement === el)).toBe(true);
        expect(await input.inputValue()).toBe('Japan');
        expect(await dialog.getByRole('status', { name: address + ' code' }).textContent()).toBe('jp');
      }
    } finally {
      await browser.close();
    }
  },
  60_000
);
