import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { getContrastRatio, rgbToHex } from '../../src/theme/utils/color';

test.use({ video: 'off' });

test('insertions and deletions remain readable across live scheme changes', async ({ page }) => {
  await page.goto('/test/research');
  const review = page.getByRole('region', { name: 'Document changes' });
  const marks = review.locator('del, ins');
  await expect(marks).toHaveCount(2);
  for (const dark of [false, true, false]) {
    await page.getByRole('checkbox', { name: 'Dark theme' }).setChecked(dark);
    // Composite the actual translucent mark over its code pane, including CSS variables.
    const colors = await marks.evaluateAll((elements) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      const paint = (color: string): [number, number, number] => {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        return [pixel[0]!, pixel[1]!, pixel[2]!];
      };
      return elements.map((mark) => {
        const ink = getComputedStyle(mark);
        const paper = paint(getComputedStyle(mark.closest('pre')!).backgroundColor);
        const bg = paint(ink.backgroundColor);
        return { paper, bg, text: paint(ink.color) };
      });
    });
    for (const { paper, bg, text } of colors) {
      expect(paper[0] < 128).toBe(dark);
      expect(getContrastRatio(rgbToHex(...text), rgbToHex(...bg))).toBeGreaterThanOrEqual(4.5);
    }
    expect(colors[0]!.bg).not.toEqual(colors[1]!.bg);
  }
});

test('document review adapts to a narrow column and retains keyboard focus in dark mode', async ({ page }) => {
  await page.goto('/test/research');
  await page.getByRole('checkbox', { name: 'Dark theme' }).check();
  const review = page.getByRole('region', { name: 'Document changes' });
  const panes = review.locator('pre');
  await expect(panes).toHaveCount(2);
  const sameRow = () =>
    panes.evaluateAll(([a, b]) => a!.getBoundingClientRect().top === b!.getBoundingClientRect().top);
  await expect.poll(sameRow).toBe(true);
  await page.setViewportSize({ width: 340, height: 640 });
  await expect.poll(sameRow).toBe(false);
  expect(await review.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const next = review.getByRole('button', { name: 'Next change' });
  await next.press('Enter');
  await expect(next).toBeFocused();
  await expect(next).toBeDisabled();
  await expect(review.locator('del')).toHaveText('y');
  const layout = review.getByRole('button', { name: 'Side by side' });
  await layout.press('Space');
  await expect(layout).toHaveAttribute('aria-pressed', 'false');
  await expect(panes).toHaveCount(1);
  const audit = await new AxeBuilder({ page }).include('section[aria-label="Document changes"]').analyze();
  expect(audit.violations.map(({ id }) => id)).toEqual([]);
});
