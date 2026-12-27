import { expect, stubInventory, test } from './fixtures.mjs';

const traceId = 'receipt/x+y?step=1&run=2';
const service = 'checkout-' + 'gateway'.repeat(9);
const root = {
  traceId, serviceName: service, operationName: 'checkout', spanId: 'entry', parentSpanId: null, duration: 24,
  startTime: '2026-02-04T10:34:00.000Z', endTime: '2026-02-04T10:34:00.024Z', status: 'ok', tags: {},
};
const failed = {
  ...root, serviceName: 'ledger', operationName: 'reserve', spanId: 'db', parentSpanId: 'unknown-parent',
  duration: 2.5, startTime: '2026-02-04T10:34:00.010Z', endTime: '2026-02-04T10:34:00.013Z',
  status: 'error', tags: { code: 'limit' }, logs: [{ timestamp: root.startTime, message: 'Reservation rejected' }],
};
const sample = { ...root, spans: [root, failed] };

test('mobile traces search matches a child span, isolates map failures and inspects a missing parent by keyboard', async ({ page, context, url }) => {
  const searches = [];
  let maps = 0;
  await stubInventory(context, {
    'OmnitronTraces.queryTraces': filter => { searches.push(filter); return [sample]; },
    'OmnitronTraces.getServiceMap': () => ++maps === 1 ? new Error('Service map unavailable')
      : [{ source: service, target: 'ledger', avgDuration: 2, callCount: 15, errorRate: 0.2 }],
  });
  await page.setViewportSize({ width: 320, height: 750 });
  await page.goto(url + '/traces');
  const inspect = page.getByRole('button', { name: 'Inspect ' + service, exact: false });
  await expect(inspect).toBeVisible();
  const firstCount = searches.length;
  expect(maps).toBe(0);
  await page.keyboard.press('/');
  const filter = page.getByRole('textbox', { name: 'Service' });
  await expect(filter).toBeFocused();
  await filter.fill(' ledger ');
  const duration = page.getByRole('textbox', { name: 'Min duration (ms)' });
  await duration.fill('-1');
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  expect(searches.length).toBe(firstCount);
  await duration.fill('2.5');
  await duration.press('Enter');
  await expect.poll(() => searches.at(-1)).toEqual({ service: 'ledger', minDuration: 2.5, limit: 50 });
  await inspect.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Trace details' });
  await expect(dialog.getByText('Matches filters')).toHaveCount(1);
  await expect(dialog.getByRole('link', { name: 'Open trace link' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Errors only (1)' }).press('Space');
  await expect(dialog.getByText('1 of 2 spans')).toBeVisible();
  await dialog.locator('summary').filter({ hasText: 'reserve' }).press('Enter');
  await expect(dialog.getByText('Parent unavailable')).toBeVisible();
  await expect(dialog.getByText(/Reservation rejected/)).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(inspect).toBeFocused();
  await page.getByRole('button', { name: 'Service map' }).press('Enter');
  await expect(page.getByText('Service map unavailable')).toBeVisible();
  await expect(inspect).toBeVisible();
  await page.getByRole('button', { name: 'Refresh map' }).click();
  const target = page.getByRole('button', { name: 'Search traces for ledger' });
  await expect(target).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const table of await page.getByRole('table').all())
    expect(await table.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await target.press('Enter');
  await expect(filter).toBeFocused();
  await expect.poll(() => searches.at(-1)).toEqual({ service: 'ledger', limit: 50 });
  await expect(duration).toHaveValue('');
  await expect(target).toHaveCount(0);
});

test('a late trace query cannot replace the selected service or expose an ungranted map', async ({ page, context, url }) => {
  let release;
  let pending = false;
  const held = new Promise(resolve => { release = resolve; });
  await stubInventory(context, {
    'OmnitronTraces.queryTraces': async filter => {
      if (filter.service === 'slow') {
        pending = true;
        await held;
        return [{ ...sample, serviceName: 'Late response' }];
      }
      return filter.service === 'empty' ? [] : [sample];
    },
  }, 'online', { grants: ['OmnitronTraces.queryTraces'] });
  await page.goto(url + '/traces');
  const filter = page.getByRole('textbox', { name: 'Service' });
  const inspect = page.getByRole('button', { name: 'Inspect ' + service });
  await expect(inspect).toBeVisible();
  await expect(page.getByRole('button', { name: 'Service map' })).toHaveCount(0);
  await filter.fill('slow');
  await filter.press('Enter');
  await expect.poll(() => pending).toBe(true);
  await expect(inspect).toHaveCount(0);
  await filter.fill('empty');
  await filter.press('Enter');
  await expect(page.getByText('No matching traces')).toBeVisible();
  const done = page.waitForResponse(response => response.url().endsWith('/netron/invoke')
    && response.request().postDataJSON().input?.[0]?.service === 'slow');
  release();
  await (await done).finished();
  await expect(page.getByText('Late response')).toHaveCount(0);
  await expect(page.getByText('No matching traces')).toBeVisible();
});

test('a log reader follows one trace without catalogue access and rejects foreign or ambiguous IDs', async ({ page, context, url }) => {
  const calls = [];
  context.on('request', request => {
    if (!request.url().endsWith('/netron/invoke')) return;
    const { service, method, input } = request.postDataJSON();
    if (service === 'OmnitronTraces') calls.push([method, input[0]?.traceId]);
  });
  const event = { id: 'last', app: 'demo/dev/api', timestamp: root.startTime, level: 'error', traceId, message: 'Request failed' };
  await stubInventory(context, {
    'OmnitronLogs.streamLogs': [event],
    'OmnitronLogs.queryLogs': { entries: [event], total: 1, byLevel: [] },
    'OmnitronTraces.getTrace': ({ traceId: id }) => id === 'absent' ? null : sample,
  }, 'online', { grants: ['OmnitronLogs.streamLogs', 'OmnitronLogs.queryLogs', 'OmnitronTraces.getTrace'] });
  await page.goto(url + '/logs');
  await page.getByRole('button', { name: /Request failed/ }).press('Enter');
  const link = page.getByRole('link', { name: 'Open trace' });
  const path = '/traces?trace=' + encodeURIComponent(traceId);
  await expect(link).toHaveAttribute('href', path);
  await link.press('Enter');
  await expect(page).toHaveURL(url + path);
  await expect(page.getByRole('list', { name: 'Span timeline' })).toBeVisible();
  await page.reload();
  await expect(page.getByText('2 of 2 spans')).toBeVisible();
  await page.goto(url + '/traces?trace=foreign');
  await expect(page.getByText(/mismatched trace data/)).toBeVisible();
  await expect(page.getByText(/ledger · reserve/)).toHaveCount(0);
  await page.goto(url + '/traces?trace=absent');
  await expect(page.getByText('Trace not found')).toBeVisible();
  await page.goto(url + '/traces?trace=one&trace=two');
  await expect(page.getByText('Choose one trace ID.')).toBeVisible();
  expect(calls).toEqual([['getTrace', traceId], ['getTrace', traceId], ['getTrace', 'foreign'], ['getTrace', 'absent']]);
});
