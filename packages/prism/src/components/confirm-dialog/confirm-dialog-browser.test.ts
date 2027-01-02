// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'keeps Escape on the dialog after revocation and blocks it while loading', async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://confirm.invalid/';
    const input = resolve(import.meta.dirname, '../../../tests/fixtures/confirm-disabled.tsx');
    const files = browserAssets(origin, await build({
      configFile: false, publicDir: false, logLevel: 'error',
      build: { write: false, emptyOutDir: false, minify: false, rolldownOptions: { input } },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 570 }, serviceWorkers: 'block', offline: true });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      await page.goto(origin);
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      const opener = page.getByRole('button', { name: 'Review' });
      const dialog = page.getByRole('dialog', { name: 'Remove?' });
      const confirm = dialog.getByRole('button', { name: 'Confirm' });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      const press = (key: string) => page.keyboard.press(key);
      // Simulate a policy or loading update without moving keyboard focus.
      const signal = (id: string) => page.locator(id).evaluate(node => (node as HTMLButtonElement).click());
      await opener.focus();
      await press('Enter');
      await dialog.waitFor();
      await press('Tab');
      await press('Tab');
      expect(await confirm.evaluate(node => node === document.activeElement)).toBe(true);
      await signal('#revoke');
      expect(await confirm.isDisabled()).toBe(true);
      expect(await cancel.isEnabled()).toBe(true);
      expect(await dialog.evaluate(node => node === document.activeElement)).toBe(true);
      await press('Escape');
      await dialog.waitFor({ state: 'detached' });
      expect(await opener.evaluate(node => node === document.activeElement)).toBe(true);
      await press('Enter');
      await dialog.waitFor();
      await press('Tab');
      expect(await cancel.evaluate(node => node === document.activeElement)).toBe(true);
      await signal('#loading');
      await press('Enter');
      await press('Escape');
      expect(await cancel.isDisabled()).toBe(true);
      expect(await dialog.evaluate(node => node === document.activeElement)).toBe(true);
      await signal('#loading');
      await press('Tab');
      await press('Enter');
      await dialog.waitFor({ state: 'detached' });
      expect(await opener.evaluate(node => node === document.activeElement)).toBe(true);
      expect(await page.title()).toBe('');
    } finally { await browser.close(); }
  }, 45_000,
);
