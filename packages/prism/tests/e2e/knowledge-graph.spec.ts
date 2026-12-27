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
}
