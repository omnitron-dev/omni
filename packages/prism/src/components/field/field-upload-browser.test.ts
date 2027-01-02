// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'clears the native file selection on RHF reset and accepts the same path by keyboard and mouse',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://upload.invalid/';
    const files = browserAssets(origin, await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false,
        emptyOutDir: false,
        minify: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/field-upload.tsx') },
      },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    const directory = await mkdtemp(join(tmpdir(), 'prism-upload-'));
    try {
      const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 450 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(5_000);
      // Playwright enables native interception asynchronously on the first listener.
      // Arm it before navigation and leave it on across the reset and second activation.
      let openings = 0;
      page.on('filechooser', () => { openings++; });
      await page.route('**/*', (route) => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      await page.goto(origin);
      const input = page.locator('input[type=file]');
      const box = input.locator('..');
      const clear = page.getByRole('button', { name: 'Clear' });
      const output = page.getByRole('status');
      await box.waitFor();
      const clicks = await input.evaluateHandle((el) => {
        let count = 0;
        el.addEventListener('click', () => { count++; });
        return () => count;
      });
      // A physical file exercises the browser's same-path selection rules.
      const file = join(directory, 'pixel.png');
      const png = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        return canvas.toDataURL('image/png').split(',')[1]!;
      });
      await writeFile(file, Buffer.from(png, 'base64'), { flag: 'wx', mode: 0o600 });
      const count = () => input.evaluate((el: HTMLInputElement) => el.files!.length);
      const image = () => box.evaluate((el) => getComputedStyle(el).backgroundImage);
      expect(await count()).toBe(0);
      for (const keyboard of [true, false]) {
        if (keyboard) {
          await page.keyboard.press('Tab');
          expect(await box.evaluate((el) => document.activeElement === el)).toBe(true);
        }
        const mode = keyboard ? 'Enter' : 'click after reset';
        const expected = keyboard ? 1 : 2;
        expect(await input.isEnabled(), mode).toBe(true);
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser').catch(async (cause) => {
            const activations = await clicks.evaluate(read => read());
            throw new Error(`FieldUploadBox ${mode}: ${activations} input clicks, ${openings} choosers`, { cause });
          }),
          keyboard ? page.keyboard.press('Enter') : box.click(),
        ]);
        expect(await input.evaluate((el, chosen) => el === chosen, chooser.element()), mode).toBe(true);
        await chooser.setFiles(file);
        await output.filter({ hasText: 'pixel.png' }).waitFor();
        expect(await count()).toBe(1);
        expect(await image()).toContain('blob:');
        if (keyboard) {
          await page.keyboard.press('Tab');
          expect(await clear.evaluate((el) => document.activeElement === el)).toBe(true);
          await page.keyboard.press('Enter');
        } else await clear.click();
        await output.filter({ hasText: 'Empty' }).waitFor();
        expect(await image()).toBe('none');
        expect(await count()).toBe(0);
        expect(await input.inputValue()).toBe('');
        expect(await clicks.evaluate(read => read()), mode).toBe(expected);
        expect(openings, mode).toBe(expected);
      }
      // A rejected file never changes the controlled value. The browser must
      // also discard it so selecting the same path fires another change.
      for (const attempt of [1, 2]) {
        await input.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(1025) });
        await page.getByText('Rejected ' + attempt).waitFor();
        expect(await output.textContent()).toBe('Empty');
        expect(await count()).toBe(0);
        expect(await input.inputValue()).toBe('');
      }
    } finally {
      await browser.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000
);
