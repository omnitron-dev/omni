import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { RetentionPages } from '../../src/services/retention-pages.js';
import { SyncService } from '../../src/services/sync.service.js';
import { LogCollectorService } from '../../src/services/log-collector.service.js';

const plan = { cutoff: new Date('2026-09-01T00:00:00Z'), batchSize: 4, maxThisPass: 8 };

// Compile the PostgreSQL statements and control elapsed time at transaction boundaries.
function fixture() {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const events: string[] = [];
  const queries: CompiledQuery[] = [];
  const state = {
    elapsed: 7_500, wait: 0, initialWait: 0, rows: [{ oldest: plan.cutoff, expired: false }], cancel: false,
    busy: '', busyAfterDelete: '', affected: 1n, probeMs: 0, cancelAt: '',
  };
  const cancelled = () => Object.assign(Error('cancelled'), { code: '57014' });
  class Driver extends DummyDriver {
    override async beginTransaction() { events.push('begin'); }
    override async commitTransaction() {
      if (state.cancelAt === 'commit') throw cancelled();
      events.push('commit');
    }
    override async rollbackTransaction() { events.push('rollback'); }
    override async acquireConnection() {
      if (!events.length) now += state.initialWait;
      if (events.at(-1) === 'commit') now += state.wait;
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        queries.push(query);
        if (query.sql.includes('set_config')) {
          events.push('limit');
          if (state.cancelAt === 'probe') throw cancelled();
          now += state.probeMs;
          const blocked = query.sql.includes('pg_stat_progress_vacuum') && query.parameters[1] === state.busy;
          return { rows: blocked ? [] : [{} as R] };
        } else if (query.sql.includes('DELETE FROM')) {
          events.push('delete');
          if (state.cancelAt === 'delete') throw cancelled();
          now += state.elapsed;
          state.busy = state.busyAfterDelete;
          return { numAffectedRows: state.affected, rows: [] };
        } else {
          events.push('read');
          if (state.cancel) throw Object.assign(Error('cancelled'), { code: '57014' });
          return { rows: state.rows as R[] };
        }
      };
      return connection;
    }
  }
  const db = new Kysely<OmnitronDatabase>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new Driver(),
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  return { db, events, queries, state };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('PostgreSQL retention observations', () => {
  it.each(['logs', 'sync_ingested'] as const)('yields only to index vacuum on the current %s relation', async target => {
    const { db, state, events, queries } = fixture();
    const pages = new RetentionPages(target);
    const committed = vi.fn();
    state.busy = target;
    expect(await pages.run(db, plan, () => false, committed)).toBe(0);
    expect(events).toEqual(['begin', 'limit', 'commit']);
    expect(committed).not.toHaveBeenCalled();
    expect(pages.more).toBe(true);
    expect(queries[0]?.sql).toContain('v.datname = pg_catalog.current_database()');
    expect(queries[0]?.sql).toContain('v.relid = pg_catalog.to_regclass($2::text)');
    expect(queries[0]?.sql).toContain("v.phase IN ('vacuuming indexes', 'cleaning up indexes')");
    expect(queries[0]?.sql).toContain('clock_timestamp() - statement_timestamp()');
    state.busy = target === 'logs' ? 'sync_ingested' : 'logs';
    expect(await pages.run(db, plan, () => false, committed)).toBe(1);
    expect(committed).toHaveBeenCalledWith(1);
    expect(pages.more).toBe(false);
  });

  it('keeps the committed prefix and skips further reads when vacuum starts between pages', async () => {
    const { db, state, events } = fixture();
    const pages = new RetentionPages('sync_ingested');
    const committed = vi.fn();
    state.elapsed = 20;
    state.affected = 4n;
    state.busyAfterDelete = 'sync_ingested';
    expect(await pages.run(db, plan, () => false, committed)).toBe(4);
    expect(committed.mock.calls).toEqual([[4]]);
    expect(events).toEqual(['begin', 'limit', 'delete', 'commit', 'begin', 'limit', 'commit']);
    expect(pages.more).toBe(true);
    expect(pages.oldestKept).toBeUndefined();
  });

  it('never issues a delete if the catalog check consumed the time budget', async () => {
    const { db, state, events } = fixture();
    state.probeMs = 10_000;
    const pages = new RetentionPages('logs');
    expect(await pages.run(db, plan, () => false)).toBe(0);
    expect(events).toEqual(['begin', 'limit', 'commit']);
    expect(pages.more).toBe(true);
  });

  it.each(['probe', 'delete', 'commit'])('adapts only attempted page sizes after cancellation at %s', async stage => {
    const { db, state, queries } = fixture();
    const pages = new RetentionPages('logs');
    const committed = vi.fn();
    state.cancelAt = stage;
    await expect(pages.run(db, plan, () => false, committed)).rejects.toMatchObject({ code: '57014' });
    expect(committed).not.toHaveBeenCalled();
    state.cancelAt = '';
    await pages.run(db, plan, () => false);
    expect(queries.filter(q => q.sql.includes('DELETE FROM')).at(-1)?.parameters[1]).toEqual(stage === 'probe' ? 4 : 2);
  });

  it.each(['logs', 'sync_ingested'])('retries deferred %s after one minute and returns to the ordinary schedule', async target => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { db, state, events } = fixture();
    const logs = new LogCollectorService(db);
    const sync = new SyncService(db, createNullLogger(), 'controller', 'master');
    try {
      state.busy = target;
      if (target === 'logs') logs.setRetentionDays(1);
      else sync.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(events).toEqual(['begin', 'limit', 'commit']);
      state.busy = '';
      await vi.advanceTimersByTimeAsync(59_999);
      expect(events).not.toContain('delete');
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toContain('delete');
      const length = events.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(events).toHaveLength(length);
    } finally {
      await sync.stop();
      await logs.dispose();
      vi.useRealTimers();
    }
  });

  it('does not start a delete after pool admission consumed the budget', async () => {
    const { db, state, events } = fixture();
    state.initialWait = 10_000;
    const pages = new RetentionPages('logs');
    expect(await pages.run(db, plan, () => false)).toBe(0);
    expect(events).toEqual(['begin', 'commit']);
    expect(pages.more).toBe(true);
  });

  it.each(['logs', 'sync_ingested'] as const)('bounds the %s probe after waiting for a connection', async target => {
    const { db, state, events, queries } = fixture();
    state.wait = 1_500;
    state.rows = [{ oldest: new Date(0), expired: true }];
    const pages = new RetentionPages(target);
    expect(await pages.run(db, plan, () => false)).toBe(1);
    expect(pages.more).toBe(true);
    expect(events).toEqual(['begin', 'limit', 'delete', 'commit', 'begin', 'limit', 'read', 'commit']);
    expect(queries[2]?.parameters).toEqual([1_000]);
    expect(queries[2]?.sql).toContain('least(nullif(setting::int, 0), greatest(1, $1::int -');
    expect(queries[3]?.sql).toContain(`FROM "${target}" ORDER BY`);
    expect(queries[3]?.parameters).toEqual([plan.cutoff]);
  });

  it.each([0, 2_500])('keeps a deferred check pending after %i ms waiting for the pool', async wait => {
    const { db, state, events } = fixture();
    state.elapsed = 10_000 - wait;
    state.wait = wait;
    const pages = new RetentionPages('sync_ingested');
    expect(await pages.run(db, plan, () => false)).toBe(1);
    expect(events).not.toContain('read');
    expect(pages.more).toBe(true);
    expect(pages.oldestKept).toBeUndefined();
  });

  it('preserves a committed page when the separate observation is cancelled', async () => {
    const { db, state, events } = fixture();
    state.cancel = true;
    const pages = new RetentionPages('logs');
    const committed = vi.fn();
    await expect(pages.run(db, plan, () => false, committed)).rejects.toMatchObject({ code: '57014' });
    expect(events.slice(3)).toEqual(['commit', 'begin', 'limit', 'read', 'rollback']);
    expect(committed).toHaveBeenCalledWith(1);
    expect(pages.more).toBe(true);
  });

  it('reports the oldest remaining claim with one probe and never reuses a stale observation', async () => {
    const { db, state, events } = fixture();
    const logger = { ...createNullLogger(), info: vi.fn() };
    const service = new SyncService(db, logger, 'controller', 'master');
    expect(await service.pruneLedger(plan)).toBe(1);
    expect(logger.info.mock.calls[0]?.[0]).toMatchObject({ oldestKept: plan.cutoff.toISOString() });
    state.elapsed = 10_000;
    expect(await service.pruneLedger(plan)).toBe(1);
    expect(logger.info.mock.calls[1]?.[0]).not.toHaveProperty('oldestKept');
    expect(events.filter(event => event === 'read')).toHaveLength(1);
    state.elapsed = 10;
    state.rows = [];
    expect(await service.pruneLedger(plan)).toBe(1);
    expect(logger.info.mock.calls[2]?.[0]).toMatchObject({ oldestKept: null });
  });
});
