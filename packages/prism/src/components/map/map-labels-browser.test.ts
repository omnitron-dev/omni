// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.env.PRISM_MAP_BROWSER === '1')(
  'avoids controls, accepts ocean and rejects sky for clicks and drags on an offline MapLibre globe',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const result = await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      build: {
        write: false,
        minify: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/map-labels.tsx') },
      },
    });
    if (Array.isArray(result) || !('output' in result)) throw Error('Expected in-memory MapLibre fixture');
    const entry = result.output.find((file) => file.type === 'chunk' && file.isEntry);
    if (entry?.type !== 'chunk') throw Error('Missing MapLibre fixture');
    const worker = await readFile(new URL(import.meta.resolve('maplibre-gl/dist/maplibre-gl-worker.mjs')));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({
        offline: true,
        viewport: { width: 390, height: 568 },
        deviceScaleFactor: 2,
      });
      page.setDefaultTimeout(4000);
      await page.route('**/*', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/')
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><body style="margin:0"><div id="root"></div>',
          });
        if (path === '/worker.mjs') return route.fulfill({ contentType: 'text/javascript', body: worker });
        const file = result.output.find((candidate) => '/' + candidate.fileName === path);
        if (file?.type === 'chunk') return route.fulfill({ contentType: 'text/javascript', body: file.code });
        return route.abort();
      });
      await page.goto('https://map.invalid/');
      for (const file of result.output)
        if (file.type === 'asset' && file.fileName.endsWith('.css'))
          await page.addStyleTag({ content: file.source.toString() });
      await page.addScriptTag({ type: 'module', url: '/' + entry.fileName });
      const root = page.locator('body[data-projection]');
      expect(await root.getAttribute('data-projection')).toBe('globe');
      expect(await root.getAttribute('data-anchor')).toBe('free');
      const canvas = page.locator('canvas');
      await page.setViewportSize({ width: 320, height: 568 });
      await expect.poll(() => canvas.evaluate((node) => node.clientWidth)).toBe(320);
      await canvas.click({ position: { x: 1, y: 1 } });
      expect(await root.getAttribute('data-changes')).toBeNull();
      await canvas.click({ position: { x: 190, y: 170 } });
      expect(await root.getAttribute('data-changes')).toBe('1');
      const marker = page.getByRole('img', { name: 'Selected point' });
      const initial = await marker.boundingBox();
      expect(initial).not.toBeNull();
      await marker.dragTo(canvas, { targetPosition: { x: 1, y: 1 } });
      expect(await root.getAttribute('data-changes')).toBe('1');
      await expect.poll(() => marker.boundingBox()).toEqual(initial);
      await marker.dragTo(canvas, { targetPosition: { x: 185, y: 180 } });
      expect(await root.getAttribute('data-changes')).toBe('2');
    } finally {
      await browser.close();
    }
  },
  20_000
);
