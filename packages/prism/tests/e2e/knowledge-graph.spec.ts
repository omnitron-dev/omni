import { expect, test } from '@playwright/test';

for (const width of [360, 1280]) {
  test(`returns keyboard focus after closing the expanded graph at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto('/test/knowledge-graph');
    const expand = page.getByRole('button', { name: 'Expand workspace' });
    await expect(expand).toBeVisible();
    await expect(expand).not.toBeFocused();
    await expand.focus();

    for (const exit of ['escape', 'button']) {
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleName('Knowledge map');
      await expect(dialog.getByRole('button', { name: 'Close expanded workspace' })).toBeInViewport();
      if (exit === 'escape') {
        await page.keyboard.press('Escape');
      } else {
        await dialog.getByRole('button', { name: 'Close expanded workspace' }).press('Enter');
      }
      await expect(dialog).toHaveCount(0);
      await expect(expand).toBeFocused();
    }
  });

  test(`keeps the selected node under wheel zoom and resize at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/test/knowledge-graph?viewport=controlled');
    const scale = page.getByRole('status', { name: 'Scale' });
    const map = page.getByRole('region', { name: 'Map' });
    const source = map.getByRole('group', { name: /Source claim/ });
    const context = map.getByRole('group', { name: /Local context/ });
    const relative = async () => {
      const box = (await source.boundingBox())!;
      const canvas = (await map.boundingBox())!;
      return { x: box.x - canvas.x, y: box.y - canvas.y, width: box.width };
    };
    await source.press('Enter');
    await expect(page.getByRole('region', { name: 'Selected object' })).toContainText('Source claim');
    await expect(source).toBeFocused();
    await expect(scale).toHaveText('100%');
    const baseline = await relative();
    const pointer = (await source.boundingBox())!;
    await page.mouse.move(pointer.x + 80, pointer.y + 40);
    await page.mouse.wheel(0, -100);
    await expect(context).toBeVisible();
    const zoom = Number(await scale.getAttribute('data-zoom'));
    expect(zoom).toBeGreaterThan(1);
    await expect.poll(async () => Math.abs((await relative()).x - baseline.x - 80 * (1 - zoom))).toBeLessThan(1);
    await expect.poll(async () => Math.abs((await relative()).y - baseline.y - 40 * (1 - zoom))).toBeLessThan(1);
    expect((await relative()).width).toBeCloseTo(baseline.width * zoom, 0);
    await expect(source).toBeFocused();
    const anchored = await relative();
    await page.setViewportSize({ width: width === 360 ? 1280 : 360, height: 760 });
    const toggle = width === 360 ? 'Collapse graph index' : 'Objects and relations';
    await expect(page.getByRole('button', { name: toggle })).toBeVisible();
    await expect(source).toBeFocused();
    await expect(source).toBeInViewport();
    await expect.poll(async () => Math.abs((await relative()).x - anchored.x)).toBeLessThan(1);
    await expect.poll(async () => Math.abs((await relative()).y - anchored.y)).toBeLessThan(1);
    await expect(scale).toHaveAttribute('data-zoom', String(zoom));

    await map.press('ArrowRight');
    await expect.poll(async () => Math.abs((await relative()).x - anchored.x + 48)).toBeLessThan(1);
    await page.keyboard.press('-');
    await expect(context).toHaveCount(0);
    await expect(map).toBeFocused();
    await page.keyboard.press('=');
    await expect(context).toBeVisible();
    await source.focus();
    const current = (await source.boundingBox())!;
    await page.mouse.move(current.x + 80, current.y + 40);
    await page.mouse.wheel(0, -250);
    await expect(source).toHaveCount(0);
    await expect(map).toBeFocused();
    await page.keyboard.press('0');
    await expect(context).toBeInViewport();
    expect(errors).toEqual([]);
  });
}
