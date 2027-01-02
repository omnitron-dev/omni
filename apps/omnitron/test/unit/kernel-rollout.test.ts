import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { KernelRolloutService } from '../../src/services/kernel-rollout.service.js';
import { ManagedRolloutFailure, type ManagedRolloutObservation, type ManagedSelection } from '../../src/services/managed-rollout.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import { RemoteDeployer, type DeployTarget } from '../../src/services/remote-deployer.service.js';
import { commandFailure } from '../../src/execution/command-failure.js';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';

const commit = 'f'.repeat(40), previous = '0'.repeat(64), candidate = '1'.repeat(64);
const recordKey = (id: string) => 'fleet:kernel:v1:plan:' + id;
async function ready(service: KernelRolloutService, sha: string, nodeIds?: string[]) {
  const pending = await service.plan(sha, nodeIds);
  await vi.waitFor(() => expect(service.get(pending.id)?.state).not.toBe('planning'));
  return service.get(pending.id)!;
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'kernel-rollout-'));
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const file = path.join(directory, 'state.db');
  const store = new DaemonStateStore(logger as never, file);
  const reader = new DaemonStateStore(logger as never, file);
  cleanups.push(async () => { await reader.dispose(); await store.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const nodes = {
    listNodes: () => ['b', 'a', 'local'].map(id => ({ id, name: id, isLocal: id === 'local' })),
    nodeToDeployTarget: vi.fn(async (id: string): Promise<DeployTarget> => ({
      label: id, host: id, expectedHostFingerprint: 'pin-' + id, password: 'must-not-persist',
    })),
  };
  const proof = (host: string): ManagedRolloutObservation => ({
    commit, previous, candidate, ownerId: 'owner-' + host, ownerPid: 10, backendPid: 11, appsDigest: 'a'.repeat(64), selectionRevision: 2,
    admission: { backend: { pid: 11, controller: { ownerId: 'owner-' + host, controllerId: 'backend', epoch: 1 } },
      configuration: { sha256: 'b'.repeat(64), registryDigest: 'c'.repeat(64) }, backups: [] },
  });
  const switchRuntime = vi.fn(async () => {});
  const driver = {
    inspectManagedRollout: vi.fn(async (target: DeployTarget) => proof(target.host)),
    activateManagedRollout: vi.fn(async (_target: DeployTarget, _plan: ManagedRolloutObservation, beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      await switchRuntime();
    }),
    reconcileManagedRollout: vi.fn(async (): Promise<ManagedSelection> => 'candidate'),
    observeSupersedingRuntime: vi.fn(async () => ({
      commit: 'e'.repeat(40), artifact: 'd'.repeat(64), selectionRevision: 7, ownerId: 'new-owner',
      backendPid: 101, ownerPid: 102, guardianPid: 103, appsDigest: 'c'.repeat(64),
    })),
  };
  const authority = vi.fn<() => void>(() => {});
  const controllerOwner = vi.fn<() => string | null>(() => null);
  const service = new KernelRolloutService(store, nodes, driver, logger.error, authority, controllerOwner);
  const observer = new KernelRolloutService(reader, nodes, driver, logger.error, authority, controllerOwner);
  return { service, observer, driver, switchRuntime, nodes, store, logger, proof, authority, controllerOwner };
}

describe('durable managed fleet kernel controller', () => {
  it.each(['system', 'user'] as const)('derives consecutive %s runtime edges from full staged records and pins overlapping plans', async scope => {
    const { service, observer, driver, nodes, proof } = fixture();
    const target = { ...await nodes.nodeToDeployTarget('a'), registrationId: 'a' };
    const edge = (n: number) => ({
      previous: String(n).repeat(64), candidate: String(n + 1).repeat(64), ownerId: randomUUID(), selectionRevision: n + 1,
    });
    const earlier = edge(0), before = edge(1), after = edge(2);
    const review = { scope, after, review: 'a'.repeat(64), hostReview: 'b'.repeat(64),
      ...(scope === 'user' && { commandId: 'c'.repeat(64) }) };
    const obtain = () => observer.retention(target, review);
    expect(obtain).toThrow();
    for (const next of [earlier, before, after, { ...edge(3), candidate: before.previous }]) {
      const raw = proof('a');
      const value = { ...raw, ...next };
      value.admission.backend.controller.ownerId = next.ownerId;
      driver.inspectManagedRollout.mockResolvedValueOnce(value);
      const { id } = await service.plan(commit, ['a'], undefined, true);
      await vi.waitFor(() => expect(observer.get(id)?.state).toBe('planned'));
      if (scope === 'user' && next.selectionRevision <= 3) {
        service.start(id);
        await vi.waitFor(() => expect(observer.get(id)?.state).toBe('succeeded'));
      }
      if (next === after) {
        expect(obtain()).toEqual({ ...review, before, earlier });
        expect(() => observer.retention({ ...target, expectedHostFingerprint: 'changed' }, review)).toThrow();
        expect(() => observer.retention(target, { ...review, after: { ...after, ownerId: randomUUID() } })).toThrow();
      } else expect(obtain).toThrow();
    }
  });

  it('projects only the saved selection revision per target without touching historical stage evidence', async () => {
    const { service, observer, store, driver, nodes, proof } = fixture();
    driver.inspectManagedRollout.mockImplementation(async target => {
      const observed = proof(target.host);
      observed.selectionRevision = target.host === 'b' ? 17 : 31;
      return observed;
    });
    const { id } = await service.plan(commit, ['b', 'a'], undefined, true);
    await vi.waitFor(() => expect(observer.get(id)?.state).toBe('planned'));
    const key = recordKey(id);
    const saved = store.kvGetSync<{ rollout: NonNullable<ReturnType<typeof service.get>>;
      observations: { preflight: ManagedRolloutObservation }[] }>(key)!;
    const view = { ...saved.rollout, targets: saved.rollout.targets.map(target => ({
      ...target, preflightSelectionRevision: target.nodeId === 'b' ? 17 : 31,
    })) };
    expect(observer.get(id)).toStrictEqual(view);
    expect(service.get()).toStrictEqual(view);
    expect(store.kvGetSync(key)).toStrictEqual(saved);
    expect(nodes.nodeToDeployTarget).toHaveBeenCalledTimes(2);
    expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(2);
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    driver.inspectManagedRollout.mockRejectedValueOnce(Error('preflight unavailable'));
    const blocked = await ready(service, commit, ['a']);
    expect(blocked.targets[0]?.state).toBe('blocked');
    expect(blocked.targets[0]).not.toHaveProperty('preflightSelectionRevision');
    expect(observer.get(id)).toStrictEqual(view);
    saved.observations[0]!.preflight.selectionRevision = 0;
    store.kvSetSync(key, saved);
    expect(() => observer.get(id)).toThrow('Corrupt kernel rollout record');
  });

  it('stages and hands off an independent node while preserving the lost dispatch across SQLite connections', async () => {
    const { service, observer, driver, switchRuntime, store } = fixture();
    const original = await ready(service, commit, ['a', 'b']);
    const reviewed = await ready(observer, commit, ['a']);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(original.id);
    await vi.waitFor(() => expect(observer.get(original.id)?.state).toBe('uncertain'));
    driver.reconcileManagedRollout.mockRejectedValueOnce(Error('no terminal evidence'));
    await expect(observer.reconcile(original.id)).rejects.toThrow('no terminal evidence');
    const before = store.kvGetSync(recordKey(original.id));
    expect(service.get(original.id)?.targets.map(t => t.state)).toEqual(['uncertain', 'ready']);
    await expect(service.plan(commit, ['b', 'a'], undefined, true)).rejects.toThrow(original.id);
    expect(() => observer.start(reviewed.id)).toThrow(original.id);
    const next = await observer.plan(commit, ['b'], undefined, true);
    await vi.waitFor(() => expect(service.get(next.id)?.state).toBe('planned'));
    expect(driver.inspectManagedRollout).toHaveBeenLastCalledWith(expect.objectContaining({ host: 'b' }), commit,
      expect.objectContaining({ stage: true, fencedOwners: new Map([['owner-a', original.id]]) }));
    service.start(next.id);
    await vi.waitFor(() => expect(observer.get()?.state).toBe('succeeded'));
    expect(driver.activateManagedRollout.mock.calls.map(([target]) => target.host)).toEqual(['a', 'b']);
    expect(store.kvGetSync(recordKey(original.id))).toEqual(before);
    expect(store.kvGetSync('fleet:kernel:v1:index')).toEqual({ latest: next.id, active: original.id });
    await expect(observer.plan(commit, ['a'])).rejects.toThrow(original.id);
    expect((await service.reconcile(original.id)).targets.map(t => t.state)).toEqual(['succeeded', 'ready']);
    expect(observer.get()?.id).toBe(next.id);
    expect((await ready(observer, commit, ['a'])).state).toBe('planned');
  });

  it('rejects aliases at review, before staging and on re-admission of an earlier plan', async () => {
    const { service, observer, driver, switchRuntime, nodes, proof } = fixture();
    driver.inspectManagedRollout.mockResolvedValueOnce(proof('a'));
    const alias = await ready(observer, commit, ['b']);
    const original = await ready(service, commit, ['a']);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(original.id);
    await vi.waitFor(() => expect(observer.get(original.id)?.state).toBe('uncertain'));
    expect(() => observer.start(alias.id)).toThrow(original.id);
    driver.inspectManagedRollout.mockClear();
    for (const target of [{ host: 'other', expectedHostFingerprint: 'pin-a' }, { host: 'A.', expectedHostFingerprint: 'new-key' }]) {
      nodes.nodeToDeployTarget.mockResolvedValueOnce(target);
      const blocked = await observer.plan(commit, ['b'], undefined, true);
      await vi.waitFor(() => expect(service.get(blocked.id)?.targets[0]?.reason).toContain(original.id));
    }
    expect(driver.inspectManagedRollout).not.toHaveBeenCalled();
    driver.inspectManagedRollout.mockResolvedValueOnce(proof('a'));
    expect((await ready(service, commit, ['b'])).targets[0]?.reason).toContain(original.id);
    expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1);
  });

  it('releases only the proven operation when reconciling during another handoff', async () => {
    const { service, observer, driver, switchRuntime, store } = fixture();
    const first = await ready(service, commit, ['a']);
    const second = await ready(observer, commit, ['b']);
    const gate = Promise.withResolvers<void>();
    switchRuntime.mockRejectedValueOnce(Error('lost reply')).mockImplementationOnce(() => gate.promise);
    service.start(first.id);
    await vi.waitFor(() => expect(observer.get(first.id)?.state).toBe('uncertain'));
    observer.start(second.id);
    await vi.waitFor(() => expect(driver.activateManagedRollout).toHaveBeenCalledTimes(2));
    expect(store.kvGetSync('fleet:kernel:v1:index')).toEqual({ latest: second.id, active: [first.id, second.id] });
    expect((await service.reconcileSuperseded(first.id, 'e'.repeat(40), async () => {})).state).toBe('failed');
    await expect(service.plan(commit, ['a'])).rejects.toThrow(second.id);
    gate.resolve();
    await vi.waitFor(() => expect(service.get(second.id)?.state).toBe('succeeded'));
    expect(service.get(first.id)?.targets[0]?.supersession?.originalReason).toContain('lost reply');
  });

  it('retains two independent losses and fails closed on incomplete pins, missing records or duplicate holders', async () => {
    const { service, observer, switchRuntime, store } = fixture();
    const index = 'fleet:kernel:v1:index';
    const first = await ready(service, commit, ['a']);
    const second = await ready(observer, commit, ['b']);
    switchRuntime.mockRejectedValue(Error('lost reply'));
    for (const plan of [first, second]) {
      service.start(plan.id);
      await vi.waitFor(() => expect(observer.get(plan.id)?.state).toBe('uncertain'));
    }
    await expect(observer.plan(commit, ['a'])).rejects.toThrow(first.id);
    await expect(service.plan(commit, ['b'])).rejects.toThrow(second.id);
    expect((await observer.reconcile(second.id)).state).toBe('succeeded');
    const item = store.kvGetSync<{ observations: {endpoint: string}[] }>(recordKey(first.id))!;
    item.observations[0]!.endpoint = '[""]';
    store.kvSetSync(recordKey(first.id), item);
    await expect(observer.plan(commit, ['b'])).rejects.toThrow(/recipient|endpoint/i);
    store.kvSetSync(index, { latest: second.id, active: [first.id, first.id] });
    expect(() => observer.get()).toThrow('Corrupt');
    store.kvSetSync(index, { latest: second.id, active: [randomUUID(), first.id] });
    await expect(observer.plan(commit, ['b'])).rejects.toThrow(/missing|corrupt/i);
  });

  it('refuses both clearance and another writer if a lost outcome cannot identify a unique recipient', async () => {
    const { service, observer, driver, switchRuntime, store } = fixture();
    const original = await ready(service, commit);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(original.id);
    await vi.waitFor(() => expect(observer.get(original.id)?.state).toBe('uncertain'));
    const record = store.kvGetSync<{ rollout: typeof original }>(recordKey(original.id))!;
    for (const state of ['ready', 'uncertain'] as const) {
      for (const target of record.rollout.targets) target.state = state;
      store.kvSetSync(recordKey(original.id), record);
      await expect(observer.plan(commit, ['b'])).rejects.toThrow('Corrupt kernel rollout dispatch');
      await expect(service.reconcile(original.id)).rejects.toThrow('Corrupt kernel rollout dispatch');
      await expect(service.reconcileSuperseded(original.id, 'e'.repeat(40), async () => {})).rejects.toThrow('Corrupt kernel rollout dispatch');
      expect(store.kvGetSync(recordKey(original.id))).toEqual(record);
    }
    expect(driver.reconcileManagedRollout).not.toHaveBeenCalled();
    expect(driver.observeSupersedingRuntime).not.toHaveBeenCalled();
  });

  it('persists the intermediate selection for audit and rejects a damaged two-slot proof on reread', async () => {
    const { service, observer, switchRuntime, driver, store } = fixture();
    const plan = await ready(service, commit);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    const proof = { ...await driver.observeSupersedingRuntime(), selectionRevision: 4, interveningArtifact: '7'.repeat(64) };
    driver.observeSupersedingRuntime.mockResolvedValueOnce(proof);
    await service.reconcileSuperseded(plan.id, proof.commit, async () => {});
    expect(observer.get(plan.id)?.targets[0]?.supersession).toMatchObject(proof);
    const saved = store.kvGetSync<{ rollout: { targets: Array<{ supersession: typeof proof }> } }>(recordKey(plan.id))!;
    saved.rollout.targets[0]!.supersession.interveningArtifact = candidate;
    store.kvSetSync(recordKey(plan.id), saved);
    expect(() => observer.get(plan.id)).toThrow(/Corrupt kernel rollout/);
    expect(switchRuntime).toHaveBeenCalledTimes(1);
  });

  it('ends an unconfirmed operation only with a reviewed replacement and preserves its history', async () => {
    const { service, observer, switchRuntime, driver } = fixture();
    const plan = await ready(service, commit);
    const replacement = 'e'.repeat(40);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    await expect(observer.plan(replacement)).rejects.toThrow(plan.id);
    const first = observer.get()?.targets[0];
    await expect(service.reconcileSuperseded(plan.id, replacement, async () => { throw Error('revoked'); })).rejects.toThrow(/revoked/);
    expect(observer.get()?.state).toBe('uncertain');
    const result = await service.reconcileSuperseded(plan.id, replacement, async () => {});
    expect(result.state).toBe('failed');
    expect(result.targets[0]).toMatchObject({ state: 'failed', candidate, previous, ownerId: first!.ownerId,
      supersession: { commit: replacement, selectionRevision: 7, originalReason: first!.reason } });
    expect(observer.get(plan.id)).toEqual(result);
    expect(result.targets[1]?.state).toBe('ready');
    expect(driver.reconcileManagedRollout).not.toHaveBeenCalled();
    expect(switchRuntime).toHaveBeenCalledTimes(1);
    expect((await ready(service, commit)).state).toBe('planned');
    await expect(observer.reconcileSuperseded(plan.id, replacement, async () => {})).rejects.toThrow();
    expect(service.get(plan.id)).toEqual(result);
  });

  it('commits only one of two replacement observations after the serving controller changes', async () => {
    const { service, observer, store, switchRuntime, driver } = fixture();
    const plan = await ready(service, commit, ['a']);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    const key = recordKey(plan.id);
    const recorded = store.kvGetSync<{ writer: { token: string; started: number } }>(key)!;
    recorded.writer.token = randomUUID();
    recorded.writer.started = performance.timeOrigin - 1;
    store.kvSetSync(key, recorded);
    const commitChange = () => observer.reconcileSuperseded(plan.id, 'e'.repeat(40), async () => {});
    const results = await Promise.allSettled([commitChange(), commitChange()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(service.get(plan.id)?.targets[0]?.supersession?.commit).toBe('e'.repeat(40));
    expect(driver.activateManagedRollout).toHaveBeenCalledOnce();
    expect((await ready(observer, commit, ['a'])).state).toBe('planned');
  });

  it('requires an audit receipt and a current administrator for the full replacement observation', async () => {
    const { service, switchRuntime, driver } = fixture();
    const plan = await ready(service, commit, ['a']);
    switchRuntime.mockRejectedValueOnce(Error('lost reply'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    const audit = { record: vi.fn(async () => {}) };
    const auth = { validateSession: vi.fn(async () => ({ id: 'u', role: 'admin' })) };
    const rpc = new NodeManagerRpcService({} as never, audit as never, undefined, auth as never);
    rpc.setKernelRolloutService(service);
    const context = { userId: 'u', roles: ['admin'], metadata: { sessionId: 'session' } } as never;
    const reconcile = () => runWithAuth(context, () => rpc.reconcileSupersededKernelRollout({ id: plan.id, commit: 'e'.repeat(40) }));
    audit.record.mockRejectedValueOnce(Error('audit unavailable'));
    await expect(reconcile()).rejects.toThrow('audit unavailable');
    expect(driver.observeSupersedingRuntime).not.toHaveBeenCalled();
    const observe = driver.observeSupersedingRuntime.getMockImplementation()!;
    driver.observeSupersedingRuntime.mockImplementationOnce(async () => {
      auth.validateSession.mockResolvedValueOnce({ id: 'u', role: 'operator' });
      return observe();
    });
    await expect(reconcile()).rejects.toThrow(/required role/);
    expect(service.get(plan.id)?.state).toBe('uncertain');
    expect((await reconcile()).state).toBe('failed');
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      resourceId: plan.id, action: 'node.kernel.reconcile.superseded',
    }), true);
    expect(switchRuntime).toHaveBeenCalledOnce();
  });

  it('does not release an active writer, mismatched witness or changed registration', async () => {
    const { service, driver, switchRuntime, nodes } = fixture();
    const plan = await ready(service, commit, ['a']);
    const gate = Promise.withResolvers<void>();
    switchRuntime.mockImplementationOnce(() => gate.promise);
    service.start(plan.id);
    await vi.waitFor(() => expect(switchRuntime).toHaveBeenCalledOnce());
    const observe = (sha = 'e'.repeat(40)) => service.reconcileSuperseded(plan.id, sha, async () => {});
    await expect(observe()).rejects.toThrow();
    expect(driver.observeSupersedingRuntime).not.toHaveBeenCalled();
    gate.reject(Error('lost reply'));
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    await expect(observe('4'.repeat(40))).rejects.toThrow();
    await expect(observe(commit)).rejects.toThrow();
    nodes.nodeToDeployTarget.mockResolvedValueOnce({ host: 'different', label: 'a', expectedHostFingerprint: 'changed' });
    await expect(observe()).rejects.toThrow();
    expect(service.get(plan.id)?.state).toBe('uncertain');
    await expect(service.plan(commit)).rejects.toThrow(plan.id);
  });

  it('stores the redacted native refusal for CLI and Console after nested Node and SSH failures', async () => {
    const { service, observer, driver, switchRuntime, logger } = fixture();
    // Node puts the evaluated source and a caret before the error. The
    // preflight cause must survive even when that source exceeds 4 KiB.
    const inner = spawnSync(process.execPath, ['--input-type=module', '-e',
      'throw Error("Guardian busy, password=test-private-value"); //' + 'x'.repeat(5000)], { encoding: 'utf8' });
    expect(inner.status).toBe(1);
    expect(inner.stderr.indexOf('Error: Guardian busy')).toBeGreaterThan(4000);
    const outer = spawnSync(process.execPath, ['--input-type=module', '-e',
      `throw Error("Managed kernel plan failed: " + (${commandFailure.toString()})(process.argv[1], "exit 1"))`, inner.stderr], { encoding: 'utf8' });
    expect(outer.status).toBe(1);
    const remote = new RemoteDeployer(logger as never, {} as never);
    const read = vi.spyOn(remote, 'readFromNode')
      .mockResolvedValueOnce({ stdout: '{"clear":true}', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '[]', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: 'private machine data', stderr: outer.stderr, code: 1 });
    driver.inspectManagedRollout.mockImplementation((target) => remote.inspectManagedRollout(target, commit));
    const plan = await ready(service, commit, ['a']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(plan.state).toBe('blocked');
    expect(observer.get(plan.id)?.targets[0]?.reason).toBe('ssh root@a: Managed kernel plan failed: Guardian busy, password=***');
    expect(switchRuntime).not.toHaveBeenCalled();
  });

  it('records reviewed order, independent owner and sealed artifacts in SQLite, excluding SSH credentials', async () => {
    const { service, observer, store } = fixture();
    expect(observer.get()).toBeNull();
    const defaults = await ready(service, commit);
    expect(defaults.targets.map(t => t.nodeId)).toEqual(['a', 'b']);
    const selected = await ready(service, commit, ['b','a']);
    expect(observer.get()).toEqual(selected);
    expect(observer.get(defaults.id)).toEqual(defaults);
    expect(selected.targets[0]).toMatchObject({ nodeId: 'b', previous, candidate, ownerId: 'owner-b', ownerPid: 10, state: 'ready' });
    expect(JSON.stringify(store.kvGetSync(recordKey(selected.id)))).not.toContain('must-not-persist');
    await expect(service.plan('/opt/runtime', ['a'])).rejects.toThrow('40-character');
    await expect(service.plan(commit, ['a','a'])).rejects.toThrow('distinct');
  });

  it('returns a durable ID before any remote preflight reply and supports idempotent retries', async () => {
    const { service, observer, driver, proof, store } = fixture();
    const requestId = 'ac711f78-6899-471f-a25a-81899586847e';
    const gate = Promise.withResolvers<ManagedRolloutObservation>();
    driver.inspectManagedRollout.mockImplementationOnce(() => gate.promise);
    const pending = await service.plan(commit, ['b','a'], requestId);
    expect(pending.id).toBe(requestId);
    expect(pending.state).toBe('planning');
    const writer = store.kvGetSync<{ writer: { birth: string | null; lifetime: string | null } }>(recordKey(requestId))!.writer;
    // A previous backend must keep this writer fenced during a rollback; its
    // legacy reader treats null birth as unknown rather than a reused PID.
    expect(writer.birth).toBeNull();
    const life = readProcessLifetime(process.pid);
    expect(life.state).toBe('alive');
    expect(writer.lifetime).toBe(life.state === 'alive' ? life.identity : null);
    expect(observer.get()?.targets.map(t => t.state)).toEqual(['pending','pending']);
    expect(await observer.plan(commit, ['b','a'], requestId)).toEqual(pending);
    await expect(observer.plan(commit, ['a','b'], requestId)).rejects.toThrow('different rollout');
    expect(() => observer.start(requestId)).toThrow('ready plan');
    await expect(observer.plan(commit, ['a'])).rejects.toThrow(requestId);
    expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(1);
    gate.resolve(proof('b'));
    await vi.waitFor(() => expect(observer.get()?.state).toBe('planned'));
    expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(2);
    expect(await observer.plan(commit, ['b','a'], requestId)).toEqual(observer.get());
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('binds optional staging to the reviewed request and never stages while executing a current target', async () => {
    const { service, driver, proof } = fixture();
    driver.inspectManagedRollout.mockImplementation(async t => ({ ...proof(t.host), previous: candidate }));
    const pending = await service.plan(commit, ['a'], undefined, true);
    expect(pending.stage).toBe(true);
    await vi.waitFor(() => expect(service.get()?.state).toBe('planned'));
    await expect(service.plan(commit, ['a'], pending.id)).rejects.toThrow('different rollout');
    expect(driver.inspectManagedRollout).toHaveBeenCalledWith(expect.objectContaining({ host:'a' }), commit, { stage: true });
    service.start(pending.id);
    await vi.waitFor(() => expect(service.get()?.state).toBe('succeeded'));
    expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(1);
    expect(driver.reconcileManagedRollout).toHaveBeenCalledWith(expect.objectContaining({ host:'a' }), expect.objectContaining({ previous: candidate, candidate }), { detailed: true });
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('restores the read-only preflight after a lost worker and exposes an actionable refusal before retry', async () => {
    const { service, driver, proof, store } = fixture();
    const gate = Promise.withResolvers<ManagedRolloutObservation>();
    driver.inspectManagedRollout.mockImplementationOnce(() => gate.promise);
    const plan = await service.plan(commit);
    const writes = vi.spyOn(store, 'kvUpdateSync').mockImplementation(() => { throw Error('disk full'); });
    gate.resolve(proof('a'));
    await vi.waitFor(() => expect(service.activeCount()).toBe(0));
    writes.mockRestore();
    expect(service.get()?.state).toBe('blocked');
    expect(service.get()?.reason).toMatch(/Repeat the plan/);
    expect((await service.plan(commit, undefined, plan.id)).id).toBe(plan.id);
    await vi.waitFor(() => expect(service.get()?.state).toBe('planned'));
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('blocks the complete plan for unknown nodes, local controller, duplicate physical identities and missing host pins', async () => {
    const { service, driver, nodes } = fixture();
    const plan = await ready(service, commit, ['a', 'local', 'unknown']);
    expect(plan.state).toBe('blocked');
    expect(plan.targets[1]?.reason).toMatch(/supervisor/);
    expect(plan.targets[2]?.reason).toMatch(/absent/);
    expect(() => service.start(plan.id)).toThrow('ready plan');
    nodes.nodeToDeployTarget.mockImplementation(async id => ({ host: id, expectedHostFingerprint: 'one' }));
    expect((await ready(service, commit)).targets[1]?.reason).toMatch(/same SSH host key/);
    nodes.nodeToDeployTarget.mockImplementation(async id => ({ host: id }));
    expect((await ready(service, commit)).targets[0]?.reason).toMatch(/verified SSH/);
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('excludes the initiating owner for a second SSH enrollment even with its own node ID, address and host key', async () => {
    const { service, driver, controllerOwner } = fixture();
    controllerOwner.mockReturnValue('owner-b');
    const plan = await ready(service, commit, ['b']);
    expect(plan.state).toBe('blocked');
    expect(plan.targets[0]?.reason).toMatch(/initiating controller/);
    const staged = await service.plan(commit, ['b'], undefined, true);
    await vi.waitFor(() => expect(service.get(staged.id)?.state).toBe('blocked'));
    expect(driver.inspectManagedRollout).toHaveBeenLastCalledWith(expect.objectContaining({ host: 'b' }), commit, {
      stage: true, excludeOwnerId: 'owner-b',
    });
    controllerOwner.mockReturnValue(null);
    const before = await ready(service, commit, ['b']);
    controllerOwner.mockReturnValue('owner-b');
    service.start(before.id);
    await vi.waitFor(() => expect(service.get()?.state).toBe('failed'));
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('publishes a committed running intent before dispatch, serializes nodes, and rejects concurrent plans across connections', async () => {
    const { service, switchRuntime, observer, driver, store } = fixture();
    const other = await ready(observer, commit, ['a']);
    const plan = await ready(service, commit, ['b', 'a']);
    const gate = Promise.withResolvers<void>();
    switchRuntime.mockImplementationOnce(() => gate.promise);
    expect(service.start(plan.id).state).toBe('running');
    await vi.waitFor(() => expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1));
    expect(observer.get()?.targets.map(t => t.state)).toEqual(['running', 'ready']);
    const revision = store.kvGetSync<{revision: number}>(recordKey(plan.id))!.revision;
    expect(observer.start(plan.id).state).toBe('running');
    expect(store.kvGetSync<{revision: number}>(recordKey(plan.id))!.revision).toBe(revision);
    expect(() => observer.start(other.id)).toThrow(plan.id);
    await expect(observer.plan(commit)).rejects.toThrow(plan.id);
    await expect(observer.reconcile(plan.id)).rejects.toThrow('original writer');
    gate.resolve();
    await vi.waitFor(() => expect(observer.get(plan.id)?.state).toBe('succeeded'));
    expect(driver.activateManagedRollout.mock.calls.map(([target]) => target.host)).toEqual(['b','a']);
    expect(service.start(plan.id).state).toBe('succeeded');
  });

  it.each([false, true])('keeps an interrupted stage request bound to its original recipient (legacy %s)', async legacy => {
    const { service, observer, nodes, driver, proof, store } = fixture();
    const gate = Promise.withResolvers<ManagedRolloutObservation>();
    driver.inspectManagedRollout.mockImplementationOnce(() => gate.promise);
    const request = await service.plan(commit, ['a'], undefined, true);
    await vi.waitFor(() => expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(1));
    const key = recordKey(request.id);
    const admitted = store.kvGetSync<{ stageEndpoints?: (string | null)[]; writer: { token: string; pid: number; started: number; birth: null } }>(key)!;
    expect(admitted.stageEndpoints?.[0]).toContain('pin-a');
    expect(JSON.stringify(admitted)).not.toContain('must-not-persist');
    if (legacy) delete admitted.stageEndpoints;
    admitted.writer = { token: 'cccccccc-cccc-4ccc-accc-cccccccccccc', pid: process.pid, started: performance.timeOrigin - 1000, birth: null };
    store.kvSetSync(key, admitted);
    nodes.nodeToDeployTarget.mockResolvedValue({ host: 'replacement', expectedHostFingerprint: 'pin-new' });
    await observer.plan(commit, ['a'], request.id, true);
    await vi.waitFor(() => expect(observer.get(request.id)?.state).toBe('blocked'));
    expect(observer.get(request.id)?.targets[0]?.reason).toMatch(legacy ? /no recorded recipient/ : /endpoint changed/);
    expect(driver.inspectManagedRollout).toHaveBeenCalledTimes(1);
    gate.resolve(proof('a'));
    await vi.waitFor(() => expect(service.activeCount()).toBe(0));
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('refuses an endpoint rebinding before dispatch and stops immediately after a confirmed rollback', async () => {
    const { service, switchRuntime, observer, driver, nodes } = fixture();
    const plan = await ready(service, commit);
    nodes.nodeToDeployTarget.mockResolvedValueOnce({ host: 'replacement', expectedHostFingerprint: 'pin-a' });
    service.start(plan.id);
    await vi.waitFor(() => expect(observer.get(plan.id)?.state).toBe('failed'));
    expect(observer.get(plan.id)?.targets[0]?.reason).toMatch(/changed after plan/);
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    const next = await ready(service, commit);
    switchRuntime.mockRejectedValueOnce(new ManagedRolloutFailure('Rollback confirmed', 'rolled-back'));
    service.start(next.id);
    await vi.waitFor(() => expect(observer.get()?.targets.map(t => t.state)).toEqual(['rolled-back', 'ready']));
    expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1);
  });

  it('releases the fleet after a pre-dispatch refusal and keeps other targets eligible for a fresh plan', async () => {
    const { service, observer, driver, switchRuntime } = fixture();
    const first = await ready(service, commit, ['a', 'b']);
    driver.activateManagedRollout.mockRejectedValueOnce(new Error('Application inventory has changed'));
    service.start(first.id);
    await vi.waitFor(() => expect(observer.get(first.id)?.state).toBe('failed'));
    expect(observer.get(first.id)?.targets[0]?.reason).toMatch(/not dispatched.*inventory/i);
    expect(switchRuntime).not.toHaveBeenCalled();
    expect((await ready(observer, commit, ['b'])).state).toBe('planned');
  });

  it('checks authority again under the host lease, before writing a dispatch or changing the node', async () => {
    const { service, switchRuntime, observer } = fixture();
    const plan = await ready(service, commit, ['a']);
    const check = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('Session revoked'));
    service.start(plan.id, check);
    await vi.waitFor(() => expect(observer.get(plan.id)?.state).toBe('failed'));
    expect(switchRuntime).not.toHaveBeenCalled();
    expect(observer.get(plan.id)?.targets[0]?.reason).toMatch(/not dispatched.*revoked/i);
  });

  it('reports a proven unchanged selection separately from a completed reverse handoff', async () => {
    const { service, driver, switchRuntime } = fixture();
    const plan = await ready(service, commit, ['a']);
    switchRuntime.mockRejectedValueOnce(Error('Connection lost after dispatch'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('uncertain'));
    driver.reconcileManagedRollout.mockResolvedValueOnce('unchanged');
    const reconciled = await service.reconcile(plan.id);
    expect(reconciled.targets[0]).toMatchObject({ state: 'failed', reason: expect.stringMatching(/original runtime/) });
    expect(switchRuntime).toHaveBeenCalledTimes(1);
  });

  it('keeps a lost reply fenced until the pinned node returns terminal evidence and never resumes remaining targets', async () => {
    const { service, switchRuntime, observer, driver } = fixture();
    const plan = await ready(service, commit);
    switchRuntime.mockRejectedValueOnce(new Error('RPC disconnected'));
    service.start(plan.id);
    await vi.waitFor(() => expect(observer.get(plan.id)?.state).toBe('uncertain'));
    await expect(observer.plan(commit)).rejects.toThrow(plan.id);
    driver.reconcileManagedRollout.mockRejectedValueOnce(new Error('Native handoff has not settled'));
    await expect(observer.reconcile(plan.id)).rejects.toThrow('not settled');
    expect(observer.get(plan.id)?.state).toBe('uncertain');
    // Two reconcilers can observe. Only one transaction may clear the intent.
    const attempts = await Promise.allSettled([observer.reconcile(plan.id), service.reconcile(plan.id)]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(observer.get(plan.id)?.targets.map(t => t.state)).toEqual(['succeeded','ready']);
    expect(observer.get(plan.id)?.state).toBe('failed');
    expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1);
    expect((await ready(observer, commit)).state).toBe('planned');
  });

  it('recovers interrupted post-dispatch journal writes without requiring a controller restart', async () => {
    const { service, switchRuntime, driver, store, logger } = fixture();
    const plan = await ready(service, commit, ['b']);
    const gate = Promise.withResolvers<void>();
    switchRuntime.mockImplementationOnce(() => gate.promise);
    service.start(plan.id);
    await vi.waitFor(() => expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1));
    const unavailable = vi.spyOn(store, 'kvUpdateSync').mockImplementation(() => { throw Error('disk full'); });
    gate.resolve();
    await vi.waitFor(() => expect(service.activeCount()).toBe(0));
    expect(logger.error).toHaveBeenCalled();
    unavailable.mockRestore();
    expect(service.get()?.state).toBe('uncertain');
    expect((await service.reconcile(plan.id)).state).toBe('succeeded');
    expect(driver.activateManagedRollout).toHaveBeenCalledTimes(1);
  });

  it('rechecks completed-before-planning targets and refuses incomplete evidence or stale writers', async () => {
    const { service, driver, proof, store } = fixture();
    driver.inspectManagedRollout.mockImplementation(async t => ({ ...proof(t.host), previous: candidate }));
    const plan = await ready(service, commit, ['a']);
    expect(plan.targets[0]?.state).toBe('current');
    driver.reconcileManagedRollout.mockRejectedValueOnce(new Error('Observed kernel selection cannot be attributed to this plan'));
    service.start(plan.id);
    await vi.waitFor(() => expect(service.get()?.state).toBe('failed'));
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    driver.inspectManagedRollout.mockResolvedValueOnce({ ...proof('a'), appsDigest: '' });
    expect((await ready(service, commit, ['a'])).state).toBe('blocked');
    store.kvSetSync('fleet:kernel:v1:index', { latest: plan.id, active: 0 });
    await expect(service.plan(commit)).rejects.toThrow('Corrupt');
    expect(() => service.get()).toThrow('Corrupt');
  });

  it('stops before the next target when the administrator loses authority mid-rollout', async () => {
    const { service, driver, switchRuntime } = fixture();
    const plan = await ready(service, commit);
    let authorized = true;
    switchRuntime.mockImplementationOnce(async () => { authorized = false; });
    const revalidate = async () => { if (!authorized) throw Error('Session revoked'); };
    service.start(plan.id, revalidate);
    await vi.waitFor(() => expect(service.get()?.state).toBe('failed'));
    expect(driver.activateManagedRollout.mock.calls.map(([target]) => target.host)).toEqual(['a']);
    expect(service.get()?.targets[1]?.reason).toContain('revoked');
  });

  it('does not replay a saved dispatch after PID reuse and requires independent evidence before unblocking', async () => {
    const { service, observer, driver, store } = fixture();
    const plan = await ready(service, commit, ['b']);
    const key = recordKey(plan.id);
    const original = store.kvGetSync<{ rollout: typeof plan }>(key)!;
    original.rollout.state = 'running';
    original.rollout.targets[0]!.state = 'running';
    const writer = { token: 'f7c8e9c4-0d96-4bf9-ab32-42d44d824981', pid: process.pid, started: performance.timeOrigin - 1000, birth: null };
    store.kvSetSync(key, { ...original, writer });
    store.kvSetSync('fleet:kernel:v1:index', { latest: plan.id, active: plan.id });
    expect(observer.get()?.state).toBe('uncertain');
    expect(observer.start(plan.id).state).toBe('uncertain');
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    await expect(observer.plan(commit)).rejects.toThrow(plan.id);
    expect((await ready(observer, commit, ['a'])).state).toBe('planned');
    expect(store.kvGetSync(key)).toEqual({ ...original, writer });
    driver.reconcileManagedRollout.mockResolvedValueOnce('rolled-back');
    expect((await observer.reconcile(plan.id)).targets[0]?.state).toBe('rolled-back');
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    store.kvSetSync(key, { ...original, writer: { ...writer, pid: 0 } });
    expect(() => observer.get(plan.id)).toThrow('Corrupt');
  });

  it('keeps a live legacy rollout writer fenced until native death is established', async () => {
    const { service, observer, driver, store } = fixture();
    const worker = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(worker, 'close');
    cleanups.push(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM'); await closed; });
    await once(worker.stdout!, 'data');
    const life = readProcessLifetime(worker.pid!);
    expect(life.state).toBe('alive');
    if (life.state !== 'alive') throw Error('Private worker identity unavailable');
    const plan = await ready(service, commit, ['b']);
    const key = recordKey(plan.id);
    const record = store.kvGetSync<{ rollout: typeof plan }>(key)!;
    record.rollout.state = 'running'; record.rollout.targets[0]!.state = 'running';
    for (const birth of [life.identity, 'Mon Nov 2 01:00:00 2026', null, 'unverified']) {
      store.kvSetSync(key, { ...record, writer: { token: 'f7c8e9c4-0d96-4bf9-ab32-42d44d824981', pid: worker.pid, started: 1, birth } });
      store.kvSetSync('fleet:kernel:v1:index', { latest: plan.id, active: plan.id });
      expect(observer.get(plan.id)?.state).toBe('running');
      await expect(observer.plan(commit, ['a'])).rejects.toThrow(plan.id);
      await expect(observer.reconcile(plan.id)).rejects.toThrow();
    }
    worker.kill('SIGTERM'); await closed;
    expect(observer.get(plan.id)?.state).toBe('uncertain');
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
    expect(driver.reconcileManagedRollout).not.toHaveBeenCalled();
  });

  it('never plans or dispatches outside controller authority, including authority lost after review', async () => {
    const { service, driver, authority } = fixture();
    authority.mockImplementationOnce(() => { throw Error('Elected controller has no cross-node fence'); });
    await expect(service.plan(commit)).rejects.toThrow('cross-node fence');
    expect(driver.inspectManagedRollout).not.toHaveBeenCalled();
    const plan = await ready(service, commit);
    authority.mockImplementation(() => { throw Error('Controller is handing off'); });
    expect(() => service.start(plan.id)).toThrow('handing off');
    expect(service.get()?.state).toBe('planned');
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });

  it('exposes reads via the effective policy and revalidates a live administrator and mandatory audit before every dispatch', async () => {
    const { service, driver } = fixture();
    const audit = { record: vi.fn(async () => {}) };
    const auth = { validateSession: vi.fn(async () => ({ id: 'u', role: 'operator' })) };
    const rpc = new NodeManagerRpcService({} as never, audit as never, undefined, auth as never);
    rpc.setKernelRolloutService(service);
    for (const method of ['listKernelBuilds','planKernelRollout','startKernelRollout','reconcileKernelRollout','reconcileSupersededKernelRollout','inspectLegacyStageFence']) {
      expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, method)?.roles).toEqual(['admin']);
    }
    expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'getKernelRollout')?.roles).toEqual(['admin','operator','viewer','service_role']);
    const context = { userId: 'u', roles: ['admin'], metadata: { sessionId: 'session' } } as never;
    await expect(runWithAuth(context, () => rpc.planKernelRollout({ commit }))).rejects.toThrow('required role');
    expect(audit.record).not.toHaveBeenCalled();
    auth.validateSession.mockResolvedValue({ id: 'u', role: 'admin' });
    const plan = await runWithAuth(context, () => rpc.planKernelRollout({ commit }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ resourceId: plan.id }), true);
    await vi.waitFor(() => expect(service.get(plan.id)?.state).toBe('planned'));
    audit.record.mockRejectedValueOnce(Error('audit unavailable'));
    await expect(runWithAuth(context, () => rpc.startKernelRollout({ id: plan.id }))).rejects.toThrow('audit unavailable');
    expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  });
});


it('rechecks the live administrator and exact registered endpoint after fence inspection', async () => {
  const target = { registrationId: 'node', label: 'test node', host: 'example', sshPort: 22, expectedHostFingerprint: 'test-pin' };
  const resolve = vi.fn().mockResolvedValue(target);
  const auth = { validateSession: vi.fn().mockResolvedValue({ id: 'u', role: 'admin' }) };
  const service = new NodeManagerRpcService({ nodeToDeployTarget: resolve } as never, undefined, undefined, auth as never);
  const inspect = vi.fn().mockResolvedValue({
    ...stageFenceRecipient(target), inspectorArtifact: 'e'.repeat(64), state: 'unresolved-legacy-stage',
  });
  service.setRemoteDeployer({ inspectLegacyStageFence: inspect } as never);
  const principal = { userId: 'u', roles: ['admin'], metadata: { sessionId: 'session' } } as never;
  const read = () => runWithAuth(principal, () => service.inspectLegacyStageFence({ nodeId: 'node', inspectorArtifact: 'e'.repeat(64) }));
  await expect(read()).resolves.toMatchObject({ nodeId: 'node' });
  expect(auth.validateSession).toHaveBeenCalledTimes(2);
  for (const changed of [{ sshPort: 23 }, { expectedHostFingerprint: 'different' }, { registrationId: 'different' }]) {
    resolve.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, ...changed });
    await expect(read()).rejects.toThrow('Registered recipient changed');
  }
  auth.validateSession.mockResolvedValueOnce({ id: 'u', role: 'admin' }).mockResolvedValueOnce(null);
  await expect(read()).rejects.toThrow('Session expired');
  auth.validateSession.mockResolvedValueOnce({ id: 'u', role: 'operator' });
  const prior = inspect.mock.calls.length;
  await expect(read()).rejects.toThrow('required role');
  expect(inspect).toHaveBeenCalledTimes(prior);
});

it('recovers the first fence observation from SQLite after a lost response and binds it to the same administrator and complete endpoint', async () => {
  const { service, observer, store } = fixture();
  const target = { registrationId: 'node', label: 'test', host: 'machine.test', sshPort: 22, username: 'root',
    daemonPort: 9700, expectedHostFingerprint: 'fixture-pin', password: 'fixture-credential' };
  const resolve = vi.fn().mockResolvedValue(target);
  const auth = { validateSession: vi.fn().mockResolvedValue({ id: 'u', role: 'admin' }) };
  const rpc = new NodeManagerRpcService({ nodeToDeployTarget: resolve } as never, undefined, undefined, auth as never);
  const scope = { ...stageFenceRecipient(target), inspectorArtifact: 'e'.repeat(64) };
  const live = { ...scope, state: 'unresolved-legacy-stage' as const, machineIdSha256: '3'.repeat(64), bootId: randomUUID(),
    commandId: randomUUID(), leaseSha256: '1'.repeat(64), executionSha256: '2'.repeat(64), timeoutMs: 500 };
  const inspect = vi.fn().mockResolvedValue(live);
  rpc.setRemoteDeployer({ inspectLegacyStageFence: inspect } as never);
  rpc.setKernelRolloutService(service);
  const request = { nodeId: target.registrationId, inspectorArtifact: scope.inspectorArtifact, recordId: randomUUID() };
  const read = (userId = 'u', params = request) => runWithAuth({ userId, roles: ['admin'], metadata: { sessionId: 'session' } } as never,
    () => rpc.inspectLegacyStageFence(params));
  const first = await read();
  expect(first).toEqual({ ...live, record: { id: request.recordId, actorId: 'u', at: expect.any(String) } });
  expect(JSON.stringify(first)).not.toMatch(/machine\.test|fixture-credential/);

  // A new controller connection can return this evidence even when the machine is unavailable.
  rpc.setKernelRolloutService(observer);
  inspect.mockRejectedValue(Error('target unavailable'));
  await expect(read()).resolves.toEqual(first);
  await expect(read('u', { ...request, recordId: randomUUID() })).rejects.toThrow('target unavailable');
  for (const change of [{ host: 'another.test' }, { sshPort: 2200 }, { username: 'other' }, { daemonPort: 9701 }, { expectedHostFingerprint: 'other' }]) {
    resolve.mockResolvedValueOnce({ ...target, ...change });
    await expect(read()).rejects.toThrow('another administrator, registered endpoint or inspector');
  }
  await expect(read('u', { ...request, inspectorArtifact: 'a'.repeat(64) })).rejects.toThrow('another administrator');
  auth.validateSession.mockResolvedValueOnce({ id: 'other', role: 'admin' });
  await expect(read('other')).rejects.toThrow('another administrator');
  auth.validateSession.mockResolvedValueOnce(null);
  await expect(read()).rejects.toThrow('Session expired');
  expect(inspect).toHaveBeenCalledTimes(2);

  // Two initially missing reads can finish on different boots. Only the first insert survives.
  store.initSync().exec("CREATE TRIGGER no_evidence_update BEFORE UPDATE ON state_kv BEGIN SELECT RAISE(ABORT, 'receipt was rewritten'); END");
  expect(observer.stageFenceEvidence(request.recordId, 'u', scope, live)).toEqual(first);
  expect(() => observer.stageFenceEvidence(request.recordId, 'u', scope, { ...live, bootId: randomUUID() })).toThrow('different machine evidence');
  expect(observer.stageFenceEvidence(request.recordId, 'u', scope)).toEqual(first);
  expect(service.get()).toBeNull();
});

it('retains historical rollout evidence without granting missing backup cancellation authority', async () => {
  const { service, store, driver } = fixture();
  const plan = await ready(service, commit, ['a']);
  const historical = store.kvGetSync<{ rollout: import('../../src/shared/dto/nodes.js').KernelRollout;
    observations: Array<{ preflight: Partial<ManagedRolloutObservation> }> }>(recordKey(plan.id))!;
  delete historical.observations[0]!.preflight.admission;
  delete historical.rollout.targets[0]!.backupOperations;
  store.kvSetSync(recordKey(plan.id), historical);
  expect(service.get(plan.id)?.state).toBe('planned');
  expect(() => service.start(plan.id)).toThrow('historical plan has no reviewed backup admission');
  expect(driver.activateManagedRollout).not.toHaveBeenCalled();
  historical.rollout.state = 'succeeded'; historical.rollout.targets[0]!.state = 'succeeded';
  store.kvSetSync(recordKey(plan.id), historical);
  expect(service.get(plan.id)?.state).toBe('succeeded');
});

it('exposes exactly the backup attempts bound by each durable node plan', async () => {
  const { service, driver, proof } = fixture();
  const backup = { protocol: 1 as const, id: 'reviewed-backup', kind: 'backup', state: 'running' as const, revision: 4,
    resources: [{ kind: 'database', project: 'one', stack: 'dev', name: 'ledger' }], inputDigest: 'd'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z' };
  driver.inspectManagedRollout.mockImplementation(async target => {
    const observed = proof(target.host); observed.admission.backups = [backup]; return observed;
  });
  const plan = await ready(service, commit, ['a']);
  expect(plan.targets[0]!.backupOperations).toEqual([backup]);
  expect(service.get(plan.id)?.targets[0]!.backupOperations).toEqual([backup]);
  expect(driver.activateManagedRollout).not.toHaveBeenCalled();
});

it('authorizes each cold stage phase against the recorded administrator and registered recipient before dispatch', async () => {
  const { service } = fixture();
  const target = { registrationId:'node', host:'test.example', expectedHostFingerprint:'fixture-pin', label:'fixture' };
  const pin = vi.fn().mockReturnValue('pinned-enrollment');
  const auth = { validateSession: vi.fn().mockResolvedValue({id:'u',role:'admin'}) };
  const audit = { record:vi.fn(async () => {}) };
  const rpc = new NodeManagerRpcService({nodeToDeployTarget:vi.fn(async () => target),meshIdentity:pin} as never,audit as never,undefined,auth as never);
  const request = {action:'prepare' as const, nodeId:target.registrationId, recordId:randomUUID(),inspectorArtifact:'e'.repeat(64)};
  const scope = {...stageFenceRecipient(target),inspectorArtifact:request.inspectorArtifact};
  const live = {...scope,state:'unresolved-legacy-stage' as const,machineIdSha256:'3'.repeat(64),bootId:randomUUID(),
    commandId:randomUUID(),leaseSha256:'1'.repeat(64),executionSha256:'2'.repeat(64),timeoutMs:500};
  const native = vi.fn(async (_target, _inspector, request, before) => { await before(); return request; });
  rpc.setRemoteDeployer({recoverLegacyStageFence:native} as never); rpc.setKernelRolloutService(service);
  const recover = (userId='u') => runWithAuth({userId,roles:['admin'],metadata:{sessionId:'session'}} as never,()=>rpc.recoverLegacyStageFence(request));
  await expect(recover()).rejects.toThrow('recorded observation');
  expect(native).not.toHaveBeenCalled();
  service.stageFenceEvidence(request.recordId,'u',scope,live);
  auth.validateSession.mockResolvedValue({id:'other',role:'admin'});
  await expect(recover('other')).rejects.toThrow('another administrator');
  auth.validateSession.mockResolvedValue({id:'u',role:'admin'});
  audit.record.mockRejectedValueOnce(Error('audit unavailable'));
  await expect(recover()).rejects.toThrow('audit unavailable');
  expect(native).not.toHaveBeenCalled();
  pin.mockReturnValueOnce('pinned-enrollment').mockReturnValueOnce('pinned-enrollment').mockReturnValueOnce('replacement');
  await expect(recover()).rejects.toThrow('registered stage recipient changed');
  const accepted=await recover();
  expect(accepted).toMatchObject({recordId:request.recordId,scope:expect.stringMatching(/^[0-9a-f]{64}$/),observation:{commandId:live.commandId}});
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH,NodeManagerRpcService.prototype,'recoverLegacyStageFence').roles).toEqual(['admin']);
  expect(service.get()).toBeNull();
});
