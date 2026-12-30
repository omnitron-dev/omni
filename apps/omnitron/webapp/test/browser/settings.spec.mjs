import { test, expect, stubInventory } from './fixtures.mjs';

test('Settings preserves the draft and focus on resize and clears passwords on navigation', async ({ page, url }) => {
  const reads = [];
  await stubInventory(page, {
    'OmnitronAuth.changePassword': () => reads.push('change'),
    'OmnitronAuth.getActiveSessions': () => reads.push('sessions'),
    'OmnitronBackend.status': () => reads.push('runtime'),
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(url + '/settings?tab=notifications');
  const picker = page.getByRole('combobox', { name: 'Settings' });
  await expect(picker).toHaveValue('notifications');
  await picker.selectOption('security');
  await expect(page).toHaveURL(url + '/settings?tab=security');
  const draft = page.getByLabel('Current Password', { exact: true });
  await draft.fill('unsaved');
  const panel = await page.getByRole('region', { name: 'Security' }).getAttribute('id');
  expect(panel).toBeTruthy();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByRole('tab', { name: 'Security', selected: true })).toBeVisible();
  await expect(page.getByRole('tabpanel', { name: 'Security' })).toHaveAttribute('id', panel);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('unsaved');
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(picker).toHaveValue('security');
  await expect(page.getByRole('region', { name: 'Security' })).toHaveAttribute('id', panel);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('unsaved');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.goBack();
  await expect(picker).toHaveValue('notifications');
  await expect(draft).toHaveCount(0);
  await page.goForward();
  await expect(picker).toHaveValue('security');
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue('');
  expect(reads).toEqual([]);
});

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
