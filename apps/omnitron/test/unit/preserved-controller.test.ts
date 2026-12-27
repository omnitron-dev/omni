import 'reflect-metadata';
import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { digest } from '../../data/operations/recovery-observations.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState } from '../../src/daemon/recovery-state.js';
import { OperationJournal } from '../../src/execution/operation-journal.js';
import { provisionedInventory } from '../../src/project/node-stack-stop.js';
import { StackTargets } from '../../src/project/stack-targets.js';
import type { MigrationLayout, MigrationObservation, MigrationReceipt, PreservedMigrationOwner } from '../../src/project/preserved-migration.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import { assertPreservedMigrationQualification } from '../../src/project/preserved-qualification.js';
import { stableJson } from '../../src/shared/canonical-json.js';
import type { OwnerCall } from '../../src/project/preserved-owner.js';
import { PreservedMigrationRecipient } from '../../src/project/preserved-recipient.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { ProjectService } from '../../src/services/project.service.js';
import { recoveryQualificationDefinition } from '../../src/services/recovery-qualification.js';
import type { AuditService } from '../../src/services/audit.service.js';
import { matchesReviewedLaunch, readStackRelease } from '../../src/shared/release-reading.js';

const stores: DaemonStateStore[] = [];
let dir: string;
beforeEach(async () => {
  vi.resetAllMocks();
  dir = await mkdtemp(path.join(tmpdir(), 'preserved-controller-'));
});
afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose();
  await rm(dir, { recursive: true, force: true });
});

function database(name: string) {
  const store = new DaemonStateStore(createNullLogger(), path.join(dir, name + '-' + stores.length + '.sqlite'));
  stores.push(store);
  return store;
}

// Keep both RPC boundaries, real placement admission, distinct journals and the recipient.
// Only synthetic supervisor, source, fleet, QA and writer observations enter this fixture.
function setup(options: { noPipeline?: boolean; noOwner?: boolean; unconfirmed?: boolean;
  launch?: 'candidate' | 'recovery'; loseSettlement?: 'request' | 'reply' } = {}) {
  const { input, expected, verify, handler } = qualificationFixture();
  const { project, stack, nodeId, probeCommit, runId } = input;
  const scope = { project, stack };
  const store = database('controller');
  const targets = new StackTargets(store);
  const at = new Date().toISOString();
  const endpoint = { nodeId, host: 'receiver.example.invalid', port: 9700, pin: digest('fleet-registration') };
  const node = endpoint.host + ':' + endpoint.port;
  const registration = digest('registered');
  const incumbent = input.incumbent.receipt;
  const handle = project + '/deployed/worker';
  const apps = [{ name: 'worker', generation: 'worker-1', handle, pid: 100, health: 'healthy' as const }];
  targets.select(scope, 0, {
    registration, origin: endpoint, originCommit: null, from: endpoint, activated: false,
    selected: { ...endpoint, release: incumbent.release, prepared: incumbent.digest, manifestSha256: incumbent.manifestSha256 },
    sourceStop: { phase: 'stopped', id: 'initial', startedAt: at, completedAt: at, intentCommitted: true,
      nodes: [{ node, outcome: 'stopped', operationId: 'first', observedAt: at, definition: digest('original'),
        execution: { ...scope, revision: 0 } }] },
    receipt: { ...scope, generation: 1, stopId: 'initial', release: incumbent.release, digest: input.selection,
      fromNodeId: nodeId, toNodeId: nodeId },
  }, vi.fn());
  targets.remember(scope, [{ host: endpoint.host, port: endpoint.port, nodeId, applications: true }]);
  if (!options.unconfirmed) targets.activated(scope, input.selection, {
    id: incumbent.release, manifestSha256: incumbent.manifestSha256, nodeId, node, apps, confirmedAt: at, observedAt: at,
  });
  const before = targets.inspect(scope);
  const containers = [{ name: 'store', id: digest('container') }];
  const layout: MigrationLayout = {
    infrastructure: digest('infrastructure'),
    owner: digest('execution-owner'), inventory: provisionedInventory(containers)!, dataIdentity: digest('data'),
    databases: ['catalog'], endpoints: [JSON.stringify(['db.example.invalid:5432', 'catalog'])],
    writers: ['worker', 'scheduler'], applications: ['worker'], restoreProof: digest('restore'),
    launches: { incumbent: digest('previous'), candidate: digest('new'), recovery: digest('safe') },
    schemas: [0, 1, 2].map(i => ({ applied: expected.addedMigrations.slice(0, i),
      history: digest('history-' + i), physical: digest('physical-' + i) })),
  };
  const state: MigrationObservation = {
    owner: layout.owner, infrastructure: layout.infrastructure, inventory: layout.inventory, dataIdentity: layout.dataIdentity,
    history: layout.schemas[0]!.history, physical: layout.schemas[0]!.physical, verification: 'passed',
    barrier: { state: 'open', writers: layout.writers, inFlight: 0, epoch: digest('initial') },
    records: { items: digest('items'), receipts: digest('receipts') }, ledger: digest('replay'),
    serving: { manifestSha256: incumbent.manifestSha256, launch: layout.launches.incumbent, generations: { worker: 'worker-1' } },
  };
  const outcomes = new Map<string, MigrationReceipt>();
  const issue = vi.fn<PreservedMigrationOwner['issue']>(async (_context, command, current) => {
    const { key, step, target } = command;
    const receipt: MigrationReceipt = { key, outcome: 'confirmed', before: current, after: state,
      retained: { records: current.records, ledger: current.ledger } };
    if (!options.launch) {
      if (step !== 'fence') throw Error('Unexpected mutation');
      receipt.outcome = 'refused';
    } else if (step === 'fence' || step === 'refence') {
      state.serving = null;
      state.barrier = { ...state.barrier, state: 'closed', epoch: digest(key) };
      receipt.checkpoint = { epoch: state.barrier.epoch, point: digest('checkpoint-' + key), restoreProof: layout.restoreProof };
    } else if (step === 'migrate') {
      state.history = layout.schemas.at(-1)!.history;
      state.physical = layout.schemas.at(-1)!.physical;
    } else if (step === 'open-candidate' || step === 'open-recovery') {
      state.serving = { launch: layout.launches[target], manifestSha256: expected[target].manifestSha256,
        generations: { worker: 'worker-' + target } };
      state.barrier = { ...state.barrier, state: 'open', epoch: digest(key) };
    } else if (step === 'check-candidate' || step === 'check-recovery') {
      const failed = target === 'candidate' && options.launch === 'recovery';
      if (failed) receipt.outcome = 'refused';
      receipt.samples = [10_000, 15_000, 20_000].map(at => ({
        at, generations: state.serving!.generations, unhealthy: failed ? ['worker'] : [],
      }));
    } else throw Error('Unexpected migration step');
    outcomes.set(key, structuredClone(receipt));
  });
  const status = vi.fn<PreservedMigrationOwner['status']>(async (_ctx, command) => outcomes.get(command.key));
  const driver: PreservedMigrationOwner = { layout: async () => layout, observe: async () => state, issue, status };
  const enrolled: ProjectService = Object.create(ProjectService.prototype);
  const remote = new ProjectRpcService(enrolled);
  const authorize = vi.fn(async (_call: OwnerCall) => {});
  const execution = { project, stack: 'deployed', revision: 4 };
  const recipientStore = database('recipient');
  if (!options.noOwner) enrolled.setPreservedMigrationOwner({
    authorize, receiver: new PreservedMigrationRecipient(recipientStore, driver, vi.fn(async () => {})),
    retainedStop: async (_context, command) => ({
      infrastructure: digest('infrastructure'),
      stop: { id: command.operationId, deploymentReview: command.review, phase: 'stopped', startedAt: at, completedAt: at,
        keepInfrastructure: true, intentCommitted: true, nodes: [
          { node, nodeId, outcome: 'stopped', definition: digest('definition'), observedAt: at, operationId: randomUUID(),
            retainedInventory: layout.inventory, execution },
        ] },
      observed: { ...scope, definition: digest('definition'), containers, protocol: 1, applications: true,
        keepInfrastructure: true, execution: { ...execution, phase: 'stopped',
          apps: apps.map(({ handle, generation }) => ({ name: handle, generation })) } },
    }),
  });
  const open = (source: typeof input.incumbent) => ({
    ...source, admitted: { ...source.admitted, ownerFingerprint: layout.owner },
    target: { ...endpoint }, opened: { ...source.opened, verifyTree: vi.fn(async () => {}) },
  });
  const previous = open(input.incumbent), next = open(input.candidate), recovery = open(input.recovery);
  const controller: ProjectService = Object.create(ProjectService.prototype);
  const supervisor = { phase: 'running', containers, apps: apps.map(({ handle: name, generation }) => ({ name, generation })) };
  const config = { apps: [{ name: 'worker', bootstrap: 'worker.js' }] };
  const stackConfig = { type: 'remote', apps: ['worker'], nodes: [{ ...endpoint, role: 'app' }] };
  const reported = { drift: false };
  const claims = () => [store, recipientStore].map(db =>
    new OperationJournal(db, new RecoveryState()).pending().map(({ id }) => id));
  const lastEvent = (db: DaemonStateStore, id: string) =>
    new PreservedMigrationJournal(db, new RecoveryState()).read(id)?.events.at(-1);
  const ownerRequests: OwnerCall[] = [];
  const beforeSettle = vi.fn((id: string) => ({
    claims: claims(), placement: targets.inspect(scope), controller: lastEvent(store, id), recipient: lastEvent(recipientStore, id),
  }));
  Object.assign(controller, {
    daemonStateStore: store, startsInFlight: new Map(), stopsInFlight: new Map(),
    stackStates: new Map(), orchestrator: { list: () => [] }, infraManager: { getInstance: () => undefined },
    slaveConnector: { getConnections: () => [{ ...endpoint, status: 'connected' }] },
    getLoadedConfig: () => config, ensureConfig: async () => config, placementConfiguration: () => config,
    resolveStack: () => stackConfig, infrastructurePolicy: () => null,
    registry: { resolveStack: ({ project, stack }: typeof scope) => ({ project, stack }) },
    registeredRemoteScope: () => ({ registration: { path: input.registeredRoot }, fingerprint: registration }),
    selectedReturnSource: async () => previous,
    replacementSource: async (_scope: unknown, release: string) => {
      if (release === next.receipt.release) return next;
      if (release === recovery.receipt.release) return recovery;
      throw Error('Unknown release');
    },
    observeSelectedOwner: async () => supervisor,
    callStackTarget: async (_scope: unknown, _target: unknown, service: string, method: string, call: OwnerCall) => {
      if (service === 'OmnitronInfra' && method === 'getState') return { services: {} };
      if (service === 'OmnitronDaemon' && method === 'getHealth')
        return { apps: { [handle]: { generation: state.serving?.generations['worker'], status: 'healthy', checks: [] } } };
      if (service === 'OmnitronDaemon' && method === 'status') {
        const live = [expected.incumbent, expected.candidate, expected.recovery]
          .find(release => release.manifestSha256 === state.serving?.manifestSha256);
        if (!live) return { apps: [] };
        const generation = state.serving!.generations['worker'];
        return { apps: [{ name: handle, generation, status: 'online', pid: 200, instances: 1, cpu: 0, memory: 0, restarts: 0, uptime: 30_000,
          release: { state: 'confirmed', basis: 'verified-launch', releaseId: live.id, manifestSha256: live.manifestSha256,
            artifactSha256: live.artifacts['worker'], launchId: generation, observedAt: at } }] };
      }
      if (service === 'OmnitronProject' && method === 'inspectNodeStackStop')
        return { ...scope, protocol: 1, applications: true, definition: digest('definition'), containers,
          execution: { ...execution, phase: 'running', revision: 5, apps: [
            { name: handle, generation: reported.drift ? 'other' : state.serving?.generations['worker'] },
          ] } };
      if (service !== 'OmnitronProject' || method !== 'receivePreservedMigration') throw Error('Unexpected RPC');
      ownerRequests.push(structuredClone(call));
      const first = call.kind === 'settle' && !beforeSettle.mock.calls.length;
      if (call.kind === 'settle') beforeSettle(call.settlement.operationId);
      if (first && options.loseSettlement === 'request') throw Error('Settlement request lost');
      const answer = await remote.receivePreservedMigration(structuredClone(call));
      if (first && options.loseSettlement === 'reply') throw Error('Settlement reply lost');
      return structuredClone(answer);
    },
  });
  controller.setReleaseRecipientResolver(() => ({ ...endpoint, fingerprint: input.sshFingerprint, managementIdentity: 'enrolled' }));
  if (!options.noPipeline) controller.setRecoveryQualificationProvider({
    inspectRecoveryQualification: verify,
    recoveryQualificationDefinition: (spec, qa) => recoveryQualificationDefinition(spec, qa, {
      getNode: id => ({ id, name: id, host: id + '.example.invalid', isLocal: false, sshPort: 22, sshUser: 'operator',
        sshAuthMethod: 'key', createdAt: at, updatedAt: at, tags: [], status: null, daemonPort: 9700, runtime: 'node' }),
      nodeToSshTarget: async target => ({ host: target.host, username: target.sshUser, port: target.sshPort,
        expectedHostFingerprint: target.id === qa ? 'SHA256:' + 'B'.repeat(43) : input.sshFingerprint }),
    }),
  });
  const audit = vi.fn<AuditService['record']>(async () => {});
  const rpc = new ProjectRpcService(controller, { record: audit } as unknown as AuditService);
  const base = { ...scope, release: next.receipt.release, recoveryRelease: recovery.receipt.release, probeCommit };
  const plan = { ...base, qaNodeId: 'qa' };
  const review = { ...base, runId };
  const lookup = { ...scope, operationId: randomUUID() };
  const apply = async () => ({ ...review, ...lookup, review: (await rpc.reviewPreservedMigration(review)).digest });
  return { rpc, controller, plan, review, lookup, apply, audit, verify, issue, status, authorize, handler,
    claims, ownerRequests, beforeSettle, recipientEvent: () => lastEvent(recipientStore, lookup.operationId),
    before, targets, scope, endpoint, expected, next, previous, recovery, supervisor, state, layout, reported };
}

describe('registered preserved migration RPC', () => {
  it('exposes administration only to admins and owner dispatch only to a service role', () => {
    const roles = (method: string) => Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, method);
    for (const method of ['planPreservedMigration', 'preservedMigrationEnrollment', 'reviewPreservedMigration',
      'applyPreservedMigration', 'preservedMigrationStatus'])
      expect(roles(method)).toEqual({ roles: ['admin'] });
    expect(roles('receivePreservedMigration')).toEqual({ roles: ['service_role'] });
  });

  it('exports only unprivileged qualification pins before a data owner is installed', async () => {
    const f = setup({ noOwner: true });
    const request = { ...f.review, approval: Buffer.from(f.handler.approval).toString(), approvalSha256: f.handler.approvalSha256 };
    const enrollment = await f.rpc.preservedMigrationEnrollment(request);
    const pin = ({ receipt }: typeof f.previous) => ({
      id: receipt.release, manifestSha256: receipt.manifestSha256, prepared: receipt.digest,
    });
    const qualification = {
      ...f.scope, nodeId: f.endpoint.nodeId, sshFingerprint: f.previous.receipt.sshFingerprint,
      revision: f.before.revision, selection: digest('placement'), generations: { worker: 'worker-1' },
      incumbent: pin(f.previous), candidate: pin(f.next), recovery: pin(f.recovery),
      runId: request.runId, probeCommit: request.probeCommit, approvalSha256: request.approvalSha256,
      proofDigest: digest('proof'), inputDigest: digest(stableJson(f.expected)),
      addedMigrations: f.expected.addedMigrations, recordSets: f.expected.probe.recordSets, replayRecordSet: 'receipts',
    };
    expect(enrollment).toStrictEqual({ kind: 'preserved-migration-enrollment', deploymentAuthorized: false,
      owner: f.layout.owner, qualification, digest: digest(stableJson(qualification)) });
    expect(() => assertPreservedMigrationQualification(enrollment.qualification)).toThrow('fresh controller qualification');
    expect(f.verify).toHaveBeenCalledWith(request.runId, f.expected);
    expect(f.ownerRequests).toEqual([]);
    expect(f.claims()).toEqual([[], []]);
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.targets.inspect(f.scope)).toEqual(f.before);
  });

  it('refuses enrollment after an authority change or a missing rehearsal and never treats its digest as a review', async () => {
    const f = setup();
    f.verify.mockRejectedValueOnce(Error('QA run withdrawn'));
    await expect(f.rpc.preservedMigrationEnrollment(f.review)).rejects.toThrow('withdrawn');
    const { digest: enrollment } = await f.rpc.preservedMigrationEnrollment(f.review);
    expect(f.ownerRequests).toEqual([]);
    await expect(f.rpc.applyPreservedMigration({ ...f.review, ...f.lookup, review: enrollment })).rejects.toThrow('review changed');
    f.verify.mockImplementationOnce(async () => {
      f.targets.remember(f.scope, f.before.nodes);
      return digest('proof');
    });
    await expect(f.rpc.preservedMigrationEnrollment(f.review)).rejects.toThrow('placement changed');
    expect(f.claims()).toEqual([[], []]);
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('plans and reviews a registered isolated rehearsal without a reservation or a writer command', async () => {
    const f = setup();
    const graph = await f.rpc.planPreservedMigration(f.plan);
    expect(graph.steps).toMatchObject([{ name: 'qualify-recovery', nodeId: 'qa', retries: 0 }]);
    expect(f.verify).not.toHaveBeenCalled();
    const preview = await f.rpc.reviewPreservedMigration(f.review);
    expect(f.verify).toHaveBeenCalledWith(f.review.runId, f.expected);
    expect(preview).toMatchObject({ ...f.review, inventory: f.layout.inventory, writers: f.layout.writers,
      addedMigrations: f.expected.addedMigrations, replayRecordSet: 'receipts', proofDigest: digest('proof') });
    expect(preview.schemas).toEqual(f.layout.schemas.map(s => ({ ...s, repairs: s.repairs ?? [] })));
    expect(preview.generations).toEqual({ worker: 'worker-1' });
    expect(preview.launches).toEqual(f.layout.launches);
    expect(preview.databases).toEqual(f.layout.databases);
    expect(preview).not.toHaveProperty('endpoints');
    expect(f.authorize.mock.calls.map(([call]) => call.kind)).toEqual(['layout', 'observe']);
    expect(await f.rpc.preservedMigrationStatus(f.lookup)).toBeNull();
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.targets.inspect(f.scope)).toEqual(f.before);
  });

  it('refuses missing capabilities, unconfirmed enrollment and changes to the original owner', async () => {
    const unsupported = setup({ noPipeline: true });
    await expect(unsupported.rpc.planPreservedMigration(unsupported.plan)).rejects.toThrow('qualification');
    const missing = setup({ noOwner: true });
    await expect(missing.rpc.reviewPreservedMigration(missing.review)).rejects.toThrow('No enrolled');
    const first = setup({ unconfirmed: true });
    await expect(first.rpc.reviewPreservedMigration(first.review)).rejects.toThrow('confirmed');
    const f = setup();
    f.recovery.admitted.ownerFingerprint = digest('old-owner');
    await expect(f.rpc.reviewPreservedMigration(f.review)).rejects.toThrow('same execution owner');
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('rejects a stale recipient pin or a change in the serving generation between review and apply', async () => {
    const f = setup(), request = await f.apply();
    f.state.serving!.generations['worker'] = 'changed';
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('incumbent generation changed');
    f.state.serving!.generations['worker'] = 'worker-1';
    f.supervisor.apps[0]!.generation = 'other';
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('generations changed');
    f.endpoint.pin = digest('different-enrollment');
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('registration');
    expect(await f.rpc.preservedMigrationStatus(f.lookup)).toBeNull();
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('invalidates a review on placement revision drift even if the same release remains selected', async () => {
    const f = setup(), request = await f.apply();
    f.targets.remember(f.scope, f.before.nodes);
    expect(f.targets.inspect(f.scope).placement).toEqual(f.before.placement);
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('review changed');
    expect(await f.rpc.preservedMigrationStatus(f.lookup)).toBeNull();
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('forwards exact approval bytes, strips them from the preview and binds their digest', async () => {
    const f = setup();
    const request = { ...f.review, approval: Buffer.from(f.handler.approval).toString(), approvalSha256: f.handler.approvalSha256 };
    const preview = await f.rpc.reviewPreservedMigration(request);
    expect(preview).not.toHaveProperty('approval');
    expect(preview.approvalSha256).toBe(request.approvalSha256);
    await expect(f.rpc.reviewPreservedMigration({ ...request, approval: request.approval + '\n' })).rejects.toThrow('approval bytes');
    await expect(f.rpc.applyPreservedMigration({ ...f.review, ...f.lookup, review: preview.digest })).rejects.toThrow('review changed');
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('rechecks the native approval, file contents and exact digest before reserving a writer command', async () => {
    const f = setup(), request = await f.apply();
    f.verify.mockRejectedValueOnce(Error('QA run withdrawn'));
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('withdrawn');
    await expect(f.rpc.applyPreservedMigration({ ...request, review: digest('different') })).rejects.toThrow('review changed');
    f.recovery.opened.verifyTree.mockRejectedValueOnce(Error('recovery source changed'));
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('source changed');
    expect(f.previous.opened.verifyTree).toHaveBeenCalled();
    expect(f.next.opened.verifyTree).toHaveBeenCalled();
    expect(await f.rpc.preservedMigrationStatus(f.lookup)).toBeNull();
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('blocks a missing or unavailable required audit before the first owner mutation', async () => {
    const f = setup(), request = await f.apply();
    await expect(new ProjectRpcService(f.controller).applyPreservedMigration(request)).rejects.toThrow('Audit storage');
    f.audit.mockRejectedValueOnce(Error('audit unavailable'));
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('audit unavailable');
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'migration.preserve.requested' }), true);
    expect(f.issue).not.toHaveBeenCalled();
    expect(await f.rpc.preservedMigrationStatus(f.lookup)).toBeNull();
  });

  it('settles an uncertain fence through the original operation and never repeats it', async () => {
    const f = setup(), request = await f.apply();
    f.status.mockResolvedValueOnce(undefined);
    await expect(f.rpc.applyPreservedMigration(request)).resolves.toMatchObject({ step: 'fence', state: 'held' });
    const held = await f.rpc.preservedMigrationStatus(f.lookup);
    expect(held?.events).toMatchObject([{ kind: 'issued', step: 'fence' }]);
    expect(Object.keys(held!).sort()).toEqual(['events', 'operationId', 'review', 'revision']);
    expect(await f.rpc.preservedMigrationStatus({ ...f.lookup, stack: 'other' })).toBeNull();
    await expect(f.rpc.applyPreservedMigration({ ...request, operationId: randomUUID() })).rejects.toThrow('unconfirmed');
    await expect(f.rpc.applyPreservedMigration(request)).resolves.toMatchObject({ step: 'fence', state: 'cancelled' });
    expect(f.issue).toHaveBeenCalledTimes(1);
    expect(f.targets.inspect(f.scope)).toEqual(f.before);
  });

  it('persists the unchanged outcome before sending the audit acknowledgement and refuses a replay', async () => {
    const f = setup(), request = await f.apply();
    f.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('observation audit lost'));
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('observation audit lost');
    expect(f.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'migration.preserve.observed' }), true);
    expect((await f.rpc.preservedMigrationStatus(f.lookup))?.events).toMatchObject([
      { kind: 'issued', step: 'fence' }, { kind: 'refused', step: 'fence' }, { kind: 'finished', step: 'cancelled' },
    ]);
    await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('complete');
    expect(f.issue).toHaveBeenCalledTimes(1);
    expect(f.targets.inspect(f.scope)).toEqual(f.before);
  });

  it.each(['candidate', 'recovery'] as const)('publishes the measured %s generation and reads it through stack status', async launch => {
    const f = setup({ launch }), request = await f.apply();
    const release = f.expected[launch];
    const disposition = launch === 'candidate' ? 'accepted' : 'returned';
    if (launch === 'recovery') {
      // A contradictory final supervisor read leaves A selected. Settle only the
      // original journal after it agrees, without repeating any owner command.
      f.reported.drift = true;
      await expect(f.rpc.applyPreservedMigration(request)).rejects.toThrow('confirmed the live launch');
      expect(f.targets.inspect(f.scope)).toEqual(f.before);
      const unresolved = await f.rpc.preservedMigrationStatus(f.lookup);
      expect(unresolved?.events.at(-1)).toMatchObject({ kind: 'confirmed', step: 'check-recovery' });
      f.reported.drift = false;
    }
    await expect(f.rpc.applyPreservedMigration(request)).resolves.toMatchObject({
      operationId: f.lookup.operationId, state: disposition, step: 'check-' + launch, release: release.id,
    });
    expect(f.issue.mock.calls.map(([, command]) => command.step)).toEqual([
      'fence', 'migrate', 'open-candidate', 'check-candidate',
      ...(launch === 'recovery' ? ['refence', 'open-recovery', 'check-recovery'] : []),
    ]);
    const row = await f.rpc.preservedMigrationStatus(f.lookup);
    expect(row?.events.at(-1)).toMatchObject({ step: disposition, kind: 'finished' });
    const current = f.targets.inspect(f.scope);
    expect(current.revision).toBe(f.before.revision + 1);
    expect(current.nodes).toEqual(f.before.nodes);
    expect(current.placement?.selected).toMatchObject({ release: release.id, manifestSha256: release.manifestSha256 });
    expect(current.placement?.receipt.preservation).toMatchObject({ inventory: f.layout.inventory, owner: f.layout.owner });
    const stack = await f.rpc.getStack(f.scope);
    expect(stack.launchConfirmation).toEqual(current.placement?.confirmation);
    expect(stack.selectedRelease).toEqual({ id: release.id, manifestSha256: release.manifestSha256 });
    expect(matchesReviewedLaunch(stack, f.endpoint.nodeId)).toBe(true);
    expect(readStackRelease(stack)).toMatchObject({ runningRelease: 'confirmed',
      releaseEvidence: { verified: 1, releases: [{ releaseId: release.id, manifestSha256: release.manifestSha256 }] } });
  });

  it.each([
    ['request', 'candidate', 'accepted'],
    ['reply', 'recovery', 'returned'],
  ] as const)('recovers a lost settlement %s by settling the same selection without repeating effects', async (loss, launch, step) => {
    const f = setup({ launch, loseSettlement: loss }), request = await f.apply();
    const { operationId, review } = request;
    const check = 'check-' + launch;
    const release = f.expected[launch].id;
    await expect(f.rpc.applyPreservedMigration(request)).resolves.toMatchObject({ operationId, review, state: 'held', step: check });
    const held = await f.rpc.preservedMigrationStatus(f.lookup);
    const selected = held!.events.at(-1)!;
    expect(selected).toMatchObject({ kind: 'selected', step });
    const placement = f.targets.inspect(f.scope);
    expect(placement.placement?.selected?.release).toBe(release);
    expect(placement.revision).toBe(f.before.revision + 1);
    // Observe both independently persisted claims between the placement CAS and delivery.
    expect(f.beforeSettle).toHaveReturnedTimes(1);
    expect(f.beforeSettle.mock.results[0]!.value).toEqual({
      claims: [[operationId], [operationId]], placement, controller: selected,
      recipient: { kind: 'confirmed', step: check, evidence: selected.evidence },
    });
    const finished = { kind: 'finished', step, evidence: selected.evidence };
    expect(f.claims()).toEqual([[operationId], loss === 'request' ? [operationId] : []]);
    expect(f.recipientEvent()).toEqual(loss === 'request' ? { kind: 'confirmed', step: check, evidence: selected.evidence } : finished);
    const settlement = { kind: 'settle', settlement: { ...f.lookup, review, step, evidence: selected.evidence } };
    expect(f.ownerRequests.at(-1)).toEqual(settlement);
    const issued = f.issue.mock.calls.length;
    const boundary = f.ownerRequests.length;
    await expect(f.rpc.applyPreservedMigration({ ...request, runId: randomUUID() })).rejects.toThrow('original request');
    expect(f.ownerRequests).toHaveLength(boundary);
    await expect(f.rpc.applyPreservedMigration(request)).resolves.toMatchObject({ operationId, review, state: step, step: check, release });
    expect(f.ownerRequests.slice(boundary)).toEqual([settlement]);
    expect(f.issue).toHaveBeenCalledTimes(issued);
    expect(f.targets.inspect(f.scope)).toEqual(placement);
    expect((await f.rpc.preservedMigrationStatus(f.lookup))?.events).toEqual([...held!.events, finished]);
    expect(f.recipientEvent()).toEqual(finished);
    expect(f.claims()).toEqual([[], []]);
  });
});
