// @vitest-environment node
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

it.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')(
  'keeps country names singular through keyboard selection and flag failures in Russian and English at 320px and 200%',
  async () => {
    const { build } = await import('vite');
    const { chromium } = await import('@playwright/test');
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    const origin = 'https://countries.invalid/';
    const files = browserAssets(origin, await build({
      configFile: false, publicDir: false, logLevel: 'error',
      build: { write: false, emptyOutDir: false, minify: false,
        rolldownOptions: { input: resolve(import.meta.dirname, '../../../tests/fixtures/country-select.tsx') } },
    }));
    files.set(origin + 'flag.svg', { contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="18"><rect width="24" height="18" fill="#246"/></svg>' });
    const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
    try {
      const context = await browser.newContext({ viewport: { width: 320, height: 640 },
        serviceWorkers: 'block', offline: true, reducedMotion: 'reduce' });
      await context.route('**/*', route => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      for (const locale of ['ru', 'en']) for (const missing of [true, false]) {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        const [name, world, finland, britain, japan] = locale === 'ru'
          ? ['Страна', 'Весь мир', 'Финляндия', 'Великобритания', 'Япония']
          : ['Country', 'Worldwide', 'Finland', 'United Kingdom', 'Japan'];
        await page.goto(origin + '#' + locale + (missing ? '-missing' : ''));
        await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
        const field = page.getByRole('combobox', { name, exact: true });
        const list = page.getByRole('listbox', { name, exact: true });
        const standalone = page.getByTestId('standalone');
        const press = (key: string) => page.keyboard.press(key);
        const hasFocus = () => field.evaluate(input => input === document.activeElement);
        const currentOption = () => field.evaluate(input => {
          const row = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
          if (!row) return null;
          const rect = row.getBoundingClientRect();
          const box = row.parentElement!.getBoundingClientRect();
          return {
            label: row.querySelector('p')?.textContent,
            visible: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 &&
              rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
              getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)',
          };
        });
        await field.waitFor();
        await page.locator('.MuiInputAdornment-root svg').waitFor();
        const focusStyle = () => field.evaluate(input => {
          const s = getComputedStyle(input.parentElement!.querySelector('fieldset')!);
          return { width: parseFloat(s.borderTopWidth), color: s.borderTopColor };
        });
        expect(await field.inputValue()).toBe(finland);
        expect(await standalone.getByRole('img').count()).toBe(2);
        expect(await standalone.getByRole('img', { name: finland }).evaluate(n => n.tagName)).toBe('SPAN');
        expect(await standalone.getByRole('img', { name: japan }).evaluate(n => n.tagName)).toBe(missing ? 'SPAN' : 'IMG');
        const closed = await new AxeBuilder({ page }).analyze();
        expect(closed.violations.map(v => v.id)).toEqual([]);
        const before = await focusStyle();
        await press('Tab');
        expect(await hasFocus()).toBe(true);
        await press('ArrowDown');
        await list.waitFor();
        // MUI portals its popup outside the page's main landmark by default.
        const open = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
        expect(open.violations.map(v => v.id)).toEqual([]);
        const focused = await focusStyle();
        expect(focused.width).toBeGreaterThan(before.width);
        expect(focused.color).not.toBe(before.color);
        expect(await list.evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
        const cdp = await context.newCDPSession(page);
        const { nodes } = await cdp.send('Accessibility.getFullAXTree');
        await cdp.detach();
        const role = (kind: string) => nodes.filter(n => !n.ignored && n.role?.value === kind);
        expect(role('combobox').map(n => [n.name?.value, n.value?.value])).toEqual([[name, finland]]);
        expect(role('option').map(n => n.name?.value)).toEqual([world, finland + ' FI', britain + ' GB', japan + ' JP']);
        expect(role('image').map(n => n.name?.value)).toEqual([finland, japan]);
        expect(await currentOption()).toEqual({ label: finland, visible: true });
        await press('Home');
        expect(await currentOption()).toEqual({ label: world, visible: true });
        await press('ArrowDown');
        await press('ArrowDown');
        expect(await currentOption()).toEqual({ label: britain, visible: true });
        await press('Escape');
        await list.waitFor({ state: 'hidden' });
        expect(await field.inputValue()).toBe(finland);
        expect(await hasFocus()).toBe(true);
        await press('ArrowDown');
        await press('End');
        expect(await currentOption()).toEqual({ label: japan, visible: true });
        await press('Enter');
        await list.waitFor({ state: 'hidden' });
        expect(await field.inputValue()).toBe(japan);
        expect(await hasFocus()).toBe(true);
        if (!missing) {
          await page.waitForFunction(() => {
            const img = document.querySelector<HTMLImageElement>('.MuiInputAdornment-root img');
            return img && img.naturalWidth > 0 && img.alt === '' && img.parentElement?.ariaHidden === 'true';
          });
        }
        await press('ArrowDown');
        await press('Home');
        await press('Enter');
        await list.waitFor({ state: 'hidden' });
        expect(await field.inputValue()).toBe(world);
        expect(await hasFocus()).toBe(true);
        await page.locator('.MuiInputAdornment-root [aria-hidden="true"] svg[focusable="false"]').waitFor();
        await press('Tab');
        expect(await page.getByRole('button', { name: locale === 'ru' ? 'Далее' : 'Continue' })
          .evaluate(n => n === document.activeElement)).toBe(true);
        await page.close();
      }
    } finally { await browser.close(); }
  }, 60_000,
);
