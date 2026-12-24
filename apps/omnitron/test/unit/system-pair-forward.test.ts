import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { ForwardOperation, IdleEvidence } from '../../src/commands/systemd-pair-worker.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { ExecutionJournal, writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import { checkForwardReceipt, forwardHash, forwardPlan, runForwardBoot } from '../../src/daemon/system-pair-forward.js';
import type { SystemPairUpdateOptions } from '../../src/daemon/system-pair-update.js';
import { claimColdStart, readColdBatch } from '../../src/project/cold-stack-start.js';
import { LocalReleaseSelection } from '../../src/project/local-release-selection.js';
import { ProjectRegistry } from '../../src/project/registry.js';
import type { RuntimeUpdateAcceptance, RuntimeUpdateOwner, RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../../src/shared/dto/runtime-update.js';
import { fixture, sha, stamp } from './system-pair-fixture.js';

// Only the host and the controller are simulated. Both SQLite stores, the
// execution grant, cold-start claims, retained configuration and locks are real.
const host = vi.hoisted(() => ({
  confirm: vi.fn(), status: vi.fn(), observe: vi.fn(), infrastructure: vi.fn(), installed: vi.fn(),
}));
vi.mock('../../src/daemon/system-pair-update.js', () => ({ observeForwardBoot: host.observe }));
vi.mock('../../src/daemon/system-pair-handoff.js', () => ({ verifyForwardInfrastructure: host.infrastructure }));
vi.mock('../../src/daemon/system-pair-releases.js', () => ({ verifyForwardReleases: host.installed }));
vi.mock('../../src/commands/service-resident-pair.js', () => ({ confirmUnclaimedOwner: host.confirm }));
vi.mock('../../src/daemon/private-control-client.js', () => ({
  privateControlClient: async () => ({ service: { status: host.status }, close: async () => {} }),
}));
vi.mock('../../src/daemon/managed-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/managed-runtime.js')>(),
  readManagedRuntime: async (home: string) => ({ scope: 'system', directory: path.join(home, 'execution'),
    cwd: path.join(home, 'managed'), owner: { artifact: sha('c') }, backend: { artifact: sha('c') } }),
}));
vi.mock('../../src/daemon/startup-config.js', async () => {
  const { DEFAULT_ECOSYSTEM } = await import('../../src/config/defaults.js');
  return { loadRegisteredStartupEcosystem: async () => ({ ...DEFAULT_ECOSYSTEM, apps: [] }) };
});
vi.mock('../../src/daemon/system-pair-update-observation.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/system-pair-update-observation.js')>(),
  assertNoSystemPairConsole: async () => {}, assertSystemPairAccount: async () => {},
}));

const boot = '01234567-0000-0000-0000-000000000001:';
const prior = { ownerPid: 61, ownerLifetime: boot + '2200', ownerId: randomUUID() };
const owner = { ownerPid: 81, ownerLifetime: boot + '3200', ownerId: randomUUID() };
const idle: IdleEvidence = { ownerPid: owner.ownerPid, ownerLifetime: owner.ownerLifetime,
  guardianPid: 82, guardianLifetime: boot + '3190', fenceSha256: sha('7'), operatorSha256: sha('8'),
  replaced: { pid: prior.ownerPid, lifetime: prior.ownerLifetime } };
const at = '2026-01-01T00:00:00.000Z';
let home: string;
let data: DaemonStateStore;
let installation: DaemonStateStore;

beforeEach(async () => {
  vi.resetAllMocks();
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'forward-pair-')));
  for (const dir of ['runtime', 'data']) await mkdir(path.join(home, dir), { mode: 0o700 });
  data = new DaemonStateStore(createNullLogger(), path.join(home, 'data/daemon-state.db'));
  installation = new DaemonStateStore(createNullLogger(), path.join(home, 'runtime/state.db'));
});
afterEach(async () => {
  await installation.dispose();
  await data.dispose();
  await rm(home, { recursive: true, force: true });
});

async function refusedPair() {
  const f = fixture(home, 1);
  const { directory, configuration, scopes, live } = f;
  for (const identity of [f.plan.before, live]) {
    identity.backend = f.plan.target.artifact;
    identity.backendCommit = f.plan.target.commit;
  }
  const target = f.plan.target.artifact;
  const selection = { protocol: 1, revision: live.revision, current: target, previous: sha('b'), bootstrap: target, selectedAt: at };
  installation.kvSetSync('runtime.selection', selection);
  const stack = configuration.stacks[0]!;
  const scope = scopes[0]!;
  stack.registeredAt = at;
  stack.review.selection = { release: 'fixture' };
  stack.review.targets[0]!.infrastructure = {
    protocol: 1, mode: 'preserve', scope, digest: sha('7'), checks: [], containers: [],
  };
  const releaseRoot = path.join(home, 'releases', '.installed', sha('d'), sha('5') + '-' + sha('a'));
  for (const entry of [...stack.entries, ...stack.launches])
    Object.assign(entry, { releaseRoot, cwd: releaseRoot, bootstrap: path.join(releaseRoot, 'dist', 'api.js') });
  data.upsertProjectSync({ name: scope.project, path: stack.path, added_at: at, last_seen: at });
  data.kvSetSync('project:' + scope.project + ':enabled-stacks', [scope.stack]);
  new LocalReleaseSelection(data, scope, at).select(0, stack.selection);
  data.kvSetSync('lifecycle:infrastructure:' + scope.project + '/' + scope.stack + ':' + at, { mode: 'preserve', review: stack.review.digest });
  configuration.registryDigest = ProjectRegistry.readRecoveryDigest(data.dbPath);
  const plan = await f.admission.review(f.plan);
  const digest = runtimeUpdatePlanDigest(plan);
  const current = path.join(directory, 'current.json'), archive = path.join(directory, digest + '.json');
  const record: RuntimeUpdateReceipt = { protocol: 1, digest, plan, phase: 'recovery-required', updatedAt: at,
    phaseEnteredAt: { draining: at, stopping: at, starting: at, verifying: at, failed: at, 'recovery-required': at },
    error: 'Retained infrastructure changed during replacement',
    recoveryError: 'Infrastructure changed while preparing to retire the system pair' };
  await writePrivateRecord(path.join(directory, 'prepared.json'), { protocol: 1, digest, plan });
  await writePrivateRecord(current, record);
  const journal = new ExecutionJournal(path.join(home, 'execution/controller.json'));
  const grant = (epoch: number, controllerId: string) => journal.write({ protocol: 1,
    owner: { id: owner.ownerId, pid: owner.ownerPid, startedAt: at }, grant: { ownerId: owner.ownerId, epoch, controllerId } });
  const claim = (id: string, member: RuntimeUpdateOwner) => claimColdStart(data, {
    direction: 'target', digest: id, scope, review: stack.review.digest!, ...member,
  });
  await grant(10, 'unclaimed');
  claim(digest, prior);
  const blocked = { pid: idle.guardianPid, ownerPid: owner.ownerPid, state: 'blocked', backendPid: null,
    operationPending: false, build: stamp(plan.target.commit) };
  host.confirm.mockResolvedValue({ ownerId: owner.ownerId, ownerLifetime: owner.ownerLifetime });
  host.status.mockResolvedValue(blocked);
  const acceptance: RuntimeUpdateAcceptance = {
    backend: target, owner: target, guardian: target, ownerId: owner.ownerId,
    console: { artifact: null, commit: null }, watches: [],
    stacks: plan.stacks.map(s => ({ ...s.runtimeScope, selection: s.selection,
      apps: s.apps.map(({ handleKey, health, release }) => ({ handleKey, generation: 'next', health, release })) })),
  };
  const serve = async (id: string) => {
    expect(installation.kvGetSync('runtime.lease')).toBeNull();
    expect(await readColdBatch(home)).toMatchObject({ digest: id, direction: 'target', phase: 'starting', artifact: target,
      configuration: plan.configuration!.sha256, stacks: plan.stacks });
    claim(id, owner);
    await grant(11, randomUUID());
    host.status.mockResolvedValue({ ...blocked, state: 'ready', backendPid: 83 });
  };
  const serving = { ...live, ...owner, guardianPid: idle.guardianPid, backendPid: 83, retiredPids: [82, 83, 84],
    owner: target, guardian: target, ownerCommit: plan.target.commit, processInventory: { epoch: 11, digest: sha('a') } };
  const observe = async (request: SystemPairUpdateOptions) => {
    await request.native.attest(serving);
    await request.native.attest(serving);
    return acceptance;
  };
  host.observe.mockImplementation(async (request: SystemPairUpdateOptions) => {
    await serve(request.digest!);
    return observe(request);
  });
  const authority = { idle: vi.fn(async () => idle), authorize: vi.fn(async (_plan: RuntimeUpdatePlan) => {}) };
  const unexpected = async (): Promise<never> => { throw Error('A forward boot cannot issue a native action'); };
  const options: SystemPairUpdateOptions = {
    instance: home, operation: 'reconcile', previousBackend: selection.previous, target,
    hostReview: plan.systemPair!.hostReview, residentReview: plan.systemPair!.residentReview, nativeReview: plan.systemPair!.nativeReview,
    stackReviews: [], call: unexpected, native: { attest: async () => {}, stop: unexpected, stopped: unexpected,
      start: unexpected, validateRestore: unexpected },
  };
  const run = (operation: ForwardOperation, review?: string) => runForwardBoot(operation, digest, review, options, authority);
  const review = async () => runtimeUpdatePlanDigest(await run('review-forward'));
  return { run, review, grant, claim, serve, observe, serving, record, selection, archive, current, directory, blocked, authority, acceptance };
}

it('issues one independent boot with the exact retained inputs and keeps the refused attempt immutable', async () => {
  const f = await refusedPair();
  const bytes = await readFile(f.current);
  const plan = await f.run('review-forward');
  const proof = plan.systemPair!.forwardBoot!;
  expect(plan).toEqual({ ...f.record.plan, systemPair: { ...f.record.plan.systemPair, forwardBoot: proof } });
  expect(proof).toMatchObject({ predecessor: f.record.digest, receiptSha256: forwardHash(f.record), priorOwner: prior, ...owner });
  expect(JSON.stringify(plan)).not.toContain('private-fixture-value');
  const digest = runtimeUpdatePlanDigest(plan);
  expect(digest).not.toBe(f.record.digest);
  expect(await readFile(f.current)).toEqual(bytes);
  await expect(stat(f.archive)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(f.run('resume-forward', digest)).resolves.toEqual(plan);
  expect(await readFile(f.archive)).toEqual(bytes);
  expect((await stat(f.archive)).mode & 0o777).toBe(0o600);
  const active = (await readRuntimeUpdateReceipt(f.directory))!;
  checkForwardReceipt(active, plan);
  expect(active.phase).toBe('accepted');
  expect(active.acceptance).toEqual(f.acceptance);
  expect(await readColdBatch(home)).toBeNull();
  expect(() => f.claim(digest, owner)).toThrow('already attempted');
  expect(installation.kvGetSync('runtime.selection')).toEqual(f.selection);
  expect(installation.kvGetSync('runtime.lease')).toBeNull();
  await expect(f.run('resume-forward', digest)).rejects.toThrow();
  await expect(f.run('review-forward')).rejects.toThrow();
  expect(host.observe).toHaveBeenCalledOnce();
});

it('verifies a late reply from the first controller without issuing another grant or rewriting acceptance', async () => {
  const f = await refusedPair();
  const digest = await f.review();
  host.observe.mockRejectedValueOnce(Error('observation interrupted'));
  await expect(f.run('resume-forward', digest)).rejects.toThrow('observation interrupted');
  const starting = await readRuntimeUpdateReceipt(f.directory);
  expect(starting).toMatchObject({ phase: 'starting', digest });
  await expect(f.run('resume-forward', digest)).rejects.toThrow();
  await f.serve(digest);
  host.observe.mockImplementation(f.observe);
  await f.run('verify-forward', digest);
  const accepted = await stat(f.current);
  const receipt = (await readRuntimeUpdateReceipt(f.directory))!;
  expect(receipt.phase).toBe('accepted');
  expect(receipt.phaseEnteredAt!.starting).toBe(starting!.updatedAt);
  await f.run('verify-forward', digest);
  expect((await stat(f.current)).ino).toBe(accepted.ino);
  expect(f.authority.idle).toHaveBeenCalledTimes(2);
  expect(host.confirm).toHaveBeenCalledTimes(4);
  expect(await readRuntimeUpdateReceipt(f.directory, f.record.digest)).toEqual(f.record);
});

it.each(['archive missing', 'grant', 'prepared', 'lifecycle', 'current', 'operator'])(
  'keeps startup held if %s changes during authorization', async fault => {
    const f = await refusedPair();
    const digest = await f.review();
    f.authority.authorize.mockImplementationOnce(async () => {
      if (fault === 'archive missing') await unlink(f.archive);
      if (fault === 'grant') await f.grant(11, randomUUID());
      if (fault === 'prepared') await unlink(path.join(f.directory, 'prepared.json'));
      if (fault === 'lifecycle') data.kvSetSync('lifecycle:other', 1);
      if (fault === 'current') await writePrivateRecord(f.current, { ...f.record, error: 'refused elsewhere' });
      if (fault === 'operator') throw Error('operator refused');
    });
    await expect(f.run('resume-forward', digest)).rejects.toThrow();
    expect(await readRuntimeUpdateReceipt(f.directory)).toMatchObject({ phase: 'recovery-required', digest: f.record.digest,
      error: fault === 'current' ? 'refused elsewhere' : f.record.error });
    expect((await readdir(f.directory)).filter(file => file.startsWith('.forward-'))).toEqual([]);
    if (fault !== 'archive missing') expect(JSON.parse(await readFile(f.archive, 'utf8'))).toEqual(f.record);
    expect(installation.kvGetSync('runtime.lease')).toBeNull();
    expect(host.observe).not.toHaveBeenCalled();
  });

it.each(['infrastructure', 'release', 'owner after inspection', 'unsettled guardian', 'previous controller', 'skipped epoch', 'different archive', 'selection', 'review'])(
  'refuses %s before authorizing a new start', async fault => {
    const f = await refusedPair();
    const digest = await f.review();
    if (fault === 'infrastructure') host.infrastructure.mockRejectedValueOnce(Error('infrastructure changed'));
    if (fault === 'release') host.installed.mockRejectedValueOnce(Error('installation changed'));
    if (fault === 'owner after inspection') host.confirm.mockResolvedValueOnce({ ownerId: randomUUID(), ownerLifetime: owner.ownerLifetime });
    if (fault === 'unsettled guardian') host.status.mockResolvedValue({ ...f.blocked, operationPending: true });
    if (fault === 'previous controller') await f.grant(10, randomUUID());
    if (fault === 'skipped epoch') await f.grant(11, 'unclaimed');
    if (fault === 'different archive') await writePrivateRecord(f.archive, { ...f.record, updatedAt: 'other' });
    if (fault === 'selection') installation.kvSetSync('runtime.selection', { ...f.selection, revision: 4 });
    await expect(f.run('resume-forward', fault === 'review' ? sha('9') : digest)).rejects.toThrow();
    expect(await readRuntimeUpdateReceipt(f.directory)).toEqual(f.record);
    expect(f.authority.authorize).toHaveBeenCalledOnce();
    expect(host.observe).not.toHaveBeenCalled();
  });

it('rejects changed authority, repeated recovery and extra or inconsistent receipt fields', async () => {
  const f = await refusedPair();
  const plan = await f.run('review-forward');
  const proof = plan.systemPair!.forwardBoot!;
  for (const patch of [{ predecessor: sha('0') }, { receiptSha256: sha('0') }, { unclaimedEpoch: 12 },
    { ownerId: prior.ownerId }, { ownerPid: prior.ownerPid }, { guardianPid: owner.ownerPid }, { fenceSha256: '' }])
    expect(() => forwardPlan(f.record, { ...proof, ...patch })).toThrow();
  const digest = runtimeUpdatePlanDigest(plan);
  const repeat = { ...f.record, plan, digest };
  expect(() => forwardPlan(repeat, { ...proof, predecessor: digest, receiptSha256: forwardHash(repeat) })).toThrow();
  const starting: RuntimeUpdateReceipt = { protocol: 1, plan, digest, phase: 'starting', phaseEnteredAt: { starting: at }, updatedAt: at };
  checkForwardReceipt(starting, plan);
  for (const patch of [{ error: 'unexpected' }, { updatedAt: 'other' }, { digest: f.record.digest },
    { phaseEnteredAt: { starting: at, verifying: at } }, { acceptance: f.acceptance }])
    expect(() => checkForwardReceipt({ ...starting, ...patch }, plan)).toThrow();
});

it.each(['wrong owner', 'guardian mismatch', 'wrong authority', 'later controller', 'unclaimed', 'missing claim'])(
  'leaves the successor unaccepted on %s', async fault => {
    const f = await refusedPair();
    const digest = await f.review();
    host.observe.mockImplementationOnce(async (options: SystemPairUpdateOptions) => {
      await f.serve(digest);
      if (fault === 'wrong owner') f.serving.ownerId = prior.ownerId;
      if (fault === 'guardian mismatch') host.status.mockResolvedValue({ ...f.blocked, state: 'ready', backendPid: 84 });
      if (fault === 'wrong authority') f.serving.processInventory.epoch++;
      if (fault === 'later controller') await f.grant(12, randomUUID());
      if (fault === 'unclaimed') await f.grant(11, 'unclaimed');
      if (fault === 'missing claim') data.kvDeleteSync('lifecycle:cold-start:example-0/production');
      return f.observe(options);
    });
    await expect(f.run('resume-forward', digest)).rejects.toThrow();
    expect(await readRuntimeUpdateReceipt(f.directory)).toMatchObject({ phase: 'starting', digest });
    expect(await readRuntimeUpdateReceipt(f.directory, f.record.digest)).toEqual(f.record);
  });
