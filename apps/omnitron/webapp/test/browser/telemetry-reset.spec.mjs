import { randomUUID } from 'node:crypto';
import { expect, stubInventory, test } from './fixtures.mjs';

const controller = 'controller-' + 'region'.repeat(14);
const database = 'history_' + 'data'.repeat(12);
const viewports = [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1280, height: 800 }];

for (const viewport of viewports) {
  for (const pageName of ['logs', 'metrics']) {
    test(`reviewing ${pageName} at ${viewport.width}px requires fresh confirmation and fits by keyboard`, async ({ page, url }) => {
      const previews = [], writes = [];
      const entry = { id: 'one', timestamp: new Date().toISOString(), app: 'omnitron', message: 'synthetic log', level: 'info' };
      await stubInventory(page, {
        'OmnitronLogs.queryLogs': { entries: [entry], total: 1, byLevel: [] },
        'OmnitronLogs.streamLogs': [entry],
        'OmnitronMetrics.querySeries': [{ app: 'example/dev/api', name: 'cpu_percent', labels: {},
          points: [{ timestamp: Date.now() - 10_000, value: 8 }] }],
        'OmnitronTelemetry.previewReset': ({ scope }) => {
          const review = randomUUID();
          previews.push({ scope, review });
          const kinds = scope === 'both' ? ['metrics', 'logs'] : [scope];
          return { scope, review, controller, database, expiresAt: new Date(Date.now() + 60_000).toISOString(),
            targets: kinds.map(kind => ({ kind, bytes: 4096 })) };
        },
        'OmnitronTelemetry.resetHistory': input => {
          writes.push(input);
          return { scope: input.scope, controller, database, completedAt: new Date().toISOString(),
            targets: ['metrics', 'logs'].map(kind => ({ kind, beforeBytes: 4096, afterBytes: 0 })) };
        },
      }, 'online', { role: 'admin' });
      await page.setViewportSize(viewport);
      await page.goto(url + '/' + pageName);
      const main = page.getByRole('main');
      const trigger = page.getByRole('button', { name: 'Reset history' });
      await expect(trigger).toBeInViewport({ ratio: 1 });
      const fits = async element => expect(await element.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await fits(main);
      await fits(page.locator('[data-keyboard-region="Page tools"]'));
      await trigger.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Reset Omnitron history' });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      const confirmation = dialog.getByRole('textbox');
      await expect(cancel).toBeFocused();
      await expect(confirmation).toHaveAccessibleName(`Type RESET ${pageName.toUpperCase()} to confirm`);
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      expect(writes).toEqual([]);
      await trigger.press('Enter');
      await confirmation.fill('RESET ' + pageName.toUpperCase());
      const single = dialog.getByRole('button', { name: 'Delete ' + pageName });
      await expect(single).toBeEnabled();
      await page.keyboard.press('Shift+Tab');
      await expect(dialog.getByRole('radio', { checked: true })).toBeFocused();
      await page.keyboard.press(pageName === 'logs' ? 'ArrowRight' : 'ArrowLeft');
      await expect(confirmation).toHaveAccessibleName('Type RESET BOTH to confirm');
      await expect(confirmation).toHaveValue('');
      const remove = dialog.getByRole('button', { name: 'Delete metrics and logs' });
      await expect(remove).toBeDisabled();
      await fits(dialog);
      await fits(dialog.getByRole('region'));
      await fits(dialog.getByRole('status'));
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await expect(remove).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Tab');
      await expect(confirmation).toBeFocused();
      await confirmation.fill('RESET ' + pageName.toUpperCase());
      await expect(remove).toBeDisabled();
      await page.keyboard.press('Enter');
      expect(writes).toEqual([]);
      await confirmation.fill('RESET BOTH');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      await expect(cancel).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(remove).toBeFocused();
      expect(writes).toEqual([]);
      await page.keyboard.press('Enter');
      await expect(dialog.getByText(/History reset completed/)).toBeVisible();
      await fits(dialog.getByRole('region'));
      await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(trigger).toBeFocused();
      expect(previews.map(value => value.scope)).toEqual([pageName, pageName, 'both']);
      expect(writes).toEqual([previews.at(-1)]);
    });
  }
}
