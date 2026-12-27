import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import { createPostgresDataOwner, type MigrationDataHost } from '../../src/project/preserved-data-owner.js';
import { PostgresMigrationStore } from '../../src/project/preserved-postgres-store.js';
import {
  commandFor, hash, migrationReviewDigest, successor, type MigrationLayout, type MigrationObservation,
  type MigrationReceipt, type MigrationRole,
} from '../../src/project/preserved-migration.js';

vi.mock('node:timers/promises', async original => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: async (ms: number) => { vi.setSystemTime(Date.now() + ms); },
}));
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

async function fixture(role: MigrationRole, readings: string[][]) {
  const qualification = await qualifyPreservedMigration(qualificationFixture().input);
  const layout: MigrationLayout = {
    owner: hash('owner'), inventory: hash('inventory'), infrastructure: hash('infra'),
    dataIdentity: hash('data'), databases: ['catalog'], endpoints: [JSON.stringify(['db.local:5432', 'catalog'])],
    writers: ['consumer'], applications: ['worker', 'queue'], restoreProof: hash('restore'),
    launches: { incumbent: hash('A'), candidate: hash('B'), recovery: hash('C') },
    schemas: [0, 1, 2].map(i => ({ applied: qualification.addedMigrations.slice(0, i),
      history: hash('history-' + i), physical: hash('physical-' + i) })),
  };
  const context = { qualification, layout };
  const operationId = randomUUID();
  const command = commandFor(operationId, migrationReviewDigest(context), `check-${role}`, hash('previous'));
  const generations = { worker: 'worker-1', queue: 'queue-1' };
  const current = layout.schemas[role === 'incumbent' ? 0 : 2]!;
  const state: MigrationObservation = {
    owner: layout.owner, inventory: layout.inventory, infrastructure: layout.infrastructure, dataIdentity: layout.dataIdentity,
    history: current.history, physical: current.physical, verification: 'passed',
    barrier: { state: 'open', writers: layout.writers, inFlight: 0, epoch: hash('before') },
    records: { items: hash('items'), receipts: hash('receipts') }, ledger: hash('ledger'),
    serving: { launch: layout.launches[role], generations, manifestSha256: qualification[role].manifestSha256 },
  };
  const before = structuredClone(state);
  const mutate = vi.fn(async (): Promise<never> => { throw Error('Unexpected mutation'); });
  const health = vi.fn<MigrationDataHost['health']>(async () => ({ generations, unhealthy: readings.shift()! }));
  const host: MigrationDataHost = {
    assertAuthority: async () => {},
    async observe(previous) {
      return { ...state, ...(previous && { retained: { records: previous.records, ledger: previous.ledger } }) };
    },
    health, fence: mutate, migrate: mutate, launch: mutate, retainedStop: mutate,
  };
  // PostgreSQL reservation CAS and the initial held response are covered in
  // preserved-postgres-owner. Exercise the normal owner and receipt validator here.
  const store = new PostgresMigrationStore(new Pool(), 'reserved', 'management', 'owner');
  let saved: MigrationReceipt | undefined;
  vi.spyOn(store, 'status').mockImplementation(async () => saved);
  vi.spyOn(store, 'reconcile').mockImplementation(async (ctx, cmd, receipt) => {
    successor(ctx, cmd, receipt);
    saved = receipt;
  });
  vi.spyOn(store, 'issue').mockImplementation(async (ctx, cmd, _before, effect) => {
    await store.reconcile(ctx, cmd, await effect());
  });
  const resume = vi.spyOn(store, 'resumeHealth').mockResolvedValueOnce(undefined).mockResolvedValue(before);
  const driver = () => createPostgresDataOwner({ context, operationId, host, store }).driver;
  const issue = () => driver().issue(context, command, before);
  const status = () => driver().status(context, command);
  return { health, mutate, issue, status, state, resume, driver, command, context, store };
}

it.each([
  { role: 'candidate', readings: [['worker'], ['queue'], ['worker'], [], [], []], outcome: 'confirmed' },
  { role: 'incumbent', readings: [[], ['worker'], [], [], []], outcome: 'confirmed' },
  { role: 'recovery', readings: [[], ['worker'], ['worker', 'queue'], ['worker']], outcome: 'refused' },
] as const)('requires three consecutive readings for $role', async ({ role, readings, outcome }) => {
  const f = await fixture(role, readings.map(row => [...row]));
  await f.issue();
  const result = await f.status();
  expect(result?.outcome).toBe(outcome);
  expect(result?.samples?.map(s => s.unhealthy)).toEqual(readings.slice(-3));
  expect(f.health).toHaveBeenCalledTimes(readings.length);
  expect(f.resume).not.toHaveBeenCalled();
  expect(f.mutate).not.toHaveBeenCalled();
});

it('holds after six mixed probes and resumes only the pending live read under the same key', async () => {
  const f = await fixture('candidate', [['worker'], ['queue'], ['worker'], [], ['queue'], [], [], [], []]);
  await expect(f.issue()).rejects.toThrow('No conclusive');
  expect(await f.status()).toBeUndefined();
  expect(f.health).toHaveBeenCalledTimes(6);
  const result = await f.status();
  expect(result).toMatchObject({ key: f.command.key, outcome: 'confirmed' });
  expect(await f.status()).toEqual(result);
  expect(f.health).toHaveBeenCalledTimes(9);
  for (const [cmd] of f.health.mock.calls) expect(cmd).toEqual(f.command);
  expect(f.store.issue).toHaveBeenCalledTimes(1);
  expect(f.store.reconcile).toHaveBeenCalledTimes(1);
  expect(f.mutate).not.toHaveBeenCalled();
});

it('rejects drift even in discarded samples, then refuses a changed precondition before another probe', async () => {
  const f = await fixture('candidate', [['worker'], [], [], []]);
  f.health.mockResolvedValueOnce({ generations: { worker: 'worker-2', queue: 'queue-1' }, unhealthy: ['worker'] });
  await expect(f.issue()).rejects.toThrow('precondition');
  expect(await f.status()).toBeUndefined();
  f.state.barrier.epoch = hash('another owner');
  await expect(f.status()).rejects.toThrow('precondition');
  expect(f.health).toHaveBeenCalledTimes(1);
  expect(f.store.reconcile).not.toHaveBeenCalled();
  expect(f.mutate).not.toHaveBeenCalled();
});

it('never retries a missing write receipt as a health check', async () => {
  const f = await fixture('candidate', []);
  const { operationId, review } = f.command;
  const write = commandFor(operationId, review, 'open-candidate', hash('previous'));
  expect(await f.driver().status(f.context, write)).toBeUndefined();
  expect(f.resume).not.toHaveBeenCalled();
  expect(f.health).not.toHaveBeenCalled();
  expect(f.mutate).not.toHaveBeenCalled();
});
