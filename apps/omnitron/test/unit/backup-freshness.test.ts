import { describe, expect, it } from 'vitest';
import { databaseFreshness, type BackupIndexEntry } from '../../src/services/backup-freshness.js';
import { parseSchedule } from '../../src/services/backup-schedule.js';
import { BackupService } from '../../src/services/backup.service.js';

const now = new Date(2026, 1, 11, 11, 30).getTime();
const hour = 3_600_000;
const stack = { project: 'sample', stack: 'one', databases: ['catalog', 'history'] };
const hourly = parseSchedule('hourly');
const all = new Map([['all', hourly]]);
const dump = (app: string, elapsed = 0): BackupIndexEntry => ({
  app,
  at: now - elapsed,
  bytes: 500,
  meta: { project: stack.project, stack: stack.stack, scope: 'stack', type: 'postgres' },
});

describe('freshness of indexed PostgreSQL backups', () => {
  it('uses the strictest active cadence for each origin, independent of order and sibling successes', () => {
    const plans = new Map([
      ['full', parseSchedule('daily')],
      ['sample/one/catalog', hourly],
    ]);
    const rows = [dump('catalog', hour), dump('history', hour), dump('catalog', 2 * hour)];
    const other = { ...stack, stack: 'two', databases: ['catalog'] };
    expect(databaseFreshness([stack, other], false, plans, rows, now)).toEqual({
      source: 'postgres-index',
      checkedAt: new Date(now).toISOString(),
      inventoryIncomplete: false,
      unreachableStacks: 0,
      withinSchedule: 1,
      overdue: 1,
      missing: 1,
      unconfirmed: 0,
      unscheduled: 0,
      excluded: 0,
    });
    expect(databaseFreshness([stack], false, plans, [...rows, dump('catalog', hour - 1)], now)).toMatchObject({
      withinSchedule: 2,
      overdue: 0,
    });
  });

  it('observes the actual cron boundary including a dump recorded at the occurrence', () => {
    const plans = new Map([['all', parseSchedule('0 11 * * *')]]);
    expect(
      databaseFreshness([stack], false, plans, [dump('catalog', hour / 2), dump('history', hour / 2 + 1)], now)
    ).toMatchObject({ withinSchedule: 1, overdue: 1 });
  });

  it('rejects future, empty, unscoped, foreign and non-database records', () => {
    const row = dump('catalog');
    const rows = [
      dump('catalog', -1),
      { ...row, at: NaN },
      { ...row, bytes: 0 },
      { ...row, meta: {} },
      { ...row, meta: { ...row.meta, scope: 'control-plane' as const } },
      { ...row, meta: { ...row.meta, project: 'another' } },
      { ...row, meta: { ...row.meta, type: 'storage-objects' } },
    ];
    expect(databaseFreshness([stack], false, all, rows, now)).toMatchObject({ missing: 2, withinSchedule: 0 });
  });

  it('keeps unavailable, excluded and unscheduled scopes distinct from a failed index read', () => {
    const local = { ...stack, excludedFromSchedules: ['history'] };
    const remote = { ...stack, stack: 'remote', databases: [], notBackedUp: 'remote' };
    expect(databaseFreshness([local, remote], true, new Map(), [], now)).toMatchObject({
      unreachableStacks: 1,
      inventoryIncomplete: true,
      excluded: 1,
      unscheduled: 1,
      missing: 0,
    });
    expect(databaseFreshness([local], false, all, null, now)).toMatchObject({
      excluded: 1,
      unconfirmed: 1,
      missing: 0,
    });
  });

  it('never treats an ambiguous name or an inactive schedule as proven coverage', () => {
    const plans = new Map([
      ['catalog', hourly],
      ['sample/one/history', null],
    ]);
    const other = { ...stack, stack: 'two', databases: ['catalog'] };
    const rows = [dump('catalog'), dump('history')];
    expect(databaseFreshness([stack, other], false, plans, rows, now)).toMatchObject({ unconfirmed: 3 });
    expect(databaseFreshness([stack], false, plans, rows, now)).toMatchObject({ withinSchedule: 1, unconfirmed: 1 });
  });

  it('reads one index snapshot per status, observes rotation and only reports counts and time', async () => {
    let reads = 0;
    const rows = stack.databases.map((app) => ({
      app,
      metadata: JSON.stringify(dump(app).meta),
      path: '/private/fixture',
      size_bytes: 500,
      created_at: new Date().toISOString(),
    }));
    const service: BackupService = Object.assign(Object.create(BackupService.prototype), {
      store: {
        selectBackupsSync: () => {
          reads++;
          return rows;
        },
      },
      runtimeAdmission: async () => null,
      lastPasses: () => ({}),
      scheduledDatabaseExclusions: new Set(),
      listSchedules: async () => ({ all: 'hourly', full: 'daily' }),
      schedules: new Map([
        ['all', {}],
        ['full', {}],
      ]),
      surveyStacks: () => ({ stacks: [stack], inventoryIncomplete: false }),
    });
    expect((await service.getStatus()).databaseFreshness).toMatchObject({ withinSchedule: 2 });
    rows.pop();
    const next = await service.getStatus();
    expect(reads).toBe(2);
    expect(next.databaseFreshness).toMatchObject({ withinSchedule: 1, missing: 1 });
    expect(JSON.stringify(next.databaseFreshness)).not.toMatch(/fixture|catalog|sample|history|private/);
  });
});
