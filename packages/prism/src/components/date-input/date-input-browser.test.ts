// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_CALENDAR_BROWSER === '1')(
  'keeps the background out of the mobile calendar accessibility tree on every opening and restores focus after exit',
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
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/calendar-modal.tsx') },
      },
    });
    if (Array.isArray(result) || !('output' in result)) throw Error('Expected an in-memory browser build');
    const entry = result.output.find((file) => file.type === 'chunk' && file.isEntry);
    if (entry?.type !== 'chunk') throw Error('Missing calendar fixture');
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(3000);
      await page.route('**/*', (route) => route.abort());
      await page.setContent('<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>');
      const cdp = await page.context().newCDPSession(page);
      const warnings: string[] = [];
      cdp.on('Log.entryAdded', ({ entry }) => {
        if (entry.text.includes('Blocked aria-hidden')) warnings.push(entry.text);
      });
      await cdp.send('Log.enable');
      await cdp.send('Accessibility.enable');
      await page.evaluate(() => {
        document.addEventListener('focusin', (event) => {
          if (event.target instanceof Element && event.target.closest('[aria-hidden="true"]'))
            document.body.dataset.hiddenFocus = 'true';
        });
      });
      await page.addScriptTag({ type: 'module', content: entry.code });
      const trigger = page.getByRole('button', { name: /Choose date/i });
      const dialog = page.getByRole('dialog');
      const root = page.locator('#root');
      const roles = async () =>
        (await cdp.send('Accessibility.getFullAXTree')).nodes
          .filter((node) => !node.ignored)
          .map((node) => (node.name?.value === 'Other action' ? 'background-control' : node.role?.value));
      await trigger.focus();
      const counts = [];
      for (let i = 0; i < 3; i++) {
        expect(await roles()).toEqual(expect.arrayContaining(['main', 'background-control']));
        await page.keyboard.press('Enter');
        await dialog.waitFor({ state: 'visible' });
        await expect.poll(() => dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
        expect(await root.getAttribute('aria-hidden')).toBe('true');
        const opened = await roles();
        expect(opened).toContain('dialog');
        expect(opened).not.toContain('background-control');
        counts.push(opened.filter((role) => role === 'main').length);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        expect(await root.getAttribute('aria-hidden')).toBeNull();
        await expect.poll(() => trigger.evaluate((node) => node === document.activeElement)).toBe(true);
      }
      expect(counts).toEqual([0, 0, 0]);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const action of ['Cancel', 'OK']) {
        await trigger.tap();
        await dialog.waitFor({ state: 'visible' });
        expect(await roles()).not.toContain('main');
        await dialog.getByRole('button', { name: action, exact: true }).tap();
        await dialog.waitFor({ state: 'detached' });
        await expect.poll(() => trigger.evaluate((node) => node === document.activeElement)).toBe(true);
      }
      expect(await page.locator('body').getAttribute('data-hidden-focus')).toBeNull();
      expect(warnings).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  20_000
);
