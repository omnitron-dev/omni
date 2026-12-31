import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { assertRuntimeConsoleStartup, runtimeUpdateActions, verifyRuntimeUpdateTarget } from '../../src/daemon/runtime-update-host.js';
import { sealRuntimeArtifact } from '../../src/shared/runtime-artifact.js';
import { consoleConfigIdentity } from '../../src/webapp/console-allocation.js';
import { consoleContainerName } from '../../src/webapp/console-container.js';
import * as native from '../../src/infrastructure/container-runtime.js';
import type { ContainerState } from '../../src/infrastructure/types.js';
import { RuntimeObservationPending, RuntimeObservationUnconfirmed, observeRuntimeUntil } from '../../src/daemon/runtime-observation.js';
import { readRuntimeUpdateReceipt, runRuntimeUpdate, runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import type { RuntimeUpdateActions } from '../../src/daemon/runtime-update.js';
import type { ConsoleReservationRequest } from '../../src/daemon/console-reservation.js';
import type { RuntimeUpdatePlan, RuntimeUpdateStatusObservation } from '../../src/shared/dto/runtime-update.js';
import type { BackendRuntimeStatus } from '../../src/shared/dto/backend.js';

vi.mock('../../src/infrastructure/container-runtime.js', async original => ({
  ...await original<typeof import('../../src/infrastructure/container-runtime.js')>(), getContainerState: vi.fn(),
}));
const homes: string[] = [];
afterEach(async () => { for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true }); });

function planFor(instance = '/isolated-fixture'): RuntimeUpdatePlan {
  return { protocol: 1, instance, stackAdmissionProtocol: 1, backupOperations: [],
    target: { artifact: 'b'.repeat(64), commit: 'b'.repeat(40) },
    before: { backend: 'a'.repeat(64), owner: 'a'.repeat(64), guardian: 'a'.repeat(64), backendCommit: 'a'.repeat(40), ownerCommit: 'a'.repeat(40),
      console: 'c'.repeat(64), consoleCommit: 'c'.repeat(40), scope: 'user', ownerId: 'previous', ownerPid: 1, guardianPid: 2,
      backendPid: 3, ownerLifetime: 'fixture', revision: 1, retiredPids: [] },
    stacks: [], excluded: [], watches: [], infrastructure: { schemaScope: 'node', digest: 'd'.repeat(64), containers: [], database: null } };
}

function statusFor(plan: RuntimeUpdatePlan, direction: 'target' | 'previous', state: 'pending' | 'ready' | 'unconfirmed'): RuntimeUpdateStatusObservation {
  return { pid: 100, execution: { recovery: { status: 'ready', at: new Date(0).toISOString(), reason: null },
    consoleStartup: { state, required: true, review: { digest: runtimeUpdatePlanDigest(plan), direction },
      reason: state === 'unconfirmed' ? 'Console publication reply lost' : null } } as BackendRuntimeStatus,
    apps: [], appsTotal: 0, appsOnline: 0 };
}

it.each(['target', 'previous'] as const)('distinguishes recovery readiness from Console acceptance during %s', direction => {
  const plan = planFor();
  expect(() => assertRuntimeConsoleStartup(statusFor(plan, direction, 'ready'), plan, direction)).not.toThrow();
  expect(() => assertRuntimeConsoleStartup(statusFor(plan, direction, 'pending'), plan, direction)).toThrow(RuntimeObservationPending);
  expect(() => assertRuntimeConsoleStartup(statusFor(plan, direction, 'unconfirmed'), plan, direction)).toThrow(RuntimeObservationUnconfirmed);
});

it.each(['digest', 'direction'] as const)('refuses a ready startup from a different %s without declaring a known native failure', changed => {
  const plan = planFor(), status = statusFor(plan, 'target', 'ready');
  if (changed === 'digest') status.execution!.consoleStartup!.review!.digest = 'f'.repeat(64);
  else status.execution!.consoleStartup!.review!.direction = 'previous';
  expect(() => assertRuntimeConsoleStartup(status, plan, 'target')).toThrow(RuntimeObservationUnconfirmed);
});

it('does not retry an unconfirmed Console or erase the original reason', async () => {
  const plan = planFor(), read = vi.fn(async () => assertRuntimeConsoleStartup(statusFor(plan, 'target', 'unconfirmed'), plan, 'target'));
  await expect(observeRuntimeUntil(read, 1000, 'Console acceptance', 1)).rejects.toThrow('Console publication reply lost');
  expect(read).toHaveBeenCalledOnce();
});

it('allows an older status to proceed to the mandatory independent native Console verification', () => {
  const plan = planFor(), status = statusFor(plan, 'target', 'ready');
  delete status.execution!.consoleStartup;
  expect(() => assertRuntimeConsoleStartup(status, plan, 'target')).not.toThrow();
});

async function reserveFixture() {
  const instance = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'console-reservation-')));
  homes.push(instance);
  const directory = path.join(instance, 'runtime/local-updates');
  const plan = planFor(instance);
  plan.consolePublication = { containerId: '1'.repeat(64), port: 9800, address: '127.0.0.1',
    configuration: { device: '4', inode: '8', sha256: '2'.repeat(64) } };
  const id = '3'.repeat(64);
  const reserve = vi.fn(async (_request: ConsoleReservationRequest, _observe: boolean) => id);
  const discard = vi.fn(async () => {});
  const actions: RuntimeUpdateActions = {
    prepare: vi.fn(async () => structuredClone(plan)),
    consoleReservation: { reserve, discard },
    admit: vi.fn(async () => {}), releaseAdmission: vi.fn(async () => {}), prepareConsole: vi.fn(async () => {}),
    retireConsole: vi.fn(async () => {}), validateStop: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    start: vi.fn(async () => {}), assertStopped: vi.fn(async () => {}), canRestore: vi.fn(async () => false),
    withRollbackAdmission: async (_, _owner, stop) => stop(), validateRestore: vi.fn(async () => {}),
    captureForRollback: vi.fn(async () => plan.before),
    accept: vi.fn(async () => ({ backend: plan.target.artifact, owner: plan.target.artifact, guardian: plan.target.artifact,
      ownerId: 'target', console: plan.target, stacks: [], watches: [] })),
  };
  const request = (operation: 'reserve' | 'discard') => runRuntimeUpdate({ actions, directory, operation });
  const prepare = () => runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  const apply = (digest: string) => runRuntimeUpdate({ actions, directory, operation: 'apply', digest });
  return { plan, actions, directory, reserve, discard, request, prepare, apply, id };
}

it('requires matching fresh Console probes across HTTP before shutdown without a retry', async ({ onTestFinished }) => {
  const { plan } = await reserveFixture();
  const home = plan.instance, publication = plan.consolePublication!;
  const stage = path.join(home, 'stage'), cli = path.join(stage, 'packages/0/dist/cli');
  const web = path.join(stage, 'packages/0/webapp/dist');
  const config = path.join(home, 'webapp/nginx/nginx.conf');
  for (const dir of [cli, web, path.dirname(config)]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(config, 'fixture');
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ webapp: true }));
  publication.configuration = await consoleConfigIdentity(home);
  const stamp = { commit: plan.before.consoleCommit!, dirty: false, builtAt: new Date().toISOString() };
  for (const dir of [path.dirname(cli), web]) await fs.writeFile(path.join(dir, 'BUILD.json'), JSON.stringify(stamp));
  await fs.writeFile(path.join(cli, 'omnitron.js'), '// fixture');
  await fs.writeFile(path.join(stage, 'node'), 'fixture', { mode: 0o700 });
  plan.before.console = (await sealRuntimeArtifact(stage, 1)).sha256;
  const root = path.join(home, 'runtime/releases', plan.before.console);
  await fs.mkdir(path.dirname(root), { recursive: true });
  await fs.rename(stage, root);
  const call = vi.fn(async () => { throw Error('Reached infrastructure review'); });
  const run = vi.fn(async () => { throw Error('Unexpected command'); });
  const actions = await runtimeUpdateActions({ runtime: await verifyRuntimeUpdateTarget(root), instance: home, call, run });
  const check = () => actions.validateStop(plan.before, plan);
  const now = Date.now();
  const healthy: ContainerState = {
    name: consoleContainerName(home), image: 'fixture', status: 'running', containerId: publication.containerId,
    startedAt: new Date(now - 120000).toISOString(), health: 'healthy',
    healthCheck: { completedAt: new Date(now).toISOString(), exitCode: 0 },
    portBindings: { '80/tcp': [{ port: publication.port, address: publication.address }] },
    mounts: [{ target: '/usr/share/nginx/html', source: path.join(root, 'packages/0/webapp/dist'), readOnly: true },
      { target: '/etc/nginx/nginx.conf', source: config, readOnly: true }],
  };
  const inspect = vi.mocked(native.getContainerState).mockResolvedValue(healthy);
  const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(stamp));
  onTestFinished(() => { inspect.mockReset(); http.mockRestore(); });
  const failed = { ...healthy, healthCheck: { completedAt: new Date(now).toISOString(), exitCode: -1 } };
  inspect.mockResolvedValueOnce(failed);
  await expect(check()).rejects.toThrow('fresh successful native probe');
  expect(inspect).toHaveBeenCalledOnce();
  expect(http).not.toHaveBeenCalled();
  for (const changed of [failed, { ...healthy, healthCheck: undefined },
    { ...healthy, healthCheck: { completedAt: new Date(now - 90000).toISOString(), exitCode: 0 } },
    { ...healthy, containerId: 'e'.repeat(64) }, { ...healthy, startedAt: new Date(now - 1000).toISOString() }]) {
    inspect.mockClear().mockResolvedValueOnce(healthy).mockResolvedValueOnce(changed);
    http.mockClear();
    await expect(check()).rejects.toThrow(/native probe|identity or health|generation/);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(http).toHaveBeenCalledOnce();
  }
  expect(call).not.toHaveBeenCalled();
  await expect(check()).rejects.toThrow('Reached infrastructure review');
  expect(call).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

async function retiredFixture(count: number) {
  const fixture = await reserveFixture();
  const { directory, actions, plan } = fixture;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const receipts = new Map<string, { archive: string; contents: string; plan: RuntimeUpdatePlan }>();
  async function write(planToWrite: RuntimeUpdatePlan, current: boolean, sequence: number, issued = false, nonce?: string) {
    const digest = runtimeUpdatePlanDigest(planToWrite);
    const creation = nonce ?? '12345678-1234-4321-8888-' + String(sequence).padStart(12, '0');
    const archive = path.join(directory, current ? 'current.json' : digest + '.json');
    const contents = JSON.stringify({ protocol: 1, plan: planToWrite, digest, phase: 'aborted', updatedAt: now,
      phaseEnteredAt: { draining: now, aborted: now },
      consoleAllocation: { target: { startedAt: now, ...(issued && { creation }) } },
      ...(!current && { consoleCleanup: { creation } }) });
    await fs.writeFile(archive, contents, { mode: 0o600 });
    if (!current) receipts.set(creation, { archive, contents, plan: planToWrite });
  }
  await write({ ...plan, target: { commit: '4'.repeat(40), artifact: '4'.repeat(64) } }, true, 0);
  const old = structuredClone(plan);
  old.before.console = '5'.repeat(64);
  old.before.consoleCommit = '5'.repeat(40);
  old.consolePublication!.containerId = '6'.repeat(64);
  old.target = { commit: '7'.repeat(40), artifact: '7'.repeat(64) };
  for (let i = 1; i <= count; i++) await write({ ...old, before: { ...old.before, revision: i } }, false, i);
  const observed = vi.fn(async (prior: RuntimeUpdatePlan, nonce: string) => {
    expect(prior).toEqual(receipts.get(nonce)?.plan);
    return true;
  });
  actions.retiredConsoleAbsent = observed;
  const visible = new Set<string>();
  vi.mocked(actions.releaseAdmission).mockImplementation(async (prior, digest, requested, defer) => {
    expect(requested).toBe(false);
    expect(digest).toBe(runtimeUpdatePlanDigest(prior));
    const creation = defer!.creation!;
    expect(prior).toEqual(receipts.get(creation)?.plan);
    return visible.has(creation) ? undefined : creation;
  });
  return { ...fixture, receipts, write, old, observed, visible };
}

it.each([1, 2])('retains %i revoked archives and cleans up each late arrival under its own identity', async count => {
  const { request, prepare, actions, receipts, reserve, observed, visible, id } = await retiredFixture(count);
  const held = await request('reserve');
  expect(held.containerId).toBe(id);
  expect(observed).toHaveBeenCalledTimes(count);
  const issued = reserve.mock.calls[0]![0];
  expect(receipts.has(issued.creation)).toBe(false);
  const first = await prepare();
  expect(first.plan.consoleReservation).toEqual({ creation: issued.creation, reservation: held.reservation, containerId: id });
  for (const { archive, contents } of receipts.values()) expect(await fs.readFile(archive, 'utf8')).toBe(contents);
  for (const [nonce, { archive }] of receipts) {
    visible.add(nonce);
    const later = await prepare();
    expect(later.digest).toBe(first.digest);
    expect(JSON.parse(await fs.readFile(archive, 'utf8')).consoleCleanup)
      .toEqual({ creation: nonce, completedAt: expect.any(String) });
  }
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(actions.admit).not.toHaveBeenCalled();
  expect(actions.stop).not.toHaveBeenCalled();
});

it('never hands an archived creation identity to the reservation host, even for observation', async () => {
  const { request, receipts, reserve, old, write } = await retiredFixture(0);
  await request('reserve');
  const creation = reserve.mock.calls[0]![0].creation;
  await write(old, false, 1, false, creation);
  expect(receipts.has(creation)).toBe(true);
  await expect(request('reserve')).rejects.toThrow('identity was revoked');
  expect(reserve).toHaveBeenCalledTimes(1);
});

it.each(['current', 'issued', 'target', 'commit', 'incumbent', 'publication', 'uncertain', 'conflict', 'missing host', 'forged'] as const)
  ('blocks an unresolved creation during reservation (%s)', async fault => {
    const { request, receipts, actions, old, observed, reserve, plan, directory, write } = await retiredFixture(1);
    const { archive } = [...receipts.values()][0]!;
    switch (fault) {
      case 'current': await fs.rename(archive, path.join(directory, 'current.json')); break;
      case 'issued': await write(old, false, 1, true); break;
      case 'target': plan.target.artifact = old.target.artifact; break;
      case 'commit': plan.target.commit = old.target.commit; break;
      case 'incumbent': plan.before.console = old.before.console; break;
      case 'publication': plan.consolePublication!.containerId = old.consolePublication!.containerId; break;
      case 'uncertain': observed.mockRejectedValueOnce(new Error('Docker unavailable')); break;
      case 'conflict': observed.mockResolvedValueOnce(false); break;
      case 'missing host': delete actions.retiredConsoleAbsent; break;
      case 'forged': await fs.rename(archive, path.join(directory, 'f'.repeat(64) + '.json')); break;
      default: throw Error('Unknown reservation fault');
    }
    await expect(request('reserve')).rejects.toThrow(/awaits cleanup|Docker unavailable|Invalid local update receipt/);
    expect(reserve).not.toHaveBeenCalled();
    expect(actions.admit).not.toHaveBeenCalled();
  });

it('reserves without pausing applications, then binds exactly once to a new PID inventory', async () => {
  const { plan, actions, directory, reserve, request, prepare, apply, id } = await reserveFixture();
  const before = await prepare();
  const reserved = await request('reserve');
  expect(await readRuntimeUpdateReceipt(directory)).toBeNull();
  expect(reserved).toMatchObject({ phase: 'reserved', containerId: id });
  expect(actions.admit).not.toHaveBeenCalled();
  expect(actions.prepareConsole).not.toHaveBeenCalled();
  expect(actions.stop).not.toHaveBeenCalled();
  await expect(apply(before.digest)).rejects.toThrow(/plan changed/);
  const next = await prepare();
  plan.before.retiredPids = [501];
  await expect(apply(next.digest)).rejects.toThrow(/plan changed/);
  const fresh = await prepare();
  expect(fresh.digest).not.toBe(next.digest);
  const creation = reserve.mock.calls[0]![0].creation;
  expect(fresh.plan.consoleReservation).toEqual({ creation, containerId: id, reservation: reserved.reservation });
  expect(actions.stop).not.toHaveBeenCalled();
  await expect(apply(fresh.digest)).resolves.toMatchObject({ phase: 'accepted' });
  await expect(apply(fresh.digest)).resolves.toMatchObject({ phase: 'accepted' });
  expect(actions.prepareConsole).toHaveBeenCalledExactlyOnceWith(fresh.plan, 'target', { creation, observeOnly: false });
  expect(actions.stop).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledTimes(1);
  await expect(request('discard')).rejects.toThrow(/No unassigned/);
});

it('only observes an uncertain creation and refuses a second ID or a changed incumbent', async () => {
  const { plan, actions, reserve, request, prepare, id } = await reserveFixture();
  reserve.mockRejectedValueOnce(new Error('lost Docker response'));
  await expect(request('reserve')).rejects.toThrow('lost Docker response');
  await expect(prepare()).rejects.toThrow(/pending Console/);
  const reserved = await request('reserve');
  expect(reserved.containerId).toBe(id);
  expect(reserve.mock.calls[1]).toEqual([reserve.mock.calls[0]![0], true]);
  reserve.mockResolvedValueOnce('4'.repeat(64));
  await expect(request('reserve')).rejects.toThrow(/identity changed/);
  plan.consolePublication!.containerId = '5'.repeat(64);
  await expect(request('reserve')).rejects.toThrow(/outstanding/);
  await expect(prepare()).rejects.toThrow(/pending Console/);
  expect(actions.admit).not.toHaveBeenCalled();
  expect(actions.stop).not.toHaveBeenCalled();
});

it('keeps a failed discard fenced, even after a checkout change', async () => {
  const { plan, actions, request, prepare, apply, discard, reserve } = await reserveFixture();
  const reserved = await request('reserve');
  const approved = await prepare();
  discard.mockRejectedValueOnce(new Error('unconfirmed removal'));
  plan.target.commit = 'f'.repeat(40);
  await expect(request('discard')).rejects.toThrow(/unconfirmed/);
  await expect(request('reserve')).rejects.toThrow(/outstanding/);
  await expect(apply(approved.digest)).rejects.toThrow(/pending Console/);
  await expect(request('discard')).resolves.toMatchObject({ ...reserved, phase: 'discarded' });
  await expect(apply(approved.digest)).rejects.toThrow(/plan changed/);
  expect((await request('reserve')).reservation).not.toBe(reserved.reservation);
  expect(reserve).toHaveBeenCalledTimes(2);
  expect(actions.stop).not.toHaveBeenCalled();
});

it('cannot reuse a reservation from an aborted plan', async () => {
  const { actions, reserve, request, prepare, apply, directory } = await reserveFixture();
  const held = await request('reserve');
  const reviewed = await prepare();
  vi.mocked(actions.prepareConsole).mockRejectedValueOnce(new Error('interrupted claim'));
  await expect(apply(reviewed.digest)).rejects.toThrow(/interrupted claim/);
  expect(await readRuntimeUpdateReceipt(directory)).toMatchObject({ phase: 'aborted' });
  expect(actions.releaseAdmission).toHaveBeenCalledWith(reviewed.plan, reviewed.digest, false, undefined,
    reserve.mock.calls[0]![0].creation);
  // A legacy recovery can record "aborted" after checking only the
  // destination journal. An unresolved source must still fence creation.
  vi.mocked(actions.releaseAdmission).mockRejectedValueOnce(new Error('unresolved source'));
  await expect(request('reserve')).rejects.toThrow('unresolved source');
  expect(reserve).toHaveBeenCalledTimes(1);
  const next = await prepare();
  expect(actions.releaseAdmission).toHaveBeenCalledTimes(3);
  expect(next.plan.consoleReservation).toBeUndefined();
  expect((await request('reserve')).reservation).not.toBe(held.reservation);
  expect(actions.admit).not.toHaveBeenCalled();
  expect(actions.stop).not.toHaveBeenCalled();
});

it('keeps an uncertain candidate available and restores only through an explicit exact-digest recovery', async () => {
  const instance = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'console-recovery-'))); homes.push(instance);
  const directory = path.join(instance, 'runtime/local-updates'), plan = planFor(instance);
  const accepted = { backend: plan.before.backend, owner: plan.before.owner, guardian: plan.before.guardian, ownerId: 'restored',
    console: { artifact: plan.before.console, commit: plan.before.consoleCommit }, stacks: [], watches: [] };
  const candidate = { ...plan.before, backend: plan.target.artifact, owner: plan.target.artifact, guardian: plan.target.artifact,
    ownerId: 'candidate', ownerPid: 10, guardianPid: 20, backendPid: 30 };
  let serving: 'target' | 'previous' = 'target';
  const effects: string[] = [];
  const actions: RuntimeUpdateActions = {
    prepare: async () => plan, prepareConsole: async () => { throw Error('Unexpected Console allocation for a legacy plan'); },
    admit: async () => {}, releaseAdmission: async () => {},
    retireConsole: async () => { throw Error('Unexpected Console retirement for a legacy plan'); },
    validateStop: vi.fn(async () => {}),
    withRollbackAdmission: async (_review, identity, stop) => { expect(identity).toEqual(candidate); return stop(); },
    stop: vi.fn(async identity => { effects.push('stop:' + identity.ownerId); }), assertStopped: async () => {},
    start: vi.fn(async destination => { serving = 'artifact' in destination ? 'target' : 'previous'; effects.push('start:' + serving); }),
    canRestore: vi.fn(async () => false), validateRestore: vi.fn(async () => {}),
    captureForRollback: vi.fn(async () => candidate),
    accept: vi.fn(async (_review, direction) => {
      expect(direction).toBe(serving);
      assertRuntimeConsoleStartup(statusFor(plan, direction, direction === 'target' ? 'unconfirmed' : 'ready'), plan, direction);
      return accepted;
    }),
  };
  const review = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await expect(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: review.digest })).rejects.toThrow(RuntimeObservationUnconfirmed);
  expect(await readRuntimeUpdateReceipt(directory)).toMatchObject({ phase: 'recovery-required', error: 'Console startup is unconfirmed: Console publication reply lost' });
  expect(effects).toEqual(['stop:previous', 'start:target']);
  expect(actions.canRestore).not.toHaveBeenCalled();
  expect(actions.captureForRollback).not.toHaveBeenCalled();
  await expect(runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest })).rejects.toThrow(RuntimeObservationUnconfirmed);
  expect(effects).toEqual(['stop:previous', 'start:target']);
  const restored = await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest });
  expect(restored).toMatchObject({ phase: 'rolled-back', acceptance: accepted, restoreAttempted: true, rollbackOwner: candidate });
  expect(actions.captureForRollback).toHaveBeenCalledExactlyOnceWith(plan);
  expect(effects).toEqual(['stop:previous', 'start:target', 'stop:candidate', 'start:previous']);
  expect(await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest })).toEqual(restored);
  expect(effects).toHaveLength(4);
});
