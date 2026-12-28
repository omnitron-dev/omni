// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.env.PRISM_CHROMIUM_PATH)(
  'sizes a capped list and requests the next page once per threshold crossing',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const result = await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false,
        emptyOutDir: false,
        minify: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/virtual-list.tsx') },
      },
    });
    if (Array.isArray(result) || !('output' in result)) throw Error('Expected an in-memory browser build');
    const entry = result.output.find((file) => file.type === 'chunk' && file.isEntry);
    if (entry?.type !== 'chunk') throw Error('Missing list fixture');

    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(3000);
      await page.route('**/*', (route) => route.abort());
      await page.setContent('<!doctype html><main></main>');
      await page.addScriptTag({ type: 'module', content: entry.code });
      const viewport = page.locator('main > div');
      const output = page.locator('output');
      const move = (distance: number) =>
        viewport.evaluate(async (element, distance) => {
          element.scrollTop = element.scrollHeight - element.clientHeight - distance;
          await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        }, distance);

      expect(await viewport.evaluate((el) => [el.clientHeight, el.scrollHeight])).toEqual([240, 4800]);
      await move(201);
      expect(await output.textContent()).toBe('0');
      await move(200);
      expect(await output.textContent()).toBe('1');
      await move(0);
      expect(await output.textContent()).toBe('1');
      await page.getByRole('button', { name: 'Append' }).click();
      await expect.poll(() => output.textContent()).toBe('2');
      await move(201);
      await move(199);
      expect(await output.textContent()).toBe('3');
    } finally {
      await browser.close();
    }
  },
  20_000
);
