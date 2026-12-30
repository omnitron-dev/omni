import { test, expect, stubInventory } from './fixtures.mjs';

const time = '2026-11-17T10:00:00Z';

test('Backups reads only the selected panel and distinguishes archive origin, empty passes and unknown operations', async ({ page, url }) => {
  const reads = [];
  const record = { database: 'main', size: 4096, createdAt: time, compressed: true, filename: '/private/never-render.dump' };
  await stubInventory(page, {
    'OmnitronBackups.getBackupStatus': () => {
      reads.push('status');
      return {
        admission: { status: 'unconfirmed', reason: 'private diagnostic' }, databaseTimeoutMs: 60000,
        scheduledDatabaseExclusions: ['demo/dev/reports'],
        stacks: [{ project: 'demo', stack: 'dev', databases: ['main', 'reports'], excludedFromSchedules: ['reports'] },
          { project: 'demo', stack: 'edge', databases: [], notBackedUp: 'remote' }],
        schedules: [{ target: 'reports', schedule: null, spec: 'private diagnostic', error: 'invalid spec',
          armed: false, nextRunAt: null, lastPass: null, lastBackupAt: null },
        { target: 'all', schedule: 'Every hour', spec: '1h', armed: false, nextRunAt: null, lastBackupAt: time,
          lastPass: { target: 'all', trigger: 'schedule', outcome: 'empty', startedAt: time, finishedAt: time, ok: 0, total: 0, failures: [] } }],
      };
    },
    'OmnitronBackups.listBackups': () => {
      reads.push('archives');
      return [{ ...record, project: 'demo', stack: 'dev', id: 'archive-dev' }, { ...record, id: 'unknown-origin' }];
    },
    'OmnitronBackups.listOperations': () => {
      reads.push('operations');
      return [{ id: 'attempt-01', kind: 'backup', state: 'unknown', updatedAt: time, review: { reason: 'private diagnostic' } }];
    },
  });
  await page.goto(url + '/backups');
  await expect(page.getByText('Not reachable from this host')).toBeVisible();
  await expect(page.getByText(/admission could not be confirmed/)).toBeVisible();
  await expect(page.getByText('empty · 0/0')).toBeVisible();
  await expect(page.getByText(/demo\/dev\/reports/)).toBeVisible();
  await expect(page.getByText('Invalid schedule')).toBeVisible();
  await expect(page.getByText(/private diagnostic|invalid spec/)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('backup-coverage.png') });
  expect(reads).toEqual(['status']);
  await page.getByRole('tab', { name: 'Archives' }).click();
  await expect(page).toHaveURL(url + '/backups?tab=archives');
  await expect(page.getByText('Origin unrecorded')).toBeVisible();
  await expect(page.getByText('demo/dev', { exact: true })).toBeVisible();
  await page.getByRole('searchbox').fill('dev');
  await expect(page.getByText('archive-dev')).toBeVisible();
  await expect(page.getByText('2026-11-17 10:00:00 UTC', { exact: true })).toBeVisible();
  await expect(page.getByText('unknown-origin')).toBeHidden();
  await expect(page.getByText(/never-render/)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Operations' }).click();
  await expect(page).toHaveURL(url + '/backups?tab=operations');
  await expect(page.getByText('attempt-01')).toBeVisible();
  await expect(page.getByText(/outcome still unknown/)).toBeVisible();
  await expect(page.getByText('private diagnostic')).toHaveCount(0);
  expect(reads).toEqual(['status', 'archives', 'operations']);
});

test('archive access alone never reads status or operations and failed refresh hides stale rows', async ({ page, url }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  let unavailable = false;
  const methods = [];
  page.on('request', request => {
    if (request.url().endsWith('/netron/invoke') && request.method() === 'POST') {
      const { service, method } = request.postDataJSON();
      if (service === 'OmnitronBackups') methods.push(method);
    }
  });
  await stubInventory(page, {
    'OmnitronBackups.listBackups': () => unavailable ? new Error('private diagnostic')
      : [{ database: 'demo', id: 'stored', size: 100, createdAt: time }],
  });
  await page.goto(url + '/backups?tab=operations');
  await expect(page.getByText('stored', { exact: true })).toBeAttached();
  await expect(page.getByRole('tab', { name: /Coverage|Operations/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  unavailable = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText(/Could not read backup information/)).toBeVisible();
  await expect(page.getByText('stored', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/private diagnostic|No archives indexed/)).toHaveCount(0);
  expect(methods).toEqual(['listBackups', 'listBackups']);
});
