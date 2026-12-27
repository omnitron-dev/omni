import { expect, stubInventory, test } from './fixtures.mjs';

const query = 'OmnitronMetrics.querySeries';
const snapshot = 'OmnitronMetrics.getSnapshot';
const registry = 'OmnitronNodes.listNodes';
const handle = 'catalog/staging/api';
const series = (app, name, value, labels = {}) => ({
  app, name, labels, points: [value * 2, value].map((reading, i) => ({
    timestamp: Date.now() - (2 - i) * 10_000, value: reading,
  })),
});

test('phone metrics pair sources across charts and keep an exact choice through a missing sample', async ({ page, url }) => {
  let removed = false;
  let calls = 0;
  const longId = 'west-' + 'abcdef0123'.repeat(4);
  const data = {
    [registry]: [{ name: 'Replica', id: longId }, { name: 'Replica', id: 'east' }],
    [query]: () => {
      calls++;
      return [
        series(handle, 'cpu_percent', 8, { node: 'east' }),
        series(handle, 'memory_bytes', 4096, { node: 'east' }),
        ...removed ? [] : [series(handle, 'cpu_percent', 20, { node: longId })],
        series(handle + '/worker', 'cpu_percent', 0, { node: 'east' }),
      ];
    },
  };
  await stubInventory(page, data, 'online', { grants: Object.keys(data) });
  await page.setViewportSize({ width: 320, height: 730 });
  await page.goto(url + '/metrics');
  const west = page.getByRole('button', { name: /catalog.*west-/ });
  await expect(west).toContainText('CPU 20.0% · Memory —');
  await page.getByRole('switch', { name: 'Live' }).click();
  const sources = page.getByRole('group', { name: 'Sources on both charts' });
  await expect(sources.getByRole('button')).toHaveCount(2);
  await west.press('Enter');
  await expect(west).toBeFocused();
  await expect(west).toHaveAttribute('aria-pressed', 'true');
  const cpu = page.getByRole('region', { name: 'CPU chart' });
  const memory = page.getByRole('region', { name: 'Resident memory chart' });
  await expect(memory.getByText('No samples in this window')).toBeVisible();
  await cpu.getByRole('button', { name: 'Data' }).press('Enter');
  const details = cpu.getByRole('region', { name: 'CPU data' });
  await expect(details).toContainText(longId);
  await expect(details).toContainText('Mean30.0%');
  await expect(details).toContainText('Peak40.0%');
  for (const area of [page.getByRole('main'), cpu, details, sources]) {
    expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.getByRole('combobox', { name: 'Time window' }).click();
  await page.getByRole('option', { name: '1 hour' }).click();
  await expect(west).toHaveAttribute('aria-pressed', 'true');
  const previous = calls;
  removed = true;
  await page.getByRole('button', { name: 'Refresh metrics' }).click();
  await expect(page.getByText(/selected source has no samples/)).toBeVisible();
  await expect(cpu).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(page.getByRole('textbox', { name: 'Search metric sources' })).toBeFocused();
  await expect(sources.getByRole('button')).toHaveCount(1);
  await page.getByRole('switch', { name: 'Include child processes' }).click();
  await expect(sources.getByRole('button')).toHaveCount(2);
  expect(calls).toBe(previous + 1);
});

test('the metric source search, paging and peak order work across the complete paused result', async ({ page, url }) => {
  let calls = 0;
  await stubInventory(page, {
    [query]: () => {
      calls++;
      return Array.from({ length: 8 }, (_, i) => series('catalog/preview/api-' + i, 'cpu_percent', i, { pool: 'alpha' }));
    },
  }, 'online', { grants: [query] });
  await page.goto(url + '/metrics');
  const list = page.getByRole('group', { name: 'Sources on both charts' });
  await expect(list.getByRole('button')).toHaveCount(6);
  await page.getByRole('switch', { name: 'Live' }).click();
  const previous = calls;
  await page.getByRole('button', { name: 'Next page' }).press('Enter');
  await expect(list.getByRole('button')).toHaveCount(2);
  await page.keyboard.press('/');
  const search = page.getByRole('textbox', { name: 'Search metric sources' });
  await expect(search).toBeFocused();
  await search.fill('alpha API-0');
  await expect(list.getByRole('button')).toHaveCount(1);
  await expect(list.getByRole('button')).toContainText('CPU 0.0%');
  await search.fill('beta');
  await expect(page.getByText(/No metric sources match/)).toBeVisible();
  await search.press('Escape');
  await expect(search).toBeFocused();
  await page.getByRole('combobox', { name: 'Order by' }).click();
  await page.getByRole('option', { name: 'Peak CPU' }).click();
  await expect(list.getByRole('button').first()).toContainText('catalog/preview/api-7');
  expect(calls).toBe(previous);
});

test('snapshot readers see the scope of their grant instead of an empty history', async ({ page, url }) => {
  const methods = [];
  page.on('request', request => {
    if (request.url().endsWith('/netron/invoke')) {
      const { service, method } = request.postDataJSON();
      methods.push(service + '.' + method);
    }
  });
  await stubInventory(page, { [snapshot]: { apps: { api: {} }, timestamp: Date.now() } }, 'online', { grants: [snapshot] });
  await page.goto(url + '/metrics');
  await expect(page.getByText(/1 reporting handle\./)).toBeVisible();
  await expect(page.getByText('Your account cannot read metric history.')).toBeVisible();
  await expect(page.getByText('No samples in this window')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Time window' })).toHaveCount(0);
  expect(methods).not.toContain(query);
  expect(methods).not.toContain(registry);
  expect(methods).not.toContain('OmnitronDaemon.list');
});
