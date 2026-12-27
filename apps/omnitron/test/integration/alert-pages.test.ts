import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { AlertRpcService } from '../../src/services/alert.rpc-service.js';
import { AlertService } from '../../src/services/alert.service.js';
import { SlaveStorageService } from '../../src/services/slave-storage.service.js';
import { ALERT_QUERY_LIMIT } from '../../src/shared/alert-expression.js';

it('bounds both alert lists and breaks timestamp ties without guessing an unlabelled legacy origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alert-pages-'));
  const logger = createNullLogger();
  const storage = new SlaveStorageService(logger, join(dir, 'alerts.db'));
  try {
    const db = (await storage.getDb()) as unknown as Kysely<OmnitronDatabase>;
    const service = new AlertService({ logger } as never, db, {} as never);
    for (const limit of [0, -1, 2.5, NaN, Infinity, ALERT_QUERY_LIMIT + 1, null as never, '50' as never]) {
      await expect(service.getEvents({ limit })).rejects.toThrow(RangeError);
      await expect(service.getActiveAlerts(limit)).rejects.toThrow(RangeError);
    }
    const rule = await db
      .selectFrom('alert_rules')
      .select('id')
      .where('expression', '=', 'host.storage.health == degraded')
      .executeTakeFirstOrThrow();
    const firedAt = new Date().toISOString();
    for (const id of ['a', 'c', 'b']) {
      await sql`INSERT INTO alert_events (id, ruleId, firedAt, status, legacyOrigin) VALUES (${id},${rule.id},${firedAt},'firing',${id === 'c' ? 1 : 0})`.execute(
        db
      );
    }
    expect((await service.getEvents({ limit: 2 })).map((row) => row.id)).toEqual(['c', 'b']);
    const rows = await service.getActiveAlerts(2);
    expect(rows.map((row) => row.id)).toEqual(['c', 'b']);
    expect(rows[0]).not.toHaveProperty('subject');
    expect(rows[1]?.subject).toBe('host.storage');
  } finally {
    await storage.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

async function withRule(test: (db: Kysely<OmnitronDatabase>, service: AlertService, filename: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'alert-revisions-'));
  const filename = join(dir, 'alerts.db');
  const logger = createNullLogger();
  const storage = new SlaveStorageService(logger, filename);
  try {
    const db = await storage.getDb() as unknown as Kysely<OmnitronDatabase>;
    await test(db, new AlertService({ logger } as never, db, {} as never), filename);
  } finally {
    await storage.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

const draft = {
  name: 'CPU warning', expression: 'app.main.cpu > 90', severity: 'warning' as const,
  summary: 'CPU threshold exceeded', enabled: true, forDuration: 5,
};

it('binds reviewed mutations to the exact stored definition across Netron, excluding only evaluation time', async () => {
  await withRule(async (db, service) => {
    const rpc = new AlertRpcService(service);
    const created = await rpc.createRule(draft);
    const id = created.id;
    const read = async () => (await rpc.getRules()).find(rule => rule.id === id)!;
    expect(created.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(created).toEqual(await read());
    expect(created).not.toHaveProperty('reviewedState');

    const stamp = '2026-07-01T12:00:00.123001Z';
    await sql`update alert_rules set "updatedAt" = ${stamp} where id = ${id}`.execute(db);
    const first = await read();
    await sql`update alert_rules set "updatedAt" = ${'2026-07-01T12:00:00.123002Z'} where id = ${id}`.execute(db);
    const latest = await read();
    expect(Date.parse(first.updatedAt)).toBe(Date.parse(latest.updatedAt));
    expect(latest.revision).not.toEqual(first.revision);
    await expect(rpc.deleteRule({ id, expectedRevision: first.revision! })).rejects.toThrow(/changed or was removed/);

    await db.updateTable('alert_rules').set({ lastEvaluatedAt: new Date() }).where('id', '=', id).execute();
    expect((await read()).revision).toBe(latest.revision);
    const invalidate = vi.fn();
    service.onInboxChange = invalidate;
    const changed = await rpc.updateRule({ id, expectedRevision: latest.revision!, enabled: false });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(changed).toEqual(await read());
    expect(changed.enabled).toBe(false);
    expect(changed.revision).not.toEqual(latest.revision);
    await expect(rpc.updateRule({ id, expectedRevision: latest.revision!, enabled: true })).rejects.toThrow(/changed or was removed/);
    for (const invalid of ['', null, 'abc', [changed.revision]]) {
      await expect(rpc.deleteRule({ id, expectedRevision: invalid as never })).rejects.toThrow(/Invalid expected/);
    }
    expect(await read()).toEqual(changed);
    expect(invalidate).toHaveBeenCalledOnce();
    await rpc.deleteRule({ id, expectedRevision: changed.revision! });
    await expect(rpc.deleteRule({ id, expectedRevision: changed.revision! })).rejects.toThrow(/changed or was removed/);

    expect(invalidate).toHaveBeenCalledTimes(2);
    const legacy = await rpc.createRule(draft);
    expect((await rpc.updateRule({ id: legacy.id, enabled: false })).enabled).toBe(false);
    await expect(rpc.deleteRule({ id: legacy.id })).resolves.toEqual({ success: true });
  });
});

it.each(['update', 'delete'])('compares all reviewed fields at the %s itself when another writer keeps the same timestamp', async action => {
  await withRule(async (db, service, filename) => {
    const logger = createNullLogger();
    const other = new SlaveStorageService(logger, filename);
    try {
      const second = await other.getDb() as unknown as Kysely<OmnitronDatabase>;
      const { id, revision, updatedAt } = await service.createRule(draft);
      await sql`insert into alert_events (id, ruleId, firedAt, status) values ('kept', ${id}, ${updatedAt}, 'firing')`.execute(db);
      let pending = true;
      // Commit a real concurrent write between the guard read and the mutation.
      const interleaving = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (pending) {
            pending = false;
            await second.updateTable('alert_rules').where('id', '=', id).set({ expression: 'app.main.cpu > 95' }).execute();
          }
          return result;
        },
      });
      const rpc = new AlertRpcService(new AlertService({ logger } as never, interleaving, {} as never));
      const target = { id, expectedRevision: revision! };
      const change = action === 'delete' ? rpc.deleteRule(target) : rpc.updateRule({ ...target, enabled: false });
      await expect(change).rejects.toThrow(/changed or was removed/);
      const rule = (await service.getRules()).find(item => item.id === id);
      expect(rule).toMatchObject({ expression: 'app.main.cpu > 95', enabled: true, updatedAt });
      expect(rule?.revision).not.toBe(revision);
      expect(await service.getEvents({ ruleId: id })).toMatchObject([{ id: 'kept' }]);
    } finally {
      await other.dispose();
    }
  });
});
