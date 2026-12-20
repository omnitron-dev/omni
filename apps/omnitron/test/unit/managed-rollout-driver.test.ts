import { createHash } from 'node:crypto';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { DomainError } from '@omnitron-dev/titan/errors';
import { serializer } from '@omnitron-dev/titan/netron';
import { describe, expect, it, vi } from 'vitest';
import { commandFailure } from '../../src/execution/command-failure.js';
import { kernelStageFailure, stageCatalogRuntime } from '../../src/services/kernel-distribution.js';
import * as kernelCatalog from '../../src/services/kernel-catalog.js';
import * as kernelDistribution from '../../src/services/kernel-distribution.js';
import { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { backendHandoffAdmissionForApply } from '../../src/daemon/backend-handoff-types.js';
import { assertKernelHandoffFence } from '../../src/daemon/backend-upgrade.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { residentApplicationRuntime } from '../../src/daemon/resident-application-runtime.js';
import { activateManagedTarget, planManagedRollout, reconcileManagedTarget, observeSupersedingRuntime, managedControlClients,
  managedKernelInvocation, type managedOwnerLifetime,
  type ManagedHostEvidence, type ManagedHostRequest, type ManagedRolloutObservation } from '../../src/services/managed-rollout.js';

it('binds both native observations to identical fingerprint bytes, including the owner birth', () => {
  const { source } = managedKernelInvocation({ operation: 'inspect' });
  const wire = source.slice(source.indexOf('const residentApplicationRuntime='), source.indexOf('const executionInventory='));
  const remote: { runtime: typeof residentApplicationRuntime; guard: typeof managedOwnerLifetime } =
    runInNewContext(wire + '\n({runtime:residentApplicationRuntime,guard:managedOwnerLifetime})');
  const target = { platform: 'linux', arch: 'x64', node: 'v24', abi: '137', executableSha256: '1'.repeat(64), libc: '2.39' };
  const read = vi.fn(() => ({ state: 'alive' as const, identity: 'boot:473922' }));
  const lifetime = remote.guard(42, read);
  const owner = { id: 'real-owner', pid: 42 };
  const args = ['/a', '/b', 'a'.repeat(40)] as const;
  const local = residentApplicationRuntime(...args, target, owner, 9, 'boot:473922');
  const reversed = Object.fromEntries(Object.entries(target).reverse()) as typeof target;
  const evidence = remote.runtime(...args, reversed, owner, 9, lifetime());
  expect(JSON.stringify(evidence)).toBe(JSON.stringify({ root: '/a', executable: '/b', commit: args[2], target,
    execution: { mode: 'resident', protocol: 1, ownerId: owner.id, pid: 42, epoch: 9, lifetime: 'boot:473922' } }));
  expect(stackDefinitionFingerprint(evidence)).toBe(stackDefinitionFingerprint(local));
  expect(read.mock.calls).toEqual([[42], [42]]);
  read.mockReturnValue({ state: 'alive', identity: 'boot:473923' });
  expect(lifetime).toThrow(/lifetime changed/);
  for (const state of ['unknown', 'dead'] as const) {
    expect(() => remote.guard(42, () => ({ state }))).toThrow(/unavailable/);
    let observed = false;
    const recheck = remote.guard(42, () => {
      if (observed) return { state };
      observed = true;
      return read();
    });
    expect(recheck).toThrow(/lifetime changed/);
  }
});

it.each(['inspect', 'observe', 'plan', 'switch'] as const)(
  'bounds the backend and both owner handshakes during %s without retrying the operation',
  async operation => {
    const daemon = vi.fn<typeof import('../../src/daemon/daemon-client.js').createDaemonClient>();
    const owner = vi.fn<Parameters<typeof managedControlClients>[3]>();
    // The guardian loads this function without the controller's module scope.
    const connect: typeof managedControlClients = runInNewContext('(' + managedControlClients.toString() + ')');
    const { openOwner } = connect(operation, '/run/owner.sock', daemon, owner);
    expect(owner).not.toHaveBeenCalled();
    await openOwner();
    const error = new Error('owner unavailable');
    owner.mockRejectedValueOnce(error);
    await expect(openOwner()).rejects.toBe(error);
    const budget = operation === 'inspect' ? 30_000 : undefined;
    expect(daemon.mock.calls).toEqual([[undefined, undefined, budget]]);
    expect(owner.mock.calls).toEqual(Array(2).fill(['/run/owner.sock', 'OmnitronExecution', undefined, budget]));
  }
);

const previous = 'a'.repeat(64), candidate = 'b'.repeat(64), commit = 'c'.repeat(40);
const plan: ManagedRolloutObservation = { previous, candidate, commit, ownerId: 'owner', ownerPid: 81,
  backendPid: 103, appsDigest: 'd'.repeat(64), selectionRevision: 5, admission: {
    backend: { pid: 103, controller: { ownerId: 'owner', controllerId: 'backend', epoch: 1 } },
    configuration: { sha256: 'e'.repeat(64), registryDigest: 'f'.repeat(64) }, backups: [],
  } };

function fixture() {
  const initial: ManagedHostEvidence = {
    ...plan, qualified: candidate, current: previous, priorSelection: null, unhealthy: [],
    bundle: { root: '/instance/runtime', version: '1', commit: '0'.repeat(40) },
  };
  let current = structuredClone(initial);
  const set = (patch: Partial<ManagedHostEvidence>) => { current = { ...current, ...patch }; };
  const dispatch = vi.fn(async (request: ManagedHostRequest) => {
    if (request.operation === 'switch') {
      expect(request.revision).toBe(current.selectionRevision);
      expect(request.pid).toBe(current.backendPid);
      expect(request.from).toBe(current.current);
      set({ current: request.to, backendPid: current.backendPid + 1, priorSelection: current.current, unhealthy: [],
        bundle: { ...current.bundle, commit: request.to === candidate ? commit : initial.bundle.commit },
        selectionRevision: current.selectionRevision + 1 });
    }
    return structuredClone(current);
  });
  return { dispatch, set };
}

describe('fenced resident kernel transitions', () => {
  const replacement = 'e'.repeat(40), artifact = 'f'.repeat(64);
  const succeeding = (): ManagedHostEvidence => ({
    current: artifact, priorSelection: candidate, selectionRevision: 9, ownerId: 'replacement', ownerPid: 201,
    backendPid: 203, guardian: { pid: 202, artifact }, appsDigest: '8'.repeat(64), unhealthy: [],
    admission: { ...plan.admission, backend: { pid: 203, controller: { ownerId: 'replacement', controllerId: 'new', epoch: 2 } } },
    bundle: { root: '/instance/runtime', commit: replacement, version: '2',
      managed: { platform: 'linux', arch: 'x64', nodeVersion: 'v22.23.4', backendArtifact: artifact,
        backendPid: 203, ownerArtifact: artifact, ownerId: 'replacement', ownerPid: 201 },
      applicationRuntime: { root: '/instance/runtime', executable: '/instance/runtime/node', commit: replacement,
        execution: { mode: 'resident', protocol: 1, ownerId: 'replacement', pid: 201, epoch: 2 } } },
  });

  it('proves a later settled installation without attributing the lost handoff or dispatching a switch', async () => {
    const run = vi.fn(async (_request: ManagedHostRequest) => succeeding());
    await expect(reconcileManagedTarget(run, plan)).rejects.toThrow(/owner or application/);
    run.mockClear();
    expect(await observeSupersedingRuntime(run, plan, replacement)).toMatchObject({
      artifact, commit: replacement, selectionRevision: 9, ownerId: 'replacement', ownerPid: 201, guardianPid: 202, backendPid: 203,
    });
    expect(run.mock.calls).toEqual([[{ operation: 'observe' }], [{ operation: 'observe' }]]);
  });

  it('can prove two independent selections only with two matching observations of both native slots', async () => {
    const selectionRevision = plan.selectionRevision + 2;
    const priorSelection = '6'.repeat(64);
    const report = { ...succeeding(), selectionRevision, priorSelection };
    const run = vi.fn(async (_request: ManagedHostRequest) => report);
    await expect(observeSupersedingRuntime(run, plan, replacement)).resolves.toMatchObject({
      selectionRevision, artifact, interveningArtifact: priorSelection,
    });
    expect(run.mock.calls).toEqual([[{ operation: 'observe' }], [{ operation: 'observe' }]]);
    for (const prior of [candidate, previous, artifact, null, 'malformed']) {
      await expect(observeSupersedingRuntime(async () => ({ ...report, priorSelection: prior }), plan, replacement)).rejects.toThrow(/selection revisions/);
    }
    await expect(observeSupersedingRuntime(async () => ({ ...report, selectionRevision: selectionRevision - 1 }), plan, replacement))
      .rejects.toThrow(/selection revisions/);
    run.mockResolvedValueOnce(report).mockResolvedValueOnce({ ...report, priorSelection: '7'.repeat(64) });
    await expect(observeSupersedingRuntime(run, plan, replacement)).rejects.toThrow(/changed during/);
  });

  it('keeps the original fence for ambiguous, mixed, unready or changing evidence', async () => {
    for (const patch of [
      (r: ManagedHostEvidence) => { r.selectionRevision = plan.selectionRevision + 2; },
      (r: ManagedHostEvidence) => { r.current = candidate; },
      (r: ManagedHostEvidence) => { r.bundle.commit = commit; },
      (r: ManagedHostEvidence) => { r.ownerId = plan.ownerId; },
      (r: ManagedHostEvidence) => { r.unhealthy = ['worker']; },
      (r: ManagedHostEvidence) => { r.bundle.managed!.ownerArtifact = previous; },
      (r: ManagedHostEvidence) => { r.guardian!.artifact = candidate; },
      (r: ManagedHostEvidence) => { r.admission.backend.controller.epoch++; },
      (r: ManagedHostEvidence) => { r.bundle.applicationRuntime!.execution!.pid++; },
      (r: ManagedHostEvidence) => { r.appsDigest = '9'.repeat(64); },
    ]) {
      const changed = succeeding();
      patch(changed);
      const run = vi.fn(async (_request: ManagedHostRequest) => changed).mockResolvedValueOnce(succeeding());
      await expect(observeSupersedingRuntime(run, plan, replacement)).rejects.toThrow();
      expect(run.mock.calls.every(([request]) => request.operation === 'observe')).toBe(true);
    }
    const run = vi.fn(async () => succeeding());
    await expect(observeSupersedingRuntime(run, plan, commit)).rejects.toThrow();
    await expect(observeSupersedingRuntime(run, plan, 'main')).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it('reads the native CLI failure envelope after process warnings and omits eval source when a child gives no reason', () => {
    const stderr = '(node:123) Warning: experimental\n' + JSON.stringify({ ok: false, error: 'Wait for the recovery certificate' });
    expect(commandFailure(stderr, 'exit 1')).toBe('Wait for the recovery certificate');
    expect(commandFailure(JSON.stringify({ ok: false, error: 'Command failed: node -e private-data' }), 'exit 1')).toBe('exit 1');
    expect(commandFailure('file:///node/[eval1]:16\nthrow Error(secret)\n  ^', 'SIGTERM')).toBe('SIGTERM');
    expect(commandFailure('', 'ETIMEDOUT')).toBe('ETIMEDOUT');
  });

  it('plans only a full source SHA and dispatches a native compare-and-switch exactly once', async () => {
    const { dispatch } = fixture();
    await expect(planManagedRollout(dispatch, '../source')).rejects.toThrow(/full lowercase/);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await planManagedRollout(dispatch, commit)).toEqual(plan);
    await activateManagedTarget(dispatch, plan);
    await activateManagedTarget(dispatch, plan);
    expect(await reconcileManagedTarget(dispatch, plan)).toBe('candidate');
    expect(dispatch.mock.calls.filter(([r]) => r.operation === 'switch')).toHaveLength(1);
  });

  it('checks the native fence before accepting digest IDs or a selection revision', () => {
    const valid = { current: previous, candidate, selectionRevision: 5, backendPid: 103, ownerId: 'owner', ownerPid: 81, appsDigest: plan.appsDigest, admission: plan.admission };
    expect(() => assertKernelHandoffFence(valid)).not.toThrow();
    for (const change of [{ candidate: '../runtime' }, { candidate: previous }, { current: 'main' },
      { selectionRevision: 0 }, { appsDigest: 'bad' }, { ownerPid: -2 }, { backendPid: NaN }]) {
      expect(() => assertKernelHandoffFence({ ...valid, ...change })).toThrow('Invalid managed kernel handoff fence');
    }
  });

  it('never switches an already-current runtime whose build or native selection no longer matches', async () => {
    const { dispatch, set } = fixture();
    const current = { ...plan, previous: candidate };
    set({ current: candidate, bundle: { root: '/instance/runtime', version: '1', commit } });
    expect(await reconcileManagedTarget(dispatch, current)).toBe('candidate');
    set({ selectionRevision: current.selectionRevision + 1 });
    await expect(activateManagedTarget(dispatch, current)).rejects.toThrow(/attributed/);
    set({ selectionRevision: current.selectionRevision, bundle: { root: '/instance/runtime', version: '1', commit: '0'.repeat(40) } });
    await expect(activateManagedTarget(dispatch, current)).rejects.toThrow(/attributed/);
    expect(dispatch.mock.calls.some(([r]) => r.operation === 'switch')).toBe(false);
  });

  it('explains a pool rotation without dispatch and keeps identity details out of the switch request', async () => {
    const { dispatch, set } = fixture();
    const identity = { protocol: 1 as const, owner: { id: plan.ownerId, pid: plan.ownerPid }, appCount: 1, workerCount: 1,
      workersDigest: 'a'.repeat(64), groups: [
        { kind: 'app' as const, app: 'worker', members: 0, digest: 'a'.repeat(64) },
        { kind: 'pool' as const, app: 'worker', pool: 'analysis', members: 1, digest: 'b'.repeat(64) },
      ] };
    set({ identity });
    const reviewed = await planManagedRollout(dispatch, commit);
    expect(reviewed.identity).toEqual(identity);
    const rotated = structuredClone(identity);
    rotated.groups[1]!.digest = 'c'.repeat(64);
    set({ identity: rotated, appsDigest: 'e'.repeat(64) });
    await expect(activateManagedTarget(dispatch, reviewed)).rejects.toThrow('worker/analysis');
    expect(dispatch.mock.calls.some(([r]) => r.operation === 'switch')).toBe(false);
    set({ identity, appsDigest: plan.appsDigest });
    await activateManagedTarget(dispatch, reviewed);
    const sent = dispatch.mock.calls.map(([r]) => r).find(r => r.operation === 'switch');
    expect(sent?.expected).toEqual(plan);
  });

  it('rechecks inventory before the dispatch intent, and refuses rotation without sending a switch', async () => {
    const { dispatch, set } = fixture();
    const intent = vi.fn();
    expect(await reconcileManagedTarget(dispatch, plan)).toBe('unchanged');
    set({ appsDigest: 'f'.repeat(64) });
    await expect(activateManagedTarget(dispatch, plan, intent)).rejects.toThrow(/inventory/);
    expect(intent).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.every(([request]) => request.operation === 'observe')).toBe(true);
  });

  it('rolls back the exact candidate after a failed postcondition with the same owner and unchanged inventory', async () => {
    const { dispatch, set } = fixture();
    const run = async (r: ManagedHostRequest) => {
      const result = await dispatch(r);
      if (r.operation === 'switch' && r.to === candidate) set({ unhealthy: ['test/main'] });
      return result;
    };
    await expect(activateManagedTarget(run, plan)).rejects.toMatchObject({ outcome: 'rolled-back' });
    expect(await reconcileManagedTarget(run, plan)).toBe('rolled-back');
  });

  it('accepts a lost SSH acknowledgement when the same healthy owner independently confirms the exact new selection', async () => {
    const { dispatch } = fixture();
    const run = async (r: ManagedHostRequest) => {
      const result = await dispatch(r);
      if (r.operation === 'switch') throw Error('Lost SSH acknowledgement');
      return result;
    };
    await activateManagedTarget(run, plan);
    expect(dispatch.mock.calls.filter(([r]) => r.operation === 'switch')).toHaveLength(1);
  });

  it('does not send a rollback after losing the owner or seeing an unrelated selection', async () => {
    const { dispatch, set } = fixture();
    const run = async (r: ManagedHostRequest) => {
      const result = await dispatch(r);
      if (r.operation === 'switch') { set({ ownerId: 'replacement-owner' }); throw Error('Lost SSH acknowledgement'); }
      return result;
    };
    await expect(activateManagedTarget(run, plan)).rejects.toMatchObject({ outcome: 'uncertain' });
    expect(dispatch.mock.calls.filter(([r]) => r.operation === 'switch')).toHaveLength(1);
    await expect(reconcileManagedTarget(run, plan)).rejects.toThrow(/owner or application/);
  });

  it('refuses to attribute a selected candidate to a different revision or previous release', async () => {
    const { dispatch, set } = fixture();
    await activateManagedTarget(dispatch, plan);
    set({ priorSelection: 'e'.repeat(64) });
    await expect(reconcileManagedTarget(dispatch, plan)).rejects.toThrow(/cannot be attributed/);
  });
});

describe('native restoration before the candidate was selected', () => {
  it('retains only distinct ticket digests from the Netron restoration response', () => {
    const { source } = managedKernelInvocation({ operation: 'switch', expected: plan, from: previous, to: candidate,
      revision: plan.selectionRevision, pid: plan.backendPid });
    const wire = source.slice(source.indexOf('function restorationReply('), source.indexOf('const checked = new Map();'));
    const project: (error: unknown, directory: string, to: string) => unknown =
      runInNewContext(wire + '\nrestorationReply', { Error, path, createHash });
    const directory = '/instance/private';
    const first = 'handoff-126564f3-f731-4ce7-89d4-07912278aaf2.json';
    const second = 'handoff-9e516b58-69b7-45c7-809b-41bfdaff2eca.json';
    const details = { outcome: 'restored', checkpoint: path.join(directory, first), recoveryCheckpoint: path.join(directory, second),
      failures: [{ phase: 'candidate', message: 'private diagnostic' }] };
    const response = (changes = {}, domainCode = 'BACKEND_REPLACEMENT_FAILED') =>
      serializer.decode(serializer.encode(new DomainError({ domainCode, message: 'private diagnostic', details: { ...details, ...changes } })));
    expect(project(response(), directory, candidate)).toEqual({
      protocol: 1, candidate, ticketSha256: createHash('sha256').update(first).digest('hex'),
      recoveryTicketSha256: createHash('sha256').update(second).digest('hex'),
    });
    for (const failure of [new Error('The previous backend was restored.'), { ...details }, response({}, 'UNRELATED'),
      response({ outcome: 'unconfirmed' }), response({ failures: [{ phase: 'restore' }] }),
      response({ failures: [...details.failures, { phase: 'stop-candidate' }] }),
      response({ checkpoint: path.join('/other', first) }), response({ checkpoint: directory + '/other/../' + first }),
      response({ recoveryCheckpoint: details.checkpoint }), response({ recoveryCheckpoint: null })])
      expect(project(failure, directory, candidate)).toBeNull();
  });

  const originalGrant = '7e175771-a318-4d0a-99f9-05f1d75fe822';
  const restoredGrant = 'ac8d6688-65cf-4629-97d4-364c9a32369e';
  const owner = { id: 'ac40cf10-84d1-4e30-826a-d37869b9919d', pid: plan.ownerPid };
  const originalEpoch = 41;
  const root = '/instance/runtime/releases/' + previous;
  const target = { platform: 'linux', arch: 'x64', node: 'v22.23.4', abi: '127', executableSha256: '1'.repeat(64), libc: '2.39' };
  const prior = '2'.repeat(64);

  function observe(pid: number, controllerId: string, epoch: number, priorSelection: string | null): ManagedHostEvidence {
    const backend = { pid, controller: { controllerId, epoch, ownerId: owner.id } };
    const source = '0'.repeat(40);
    return {
      current: previous, priorSelection, selectionRevision: plan.selectionRevision + Number(pid !== plan.backendPid),
      guardian: { pid: 82, artifact: previous }, ownerId: owner.id, ownerPid: owner.pid, backendPid: pid,
      appsDigest: plan.appsDigest, unhealthy: [],
      admission: { backend, configuration: structuredClone(plan.admission.configuration), backups: [] },
      bundle: {
        root: root + '/packages/0', version: '1.0.0', commit: source,
        managed: { platform: target.platform, arch: target.arch, nodeVersion: target.node, backendPid: pid,
          backendArtifact: previous, ownerArtifact: previous, ownerId: owner.id, ownerPid: owner.pid },
        applicationRuntime: residentApplicationRuntime(root + '/packages/0', root + '/node', source, target, owner,
          epoch, '5cc2c997-a774-49c8-9858-6872ebdcf079:473922'),
      },
    };
  }

  async function restoration(epochDelta = 1, priorSelection: string | null = prior) {
    const before = observe(plan.backendPid, originalGrant, originalEpoch, priorSelection);
    const reviewed = await planManagedRollout(async () => ({ ...structuredClone(before), qualified: candidate,
      admission: { ...structuredClone(before.admission), targetRuntimeHash: candidate } }), commit);
    // The switch response describes the source. Only subsequent observations can attest the new grant.
    const switched: ManagedHostEvidence = { ...structuredClone(before), restoration: {
      protocol: 1, candidate, ticketSha256: '3'.repeat(64), recoveryTicketSha256: '4'.repeat(64),
    } };
    const first = observe(211, restoredGrant, originalEpoch + epochDelta, priorSelection);
    const second = structuredClone(first);
    const run = vi.fn<(request: ManagedHostRequest) => Promise<ManagedHostEvidence | null>>()
      .mockResolvedValue(null).mockResolvedValueOnce(before).mockResolvedValueOnce(switched)
      .mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    return { reviewed, switched, first, second, run };
  }

  it.each([1, 2])('requires a single switch and two fresh confirmations of the restored grant at epoch +%i', async delta => {
    const { run, reviewed } = await restoration(delta, delta === 1 ? null : prior);
    const intent = vi.fn();
    await expect(activateManagedTarget(run, reviewed, intent)).rejects.toMatchObject({ outcome: 'rolled-back' });
    expect(intent).toHaveBeenCalledTimes(1);
    expect(run.mock.calls).toEqual([
      [{ operation: 'observe' }],
      [{ operation: 'switch', expected: reviewed, from: previous, to: candidate, revision: plan.selectionRevision, pid: plan.backendPid }],
      [{ operation: 'observe' }], [{ operation: 'observe' }],
    ]);
  });

  it.each<[string, (response: ManagedHostEvidence) => void]>([
    ['missing proof', r => { delete r.restoration; }],
    ['unknown proof protocol', r => { Object.assign(r.restoration!, { protocol: 2 }); }],
    ['different candidate', r => { r.restoration!.candidate = previous; }],
    ['same ticket twice', r => { r.restoration!.recoveryTicketSha256 = r.restoration!.ticketSha256; }],
    ['short ticket digest', r => { r.restoration!.ticketSha256 = '1'.repeat(63); }],
    ['noncanonical recovery digest', r => { r.restoration!.recoveryTicketSha256 = 'A'.repeat(64); }],
    ['changed source revision', r => { r.selectionRevision++; }],
    ['changed source selection', r => { r.priorSelection = candidate; }],
    ['changed source grant', r => { r.admission.backend.controller.controllerId = restoredGrant; }],
    ['changed source inventory', r => { r.appsDigest = '7'.repeat(64); }],
  ])('leaves an unproven switch uncertain without retrying it (%s)', async (_name, change) => {
    const { run, reviewed, switched } = await restoration();
    change(switched);
    await expect(activateManagedTarget(run, reviewed)).rejects.toMatchObject({ outcome: 'uncertain' });
    expect(run.mock.calls.filter(([request]) => request.operation === 'switch')).toHaveLength(1);
  });

  it.each<[string, (report: ManagedHostEvidence) => void]>([
    ['current selection', r => { r.current = '7'.repeat(64); }],
    ['prior selection', r => { r.priorSelection = candidate; }],
    ['revision', r => { r.selectionRevision++; }],
    ['reused backend PID', r => { r.backendPid = r.admission.backend.pid = r.bundle.managed!.backendPid = plan.backendPid; }],
    ['admission PID', r => { r.admission.backend.pid++; }],
    ['reused grant', r => { r.admission.backend.controller.controllerId = originalGrant; }],
    ['malformed grant', r => { r.admission.backend.controller.controllerId = 'unknown'; }],
    ['unchanged epoch', r => { r.admission.backend.controller.epoch = r.bundle.applicationRuntime!.execution!.epoch = originalEpoch; }],
    ['skipped epochs', r => { r.admission.backend.controller.epoch = r.bundle.applicationRuntime!.execution!.epoch = originalEpoch + 3; }],
    ['grant owner', r => { r.admission.backend.controller.ownerId = restoredGrant; }],
    ['guardian PID', r => { r.guardian!.pid++; }],
    ['guardian artifact', r => { r.guardian!.artifact = candidate; }],
    ['owner PID', r => { r.ownerPid++; }],
    ['owner ID', r => { r.ownerId = restoredGrant; }],
    ['application inventory', r => { r.appsDigest = '7'.repeat(64); }],
    ['configuration', r => { r.admission.configuration.sha256 = '7'.repeat(64); }],
    ['registry', r => { r.admission.configuration.registryDigest = '7'.repeat(64); }],
    ['managed backend PID', r => { r.bundle.managed!.backendPid++; }],
    ['managed backend artifact', r => { r.bundle.managed!.backendArtifact = candidate; }],
    ['managed owner artifact', r => { r.bundle.managed!.ownerArtifact = candidate; }],
    ['managed owner PID', r => { r.bundle.managed!.ownerPid++; }],
    ['managed owner ID', r => { r.bundle.managed!.ownerId = restoredGrant; }],
    ['resident epoch', r => { r.bundle.applicationRuntime!.execution!.epoch++; }],
    ['resident lifetime', r => { r.bundle.applicationRuntime!.execution!.lifetime += '0'; }],
    ['readiness', r => { r.unhealthy = ['test/main']; }],
    ['new backup', r => { r.admission.backups.push({ protocol: 1, id: 'backup', revision: 1, kind: 'backup', state: 'running',
      resources: [], inputDigest: '8'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }); }],
  ])('refuses two consistent observations with the wrong %s', async (_name, change) => {
    const { run, reviewed, first, second } = await restoration();
    change(first);
    change(second);
    await expect(activateManagedTarget(run, reviewed)).rejects.toMatchObject({ outcome: 'uncertain' });
    expect(run.mock.calls.filter(([request]) => request.operation === 'switch')).toHaveLength(1);
  });

  it('requires the same restored grant twice even when both epochs are independently admissible', async () => {
    const { run, reviewed, second } = await restoration();
    second.admission.backend.controller.epoch++;
    second.bundle.applicationRuntime!.execution!.epoch++;
    await expect(activateManagedTarget(run, reviewed)).rejects.toMatchObject({ outcome: 'uncertain' });
    expect(run.mock.calls.map(([request]) => request.operation)).toEqual(['observe', 'switch', 'observe', 'observe']);
  });

  it('does not infer restoration from the old artifact at revision +1 on reconcile or a later activation', async () => {
    const { first, reviewed } = await restoration();
    const run = vi.fn(async (_request: ManagedHostRequest) => structuredClone(first));
    await expect(reconcileManagedTarget(run, reviewed)).rejects.toThrow(/attributed/);
    await expect(activateManagedTarget(run, reviewed)).rejects.toThrow(/attributed/);
    expect(run.mock.calls).toEqual([[{ operation: 'observe' }], [{ operation: 'observe' }]]);
  });
});

it('rejects an SSH alias of the coordinating owner before staging or uploading any bytes', async () => {
  const sender = {
    inspectInstalledBundle: vi.fn().mockResolvedValue({ managed: { ownerId: 'coordinator-owner' } }),
    readFromNode: vi.fn(), uploadToNode: vi.fn(),
  };
  await expect(stageCatalogRuntime(sender, { host: 'alias', expectedHostFingerprint: 'pinned' }, commit, { excludeOwnerId: 'coordinator-owner' }))
    .rejects.toThrow('coordinating execution owner');
  const policy = { excludeOwnerId: 'another-owner', fencedOwners: new Map([['coordinator-owner', 'pending-id']]) };
  for (const scope of [undefined, 'a'.repeat(64)]) {
    await expect(stageCatalogRuntime(sender, { host: 'alias', expectedHostFingerprint: 'new-key' }, commit, policy, scope))
      .rejects.toThrow('pending-id');
  }
  expect(sender.readFromNode).not.toHaveBeenCalled();
  expect(sender.uploadToNode).not.toHaveBeenCalled();
});


it('verifies a completed install only against its original recipient, owner, catalog and selection', async () => {
  const target = { host: 'receiver', registrationId: 'registered-target', expectedHostFingerprint: 'pin' };
  const managed = { platform: 'linux', arch: 'x64', nodeVersion: 'v22.0.0', ownerId: 'owner', ownerPid: 9,
    ownerArtifact: previous, backendArtifact: previous, backendPid: 10 };
  const bundle = { root: '/instance/runtime/releases/' + previous + '/packages/0', version: '1', commit, managed,
    applicationRuntime: { execution: { epoch: 7 } } };
  const entry = { commit, ...managed, artifact: candidate, archive: 'f'.repeat(64), bytes: 8192 };
  const catalog = vi.spyOn(kernelCatalog, 'resolveKernelBuild').mockResolvedValue({ entry, archive: '/catalog/runtime.tgz' });
  const receipt = (installed: boolean, revision: number) => ({ code: 0, stderr: '', stdout: JSON.stringify({ installed, revision, artifact: candidate }) });
  const readFromNode = vi.fn<RemoteDeployer['readFromNode']>()
    .mockResolvedValueOnce(receipt(false, 5)).mockResolvedValueOnce({ code: 0, stderr: '', stdout: 'absent' })
    .mockResolvedValueOnce(receipt(true, 5)).mockResolvedValueOnce({ code: 0, stderr: '', stdout: '' });
  const sender = { inspectInstalledBundle: vi.fn().mockResolvedValue(bundle), readFromNode, uploadToNode: vi.fn() };
  try {
    expect(await stageCatalogRuntime(sender, target, commit)).toBe(candidate);
    const scope = readFromNode.mock.calls[2]![3]!;
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    expect(readFromNode.mock.calls.filter(call => call[3] !== undefined)).toHaveLength(1);
    expect(sender.uploadToNode).toHaveBeenCalledTimes(1);
    readFromNode.mockReset().mockResolvedValue(receipt(true, 5));
    expect(await stageCatalogRuntime(sender, target, commit, undefined, scope)).toBe(candidate);
    await expect(stageCatalogRuntime(sender, { ...target, registrationId: 'another-id' }, commit, undefined, scope)).rejects.toThrow('differs');
    await expect(stageCatalogRuntime(sender, { ...target, expectedHostFingerprint: 'another-key' }, commit, undefined, scope)).rejects.toThrow('differs');
    sender.inspectInstalledBundle.mockResolvedValueOnce({ ...bundle, managed: { ...managed, ownerId: 'replacement' } });
    await expect(stageCatalogRuntime(sender, target, commit, undefined, scope)).rejects.toThrow('differs');
    sender.inspectInstalledBundle.mockResolvedValueOnce({ ...bundle, applicationRuntime: { execution: { epoch: 8 } } });
    await expect(stageCatalogRuntime(sender, target, commit, undefined, scope)).rejects.toThrow('differs');
    catalog.mockResolvedValueOnce({ entry: { ...entry, archive: '6'.repeat(64) }, archive: '/catalog/runtime.tgz' });
    await expect(stageCatalogRuntime(sender, target, commit, undefined, scope)).rejects.toThrow('differs');
    for (const observation of [receipt(false, 5), receipt(true, 6)]) {
      readFromNode.mockResolvedValueOnce(observation);
      await expect(stageCatalogRuntime(sender, target, commit, undefined, scope)).rejects.toThrow('differs');
    }
    expect(readFromNode).toHaveBeenCalledTimes(8);
    expect(readFromNode.mock.calls.every(call => call[3] === undefined)).toBe(true);
    expect(sender.uploadToNode).toHaveBeenCalledTimes(1);
  } finally { catalog.mockRestore(); }
});

it('revalidates administrator authority after recovery inspection before clearing the node fence', async () => {
  const target = { host: 'receiver', expectedHostFingerprint: 'pin' };
  const driver = new RemoteDeployer({} as never, {} as never);
  const scope = 'a'.repeat(64);
  const observed = vi.spyOn(kernelDistribution, 'stageCatalogRuntime').mockResolvedValue(candidate);
  const authority = vi.fn(async () => { throw Error('Session revoked'); });
  vi.spyOn(driver, 'underLease').mockImplementation(async (_target, _purpose, work, verify) => {
    await verify!(scope);
    return work();
  });
  try {
    await expect(driver.inspectManagedRollout(target, commit, { stage: true, beforeStage: authority })).rejects.toThrow('Session revoked');
    expect(observed).toHaveBeenCalledExactlyOnceWith(driver, target, commit, { stage: true, beforeStage: authority }, scope);
    expect(authority).toHaveBeenCalledTimes(1);
  } finally { observed.mockRestore(); }
});

it('retains the last reported staging step and actual exit status after an interrupted install', () => {
  const stderr = ['omnitron.kernel.stage extract', 'omnitron.kernel.stage durable-publication',
    'omnitron.kernel.stage unrecognized-private-data', 'Remote command termination needs inspected recovery'].join('\n');
  expect(kernelStageFailure('install', 124, stderr, 600008)).toBe(
    'Kernel staging install failed (exit 124, 600008 ms, last step durable-publication): Remote command termination needs inspected recovery');
  expect(kernelStageFailure('prepare', 1, 'Error: guardian refused', 17)).toBe(
    'Kernel staging prepare failed (exit 1, 17 ms): guardian refused');
});

it('carries the reviewed attempts forward but gives rollback no authority over successor backups', () => {
  const reviewed = structuredClone(plan.admission);
  const backup = { protocol: 1 as const, id: 'backup', revision: 3, kind: 'backup', state: 'running' as const,
    resources: [], inputDigest: 'f'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  reviewed.backups = [backup];
  expect(backendHandoffAdmissionForApply(reviewed, { ...reviewed, backups: [] })).toEqual(reviewed);
  const successor = { ...structuredClone(reviewed), backend: { pid: 104, controller: { ownerId: 'owner', controllerId: 'candidate', epoch: 2 } },
    backups: [{ ...backup, id: 'successor-backup' }] };
  const rollback = backendHandoffAdmissionForApply(reviewed, successor, true);
  expect(rollback).toEqual({ ...successor, backups: [] });
  expect(successor.backups).toHaveLength(1);
  expect(() => backendHandoffAdmissionForApply(reviewed, successor)).toThrow('identity or configuration changed');
  expect(() => backendHandoffAdmissionForApply(reviewed, { ...successor, configuration: { ...successor.configuration, sha256: '9'.repeat(64) } }, true))
    .toThrow('configuration changed');
});
