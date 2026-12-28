import { randomUUID } from 'node:crypto';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Kysely, PostgresDialect } from 'kysely';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { up as initialSchema } from '../../src/database/migrations/001_initial_schema.js';
import { up as syncLedger } from '../../src/database/migrations/007_sync_ingested.js';
import { up as receiptOutcomes } from '../../src/database/migrations/014_replication_receipts.js';
import { up as persistentMetrics } from '../../src/database/migrations/015_persistent_metrics.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { AuditService } from '../../src/services/audit.service.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { AuthService } from '../../src/services/auth.service.js';
import { TelemetryHistory } from '../../src/services/telemetry-history.js';
import {
  isTelemetryResetPreview, isTelemetryResetResult, type TelemetryResetKind, type TelemetryResetScope,
} from '../../src/shared/dto/telemetry-reset.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
const controller = 'test-controller';
const database = 'telemetry_test';
const local = { userId: 'omnitron-local', roles: ['admin'], permissions: [], metadata: { source: 'local-unix-socket' } };
const seedLogs = `
  INSERT INTO logs (app, level, message)
  SELECT 'worker', 'info', 'sample ' || n FROM generate_series(1, 256) AS n`;

let config: Awaited<ReturnType<typeof cluster.start>>;
let admin: Client;
let pool: Pool;
let db: Kysely<OmnitronDatabase>;
let auth: AuthService;
let service: TelemetryHistory;

type Caller = Parameters<typeof runWithAuth>[0];

async function adminSession() {
  const { id: userId } = await db.selectFrom('omnitron_users').select('id').where('role', '=', 'admin').executeTakeFirstOrThrow();
  const session = await db.insertInto('omnitron_sessions').values({
    userId, token: randomUUID(), expiresAt: new Date(Date.now() + 600_000), ipAddress: null, userAgent: null,
  }).returning('id').executeTakeFirstOrThrow();
  return { userId, roles: ['admin'], permissions: [], metadata: { sessionId: session.id } };
}

async function preview(scope: TelemetryResetScope, actor: Caller = local) {
  return runWithAuth(actor, () => service.previewReset({ scope }));
}

async function reset({ scope, review }: { scope: TelemetryResetScope; review: string }, actor: Caller = local) {
  return runWithAuth(actor, () => service.resetHistory({ scope, review }));
}

// A different filenode distinguishes actual space reclamation from a DELETE.
async function history() {
  type Fact = { file: number; bytes: number; rows: number };
  const { rows } = await pool.query<Record<TelemetryResetKind, Fact>>(`
    SELECT jsonb_build_object('file', pg_relation_filenode('metrics_samples'),
             'bytes', pg_total_relation_size('metrics_samples'), 'rows', (SELECT count(*) FROM metrics_samples)) AS metrics,
           jsonb_build_object('file', pg_relation_filenode('logs'),
             'bytes', pg_total_relation_size('logs'), 'rows', (SELECT count(*) FROM logs)) AS logs`);
  return rows[0]!;
}

// Only the fresh, socket-only cluster may receive these DDL statements.
describe.skipIf(!bin)('reviewed telemetry history reset on PostgreSQL', () => {
  beforeAll(async () => {
    config = await cluster.start();
    admin = new Client(config);
    await admin.connect();
  });

  beforeEach(async () => {
    await admin.query('CREATE DATABASE telemetry_test');
    pool = new Pool({ ...config, database, max: 3, statement_timeout: 3000 });
    db = new Kysely<OmnitronDatabase>({ dialect: new PostgresDialect({ pool }) });
    const schema = db as unknown as Kysely<unknown>;
    await initialSchema(schema);
    await syncLedger(schema);
    await receiptOutcomes(schema);
    await persistentMetrics(schema);
    await pool.query(`
      INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT 'sample-' || n, n, 'worker', 'requests', n, '{}', 'series' FROM generate_series(1, 256) AS n;
      ${seedLogs};
      INSERT INTO sync_ingested ("nodeId", "entryId", outcome) VALUES ('node', 'entry', 'committed')`);
    const audit = new AuditService(createNullLogger(), db);
    await audit.record({ action: 'fixture.created', resourceType: 'fixture' }, true);
    auth = new AuthService(db, randomUUID());
    service = new TelemetryHistory(db, auth, audit, controller);
  });

  afterEach(async () => {
    await db?.destroy();
    await admin.query('DROP DATABASE IF EXISTS telemetry_test');
  });
  afterAll(async () => {
    try { await admin?.end(); } finally { await cluster.stop(); }
  });

  it.each(['metrics', 'logs', 'both'] as const)('truncates only %s and keeps receipts and prior audit rows', async scope => {
    const before = await history();
    const receipts = await db.selectFrom('sync_ingested').selectAll().execute();
    const prior = await db.selectFrom('omnitron_audit_log').selectAll().executeTakeFirstOrThrow();
    const plan = await preview(scope);
    expect(isTelemetryResetPreview(plan, scope)).toBe(true);
    expect(plan).toMatchObject({ controller, database });
    expect(await history()).toEqual(before);
    const result = await reset(plan);
    expect(isTelemetryResetResult(result, scope)).toBe(true);
    expect(result).toMatchObject({ controller, database });
    const after = await history();
    for (const kind of ['metrics', 'logs'] as const) {
      expect(before[kind].rows).toBe(256);
      if (scope !== 'both' && kind !== scope) {
        expect(after[kind]).toEqual(before[kind]);
        continue;
      }
      expect(after[kind].rows).toBe(0);
      expect(after[kind].file).not.toBe(before[kind].file);
      expect(after[kind].bytes).toBeLessThan(before[kind].bytes);
      expect(plan.targets).toContainEqual({ kind, bytes: before[kind].bytes });
      expect(result.targets).toContainEqual({ kind, beforeBytes: before[kind].bytes, afterBytes: after[kind].bytes });
    }
    expect(await db.selectFrom('sync_ingested').selectAll().execute()).toEqual(receipts);
    const audit = await db.selectFrom('omnitron_audit_log').selectAll().execute();
    expect(audit).toContainEqual(prior);
    expect(audit.filter(row => row.action === 'telemetry.reset')).toMatchObject([
      { actorType: 'user', actorId: 'omnitron-local' },
    ]);
  });

  it('rechecks administrator rights revoked after session validation but before the transaction', async () => {
    const actor = await adminSession();
    const before = await history();
    const plan = await preview('both', actor);
    const validate = auth.validateSession.bind(auth);
    vi.spyOn(auth, 'validateSession').mockImplementationOnce(async id => {
      const admitted = await validate(id);
      await db.updateTable('omnitron_users').set({ role: 'viewer' }).where('id', '=', actor.userId).execute();
      return admitted;
    });
    await expect(reset(plan, actor)).rejects.toThrow(/session was revoked or changed/i);
    await db.updateTable('omnitron_users').set({ role: 'admin' }).where('id', '=', actor.userId).execute();
    await expect(reset(plan, actor)).rejects.toThrow(/stale/i);
    expect(await history()).toEqual(before);
    expect(await db.selectFrom('omnitron_audit_log').select('action').execute()).toEqual([{ action: 'fixture.created' }]);
  });

  it('binds the review to its scope, administrator and session and refuses invalid tokens', async () => {
    const actor = await adminSession();
    const otherSession = await adminSession();
    const before = await history();
    const plan = await preview('logs', actor);
    await expect(reset({ ...plan, review: 'not-a-review' }, actor)).rejects.toThrow(/matching review/i);
    await expect(reset({ ...plan, review: randomUUID() }, actor)).rejects.toThrow(/stale/i);
    await expect(reset({ ...plan, scope: 'both' }, actor)).rejects.toThrow(/stale/i);
    await expect(reset(plan, local)).rejects.toThrow(/stale/i);
    await expect(reset(plan, otherSession)).rejects.toThrow(/stale/i);
    // Keep the session id constant so a missing actor check cannot hide behind a session mismatch.
    const replacement = await db.insertInto('omnitron_users').values({
      username: 'another', passwordHash: 'unused', role: 'admin', totpEnabled: false, pgpEnabled: false,
    }).returning('id').executeTakeFirstOrThrow();
    const bindSession = (userId: string) => db.updateTable('omnitron_sessions').set({ userId })
      .where('id', '=', actor.metadata.sessionId).execute();
    await bindSession(replacement.id);
    await expect(reset(plan, { ...actor, userId: replacement.id })).rejects.toThrow(/stale/i);
    await bindSession(actor.userId);
    expect(await history()).toEqual(before);
    await reset(plan, actor);
    expect(await history()).toMatchObject({ metrics: before.metrics, logs: { rows: 0 } });
    expect(await db.selectFrom('omnitron_audit_log').select('actorId').where('resourceId', '=', plan.review).execute())
      .toEqual([{ actorId: actor.userId }]);
  });

  it('accepts one concurrent confirmation and refuses replay against newly ingested data', async () => {
    const plan = await preview('both');
    const attempts = await Promise.allSettled([reset(plan), reset(plan)]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({
      reason: { message: expect.stringMatching(/stale/i) },
    });
    expect(await history()).toMatchObject({ metrics: { rows: 0 }, logs: { rows: 0 } });
    await pool.query(seedLogs);
    const refilled = await history();
    await expect(reset(plan)).rejects.toThrow(/stale/i);
    expect(await history()).toEqual(refilled);
    expect(await db.selectFrom('omnitron_audit_log').select('resourceId').where('action', '=', 'telemetry.reset').execute())
      .toEqual([{ resourceId: plan.review }]);
  });

  it('recovers a committed receipt after a lost reply without repeating the reset', async () => {
    const actor = await adminSession();
    const { scope, review } = await preview('both', actor);
    const committed = await reset({ scope, review }, actor);
    await pool.query(seedLogs);
    const refilled = await history();

    // A fresh service has no in-memory review and can only use the durable audit record.
    const reader = new TelemetryHistory(db, auth, new AuditService(createNullLogger(), db), controller);
    await expect(runWithAuth(actor, () => reader.resetReceipt({ scope, review }))).resolves.toEqual(committed);
    await expect(runWithAuth(actor, () => reader.resetReceipt({ scope, review: randomUUID() }))).resolves.toBeNull();
    await expect(runWithAuth(actor, () => reader.resetReceipt({ scope: 'logs', review }))).resolves.toBeNull();
    await db.updateTable('omnitron_users').set({ role: 'viewer' }).where('id', '=', actor.userId).execute();
    await expect(runWithAuth({ ...actor, roles: ['viewer'] }, () => reader.resetReceipt({ scope, review })))
      .rejects.toThrow(/admin/i);
    expect(await history()).toEqual(refilled);
    expect(await db.selectFrom('omnitron_audit_log').select('resourceId').where('action', '=', 'telemetry.reset').execute())
      .toEqual([{ resourceId: review }]);
  });

  it('rolls back both truncations if the mandatory audit insert fails after the reset', async () => {
    await pool.query(`
      CREATE SEQUENCE audit_attempt;
      CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'telemetry.reset' AND NOT EXISTS (SELECT FROM logs)
           AND NOT EXISTS (SELECT FROM metrics_samples) THEN
          PERFORM nextval('audit_attempt');
          RAISE EXCEPTION 'audit write refused';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_reset BEFORE INSERT ON omnitron_audit_log FOR EACH ROW EXECUTE FUNCTION fail_audit()`);
    const before = await history();
    await expect(reset(await preview('both'))).rejects.toThrow(/audit/i);
    // Sequence advances survive rollback and prove the trigger observed both empty tables.
    expect((await pool.query('SELECT is_called FROM audit_attempt')).rows).toEqual([{ is_called: true }]);
    expect(await history()).toEqual(before);
  });

  it('rejects an old review after another truncate and refill with the same row count', async () => {
    const plan = await preview('both');
    await pool.query(`TRUNCATE logs; ${seedLogs}`);
    const replaced = await history();
    expect(replaced.logs.rows).toBe(256);
    await expect(reset(plan)).rejects.toThrow();
    expect(await history()).toEqual(replaced);
  });

  it('refuses a concurrent reader without waiting for its transaction or truncating either table', async () => {
    const plan = await preview('both');
    const before = await history();
    const reader = await pool.connect();
    try {
      await reader.query('BEGIN READ ONLY');
      await reader.query('SELECT id FROM logs LIMIT 1');
      await expect(reset(plan)).rejects.toThrow(/Telemetry history is busy|could not obtain lock/i);
      expect((await reader.query('SELECT count(*)::int AS n FROM logs')).rows).toEqual([{ n: 256 }]);
    } finally {
      try { await reader.query('ROLLBACK'); } finally { reader.release(); }
    }
    expect(await history()).toEqual(before);
  });

  it('refuses an unexpected truncate trigger installed after review', async () => {
    const plan = await preview('both');
    const before = await history();
    await pool.query(`
      CREATE FUNCTION erase_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN DELETE FROM sync_ingested; RETURN NULL; END $$;
      CREATE TRIGGER unexpected AFTER TRUNCATE ON logs FOR EACH STATEMENT EXECUTE FUNCTION erase_receipts()`);
    await expect(reset(plan)).rejects.toThrow();
    expect(await history()).toEqual(before);
    expect(await db.selectFrom('sync_ingested').select('outcome').execute()).toEqual([{ outcome: 'committed' }]);
  });

  it('never cascades into a foreign key dependent created after review', async () => {
    const plan = await preview('both');
    const before = await history();
    await pool.query(`
      CREATE TABLE retained (sample text REFERENCES metrics_samples(id));
      INSERT INTO retained VALUES ('sample-1')`);
    await expect(reset(plan)).rejects.toThrow();
    expect(await history()).toEqual(before);
    expect((await pool.query('SELECT * FROM retained')).rows).toEqual([{ sample: 'sample-1' }]);
  });
});
