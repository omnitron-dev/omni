// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_DIAGRAM_BROWSER === '1')(
  'keeps image nodes as text before and after a real Mermaid render in a private message',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const origin = 'https://diagram.invalid/';
    const files = browserAssets(origin, await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      resolve: { alias: { '@omnitron-dev/common': resolve(import.meta.dirname, '../../../../common/src/index.ts') } },
      build: {
        write: false,
        emptyOutDir: false,
        minify: false,
        cssCodeSplit: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/diagram-message.tsx') },
      },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' });
      page.setDefaultTimeout(8_000);
      const requests: string[] = [];
      const unexpected: string[] = [];
      await page.route('**/*', route => {
        const url = route.request().url();
        requests.push(url);
        const file = files.get(url);
        if (file) return route.fulfill(file);
        unexpected.push(url);
        return route.abort();
      });
      await page.goto(origin);
      const input = page.getByRole('textbox');
      await input.waitFor();
      const initial = requests.length;
      const external = 'flowchart LR\nA@{ img: "https://media.invalid/diagram.png" } --> B';
      await input.fill(external);
      expect(await page.locator('main > pre').textContent()).toBe(external);
      expect(requests.length).toBe(initial);
      await input.fill('flowchart LR\nA[Вход] --> B[Выход]');
      const image = page.getByRole('img');
      await image.waitFor();
      await image.evaluate(element => (element as HTMLImageElement).decode());
      expect(await image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
      expect(requests.length).toBeGreaterThan(initial);
      await input.fill(external);
      expect(await page.locator('main > pre').textContent()).toBe(external);
      expect(await page.locator('figure, img, svg').count()).toBe(0);
      expect(unexpected).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  60_000
);
