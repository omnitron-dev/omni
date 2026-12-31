// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_MATH_BROWSER === '1')(
  'renders a completed equation on demand and copies its source once in a private message',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://math.invalid/';
    const files = browserAssets(origin, await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false,
        emptyOutDir: false,
        minify: false,
        cssCodeSplit: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/markdown-math.tsx') },
      },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 568 }, serviceWorkers: 'block' });
      page.setDefaultTimeout(5_000);
      const unexpected: string[] = [];
      const requested: string[] = [];
      await page.route('**/*', route => {
        const url = route.request().url();
        const file = files.get(url);
        if (!file) {
          unexpected.push(url);
          return route.abort();
        }
        if (file.contentType === 'text/javascript') requested.push(url);
        return route.fulfill(file);
      });
      await page.goto(origin);
      const input = page.getByRole('textbox');
      const output = page.locator('article > :first-child');
      const initial = await output.elementHandle();
      await input.fill('Площадь $πr^2$');
      expect(await output.textContent()).toBe('Площадь $πr^2$');
      const loaded = requested.length;
      await page.getByRole('checkbox').check();
      const annotation = output.locator('p .katex annotation');
      await annotation.waitFor({ state: 'attached' });
      expect(await annotation.textContent()).toBe('πr^2');
      expect(requested.length).toBeGreaterThan(loaded);
      expect(await output.evaluate((el, original) => el === original, initial)).toBe(true);
      const clipboard = await output.locator('p').evaluate(el => {
        const selection = window.getSelection()!;
        selection.selectAllChildren(el);
        const clipboardData = new DataTransfer();
        el.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
        return clipboardData.getData('text/plain');
      });
      expect(clipboard.replaceAll('$', '')).toBe('Площадь πr^2');
      const originalAnnotation = await annotation.elementHandle();
      await input.fill('Площадь $πr^2$ в квадратных метрах');
      expect(await annotation.evaluate((el, original) => el === original, originalAnnotation)).toBe(true);
      await input.fill('Cost $20 and $35. `$x$`');
      expect(await output.locator('.katex').count()).toBe(0);
      await input.fill('$20, $x^2$ then $y$');
      expect(await annotation.allTextContents()).toEqual(['x^2', 'y']);
      await input.fill('$$x\n+y$$\nfollowing');
      await output.locator('.katex-display').waitFor();
      expect(await output.textContent()).toContain('following');
      await input.fill('$$\nx + [pending](https://example.invalid)\n![photo](https://image.invalid/x)');
      expect(await output.locator('a, img, .katex').count()).toBe(0);
      await input.fill('$$\nx + y\n$$');
      await output.locator('.katex-display').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      expect(unexpected).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  60_000
);
