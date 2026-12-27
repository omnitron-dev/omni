import { expect, stubInventory, test } from './fixtures.mjs';

const target = {
  name: 'gateway-' + 'long-name-'.repeat(7), image: 'registry.example/' + 'image'.repeat(30),
  project: 'example', stack: 'dev', status: 'running', health: 'healthy', networkAttached: false,
  ports: { '8080/tcp': 5280 }, provisioning: 'ready', containerId: 'a'.repeat(64), supportsExpectedContainerId: true,
};
const other = { ...target, name: 'backup', containerId: 'b'.repeat(64), networkAttached: true };

test('mobile container diagnosis keeps search, details, logs and removal usable by keyboard at 320px', async ({ context, page, url }) => {
  let logRead;
  const removals = [];
  const logLine = 'Gateway unavailable ' + 'x'.repeat(230);
  await stubInventory(context, {
    'OmnitronInfra.listContainers': () => removals.length ? [other] : [target, other],
    'OmnitronInfra.getContainerLogs': input => {
      logRead = input;
      return { logs: 'Listening on 8080\n' + logLine + '\n' };
    },
    'OmnitronInfra.stopContainer': { success: true },
    'OmnitronInfra.removeContainer': input => { removals.push(input); return { success: true }; },
  }, 'online', { role: 'operator' });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(url + '/containers');
  const filter = page.getByRole('button', { name: 'Not ready 1' });
  await filter.press('Space');
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Network detached')).toBeVisible();
  await expect(page.getByText(other.name, { exact: true })).toHaveCount(0);
  await page.keyboard.press('/');
  const search = page.getByRole('textbox', { name: 'Search local containers' });
  await expect(search).toBeFocused();
  await search.fill('GATEWAY 5280');
  const row = page.getByRole('row').filter({ hasText: target.name });
  await row.locator('summary').press('Enter');
  await expect(row.getByText(target.containerId)).toBeVisible();
  await expect(row.getByText('8080/tcp→5280')).toBeVisible();
  expect(await row.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth)).toBe(true);

  const openLogs = row.getByRole('button', { name: 'Logs for ' + target.name });
  await openLogs.press('Enter');
  const logs = page.getByRole('dialog', { name: 'Logs · ' + target.name });
  const findLine = logs.getByRole('textbox', { name: 'Search container logs' });
  await findLine.fill('unavailable');
  const output = logs.getByRole('region', { name: 'Container output' });
  await expect(output).toHaveText(logLine);
  expect(logRead).toEqual({ name: target.name, expectedContainerId: target.containerId, tail: 200 });
  expect(await output.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await findLine.press('Escape');
  await expect(output).toContainText('Listening on 8080');
  await findLine.press('Escape');
  await expect(openLogs).toBeFocused();

  await row.getByRole('button', { name: 'Remove container ' + target.name }).press('Enter');
  const review = page.getByRole('dialog', { name: 'Remove container?' });
  await expect(review.getByText(target.containerId)).toBeVisible();
  expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(removals).toEqual([]);
  await review.getByRole('button', { name: 'Remove', exact: true }).press('Enter');
  await expect(page.getByText('No local containers match these filters.')).toBeVisible();
  expect(removals).toEqual([{ name: target.name, expectedContainerId: target.containerId }]);
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(search).toBeFocused();
  await expect(page.getByText(other.name, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a stale inventory freezes lifecycle actions and a reader without the logs grant never issues a log request', async ({ context, page, url }) => {
  let reading = [other];
  const operations = [];
  await stubInventory(context, {
    'OmnitronInfra.listContainers': () => reading,
    'OmnitronInfra.stopContainer': data => { operations.push(data); return { success: false }; },
    'OmnitronInfra.getContainerLogs': () => { operations.push('logs'); return { logs: 'private log' }; },
  }, 'online', { role: 'operator', grants: ['OmnitronDaemon.status', 'OmnitronDaemon.ping', 'OmnitronInfra.listContainers', 'OmnitronInfra.stopContainer'] });
  await page.goto(url + '/containers');
  const stop = page.getByRole('button', { name: 'Stop container backup' });
  await expect(stop).toBeEnabled();
  await expect(page.getByRole('button', { name: /Logs for/ })).toHaveCount(0);
  reading = new Error('Cannot read containers');
  await page.getByRole('button', { name: 'Refresh container inventory' }).press('Enter');
  await expect(stop).toBeDisabled();
  await expect(page.getByText(/Showing the last available containers/)).toBeVisible();
  const replacement = { ...other, containerId: 'c'.repeat(64) };
  reading = [replacement];
  await page.getByRole('button', { name: 'Retry inventory' }).press('Enter');
  await expect(stop).toBeEnabled();
  await stop.press('Space');
  await expect(page.getByText(/Stopping backup was not confirmed/)).toBeVisible();
  expect(operations).toEqual([{ name: other.name, expectedContainerId: replacement.containerId }]);
});
