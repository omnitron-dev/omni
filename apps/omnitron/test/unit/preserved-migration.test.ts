import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { digest } from '../../data/operations/recovery-observations.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import {
  hash, reviewPreservedMigration, runPreservedMigration, type SettlementPort,
  type MigrationCommand, type MigrationLayout, type MigrationObservation, type MigrationReceipt,
  type MigrationRole, type MigrationStep, type PreservedMigrationOwner,
} from '../../src/project/preserved-migration.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';

let directory: string;
const stores = new Set<DaemonStateStore>();
function connect() {
  const store = new DaemonStateStore(createNullLogger(), path.join(directory, 'state.db'));
  stores.add(store);
  return { store, journal: new PreservedMigrationJournal(store) };
}
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(path.join(tmpdir(), 'preserved-migration-'));
});
afterEach(async () => {
  for (const store of stores) await store.dispose();
  stores.clear();
  await rm(directory, { recursive: true, force: true });
});

async function setup(options: {
  refuse?: MigrationStep[];
  prefix?: number;
  additions?: number;
  write?: boolean;
  interruptedIndex?: 'reviewed' | 'unknown';
  fault?: (step: MigrationStep, receipt: MigrationReceipt) => void;
} = {}) {
  const { input, expected } = qualificationFixture();
  if (options.additions === 3) expected.addedMigrations.push('worker/migrations/004.ts');
  const qualification = await qualifyPreservedMigration(input);
  const additions = qualification.addedMigrations;
  const layout: MigrationLayout = {
    infrastructure: digest('infrastructure'),
    owner: digest('owner'), inventory: digest('containers'), dataIdentity: digest('data'),
    databases: ['catalog'], endpoints: [JSON.stringify(['db.example.invalid:5432', 'catalog'])],
    writers: ['api', 'consumer'], applications: ['worker'], restoreProof: digest('restored'),
    launches: { incumbent: digest('first'), candidate: digest('second'), recovery: digest('third') },
    schemas: Array.from({ length: additions.length + 1 }, (_, i) => ({
      applied: additions.slice(0, i), history: digest('history-' + i), physical: digest('schema-' + i),
    })),
  };
  const interrupted = digest('invalid-index');
  if (options.interruptedIndex === 'reviewed')
    layout.schemas.at(-1)!.repairs = [{ physical: interrupted, rehearsal: digest('repair-rehearsal') }];
  const serving = (role: MigrationRole) => ({ manifestSha256: qualification[role].manifestSha256,
    launch: layout.launches[role], generations: { worker: 'worker-' + role } });
  const state: MigrationObservation = {
    owner: layout.owner, infrastructure: layout.infrastructure, inventory: layout.inventory, dataIdentity: layout.dataIdentity,
    history: layout.schemas[0]!.history, physical: layout.schemas[0]!.physical, verification: 'passed',
    barrier: { state: 'open', writers: [...layout.writers], inFlight: 0, epoch: digest('before') },
    records: { items: digest('seed'), receipts: digest('seed-receipts') }, ledger: digest('original'),
    serving: serving('incumbent'),
  };
  const commands: MigrationCommand[] = [], receipts = new Map<string, MigrationReceipt>();
  const hidden = new Set<MigrationStep>();
  const events: string[] = [], submissions: string[] = [];
  const owner: PreservedMigrationOwner & SettlementPort = {
    settle: async settlement => hash(settlement),
    async layout() { return layout; },
    async observe() { return state; },
    async issue(_context, command, before) {
      commands.push(command);
      const { key, step, target } = command;
      const failed = options.refuse?.includes(step);
      const result: MigrationReceipt = { key, outcome: failed ? 'refused' : 'confirmed',
        before, after: state, retained: structuredClone({ records: state.records, ledger: state.ledger }) };
      if (step === 'migrate' || step === 'complete') {
        const next = layout.schemas[failed ? options.prefix ?? 0 : additions.length]!;
        state.history = next.history;
        state.physical = next.physical;
        state.verification = next.applied.length === 0 || next.applied.length === additions.length ? 'passed' : 'incomplete';
        if (step === 'migrate' && options.interruptedIndex) {
          state.physical = interrupted;
          state.verification = 'incomplete';
        }
      } else if ((step === 'fence' || step === 'refence') && !failed) {
        state.serving = null;
        state.barrier = { writers: state.barrier.writers, state: 'closed', inFlight: 0, epoch: digest(step),
          ...(state.barrier.idleSessions !== undefined && { idleSessions: 0 }) };
        result.checkpoint = { epoch: state.barrier.epoch, point: digest(key), restoreProof: layout.restoreProof };
      } else if (step.startsWith('open-') && !failed) {
        state.barrier = { ...state.barrier, state: 'open', epoch: digest(step) };
        state.serving = serving(target);
        if (target === 'incumbent') state.serving.generations['worker'] = 'restarted';
        if (options.write && target !== 'incumbent') {
          // A client loses the result of a committed write and retries on the return release.
          submissions.push(target);
          if (!events.includes('request-1')) events.push('request-1');
          state.records['receipts'] = digest('seed-receipts/' + events.join('/'));
          state.ledger = digest('original/' + events.join('/'));
        }
      } else if (step.startsWith('check-')) {
        result.samples = [10_000, 15_000, 20_000].map(at => ({
          at, generations: state.serving!.generations, unhealthy: failed ? ['worker'] : [],
        }));
      }
      const saved = structuredClone(result);
      options.fault?.(step, saved);
      receipts.set(key, saved);
      if (hidden.has(step)) throw Error('Lost receiver reply');
    },
    async status(_context, { key, step }) { return hidden.has(step) ? undefined : receipts.get(key); },
  };
  const approval = { operationId: randomUUID(), review: (await reviewPreservedMigration(qualification, owner)).digest };
  const guard = vi.fn(async () => {}), publish = vi.fn(async (_command: MigrationCommand, _receipt: MigrationReceipt) => {});
  const connection = connect();
  const run = (journal = connection.journal, operationId = approval.operationId) =>
    runPreservedMigration(qualification, { journal, owner, guard, publish }, { ...approval, operationId });
  return { ...connection, approval, run, hidden, commands, receipts, events, submissions, layout, state, guard, publish,
    steps: () => commands.map(command => command.step) };
}

describe('reviewed preserved migrations with a durable controller journal', () => {
  it('holds without a claim for unknown or active sessions, then admits only proven idle connections', async () => {
    const f = await setup();
    f.state.barrier.inFlight = 3;
    const held = { ...f.approval, state: 'held', step: 'fence' };
    expect(await f.run()).toEqual(held);
    f.state.barrier.idleSessions = 2;
    expect(await f.run()).toEqual(held);
    expect(f.journal.read(f.approval.operationId)).toBeUndefined();
    expect(f.steps()).toEqual([]);
    f.state.barrier.idleSessions = 3;
    expect(await f.run()).toMatchObject({ ...f.approval, state: 'accepted' });
    const receipt = f.receipts.get(f.commands[0]!.key)!;
    expect(receipt.before.barrier).toMatchObject({ state: 'open', inFlight: 3, idleSessions: 3 });
    expect(receipt.after.barrier).toMatchObject({ state: 'closed', inFlight: 0, idleSessions: 0 });
  });

  it('rechecks after claiming and resumes the empty journal instead of issuing against a busy owner', async () => {
    const f = await setup();
    f.guard.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { f.state.barrier.inFlight = 1; });
    expect(await f.run()).toEqual({ ...f.approval, state: 'held', step: 'fence' });
    expect(f.journal.read(f.approval.operationId)?.events).toEqual([]);
    expect(f.steps()).toEqual([]);
    f.state.barrier.inFlight = 0;
    await expect(f.run(connect().journal, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    expect(await f.run(connect().journal)).toMatchObject({ ...f.approval, state: 'accepted' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
  });

  it('pauses before new readiness and return steps and never repeats the confirmed prefix', async () => {
    const f = await setup({ refuse: ['check-candidate'] });
    f.guard.mockImplementation(async () => {
      if (f.steps().at(-1) === 'open-candidate' || f.steps().at(-1) === 'check-candidate')
        f.state.barrier.inFlight = 2;
    });
    expect(await f.run()).toEqual({ ...f.approval, state: 'held', step: 'check-candidate' });
    expect(f.journal.read(f.approval.operationId)?.events.at(-1)).toMatchObject({ kind: 'confirmed', step: 'open-candidate' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate']);
    f.state.barrier.idleSessions = 2;
    f.guard.mockImplementation(async () => {
      if (f.steps().at(-1) === 'check-candidate') f.state.barrier.idleSessions = 1;
    });
    expect(await f.run(connect().journal)).toEqual({ ...f.approval, state: 'held', step: 'refence' });
    expect(f.journal.read(f.approval.operationId)?.events.at(-1)).toMatchObject({ kind: 'refused', step: 'check-candidate' });
    expect(f.publish).not.toHaveBeenCalled();
    f.guard.mockResolvedValue(undefined);
    f.state.barrier.idleSessions = 2;
    expect(await f.run(connect().journal)).toMatchObject({ ...f.approval, state: 'returned' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate', 'refence', 'open-recovery', 'check-recovery']);
  });

  it('preserves an uncertain issuance and binds the original idle-session count when the reply arrives', async () => {
    const f = await setup();
    f.state.barrier.inFlight = 2;
    f.state.barrier.idleSessions = 2;
    f.hidden.add('fence');
    expect(await f.run()).toMatchObject({ state: 'held', step: 'fence' });
    f.guard.mockImplementation(async () => { throw Error('Unexpected new issue'); });
    expect(await f.run(connect().journal)).toMatchObject({ state: 'held', step: 'fence' });
    f.hidden.clear();
    f.receipts.get(f.commands[0]!.key)!.before.barrier.idleSessions = 1;
    await expect(f.run()).rejects.toThrow('changed operation precondition');
    expect(f.steps()).toEqual(['fence']);
  });

  it.each([-1, 0.5, 3, Number.NaN])('rejects malformed idle evidence (%s) before a claim', async idle => {
    const f = await setup();
    f.state.barrier.inFlight = 2;
    f.state.barrier.idleSessions = idle;
    await expect(f.run()).rejects.toThrow('idle session count');
    expect(f.journal.read(f.approval.operationId)).toBeUndefined();
  });

  it('publishes once and returns the original result across a journal restart', async () => {
    const f = await setup();
    const result = await f.run();
    expect(result).toMatchObject({ state: 'accepted', release: 'next' });
    await f.store.dispose();
    stores.delete(f.store);
    expect(await f.run(connect().journal)).toEqual(result);
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, 'before', ['fence', 'migrate', 'open-incumbent', 'check-incumbent']],
    [1, 'back', ['fence', 'migrate', 'complete', 'open-recovery', 'check-recovery']],
    [2, 'back', ['fence', 'migrate', 'open-recovery', 'check-recovery']],
  ] as const)('chooses the compatible release after a refused migration at prefix %i', async (prefix, release, steps) => {
    const f = await setup({ refuse: ['migrate'], prefix });
    expect(await f.run()).toMatchObject({ state: 'returned', release });
    expect(f.steps()).toEqual(steps);
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it('retains unqualified partial effects and refuses to repeat them after restart', async () => {
    const f = await setup({ additions: 3, refuse: ['migrate'], prefix: 2 });
    expect(await f.run()).toMatchObject({ state: 'held', step: 'migrate' });
    expect(await f.run(connect().journal)).toMatchObject({ state: 'held', step: 'migrate' });
    expect(f.steps()).toEqual(['fence', 'migrate']);
    expect(f.state.barrier.state).toBe('closed');
    expect(f.publish).not.toHaveBeenCalled();
  });

  it('completes an interrupted physical index build only with a matching repair rehearsal', async () => {
    const f = await setup({ refuse: ['migrate'], prefix: 2, interruptedIndex: 'reviewed' });
    expect(await f.run()).toMatchObject({ state: 'returned', release: 'back' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'complete', 'open-recovery', 'check-recovery']);
    const repair = f.receipts.get(f.commands[2]!.key)!;
    expect(repair.before.history).toBe(repair.after.history);
    expect(repair.before.physical).not.toBe(repair.after.physical);
    expect(repair.after.verification).toBe('passed');
  });

  it.each(['unknown', 'reviewed'] as const)('blocks launch after exit zero with an incomplete %s physical index', async interruptedIndex => {
    const f = await setup({ interruptedIndex });
    await expect(f.run()).rejects.toThrow(/unrecognized schema|incomplete verified migration/);
    expect(f.steps()).toEqual(['fence', 'migrate']);
    expect(f.state.barrier.state).toBe('closed');
    expect(f.publish).not.toHaveBeenCalled();
  });

  it('cancels a proven no-effect refusal before any write', async () => {
    const f = await setup({ refuse: ['fence'] });
    expect(await f.run()).toMatchObject({ state: 'cancelled', release: 'before' });
    expect(f.steps()).toEqual(['fence']);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it('keeps a missing receipt unresolved and never issues the mutation a second time', async () => {
    const f = await setup();
    f.hidden.add('migrate');
    expect(await f.run()).toMatchObject({ state: 'held', step: 'migrate' });
    expect(f.journal.read(f.approval.operationId)?.events.at(-1)).toMatchObject({ kind: 'issued', step: 'migrate' });
    await f.store.dispose();
    stores.delete(f.store);
    const { journal } = connect();
    expect(await f.run(journal)).toMatchObject({ state: 'held', step: 'migrate' });
    expect(f.steps()).toEqual(['fence', 'migrate']);
    f.hidden.clear();
    expect(await f.run(journal)).toMatchObject({ state: 'accepted' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
  });

  it('refuses a second reservation while the original operation is unresolved', async () => {
    const f = await setup({ refuse: ['fence'] });
    f.hidden.add('fence');
    expect(await f.run()).toMatchObject({ state: 'held' });
    await expect(f.run(connect().journal, randomUUID())).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    expect(f.steps()).toEqual(['fence']);
    f.hidden.clear();
    expect(await f.run()).toMatchObject({ state: 'cancelled' });
  });

  it('rejects a modified receipt when replaying the confirmed prefix after a lost reply', async () => {
    const f = await setup();
    f.hidden.add('migrate');
    expect(await f.run()).toMatchObject({ state: 'held' });
    f.receipts.get(f.commands[0]!.key)!.checkpoint!.point = digest('different-point');
    f.hidden.clear();
    await expect(f.run(connect().journal)).rejects.toThrow('receiver receipt changed');
    expect(f.steps()).toEqual(['fence', 'migrate']);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it('refences after a write, preserves its replay identity and resumes a lost return reply', async () => {
    const f = await setup({ refuse: ['check-candidate'], write: true });
    f.hidden.add('open-recovery');
    expect(await f.run()).toMatchObject({ state: 'held', step: 'open-recovery' });
    expect(f.publish).not.toHaveBeenCalled();
    f.hidden.clear();
    const result = await f.run(connect().journal);
    expect(result).toMatchObject({ state: 'returned', release: 'back' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate', 'refence', 'open-recovery', 'check-recovery']);
    expect(f.submissions).toEqual(['candidate', 'recovery']);
    expect(f.events).toEqual(['request-1']);
    expect(f.state.ledger).toBe(digest('original/request-1'));
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failed return or switch back to the candidate', async () => {
    const f = await setup({ refuse: ['open-candidate', 'check-recovery'] });
    for (let i = 0; i < 2; i++) expect(await f.run()).toMatchObject({ state: 'held', step: 'check-recovery' });
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'open-recovery', 'check-recovery']);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it.each([
    ['two observations', (r: MigrationReceipt) => { r.samples!.pop(); }],
    ['interval under five seconds', (r: MigrationReceipt) => { r.samples![1]!.at--; }],
    ['different generation', (r: MigrationReceipt) => { r.samples![2]!.generations = { worker: 'other' }; }],
  ] as const)('withholds publication on insufficient health evidence from %s', async (_, corrupt) => {
    const f = await setup({ fault: (step, receipt) => { if (step === 'check-candidate') corrupt(receipt); } });
    await expect(f.run()).rejects.toThrow();
    expect(f.steps()).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it('rejects changed physical plans and missing writers before reserving the operation', async () => {
    const f = await setup();
    f.layout.inventory = digest('other');
    await expect(f.run()).rejects.toThrow('review changed');
    f.layout.inventory = f.state.inventory;
    f.state.barrier.writers.pop();
    await expect(f.run()).rejects.toThrow('writer coverage');
    expect(f.steps()).toEqual([]);
    expect(f.journal.read(f.approval.operationId)).toBeUndefined();
  });

  it.each([
    ['checkpoint', (r: MigrationReceipt) => { delete r.checkpoint; }],
    ['retained ledger', (r: MigrationReceipt) => { r.retained.ledger = digest('lost'); }],
    ['retained records', (r: MigrationReceipt) => { r.retained.records['items'] = digest('lost'); }],
    ['in-flight writer', (r: MigrationReceipt) => { r.after.barrier.inFlight++; }],
    ['idle session after closure', (r: MigrationReceipt) => {
      r.after.barrier.inFlight = 1;
      r.after.barrier.idleSessions = 1;
    }],
    ['idle count on empty closed barrier', (r: MigrationReceipt) => { r.after.barrier.idleSessions = 1; }],
    ['changed resources', (r: MigrationReceipt) => { r.after.inventory = digest('other'); }],
    ['changed infrastructure', (r: MigrationReceipt) => { r.after.infrastructure = digest('other'); }],
  ] as const)('stops before migration on invalid fence evidence for %s', async (_, corrupt) => {
    const f = await setup({ fault: (step, receipt) => { if (step === 'fence') corrupt(receipt); } });
    await expect(f.run()).rejects.toThrow();
    expect(f.steps()).toEqual(['fence']);
    expect(f.publish).not.toHaveBeenCalled();
  });
});
