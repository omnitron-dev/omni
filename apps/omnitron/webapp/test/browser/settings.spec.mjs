import { test, expect, stubInventory } from './fixtures.mjs';

test('Settings keeps tab history and reads only the visible section', async ({ page, url }) => {
  const reads = [];
  await stubInventory(page, {
    'OmnitronBackend.status': () => {
      reads.push('runtime');
      return { mode: 'resident' };
    },
    'OmnitronAuth.getActiveSessions': () => {
      reads.push('sessions');
      return [];
    },
  });
  await page.goto(url + '/settings?tab=sessions');
  await expect(page.getByText('No active sessions found.')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Security' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Notifications' }).click();
  await expect(page).toHaveURL(url + '/settings?tab=notifications');
  await expect(page.getByRole('tab', { name: 'Notifications', selected: true })).toBeVisible();
  expect(reads).toEqual(['sessions']);
  await page.goBack();
  // A kept panel can show the previous empty response before the new read arrives.
  await expect.poll(() => reads.slice()).toEqual(['sessions', 'sessions']);
  await expect(page.getByText('No active sessions found.')).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('tab', { name: 'Notifications', selected: true })).toBeVisible();
  expect(reads).toEqual(['sessions', 'sessions']);
  await page.getByRole('tab', { name: 'General' }).click();
  await expect(page).toHaveURL(url + '/settings');
  await expect(page.getByText('Resident owner', { exact: true })).toBeVisible();
});
