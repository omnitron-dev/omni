// @vitest-environment node
import type { Locator, Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchCompactBrowser } from '../../tests/fixtures/compact-browser.js';

async function checkCaptions(page: Page) {
  const bar = page.getByTestId('compact-actions');
  const labels = bar.getByTestId(/^compact-label-/);
  expect(await labels.count()).toBe(6);
  const metrics = await labels.evaluateAll((nodes) =>
    nodes.map((node) => {
      const action = node.closest('button')!;
      const box = action.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(node);
      const ink = text.getBoundingClientRect();
      return {
        label: node.textContent,
        clipped: node.scrollWidth > node.clientWidth || ink.left < box.left - 0.5 || ink.right > box.right + 0.5,
        outside: box.left < -0.5 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5,
        family: getComputedStyle(node).fontFamily,
      };
    })
  );
  expect(metrics.filter((m) => m.clipped || m.outside || !m.label?.trim())).toEqual([]);
  if (process.env.PRISM_MANROPE_DIR) {
    expect(metrics.every((m) => m.family.startsWith('Manrope'))).toBe(true);
    expect(
      await page.evaluate(() => [...document.fonts].some((f) => f.family === 'Manrope' && f.status === 'loaded'))
    ).toBe(true);
  }
  // Client widths alone do not reveal clipped ascenders, descenders or overhangs.
  const still = '.MuiTouchRipple-root { display:none !important }';
  // The browser's own tap highlight can still be fading in forced colors.
  await expect
    .poll(
      async () => {
        const original = await bar.screenshot({ animations: 'disabled', style: still });
        const unclipped = await bar.screenshot({
          animations: 'disabled',
          style:
            still + '[data-testid^="compact-label-"] { overflow: visible !important; text-overflow: clip !important }',
        });
        return original.equals(unclipped);
      },
      { timeout: 2500, message: 'caption pixels changed after disabling clipping' }
    )
    .toBe(true);
}

async function checkKeyboard(action: Locator, forced: boolean) {
  const result = await action.evaluate((node) => {
    const root = getComputedStyle(node);
    const icon = node.querySelector('[data-prism-focus-icon]')!;
    const ring = getComputedStyle(icon);
    const rect = icon.getBoundingClientRect();
    const pad = parseFloat(ring.outlineWidth) + parseFloat(ring.outlineOffset);
    const box = node.getBoundingClientRect();
    const swatch = document.createElement('span');
    swatch.style.cssText = 'color: Highlight; forced-color-adjust: none';
    document.body.append(swatch);
    const highlight = getComputedStyle(swatch).color;
    swatch.remove();
    return {
      focused: node === document.activeElement && node.matches(':focus-visible, .Mui-focusVisible'),
      root: [root.outlineStyle, root.boxShadow],
      ring: [ring.outlineStyle, ring.outlineWidth, ring.borderRadius],
      color: ring.outlineColor,
      highlight,
      square: rect.width === rect.height && rect.width > 0,
      fits:
        rect.left - pad >= Math.max(box.left, 0) - 0.5 &&
        rect.right + pad <= Math.min(box.right, innerWidth) + 0.5 &&
        rect.top - pad >= box.top - 0.5 &&
        rect.bottom + pad <= box.bottom + 0.5,
    };
  });
  expect(result, action.toString()).toMatchObject({
    focused: true,
    root: ['none', 'none'],
    ring: ['solid', '2px', '50%'],
    square: true,
    fits: true,
  });
  if (forced) expect(result.color).toBe(result.highlight);
}

async function checkPointer(action: Locator, tap: boolean) {
  if (tap) await action.tap();
  else await action.click();
  const state = await action.evaluate((node) => ({
    control: node.getAttribute('data-testid'),
    native: node.matches(':focus-visible'),
    mui: node.classList.contains('Mui-focusVisible'),
    active: node === document.activeElement,
    root: getComputedStyle(node).outlineStyle,
    ring: getComputedStyle(node.querySelector('[data-prism-focus-icon]')!).outlineStyle,
  }));
  expect(state, JSON.stringify({ tap, ...state })).toMatchObject({ root: 'none', ring: 'none', active: true });
}

describe.runIf(process.env.PRISM_CHROMIUM_PATH || process.env.PRISM_COMPACT_BROWSER === '1')('compact controls', () => {
  let test: Awaited<ReturnType<typeof launchCompactBrowser>>;

  beforeAll(async () => {
    test = await launchCompactBrowser();
  }, 20_000);
  afterAll(async () => {
    await test?.browser.close();
  });

  it('separates labels and values and fits action text when the root font size doubles', async () => {
    const { page, open } = test;
    for (const width of [320, 1280]) {
      await open(width, 'ru', width === 320 ? 'dark' : 'light', true);
      const form = page.getByTestId('form-controls');
      await page.addStyleTag({ content: '* { transition: none !important; }' });
      await form.locator('.MuiInputLabel-shrink').nth(5).waitFor();
      for (const size of [16, 32]) {
        await page.evaluate(px => document.documentElement.style.setProperty('font-size', px + 'px', 'important'), size);
        const measured = await form.evaluate(root => {
          const ink = (node: Element) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getBoundingClientRect();
          };
          const fields = [...root.querySelectorAll('.MuiInputLabel-root')].map(label => {
            const value = label.parentElement!.querySelector('[role=combobox]')!;
            const text = ink(value);
            const box = value.getBoundingClientRect();
            return {
              gap: text.top - ink(label).bottom,
              bottom: box.bottom - text.bottom,
              height: box.height,
              font: parseFloat(getComputedStyle(value).fontSize),
            };
          });
          const actions = [...root.querySelectorAll('button, .MuiChip-label')].map(node => {
            const box = (node.closest('.MuiChip-root') ?? node).getBoundingClientRect();
            const text = ink(node);
            return {
              font: parseFloat(getComputedStyle(node).fontSize),
              inset: Math.min(text.top - box.top, box.bottom - text.bottom, text.left - box.left, box.right - text.right),
            };
          });
          return { fields, actions, overflow: root.scrollWidth - root.clientWidth };
        });
        const where = `viewport ${width}px, root ${size}px`;
        expect(measured.overflow, where).toBe(0);
        expect(measured.fields).toHaveLength(6);
        for (const field of measured.fields) {
          expect(field.font, where).toBe((width === 320 ? 16 : 15) * size / 16);
          expect(field.gap, where).toBeGreaterThan(0);
          expect(field.bottom, where).toBeGreaterThanOrEqual(0);
        }
        if (size === 16) expect(measured.fields.map(field => field.height)).toEqual([40, 48, 28, 56, 56, 32]);
        expect(measured.actions.map(action => action.font), where).toEqual(
          [13, 13, 13, 14, 14, 13].map(px => px * size / 16)
        );
        for (const action of measured.actions) expect(action.inset, where).toBeGreaterThanOrEqual(-0.5);
      }
    }
  });

  it('keeps both range bounds, toggle and results readable through a keyboard reset', async () => {
    const { page, open } = test;
    for (const width of [320, 1280]) {
      await open(width, 'en', 'light', true);
      const filters = page.getByRole('region', { name: 'Shipment filters' });
      const min = filters.getByRole('spinbutton', { name: 'Number of items per shipment min' });
      const max = filters.getByRole('spinbutton', { name: 'Number of items per shipment max' });
      const toggle = filters.getByRole('button', { name: 'Show only items available for immediate shipping' });
      await min.waitFor();
      expect(await filters.getByRole('group', { name: 'Number of items per shipment' }).isVisible()).toBe(true);
      expect(await filters.locator('label').allTextContents()).toEqual(['min', 'max']);
      for (const size of [16, 32]) {
        await page.evaluate(px => document.documentElement.style.setProperty('font-size', px + 'px', 'important'), size);
        const cut = await filters.evaluate(root => {
          const labels = root.querySelectorAll('label, input, .MuiChip-label, .MuiTypography-caption');
          return [...labels].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent);
        });
        expect(cut, `${width}px, root ${size}px`).toEqual([]);
        expect(await filters.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      const focused = (locator: Locator) => locator.evaluate(el => document.activeElement === el);
      await min.focus();
      await page.keyboard.press('Tab');
      expect(await focused(max)).toBe(true);
      await page.keyboard.press('Tab');
      expect(await focused(toggle)).toBe(true);
      await page.keyboard.press('Space');
      await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('true');
      await page.keyboard.press('Tab');
      expect(await focused(filters.getByRole('button', { name: 'Clear all filters' }))).toBe(true);
      await page.keyboard.press('Enter');
      await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('false');
      expect(await min.inputValue()).toBe('');
      expect(await max.inputValue()).toBe('');
    }
  });

  it('keeps the complete keyboard outline inside the first and last scrollable tabs', async () => {
    const { open, page } = test;
    for (const width of [320, 1280]) {
      await open(width, 'en', 'dark');
      await page.getByRole('button', { name: 'Reverse' }).focus();
      await page.keyboard.press('Tab');
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Current');
      for (const [key, name] of [['ArrowLeft', 'All'], ['End', 'Archive']] as const) {
        await page.keyboard.press(key);
        const tab = page.getByRole('tab', { name, exact: true });
        await expect.poll(() => tab.evaluate((node) => {
          const edge = node.closest('.MuiTabs-scroller')!.getBoundingClientRect();
          const box = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          return document.activeElement === node && style.outlineStyle === 'solid' &&
            parseFloat(style.outlineWidth) >= 2 && box.left - reach >= edge.left - 0.5 &&
            box.top - reach >= edge.top - 0.5 && box.right + reach <= edge.right + 0.5 &&
            box.bottom + reach <= edge.bottom + 0.5;
        })).toBe(true);
      }
    }
  }, 20_000);

  it('keeps the focus ring on the icon and captions readable at narrow widths', async () => {
    const { open, page } = test;
    for (const width of [320, 360, 390]) {
      for (const locale of ['ru', 'en']) {
        for (const appearance of width === 320 ? ['light', 'dark', 'forced'] : ['light', 'dark']) {
          const forced = appearance === 'forced';
          const mode = appearance === 'light' ? 'light' : 'dark';
          await page.emulateMedia({ forcedColors: forced ? 'active' : 'none', colorScheme: mode });
          await open(width, locale, mode);
          await checkCaptions(page);
          const summary = page.getByTestId('compact-summary');
          await page.keyboard.press('Tab');
          await checkKeyboard(summary, forced);
          await checkPointer(summary, locale === 'ru');
          expect(await summary.getAttribute('aria-expanded')).toBe('true');
          for (let i = 0; i < 6; i++) {
            const action = page.getByTestId(`compact-action-${i}`);
            await page.keyboard.press('Tab');
            await checkKeyboard(action, forced);
            await checkPointer(action, i % 2 === 0);
            expect(await action.getAttribute('aria-pressed')).toBe('true');
            if (i === 0) {
              await page.keyboard.press('Space');
              await checkKeyboard(action, forced);
              expect(await action.getAttribute('aria-pressed')).toBe('false');
              await page.keyboard.press('Space');
            }
          }
          await page.keyboard.press('Tab');
          const fallback = page.getByTestId('no-icon');
          expect(
            await fallback.evaluate(
              (node) => node === document.activeElement && getComputedStyle(node).outlineStyle === 'solid'
            )
          ).toBe(true);
          await checkCaptions(page);
        }
      }
    }
  }, 45_000);

  it('keeps one row of equally spaced position marks without creating extra tab stops', async () => {
    const { open, page } = test;
    for (const locale of ['en', 'ru']) {
      for (const forcedColors of ['none', 'active'] as const) {
        await page.emulateMedia({ forcedColors });
        await open(320, locale, 'light');
        const strips = page.getByTestId('position-strip');
        expect(await strips.count()).toBe(5);
        expect(await strips.locator('button, a, [tabindex]').count()).toBe(0);
        for (const [index, count] of [1, 18, 19, 24, 25].entries()) {
          const strip = strips.nth(index);
          const value = Math.ceil(count / 2);
          const label =
            count === 18
              ? locale === 'ru'
                ? 'Всего 18'
                : 'Total 18'
              : `${value} ${locale === 'ru' ? 'из' : 'of'} ${count}`;
          expect(await strip.getByTestId('position-label').innerText()).toBe(label);
          const marks = await strip
            .getByTestId('position-track')
            .locator('> span')
            .evaluateAll((nodes) =>
              nodes.map((node) => {
                const rect = node.getBoundingClientRect();
                return {
                  current: node.hasAttribute('data-current'),
                  color: getComputedStyle(node).backgroundColor,
                  x: rect.left + rect.width / 2,
                  y: rect.top + rect.height / 2,
                  height: rect.height,
                };
              })
            );
          expect(marks).toHaveLength(count > 24 ? 0 : count);
          for (const [i, mark] of marks.entries()) {
            expect(mark.current).toBe(count !== 18 && i === value - 1);
            expect(mark.height).toBe(mark.current ? 8 : 4);
            expect(mark.y).toBe(marks[0]!.y);
            expect(mark.x).toBeGreaterThan(0);
            expect(mark.x).toBeLessThan(320);
            if (count > 1) {
              expect(mark.color === marks[0]!.color).toBe(!mark.current);
              const step = (marks[count - 1]!.x - marks[0]!.x) / (count - 1);
              expect(step).toBeGreaterThan(8);
              expect(Math.abs(mark.x - marks[0]!.x - i * step)).toBeLessThan(0.5);
            }
          }
        }
      }
    }
  }, 15_000);

  it('aligns equal values, endpoints and missing data after reordering long labels', async () => {
    const { open, page } = test;
    const shapes = ['circle', 'square', 'diamond', 'triangle', null];
    for (const width of [320, 390, 1280]) {
      for (const locale of ['ru', 'en']) {
        for (const mode of ['light', 'dark'] as const) {
          await page.emulateMedia({ forcedColors: 'none', colorScheme: mode });
          await open(width, locale, mode);
          expect(await page.locator('caption').innerText()).toContain(locale === 'ru' ? '0–24 мс' : '0–24 ms');
          const values = ['0', '12', '12', '24', locale === 'ru' ? 'Нет данных' : 'No data'];
          const read = () =>
            page.getByRole('row').evaluateAll((rows) =>
              rows.map((row) => {
                const track = row.querySelector('[aria-hidden=true][data-prism-scale-track]')!.getBoundingClientRect();
                const marker = row.querySelector('[data-prism-scale-marker]');
                const rect = marker?.getBoundingClientRect();
                const header = row.querySelector('th[scope=row]')!;
                const result = row.querySelector('bdi')!;
                return {
                  label: header.textContent,
                  value: result.textContent,
                  overflow: Math.max(
                    header.scrollWidth - header.clientWidth,
                    document.documentElement.scrollWidth - innerWidth
                  ),
                  start: track.left,
                  width: track.width,
                  center: rect ? rect.left + rect.width / 2 : null,
                  shape: marker?.getAttribute('data-prism-scale-marker') ?? null,
                };
              })
            );
          const rows = await read();
          expect(rows.map((row) => row.shape)).toEqual(shapes);
          expect(rows.map((row) => row.value)).toEqual(values);
          for (const row of rows) {
            expect(row.overflow).toBeLessThanOrEqual(1);
            expect(row.start).toBe(rows[0]!.start);
            expect(row.width).toBe(rows[0]!.width);
            expect(row.width).toBeGreaterThan(0);
            if (row.center !== null) {
              expect(Math.abs(row.center - row.start - (row.width * Number(row.value)) / 24)).toBeLessThan(0.5);
            }
          }
          await page.getByRole('button', { name: 'Reverse' }).click();
          expect(await read()).toEqual(rows.reverse());
        }
      }
    }
  }, 20_000);
});
