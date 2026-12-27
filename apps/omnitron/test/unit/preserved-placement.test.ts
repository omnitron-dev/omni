import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState } from '../../src/daemon/recovery-state.js';
import { provisionedInventory } from '../../src/project/node-stack-stop.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import { commandFor, hash, migrationReviewDigest, sameAllocation, type MigrationLayout, type MigrationObservation,
  type MigrationReceipt, type MigrationRole } from '../../src/project/preserved-migration.js';
import { assertOwnerLaunch, receiveOwnerCall, type RetainedStop } from '../../src/project/preserved-owner.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import { publishPreservedPlacement } from '../../src/project/preserved-placement.js';
import { StackTargets } from '../../src/project/stack-targets.js';
import type { StackLaunchConfirmation } from '../../src/shared/dto/project.js';

const at = '2026-03-03T12:00:00Z';
let directory: string;
let db: DaemonStateStore;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'preserved-selection-'));
  db = new DaemonStateStore(createNullLogger(), path.join(directory, 'state.db'));
});
afterEach(async () => {
  await db.dispose();
  await rm(directory, { recursive: true, force: true });
});

async function fixture(role: MigrationRole) {
  const { input } = qualificationFixture();
  const qualification = await qualifyPreservedMigration(input);
  const { project, stack, nodeId, incumbent, selection } = qualification;
  const scope = { project, stack };
  const pin = qualification[role];
  const node = { nodeId, host: 'example.test', port: 9700, pin: hash('pin') };
  const peer = node.host + ':9700';
  const targets = new StackTargets(db);
  const selected = { ...node, release: incumbent.id, manifestSha256: incumbent.manifestSha256, prepared: incumbent.prepared };
  const launch = (id: string, manifestSha256: string, generation: string): StackLaunchConfirmation =>
    ({ id, manifestSha256, nodeId, node: peer, confirmedAt: at, observedAt: at, apps: [
      { name: 'worker', handle: 'example/deployed/worker', pid: 1, generation, health: 'healthy' },
    ] });
  targets.select(scope, 0, { registration: hash('registered'), origin: node, from: node, originCommit: null,
    activated: true, selected, confirmation: launch(incumbent.id, incumbent.manifestSha256, input.generations['worker']!),
    sourceStop: { id: 'previous', phase: 'stopped', startedAt: at, completedAt: at, intentCommitted: true, nodes: [] },
    receipt: { ...scope, generation: 1, stopId: 'previous', release: incumbent.id, digest: selection,
      fromNodeId: nodeId, toNodeId: nodeId } }, vi.fn());
  targets.remember(scope, [{ host: node.host, port: node.port, nodeId, applications: true }]);
  const prior = targets.inspect(scope);
  const containers = [{ id: hash('container'), name: 'db' }];
  const layout: MigrationLayout = { inventory: provisionedInventory(containers)!, owner: hash('owner'),
    infrastructure: hash('infra'),
    dataIdentity: hash('data'), databases: ['ledger'], endpoints: [JSON.stringify([containers[0]!.id, 'ledger'])],
    applications: ['worker'], writers: ['app', 'job'], restoreProof: hash('backup'),
    launches: { incumbent: hash('a'), candidate: hash('b'), recovery: hash('c') },
    schemas: [0, 1, 2].map(n => ({ applied: qualification.addedMigrations.slice(0, n), physical: hash(['ddl', n]), history: hash(n) })) };
  const digest = migrationReviewDigest({ layout, qualification });
  const plan = { layout, qualification, digest };
  const operationId = randomUUID();
  const command = commandFor(operationId, digest, role === 'candidate' ? 'check-candidate'
    : role === 'incumbent' ? 'check-incumbent' : 'check-recovery', hash('prior'));
  const confirmation = launch(pin.id, pin.manifestSha256, 'new');
  const execution = { project, stack: 'deployed', revision: 4 };
  const original: RetainedStop = {
    infrastructure: hash('infra'),
    stop: { id: operationId, deploymentReview: digest, phase: 'stopped', startedAt: at, completedAt: at,
      keepInfrastructure: true, intentCommitted: true, nodes: [
        { node: peer, nodeId, outcome: 'stopped', definition: hash('definition'), observedAt: at, operationId: randomUUID(),
          retainedInventory: layout.inventory, execution },
      ] },
    observed: { ...scope, definition: hash('definition'), containers, protocol: 1, applications: true,
      keepInfrastructure: true, execution: { ...execution, phase: 'stopped',
        apps: [{ name: 'example/deployed/worker', generation: input.generations['worker']! }] } },
  };
  const observed: MigrationObservation = {
    owner: layout.owner, infrastructure: layout.infrastructure, inventory: layout.inventory, dataIdentity: layout.dataIdentity,
    history: hash(2), physical: hash(['ddl', 2]), verification: 'passed',
    barrier: { state: 'open', epoch: hash('epoch'), inFlight: 0, writers: layout.writers },
    records: { items: hash('items'), receipts: hash('receipts') }, ledger: hash('ledger'),
    serving: { manifestSha256: pin.manifestSha256, launch: layout.launches[role], generations: { worker: 'new' } },
  };
  const checked: MigrationReceipt = { key: command.key, outcome: 'confirmed', before: observed, after: observed,
    retained: { records: observed.records, ledger: observed.ledger } };
  const journal = new PreservedMigrationJournal(db, new RecoveryState());
  const open = journal.open({ ...scope, databases: layout.databases, endpoints: layout.endpoints, review: digest, operationId });
  const intent = journal.append(open, { kind: 'issued', step: command.step, evidence: hash([command, checked.before]) });
  const done = journal.append(intent, { kind: 'confirmed', step: command.step, evidence: hash(checked) });
  const commit = (fail = false) => journal.append(done, { kind: 'selected', step: role === 'candidate' ? 'accepted' : 'returned',
    evidence: hash(checked) }, () => {
    publishPreservedPlacement(db, prior.placement!, prior.revision, plan, command, checked,
      input[role].receipt, original, confirmation, vi.fn());
    if (fail) throw Error('simulated SQLite write failure');
  });
  return { commit, pin, plan, original, confirmation, observed, prior, inspect: () => targets.inspect(scope),
    events: () => journal.read(operationId)!.events };
}

describe('publication after a qualified retained migration', () => {
  it.each(['candidate', 'recovery', 'incumbent'] as const)('publishes %s and the pending decision in the same commit', async role => {
    const f = await fixture(role);
    expect(() => f.commit(true)).toThrow('simulated SQLite');
    expect(f.inspect()).toEqual(f.prior);
    expect(f.events()).toHaveLength(2);
    f.commit();
    const after = f.inspect();
    expect(after.revision).toBe(f.prior.revision + 1);
    expect(after.nodes).toEqual(f.prior.nodes);
    expect(after.placement?.selected?.prepared).toBe(f.pin.prepared);
    expect(after.placement?.confirmation).toEqual(f.confirmation);
    expect(f.events().at(-1)?.kind).toBe('selected');
    expect(() => f.commit()).toThrow();
  });
  it('rejects drift in native identity and previous generations', async () => {
    const f = await fixture('recovery');
    f.original.observed.containers[0]!.id = hash('other');
    expect(() => f.commit()).toThrow('retained inventory');
    f.confirmation.apps[0]!.generation = f.plan.qualification.generations['worker']!;
    expect(() => f.commit()).toThrow('new application generations');
    expect(f.inspect()).toEqual(f.prior);
    expect(() => assertOwnerLaunch(f.plan, f.observed, null, f.confirmation.apps)).toThrow();
  });
  it('requires independent readback of earlier records after live writes', async () => {
    const { observed } = await fixture('candidate');
    const current = { ...observed, ledger: hash('new') };
    expect(() => sameAllocation(observed, current)).toThrow('unverified writes');
    sameAllocation(observed, { ...current, retained: { records: observed.records, ledger: observed.ledger } });
  });
  it('refuses to start a migration on a receiver without a data owner', async () => {
    const f = await fixture('candidate');
    await expect(receiveOwnerCall(undefined, { kind: 'layout', qualification: f.plan.qualification })).rejects.toThrow('No enrolled');
  });
});
