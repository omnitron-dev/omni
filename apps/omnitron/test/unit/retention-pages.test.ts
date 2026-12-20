import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { RetentionPages } from '../../src/services/retention-pages.js';
import { SyncService } from '../../src/services/sync.service.js';

const plan = { cutoff: new Date('2026-09-01T00:00:00Z'), batchSize: 4, maxThisPass: 8 };

// Compile the PostgreSQL statements and control elapsed time at transaction boundaries.
function fixture() {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const events: string[] = [];
  const queries: CompiledQuery[] = [];
  const state = { elapsed: 7_500, wait: 0, initialWait: 0, rows: [{ oldest: plan.cutoff, expired: false }], cancel: false };
  class Driver extends DummyDriver {
    override async beginTransaction() { events.push('begin'); }
    override async commitTransaction() { events.push('commit'); }
    override async rollbackTransaction() { events.push('rollback'); }
    override async acquireConnection() {
      if (!events.length) now += state.initialWait;
      if (events.at(-1) === 'commit') now += state.wait;
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        queries.push(query);
        if (query.sql.includes('set_config')) events.push('limit');
        else if (query.sql.includes('DELETE FROM')) {
          events.push('delete');
          now += state.elapsed;
          return { numAffectedRows: 1n, rows: [] };
        } else {
          events.push('read');
          if (state.cancel) throw Object.assign(Error('cancelled'), { code: '57014' });
          return { rows: state.rows as R[] };
        }
        return { rows: [] };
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
    expect(queries[2]?.sql).toContain('least(nullif(setting::int, 0), $1)::text, true');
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
