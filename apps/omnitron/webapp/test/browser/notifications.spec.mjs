import { expect, stubInventory, test } from './fixtures.mjs';

const first = {
  id: 'incident', ruleName: 'Already firing', severity: 'warning', node: null,
  firedAt: '2026-07-01T12:00:00.000Z', message: 'Check disk usage.', acknowledged: false,
};
const alert = {
  ...first, id: 'shared', ruleName: 'Storage limit', severity: 'critical',
  firedAt: '2026-07-01T12:01:00.000Z', message: 'Volume ' + 'x'.repeat(240),
};
const delivery = { id: 'shared', flowId: 'task-1', sequence: 12, title: 'Snapshot ready', at: Date.parse(first.firedAt) };

test('the narrow inbox separates workspace flows from global alerts and local reading from acknowledgement', async ({
  page, context, url,
}) => {
  const flows = [], writes = [];
  let latest = false, alertReads = 0;
  await stubInventory(context, {
    'OmnitronProject.listStacks': ['dev', 'other'].map(name => ({ name, status: 'stopped', apps: [] })),
    'OmnitronAlerts.getActiveAlerts': () => { alertReads++; return latest ? [alert, first] : [first]; },
    'OmnitronAlerts.acknowledgeAlert': input => { writes.push(input); return { success: true }; },
    'OmnitronFlows.notifications': input => {
      flows.push(input);
      if (input.workspace.stack !== 'dev') return { cursor: 0, items: [] };
      return input.after === 11 && latest
        ? { cursor: 12, items: [delivery] }
        : { cursor: input.after ?? 11, items: [] };
    },
    'OmnitronFlows.get': () => new Error('No flow detail requested in the inbox'),
  });
  await page.setViewportSize({ width: 320, height: 600 });
  await page.clock.install();
  await page.goto(url + '/projects/example?stack=dev');
  await expect.poll(() => flows.length > 0 && alertReads > 0).toBe(true);
  const trigger = page.getByRole('button', { name: 'Notifications', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Notifications' });
  await trigger.press('Enter');
  await expect(dialog.getByText('Already firing')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Refresh notifications' })).toBeEnabled();
  await expect(dialog.getByRole('status')).toHaveText('0 unread');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  latest = true;
  await page.clock.runFor(15_100);
  await expect(trigger).toHaveAccessibleDescription('0 unread');
  expect(alertReads).toBe(2);
  expect(flows).toHaveLength(2);
  await trigger.press('Space');
  await expect(dialog.getByRole('status')).toHaveText('2 unread');
  const flowLink = dialog.getByRole('link', { name: 'Open Snapshot ready' });
  await expect(flowLink).toHaveAttribute('href', '/projects/example/flows?flow=task-1&stack=dev');
  await expect(dialog.getByRole('link', { name: 'Open Storage limit' })).toHaveAttribute('href', '/alerts#firing');
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Unread', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Unread', exact: true }).press('Enter');
  await expect(dialog.getByText('Already firing')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Flows (1)' }).press('Space');
  await expect(dialog.getByText('Storage limit')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Mark visible as read' }).press('Enter');
  await expect(dialog.getByText('No unread notifications in this view.')).toBeVisible();
  await expect(dialog.getByRole('status')).toHaveText('1 unread');
  await dialog.getByRole('button', { name: 'All sources' }).press('Space');
  await expect(dialog.getByText('Storage limit')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('combobox', { name: 'Stack filter' }).click();
  await page.getByRole('option', { name: /^other/ }).click();
  await expect.poll(() => flows.some(entry => entry.workspace.stack === 'other' && entry.after === undefined)).toBe(true);
  await trigger.press('Enter');
  const all = dialog.getByRole('button', { name: 'All', exact: true });
  await expect(all).toBeEnabled();
  await all.press('Space');
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(flowLink).toHaveCount(0);
  await expect(dialog.getByText('Storage limit')).toBeVisible();
  await dialog.getByRole('button', { name: 'Mark read', exact: true }).press('Enter');
  await expect(dialog.getByRole('status')).toHaveText('0 unread');
  expect(writes).toHaveLength(0);
  await dialog.getByRole('link', { name: 'Open Storage limit' }).press('Enter');
  await expect(page).toHaveURL(url + '/alerts#firing');
  await expect(page.getByRole('region', { name: 'Active alerts across all workspaces' })).toBeVisible();
});

test('a flow reader without a destination can read the feed and recover its cursor after a temporary outage', async ({
  context, page, url,
}) => {
  const cursors = [];
  let failed = false;
  await stubInventory(context, {
    'OmnitronFlows.notifications': ({ after }) => {
      cursors.push(after);
      if (failed) return new Error('Temporary outage');
      if (after === 11) return { cursor: 12, items: [delivery] };
      return { cursor: after ?? 11, items: [] };
    },
  });
  await page.clock.install();
  await page.goto(url + '/projects/example');
  await expect.poll(() => cursors.length).toBeGreaterThan(0);
  await page.clock.runFor(5_100);
  const trigger = page.getByRole('button', { name: 'Notifications', exact: true });
  await expect(trigger).toHaveAccessibleDescription('0 unread');
  expect(cursors).toEqual([undefined]);
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Notifications' });
  await expect(dialog.getByText('Snapshot ready')).toBeVisible();
  await expect(dialog.getByRole('link')).toHaveCount(0);
  // The batch toast must not sit above the open inbox or replay on dismissal.
  const toast = page.getByRole('alert', { includeHidden: true }).filter({ hasText: 'Snapshot ready' });
  await expect(toast).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(toast).toHaveCount(0);
  await trigger.press('Enter');
  await expect(dialog.getByText('Manual updates')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Refresh notifications' })).toBeEnabled();
  failed = true;
  await dialog.getByRole('button', { name: 'Refresh notifications' }).click();
  await expect(dialog.getByText(/Flow notifications unavailable/)).toBeVisible();
  await expect(dialog.getByText('Snapshot ready')).toHaveCount(0);
  failed = false;
  await dialog.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(dialog.getByText('Snapshot ready')).toBeVisible();
  await expect(dialog.getByRole('link')).toHaveCount(0);
  expect(cursors.slice(-2)).toEqual([12, 12]);
});

test('account inbox receipts survive an offline socket and another session without acknowledging incidents', async ({
  context, page, url,
}) => {
  const second = await context.newPage();
  const seen = new Set(), writes = [], acknowledgements = [];
  await stubInventory(context, {
    'OmnitronAlerts.getActiveAlerts': request => {
      if (request?.inboxFor !== 'reader') return new Error('Wrong account');
      return [alert, first].map(row => ({ ...row, inboxRead: seen.has(row.id) }));
    },
    'OmnitronAlerts.markNotificationsRead': request => {
      writes.push(request);
      for (const id of request.ids) seen.add(id);
      return { ids: request.ids };
    },
    'OmnitronAlerts.acknowledgeAlert': request => { acknowledgements.push(request); return { success: true }; },
  });
  const open = async current => {
    await current.goto(url + '/projects/example?stack=dev');
    const trigger = current.getByRole('button', { name: 'Notifications', exact: true });
    await expect(trigger).toHaveAccessibleDescription('2 unread');
    await trigger.press('Enter');
    const dialog = current.getByRole('dialog', { name: 'Notifications' });
    await expect(dialog.getByText('Manual updates')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Refresh notifications' })).toBeEnabled();
    return dialog;
  };
  const laptop = await open(page);
  await second.setViewportSize({ width: 320, height: 600 });
  const phone = await open(second);
  await laptop.getByRole('listitem').filter({ hasText: 'Storage limit' }).getByRole('button', { name: 'Mark read' }).press('Enter');
  await expect(laptop.getByRole('status')).toHaveText('1 unread');
  await expect(phone.getByRole('status')).toHaveText('2 unread');
  await phone.getByRole('button', { name: 'Refresh notifications' }).press('Enter');
  await expect(phone.getByRole('status')).toHaveText('1 unread');
  const unread = phone.getByRole('button', { name: 'Unread', exact: true });
  await expect(unread).toBeEnabled();
  await unread.press('Space');
  await expect(phone.getByText('Already firing')).toBeVisible();
  await expect(phone.getByText('Storage limit')).toHaveCount(0);
  expect(writes).toEqual([{ inboxFor: 'reader', ids: ['shared'] }]);
  expect(acknowledgements).toEqual([]);
  expect(await phone.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});
