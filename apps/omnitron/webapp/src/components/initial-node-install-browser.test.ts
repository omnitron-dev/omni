// @vitest-environment node
import path from 'node:path';
import type { Locator } from '@playwright/test';
import { expect, it } from 'vitest';
import { withPrismSourceAliases } from '../../../scripts/console-source-aliases.js';
import { browserAssets } from '../../../../../packages/prism/tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'keeps installation and platform update targets, actions and results readable by keyboard at double text size',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const root = path.resolve(import.meta.dirname, '../..');
    const origin = 'https://initial-install.invalid/';
    const files = browserAssets(origin, await build({
      root, configFile: false, publicDir: false, logLevel: 'error',
      resolve: {
        dedupe: ['react', 'react-dom', 'react/jsx-runtime', '@emotion/react', '@emotion/styled'],
        alias: withPrismSourceAliases({
          'src/netron/client': path.join(root, 'test/browser/initial-node-rpc.ts'),
          src: path.join(root, 'src'),
        }),
      },
      build: { write: false, emptyOutDir: false, minify: false,
        rolldownOptions: { input: path.join(root, 'test/browser/initial-node-install.tsx') } },
    }));
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 570 }, serviceWorkers: 'block',
        reducedMotion: 'reduce', offline: true });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin);
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await page.evaluate(() => document.fonts.ready);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const press = (key: string) => page.keyboard.press(key);
      const trigger = button('Open installation');
      await trigger.waitFor();
      await press('Tab');
      await press('Enter');
      const dialog = page.getByRole('dialog');
      const region = dialog.getByRole('region', { name: 'Installation information' });
      const focused = (target: Locator) => target.evaluate(n => n === document.activeElement);
      const readable = (target: Locator) => target.evaluate(n => {
        const box = n.getBoundingClientRect();
        const viewport = n.closest('[role="region"]')?.getBoundingClientRect();
        return box.top >= (viewport?.top ?? 0) && box.bottom <= (viewport?.bottom ?? innerHeight) &&
          box.left >= 0 && box.right <= innerWidth && n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1;
      });
      await button('Install Omnitron').waitFor();
      expect(await focused(button('Close'))).toBe(true);
      expect(await readable(dialog.getByText(/on Example Linux staging/))).toBe(true);
      await press('Shift+Tab');
      expect(await focused(region)).toBe(true);
      await press('End');
      await page.waitForFunction(() => (document.querySelector('[role="region"]')?.scrollTop ?? 0) > 0);
      await press('Tab');
      await press('Tab');
      expect(await focused(button('Install Omnitron'))).toBe(true);
      expect(await readable(button('Install Omnitron'))).toBe(true);
      await press('Enter');
      await button('Retry installation').waitFor();
      expect(await focused(dialog.getByRole('heading'))).toBe(true);
      const alert = dialog.getByRole('alert');
      expect(await alert.textContent()).toContain('No verified Linux distribution');
      expect(await readable(alert)).toBe(true);
      expect(await readable(button('Retry installation'))).toBe(true);
      await press('Tab');
      expect(await focused(region)).toBe(true);
      await press('Tab');
      expect(await focused(dialog.locator('summary'))).toBe(true);
      await press('Enter');
      expect(await dialog.locator('details').getAttribute('open')).not.toBeNull();
      expect(await region.evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
      await press('Tab');
      await press('Tab');
      expect(await focused(button('Retry installation'))).toBe(true);
      await press('Enter');
      const success = dialog.getByRole('status').filter({ hasText: 'Installation verified' });
      await success.waitFor();
      expect(await readable(success)).toBe(true);
      const summary = dialog.getByText(/startup on reboot was enabled and no applications were registered/);
      await summary.scrollIntoViewIfNeeded();
      expect(await region.evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await press('Escape');
      await dialog.waitFor({ state: 'detached' });
      expect(await trigger.evaluate(n => n === document.activeElement)).toBe(true);
      await press('Enter');
      await success.waitFor();
      expect(await focused(button('Close'))).toBe(true);
      expect(await button('Install Omnitron').count()).toBe(0);
      expect(await button('Retry installation').count()).toBe(0);
      await press('Escape');
      await dialog.waitFor({ state: 'detached' });
      expect(await focused(trigger)).toBe(true);

      await page.goto('about:blank');
      await page.goto(origin + '#update');
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      const node = page.getByRole('combobox', { name: /Remote node/ });
      await node.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await press('Tab');
      expect(await focused(node)).toBe(true);
      await press('ArrowDown');
      const option = page.getByRole('option', { name: /Example Linux staging/ });
      await option.waitFor();
      expect(await readable(option)).toBe(true);
      await press('Enter');
      await option.waitFor({ state: 'detached' });
      expect(await readable(node)).toBe(true);
      await press('Tab');
      const review = button('Review update');
      expect(await focused(review)).toBe(true);
      await press('Enter');
      const start = button('Update to 1.2.3');
      await start.waitFor();
      expect(await focused(button('Close'))).toBe(true);
      const information = dialog.getByRole('region', { name: 'Update information' });
      expect(await readable(dialog.getByText(/on Example Linux staging/))).toBe(true);
      await press('Shift+Tab');
      expect(await focused(dialog.locator('summary'))).toBe(true);
      await press('Enter');
      expect(await information.evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
      await press('Tab');
      await press('Tab');
      expect(await focused(start)).toBe(true);
      expect(await readable(start)).toBe(true);
      await press('Enter');
      const verified = dialog.getByRole('status').filter({ hasText: 'Update verified' });
      await verified.waitFor();
      expect(await focused(dialog.getByRole('heading'))).toBe(true);
      expect(await readable(verified)).toBe(true);
      await press('Escape');
      await dialog.waitFor({ state: 'detached' });
      expect(await focused(review)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 45_000);
