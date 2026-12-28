import { expect, test } from '@playwright/test';

for (const width of [320, 360, 1280]) {
  for (const dir of ['ltr', 'rtl']) {
    test(`StatCard fits its own column at ${width}px, ${dir}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/test/dashboard-block?stats&dir=${dir}`);
      const compact = page.getByTestId('compact-stat');
      await expect(compact).toContainText('Durchschnittsgeschwindigkeit');
      await expect(compact).toContainText('Auswertungsgeschwindigkeit');
      await expect(compact).toContainText('+12.5%');
      for (const card of [compact, page.getByTestId('full-stat')]) {
        await expect(card).toContainText('123456789012345678.90');
        // The card itself clips overflow, so a viewport-only check misses lost digits.
        const excess = await card.evaluate((el) => Math.max(
          ...[el, ...el.querySelectorAll('*')].map((node) => node.scrollWidth - node.clientWidth)
        ));
        expect(excess).toBeLessThanOrEqual(1);
      }
      await expect(page.getByTestId('compact-symbol')).toHaveCount(1);
      await expect(page.getByTestId('compact-symbol')).toBeHidden();
      await expect(page.getByTestId('full-symbol')).toBeVisible();
      expect(await page.getByTestId('full-stat').ariaSnapshot()).not.toContain('★');
    });
  }
}
