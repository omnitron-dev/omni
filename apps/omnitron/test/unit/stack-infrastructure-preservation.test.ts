import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/services/project.service.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { sourceRenewalBase, type SourceRenewal } from '../../bin/source-renewal.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { preservationDigest } from '../../src/infrastructure/existing-containers.js';
import { localStackInventory } from '../../src/project/local-stack-inventory.js';
import { retainedGatewayPair } from '../../src/project/release-handoff.js';
import { assertRenewalAuthority, assertRenewalReceipt, preservedLaunchMaterial, renewalOwnerInventory, reviewRetainedPreservation, reviewRuntimePreservation } from '../../src/project/preservation-renewal.js';
import { provisionedInventory, stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { reviewReleasePreservation, reviewUnchangedGatewayReturn } from '../../src/project/remote-placement.js';
import { stackNodeKey } from '../../src/project/stack-placement.js';
import type { RuntimeRestartStack, RuntimeUpdateStack } from '../../src/shared/dto/runtime-update.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { resolveInfrastructureDefinition } from '../../src/infrastructure/infrastructure-definition.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import { recoveryState } from '../../src/daemon/recovery-state.js';
import * as runtime from '../../src/infrastructure/container-runtime.js';
import type { ExistingInfrastructureReview } from '../../src/shared/dto/project.js';

const native = vi.hoisted(() => ({ review: vi.fn(), verifiedContainers: vi.fn(), services: vi.fn() }));
vi.mock('../../src/infrastructure/existing-containers.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/infrastructure/existing-containers.js')>(),
  reviewExistingContainers: native.review,
  inspectExistingInfrastructure: async (...args: unknown[]) => {
    const review = await native.review(...args);
    return { review, state: { ready: review.digest !== null, services: native.services() }, verifiedContainers: native.verifiedContainers() };
  },
}));
const logger: any = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger };
const scope = { project: 'sample', stack: 'dev' };
const digest = 'a'.repeat(64);
const observation = (): ExistingInfrastructureReview => ({ protocol: 1, mode: 'preserve', scope, digest, checks: [], containers: [] });
const directories: string[] = [];
beforeEach(() => { native.review.mockReset().mockResolvedValue(observation()); native.verifiedContainers.mockReset(); native.services.mockReset().mockReturnValue({}); });
afterEach(() => { vi.restoreAllMocks(); for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preserved-stack-')); directories.push(directory);
  const script = path.join(directory, 'app.js'); fs.writeFileSync(script, 'throw Error("DO NOT EXECUTE DURING REVIEW")');
  const config: any = { apps: [{ name: 'api', script }], stacks: { dev: { type: 'local', infrastructure: { postgres: { databases: { api: { migrate: true } } } } } } };
  const values = new Map<string, unknown>();
  const store = {
    kvGetSync: (key: string) => values.get(key) ?? null,
    kvUpdateSync: (key: string, update: (value: unknown) => unknown) => { const value = update(values.get(key) ?? null); values.set(key, structuredClone(value)); return value; },
  };
  const service: any = Object.assign(Object.create(ProjectService.prototype), {
    logger, daemonStateStore: store,
    registry: { get: () => ({ path: directory, registeredAt: '2026-11-12T00:00:00Z' }) },
    getLoadedConfig: () => config, loadProjectConfig: vi.fn(async () => config),
    resolveStacks: () => config.stacks, resolveStackApps: () => config.apps,
    localSelection: () => ({ read: () => ({ revision: 1, release: null }) }),
    assertStartAuthority: vi.fn(),
    stackEnvFor: vi.fn(async () => ({ api: { PRIVATE_VALUE: 'never-print-this-secret' } })),
    loadAppDefinitions: vi.fn(), runStackMigrations: vi.fn(),
    stackEntryBuilder: () => (entry: unknown) => entry,
    infraManager: {
      reviewPreservation: vi.fn(async () => observation()), provisionStack: vi.fn(),
      preserveStack: vi.fn(async () => ({ getDesiredServices: () => [], getState: () => ({ ready: true, services: {} }) })),
    },
    startsInFlight: new Map(), stopsInFlight: new Map(), stackStates: new Map([['sample/dev', {}]]),
    orchestrator: { startApp: vi.fn(), enableStackExecution: vi.fn() }, emit: vi.fn(), audit: { record: vi.fn() },
  });
  return { service, config, script, values };
}

describe('local preservation revalidation', () => {
  const managers: StackInfrastructureManager[] = [];
  afterEach(() => { for (const manager of managers.splice(0)) manager.dispose(); });

  async function restarted(unified = false, retainedStarts = false, watched = false) {
    const f = fixture();
    if (watched) f.config.apps = Array.from({ length: 7 }, (_, index) => ({
      name: 'app' + index, script: f.script, watch: index < 6 }));
    const manager = new StackInfrastructureManager(logger);
    managers.push(manager);
    f.service.infraManager = manager;
    f.service.registry.resolveStack = (input: typeof scope) => input;
    f.service.nodeStackStop = { busy: false, assertMutable: vi.fn() };
    const stack = f.config.stacks.dev;
    stack.infrastructure = unified ? { services: { redis: { preset: 'redis' } } } : { redis: {} };
    const state = { generation: 'a', id: '1', unhealthy: false, ingress: false, startedAt: '2026-08-02T10:00:00.000000001Z' };
    native.review.mockImplementation(async (desired: ResolvedContainer[]) => {
      if (retainedStarts) native.services.mockImplementation(() => Object.fromEntries(desired.map(({ name }) =>
        [name, { name, containerId: state.id.repeat(64), startedAt: state.startedAt, status: 'running' }])));
      const result = observation();
      result.containers = desired.map(({ name }) => ({ name, id: state.id.repeat(64), fingerprint: state.generation.repeat(64) }));
      result.checks = desired.map(({ name }) => ({ code: 'infrastructure.preserved', state: 'pass', resource: name, message: 'Verified' }));
      if (state.ingress) result.retainedIngress = { name: 'origin', id: '7'.repeat(64), generation: '2', fingerprint: digest };
      result.digest = state.unhealthy ? null : preservationDigest(desired, result);
      return result;
    });
    const saved = await f.service.reviewStackStart(scope.project, scope.stack);
    expect(saved.digest).toMatch(/^[a-f0-9]{64}$/);
    const owner = await manager.preserveStack(scope.project, scope.stack, stack, stack.infrastructure,
      saved.targets[0].infrastructure.digest, new Map(), path.dirname(f.script));
    f.service.setInfrastructurePolicy(scope.project, scope.stack, saved.digest);
    const policy = () => f.service.infrastructurePolicy(scope.project, scope.stack).review;
    const rpc = new ProjectRpcService(f.service, f.service.audit);
    state.generation = 'b';
    const provisions = vi.spyOn(manager, 'provisionStack');
    const preserves = vi.spyOn(manager, 'preserveStack');
    const starts = vi.spyOn(f.service, 'startStack');
    return { ...f, rpc, owner, state, manager, saved, policy, provisions, preserves, starts };
  }

  async function watchedRestart() {
    const f = await restarted(false, false, true);
    let head: SourceRenewal | null = null;
    const execution = new OrchestratorService(logger, {} as never, {
      getExecutionIntent: () => ({ phase: 'running', revision: 0 }),
      sourceRenewal: () => head,
      acceptSourceRenewal: (_: unknown, commit: (current: SourceRenewal | null) => SourceRenewal) => (head = commit(head)),
    } as never, process.cwd());
    execution.devMode = true;
    const internal = execution as any;
    const handles = f.config.apps.map((app: any) => {
      const handle = new AppHandle({ ...app, name: 'sample/dev/' + app.name }, 'classic');
      handle.status = 'online';
      handle.pid = process.pid;
      internal.handles.set(handle.name, handle);
      return handle;
    }) as AppHandle[];
    const registrations = handles.slice(0, 6).map(h => ({ name: h.name, directory: path.dirname(f.script) }));
    const build = { state: 'stable', attempt: 4, accepted: 4 };
    internal.fileWatcher = { getWatchedApps: () => registrations, watchStatus: () => build };
    f.service.orchestrator = execution;
    const preview = await f.rpc.revalidateStack(scope);
    const apply = () => f.rpc.revalidateStack({ ...scope, review: preview.digest });
    return { ...f, build, registrations, handles, apply, preview, execution, head: () => head };
  }

  it.each(['development', 'registry'])('refuses an owner without source renewal support for %s', async mode => {
    const f = await restarted();
    if (mode === 'development') f.service.orchestrator.devMode = true;
    else {
      const directory = path.join(path.dirname(f.script), '.omnitron/dev-sdk');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'transition.json'), '{}');
    }
    f.service.orchestrator.getExecutionCapabilities = () => ({ stackControl: 1 });
    const preview = await f.rpc.revalidateStack(scope);
    await expect(f.rpc.revalidateStack({ ...scope, review: preview.digest })).rejects.toThrow('sourceWatchRenewal@1');
    expect(f.policy()).toBe(f.saved.digest);
    expect(f.owner.captureRecoveryState().preservation?.digest).toBe(preview.previous);
  });

  it.each(['debounce', 'failed', 'ABA', 'missing', 'owner', 'registration', 'definition'])(
    'refuses a delayed native renewal after %s without replacing either receipt', async change => {
      const f = await watchedRestart();
      const inspect = f.execution.inspectSourceGroup.bind(f.execution);
      const registration = f.service.registry.get;
      vi.spyOn(f.execution, 'inspectSourceGroup').mockImplementationOnce(async request => {
        const snapshot = await inspect(request);
        if (change === 'registration') {
          const old = f.service.registry.get();
          f.service.registry.get = () => ({ ...old, registeredAt: '2026-11-20T00:00:00Z' });
        } else native.review.mockImplementationOnce(async (...args) => {
          if (change === 'owner') (f.execution as any).localRenewalOwner = 'new owner';
          if (change === 'definition') f.handles[0]!.redefine({ ...f.handles[0]!.entry, watch: false });
          if (change === 'missing') f.registrations.pop();
          if (change === 'ABA') Object.assign(f.build, { attempt: 5, accepted: 5 });
          if (change === 'debounce') Object.assign(f.build, { state: 'pending', attempt: 5 });
          if (change === 'failed') Object.assign(f.build, { state: 'failed', attempt: 5 });
          return native.review(...args);
        });
        return snapshot;
      });
      await expect(f.apply()).rejects.toThrow(change === 'definition' ? /watch binding/ : /source|renewal|registration/i);
      expect(f.head()).toBeNull();
      if (change === 'registration') {
        expect(f.service.infrastructurePolicy(scope.project, scope.stack)).toBeNull();
        f.service.registry.get = registration;
      }
      expect(f.policy()).toBe(f.preview.savedStart);
      expect(f.owner.captureRecoveryState().preservation?.digest).toBe(f.preview.previous);
    });

  it('replays a lost owner answer then links two native renewals with six watched and one unwatched app', async () => {
    const f = await watchedRestart();
    const commit = f.execution.commitSourceRenewal.bind(f.execution);
    vi.spyOn(f.execution, 'commitSourceRenewal').mockImplementationOnce(async request => {
      await commit(request);
      throw Error('lost owner answer');
    });
    await expect(f.apply()).rejects.toThrow('lost owner answer');
    const first = f.head();
    expect(first?.attempts.map(([, attempt]) => attempt)).toEqual([4, 4, 4, 4, 4, 4, null]);
    expect(f.policy()).toBe(f.preview.savedStart);
    await f.apply();
    expect(f.head()).toEqual(first);
    f.state.generation = 'c';
    const next = await f.rpc.revalidateStack(scope);
    await f.rpc.revalidateStack({ ...scope, review: next.digest });
    const chain = f.service.infrastructurePolicy(scope.project, scope.stack).sourceRenewals;
    expect(chain).toEqual([first, f.head()]);
    expect(sourceRenewalBase(chain, scope, f.policy())).toBe(f.preview.savedStart);
    expect(() => sourceRenewalBase(chain.slice(1), scope, f.policy())).toThrow();
    const delayed = vi.mocked(f.execution.commitSourceRenewal).mock.calls[0]![0];
    await expect(commit(delayed)).rejects.toThrow(/renewal head/);
    // Refreshing the observed CAS token cannot rebase an earlier decision.
    await expect(commit({ ...delayed, head: chain[1].digest })).rejects.toThrow(/renewal head/);
    expect(f.head()).toEqual(chain[1]);
  });

  async function recovering() {
    const f = await restarted(false, true);
    const registration = { ...f.service.registry.get(), name: scope.project, enabledStacks: [scope.stack] };
    f.service.registry.get = () => registration;
    f.service.registry.listRegistrations = () => [registration];
    f.service.resumeBackoff = new Map();
    f.service.reconcilingStacks = true;
    const runtime = { config: f.config.stacks.dev, status: 'running', startedAt: 1, infraService: f.owner };
    f.service.stackStates.set('sample/dev', runtime);
    f.state.startedAt = '2026-08-02T10:00:00.000000002Z';
    const tick = async () => {
      await (f.owner as any).healthSweep();
      await f.service.reconcileEnabledStacks();
    };
    return { ...f, tick, runtime, registration };
  }

  it('recovers later starts through the enabled reconciler without restarting applications, then goes idle', async () => {
    const f = await recovering();
    const inspect = vi.spyOn(f.manager, 'inspectPreservedRestart');
    const next = await f.service.reviewStackStart(scope.project, scope.stack);
    await f.tick();
    expect(f.owner.getState().ready).toBe(true);
    expect(f.policy()).toBe(next.digest);
    expect(f.policy()).not.toBe(f.saved.digest);
    expect(f.owner.needsRestartRecovery()).toBe(false);
    await f.tick();
    expect(inspect).toHaveBeenCalledTimes(1);
    for (const call of [f.provisions, f.preserves, f.starts, f.service.runStackMigrations, f.service.orchestrator.startApp])
      expect(call).not.toHaveBeenCalled();
  });

  it.each(['same start', 'older', 'replacement', 'unhealthy', 'disabled', 'stopping', 'held'])(
    'does not authorize an automatic repair on %s', async reason => {
      const f = await recovering();
      if (reason === 'same start') f.state.startedAt = '2026-08-02T10:00:00.000000001Z';
      if (reason === 'older') f.state.startedAt = '2026-08-01T10:00:00Z';
      if (reason === 'replacement') f.state.id = '2';
      if (reason === 'unhealthy') f.state.unhealthy = true;
      if (reason === 'disabled') f.registration.enabledStacks = [];
      if (reason === 'stopping') f.runtime.status = 'stopping';
      if (reason === 'held') f.service.nodeStackStop.busy = true;
      await f.tick();
      expect(f.owner.getState().ready).toBe(false);
      expect(f.policy()).toBe(f.saved.digest);
      expect(f.starts).not.toHaveBeenCalled();
    });

  it('waits through incomplete observations and preserves separate application launch approval', async () => {
    const f = await recovering();
    f.state.unhealthy = true;
    await f.tick();
    expect(f.owner.getState().ready).toBe(false);
    f.state.unhealthy = false;
    fs.appendFileSync(f.script, '\n// changed locally');
    await f.tick();
    expect(f.owner.getState().ready).toBe(true);
    expect(f.policy()).toBe(f.saved.digest);
    expect(f.starts).not.toHaveBeenCalled();
  });

  async function restartReview(unified = false) {
    const f = await restarted(unified);
    const monitor = f.owner.captureRecoveryState();
    const retained: RuntimeRestartStack = { ...scope, ...f.service.registry.get(), definition: f.config.stacks.dev, selection: null,
      environment: await f.service.stackEnvFor(), declarations: [], entries: f.config.apps, launches: f.config.apps,
      review: await f.service.reviewStackStart(scope.project, scope.stack) };
    const stack: RuntimeUpdateStack = { ...scope, runtimeScope: scope, path: retained.path, enabled: true, status: 'degraded',
      infrastructureMode: 'preserve', infrastructureReview: f.policy(), selection: { kind: 'working-tree' }, apps: [] };
    const renewal = reviewRuntimePreservation(stack, retained, monitor);
    return { f, retained, monitor, stack, renewal };
  }

  async function legacyRedis(unified = true) {
    const { f, retained, monitor, stack } = await restartReview(unified);
    const redis = monitor.containers[0]!;
    expect(redis.startupTimeout).toBe(1_800_000);
    delete redis.startupTimeout;
    const sealPrevious = () => {
      const previous = monitor.preservation!;
      previous.digest = preservationDigest(monitor.containers, previous);
      stack.infrastructureReview = stackDefinitionFingerprint([...preservedLaunchMaterial(retained, null), [['local', previous.digest]]]);
    };
    sealPrevious();
    const inspect = () => reviewRetainedPreservation(stack, retained, monitor, [[scope.project, { config: f.config, loadedAt: 1 }]]);
    return { f, redis, retained, monitor, stack, inspect, sealPrevious };
  }

  it.each([true, false])('replays both full receipts for the inherited Redis startup wait (unified=%s)', async unified => {
    const { f, redis, retained, monitor, stack, inspect } = await legacyRedis(unified);
    const before = structuredClone(monitor);
    expect(() => reviewRuntimePreservation(stack, retained, monitor)).toThrow(/declaration digest/);
    const renewal = await inspect();
    expect(renewal).toMatchObject({ savedStart: stack.infrastructureReview, currentStart: retained.review.digest,
      startupWait: { name: redis.name, previousMs: 120_000, currentMs: 1_800_000 } });
    expect(() => assertRenewalReceipt(renewal, retained.review, stack.infrastructureReview!)).not.toThrow();
    expect(monitor).toEqual(before);
    expect(f.starts).not.toHaveBeenCalled();
    fs.appendFileSync(f.script, '\n// different launch');
    await expect(inspect()).rejects.toThrow(/launches differ/);
  });

  it('keeps the imported catalogue observation distinct from the retained working-tree launch', async () => {
    const { stack, retained, monitor, f } = await legacyRedis();
    const project = { name: 'suite', displayName: 'Suite', registeredAt: retained.registeredAt,
      path: '/registered', totalStacks: 1, runningStacks: 1, enabledStacks: ['local'],
      configurations: [{ name: 'import', path: retained.path, runtimeProject: scope.project, stacks: { dev: 'local' } }] };
    const inventory = localStackInventory({ online: true, projects: [project] },
      [{ project: project.name, path: project.path, stacks: [{
        name: 'local', type: 'local', status: stack.status, config: retained.definition, runtimeScope: scope,
        infrastructureMode: 'preserve', infrastructureReview: stack.infrastructureReview, infrastructure: { ready: false, services: {} },
        nodes: [], apps: [], portRange: null, startedAt: null, uptime: 0, attachedAt: null,
      }] }],
      { pid: 10, appsTotal: 0, appsOnline: 0, apps: [], execution: {
        mode: 'resident', handoffSupported: true, connection: { status: 'connected', observedAt: null, error: null },
        blockers: { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0 },
      } });
    const original = inventory.targets[0]!;
    expect(original.selection).toEqual({ kind: 'unreported' });
    expect(retained.review.selection).toEqual({ workingTree: true });
    const inspect = () => reviewRetainedPreservation(original, retained, monitor, [[scope.project, { config: f.config, loadedAt: 1 }]]);
    const renewal = await inspect();
    expect(renewal.startupWait?.previousMs).toBe(120_000);
    expect(original.selection).toEqual({ kind: 'unreported' });
    const reviewed = { ...original, savedSelection: original.selection, selection: { kind: 'working-tree' as const },
      startReview: retained.review.digest!, preservationRenewal: renewal };
    const infra = { containers: renewal.containers, schemaScope: 'all' as const, database: null, digest };
    expect(() => assertRenewalAuthority(reviewed, reviewed.startReview, renewal, infra)).not.toThrow();
    expect(() => assertRenewalAuthority({ ...reviewed, selection: original.selection }, reviewed.startReview, renewal, infra)).toThrow();
    const release = { kind: 'release' as const, id: 'another', manifestSha256: digest };
    expect(() => assertRenewalAuthority({ ...reviewed, savedSelection: release }, reviewed.startReview, renewal, infra)).toThrow();
    original.apps.push({ name: 'api', handleKey: 'sample/dev/api', status: 'online', pid: 42, generation: 'current', health: 'healthy', release });
    await expect(inspect()).rejects.toThrow(/working tree/);
    original.apps.pop();
    for (const selection of [undefined, {}, { release: 'another' }, { workingTree: true, release: 'another' }] as const) {
      if (selection) retained.review.selection = selection;
      else delete retained.review.selection;
      await expect(inspect()).rejects.toThrow(/working tree/);
    }
  });

  it.each(['explicit', 'override', 'app override', 'command', 'previous', 'native', 'ingress', 'digest', 'selection'] as const)(
    'refuses to combine the inherited wait with %s drift', async kind => {
      const { redis, retained, monitor, stack, inspect, sealPrevious } = await legacyRedis();
      if (kind === 'explicit') monitor.config.services!['redis']!.startupTimeout = 1_800_000;
      if (kind === 'override' || kind === 'app override')
        monitor.serviceOverrides = { [kind === 'override' ? 'redis' : 'undefined/redis']: { startupTimeout: 1_800_000 } };
      if (kind === 'command') redis.command = ['redis-server', '--appendonly', 'no'];
      if (kind === 'previous') redis.startupTimeout = 120_000;
      if (kind === 'native') monitor.preservation!.containers[0]!.id = '3'.repeat(64);
      if (kind === 'ingress') monitor.preservation!.retainedIngress = { name: 'edge', id: '7'.repeat(64), generation: '2', fingerprint: digest };
      if (kind === 'selection') stack.selection = { kind: 'release', id: 'other', manifestSha256: digest };
      sealPrevious();
      if (kind === 'digest') retained.review.digest = digest;
      await expect(inspect()).rejects.toThrow();
    });

  it('distinguishes a missing observation, a different owner and a changed inventory from the same owner', () => {
    const initial = { ownerId: 'owner', processInventory: { epoch: 4, digest } };
    const retained = { ownerId: 'owner', inventoryDigest: digest };
    expect(renewalOwnerInventory(initial, retained)).toEqual(initial.processInventory);
    expect(() => renewalOwnerInventory({ ownerId: 'owner' }, retained)).toThrow('Missing private process inventory');
    expect(() => renewalOwnerInventory(initial, { ...retained, ownerId: 'other' })).toThrow('Execution owner changed');
    expect(() => renewalOwnerInventory(initial, { ...retained, inventoryDigest: 'invalid' })).toThrow('omitted');
    expect(() => renewalOwnerInventory(initial, { ...retained, inventoryDigest: 'b'.repeat(64) })).toThrow(/aaaaaaaaaaaa.*bbbbbbbbbbbb.*same owner/);
  });

  it('identifies a rejected declaration from the retained resolver without disclosing its values or granting authority', async () => {
    const { f, retained, monitor, stack } = await restartReview();
    const review = () => reviewRetainedPreservation(stack, retained, monitor, [[scope.project, { config: f.config, loadedAt: 1 }]]);
    const current = retained.review.targets[0]!.infrastructure!;
    retained.definition.infrastructure = { redis: { password: 'never-print-this-secret' } };
    const desired = await f.manager.planStack(scope.project, scope.stack, retained.definition, retained.definition.infrastructure);
    current.digest = preservationDigest(desired, current);
    await expect(review()).rejects.toThrow(/^sample\/dev .*same scope, container IDs and ingress.*\(environment.*\)\.$/);
    await expect(review()).rejects.not.toThrow('never-print');
    current.digest = digest;
    await expect(review()).rejects.toThrow('could not reproduce');
    current.scope = { ...scope, project: 'other' };
    await expect(review()).rejects.toThrow('ownership scope changed');
    expect(f.policy()).toEqual(f.saved.digest);
    expect(f.provisions).not.toHaveBeenCalled();
  });

  it('reports a different declaration ordering only when both projections reproduce their own digest', async () => {
    const { f, retained, monitor, stack } = await restartReview();
    const approved = monitor.preservation!;
    monitor.containers = monitor.containers.map(item => Object.fromEntries(Object.entries(item).reverse()) as ResolvedContainer);
    const inspect = () => reviewRetainedPreservation(stack, retained, monitor, [[scope.project, { config: f.config, loadedAt: 1 }]]);
    await expect(inspect()).rejects.toThrow('unchanged preserved declaration');
    approved.digest = preservationDigest(monitor.containers, approved);
    await expect(inspect()).rejects.toThrow('JSON property order');
    expect(f.policy()).toEqual(f.saved.digest);
  });

  it('reproduces the same renewal from a legacy monitor and a retained launch without changing running state', async () => {
    const { f, retained, monitor, stack, renewal } = await restartReview();
    const { previous, current, savedStart, currentStart, containers } = await f.rpc.revalidateStack(scope);
    expect(renewal).toEqual({ previous, current, savedStart, currentStart, containers });
    expect(JSON.stringify(renewal)).not.toContain('never-print');
    expect(() => assertRenewalReceipt(renewal, retained.review, savedStart)).not.toThrow();
    expect(() => assertRenewalReceipt(renewal, retained.review, currentStart)).toThrow();
    expect(() => assertRenewalReceipt({ ...renewal, containers: [] }, retained.review, savedStart)).toThrow();
    for (const change of [{ enabled: false }, { infrastructureReview: null }, { infrastructureReview: digest },
      { path: '/another' }, { runtimeScope: { ...scope, stack: 'other' } }])
      expect(() => reviewRuntimePreservation({ ...stack, ...change }, retained, monitor)).toThrow();
    for (const change of [{ registeredAt: 'other' }, { environment: {} }, { entries: [] }])
      expect(() => reviewRuntimePreservation(stack, { ...retained, ...change }, monitor)).toThrow();
    for (const change of [{ monitoring: false }, { preservationPending: true as const }, { containers: [] }])
      expect(() => reviewRuntimePreservation(stack, retained, { ...monitor, ...change })).toThrow();
    for (const change of [{ ingress: true }, { ingress: false, id: '2' }, { id: '1', unhealthy: true }]) {
      Object.assign(f.state, change);
      const review = await f.service.reviewStackStart(scope.project, scope.stack);
      expect(() => reviewRuntimePreservation(stack, { ...retained, review }, monitor)).toThrow();
    }
    fs.appendFileSync(f.script, '\n// different bytes');
    expect(() => reviewRuntimePreservation(stack, retained, monitor)).toThrow();
    expect(() => f.service.renewPreservedStart(scope, digest, currentStart)).toThrow();
    expect(f.policy()).toEqual(savedStart);
    for (const call of [f.provisions, f.preserves, f.starts, f.service.runStackMigrations]) expect(call).not.toHaveBeenCalled();
  });

  it.each(['target', 'restore-before', 'restore-after', 'different-generation', 'different-authority', 'revoked']
    .flatMap(phase => [true, false].map(inherited => ({ phase, inherited }))))(
    'replays both launch digests before persisting cold-start authority ($phase, inherited=$inherited)', async ({ phase, inherited }) => {
      const fixture = inherited ? await legacyRedis() : await restartReview();
      const { f, retained } = fixture;
      const renewal = 'inspect' in fixture ? await fixture.inspect() : fixture.renewal;
      if (inherited) f.service.setInfrastructurePolicy(scope.project, scope.stack, renewal.savedStart);
      const direction = phase.startsWith('restore') ? 'previous' : 'target';
      const cold = { scope, direction, digest, preservationRenewal: renewal, review: renewal.currentStart, ownerId: 'new-owner' };
      if (phase === 'restore-after') f.service.setInfrastructurePolicy(scope.project, scope.stack, renewal.currentStart);
      if (phase === 'different-generation') f.state.generation = 'd';
      if (phase === 'different-authority') f.service.setInfrastructurePolicy(scope.project, scope.stack, digest);
      const initial = f.policy();
      f.service.readColdBatch = async () => phase === 'revoked' ? null :
        { direction, digest, phase: direction === 'target' ? 'starting' : 'restoring' };
      const stopBeforeLaunch = vi.fn(() => { throw Error('before launch'); });
      f.service.staticDirOf = stopBeforeLaunch;
      const run = () => f.service.runStackStart(scope.project, scope.stack, 'boot', false, undefined, {}, false, false,
        { mode: 'preserve', review: cold.review, cold, retained });
      const refused = phase.startsWith('different') || phase === 'revoked';
      await expect(run()).rejects.toThrow(refused ? /no startup effects|changed/ : 'before launch');
      expect(f.policy()).toBe(refused ? initial : renewal.currentStart);
      expect(stopBeforeLaunch).toHaveBeenCalledTimes(refused ? 0 : 1);
      await expect(run()).rejects.toThrow('already attempted');
      expect(f.provisions).not.toHaveBeenCalled();
    });

  it('renews only the Docker generation, retaining the observer and the original launch, including across handoff', async () => {
    const f = await restarted();
    await expect(f.manager.prepareHandoff()).rejects.toThrow('Preserved infrastructure changed');
    const token = recoveryState.token();
    const preview = await f.rpc.revalidateStack(scope);
    expect(preview).toMatchObject({ applied: false, launch: 'renew', containers: [{ changed: true }], savedStart: f.saved.digest });
    expect(recoveryState.token()).toBe(token);
    expect(f.service.audit.record).not.toHaveBeenCalled();
    expect(f.policy()).toBe(f.saved.digest);
    expect(f.owner.captureRecoveryState().preservation?.digest).toBe(preview.previous);
    const result = await f.rpc.revalidateStack({ ...scope, review: preview.digest });
    expect(result).toEqual({ ...preview, applied: true });
    expect(f.policy()).toBe(preview.currentStart);
    expect(f.manager.getInstance(scope.project, scope.stack)).toBe(f.owner);
    expect((await f.manager.prepareHandoff())[0]?.infrastructure.preservation?.digest).toBe(result.current);
    f.manager.resumeAfterHandoff();
    await expect(f.rpc.revalidateStack({ ...scope, review: preview.digest })).rejects.toThrow(/changed after review/);
    expect((await f.rpc.revalidateStack(scope)).launch).toBe('unchanged');
    for (const call of [f.provisions, f.preserves, f.starts, f.service.loadAppDefinitions, f.service.runStackMigrations,
      f.service.orchestrator.startApp]) expect(call).not.toHaveBeenCalled();
    expect(f.service.audit.record).toHaveBeenCalledOnce();
    expect(JSON.stringify([result, f.service.audit.record.mock.calls])).not.toContain('never-print-this-secret');
  });

  it('does not approve a changed script even when the same containers can be observed', async () => {
    const f = await restarted();
    const stale = await f.rpc.revalidateStack(scope);
    fs.appendFileSync(f.script, '\n// a new release');
    await expect(f.rpc.revalidateStack({ ...scope, review: stale.digest })).rejects.toThrow(/changed after review/);
    const preview = await f.rpc.revalidateStack(scope);
    expect(preview.launch).toBe('separate-review-required');
    await f.rpc.revalidateStack({ ...scope, review: preview.digest });
    expect(f.policy()).toBe(f.saved.digest);
    expect(f.owner.captureRecoveryState().preservation?.digest).toBe(preview.current);
    expect((await f.rpc.revalidateStack(scope)).launch).toBe('separate-review-required');
  });

  it('binds the public name and the registered allocation and refuses an alias change during the final observation', async () => {
    const f = await restarted();
    const logical = { project: 'workspace', stack: 'local' };
    f.service.registry.resolveStack = () => scope;
    const preview = await f.rpc.revalidateStack(logical);
    expect(preview).toMatchObject({ scope: logical, runtime: scope });
    await expect(f.rpc.revalidateStack({ ...scope, review: preview.digest })).rejects.toThrow(/changed after review/);
    const probe = native.review.getMockImplementation()!;
    native.review.mockImplementationOnce(probe).mockImplementationOnce(async (...args) => {
      f.service.registry.resolveStack = () => ({ ...scope, project: 'another' });
      return probe(...args);
    });
    await expect(f.rpc.revalidateStack({ ...logical, review: preview.digest })).rejects.toThrow(/registration or authority/);
    expect(f.owner.captureRecoveryState().preservation?.digest).toBe(preview.previous);
    expect(f.policy()).toBe(f.saved.digest);
  });

  it('refuses a missing approval and cannot silently upgrade a transient preservation hold', async () => {
    const f = await restarted();
    f.service.setInfrastructurePolicy(scope.project, scope.stack, null);
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/approved preserve start/);
    expect(f.policy()).toBeNull();
    f.service.setInfrastructurePolicy(scope.project, scope.stack, null, true);
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/approved preserve start/);
  });

  it.each([{ id: '2' }, { ingress: true }, { unhealthy: true }])('rejects inventory or health drift %j', async drift => {
    const f = await restarted();
    Object.assign(f.state, drift);
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(drift.id ? 'identities changed for' : drift.ingress ? 'ingress receipt' : 'Cannot verify');
    expect(f.policy()).toBe(f.saved.digest);
  });

  it('refuses a changed service definition, a cold update, managed allocations and competing lifecycle operations', async () => {
    const f = await restarted();
    f.service.nodeStackStop.assertMutable.mockImplementationOnce(() => { throw Error('Unconfirmed stop'); });
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/Unconfirmed stop/);
    f.config.stacks.dev.infrastructure.redis.port = 6381;
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/declaration/);
    f.service.readColdBatch = () => ({});
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/local platform update/);
    f.service.readColdBatch = () => null;
    f.config.stacks.dev.managedOrigin = scope;
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/local stack/);
    f.service.startsInFlight.set('sample/dev', {});
    await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/lifecycle ownership/);
    expect(f.policy()).toBe(f.saved.digest);
  });

  it('reprobes at commit, keeps both receipts on failure, and releases all guards for a fresh review', async () => {
    const f = await restarted();
    const preview = await f.rpc.revalidateStack(scope);
    const apply = () => f.rpc.revalidateStack({ ...scope, review: preview.digest });
    const probe = native.review.getMockImplementation()!;
    native.review.mockImplementationOnce(probe).mockImplementationOnce(async (...args) => {
      await expect(f.manager.prepareHandoff()).rejects.toThrow(/ownership/);
      await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/lifecycle ownership/);
      f.state.generation = 'c';
      return probe(...args);
    });
    await expect(apply()).rejects.toThrow(/changed during revalidation/);
    f.state.generation = 'b';
    vi.spyOn(f.service.daemonStateStore, 'kvUpdateSync').mockImplementationOnce(() => { throw Error('disk full'); });
    await expect(apply()).rejects.toThrow(/disk full/);
    expect(f.policy()).toBe(f.saved.digest);
    expect(f.owner.captureRecoveryState().preservation?.digest).toBe(preview.previous);
    expect(f.service.audit.record).not.toHaveBeenCalled();
    await expect(apply()).resolves.toMatchObject({ applied: true });
  });

  it('rejects extra authority and malformed digests before inspection', async () => {
    const f = await restarted();
    native.review.mockClear();
    for (const input of [{ review: null }, { review: ' ' + digest }, { force: true }, { project: '' }])
      await expect(f.rpc.revalidateStack({ ...scope, ...input } as never)).rejects.toThrow(/exact revalidation/);
    expect(native.review).not.toHaveBeenCalled();
  });
});

describe('stack preservation admission', () => {
  it('reads the recorded full stop of an application-only receiver across a daemon restart', async () => {
    const f = fixture();
    const origin = { project: 'sample', stack: 'prod' };
    f.config.stacks.dev = { type: 'local', managedOrigin: origin, infrastructureOwnership: 'controller' };
    const file = path.join(path.dirname(f.script), 'state.db');
    const previous = new DaemonStateStore(logger, file);
    const operationId = 'retire';
    const observedAt = new Date().toISOString();
    f.service.daemonStateStore = previous;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.parse(observedAt) - 1000);
      f.service.setInfrastructurePolicy(scope.project, scope.stack, null);
    } finally { vi.useRealTimers(); }
    const plan = { protocol: 1, ...origin, applications: true, operationId, containers: [{ id: 'before', name: 'store' }],
      execution: { ...scope, revision: 6, phase: 'running', apps: [{ name: 'sample/dev/api', generation: 'previous' }] } };
    const receipt = { protocol: 1, ...origin, operationId, outcome: 'stopped', observedAt, removedContainers: ['before'],
      applications: { ...scope, operationId, revision: 7, stopped: ['sample/dev/api'], observedAt } };
    const journal = 'lifecycle:node-stack-stops:v1';
    previous.kvSetSync(journal, { 'sample/prod': { plan, receipt, phase: 'stopped' } });
    await previous.dispose();
    const current = new DaemonStateStore(logger, file);
    try {
      f.service.daemonStateStore = current;
      f.service.nodeStackStop = new NodeStackStop(current, {} as never);
      f.service.startStackOnce = vi.fn(async () => ({}));
      await f.service.startStack('sample', 'dev', { source: 'operator' });
      expect(f.service.startStackOnce.mock.calls[0][7]).toMatchObject({ mode: 'reconcile', explicitReconcile: false });
      const reviewed = await f.service.reviewStackStart('sample', 'dev');
      expect(reviewed.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(reviewed.targets).toEqual([{ node: 'local', applicationOnly: true }]);
      await f.service.startLocalStack('sample', 'dev', f.config.stacks.dev, f.config, undefined, vi.fn(), undefined, undefined, reviewed);
      expect(f.service.orchestrator.startApp).toHaveBeenCalledOnce();
      expect(f.service.infraManager.reviewPreservation).not.toHaveBeenCalled();
      expect(f.service.infraManager.provisionStack).not.toHaveBeenCalled();
      expect(f.service.runStackMigrations).not.toHaveBeenCalled();
      for (const state of [{ plan, receipt, phase: 'failed' }, { plan, receipt, phase: 'stopped', suspended: true },
        { plan, receipt: { ...receipt, observedAt: '1970-01-01T00:00:00Z' }, phase: 'stopped' },
        { plan, receipt: { ...receipt, removedContainers: [] }, phase: 'stopped' }]) {
        current.kvSetSync(journal, { 'sample/prod': state });
        await expect(f.service.startStack('sample', 'dev', { source: 'operator' })).rejects.toMatchObject({
          details: { reason: 'infrastructure-review-required' },
        });
      }
      expect(f.service.startStackOnce).toHaveBeenCalledOnce();
    } finally { await current.dispose(); }
  });
  it('projects only direct static bytes, verifies the exact inverse and never provisions from a preview', async () => {
    const rpc = new InfrastructureRpcService(() => null, vi.fn(), undefined, logger, undefined, undefined, new StackInfrastructureManager(logger));
    const treeA = '1'.repeat(64), treeB = '2'.repeat(64);
    const containers = [{ name: 'gateway', id: 'a'.repeat(64), fingerprint: 'b'.repeat(64) }];
    native.review.mockResolvedValue({ ...observation(), containers });
    let route: string | undefined;
    Object.assign(rpc, {
      checkStackConfigs: async () => new Map([['gateway', '/fixture/gateway']]),
      checkStackStatics: async () => ({ roots: new Map([['gateway', '/fixture/current']]), route }),
    });
    const input = (tree: string, content = 'live') => ({
      ...scope, infrastructure: 'preserve' as const, config: { redis: {}, gateway: { port: 8080 } },
      configFiles: { gateway: [{ path: 'nginx.conf', content, mode: '0600' }] }, staticDigests: { gateway: tree },
    });
    const first = await rpc.reviewStack(input(treeA));
    const projected = await rpc.reviewStack({ ...input(treeA), previewGatewayTree: treeB });
    const second = await rpc.reviewStack(input(treeB));
    expect(projected.digest).toBe(first.digest);
    expect(projected.gatewayPreview).toEqual({ sourceTree: treeA, targetTree: treeB,
      previousInfrastructure: first.digest, infrastructure: second.digest });
    expect((await rpc.reviewStack({ ...input(treeB), previewGatewayTree: treeA })).gatewayPreview?.infrastructure).toBe(first.digest);
    const selected = { host: 'example.test', port: 9700, nodeId: 'one', pin: digest, release: 'one', prepared: treeA, manifestSha256: digest };
    const report = (infra: ExistingInfrastructureReview, release: string, prepared: string) => ({
      protocol: 1 as const, ...scope, infrastructure: 'preserve' as const, selection: { release, preparedSource: prepared, nodeId: selected.nodeId },
      checkedAt: new Date().toISOString(), digest: prepared, targets: [{ node: stackNodeKey(selected.host, selected.port), infrastructure: infra }], deferred: [],
    });
    const pair = { mode: 'direct' as const, link: 'current-' + scope.project + '-' + scope.stack, sourceTree: treeA, targetTree: treeB,
      previous: treeA.slice(0, 16), digest: treeB.slice(0, 16), sourceGeneration: digest };
    const review = (candidate: ExistingInfrastructureReview, link = pair.link) => reviewReleasePreservation(scope, selected, digest,
      provisionedInventory(containers)!, digest, report({ ...candidate, digest: candidate.gatewayPreview!.infrastructure }, 'two', treeB),
      report(first, 'one', treeA), { ...pair, link });
    expect(review(projected).direct).toEqual({ ...pair, previousInfrastructure: first.digest });
    const lua = { container: containers[0]!.id, native: containers[0]!.fingerprint, file: 'lua/filter.lua',
      from: treeA, to: treeB, generation: digest, previousInfrastructure: first.digest!, infrastructure: second.digest! };
    const moduleReview = (change = lua) => reviewReleasePreservation(scope, selected, digest,
      provisionedInventory(containers)!, digest, report({ ...second, gatewayLua: change }, 'two', treeB),
      report(first, 'one', treeA));
    expect(moduleReview().gatewayLua).toEqual(lua);
    const rejected = { ...selected, release: 'two', prepared: treeB };
    const refusal = { phase: 'selected', startRefusal: 'gateway', selectionDigest: treeB, review: {
      digest, release: 'two', prepared: treeB, rollback: { release: 'one', prepared: treeA },
      preservation: moduleReview(),
    } } as import('../../src/project/remote-release-deployment.js').RemoteDeploymentOperation;
    const restore = (op = refusal, active = first) => reviewUnchangedGatewayReturn(scope, rejected, treeB,
      provisionedInventory(containers)!, digest, report(active, 'one', treeA), op);
    expect(restore()).toEqual({ mode: 'applications-only', continuity: 'interrupted', owner: digest, sourcePlacement: treeB,
      inventory: provisionedInventory(containers), infrastructure: first.digest, forward: treeA, rollback: treeB,
      unchangedGateway: digest });
    const unknown = { ...refusal };
    delete unknown.startRefusal;
    expect(() => restore(unknown)).toThrow();
    expect(() => restore({ ...refusal, startRefusal: 'installation' })).toThrow();
    expect(() => restore({ ...refusal, phase: 'starting' })).toThrow();
    expect(() => restore({ ...refusal, selectionDigest: treeA })).toThrow();
    expect(() => restore(refusal, second)).toThrow();
    expect(() => restore(refusal, projected)).toThrow();
    expect(() => restore(refusal, { ...first, containers: [{ ...containers[0]!, fingerprint: treeB }] })).toThrow();
    expect(review({ ...projected, gatewayLua: lua }).gatewayLua).toEqual(lua);
    for (const change of [{ container: treeA }, { native: treeB }, { previousInfrastructure: treeA },
      { infrastructure: treeB }, { from: treeB }, { file: 'nginx.conf' }]) {
      expect(() => moduleReview({ ...lua, ...change })).toThrow();
      expect(() => review({ ...projected, gatewayLua: { ...lua, ...change } })).toThrow();
    }
    expect(() => review(projected, 'current-other-prod')).toThrow();
    const changed = await rpc.reviewStack({ ...input(treeA, 'changed'), previewGatewayTree: treeB });
    expect(() => review(changed)).toThrow();
    await expect(rpc.provisionStack({ ...input(treeA), previewGatewayTree: treeB, review: first.digest! })).rejects.toThrow(/read-only/);
    await expect(rpc.provisionStack({ ...input(treeA), review: second.digest! })).rejects.toThrow(/changed since review/);
    route = digest;
    expect((await rpc.reviewStack({ ...input(treeA), previewGatewayTree: treeB })).gatewayPreview).toBeUndefined();
  });

  it('keeps a reversible gateway pair without turning either handoff into provisioning authority', async () => {
    const manager = new StackInfrastructureManager(logger);
    const rpc = new InfrastructureRpcService(() => null, vi.fn(), undefined, logger, undefined, undefined, manager);
    const routes = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)];
    const old = 'a'.repeat(64), next = 'b'.repeat(64);
    let route = routes[0]!;
    // Only the filesystem and container observations are synthetic. The
    // preservation and transfer identities are computed by the real RPC.
    Object.assign(rpc, {
      checkStackConfigs: async () => new Map([['gateway', '/fixture/gateway']]),
      checkStackStatics: async () => ({ roots: new Map([['gateway', '/fixture/current']]), route }),
    });
    const input = (tree: string, content = 'live') => ({
      ...scope, infrastructure: 'preserve' as const, config: { redis: {}, gateway: { port: 8080 } },
      configFiles: { gateway: [{ path: 'nginx.conf', content, mode: '0600' }] }, staticDigests: { gateway: tree },
    });
    const a = await rpc.reviewStack(input(old));
    const forward = retainedGatewayPair(a, route, { source: old, target: next });
    route = routes[1]!;
    const b = await rpc.reviewStack(input(next));
    expect(b.digest).not.toBe(a.digest);
    const reverse = { source: next, target: old };
    expect(retainedGatewayPair(b, route, reverse)).toBe(forward);
    expect(() => retainedGatewayPair(a, route, reverse)).toThrow();
    expect(() => retainedGatewayPair(b, route, { source: old, target: next })).toThrow();
    expect(() => retainedGatewayPair({ ...b, digest: null }, route, reverse)).toThrow();
    expect(() => retainedGatewayPair(observation(), route, reverse)).toThrow();
    expect(retainedGatewayPair(b, route, { source: next, target: 'c'.repeat(64) })).not.toBe(forward);
    expect(retainedGatewayPair(await rpc.reviewStack(input(next, 'changed')), route, reverse)).not.toBe(forward);
    await expect(rpc.provisionStack({ ...input(next), review: forward })).rejects.toThrow(/changed since review/);
    route = routes[2]!;
    const again = await rpc.reviewStack(input(old));
    expect(again.digest).not.toBe(a.digest);
    expect(retainedGatewayPair(again, route, { source: old, target: next })).toBe(forward);
    native.review.mockResolvedValue({ ...observation(), digest: 'c'.repeat(64) });
    expect(retainedGatewayPair(await rpc.reviewStack(input(old)), route, { source: old, target: next })).not.toBe(forward);
    expect(manager.listInstances()).toHaveLength(0);
  });
  it('reviews the complete remote declaration without creating an owner or changing recovery', async () => {
    const manager = new StackInfrastructureManager(logger);
    const host = vi.fn((definition, registry) => new InfrastructureService(logger, definition, { presetRegistry: registry }));
    const rpc = new InfrastructureRpcService(() => null, host, undefined, logger, undefined, undefined, manager);
    // Native filesystem inspection is the boundary; the definition and ownership paths are real.
    vi.spyOn(rpc as any, 'checkStackConfigs').mockResolvedValue(new Map([['gateway', '/fixture/gateway']]));
    const token = recoveryState.token();
    const result = await rpc.reviewStack({ ...scope, infrastructure: 'preserve',
      config: { redis: {}, gateway: { port: 8080 } },
      services: { cache: { docker: { image: 'redis:7' }, ports: {}, env: {} } },
    });
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(native.review.mock.calls[0]![0].map((container: { name: string }) => container.name))
      .toEqual(expect.arrayContaining(['sample-dev-redis', 'sample-dev-gateway', 'sample-dev-cache']));
    expect(host).not.toHaveBeenCalled();
    expect(manager.listInstances()).toEqual([]);
    expect(recoveryState.token()).toBe(token);
    manager.dispose();
  });

  it('identifies a changed resource during migration admission and backend handoff', async () => {
    const manager = new StackInfrastructureManager(logger);
    const approved = observation();
    approved.containers.push({ name: 'sample-dev-gateway', id: '1'.repeat(64), fingerprint: 'a'.repeat(64) });
    native.review.mockResolvedValue(approved);
    await manager.preserveStack(scope.project, scope.stack, { type: 'local' }, {}, approved.digest!);
    const service = manager.getInstance(scope.project, scope.stack)!;
    const snapshot = service.captureRecoveryState();
    const issue = { code: 'infrastructure.preservation-blocked', resource: 'sample-dev-gateway', state: 'unknown',
      message: 'Mounted configuration cannot be confirmed.', native: { env: 'private-native-state' } };
    native.review.mockResolvedValue({ ...approved, digest: null, checks: [issue] });
    await expect(manager.inspectPreservedBindings(scope.project, scope.stack, { type: 'local' }, {}))
      .rejects.toThrow(/no migration was executed\nsample-dev-gateway: Mounted configuration cannot be confirmed\.$/);
    const next = { ...approved, digest: 'b'.repeat(64), containers: [{ ...approved.containers[0]!, id: '2'.repeat(64) }] };
    native.review.mockResolvedValue(next);
    await expect(InfrastructureService.validateHandoff(snapshot))
      .rejects.toThrow(/changed during handoff\nsample-dev-gateway: Container identity differs from the preservation review\.$/);
    manager.dispose();
  });

  it('reviews desired infrastructure before a stop, without executing application declarations or migrations', async () => {
    const f = fixture();
    const review = await f.service.reviewStackStart('sample', 'dev', { infrastructure: 'preserve' });
    expect(review.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(review)).not.toContain('never-print-this-secret');
    expect(f.service.loadProjectConfig).not.toHaveBeenCalled();
    expect(f.service.loadAppDefinitions).not.toHaveBeenCalled();
    expect(f.service.runStackMigrations).not.toHaveBeenCalled();
    expect(f.service.infraManager.provisionStack).not.toHaveBeenCalled();
    expect(f.service.orchestrator.startApp).not.toHaveBeenCalled();
    f.service.infraManager.reviewPreservation.mockResolvedValue({ ...observation(), digest: null, checks: [{ state: 'blocked', code: 'preset-drift', resource: 'postgres', message: 'health-check specification differs' }] });
    expect((await f.service.reviewStackStart('sample', 'dev')).digest).toBeNull();
  });

  it.each(['native', 'script', 'environment', 'release'])('rejects %s drift after review before startup effects', async changed => {
    const f = fixture();
    const options: any = { infrastructure: 'preserve' };
    if (changed === 'release') {
      options.release = 'reviewed-release';
      f.service.admitRelease = vi.fn(async () => ({ id: options.release, manifestSha256: 'b'.repeat(64) }));
      f.service.installedRelease = vi.fn(async () => ({ entries: f.config.apps }));
    }
    const before = await f.service.reviewStackStart('sample', 'dev', options);
    expect(before.digest).toMatch(/^[a-f0-9]{64}$/);
    if (changed === 'native') f.service.infraManager.reviewPreservation.mockResolvedValue({ ...observation(), digest: 'c'.repeat(64) });
    if (changed === 'script') fs.appendFileSync(f.script, '\n// different launch');
    if (changed === 'environment') f.service.stackEnvFor.mockResolvedValue({ api: { PRIVATE_VALUE: 'changed-secret' } });
    if (changed === 'release') f.service.admitRelease.mockResolvedValue({ id: options.release, manifestSha256: 'c'.repeat(64) });
    await expect(f.service.startStack('sample', 'dev', { ...options, review: before.digest, source: 'operator' })).rejects.toThrow('no startup effects');
    expect(f.service.loadProjectConfig).not.toHaveBeenCalled();
    expect(f.service.loadAppDefinitions).not.toHaveBeenCalled();
    expect(f.service.infraManager.provisionStack).not.toHaveBeenCalled();
    expect(f.service.infraManager.preserveStack).not.toHaveBeenCalled();
    expect(f.service.runStackMigrations).not.toHaveBeenCalled();
    expect(f.service.orchestrator.startApp).not.toHaveBeenCalled();
    expect(f.service.orchestrator.enableStackExecution).not.toHaveBeenCalled();
    if (changed === 'release') expect(f.service.installedRelease.mock.calls.every((call: unknown[]) => call[5] === false)).toBe(true);
  });

  it('starts applications on the reviewed infrastructure without provisioning, bootstrap extraction or requested migrations', async () => {
    const f = fixture(), enable = vi.fn();
    const review = await f.service.reviewStackStart('sample', 'dev');
    await f.service.startLocalStack('sample', 'dev', f.config.stacks.dev, f.config, undefined, enable, undefined, undefined, review);
    expect(f.service.infraManager.preserveStack).toHaveBeenCalledOnce();
    expect(f.service.infraManager.provisionStack).not.toHaveBeenCalled();
    expect(f.service.loadAppDefinitions).not.toHaveBeenCalled();
    expect(f.service.runStackMigrations).not.toHaveBeenCalled();
    expect(enable).toHaveBeenCalledOnce();
    expect(f.service.orchestrator.startApp).toHaveBeenCalledOnce();
  });

  it('does not let degraded-infrastructure settings admit drift at the final start gate', async () => {
    const f = fixture(); f.config.stacks.dev.settings = { allowDegradedInfra: true };
    const review = await f.service.reviewStackStart('sample', 'dev');
    f.service.infraManager.reviewPreservation.mockResolvedValue({ ...observation(), digest: null });
    await expect(f.service.startLocalStack('sample', 'dev', f.config.stacks.dev, f.config, undefined, vi.fn(), undefined, undefined, review)).rejects.toThrow('immediately before start');
    expect(f.service.infraManager.preserveStack).not.toHaveBeenCalled();
    expect(f.service.orchestrator.startApp).not.toHaveBeenCalled();
  });

  it('retains preservation across automatic starts and requires explicit reconciliation to expand authority', async () => {
    const f = fixture(); f.service.startStackOnce = vi.fn(async () => ({}));
    f.service.setInfrastructurePolicy('sample', 'dev', null);
    await expect(f.service.startStack('sample', 'dev', { source: 'boot' })).rejects.toThrow('requires a successful');
    await expect(f.service.startStack('sample', 'dev', { source: 'auto-resume' })).rejects.toThrow('requires a successful');
    await expect(f.service.startStack('sample', 'dev', { source: 'auto-resume', infrastructure: 'reconcile' })).rejects.toThrow('cannot expand');
    expect(f.service.startStackOnce).not.toHaveBeenCalled();
    f.service.setInfrastructurePolicy('sample', 'dev', digest);
    await f.service.startStack('sample', 'dev', { source: 'auto-resume' });
    expect(f.service.startStackOnce.mock.calls[0][7]).toEqual({ mode: 'preserve', review: digest, explicitReconcile: false });
    await f.service.startStack('sample', 'dev', { source: 'operator', infrastructure: 'reconcile' });
    expect(f.service.startStackOnce.mock.calls[1][7]).toEqual({ mode: 'reconcile', review: undefined, explicitReconcile: true });
    f.service.registry.get = () => ({ registeredAt: 'new-registration' });
    expect(f.service.infrastructurePolicy('sample', 'dev')).toBeNull();
  });
});

describe('recipient preservation uses the existing infrastructure lifecycle', () => {
  it('reads, adopts and transfers ownership without native mutation or setup, and refuses unreviewed provisioning', async () => {
    const effects = ['createContainer', 'startContainer', 'stopContainer', 'removeContainer', 'ensureImage', 'execInContainer', 'ensureNetwork', 'createVolume'] as const;
    const spies = effects.map(name => vi.spyOn(runtime, name).mockImplementation(async () => { throw Error('FORBIDDEN NATIVE EFFECT'); }));
    const manager = new StackInfrastructureManager(logger);
    const rpc = new InfrastructureRpcService(() => null,
      (definition, registry) => new InfrastructureService(logger, definition, { presetRegistry: registry }), undefined, logger, undefined, undefined, manager);
    const input = { ...scope, config: {}, infrastructure: 'preserve' as const };
    const before = await rpc.reviewStack(input);
    expect(manager.listInstances()).toHaveLength(0);
    const result = await rpc.provisionStack({ ...input, review: before.digest! });
    expect(result.preservation).toEqual(before);
    const service = manager.getInstance(scope.project, scope.stack)!;
    await expect(service.provision()).rejects.toThrow('explicit reconcile');
    await (service as any).healthSweep();
    const state = await service.prepareHandoff();
    const next = await InfrastructureService.adoptHandoff(logger, state); next.resumeAfterHandoff();
    await expect(next.provision()).rejects.toThrow('explicit reconcile');
    native.review.mockResolvedValue({ ...observation(), digest: null });
    await (next as any).healthSweep();
    expect(next.getState()).toMatchObject({ ready: false, preservationIssues: [{ code: 'infrastructure.preservation-unconfirmed', scope }] });
    const warnings = logger.warn.mock.calls.length;
    await (next as any).healthSweep();
    expect(logger.warn.mock.calls).toHaveLength(warnings);
    native.review.mockResolvedValue(observation());
    await (next as any).healthSweep();
    expect(next.getState()).toMatchObject({ ready: true, preservationIssues: [] });
    next.dispose();
    for (const effect of spies) expect(effect).not.toHaveBeenCalled();
  });

  it('refuses replaced native identity on the recipient before ownership adoption or setup', async () => {
    const manager = new StackInfrastructureManager(logger), adopt = vi.spyOn(manager, 'preserveHosted');
    const rpc = new InfrastructureRpcService(() => null,
      (definition, registry) => new InfrastructureService(logger, definition, { presetRegistry: registry }), undefined, logger, undefined, undefined, manager);
    const input = { ...scope, config: {}, infrastructure: 'preserve' as const };
    const review = await rpc.reviewStack(input);
    native.review.mockResolvedValue({ ...observation(), digest: 'b'.repeat(64) });
    await expect(rpc.provisionStack({ ...input, review: review.digest! })).rejects.toThrow('changed since review');
    expect(adopt).not.toHaveBeenCalled();
    expect(manager.listInstances()).toHaveLength(0);
  });

  it('acknowledges same-node provisioning only after the receiver has saved its verified inventory', async () => {
    const placement = { placementDigest: digest, stopOperationId: 'b43625d6-a9e9-47cd-9515-5d8c6f24f48f' };
    const full = { ...observation(), containers: [{ name: 'sample-dev-redis', id: '1'.repeat(64), fingerprint: digest }] };
    native.review.mockResolvedValue(full);
    const entered = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>();
    const remember = vi.fn(async () => { entered.resolve(); await saved.promise; });
    const prepare = vi.fn(async () => remember);
    const name = full.containers[0]!.name;
    const services = { [name]: { name, containerId: full.containers[0]!.id, startedAt: new Date().toISOString(), status: 'running', health: 'healthy' } };
    native.services.mockReturnValue(services);
    native.verifiedContainers.mockReturnValue(full.containers);
    const provision = vi.fn(async () => ({ services }));
    const rpc = new InfrastructureRpcService(() => null, () => ({ provision, resumeStack: vi.fn(), getDesiredServices: () => [{ name }] }) as never,
      undefined, logger, undefined, undefined, undefined, prepare);
    const input = { ...scope, placement, infrastructure: 'reconcile' as const, config: { redis: { image: 'redis:7' } } };
    let answered = false;
    const result = rpc.provisionStack(input).then(value => { answered = true; return value; });
    await Promise.race([entered.promise, result.then(() => { throw Error('RPC returned before recording container identities'); })]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(answered).toBe(false);
    expect(prepare).toHaveBeenCalledWith(scope, placement);
    expect(remember).toHaveBeenCalledExactlyOnceWith(full);
    saved.resolve();
    await expect(result).resolves.toMatchObject({ ready: true });
    prepare.mockRejectedValueOnce(Error('Stop changed'));
    await expect(rpc.provisionStack(input)).rejects.toThrow('Stop changed');
    expect(provision).toHaveBeenCalledOnce();
  });

  it('records verified creation IDs during a first health check and keeps application admission closed', async () => {
    const name = 'sample-dev-redis', id = '1'.repeat(64), members = [{ name, id }];
    const startedAt = new Date(Date.now() - 150_000).toISOString();
    const placement = { placementDigest: digest, stopOperationId: 'stopped' };
    native.review.mockResolvedValue({ ...observation(), digest: null });
    native.verifiedContainers.mockReturnValue(members);
    native.services.mockReturnValue({ [name]: { name, containerId: id, startedAt, status: 'running', health: 'starting' } });
    let health = 'starting';
    let first = true;
    const remember = vi.fn();
    const service = {
      provision: async (_definition: unknown, _mode: string, onCreated: (name: string, id: string) => void) => {
        if (first) onCreated(name, id);
        return { services: { [name]: { name, containerId: id, startedAt, status: 'running', health } } };
      },
      resumeStack: vi.fn(), getDesiredServices: () => [{ name }],
    };
    const rpc = new InfrastructureRpcService(() => null, () => service as never, undefined, logger,
      undefined, undefined, undefined, async () => remember);
    const input = { ...scope, placement, infrastructure: 'reconcile' as const, config: { redis: { image: 'redis:7' } } };
    await expect(rpc.provisionStack(input)).resolves.toMatchObject({ ready: false,
      failed: [{ name, containerId: id, createdContainerStartedAt: startedAt, status: 'running' }] });
    expect(remember).toHaveBeenCalledExactlyOnceWith({ protocol: 1, mode: 'created', scope, containers: members, created: members });
    first = false;
    native.services.mockReturnValue({ [name]: { name, containerId: id, startedAt, status: 'running', health: 'unhealthy' } });
    const resumed = await rpc.provisionStack(input);
    expect(resumed).toMatchObject({ ready: false, failed: [{ error: 'container health probe is unhealthy', createdContainerStartedAt: startedAt }] });
    expect(remember).toHaveBeenLastCalledWith({ protocol: 1, mode: 'resume', scope, containers: members });
    expect(resumed.failed[0]!.startupRemainingMs).toBeGreaterThan(1_640_000);
    expect(resumed.failed[0]!.startupRemainingMs).toBeLessThanOrEqual(1_650_000);
    health = 'healthy';
    const regressed = await rpc.provisionStack(input);
    expect(regressed).toMatchObject({ ready: false, failed: [{ error: 'Native health regressed after provisioning' }] });
    expect(regressed.failed[0]).not.toHaveProperty('startupRemainingMs');
    remember.mockClear();
    native.services.mockReturnValue({ [name]: { name, containerId: id, startedAt: '2026-03-01T10:12:15.000Z', status: 'running', health: 'healthy' } });
    await expect(rpc.provisionStack(input)).resolves.toMatchObject({ ready: false, failed: [{ error: 'Container generation changed after provisioning' }] });
    expect(remember).not.toHaveBeenCalled();
    first = true;
    native.services.mockReturnValue({ [name]: { name, containerId: id, startedAt, status: 'running', health: 'none' } });
    await expect(rpc.provisionStack(input)).resolves.toMatchObject({ ready: false });
    expect(remember).not.toHaveBeenCalled();
    native.verifiedContainers.mockReturnValue(undefined);
    await expect(rpc.provisionStack(input)).resolves.toMatchObject({ ready: false, failed: [{ error: expect.stringMatching(/placement/i) }] });
    expect(remember).not.toHaveBeenCalled();
  });

  it('revalidates once more at native adoption and keeps a failed recovery fenced', async () => {
    const manager = new StackInfrastructureManager(logger);
    const rpc = new InfrastructureRpcService(() => null,
      (definition, registry) => new InfrastructureService(logger, definition, { presetRegistry: registry }), undefined, logger, undefined, undefined, manager);
    const input = { ...scope, config: {}, infrastructure: 'preserve' as const };
    const review = await rpc.reviewStack(input);
    native.review.mockResolvedValueOnce(observation()).mockResolvedValueOnce({ ...observation(), digest: 'c'.repeat(64) });
    await expect(rpc.provisionStack({ ...input, review: review.digest! })).rejects.toThrow('changed after review');
    expect(manager.listInstances()).toHaveLength(0);
    const existing = new InfrastructureService(logger, resolveInfrastructureDefinition({ config: {}, normalizedServices: {} }));
    await existing.holdForPreservation();
    expect(existing.captureRecoveryState().preservationPending).toBe(true);
    await expect(existing.provision()).rejects.toThrow('explicit reconcile');
  });

  it('forwards read-only review to the recipient and refuses an older node without provisioning fallback', async () => {
    const f = fixture(), invoke = vi.fn(async (..._args: unknown[]) => observation());
    const connector = { addSlave: vi.fn(), waitUntilConnected: vi.fn(async () => true), invokeOnSlave: invoke };
    f.service.getSlaveConnector = () => connector; f.service.shipStackStatics = vi.fn();
    const node = { host: 'node.test', port: 9700, role: 'app' };
    const review = await f.service.reviewNodeInfrastructure(node, {}, {}, scope, path.dirname(f.script));
    expect(review.mode).toBe('preserve');
    expect(invoke.mock.calls[0]?.slice(2, 4)).toEqual(['OmnitronInfra', 'reviewStack']);
    expect(f.service.shipStackStatics).not.toHaveBeenCalled();
    invoke.mockResolvedValue({ ready: true } as never);
    await expect(f.service.reviewNodeInfrastructure(node, {}, {}, scope, path.dirname(f.script))).rejects.toThrow('Recipient does not confirm');
    expect(invoke.mock.calls.every(call => call[3] === 'reviewStack')).toBe(true);
    expect(f.service.shipStackStatics).not.toHaveBeenCalled();
  });
});
