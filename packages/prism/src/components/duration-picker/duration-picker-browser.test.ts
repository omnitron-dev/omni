// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'blocks stale durations through keyboard changes at 320px and double text size', async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://duration.invalid/';
    const input = resolve(import.meta.dirname, '../../../tests/fixtures/duration-picker.tsx');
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
      const amount = page.getByRole('spinbutton', { name: 'Количество' });
      const unit = page.getByRole('combobox', { name: 'Единица' });
      const confirm = page.getByRole('button', { name: 'Подтвердить' });
      const press = (key: string) => page.keyboard.press(key);
      await amount.focus();
      await press('ControlOrMeta+a');
      await press('Backspace');
      expect(await confirm.isDisabled()).toBe(true);
      await page.keyboard.type('1.5');
      await press('Tab');
      expect(await unit.evaluate(node => document.activeElement === node)).toBe(true);
      expect(await page.getByRole('alert').textContent()).toContain('целое число');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      await press('Enter');
      await press('ArrowDown');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Дни');
      await press('Escape');
      expect(await unit.evaluate(node => document.activeElement === node)).toBe(true);
      await press('Enter');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Часы');
      expect(await page.getByRole('option', { selected: true }).textContent()).toBe('Часы');
      await press('ArrowDown');
      await press('Enter');
      await page.locator('[role="listbox"]').waitFor({ state: 'detached' });
      expect(await unit.textContent()).toBe('Дни');
      expect(await confirm.isDisabled()).toBe(true);
      await press('Shift+Tab');
      expect(await amount.evaluate(node => document.activeElement === node)).toBe(true);
      await press('ControlOrMeta+a');
      await page.keyboard.type('10000');
      expect(await amount.inputValue()).toBe('10000');
      expect(await page.getByRole('alert').textContent()).toContain('целое число');
      await press('Enter');
      expect(await page.title()).toBe('');
      expect(await confirm.isDisabled()).toBe(true);
      await press('ControlOrMeta+a');
      await page.keyboard.type('9999');
      expect(await amount.inputValue()).toBe('9999');
      expect(await confirm.isEnabled()).toBe(true);
      expect(await amount.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await press('Tab');
      await press('Tab');
      expect(await confirm.evaluate(node => document.activeElement === node)).toBe(true);
      await press('Enter');
      expect(await page.title()).toBe(String(9999 * 86400));
    } finally { await browser.close(); }
  }, 45_000,
);
