// @vitest-environment node
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { browserAssets } from '../../../tests/fixtures/browser-assets.js';

async function checkPageSize(page: Page) {
  await page.getByRole('region', { name: 'Items' }).focus();
  await page.keyboard.press('Tab');
  const size = page.getByRole('combobox');
  const measure = () => size.evaluate(node => {
    // At 200% the number can overflow both edges of a fixed-height
    // control even when the control itself fits inside the toolbar.
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    const field = node.getBoundingClientRect();
    const icon = node.parentElement!.querySelector('svg')!.getBoundingClientRect();
    return {
      value: node.textContent,
      focused: document.activeElement === node,
      visible: text.width > 0 && text.height > 0 && text.left >= field.left && text.right <= icon.left &&
        text.top >= field.top && text.bottom <= field.bottom &&
        field.left >= 0 && field.right <= innerWidth && field.top >= 0 && field.bottom <= innerHeight,
      fits: node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1,
    };
  });
  expect(await measure()).toEqual({ value: '25', focused: true, visible: true, fits: true });
  await page.keyboard.press('Enter');
  expect(await page.getByRole('option', { selected: true }).textContent()).toBe('25');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(measure).toEqual({ value: '50', focused: true, visible: true, fits: true });
}

async function checkBulkActions(page: Page, read: (state: string) => Promise<void>) {
  const region = page.getByRole('region', { name: 'Items' });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('32px');
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 640 });
    for (const dir of ['ltr', 'rtl']) {
      await page.evaluate(direction => { document.documentElement.dir = direction; }, dir);
      for (const locale of ['ru', 'en']) {
        const name = `${locale} ${dir} ${width}`;
        await read('bulk-' + locale);
        await region.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Space');
        const count = page.getByText(locale === 'ru' ? 'Выбрано строк: 25' : '25 rows selected');
        // The paper clips overflowing content, so a document-width check
        // alone passes even when the second action is partly hidden.
        expect(await count.evaluate(node => {
          const bar = node.parentElement!;
          const bounds = bar.getBoundingClientRect();
          const items = [node, ...bar.querySelectorAll('button')];
          return items.length === 3 && items.every(item => {
            const box = item.getBoundingClientRect();
            return box.left >= bounds.left && box.right <= bounds.right &&
              item.scrollWidth <= item.clientWidth + 1 && item.scrollHeight <= item.clientHeight + 1;
          });
        }), name).toBe(true);
        // The pager follows all selected rows. Verify actual keyboard
        // entry from the last box while the bulk bar is still visible.
        await region.getByRole('checkbox').last().focus();
        await page.keyboard.press('Tab');
        const size = page.getByRole('combobox');
        expect(await size.evaluate(node => document.activeElement === node && node.textContent === '25'), name).toBe(true);
        await page.keyboard.press('Tab');
        expect(await page.locator('[data-mui-pagination-action="next"]').evaluate(node => {
          const box = node.getBoundingClientRect(), style = getComputedStyle(node);
          const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          return document.activeElement === node && ring > 0 && box.top >= ring && box.bottom + ring <= innerHeight + 1;
        }), name).toBe(true);
        expect(await page.getByText(locale === 'ru' ? '1–25 из 46' : '1–25 of 46').isVisible(), name).toBe(true);
        await region.focus();
        for (const action of ['publish', 'review']) {
          await page.keyboard.press('Shift+Tab');
          expect(await page.evaluate(() => {
            const button = document.activeElement;
            if (!(button instanceof HTMLButtonElement) || !button.matches(':focus-visible')) return false;
            const box = button.getBoundingClientRect(), style = getComputedStyle(button);
            const bar = button.parentElement!.getBoundingClientRect();
            const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            return ring > 0 && box.left - ring >= Math.max(0, bar.left) && box.right + ring <= Math.min(innerWidth, bar.right)
              && box.top - ring >= 0 && box.bottom + ring <= innerHeight;
          }), name + ' ' + action).toBe(true);
          await page.keyboard.press('Enter');
          expect(await page.title(), name).toBe(action + '-25');
        }
        expect(await count.count(), name).toBe(0);
        expect(await region.evaluate(node => document.activeElement === node && node.matches(':focus-visible')), name).toBe(true);
      }
    }
  }
}

async function checkCellFocus(page: Page, read: (state: string) => Promise<void>) {
  const region = page.getByRole('region', { name: 'Items' });
  const offset = () => region.evaluate(node => node.scrollLeft);
  const reset = () => region.evaluate(node => { node.scrollLeft = 0; });
  const check = async (name: string, key = 'Tab') => {
    const top = await page.evaluate(() => window.scrollY);
    await page.keyboard.press(key);
    const action = region.getByRole('button', { name });
    expect(await action.evaluate(node => {
      const box = node.getBoundingClientRect(), style = getComputedStyle(node);
      const viewport = node.closest<HTMLElement>('[role="region"]')!;
      const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return document.activeElement === node && node.matches(':focus-visible') && ring > 0 &&
        box.left - ring >= left && box.right + ring <= left + viewport.clientWidth;
    }), name).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(top);
  };
  await page.setViewportSize({ width: 320, height: 640 });
  await read('actions');
  const field = page.getByRole('textbox', { name: 'Next field' });
  const pause = region.getByRole('button', { name: 'Pause' });
  for (const dir of ['ltr', 'rtl']) {
    await page.evaluate(value => { document.documentElement.dir = value; }, dir);
    for (const visible of [1, 8, 'button'] as const) {
      await region.focus();
      await reset();
      // Column metrics depend on the font and direction. A fully hidden
      // button would be scrolled into view by Chrome itself.
      const difference = await pause.evaluate((node, pixels) => {
        const viewport = node.closest<HTMLElement>('[role="region"]')!;
        const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
        const overlap = () => {
          const box = node.getBoundingClientRect();
          return document.documentElement.dir === 'rtl' ? box.right - left : left + viewport.clientWidth - box.left;
        };
        viewport.style.setProperty('--item-width', '253px');
        const expected = pixels === 'button' ? node.getBoundingClientRect().width : pixels;
        viewport.style.setProperty('--item-width', (253 + overlap() - expected) + 'px');
        return overlap() - expected;
      }, visible);
      expect(Math.abs(difference)).toBeLessThan(0.5);
      await check('Pause');
      expect(Math.sign(await offset())).toBe(dir === 'rtl' ? -1 : 1);
      await reset();
      await check('Publish');
      await reset();
      await check('Pause', 'Shift+Tab');
    }
    // A pointer on the visible part must not shift the button under it.
    await region.focus();
    await reset();
    const box = await pause.boundingBox();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    expect(await pause.evaluate(node => document.activeElement === node)).toBe(true);
    expect(await offset()).toBe(0);
    await region.focus();
    await check('Pause');
    await read('actions-busy');
    await reset();
    await read('actions');
    expect(await pause.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await offset()).toBe(0);
    await read('actions-busy');
    await page.keyboard.press('Tab');
    await read('actions');
    expect(await field.evaluate(node => document.activeElement === node)).toBe(true);
    expect(await offset()).toBe(0);
    await check('Publish', 'Shift+Tab');
  }
  await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
  await page.setViewportSize({ width: 320, height: 570 });
}

const consumer = process.env.PRISM_CONSUMER_ROOT;
it.runIf(consumer || process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_FIELD_BROWSER === '1')('keeps focus on the valid row and cancels interrupted page choices', async () => {
  const { build } = await import('vite');
  const { chromium } = await import('@playwright/test');
  const origin = 'https://table.invalid/';
  // The release check runs the same scenario from the verified npm installation.
  // No alias or workspace config can satisfy an absent public export there.
  const root = consumer || resolve(import.meta.dirname, '../../..');
  const input = resolve(root, consumer ? 'admin-data-focus.tsx' : 'tests/fixtures/admin-data-focus.tsx');
  const files = browserAssets(origin, await build({
    root,
    resolve: consumer ? undefined : { alias: {
      '@omnitron-dev/prism/components': resolve(root, 'src/components/index.ts'),
      '@omnitron-dev/prism/theme': resolve(root, 'src/theme/index.ts'),
    } },
    configFile: false, publicDir: false, logLevel: 'error',
    build: {
      write: false, emptyOutDir: false, minify: false,
      rolldownOptions: { input },
    },
  }));
  const browser = await chromium.launch({ executablePath: process.env.PRISM_CHROMIUM_PATH });
  try {
    for (const width of [320, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 570 }, serviceWorkers: 'block', offline: true });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => {
        const file = files.get(route.request().url());
        return file ? route.fulfill(file) : route.abort();
      });
      await page.goto(origin);
      const region = page.getByRole('region', { name: 'Items' });
      const read = (state: string) => page.evaluate(async value => {
        dispatchEvent(new CustomEvent('read', { detail: value }));
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
      }, state);
      const press = (key: string) => page.keyboard.press(key);
      const focused = (target: typeof region) => target.evaluate(node => document.activeElement === node);
      await region.waitFor();
      await press('Tab');
      await press('End');
      const last = page.getByRole('row', { name: 'b', exact: true });
      expect(await focused(last)).toBe(true);
      await read('busy');
      expect(await focused(region)).toBe(true);
      await read('ready');
      expect(await focused(last)).toBe(true);
      await press('Enter');
      expect(await page.title()).toBe('one/b');
      await read('busy');
      await press('Tab');
      await read('ready');
      expect(await focused(page.getByRole('button', { name: 'After table' }))).toBe(true);
      await press('Shift+Tab');
      await press('End');
      await read('busy');
      await read('replace');
      expect(await focused(region)).toBe(true);
      // Same id and label, different composite rowKey. The replacement
      // must require a new explicit navigation before it can be opened.
      await press('Enter');
      expect(await page.title()).toBe('one/b');
      await press('End');
      await press('Enter');
      expect(await page.title()).toBe('two/b');
      await read('replace-busy');
      expect(await focused(region)).toBe(true);
      await read('checks');
      await press('Tab');
      await press('Tab');
      const checkbox = page.getByRole('checkbox', { name: 'select row' }).first();
      expect(await focused(checkbox)).toBe(true);
      await read('checks-busy');
      expect(await focused(region)).toBe(true);
      await read('checks');
      expect(await focused(checkbox)).toBe(true);

      if (width === 320) await checkCellFocus(page, read);
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      if (width === 320) await checkCellFocus(page, read);

      // A portalled size choice cannot outlive a refresh or a change of scope.
      await read('size');
      const before = await page.title();
      const pager = page.locator('.MuiTablePagination-root');
      expect(await pager.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await region.focus();
      await press('Tab');
      const size = page.getByRole('combobox');
      expect(await focused(size)).toBe(true);
      await press('Enter');
      await press('ArrowUp');
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('100');
      await read('size-busy');
      expect(await page.getByRole('listbox').count()).toBe(0);
      expect(await focused(region)).toBe(true);
      await read('size');
      await press('Enter');
      expect(await page.title()).toBe(before);
      await press('Tab');
      await press('Enter');
      expect(await page.getByRole('option', { selected: true }).textContent()).toBe('20');
      await read('loading');
      expect(await page.getByRole('table').getAttribute('aria-busy')).toBe('true');
      expect(await page.getByRole('listbox').count()).toBe(0);
      expect(await pager.count()).toBe(0);
      expect(await focused(region)).toBe(true);
      await read('empty');
      await press('Tab');
      expect(await focused(page.getByRole('button', { name: 'Previous page' }))).toBe(true);
      await press('Enter');
      expect(await page.title()).toBe('page-0');

      // Fixed-size pagination. Don't lose the keyboard when Next or Previous
      // becomes disabled or the separate empty-page return button unmounts.
      const next = page.getByRole('button', { name: /next page/i });
      const previous = page.getByRole('button', { name: /previous page/i });
      await read('loading');
      expect(await focused(region)).toBe(true);
      await read('first');
      expect(await size.count()).toBe(0);
      expect(await focused(next)).toBe(true);
      for (const delayed of [false, true]) {
        for (const [key, index, target] of [
          ['Enter', 1, next], ['Enter', 2, previous], ['Space', 1, previous], ['Space', 0, next],
        ] as const) {
          await press(key);
          expect(await page.title()).toBe('page-' + index);
          if (delayed) {
            await read('loading');
            expect(await focused(region)).toBe(true);
            expect(await pager.count()).toBe(0);
          }
          await read(['first', 'middle', 'last'][index]!);
          expect(await focused(target)).toBe(true);
          expect(await next.isDisabled()).toBe(index === 2);
          expect(await previous.isDisabled()).toBe(index === 0);
        }
      }
      await read('ready');
      expect(await focused(region)).toBe(true);
      await read('first');
      await press('Tab');
      await press('Enter');
      await read('loading');
      await press('Tab');
      const after = page.getByRole('button', { name: 'After table' });
      expect(await focused(after)).toBe(true);
      await read('middle');
      expect(await focused(after)).toBe(true);
      await read('partial');
      expect(await page.getByRole('status').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

      // An immediate failure must not strand Escape on the document body.
      await press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Clear list?' });
      const confirm = dialog.getByRole('button', { name: 'Confirm' });
      await dialog.waitFor();
      expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await press('Tab');
      await press('Tab');
      expect(await focused(confirm)).toBe(true);
      await press('Enter');
      await press('Escape');
      expect(await page.title()).toBe('confirm');
      expect(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled()).toBe(true);
      await page.evaluate(() => { dispatchEvent(new Event('refuse')); });
      await expect.poll(() => confirm.isEnabled()).toBe(true);
      expect(await focused(dialog)).toBe(true);
      await press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await focused(after)).toBe(true);
      await press('Enter');
      await dialog.waitFor();
      await press('Tab');
      expect(await focused(dialog.getByRole('button', { name: 'Cancel' }))).toBe(true);
      await press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      expect(await focused(after)).toBe(true);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await read('size-dense');
      await checkPageSize(page);
      // The first fallback has a box inside the window but is fully clipped
      // by its parent. Once the last row goes away the table stays visible.
      await read('review');
      const queue = page.getByRole('region', { name: 'Pending requests' });
      const review = page.getByRole('button', { name: 'Review' });
      const resolveRequest = page.getByRole('button', { name: 'Resolve' });
      await queue.focus();
      await press('Tab');
      expect(await focused(review)).toBe(true);
      await press('Enter');
      await resolveRequest.waitFor();
      await press('Escape');
      await resolveRequest.waitFor({ state: 'detached' });
      await expect.poll(() => focused(review)).toBe(true);
      const position = () => page.evaluate(() => [window.scrollX, window.scrollY]);
      const beforeReview = await position();
      await press('Enter');
      await resolveRequest.waitFor();
      const reviewDialog = page.getByRole('dialog', { name: 'Проверка заявки №20270000000001' });
      const closeButton = reviewDialog.getByRole('button', { name: 'Закрыть' });
      await press('Tab');
      expect(await focused(closeButton)).toBe(true);
      expect(await reviewDialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await closeButton.evaluate(node => {
        const box = node.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth;
      })).toBe(true);
      await press('Tab');
      expect(await focused(resolveRequest)).toBe(true);
      await press('Enter');
      await resolveRequest.waitFor({ state: 'detached' });
      await expect.poll(() => focused(queue)).toBe(true);
      expect(await review.count()).toBe(0);
      expect(await position()).toEqual(beforeReview);
      expect(await queue.evaluate(node => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return box.top >= 0 && box.top < innerHeight && box.left >= 0 && box.right <= innerWidth
          && node.matches(':focus-visible') && style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2;
      })).toBe(true);
      // A pending read disables header controls before the new rows arrive.
      // Keep the keyboard inside the results, then respect a deliberate exit.
      await read('sort');
      await region.focus();
      await press('Tab');
      expect(await focused(region.getByRole('button', { name: 'Name' }))).toBe(true);
      await press('Enter');
      expect(await page.title()).toBe('sort-id');
      await read('sort-loading');
      expect(await focused(region)).toBe(true);
      await press('Tab');
      expect(await focused(after)).toBe(true);
      await read('sort');
      expect(await focused(after)).toBe(true);
      await read('checks');
      await region.focus();
      await press('Tab');
      expect(await focused(region.getByRole('checkbox', { name: 'select all rows on page' }))).toBe(true);
      await read('checks-busy');
      expect(await focused(region)).toBe(true);
      await read('checks');
      expect(await focused(region)).toBe(true);
      if (width === 320) await checkBulkActions(page, read);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 45_000);
