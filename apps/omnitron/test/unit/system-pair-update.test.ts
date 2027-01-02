import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runSystemPairUpdate, type SystemPairUpdateOptions } from '../../src/daemon/system-pair-update.js';
import { assertLocalIdle } from '../../src/daemon/runtime-update-host.js';
import { readRuntimeUpdateReceipt } from '../../src/daemon/runtime-update.js';
import { observeCandidateFailure } from '../../src/daemon/system-pair-update-observation.js';
import { RuntimeObservationUnconfirmed } from '../../src/daemon/runtime-observation.js';
import { readColdBatch } from '../../src/project/cold-stack-start.js';
import { stackStopReview } from '../../src/project/stack-stop-review.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { readRetiringRuntimeProcesses } from '../../src/daemon/runtime-update-processes.js';
import type { ExecutionSnapshot } from '../../src/daemon/execution-host.js';
import type { UserLifecycleLease, UserLifecycleResult } from '../../src/commands/user-pair-journal.js';
import type { RuntimeUpdateStatusObservation } from '../../src/shared/dto/runtime-update.js';
import { fixture, sha } from './system-pair-fixture.js';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { emptySystemIntent } from '../../src/shared/system-preview.js';

const live = vi.hoisted(() => ({
  scope: 'system',
  control: vi.fn(), pair: vi.fn(), registry: vi.fn(), verify: vi.fn(), clean: vi.fn(), console: vi.fn(),
  lifetime: vi.fn<(pid: number) => { state: string; identity?: string }>(() => ({ state: 'dead' })),
}));
vi.mock('../../src/daemon/system-pair-update-observation.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/system-pair-update-observation.js')>(),
  assertSystemPairAccount: async () => {}, assertNoSystemPairConsole: live.console,
  withSystemPairControl: live.control, observeSystemPair: live.pair, systemPairInventory: live.registry,
  systemPairCommit: (_: string, id: string) => id.slice(0, 40),
}));
vi.mock('../../src/daemon/backend-candidate.js', () => ({ assertBackendMigrationsCompatible: async () => {} }));
vi.mock('../../src/daemon/owner-reconciliation.js', () => ({ assertCleanManagedShutdown: live.clean }));
vi.mock('../../src/daemon/managed-runtime.js', () => ({ readManagedRuntime: async () => ({ scope: live.scope, cwd: home }) }));
vi.mock('../../src/daemon/startup-config.js', async () => {
  const { DEFAULT_ECOSYSTEM } = await import('../../src/config/defaults.js');
  return { loadRegisteredStartupEcosystem: async () => ({ ...DEFAULT_ECOSYSTEM, apps: [] }) };
});
vi.mock('../../src/shared/runtime-artifact.js', () => ({ verifyRuntimeArtifact: live.verify }));
vi.mock('@omnitron-dev/common/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@omnitron-dev/common/process-identity')>(),
  readProcessLifetime: live.lifetime,
}));

let home: string;
beforeEach(async () => {
  live.scope = 'system';
  vi.resetAllMocks();
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'system-pair-update-')));
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

function system() {
  const state = fixture(home);
  const { directory, plan, control, change } = state;
  const trace: string[] = [];
  const registry = { targets: structuredClone(plan.stacks), excluded: [] };
  const hold = vi.fn(), release = vi.fn();
  let stopped = false;
  const behavior = { reverseMismatch: false, failure: '', stopDefinition: stackDefinitionFingerprint(state.configuration.stacks[0]!.definition),
    stopGeneration: '', wrongSelection: false, revision: 2, directPairRestartProtocol: 1 as number | undefined };
  const stopReview = (stack: typeof registry.targets[number]) => {
    const scope = stack.runtimeScope;
    const apps = stack.apps.map(app => ({ name: app.handleKey, generation: behavior.stopGeneration || app.generation! }));
    return stackStopReview(scope, [{ node: 'local', inventory: { ...scope, protocol: 1, applications: true, keepInfrastructure: true,
      definition: behavior.stopDefinition, execution: { ...scope, phase: 'running', revision: behavior.revision, apps }, containers: [] } }], true);
  };
  live.verify.mockResolvedValue({ platform: 'linux', arch: process.arch });
  live.registry.mockImplementation(async () => structuredClone(registry));
  live.pair.mockImplementation(async () => structuredClone(state.live));
  live.control.mockImplementation(async (instance, pid, use) => {
    expect([instance, pid]).toEqual([home, state.live.backendPid]);
    return use({ ...control, runtimeRollbackHold: hold, runtimeRollbackRelease: release });
  });
  const options: SystemPairUpdateOptions = {
    operation: 'prepare', instance: home, target: plan.target.artifact,
    hostReview: sha('2'), residentReview: sha('3'), nativeReview: sha('1'),
    stackReviews: registry.targets.map(stack => ({ stack: stack.project + '/' + stack.stack,
      revision: behavior.revision, digest: stopReview(stack).digest!, definitionSha256: behavior.stopDefinition })),
    call: async <T>(args: readonly string[]) => {
      if (stopped) throw Error('No serving backend');
      if (args[0] === 'status') return { pid: state.live.backendPid } as T;
      if (args[0] === 'backend' && args[1] === 'select' && args[3] === '--check') {
        return { checked: true, candidate: args[2], current: state.live.backend, schemaScope: 'node',
          coldStackAdmissionProtocol: 1, runtimeRestartProtocol: 1,
          ...(args[2] === plan.target.artifact && { directPairRestartProtocol: behavior.directPairRestartProtocol }),
          infrastructure: { coverage: 'reviewed-declarations', containers: [],
            intentDigest: behavior.reverseMismatch && args[2] === plan.before.backend ? sha('4') : plan.infrastructure.digest } } as T;
      }
      if (args[0] !== 'stack' || !args.includes('--dry-run')) throw Error('Unexpected CLI invocation');
      const stack = registry.targets.find(item => item.project === args[2] && item.stack === args[3])!;
      if (args[1] === 'stop' && args.includes('--keep-infrastructure')) return stopReview(stack) as T;
      if (args[1] !== 'start') throw Error('Unexpected stack operation');
      const selection = stack.selection.kind === 'unreported' && !behavior.wrongSelection ? { workingTree: true } : { release: 'fixture' };
      return { protocol: 1, project: args[2], stack: args[3], infrastructure: 'preserve',
        digest: sha('6'), selection, targets: [{ node: 'local',
          infrastructure: { protocol: 1, mode: 'preserve', digest: sha('7'), checks: [], containers: [] } }] } as T;
    },
    native: {
      attest: async current => { expect(current.ownerId).toBe(state.live.ownerId); },
      validateRestore: async () => {},
      stop: async current => {
        trace.push('stop ' + current.ownerId);
        if (behavior.failure === 'refuse') throw Error('Stop refused at the source');
        stopped = true;
      },
      stopped: async () => stopped,
      start: async (_, direction) => {
        expect(stopped).toBe(true);
        const batch = await readColdBatch(home);
        if (!registry.targets.length) expect(batch).toBeNull();
        trace.push('start ' + direction + (batch ? ' ' + batch.ownerArtifact[0] + '/' + batch.artifact[0] : ' empty'));
        if (direction === 'target' && behavior.failure === 'before') throw Error('The candidate installation failed');
        change(direction);
        if (options.previousBackend) state.live.revision = plan.before.revision;
        behavior.revision++;
        state.live.retiredPids = [state.live.guardianPid, state.live.backendPid, ...(registry.targets.length ? [31, 32] : [])].sort((a, b) => a - b);
        if (registry.targets.length) registry.targets[0]!.apps[0]!.status = direction === 'target' && behavior.failure === 'crashed' ? 'crashed' : 'online';
        for (const stack of registry.targets) stack.apps[0]!.generation = stack.project + '-' + direction;
        stopped = false;
        if (direction === 'target' && behavior.failure === 'lost') throw new RuntimeObservationUnconfirmed('Lost start reply');
        if (direction === 'target' && behavior.failure === 'after') throw Error('Known started failure');
      },
    },
  };
  const execute = (operation: SystemPairUpdateOptions['operation'], digest: string) =>
    runSystemPairUpdate({ ...options, operation, digest });
  const bindProject = async () => {
    const stack = registry.targets[1]!;
    stack.selection = { kind: 'unreported' };
    stack.apps[0]!.release = null;
    const captured = state.configuration.stacks[1]!;
    captured.selection = null;
    captured.review.selection = { workingTree: true };
    behavior.stopDefinition = stackDefinitionFingerprint(captured.definition);
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const revision = '7'.repeat(40);
    stack.path = captured.path = path.join(home, revision + '-' + sha('a').slice(0, 12));
    const release = JSON.stringify({ revision, profile: 'example-platform-release/1', files: { 'omnitron.config.ts': hash('') } });
    const delivery = JSON.stringify({ schema: 2, revision, artifact: sha('a') });
    await fs.mkdir(stack.path);
    await fs.writeFile(path.join(stack.path, 'omnitron.config.ts'), '');
    await fs.writeFile(path.join(stack.path, 'release.json'), release);
    await fs.writeFile(path.join(stack.path, 'delivery.json'), delivery);
    const project = { stack: stack.project + '/' + stack.stack, path: stack.path, directory: stack.path,
      registeredDirectory: stack.path, artifact: sha('a'), manifestSha256: hash(release), deliverySha256: hash(delivery),
      definitionSha256: behavior.stopDefinition, acceptanceSha256: sha('d') };
    options.projects = [project];
    return project;
  };
  return { ...state, options, registry, behavior, hold, trace, bindProject, prepare: () => runSystemPairUpdate(options),
    receipt: () => readRuntimeUpdateReceipt(directory), execute };
}

function installedSystem() {
  const host = system();
  host.options.previousBackend = host.plan.before.backend;
  for (const identity of [host.live, host.plan.before]) {
    identity.backend = host.plan.target.artifact;
    identity.backendCommit = host.plan.target.commit;
  }
  for (const stack of host.configuration.stacks) {
    stack.review.selection = { release: 'fixture' };
    stack.review.targets[0]!.infrastructure = {
      protocol: 1, mode: 'preserve', digest: sha('7'), checks: [], containers: [],
    } as NonNullable<typeof stack.review.targets[number]['infrastructure']>;
    for (const app of [...stack.entries, ...stack.launches]) {
      app.releaseRoot = path.join(home, 'releases', 'fixture', '.installed', 'a');
      app.script = path.join(app.releaseRoot, 'index.js');
    }
  }
  return host;
}

function directSystem() {
  const host = installedSystem();
  delete host.options.previousBackend;
  for (const identity of [host.live, host.plan.before]) {
    identity.backend = identity.owner;
    identity.backendCommit = identity.ownerCommit;
  }
  const start = host.options.native.start;
  host.options.native.start = async (plan, direction) => {
    const boot = await readColdBatch(home);
    expect(boot?.configuration).toBe(direction === 'target' && !plan.systemPair!.emptySystem ? plan.systemPair!.restartSha256 : undefined);
    await start(plan, direction);
    for (const stack of host.configuration.stacks) {
      for (const app of stack.launches) {
        app.releaseRoot = path.join(home, 'releases', 'fixture', '.installed', direction === 'target' ? 'c' : 'a');
        app.script = path.join(app.releaseRoot, 'index.js');
      }
    }
  };
  return host;
}

async function dedicatedSystem() {
  const host = directSystem();
  host.options.stackReviews = [];
  host.registry.targets = [];
  host.configuration.projects = [];
  host.configuration.stacks = [];
  host.configuration.registryDigest = createHash('sha256').update('[]').digest('hex');
  host.plan.infrastructure.digest = emptySystemIntent;
  host.live.retiredPids = [host.live.guardianPid, host.live.backendPid];
  await fs.mkdir(path.join(home, 'data'));
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({
    initialized: true, role: 'slave', executionHost: { enabled: true },
  }), { mode: 0o600 });
  const file = path.join(home, 'data/daemon-state.db');
  const db = openSqliteDatabase(file);
  try {
    db.exec('CREATE TABLE projects (name, path, config_hash, added_at, last_seen); CREATE TABLE state_kv (key, value)');
  } finally { db.close(); }
  await fs.chmod(file, 0o600);
  return host;
}

it('updates and returns all three dedicated roles with private admission and no stack batch', async () => {
  const host = await dedicatedSystem();
  const { digest, plan } = await host.prepare();
  expect(plan.systemPair).toMatchObject({ direct: true, emptySystem: true });
  expect(plan.stackAdmissionProtocol).toBeUndefined();
  await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted',
    acceptance: { backend: sha('c'), guardian: sha('c'), owner: sha('c'), stacks: [] } });
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back',
    acceptance: { backend: sha('a'), guardian: sha('a'), owner: sha('a'), stacks: [] } });
  expect(host.control.runtimeRestartPrepare).toHaveBeenCalledOnce();
  expect(host.hold).toHaveBeenCalledOnce();
  expect(host.trace).toEqual(['stop incumbent', 'start target empty', 'stop target', 'start previous empty']);
}, 20_000);

it.each(['project', 'launch', 'journal', 'worker', 'intent', 'catalogue', 'role', 'mode'])(
  'refuses a changed dedicated %s before retirement', async fault => {
    const host = await dedicatedSystem();
    const { digest } = await host.prepare();
    if (fault === 'project') host.configuration.projects.push(fixture(home).configuration.projects[0]!);
    if (fault === 'launch') await fs.writeFile(path.join(home, 'omnitron.config.mjs'), '');
    if (fault === 'journal' || fault === 'catalogue') {
      const db = openSqliteDatabase(path.join(home, 'data/daemon-state.db'));
      try {
        db.prepare('INSERT INTO state_kv VALUES (?, ?)').run(fault === 'journal'
          ? 'execution.operation.active' : 'lifecycle:local-release:shop', '{"protocol":1,"claims":{"active":"task"}}');
      } finally { db.close(); }
    }
    if (fault === 'worker') host.live.retiredPids.push(177);
    if (fault === 'intent') host.plan.infrastructure.digest = sha('8');
    if (fault === 'role') host.live.backend = sha('b');
    if (fault === 'mode') host.options.previousBackend = sha('f');
    await expect(host.execute('apply', digest)).rejects.toThrow();
    expect(host.trace).toEqual([]);
    expect(host.control.runtimeRestartPrepare).not.toHaveBeenCalled();
  });

it.each([undefined, 0, 2])('refuses a direct target without the exact restart capability (%s) before stopping', async protocol => {
  const host = directSystem();
  host.behavior.directPairRestartProtocol = protocol;
  await expect(host.prepare()).rejects.toThrow(/direct system pair restart configuration/);
  expect(host.trace).toEqual([]);
});

it('rechecks direct boot support on apply even after a successful preview', async () => {
  const host = directSystem();
  const { digest } = await host.prepare();
  host.behavior.directPairRestartProtocol = undefined;
  await expect(host.execute('apply', digest)).rejects.toThrow(/direct system pair restart configuration/);
  expect(host.trace).toEqual([]);
});

it.each([
  ['legacy', null, 4],
  ['code', null, 4],
  ['unknown code', /Execution mutations have not settled/, 1],
  ['epoch', /ownership changed/, 2],
  ['reason', /Another pending reason/, 2],
  ['busy backup', /ownership changed/, 1],
  ['unknown', /Another pending reason/, 1],
  ['unavailable', /Execution mutations have not settled/, 1],
  ['transport', /Execution mutations have not settled/, 1],
  ['timeout', /Ownership did not settle before shutdown/, 2],
] as const)('only polls public status after direct admission (%s)', async (outcome, error, expectedSamples) => {
  const host = directSystem();
  const { digest, plan } = await host.prepare();
  const { call } = host.options;
  const { pid, runtime } = await host.control.status();
  const apps = plan.stacks.flatMap(stack => stack.apps.map(app => ({ ...app, name: app.handleKey, restarts: 0 })));
  let samples = 0;
  let privateReads = 0;
  live.pair.mockImplementation(async (_, status: RuntimeUpdateStatusObservation) => {
    if (status.execution) { assertLocalIdle(status); privateReads++; }
    return structuredClone(host.live);
  });
  host.options.call = async <T>(args: readonly string[], options?: Parameters<typeof call>[1]) => {
    if (args[0] !== 'status' || !host.control.runtimeRestartPrepare.mock.calls.length || host.trace.length)
      return call<T>(args, options);
    const followUp = ++samples % 2 === 0;
    if (followUp) {
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(5_000);
      expect(options?.signal?.aborted).toBe(false);
      if (outcome === 'timeout') return new Promise<T>((_, reject) =>
        options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true }));
    }
    const busy = 'Execution mutations have not settled';
    if (outcome === 'transport') throw Error(busy);
    const reason = outcome === 'unknown' || followUp && outcome === 'reason' ? 'Another pending reason' : followUp ? null : busy;
    const recovery = !followUp && outcome === 'code' ? { status: 'pending', at: null, code: 'execution-busy', reason: 'Reworded' }
      : { status: outcome === 'unavailable' ? 'unavailable' : reason ? 'pending' : 'ready', at: null, reason,
        ...(outcome === 'unknown code' && { code: 'future' }) };
    const execution = { ...runtime, epoch: followUp && outcome === 'epoch' ? runtime.epoch + 1 : runtime.epoch,
      blockers: { ...runtime.blockers, backupOperations: outcome === 'busy backup' ? 1 : 0 },
      recovery };
    return { pid, execution, appsTotal: apps.length, appsOnline: apps.length, apps } as T;
  };
  if (!error) {
    await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted' });
    expect(privateReads).toBe(2);
    expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
  } else {
    await expect(host.execute('apply', digest)).rejects.toThrow(error);
    expect(privateReads).toBe(0);
    expect(host.control.runtimeRestartRelease).toHaveBeenCalledExactlyOnceWith({ planDigest: digest });
    expect(host.trace).toEqual([]);
  }
  expect(samples).toBe(expectedSamples);
  expect(host.control.runtimeRestartPrepare).toHaveBeenCalledOnce();
}, 10_000);

it('replaces a uniform node, verifies the two relocated releases, then returns through the old registered startup', async () => {
  const host = directSystem();
  const { digest, plan } = await host.prepare();
  expect(plan.systemPair?.direct).toBe(true);
  expect(plan.configuration).toBeUndefined();
  expect(JSON.stringify(plan)).not.toContain('private-fixture-value');
  for (let repeat = 0; repeat < 2; ++repeat)
    await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted',
      acceptance: { backend: sha('c'), guardian: sha('c'), owner: sha('c') } });
  expect(host.live.revision).toBe(plan.before.revision + 1);
  for (let repeat = 0; repeat < 2; ++repeat)
    await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back',
      acceptance: { backend: sha('a'), guardian: sha('a'), owner: sha('a') } });
  expect(host.live.revision).toBe(plan.before.revision + 2);
  expect(host.control.runtimeRestartPrepare).toHaveBeenCalledOnce();
  expect(host.hold).toHaveBeenCalledOnce();
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/a']);
}, 20_000);

it.each(['before', 'after', 'crashed'])('automatically restores all three direct roles on confirmed %s failure', async failure => {
  const host = directSystem();
  const { digest } = await host.prepare();
  host.behavior.failure = failure;
  await expect(host.execute('apply', digest)).rejects.toThrow(/rolled-back/);
  expect(await host.receipt()).toMatchObject({ phase: 'rolled-back', digest,
    acceptance: { backend: sha('a'), guardian: sha('a'), owner: sha('a') } });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', ...(failure === 'before' ? [] : ['stop target']), 'start previous a/a']);
  expect(host.control.runtimeRestartPrepare).toHaveBeenCalledOnce();
});

it.each(['refused', 'recovered', 'changed before retirement', 'late failure', 'interrupted'])('confirms sustained direct application failure on exact generations: %s', async result => {
  const host = directSystem();
  const { digest } = await host.prepare();
  let samples = 0;
  const clock = performance.now.bind(performance);
  const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock() + samples * 16_000);
  live.registry.mockImplementation(async () => {
    const inventory = structuredClone(host.registry);
    if (host.live.ownerId === 'target') {
      ++samples;
      if (result === 'refused' || (result === 'late failure' && samples > 1) || (result === 'interrupted' && samples === 2) ||
          (result === 'changed before retirement' && samples <= 3) || (result === 'recovered' && samples === 1)) {
        inventory.targets[0]!.status = 'degraded';
        inventory.targets[0]!.apps[0]!.health = 'unhealthy';
      }
    }
    return inventory;
  });
  try {
    const applied = host.execute('apply', digest);
    if (result === 'refused' || result === 'late failure') {
      await expect(applied).rejects.toThrow(/rolled-back.*unhealthy/);
      expect(samples).toBe(result === 'late failure' ? 6 : 5); // Three failed readings and both stop guards.
      expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/a']);
      expect(await host.receipt()).toMatchObject({ phase: 'rolled-back', digest });
    } else {
      if (result === 'changed before retirement') await expect(applied).rejects.toThrow(/failed replacement changed/);
      else {
        await expect(applied).resolves.toMatchObject({ phase: 'accepted' });
        expect(samples).toBe(result === 'interrupted' ? 4 : 3);
      }
      expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
    }
  } finally { timer.mockRestore(); }
}, 20_000);

it('does not count repeated, incomplete or changed observations towards direct rollback', () => {
  const host = directSystem();
  host.change('target');
  const readings = structuredClone(host.registry.targets);
  for (const stack of readings) stack.apps[0]!.generation = stack.project + '-target';
  readings[0]!.apps[0]!.health = 'unhealthy';
  const first = observeCandidateFailure(host.plan.stacks, host.live, readings, 0)!;
  expect(first.readings).toBe(1);
  expect(observeCandidateFailure(host.plan.stacks, host.live, readings, 4999, first)).toEqual(first);
  expect(observeCandidateFailure(host.plan.stacks, { ...host.live, ownerPid: 1000 }, readings, 6000, first)?.readings).toBe(1);
  const next = structuredClone(readings);
  const app = next[1]!.apps[0]!;
  app.generation += '-replaced';
  expect(observeCandidateFailure(host.plan.stacks, host.live, next, 6000, first)?.readings).toBe(1);
  for (const health of ['degraded', 'absent', 'unknown'] as const) {
    app.health = health;
    expect(observeCandidateFailure(host.plan.stacks, host.live, next, 6000, first)).toBeUndefined();
  }
  expect(observeCandidateFailure(host.plan.stacks, host.live, readings.slice(0, 1), 6000, first)).toBeUndefined();
});

it.each(['source', 'reverse', 'snapshot', 'selector'])('refuses changed direct %s evidence', async changed => {
  const host = directSystem();
  const { digest, plan } = await host.prepare();
  if (changed === 'source') host.live.backend = sha('b');
  if (changed === 'reverse') host.behavior.reverseMismatch = true;
  if (changed === 'snapshot') await fs.unlink(path.join(host.directory, 'configuration-' + plan.systemPair!.restartSha256 + '.json'));
  if (changed === 'selector') host.live.revision++;
  await expect(host.execute('apply', digest)).rejects.toThrow();
  expect(host.trace).toEqual([]);
});

it('does not retry a direct mutation on a lost start response', async () => {
  const host = directSystem();
  const { digest } = await host.prepare();
  host.behavior.failure = 'lost';
  await expect(host.execute('apply', digest)).rejects.toThrow(/Lost start/);
  expect(await host.receipt()).toMatchObject({ phase: 'recovery-required', digest });
  await expect(host.execute('apply', digest)).rejects.toThrow();
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
});

it('retains private application launches on both cold starts with a fixed selected backend', async () => {
  const host = installedSystem();
  const { digest, plan } = await host.prepare();
  expect(plan.configuration).toEqual({ basis: 'retained-next-start', sha256: plan.systemPair!.restartSha256 });
  expect(JSON.stringify(plan)).not.toContain('private-fixture-value');
  const start = host.options.native.start;
  host.options.native.start = async (next, direction) => {
    await start(next, direction);
    for (const stack of host.configuration.stacks) {
      for (const app of stack.launches) {
        app.releaseRoot = path.join(home, 'releases', 'fixture', '.installed', direction === 'target' ? 'c' : 'a');
        app.script = path.join(app.releaseRoot, 'index.js');
      }
    }
  };
  await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted' });
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back',
    acceptance: { owner: sha('a'), guardian: sha('a'), backend: sha('c') } });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/c']);
});

it('never regenerates a missing private launch snapshot at application time', async () => {
  const host = installedSystem();
  const { digest, plan } = await host.prepare();
  await fs.unlink(path.join(host.directory, 'configuration-' + plan.configuration!.sha256 + '.json'));
  await expect(host.execute('apply', digest)).rejects.toThrow(/configuration|retained|ENOENT/i);
  expect(host.trace).toEqual([]);
});

it('does not accept a predecessor unless the backend is already at the target', async () => {
  const host = system();
  host.options.previousBackend = sha('b');
  await expect(host.prepare()).rejects.toThrow(/completed backend handoff/);
  expect(host.trace).toEqual([]);
});

it('binds a newly started backend compiler on the first release review, never after admission', async () => {
  const host = system();
  const { call } = host.options;
  const compiler = { pid: 991, version: '1.2.3', packageIndex: 17, sha256: sha('8'),
    lifetime: '01234567-0000-0000-0000-000000000001:2244' };
  host.options.call = async <T>(args: readonly string[]) => {
    const result = await call<T>(args);
    if (args[0] === 'stack' && args[1] === 'start') host.live.backendCompilers = [compiler];
    return result;
  };
  const review = await host.prepare();
  expect(review.plan.before.backendCompilers).toEqual([compiler]);
  delete host.live.backendCompilers;
  await expect(host.execute('apply', review.digest)).rejects.toThrow(/inventory changed/);
  expect(host.trace).toEqual([]);
});

for (const role of ['ownerCompilers', 'backendCompilers'] as const) {
  it.each(['changed', 'missing', 'reused'])('refuses a %s ' + role + ' before any service retirement', async fault => {
    const host = system();
    const original = { pid: 989, version: '1.2.3', packageIndex: 17, sha256: sha('8'),
      lifetime: '01234567-0000-0000-0000-000000000001:2244' };
    const sibling = { ...original, pid: 988 };
    host.live[role] = [sibling, original];
    const review = await host.prepare();
    expect(review.plan.before[role]).toEqual([sibling, original]);
    expect(review.plan.before.retiredPids).not.toContain(original.pid);
    if (fault === 'missing') host.live[role] = [sibling];
    else host.live[role] = [sibling, fault === 'changed' ? { ...original, version: '1.2.4' }
      : { ...original, lifetime: '01234567-0000-0000-0000-000000000001:2245' }];
    await expect(host.execute('apply', review.digest)).rejects.toThrow(/plan changed|compiler/);
    expect(host.trace).toEqual([]);
  });

  it.each(['alive', 'unknown', 'recycled', 'dead'])('checks the retired ' + role + ' before starting a replacement (%s)', async state => {
    const host = system();
    const original = { pid: 989, version: '1.2.3', packageIndex: 17, sha256: sha('8'),
      lifetime: '01234567-0000-0000-0000-000000000001:2244' };
    const sibling = { ...original, pid: 988 };
    host.live[role] = [sibling, original];
    const review = await host.prepare();
    live.lifetime.mockImplementation((pid: number) => {
      if (pid !== original.pid || state === 'dead') return { state: 'dead' };
      if (state === 'unknown') return { state: 'unknown' };
      return { state: 'alive', identity: state === 'alive' ? original.lifetime : original.lifetime + '1' };
    });
    if (state === 'dead' || state === 'recycled') {
      await expect(host.execute('apply', review.digest)).resolves.toMatchObject({ phase: 'accepted' });
      expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
    } else {
      await expect(host.execute('apply', review.digest)).rejects.toThrow(/loader service/);
      expect(await host.receipt()).toMatchObject({ phase: 'recovery-required' });
      expect(host.trace).toEqual(['stop incumbent']);
    }
    expect(live.lifetime).toHaveBeenCalledWith(original.pid);
  });
}

it('does not account for a missing application with the loader PID', async () => {
  const host = system();
  host.live.ownerCompilers = [{ pid: 31, version: '1.2.3', packageIndex: 17, sha256: sha('8'),
    lifetime: '01234567-0000-0000-0000-000000000001:2244' }];
  await expect(host.prepare()).rejects.toThrow('compiler');
  expect(host.trace).toEqual([]);
});

it('captures two enabled stacks, applies once and restores the original mixed pair with the original controller', async () => {
  const host = system();
  const review = await host.prepare();
  expect(review.plan.configuration).toBeUndefined();
  expect(review.plan.systemPair?.restartSha256).toHaveLength(64);
  expect(review.plan.stacks).toHaveLength(2);
  expect(host.trace).toEqual([]);
  // The unsigned review also observes compiler acquisition after reading release definitions.
  expect(live.pair.mock.calls.map(row => row[3])).toEqual(['prepare', 'prepare', 'prepare']);
  live.pair.mockClear();
  await expect(host.execute('apply', review.digest)).resolves.toMatchObject({ phase: 'accepted' });
  expect(live.pair.mock.calls.map(row => row[3])).toEqual(['prepare', 'prepare', 'prepare', 'prepare', 'verify', 'verify']);
  await host.execute('apply', review.digest);
  await expect(host.execute('recover', review.digest)).resolves.toMatchObject({ phase: 'rolled-back',
    acceptance: { owner: sha('a'), guardian: sha('a'), backend: sha('b') } });
  await host.execute('recover', review.digest);
  expect(host.control.runtimeRestartPrepare).toHaveBeenCalledTimes(1);
  expect(host.hold).toHaveBeenCalledTimes(1);
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/b']);
});

it.each(['before', 'after', 'crashed'])('restores both stacks on confirmed failure %s starting the candidate', async failure => {
  const host = system();
  host.behavior.failure = failure;
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(/rolled-back/);
  expect(await host.receipt()).toMatchObject({ phase: 'rolled-back', acceptance: { backend: sha('b') } });
  expect(host.hold).toHaveBeenCalledTimes(failure === 'before' ? 0 : 1);
  expect(host.trace.at(-1)).toBe('start previous a/b');
});

it('retains only the failed observation stage when confirming a direct return and never repeats the return', async () => {
  const host = directSystem();
  const { digest } = await host.prepare();
  await host.execute('apply', digest);
  live.pair.mockImplementation(async () => {
    if (host.trace.at(-1) === 'start previous a/a') throw Error('private fixture value');
    return structuredClone(host.live);
  });
  await expect(host.execute('recover', digest)).rejects.toThrow(/Unconfirmed system pair observation \[processes\]/);
  const failed = await host.receipt();
  expect(failed).toMatchObject({ phase: 'recovery-required', restoreAttempted: true,
    recoveryError: 'Unconfirmed system pair observation [processes]' });
  expect(JSON.stringify(failed)).not.toContain('private fixture value');
  live.pair.mockImplementation(async () => structuredClone(host.live));
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back' });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/a']);
});

it('reconciles a lost native start acknowledgement without issuing another start or stop', async () => {
  const host = system();
  const { digest } = await host.prepare();
  host.behavior.failure = 'lost';
  await expect(host.execute('apply', digest)).rejects.toThrow(/Lost start/);
  expect(await host.receipt()).toMatchObject({ phase: 'recovery-required' });
  await expect(host.execute('reconcile', digest)).resolves.toMatchObject({ phase: 'accepted' });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
});

it.each(['processes', 'inventory', 'console', 'restart-snapshot'] as const)(
  'identifies a failed %s observation without changing the original receipt or disclosing inputs', async stage => {
    const host = system();
    const { digest } = await host.prepare();
    host.behavior.failure = 'lost';
    await expect(host.execute('apply', digest)).rejects.toThrow(/Lost start/);
    const before = await host.receipt();
    const cause = Error('private fixture value');
    const probe = { processes: live.pair, inventory: live.registry, console: live.console,
      'restart-snapshot': host.control.runtimeRestartReview }[stage];
    probe.mockRejectedValueOnce(cause);
    const failed = await host.execute('reconcile', digest).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RuntimeObservationUnconfirmed);
    expect(failed).toMatchObject({ message: 'Unconfirmed system pair observation [' + stage + ']', cause });
    expect((failed as Error).stack).not.toContain(cause.message);
    expect(await host.receipt()).toStrictEqual(before);
    expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
  });

const solitary = { pid: 50, lifetime: '01234567-0000-0000-0000-000000000001:2234' };

it('proves a clean unclaimed startup owner and the source inventory before restoring the mixed pair', async () => {
  const host = system();
  const retire = vi.fn(async () => solitary);
  host.options.native.retireUnclaimed = retire;
  host.behavior.failure = 'before';
  const { digest, plan } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(/rolled-back/);
  expect(retire).toHaveBeenCalledExactlyOnceWith(plan.before);
  expect(live.clean).toHaveBeenCalledTimes(2);
  expect(live.clean).toHaveBeenLastCalledWith({ scope: 'system', cwd: home }, solitary, [plan.before.ownerPid, ...plan.before.retiredPids]);
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'start previous a/b']);
  await host.execute('recover', digest);
  expect(retire).toHaveBeenCalledTimes(1);
});

it.each(['claimed', 'unchanged'])('does not request unclaimed retirement after %s startup', async state => {
  const host = system();
  const retire = vi.fn(async () => solitary);
  host.options.native.retireUnclaimed = retire;
  host.behavior.failure = state === 'claimed' ? 'crashed' : 'refuse';
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(state === 'claimed' ? /rolled-back/ : /aborted/);
  expect(retire).not.toHaveBeenCalled();
});

it('requires full rollback admission when native evidence excludes an unclaimed owner', async () => {
  const host = system();
  const retire = vi.fn(async () => null);
  host.options.native.retireUnclaimed = retire;
  host.behavior.failure = 'after';
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(/rolled-back/);
  expect(retire).toHaveBeenCalledTimes(1);
  expect(host.hold).toHaveBeenCalledTimes(1);
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/b']);
});

it('does not retire an unclaimed owner if the interruption preceded target startup', async () => {
  const host = system();
  const retire = vi.fn(async () => solitary);
  host.options.native.retireUnclaimed = retire;
  const stop = host.options.native.stop;
  host.options.native.stop = async current => {
    await stop(current);
    throw new RuntimeObservationUnconfirmed('Lost stop reply');
  };
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(/Lost stop reply/);
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back' });
  expect(retire).not.toHaveBeenCalled();
  expect(host.trace).toEqual(['stop incumbent', 'start previous a/b']);
});

it('uses the recorded empty-owner retirement on recovery without issuing another target startup', async () => {
  const host = system();
  let dispatched = false;
  host.behavior.failure = 'before';
  host.options.native.retireUnclaimed = async () => {
    if (dispatched) return solitary;
    dispatched = true;
    throw new RuntimeObservationUnconfirmed('Lost empty-owner retirement reply');
  };
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).rejects.toThrow(/Lost empty-owner/);
  expect(await host.receipt()).toMatchObject({ phase: 'recovery-required' });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back' });
  expect(live.clean).toHaveBeenLastCalledWith({ scope: 'system', cwd: home }, solitary, [21, 22, 23, 31, 32]);
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'start previous a/b']);
});

it.each(['source PID', 'worker PID', 'invalid lifetime', 'older lifetime', 'another boot', 'still running', 'dirty shutdown'])(
  'cannot reboot after an unclaimed owner with %s', async cause => {
    const host = system();
    const owner = { ...solitary };
    host.options.native.retireUnclaimed = async () => {
      if (cause === 'still running') host.options.native.stopped = async () => false;
      if (cause === 'dirty shutdown') live.clean.mockRejectedValueOnce(Error('Unclean native shutdown'));
      return owner;
    };
    host.behavior.failure = 'before';
    const { digest, plan } = await host.prepare();
    if (cause === 'source PID') owner.pid = plan.before.ownerPid;
    if (cause === 'worker PID') owner.pid = plan.before.retiredPids[0]!;
    if (cause === 'invalid lifetime') owner.lifetime = 'unknown';
    if (cause === 'older lifetime') owner.lifetime = solitary.lifetime.replace('2234', '1233');
    if (cause === 'another boot') owner.lifetime = solitary.lifetime.replace('0123', '4567');
    await expect(host.execute('apply', digest)).rejects.toThrow(/requires inspection/);
    expect(await host.receipt()).toMatchObject({ phase: 'recovery-required' });
    expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
    expect(host.hold).not.toHaveBeenCalled();
  });

it('releases only the original admission after an unchanged native pair refuses a stop', async () => {
  const host = system();
  const { digest } = await host.prepare();
  host.behavior.failure = 'refuse';
  await expect(host.execute('apply', digest)).rejects.toThrow(/aborted/);
  expect(host.control.runtimeRestartRelease).toHaveBeenCalledExactlyOnceWith({ planDigest: digest });
  expect(host.trace).toEqual(['stop incumbent']);
});

it.each(['origin', 'release', 'health', 'preserve', 'reverse', 'registry', 'architecture'])('refuses a changed %s without native effects', async key => {
  const host = system();
  const stack = host.registry.targets[1]!;
  const app = stack.apps[0]!;
  if (key === 'origin') app.release = null;
  if (key === 'release') app.release!.manifestSha256 = sha('5');
  if (key === 'health') app.health = 'unknown';
  if (key === 'preserve') stack.infrastructureReview = sha('9');
  if (key === 'reverse') host.behavior.reverseMismatch = true;
  if (key === 'registry') host.registry.targets.pop();
  if (key === 'architecture') live.verify.mockResolvedValueOnce({ platform: 'linux', arch: 'other' });
  await expect(host.prepare()).rejects.toThrow();
  expect(host.trace).toEqual([]);
  expect(host.control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it('rejects a stale review after a worker changes generation', async () => {
  const host = system();
  const { digest } = await host.prepare();
  host.registry.targets[1]!.apps[0]!.generation = 'another';
  await expect(host.execute('apply', digest)).rejects.toThrow(/changed/);
  expect(host.trace).toEqual([]);
  expect(host.control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it('accepts a generation with no parent PID only when every native child was accounted for', async () => {
  const host = system();
  const current = host.live;
  const workerOnly = host.registry.targets[0]!.apps[0]!;
  workerOnly.pid = null;
  const apps = host.registry.targets.map(stack => ({ ...stack.apps[0]!, name: stack.apps[0]!.handleKey }));
  const owner = { id: current.ownerId, pid: current.ownerPid, startedAt: new Date(0).toISOString() };
  const epoch = current.processInventory!.epoch;
  const snapshot = {
    protocol: 1, status: { owner, controller: { ownerId: owner.id, controllerId: 'active', epoch }, inFlight: 0, phase: 'active' },
    inventoryDigest: current.processInventory!.digest,
    apps: apps.map((info, index) => ({ info, pools: [], children: index ? [] : [{ name: 'worker', processId: 'job' }] })),
    workers: [{ info: { id: 'job', pid: 31 }, pid: 31 }],
  } as unknown as ExecutionSnapshot;
  const status = { pid: current.backendPid, apps, execution: { owner, epoch } } as unknown as RuntimeUpdateStatusObservation;
  const read = () => readRetiringRuntimeProcesses(async () => snapshot, status, current.guardianPid, 'verify');
  Object.assign(current, await read());
  const { digest } = await host.prepare();
  await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted' });
  snapshot.workers.pop();
  await expect(read()).rejects.toThrow(/worker/);
});

it.each(['missing child', 'overlap', 'missing generation'])('refuses a parentless worker with %s', async change => {
  const host = system();
  const app = host.registry.targets[0]!.apps[0]!;
  app.pid = null;
  if (change === 'missing child') host.live.retiredPids = [22, 23, 32];
  if (change === 'overlap') host.live.retiredPids = [22, 23, 32, 32];
  if (change === 'missing generation') app.generation = null;
  await expect(host.prepare()).rejects.toThrow(/inventory|generation/);
  expect(host.trace).toEqual([]);
});

it('rechecks the immutable project alongside the native release through both cold starts', async () => {
  const host = system();
  const project = await host.bindProject();
  const { digest, plan } = await host.prepare();
  expect(plan.systemPair?.projects).toEqual([project]);
  expect(plan.stacks[1]?.selection).toEqual({ kind: 'working-tree' });
  expect(plan.stacks[0]?.selection.kind).toBe('release');
  await expect(host.execute('apply', digest)).resolves.toMatchObject({ phase: 'accepted' });
  await expect(host.execute('recover', digest)).resolves.toMatchObject({ phase: 'rolled-back' });
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/b']);
});

it.each(['missing', 'duplicate', 'wrong scope', 'path', 'release', 'definition', 'generation', 'selection', 'archive'])(
  'rejects a conflicting immutable project review (%s)', async key => {
    const host = system();
    const project = await host.bindProject();
    if (key === 'missing') delete host.options.projects;
    if (key === 'duplicate') host.options.projects!.push(project);
    if (key === 'wrong scope') project.stack = 'other/stack';
    if (key === 'path') project.path += '/other';
    if (key === 'release') host.registry.targets[1]!.apps[0]!.release = { id: 'fixture', manifestSha256: sha('d') };
    if (key === 'definition') host.behavior.stopDefinition = sha('e');
    if (key === 'generation') host.behavior.stopGeneration = 'stale';
    if (key === 'selection') host.behavior.wrongSelection = true;
    if (key === 'archive') await fs.writeFile(path.join(project.path, 'omnitron.config.ts'), 'changed');
    await expect(host.prepare()).rejects.toThrow();
    expect(host.trace).toEqual([]);
    expect(host.control.runtimeRestartPrepare).not.toHaveBeenCalled();
  });

it.each(['revision', 'digest', 'scope', 'duplicate', 'missing', 'definition'])(
  'checks every source stop review against the original host qualification (%s)', async field => {
    const host = system();
    const reviews = host.options.stackReviews;
    if (field === 'revision') host.behavior.revision++;
    if (field === 'digest') reviews[0]!.digest = sha('f');
    if (field === 'scope') reviews[0]!.stack = 'other/live';
    if (field === 'duplicate') reviews.push(reviews[1]!);
    if (field === 'missing') reviews.pop();
    if (field === 'definition') reviews[1]!.definitionSha256 = sha('a');
    await expect(host.prepare()).rejects.toThrow();
    expect(host.trace).toEqual([]);
  });

it('rechecks the project and stop revision after admission before the first native stop', async () => {
  const host = system();
  await host.bindProject();
  const { digest } = await host.prepare();
  host.control.runtimeRestartPrepare.mockImplementationOnce(async () => {
    host.behavior.revision++;
    return structuredClone(host.configuration);
  });
  await expect(host.execute('apply', digest)).rejects.toThrow(/stop review changed/);
  expect(host.control.runtimeRestartRelease).toHaveBeenCalledExactlyOnceWith({ planDigest: digest });
  expect(host.trace).toEqual([]);
});

it('does not retire the accepted candidate when the retained immutable project has changed', async () => {
  const host = system();
  const project = await host.bindProject();
  const { digest } = await host.prepare();
  await host.execute('apply', digest);
  await fs.writeFile(path.join(project.path, 'delivery.json'), '{}');
  await expect(host.execute('recover', digest)).rejects.toThrow(/refused before retirement/);
  expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
  expect(host.hold).not.toHaveBeenCalled();
});

it('applies, re-observes and explicitly returns a user release through the cold transaction', async () => {
  const host = installedSystem();
  const { plan, options } = host;
  const { hostReview, target, residentReview: review } = options;
  const request = { hostReview, owner: plan.before.owner, guardian: plan.before.guardian,
    backend: target, target, revision: plan.before.revision };
  const generation = () => {
    const { ownerId, ownerPid, guardianPid, backendPid, processInventory } = host.live;
    return { ownerId, ownerPid, guardianPid, backendPid, epoch: processInventory!.epoch };
  };
  const defaults = await import('../../src/config/defaults.js');
  const runtime = await import('../../src/daemon/runtime-update-host.js');
  const targetCheck = vi.spyOn(runtime, 'verifyRuntimeUpdateTarget').mockResolvedValue({
    artifact: target, commit: plan.target.commit, directory: home, cli: 'fixture', node: 'fixture',
    nodeVersion: process.version, platform: 'linux', arch: process.arch,
  });
  vi.doMock('../../src/config/defaults.js', () => ({ ...defaults, OMNITRON_HOME: home }));
  vi.doMock('../../src/commands/runtime-update.js', () => ({
    callRuntime: (_runtime: unknown, args: string[]) => options.call(args),
  }));
  vi.doMock('../../src/commands/user-pair-receiver.js', () => ({
    prepareUserPairReceiver: async () => ({ result: { review } }),
  }));
  // Dispatch and its journal are checked in the native fixture. The boundary
  // here requires real on-disk cold phases and both retained launch sets.
  let saved: UserLifecycleResult;
  const retained: unknown[] = [];
  vi.doMock('../../src/commands/user-installation-retention.js', () => ({
    retireInterruptedCopy: async (instance: string, current: string, previous: string, revision: number,
      confirm: (fresh: boolean) => Promise<void>) => {
      await confirm(false);
      retained.push([instance, current, previous, revision, (await host.receipt())?.phase]);
      throw Error('Duplicate unavailable');
    },
  }));
  vi.doMock('../../src/commands/user-pair-journal.js', () => ({
    userLifecycleJournal: (lease: UserLifecycleLease) =>
      ({ intent: lease.current(), request, check: () => lease.signal.throwIfAborted(), terminal: () => saved,
        locked: (work: () => Promise<void>) => work() }),
  }));
  vi.doMock('../../src/commands/user-pair-lifecycle.js', () => ({
    readUserPairLifecycle: async () => saved,
    prepareUserPairLifecycle: async (lease: UserLifecycleLease) => {
      const { action, commandId, coldReview, epoch } = lease.current();
      const apply = action === 'apply';
      return {
        async stop() {
          expect((await host.receipt())?.phase).toBe(apply ? 'stopping' : 'stopping-candidate');
          await options.native.stop(host.live);
        },
        async assertStopped() { expect(await options.native.stopped(host.live)).toBe(true); },
        async start() {
          const receipt = await host.receipt();
          expect(receipt?.phase).toBe(apply ? 'starting' : 'restoring');
          await options.native.start(receipt!.plan, apply ? 'target' : 'previous');
          host.live.processInventory!.epoch = epoch + 2;
          for (const stack of host.configuration.stacks) for (const app of stack.launches) {
            app.releaseRoot = path.join(home, 'releases/fixture/.installed', apply ? 'c' : 'a');
            app.script = path.join(app.releaseRoot, 'index.js');
          }
          saved = { action, commandId, coldReview, review, generation: generation() };
          return saved;
        },
      };
    },
  }));
  try {
    const { prepareUserPairUpdate, runUserPairUpdate, readUserPairUpdate } = await import('../../src/commands/user-pair-update.js');
    const { signal } = new AbortController();
    const initial = generation();
    const prepare = () => prepareUserPairUpdate({ signal, current: () => ({ ...initial, hostReview, action: 'review' }) },
      request, options.stackReviews);
    await expect(prepare()).rejects.toThrow(/user release/);
    live.scope = plan.before.scope = host.live.scope = 'user';
    const preview = await prepare();
    expect(preview.plan.systemPair?.userStops).toEqual(options.stackReviews);
    expect(JSON.stringify(preview)).not.toContain('private-fixture-value');
    const coldReview = preview.digest, applyCommandId = sha('9');
    const issue = { action: 'apply' as const, ...initial, hostReview, review, coldReview, commandId: applyCommandId };
    const forward = { signal, current: () => issue };
    const foreign = { signal, current: () => ({ ...issue, coldReview: sha('2') }) };
    await expect(runUserPairUpdate(foreign, request)).rejects.toThrow(/prepared/);
    expect(host.trace).toEqual([]);
    expect(retained).toEqual([]);
    const applied = await runUserPairUpdate(forward, request);
    expect(applied.generation.ownerId).toBe('target');
    expect(retained).toEqual([[home, target, request.owner, request.revision, 'accepted']]);
    expect(await readUserPairUpdate(forward, request)).toEqual(applied);
    expect(await runUserPairUpdate(forward, request)).toEqual(applied);
    const app = host.registry.targets[0]!.apps[0]!;
    const prior = app.generation;
    app.generation = 'independent-restart';
    await expect(readUserPairUpdate(forward, request)).rejects.toThrow();
    app.generation = prior;
    expect(host.trace).toEqual(['stop incumbent', 'start target c/c']);
    const restore = { signal, current: () => ({ ...issue, ...applied.generation, action: 'restore' as const, commandId: sha('8'), applyCommandId }) };
    const restored = await runUserPairUpdate(restore, request);
    expect(restored.generation.ownerId).toBe('previous');
    expect(await readUserPairUpdate(restore, request)).toEqual(restored);
    await expect(readUserPairUpdate(forward, request)).rejects.toThrow();
    expect(host.trace).toEqual(['stop incumbent', 'start target c/c', 'stop target', 'start previous a/c']);
    expect(retained).toHaveLength(1);
  } finally {
    targetCheck.mockRestore();
    vi.doUnmock('../../src/commands/user-installation-retention.js');
    vi.doUnmock('../../src/config/defaults.js');
    vi.doUnmock('../../src/commands/runtime-update.js');
    vi.doUnmock('../../src/commands/user-pair-receiver.js');
    vi.doUnmock('../../src/commands/user-pair-journal.js');
    vi.doUnmock('../../src/commands/user-pair-lifecycle.js');
  }
}, 18_000);
