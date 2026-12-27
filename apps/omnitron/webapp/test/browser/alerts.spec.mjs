import { expect, stubInventory, test } from './fixtures.mjs';

const rule = {
  id: 'disk', revision: 'a'.repeat(64), name: 'Low disk space ' + 'partition-'.repeat(8), severity: 'critical', type: 'metric',
  expression: 'host.disk.free < 300', enabled: true, forDuration: 60,
};
const incident = {
  id: 'storage-east', ruleId: rule.id, ruleName: rule.name, node: 'east-' + 'rack'.repeat(15),
  message: 'Unexpected volume ' + 'x'.repeat(120), severity: 'critical', acknowledged: false,
  firedAt: '2026-07-01T12:00:00.000Z',
};

test('mobile alert triage filters locally and submits a single acknowledgement by keyboard', async ({ context, page, url }) => {
  let finish;
  const ack = new Promise(resolve => { finish = resolve; });
  const writes = [];
  const ruleWrites = [];
  const reads = [];
  let taken = false;
  await stubInventory(context, {
    'OmnitronAlerts.getActiveAlerts': request => {
      reads.push(request);
      return [
        { ...incident, acknowledged: taken },
        { ...incident, id: 'east-2', severity: 'warning', ruleName: 'Swap usage' },
        { ...incident, id: 'west', node: 'west-1', ruleName: 'Host unavailable' },
        { ...incident, id: 'east-3', acknowledged: true, ruleName: 'Memory pressure' },
      ];
    },
    'OmnitronAlerts.getRules': () => ruleWrites.length === 0 ? [rule] : [{ ...rule, revision: 'b'.repeat(64), forDuration: 90 }],
    'OmnitronAlerts.updateRule': input => {
      ruleWrites.push(input);
      return new Error('Alert rule changed or was removed.');
    },
    'OmnitronAlerts.getEvents': () => [{
      ...incident, status: 'firing', acknowledgedAt: taken ? '2026-07-01T12:01:00.000Z' : null,
      acknowledgedBy: taken ? 'operator-one' : null,
    }],
    'OmnitronAlerts.acknowledgeAlert': async input => {
      writes.push(input);
      await ack;
      taken = true;
      return { success: true };
    },
  }, 'online', { role: 'operator' });
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto(url + '/alerts#firing');
  const firing = page.getByRole('region', { name: 'Active alerts across all workspaces' });
  const status = firing.getByRole('status');
  await expect(firing).toBeFocused();
  await expect(status).toHaveText('Showing 4 of 4 alerts');
  const count = reads.length;
  await page.keyboard.press('/');
  const filter = firing.getByRole('textbox', { name: 'Search firing alerts' });
  await expect(filter).toBeFocused();
  await filter.fill(' EAST- ');
  await firing.getByRole('button', { name: 'Critical (3)' }).press('Enter');
  await firing.getByRole('button', { name: 'Unacknowledged (3)' }).press('Space');
  await expect(status).toHaveText('Showing 1 of 1 matching alert');
  expect(reads.length).toBe(count);
  const button = firing.getByRole('button', { name: 'Acknowledge Low disk space' });
  await button.press('Enter');
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  finish();
  await expect(firing.getByText(/Acknowledged Low disk/)).toBeVisible();
  await expect(status).toHaveText('No matching alerts in the loaded list.');
  await expect(status).toBeFocused();
  expect(writes).toEqual([{ alertId: incident.id }]);
  await firing.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(filter).toBeFocused();
  await expect(firing.getByText('Acknowledged', { exact: true })).toHaveCount(2);
  await filter.fill('missing');
  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  const history = page.getByRole('region', { name: 'Alert history' });
  await page.getByRole('link', { name: 'History', exact: true }).press('Enter');
  await expect(history).toBeFocused();
  await expect(history.getByText(/Acknowledged by operator-one/)).toBeVisible();
  const rules = page.getByRole('region', { name: 'Alert rules', exact: true });
  await page.getByRole('link', { name: /Total Rules/ }).press('Enter');
  await expect(rules).toBeFocused();
  await expect(rules.getByLabel('Enabled · ' + rule.name)).toBeChecked();
  await rules.getByLabel('Enabled · ' + rule.name).press('Space');
  await expect(rules.getByText('Alert rule changed or was removed.')).toBeVisible();
  await expect(rules.getByText(/Fires after 90s/)).toBeVisible();
  await expect(rules.getByLabel('Enabled · ' + rule.name)).toBeChecked();
  expect(ruleWrites).toEqual([{ id: rule.id, expectedRevision: rule.revision, enabled: false }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  for (const section of [firing, history, rules]) {
    expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  expect(await rules.getByRole('table').evaluate(table => table.getBoundingClientRect().right)).toBeLessThanOrEqual(320);
});

test('an alert history reader can follow the direct link without querying rules or firing alerts', async ({ context, page, url }) => {
  const otherReads = [];
  let failed = true;
  await stubInventory(context, {
    'OmnitronAlerts.getActiveAlerts': () => { otherReads.push('firing'); return []; },
    'OmnitronAlerts.getRules': () => { otherReads.push('rules'); return []; },
    'OmnitronAlerts.getEvents': () => failed ? new Error('Event feed offline') : [{
      ...incident, status: 'resolved', sourceRule: { name: 'Recovered disk', expression: rule.expression },
    }],
  }, 'online', { grants: ['OmnitronDaemon.status', 'OmnitronDaemon.ping', 'OmnitronAlerts.getEvents'] });
  await page.goto(url + '/alerts#history');
  const history = page.getByRole('region', { name: 'Alert history' });
  await expect(history).toBeFocused();
  await expect(history.getByText('Event feed offline')).toBeVisible();
  await expect(page.getByText('No recorded incidents.')).toHaveCount(0);
  failed = false;
  await history.getByRole('button', { name: 'Retry history' }).press('Enter');
  await expect(history.getByText('Recovered disk')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Active alerts across all workspaces' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Total Rules/ })).toHaveCount(0);
  expect(otherReads).toEqual([]);
});
