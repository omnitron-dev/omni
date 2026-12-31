import { expect, stubInventory, test } from './fixtures.mjs';

const target = {
  name: 'gateway-' + 'long-name-'.repeat(7), image: 'registry.example/' + 'image'.repeat(30),
  project: 'example', stack: 'dev', status: 'running', health: 'healthy', networkAttached: false,
  ports: { '8080/tcp': 5280 }, provisioning: 'ready', containerId: 'a'.repeat(64), supportsExpectedContainerId: true,
};
const other = { ...target, name: 'backup', containerId: 'b'.repeat(64), networkAttached: true };

test('an on-demand local storage check keeps readings and actions reachable at 320px', async ({ context, page, url }) => {
  let reads = 0;
  const service = 'objects' + 'w'.repeat(120);
  await stubInventory(context, {
    'OmnitronInfra.listContainers': [target],
    'OmnitronInfra.observeStorage': () => {
      reads++;
      const measuredAt = new Date().toISOString();
      const row = { observedAt: measuredAt, totalBytes: 2 ** 40, availableBytes: 2 ** 34 };
      return {
        id: 'internal-snapshot', owner: 'internal-owner', measuredAt, expiresAt: new Date(Date.now() + 30_000).toISOString(),
        writeVerified: false, gaps: ['internal-reading'], host: ['vm', 'backing', 'scratch'].map(role => ({ ...row, role })),
        volumes: [{ ...row, capacityVaries: true, uses: [
          { ...row, role: 'postgres-wal', service: 'database' },
          { ...row, role: 'minio-data', service, availableBytes: 1024 ** 3, totalBytes: 100 * 1024 ** 3 },
        ] }],
      };
    },
  });
  await page.setViewportSize({ width: 320, height: 450 });
  await page.goto(url + '/containers');
  const check = page.getByRole('button', { name: 'Check space' });
  await expect(check).toBeVisible();
  expect(reads).toBe(0);
  await check.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Local storage' });
  await expect(dialog).toContainText('PostgreSQL WAL');
  await expect(dialog).toContainText(service);
  await expect(dialog).toContainText('MinIO write limit reached');
  await expect(dialog).not.toContainText('internal-');
  const body = dialog.getByRole('region', { name: 'Local storage' });
  await body.press('End');
  expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Check again' })).toBeInViewport();
  await dialog.getByRole('button', { name: 'Close' }).press('Enter');
  await expect(check).toBeFocused();
  expect(reads).toBe(1);
});

test('mobile container diagnosis keeps search, details, logs and removal usable by keyboard at 320px', async ({ context, page, url }) => {
  let logRead;
  const removals = [];
  const logLine = 'Gateway unavailable ' + 'x'.repeat(230);
  await stubInventory(context, {
    'OmnitronInfra.listContainers': () => {
      const startedAt = new Date(Date.now() - 60_000).toISOString();
      const completedAt = new Date().toISOString();
      const passed = { ...other, startedAt, healthCheck: { completedAt, exitCode: 0 } };
      return removals.length ? [passed] : [
        { ...target, startedAt, healthCheck: { completedAt, exitCode: 1, failingStreak: 2, retries: 3 } },
        passed,
      ];
    },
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
  await expect(page.getByText('Last probe failed · exit 1')).toBeVisible();
  await expect(page.getByText('Consecutive failures 2 · Threshold 3')).toBeVisible();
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

test('a lost Stop reply stays locked across navigation until a fresh container replaces the instance', async ({ context, page, url }) => {
  let current = other;
  const stops = [];
  await stubInventory(context, {
    'OmnitronInfra.listContainers': () => [current],
    'OmnitronInfra.stopContainer': input => { stops.push(input); return { success: false }; },
    'OmnitronInfra.removeContainer': { success: true },
    'OmnitronInfra.getContainerLogs': { logs: 'Ready' },
  }, 'online', { role: 'operator' });
  await page.route('**/netron/invoke', route => {
    const { service, method, input } = route.request().postDataJSON();
    if (service !== 'OmnitronInfra' || method !== 'stopContainer' || stops.length) return route.fallback();
    stops.push(input[0]);
    return route.abort('connectionreset');
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url + '/containers');
  const stop = page.getByRole('button', { name: 'Stop container backup' });
  const warning = page.getByRole('status').filter({ hasText: /Stopping: acknowledgement unavailable/ });
  await stop.click();
  await expect(warning).toBeVisible();
  await expect(stop).toBeDisabled();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(stop).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(url + '/containers');
  await expect(warning).toBeVisible();
  await expect(stop).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove container backup' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Logs for backup' })).toBeEnabled();
  // Deliver a real click to the disabled control without waiting for it to enable.
  await stop.click({ force: true });
  expect(stops).toEqual([{ name: other.name, expectedContainerId: other.containerId }]);

  current = { ...other, containerId: 'c'.repeat(64) };
  await page.getByRole('button', { name: 'Refresh container inventory' }).click();
  await expect(stop).toBeEnabled();
  await expect(warning).toHaveCount(0);
  await stop.click();
  await expect(page.getByText(/Stopping backup was not confirmed/)).toBeVisible();
  await expect(stop).toBeEnabled();
  await expect(warning).toHaveCount(0);
  expect(stops).toEqual([other, current].map(({ name, containerId }) => ({ name, expectedContainerId: containerId })));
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
