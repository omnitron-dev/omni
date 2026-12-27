import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { runWithAuth } from '../../src/services/auth-context.js';
import { localMigrationDataOwner, serveMigrationDataOwner } from '../../src/project/preserved-owner-transport.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState, recoveryState } from '../../src/daemon/recovery-state.js';
import { OperationJournal } from '../../src/execution/operation-journal.js';
import {
  commandFor, hash, reviewPreservedMigration, runPreservedMigration,
  type MigrationCommand, type MigrationContext, type MigrationLayout, type MigrationObservation,
  type MigrationReceipt, type MigrationStep, type PreservedMigrationOwner,
} from '../../src/project/preserved-migration.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import { installMigrationOwner, receiveOwnerCall, remoteMigrationOwner } from '../../src/project/preserved-owner.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import { PreservedMigrationRecipient } from '../../src/project/preserved-recipient.js';

let directory: string;
const opened = new Set<DaemonStateStore>();
function connect(db = 'recipient') {
  const store = new DaemonStateStore(createNullLogger(), path.join(directory, db + '.db'));
  opened.add(store);
  return store;
}
beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(path.join(tmpdir(), 'migration-recipient-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of opened) {
    for (const receipt of new OperationJournal(store, new RecoveryState()).pending())
      recoveryState.release('execution.operation.' + receipt.id);
    await store.dispose();
  }
  opened.clear();
  await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const qualification = await qualifyPreservedMigration(qualificationFixture().input);
  const layout: MigrationLayout = {
    infrastructure: hash('infrastructure'),
    owner: hash('owner'), inventory: hash('resources'), dataIdentity: hash('data'), restoreProof: hash('restore'),
    databases: ['catalog'], endpoints: [JSON.stringify(['db.example:5432', 'catalog'])],
    writers: ['worker'], applications: ['worker'],
    launches: { incumbent: hash('first'), candidate: hash('second'), recovery: hash('third') },
    schemas: Array.from({ length: qualification.addedMigrations.length + 1 }, (_, i) => ({
      applied: qualification.addedMigrations.slice(0, i), history: hash('history-' + i), physical: hash('schema-' + i),
    })),
  };
  const state: MigrationObservation = {
    owner: layout.owner, infrastructure: layout.infrastructure, inventory: layout.inventory, dataIdentity: layout.dataIdentity,
    history: layout.schemas[0]!.history, physical: layout.schemas[0]!.physical, verification: 'passed',
    barrier: { state: 'open', writers: ['worker'], inFlight: 0, epoch: hash('current') },
    records: { items: hash('items'), receipts: hash('receipts') }, ledger: hash('ledger'),
    serving: { manifestSha256: qualification.incumbent.manifestSha256, launch: layout.launches.incumbent,
      generations: { worker: 'worker-incumbent' } },
  };
  const store = connect();
  const history = new PreservedMigrationJournal(store);
  const commands: MigrationCommand[] = [];
  const receipts = new Map<string, MigrationReceipt>();
  const hidden = new Set<MigrationStep>();
  const observe = vi.fn(async (_context: MigrationContext, _previous?: MigrationObservation) => structuredClone(state));
  const driver: PreservedMigrationOwner = {
    async layout() { return layout; },
    observe,
    async issue(_context, command, before) {
      const { key, operationId, step } = command;
      expect(history.read(operationId)?.events.at(-1)).toEqual({ kind: 'issued', step, evidence: hash([command, before]) });
      expect(before).toEqual(state);
      expect(receipts.has(key)).toBe(false);
      commands.push(command);
      const receipt: MigrationReceipt = { before, after: state, outcome: 'confirmed', key,
        retained: { ledger: before.ledger, records: before.records } };
      if (step === 'fence') {
        state.barrier = { ...state.barrier, state: 'closed', epoch: hash('closed') };
        state.serving = null;
        receipt.checkpoint = { epoch: state.barrier.epoch, point: hash('point'), restoreProof: layout.restoreProof };
      } else if (step === 'migrate') {
        state.history = layout.schemas.at(-1)!.history;
        state.physical = layout.schemas.at(-1)!.physical;
      } else if (step === 'open-candidate') {
        state.barrier = { ...state.barrier, state: 'open', epoch: hash('new') };
        state.serving = { manifestSha256: qualification.candidate.manifestSha256, launch: layout.launches.candidate,
          generations: { worker: 'new' } };
      } else if (step === 'check-candidate') {
        receipt.samples = [10_000, 15_000, 20_000].map(at => ({ at, generations: { worker: 'new' }, unhealthy: [] }));
      } else throw Error('Unexpected test command');
      receipts.set(key, structuredClone(receipt));
      if (hidden.has(step)) throw Error('Acknowledgement lost');
    },
    async status(_context, command) { return hidden.has(command.step) ? undefined : receipts.get(command.key); },
  };
  const authorize = vi.fn(async (_context: MigrationContext, _command: MigrationCommand) => {});
  const receiver = (db = store) => new PreservedMigrationRecipient(db, driver, authorize);
  const owner = receiver();
  const { digest: review, ...context } = await reviewPreservedMigration(qualification, owner);
  const operationId = randomUUID();
  const fence = commandFor(operationId, review, 'fence', review);
  const before = structuredClone(state);
  return { owner, receiver, store, history, driver, commands, state, layout, before, context, qualification,
    operationId, review, fence, authorize, observe, receipts, hidden };
}

describe('preserved migration recipient', () => {
  it('refuses a new command while busy even from an authorized controller, without reserving the key', async () => {
    const f = await fixture();
    f.state.barrier.inFlight = 1;
    await expect(f.owner.issue(f.context, f.fence, structuredClone(f.state))).rejects.toThrow('active writers');
    expect(f.history.read(f.operationId)).toBeUndefined();
    expect(f.commands).toEqual([]);
    f.state.barrier.inFlight = 0;
    await f.owner.issue(f.context, f.fence, f.before);
    expect(f.commands).toEqual([f.fence]);
  });

  it('resumes across a private owner restart, rejects absent authority and retains both journals', async () => {
    const f = await fixture();
    const home = await realpath(directory);
    const registration = {
      authorize: vi.fn(async () => {}),
      admit: vi.fn(async () => {}),
      driver: { ...f.driver, async retainedStop(): Promise<never> { throw Error('Unexpected stop'); } },
    };
    const binding = installMigrationOwner(f.store, localMigrationDataOwner(home));
    const peer = (userId = 'mesh:controller', expiresAt = Date.now() + 60_000) => remoteMigrationOwner(async call =>
      runWithAuth({ userId, roles: ['service_role'], permissions: [],
        metadata: { expiresAt, principalType: 'service', isServiceRole: true } }, () => receiveOwnerCall(binding, call)));
    const owner = peer();
    await expect(owner.layout(f.qualification)).rejects.toThrow();
    const start = () => serveMigrationDataOwner(home, 'mesh:controller', registration);
    let server = await start();
    try {
      await expect(start()).rejects.toThrow();
      await expect(receiveOwnerCall(binding, { kind: 'layout', qualification: f.qualification })).rejects.toThrow('authenticated');
      await expect(peer('mesh:controller', 1).layout(f.qualification)).rejects.toThrow('authenticated');
      await expect(peer('mesh:another').layout(f.qualification)).rejects.toThrow();
      await chmod(path.join(home, 'migration-owner'), 0o755);
      await expect(owner.layout(f.qualification)).rejects.toThrow('private');
      await chmod(path.join(home, 'migration-owner'), 0o700);
      expect(registration.authorize).not.toHaveBeenCalled();
      expect(await owner.layout(f.qualification)).toEqual(f.layout);
      const publish = vi.fn(async () => {});
      const run = () => runPreservedMigration(f.qualification, {
        owner, journal: new PreservedMigrationJournal(connect('client'), new RecoveryState()), guard: async () => {}, publish,
      }, { operationId: f.operationId, review: f.review });
      f.hidden.add('migrate');
      expect(await run()).toMatchObject({ state: 'held', step: 'migrate' });
      await server.close();
      await expect(owner.layout(f.qualification)).rejects.toThrow();
      // A crashed process leaves an owner-only, non-listening socket.
      const socket = path.join(home, 'migration-owner', 'owner.sock');
      const abandoned = createServer();
      await new Promise<void>((resolve, reject) =>
        abandoned.once('error', reject).listen(socket + '.old', () => resolve()));
      await rename(socket + '.old', socket);
      await chmod(socket, 0o600);
      await expect(start()).rejects.toThrow('in use');
      await new Promise<void>(resolve => abandoned.close(() => resolve()));
      server = await start();
      f.hidden.clear();
      expect(await run()).toMatchObject({ state: 'accepted' });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(f.commands.map(c => c.step)).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
      expect(registration.admit).toHaveBeenCalled();
    } finally { await server.close(); }
  }, 30_000);
  it('resumes through two independent daemon stores after a lost receipt without issuing a second command', async () => {
    const f = await fixture();
    const guard = vi.fn(async () => {}), publish = vi.fn(async () => {});
    const run = (owner: PreservedMigrationRecipient) => runPreservedMigration(f.qualification, {
      owner, journal: new PreservedMigrationJournal(connect('controller'), new RecoveryState()), guard, publish,
    }, { operationId: f.operationId, review: f.review });
    f.hidden.add('migrate');
    expect(await run(f.owner)).toMatchObject({ state: 'held', step: 'migrate' });
    expect(f.history.read(f.operationId)?.events.at(-1)).toMatchObject({ kind: 'issued', step: 'migrate' });
    expect(await run(f.receiver(connect()))).toMatchObject({ state: 'held' });
    expect(f.commands.map(c => c.step)).toEqual(['fence', 'migrate']);
    f.hidden.clear();
    expect(await run(f.receiver(connect()))).toMatchObject({ state: 'accepted' });
    expect(f.commands.map(c => c.step)).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate']);
    expect(f.history.read(f.operationId)?.events.at(-1)).toMatchObject({ kind: 'finished', step: 'accepted' });
    expect(publish).toHaveBeenCalledTimes(1);
    for (const command of f.commands)
      expect(await f.owner.status(f.context, command)).toEqual(f.receipts.get(command.key));
    expect(new OperationJournal(f.store, new RecoveryState()).pending()).toEqual([]);
  });

  it('serializes two receivers competing for exactly the same issuance', async () => {
    const f = await fixture();
    const answers = await Promise.allSettled([f.owner, f.receiver(connect())].map(owner =>
      owner.issue(f.context, f.fence, f.before)));
    expect(answers.filter(answer => answer.status === 'fulfilled')).toHaveLength(1);
    expect(f.commands).toEqual([f.fence]);
    await expect(f.owner.issue(f.context, f.fence, f.before)).rejects.toThrow('already issued');
  });

  it('rechecks owner admission at the local CAS across the installed owner call boundary', async () => {
    const f = await fixture();
    let allowed = true;
    const authorize = vi.fn(async () => {});
    const binding = installMigrationOwner(f.store, {
      authorize,
      driver: { ...f.driver, async retainedStop() { throw Error('No stop was requested'); } },
      async admit() { if (!allowed) throw Error('Admission revoked'); },
    });
    const owner = remoteMigrationOwner(call => receiveOwnerCall(binding, JSON.parse(JSON.stringify(call))));
    expect(await owner.layout(f.qualification)).toEqual(f.layout);
    expect(await owner.observe(f.context)).toEqual(f.before);
    f.observe.mockImplementationOnce(async () => { allowed = false; return structuredClone(f.state); });
    await expect(owner.issue(f.context, f.fence, f.before)).rejects.toThrow('revoked');
    expect(f.history.read(f.operationId)).toBeUndefined();
    expect(f.commands).toEqual([]);
    allowed = true;
    await owner.issue(f.context, f.fence, f.before);
    expect(await owner.status(f.context, f.fence)).toEqual(f.receipts.get(f.fence.key));
    expect(f.commands).toEqual([f.fence]);
    expect(authorize).toHaveBeenCalledTimes(5);
  });

  it('refuses unauthorized, stale, misdirected or out-of-order requests before any issuance', async () => {
    const f = await fixture();
    const { context, fence, before, owner } = f;
    f.authorize.mockRejectedValueOnce(Error('Not authorized'));
    await expect(owner.issue(context, fence, before)).rejects.toThrow('Not authorized');
    await expect(owner.issue(context, { ...fence, key: hash('forged') }, before)).rejects.toThrow('command');
    await expect(owner.issue(context, { ...fence, target: 'candidate' }, before)).rejects.toThrow('command');
    await expect(owner.issue(context, commandFor(f.operationId, f.review, 'migrate', f.review), before)).rejects.toThrow('begin');
    await expect(owner.issue(context, fence, { ...before, ledger: hash('wrong') })).rejects.toThrow('precondition');
    await expect(owner.issue({ ...context, layout: { ...context.layout, inventory: hash('wrong') } }, fence, before))
      .rejects.toThrow('review');
    const changed = { ...context, digest: hash('other-review') };
    await expect(owner.issue(changed, fence, before)).rejects.toThrow('context');
    const bootstrap = { ...context, digest: f.review };
    expect(await owner.observe(bootstrap)).toEqual(before);
    f.layout.dataIdentity = hash('different');
    await expect(owner.issue(context, fence, before)).rejects.toThrow('layout');
    expect(f.commands).toEqual([]);
    expect(f.history.read(f.operationId)).toBeUndefined();
  });

  it('does not infer a result from missing or changed evidence and verifies prior outcomes before advancing', async () => {
    const f = await fixture();
    const { context, fence, before, owner, receipts } = f;
    expect(await owner.status(context, fence)).toBeUndefined();
    await owner.issue(context, fence, before);
    const receipt = receipts.get(fence.key)!;
    const original = structuredClone(receipt);
    receipt.before.ledger = hash('forged');
    await expect(owner.status(context, fence)).rejects.toThrow('precondition');
    receipt.before = original.before;
    receipt.key = hash('wrong');
    await expect(owner.status(context, fence)).rejects.toThrow('unbound');
    receipt.key = fence.key;
    const move = commandFor(f.operationId, f.review, 'migrate', hash(receipt));
    await expect(owner.issue(context, move, f.state)).rejects.toThrow('predecessor');
    expect(await owner.status(context, fence)).toEqual(receipt);
    const unexpected = commandFor(f.operationId, f.review, 'open-candidate', hash(receipt));
    await expect(owner.issue(context, unexpected, f.state)).rejects.toThrow('authorize');
    const other = commandFor(f.operationId, f.review, 'migrate', hash('different'));
    await expect(owner.issue(context, other, f.state)).rejects.toThrow('predecessor');
    receipt.checkpoint!.point = hash('another checkpoint');
    await expect(owner.issue(context, move, f.state)).rejects.toThrow('receipt changed');
    expect(f.commands).toEqual([fence]);
  });

  it('holds a missing driver outcome even when no effect is visible', async () => {
    const f = await fixture();
    const issue = vi.spyOn(f.driver, 'issue').mockRejectedValue(Error('Driver interrupted'));
    await expect(f.owner.issue(f.context, f.fence, f.before)).rejects.toThrow('interrupted');
    const restarted = f.receiver(connect());
    expect(await restarted.status(f.context, f.fence)).toBeUndefined();
    await expect(restarted.issue(f.context, f.fence, f.before)).rejects.toThrow('already issued');
    const competing = commandFor(randomUUID(), f.review, 'fence', f.review);
    await expect(restarted.issue(f.context, competing, f.before)).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('requires readback of the former protected data when live records have advanced', async () => {
    const f = await fixture();
    f.state.ledger = hash('later');
    await expect(f.owner.observe(f.context, f.before)).rejects.toThrow('unverified writes');
    expect(f.observe).toHaveBeenLastCalledWith(f.context, f.before);
    f.state.retained = { records: f.before.records, ledger: f.before.ledger };
    expect(await f.owner.observe(f.context, f.before)).toEqual(f.state);
  });

  it('will not send a command after an issuance write fails, or apply twice when the outcome write fails', async () => {
    const f = await fixture();
    const write = f.store.kvSetSync.bind(f.store);
    const fail = () => vi.spyOn(f.store, 'kvSetSync').mockImplementation((name, value) => {
      if (name === 'preserved-migration:v1:' + f.operationId && (value as { events: unknown[] }).events.length > 0)
        throw Error('disk full');
      write(name, value);
    });
    const initial = fail();
    await expect(f.owner.issue(f.context, f.fence, f.before)).rejects.toThrow('disk full');
    expect(f.commands).toEqual([]);
    initial.mockRestore();
    await f.owner.issue(f.context, f.fence, f.before);
    const outcome = fail();
    await expect(f.owner.status(f.context, f.fence)).rejects.toThrow('disk full');
    outcome.mockRestore();
    expect(await f.receiver(connect()).status(f.context, f.fence)).toEqual(f.receipts.get(f.fence.key));
    expect(f.commands).toEqual([f.fence]);
  });
});
