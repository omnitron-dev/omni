import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/services/project.service.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { previewColdInfrastructure } from '../../src/daemon/backend-infrastructure-preflight.js';
import { gatewayExecution } from '../../src/project/gateway-execution.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import { retainedDatabaseBinding } from '../../src/project/retained-database-backup.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';
import { existingContainerProbes } from '../../src/infrastructure/existing-containers.js';
import { recoverCheckoutGateway, reviewCheckoutRestart, verifyStoppedGateway } from '../../src/infrastructure/gateway-checkout.js';
import { gatewayLocation } from '../../src/infrastructure/gateway-lua-selection.js';
import { observeGateway, reloadMountedGateway } from '../../src/infrastructure/gateway-reload.js';
import { mountedConfigDigest } from '../../src/infrastructure/service-resolver.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';

vi.mock('../../src/project/gateway-execution.js', async original => ({
  ...await original<typeof import('../../src/project/gateway-execution.js')>(), gatewayExecution: vi.fn(),
}));
vi.mock('../../src/infrastructure/gateway-reload.js', () => ({ observeGateway: vi.fn(), reloadMountedGateway: vi.fn() }));

const scope = { project: 'sample', stack: 'dev' };
const id = 'a'.repeat(64);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  resetEnvCache();
});

// Exercise the registered project, real Git commits, private journal, monitor,
// native comparisons and start policy. Docker and the execution owner are simulated.
async function fixture() {
  const completed = '2026-11-14T00:00:00Z';
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(completed));
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'checkout-reload-')));
  cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
  setEnvOverride({ HOME: home });
  const repo = join(home, 'repo'), root = join(home, 'registration');
  const directory = join(repo, 'infra/nginx');
  fs.mkdirSync(join(directory, 'lua'), { recursive: true, mode: 0o755 });
  fs.symlinkSync(repo, root);
  fs.mkdirSync(join(home, '.omnitron'), { mode: 0o700 });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=' + devNull, '-c', 'user.name=QA',
    '-c', 'user.email=test@localhost', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe',
    env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const file = 'lua/rule.lua';
  const write = (name: string, bytes: string) => {
    fs.writeFileSync(join(directory, name), bytes);
    fs.chmodSync(join(directory, name), 0o644);
  };
  const commit = (version: string) => {
    write(file, 'return "' + version + '"\n');
    git('add', 'infra');
    git('commit', '-qm', version);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  fs.chmodSync(join(repo, '.git'), 0o700);
  const binds = [['nginx.conf', '/etc/nginx/templates/nginx.conf'], ['docker-entrypoint.sh', '/docker-entrypoint.sh'],
    ['maintenance.html', '/etc/nginx/html/maintenance.html'], ['lua', '/etc/nginx/lua']] as const;
  for (const [name] of binds.slice(0, 3)) write(name, 'unchanged\n');
  const sourceCommit = commit('A');
  const volumes = binds.map(([name, target]) => ({ source: join(root, 'infra/nginx', name), target, readonly: true }));
  const name = 'sample-dev-gateway';
  const desired = (): ResolvedContainer => ({
    name, image: 'gateway:local', volumes, configDigest: mountedConfigDigest(join(root, 'infra/nginx'), volumes)!,
    network: 'sample-dev_default', critical: true, environment: {}, ports: [], restart: 'unless-stopped',
    labels: { 'omnitron.service': 'gateway', 'omnitron.managed': 'true', 'omnitron.project': 'sample', 'omnitron.stack': 'dev' },
  });
  // The retained declaration passed through the previous backend's JSON
  // handoff. A fresh resolver can still construct own undefined properties.
  const original: ResolvedContainer = JSON.parse(JSON.stringify(desired()));
  const image = { Id: 'sha256:' + 'e'.repeat(64), Config: {} };
  const native = {
    Id: id, Name: '/' + name, Image: image.Id,
    State: { Status: 'running', Running: true, StartedAt: '2026-11-01T00:00:00Z',
      Health: { Status: 'healthy', Log: [{ End: completed, ExitCode: 0 }] } },
    Config: { Image: original.image, Env: [], Labels: { ...original.labels, 'omnitron.spec-hash': containerSpecHash(original) } },
    HostConfig: { NetworkMode: original.network, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      ShmSize: 65536, CpuQuota: 0, CpuPeriod: 0, Memory: 0, MemoryReservation: 0, NanoCpus: 0 },
    NetworkSettings: { Ports: {}, Networks: { [original.network!]: { NetworkID: 'd'.repeat(64) } } },
    Mounts: volumes.map(v => ({ Type: 'bind', Source: v.source, Destination: v.target, RW: false })),
  };
  const database: ResolvedContainer = { ...original, name: 'sample-dev-db', volumes: [],
    labels: { ...original.labels, 'omnitron.service': 'db' } };
  delete database.configDigest;
  const db = structuredClone(native);
  db.Id = 'f'.repeat(64);
  db.Name = '/' + database.name;
  db.Config.Labels = { ...database.labels, 'omnitron.spec-hash': containerSpecHash(database) };
  db.Mounts = [];
  vi.spyOn(existingContainerProbes, 'inventory').mockImplementation(async () => ({
    containers: [{ name, id: native.Id }, { name: database.name, id: db.Id }],
  }));
  vi.spyOn(existingContainerProbes, 'image').mockResolvedValue(image);
  vi.spyOn(existingContainerProbes, 'inspect').mockResolvedValue([native, db]);
  const logger: any = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const manager = new StackInfrastructureManager(logger);
  const owner = new InfrastructureService(logger, { config: {}, normalizedServices: {}, containers: [original, database] });
  cleanup.push(() => { owner.dispose(); manager.dispose(); });
  vi.spyOn(manager, 'getInstance').mockReturnValue(owner);
  vi.spyOn(manager, 'getPortAllocation').mockReturnValue({} as never);
  vi.spyOn(manager, 'planStack').mockImplementation(async () => [Object.assign(desired(), { resources: undefined }), database]);
  const script = join(repo, 'app.js');
  fs.writeFileSync(script, 'throw Error("must not start")');
  const config = { apps: [{ name: 'api', script }], stacks: { dev: { type: 'local', infrastructure: { redis: {} } } } };
  const values = new Map<string, unknown>();
  const store: any = { kvGetSync: (key: string) => values.get(key) ?? null,
    kvUpdateSync: (key: string, fn: (raw: unknown) => unknown) => values.set(key, fn(values.get(key))).get(key) };
  const execution = { inspectStackExecution: async () => ({ ...scope, phase: 'running', apps: [{ name: 'api' }] }) };
  const service: any = Object.assign(Object.create(ProjectService.prototype), {
    logger, daemonStateStore: store, infraManager: manager, orchestrator: execution, drainHostedProvisioning: vi.fn(),
    registry: { get: () => ({ path: root, registeredAt: '2026-11-12T00:00:00Z' }), resolveStack: (s: unknown) => s },
    nodeStackStop: new NodeStackStop(store, { execution } as never), stackEnvFor: async () => ({}),
    getLoadedConfig: () => config, resolveStacks: () => config.stacks, resolveStackApps: () => config.apps,
    startsInFlight: new Map(), stopsInFlight: new Map(), stackStates: new Map(),
    localSelection: () => ({ read: () => ({ revision: 1, release: null }) }),
  });
  vi.mocked(gatewayExecution).mockResolvedValue('b'.repeat(64));
  const rpc = new ProjectRpcService(service);
  const start = () => service.reviewStackStart(scope.project, scope.stack, { workingTree: true, infrastructure: 'preserve' });
  const saved = await start();
  expect(saved.digest, JSON.stringify(saved)).toMatch(/^[0-9a-f]{64}$/);
  await owner.preserveExisting(saved.targets[0].infrastructure.digest, undefined, scope);
  service.setInfrastructurePolicy(scope.project, scope.stack, saved.digest);
  const policy = () => service.infrastructurePolicy(scope.project, scope.stack).review;
  const targetCommit = commit('B');
  const forward = { ...scope, sourceCommit, targetCommit };
  const reverse = { ...scope, sourceCommit: targetCommit, targetCommit: sourceCommit };
  const journal = gatewayLocation(scope, id).checkout;
  const state = { worker: 10, lost: false, drift: false, moveHead: false, config: 'c'.repeat(64),
    beforeVerify: () => {}, afterSignal: () => {} };
  const observe = async () => ({ id, startedAt: native.State.StartedAt, masterPid: 6, masterStart: '50', file,
    workers: [{ pid: state.worker, start: String(100 + state.worker) }], configSha256: state.config,
    sha256: createHash('sha256').update(fs.readFileSync(join(directory, file))).digest('hex') });
  vi.mocked(observeGateway).mockImplementation(observe);
  vi.mocked(reloadMountedGateway).mockImplementation(async (before, verify, record) => {
    expect(before).toEqual(await observe());
    expect(() => service.nodeStackStop.assertMutable(scope)).toThrow(/gateway transition/);
    state.beforeVerify();
    await verify();
    await record();
    expect(JSON.parse(fs.readFileSync(journal, 'utf8')).phase).toBe('requested');
    state.worker++;
    state.afterSignal();
    if (state.lost) throw Error('lost acknowledgement');
    if (state.moveHead) git('commit', '--allow-empty', '-qm', 'Changed project revision');
    if (state.drift) vi.mocked(gatewayExecution).mockResolvedValue('c'.repeat(64));
    return observe();
  });
  const checkout = (commit: string) => {
    git('checkout', '-q', commit);
    fs.chmodSync(join(directory, file), 0o644);
  };
  return { commit, rpc, owner, service, start, policy, saved, forward, reverse, native, db, state, script, journal,
    checkout, write, logger, manager, values, database, desired };
}

const retainedStop = '12345678-abcd-4123-bdef-123456789012';
async function coldFixture() {
  const f = await fixture();
  const { db, service, database, manager } = f;
  database.labels['omnitron.service'] = 'postgres';
  database.environment = { POSTGRES_USER: 'tester', POSTGRES_PASSWORD: 'fixture-password' };
  database.ports = [{ host: 15432, container: 5432, bindHost: '127.0.0.1' }];
  Object.assign(db.Config, { Env: Object.entries(database.environment).map(pair => pair.join('=')),
    Labels: { ...database.labels, 'omnitron.spec-hash': containerSpecHash(database) } });
  const ports = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '15432' }] };
  Object.assign(db.HostConfig, { PortBindings: ports });
  db.NetworkSettings.Ports = ports;
  const registration = { ...service.registry.get(), name: scope.project, enabledStacks: [] as string[] };
  service.registry.get = () => registration;
  const execution = { ...scope, revision: 7, apps: [], phase: 'stopped' };
  Object.assign(service.orchestrator, {
    inspectStackExecution: async () => structuredClone(execution),
    getExecutionOwnerRuntime: async () => ({ root: '/runtime', executable: '/runtime/node', commit: 'a'.repeat(40),
      execution: { mode: 'resident', protocol: 1, ownerId: 'owner', pid: 44, epoch: 3, lifetime: 'birth' } }),
    getExecutionOwnerPid: () => 44, getExecutionCapabilities: () => ({ stackControl: 1 }),
    refreshObservation: async () => {}, list: () => [], getWatchedApps: () => [],
  });
  vi.mocked(manager.getInstance).mockReturnValue(undefined as never);
  vi.mocked(manager.getPortAllocation).mockReturnValue(undefined as never);
  const definition = () => ({ config: {}, normalizedServices: {
    postgres: { _preset: 'postgres', _presetConfig: { databases: { catalog: {} } } },
  }, containers: [f.desired(), database] });
  vi.spyOn(manager, 'planStackDefinition').mockImplementation(async () => definition() as never);
  service.setInfrastructurePolicy(scope.project, scope.stack, null);
  const inventory = f.saved.targets[0].infrastructure.containers;
  const binding = retainedDatabaseBinding(scope, retainedStop, execution.revision, registration, definition() as never, inventory)!;
  const stop = { id: retainedStop, phase: 'stopped', keepInfrastructure: true, intentCommitted: true,
    startedAt: '2026-11-02T00:00:00Z', completedAt: '2026-11-02T00:00:01Z', nodes: [], retainedDatabaseSha256: binding.digest };
  f.values.set('stack:sample/dev:last-stop', stop);
  f.db.State.StartedAt = '2026-11-06T00:00:00Z';
  f.native.State.StartedAt = '2026-11-06T00:00:01Z';
  return { ...f, registration, execution, stop, request: { ...f.forward, retainedStop } };
}

async function coldEnabled() {
  const f = await coldFixture();
  const { service, execution, registration } = f;
  Object.assign(f.stop, { supersededAt: '2026-11-03T00:00:00Z' });
  execution.phase = 'running';
  registration.enabledStacks.push('dev', 'other');
  const config = service.getLoadedConfig();
  config.stacks.dev.infrastructure.gateway = { configDir: './infra/nginx' };
  service.loadProjectConfig = async () => config;
  service.registry.setStackEnabled = (_project: string, stack: string, enabled: boolean) => {
    expect(enabled).toBe(false);
    registration.enabledStacks = registration.enabledStacks.filter((name: string) => name !== stack);
  };
  service.emit = vi.fn();
  service.toStackInfo = () => ({ status: 'stopped', stopOperation: f.values.get('stack:sample/dev:last-stop') });
  service.orchestrator.stopStackExecution = vi.fn(async ({ operationId }: { operationId: string }) => {
    execution.phase = 'stopped';
    return { ...scope, operationId, revision: ++execution.revision, stopped: [] };
  });
  return f;
}

it('requires a newly reviewed cold stop with real IDs after an earlier stop was superseded', async () => {
  const f = await coldEnabled();
  await expect(f.rpc.reloadCheckoutGateway(f.request)).rejects.toThrow(/completed local/);
  const preview = await f.rpc.reviewStackStop({ ...scope, keepInfrastructure: true });
  expect(preview.targets).toMatchObject([{ coldGateway: true, inventorySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    containers: ['sample-dev-gateway', 'sample-dev-db'] }]);
  expect(f.registration.enabledStacks).toEqual(['dev', 'other']);
  expect(f.service.orchestrator.stopStackExecution).not.toHaveBeenCalled();
  const result = await f.service.stopStack(scope.project, scope.stack, preview.digest, true);
  const fresh = result.stopOperation;
  expect(fresh.id).not.toBe(retainedStop);
  expect(fresh.retainedDatabaseSha256).toBeUndefined();
  expect(fresh.retainedGatewaySha256).toMatch(/^[0-9a-f]{64}$/);
  expect(f.registration.enabledStacks).toEqual(['other']);
  const confirmed = structuredClone(fresh);
  const write = vi.spyOn(f.service.daemonStateStore, 'kvUpdateSync');
  await expect(f.service.stopStack(scope.project, scope.stack, preview.digest, true)).rejects.toThrow(/changed since review/);
  await expect(f.service.stopStack(scope.project, scope.stack, undefined, true)).rejects.toThrow(/explicit review/);
  expect(write).not.toHaveBeenCalled();
  expect(f.values.get('stack:sample/dev:last-stop')).toEqual(confirmed);
  const request = { ...f.request, retainedStop: fresh.id };
  const plan = await f.rpc.reloadCheckoutGateway(request);
  await f.rpc.reloadCheckoutGateway({ ...request, review: plan.digest });
  expect(reloadMountedGateway).toHaveBeenCalledOnce();
  expect(f.service.orchestrator.stopStackExecution).toHaveBeenCalledOnce();
  expect(f.policy()).toBeNull();
  expect(f.execution.phase).toBe('stopped');
  expect((await f.start()).digest).toBe(plan.currentStart);
});

it('will not act on a cold review after an ID changed, or from a new unreviewed inventory', async () => {
  const f = await coldEnabled();
  const reviewed = await f.rpc.reviewStackStop({ ...scope, keepInfrastructure: true });
  f.db.Id = '2'.repeat(64);
  await expect(f.service.stopStack(scope.project, scope.stack, reviewed.digest, true)).rejects.toThrow(/changed since review/);
  await expect(f.service.stopStack(scope.project, scope.stack, undefined, true)).rejects.toThrow(/explicit review/);
  expect(f.registration.enabledStacks).toEqual(['dev', 'other']);
  expect(f.service.orchestrator.stopStackExecution).not.toHaveBeenCalled();
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('reviews a cold checkout across a retained stop, adopts a confirmed reload and returns without granting a launch', async () => {
  const f = await coldFixture();
  const stop = structuredClone(f.stop);
  const preview = await f.rpc.reloadCheckoutGateway(f.request);
  expect(preview).toMatchObject({ retainedStop, savedStart: null, applied: false, launch: 'separate-review-required', operation: 'reload' });
  expect(preview.revalidation).toHaveLength(2);
  expect(JSON.stringify(preview)).not.toContain('fixture-password');
  expect((await f.start()).digest).toBeNull();
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  await f.rpc.reloadCheckoutGateway({ ...f.request, review: preview.digest });
  expect((await f.start()).digest).toBe(preview.currentStart);
  expect(f.policy()).toBeNull();
  const adopt = await f.rpc.reloadCheckoutGateway(f.request);
  expect(adopt.operation).toBe('adopt');
  await f.rpc.reloadCheckoutGateway({ ...f.request, review: adopt.digest });
  expect(reloadMountedGateway).toHaveBeenCalledOnce();
  f.checkout(f.forward.sourceCommit);
  const reverse = { ...f.reverse, retainedStop };
  const back = await f.rpc.reloadCheckoutGateway(reverse);
  await f.rpc.reloadCheckoutGateway({ ...reverse, review: back.digest });
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
  expect((await f.start()).digest).toBe(back.currentStart);
  expect(f.stop).toEqual(stop);
  expect(f.policy()).toBeNull();
  expect(f.manager.getInstance(scope.project, scope.stack)).toBeFalsy();
});

it('refuses stale or superseded stop receipts, a running owner and a changed ID even with identical labels', async () => {
  const f = await coldFixture();
  const preview = () => f.rpc.reloadCheckoutGateway(f.request);
  Object.assign(f.stop, { supersededAt: '2026-11-03T00:00:00Z' });
  await expect(preview()).rejects.toThrow(/completed local/);
  Reflect.deleteProperty(f.stop, 'supersededAt');
  f.execution.phase = 'running';
  await expect(preview()).rejects.toThrow(/unchanged/);
  f.execution.phase = 'stopped';
  f.execution.revision++;
  await expect(preview()).rejects.toThrow(/Cannot prove/);
  f.execution.revision--;
  f.registration.enabledStacks.push('dev');
  await expect(preview()).rejects.toThrow(/completed local/);
  f.registration.enabledStacks.pop();
  f.db.Id = '4'.repeat(64);
  await expect(preview()).rejects.toThrow(/Cannot prove/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('refuses a new generation at apply and a concurrent owner change before the signal', async () => {
  const f = await coldFixture();
  const preview = await f.rpc.reloadCheckoutGateway(f.request);
  f.db.State.StartedAt = '2026-11-07T00:00:00Z';
  await expect(f.rpc.reloadCheckoutGateway({ ...f.request, review: preview.digest })).rejects.toThrow(/review changed/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  const fresh = await f.rpc.reloadCheckoutGateway(f.request);
  f.state.beforeVerify = () => { f.execution.revision++; };
  await expect(f.rpc.reloadCheckoutGateway({ ...f.request, review: fresh.digest })).rejects.toThrow(/execution changed/);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(f.state.worker).toBe(10);
  expect(f.policy()).toBeNull();
});

it('keeps an uncertain cold dispatch locked if a neighbour changed before confirmation', async () => {
  const f = await coldFixture();
  const preview = await f.rpc.reloadCheckoutGateway(f.request);
  f.state.afterSignal = () => { f.db.State.StartedAt = '2026-11-08T00:00:00Z'; };
  await expect(f.rpc.reloadCheckoutGateway({ ...f.request, review: preview.digest })).rejects.toThrow(/inventory/);
  expect(JSON.parse(fs.readFileSync(f.journal, 'utf8')).phase).toBe('requested');
  await expect(f.rpc.reloadCheckoutGateway(f.request)).rejects.toThrow(/reconciliation/);
  expect((await f.start()).digest).toBeNull();
  expect(reloadMountedGateway).toHaveBeenCalledOnce();
  expect(f.policy()).toBeNull();
});

it('previews a preserved checkout across a reload and a return only with live evidence for this generation', async () => {
  const f = await fixture();
  const runtime = await import('../../src/infrastructure/container-runtime.js');
  let changedId = false, restarted = false, degraded = false, unreadable = false;
  const observations = vi.spyOn(runtime, 'getContainerState').mockImplementation(async name => {
    const native = [f.native, f.db].find(item => item.Name === '/' + name);
    if (native === f.db && unreadable) throw Error('private inspection output');
    if (changedId && native === f.db) return runtime.containerObservation({ ...f.db, Id: '1'.repeat(64) }, name, true);
    if (native === f.db && (restarted || degraded)) {
      const peer = runtime.containerObservation(f.db, name, true);
      if (restarted) peer.startedAt = '2026-11-01T00:01:00Z';
      if (degraded) peer.health = 'unhealthy';
      return peer;
    }
    return native ? runtime.containerObservation(native, name, true) : null;
  });
  const preview = async (snapshot = f.owner.captureRecoveryState()) => {
    const input = Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] }));
    const result = await previewColdInfrastructure(input);
    return result.containers.find(c => c.name === f.native.Name.slice(1));
  };
  const apply = async (request: typeof f.forward) => {
    const plan = await f.rpc.reloadCheckoutGateway(request);
    await f.rpc.reloadCheckoutGateway({ ...request, review: plan.digest });
  };
  const { normalizeInfraConfig } = await import('../../src/infrastructure/config-normalizer.js');
  const { createDefaultRegistry } = await import('../../src/infrastructure/presets/index.js');
  const { usesGatewayTemplate } = await import('../../src/infrastructure/service-resolver.js');
  const expanded = () => {
    const result = f.owner.captureRecoveryState();
    result.config = { services: {
      db: { ports: {}, env: {}, docker: { image: f.database.image } },
      gateway: { preset: 'openresty', config: { configDir: 'infra/nginx' } },
    } };
    const services = normalizeInfraConfig(result.config, createDefaultRegistry());
    expect(usesGatewayTemplate(services['gateway'])).toBe(true);
    delete services['gateway'];
    result.normalizedServices = services;
    expect(Object.keys(services)).toEqual(['db']);
    return result;
  };
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(await preview(expanded())).toMatchObject({ action: 'unknown' });
  f.checkout(f.forward.sourceCommit);
  expect(await preview(expanded())).toMatchObject({ id, action: 'retain' });
  const requireSameLifetime = async () => {
    const snapshot = expanded();
    const original = f.native.Id, start = f.native.State.StartedAt;
    f.native.Id = '7'.repeat(64);
    expect(await preview(snapshot)).toMatchObject({ action: 'unknown' });
    f.native.Id = original;
    f.native.State.StartedAt = '2026-11-01T00:02:00Z';
    expect(await preview(snapshot)).toMatchObject({ action: 'unknown' });
    f.native.State.StartedAt = start;
    expect(await preview(snapshot)).toMatchObject({ id, action: 'retain' });
  };
  await requireSameLifetime();
  const untouched = f.owner.captureRecoveryState();
  untouched.preservationPending = true;
  expect(await preview(untouched)).toMatchObject({ action: 'unknown' });
  f.checkout(f.forward.targetCommit);
  await apply(f.forward);
  const extra = expanded();
  const results = await previewColdInfrastructure(Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [extra] })));
  expect(results.containers).toEqual([
    expect.objectContaining({ name: f.native.Name.slice(1), id, action: 'retain' }),
    expect.objectContaining({ name: f.database.name, id: f.db.Id, action: 'retain' }),
  ]);
  const conflict = structuredClone(extra);
  conflict.config.services!['gateway'] = { ports: {}, env: {}, docker: { image: 'competing:1' } };
  expect(await preview(conflict)).toMatchObject({ action: 'unknown' });
  const duplicate = structuredClone(extra);
  duplicate.normalizedServices['gateway'] = { ports: {}, env: {} };
  expect(await preview(duplicate)).toMatchObject({ action: 'unknown' });
  const snapshot = f.owner.captureRecoveryState();
  expect(snapshot.normalizedServices).toEqual({});
  expect(await preview()).toMatchObject({ id, action: 'retain' });
  expect(observations).toHaveBeenCalledWith(f.database.name, { orThrow: true, fullId: true });
  const log = f.db.State.Health.Log;
  log.push({ End: log[0]!.End, ExitCode: -1 });
  expect(await preview()).toMatchObject({ id, action: 'unknown', issue: 'probe-pending' });
  changedId = true;
  const changed = await preview();
  expect(changed).toMatchObject({ action: 'unknown' });
  expect(changed).not.toHaveProperty('issue', 'probe-pending');
  log.pop();
  changedId = false;
  restarted = true;
  expect(await preview()).toMatchObject({ action: 'unknown' });
  restarted = false;
  degraded = true;
  expect(await preview()).toMatchObject({ action: 'unknown', issue: 'peer-unhealthy' });
  degraded = false;
  unreadable = true;
  const incomplete = await previewColdInfrastructure(Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] })));
  expect(incomplete.containers).toEqual([
    expect.objectContaining({ name: f.native.Name.slice(1), action: 'unknown', issue: 'peer-unverified' }),
    expect.objectContaining({ name: f.database.name, action: 'unknown', issue: 'inspection-unavailable' }),
  ]);
  expect(JSON.stringify(incomplete)).not.toContain('private inspection output');
  unreadable = false;
  expect(await preview()).toEqual({ name: f.native.Name.slice(1), id, action: 'retain' });
  const unreviewed = structuredClone(snapshot);
  delete unreviewed.preservation;
  expect(await preview(unreviewed)).toMatchObject({ action: 'replace' });
  const pending = structuredClone(snapshot);
  pending.preservationPending = true;
  expect(await preview(pending)).toMatchObject({ action: 'unknown' });
  const stale = structuredClone(snapshot);
  stale.preservation!.digest = '0'.repeat(64);
  expect(await preview(stale)).toMatchObject({ action: 'unknown' });

  const record = fs.readFileSync(f.journal);
  fs.renameSync(f.journal, f.journal + '.saved');
  expect(await preview()).toMatchObject({ action: 'replace' });
  fs.renameSync(f.journal + '.saved', f.journal);
  fs.writeFileSync(f.journal, JSON.stringify({ ...JSON.parse(record.toString()), phase: 'requested' }));
  expect(await preview()).toMatchObject({ action: 'unknown' });
  fs.writeFileSync(f.journal, record);
  const label = f.native.Config.Labels['omnitron.spec-hash'];
  f.native.Config.Labels['omnitron.spec-hash'] = containerSpecHash(f.desired());
  expect(await preview()).toMatchObject({ action: 'unknown' });
  f.native.Config.Labels['omnitron.spec-hash'] = label;
  const started = f.native.State.StartedAt;
  f.native.State.StartedAt = '2026-11-01T00:01:00Z';
  expect(await preview()).toMatchObject({ action: 'unknown' });
  f.native.State.StartedAt = started;
  const peer = f.db.Id;
  f.db.Id = '9'.repeat(64);
  expect(await preview()).toMatchObject({ action: 'unknown' });
  f.db.Id = peer;
  f.native.HostConfig.Memory = 128 * 1024 * 1024;
  expect(await preview()).toMatchObject({ action: 'unknown' });
  f.native.HostConfig.Memory = 0;
  f.native.Mounts[0]!.RW = true;
  expect(await preview()).toMatchObject({ action: 'unknown' });
  f.native.Mounts[0]!.RW = false;
  expect(await preview()).toMatchObject({ id, action: 'retain' });

  f.checkout(f.forward.sourceCommit);
  expect(await preview()).toMatchObject({ action: 'unknown' });
  await apply(f.reverse);
  expect(await preview()).toMatchObject({ id, action: 'retain' });
  await requireSameLifetime();
  f.state.worker++;
  expect(await preview()).toMatchObject({ action: 'unknown' });
  fs.renameSync(f.journal, f.journal + '.saved');
  expect(await preview()).toMatchObject({ action: 'unknown' });
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
});

it('requires explicit review in each direction, preserves the label and does not grant ordinary starts early', async () => {
  const f = await fixture();
  expect((await f.start()).digest).toBeNull();
  const preview = await f.rpc.reloadCheckoutGateway(f.forward);
  expect(preview).toMatchObject({ operation: 'reload', launch: 'renew', applied: false, file: 'lua/rule.lua', container: id });
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(JSON.stringify(preview)).not.toContain('registration');
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  const label = f.native.Config.Labels['omnitron.spec-hash'];
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  expect(f.policy()).toBe(preview.currentStart);
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest })).rejects.toThrow();
  f.checkout(f.forward.sourceCommit);
  expect((await f.start()).digest).toBeNull();
  const back = await f.rpc.reloadCheckoutGateway(f.reverse);
  expect(back.currentStart).toBe(f.saved.digest);
  await f.rpc.reloadCheckoutGateway({ ...f.reverse, review: back.digest });
  expect(f.native.Config.Labels['omnitron.spec-hash']).toBe(label);
  expect(f.policy()).toBe(f.saved.digest);
  expect((await f.start()).digest).toBe(f.saved.digest);
  f.checkout(f.forward.targetCommit);
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest })).rejects.toThrow(/review changed/);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
});

it('blocks a healthy aggregate with a failed last probe at preview and immediately before dispatch', async () => {
  const f = await fixture();
  const probe = f.db.State.Health.Log[0]!;
  probe.ExitCode = -1;
  await expect(f.rpc.reloadCheckoutGateway(f.forward)).rejects.toThrow(/inventory or health/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  probe.ExitCode = 0;
  const preview = await f.rpc.reloadCheckoutGateway(f.forward);
  f.state.beforeVerify = () => { probe.ExitCode = -1; };
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest })).rejects.toThrow(/inventory or health/);
  expect(f.state.worker).toBe(10);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(f.policy()).toBe(f.saved.digest);
});

it('requires a successful peer probe before adopting an already confirmed reload without repeating it', async () => {
  const f = await fixture();
  const probe = f.db.State.Health.Log[0]!;
  const preview = await f.rpc.reloadCheckoutGateway(f.forward);
  f.state.afterSignal = () => { probe.ExitCode = -1; };
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest })).rejects.toThrow(/changed during revalidation/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(f.owner.gatewayBaseline(scope).digest).toBe(f.saved.targets[0].infrastructure.digest);
  await expect(f.rpc.reloadCheckoutGateway(f.forward)).rejects.toThrow(/inventory or health/);
  probe.ExitCode = 0;
  const adoption = await f.rpc.reloadCheckoutGateway(f.forward);
  expect(adoption.operation).toBe('adopt');
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: adoption.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  expect(reloadMountedGateway).toHaveBeenCalledOnce();
});

it('never repeats an uncertain dispatch or accepts the mounted bytes as confirmation', async () => {
  const f = await fixture();
  const { digest } = await f.rpc.reloadCheckoutGateway(f.forward);
  f.state.lost = true;
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: digest })).rejects.toThrow(/lost acknowledgement/);
  await expect(f.rpc.reloadCheckoutGateway(f.forward)).rejects.toThrow();
  expect((await f.start()).digest).toBeNull();
  expect(f.policy()).toBe(f.saved.digest);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
});

it('recovers from a failed final owner check by reviewed adoption with no second dispatch', async () => {
  const f = await fixture();
  const { digest } = await f.rpc.reloadCheckoutGateway(f.forward);
  f.state.drift = true;
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: digest })).rejects.toThrow(/generation changed/);
  expect(f.policy()).toBe(f.saved.digest);
  const resumed = await f.rpc.reloadCheckoutGateway(f.forward);
  expect(resumed.operation).toBe('adopt');
  expect(resumed.digest).not.toBe(digest);
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: resumed.digest });
  expect(f.policy()).toBe(resumed.currentStart);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
});

it('does not silently renew an unrelated application change', async () => {
  const f = await fixture();
  fs.appendFileSync(f.script, '\n// changed');
  const preview = await f.rpc.reloadCheckoutGateway(f.forward);
  expect(preview.launch).toBe('separate-review-required');
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: preview.digest });
  expect(f.policy()).toBe(f.saved.digest);
});

it('refuses to commit the monitor if HEAD moved even to the same tree', async () => {
  const f = await fixture();
  const { digest } = await f.rpc.reloadCheckoutGateway(f.forward);
  f.state.moveHead = true;
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: digest })).rejects.toThrow(/target commit/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(f.owner.reviewRevalidation(scope).digest).toBe(f.saved.targets[0].infrastructure.digest);
  await expect(f.rpc.reloadCheckoutGateway(f.forward)).rejects.toThrow();
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
});

it('does not convert a damaged journal into permission to reload', async () => {
  const f = await fixture();
  const { digest } = await f.rpc.reloadCheckoutGateway(f.forward);
  fs.mkdirSync(join(f.journal, '..'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f.journal, 'null', { mode: 0o600 });
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: digest })).rejects.toThrow();
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('rejects stale workers, changed native lifetime, an edited tree and an active release before dispatch', async () => {
  const f = await fixture();
  const { digest } = await f.rpc.reloadCheckoutGateway(f.forward);
  const apply = () => f.rpc.reloadCheckoutGateway({ ...f.forward, review: digest });
  f.state.worker++;
  await expect(apply()).rejects.toThrow(/review changed/);
  f.state.worker--;
  const started = f.native.State.StartedAt;
  f.native.State.StartedAt = '2026-11-13T00:00:00Z';
  await expect(apply()).rejects.toThrow();
  f.native.State.StartedAt = started;
  f.write('lua/rule.lua', 'return "uncommitted"');
  await expect(apply()).rejects.toThrow();
  f.service.localSelection = () => ({ read: () => ({ release: { id: 'immutable' } }) });
  await expect(apply()).rejects.toThrow(/local working tree/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

const newStart = '2026-11-13T00:00:00.123456789Z';
const nextStart = '2026-11-13T00:00:00.123456790Z';

async function restartedCheckout() {
  const f = await fixture();
  const plan = await f.rpc.reloadCheckoutGateway(f.forward);
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: plan.digest });
  const baseline = f.owner.gatewayBaseline(scope), desired = f.owner.getDefinition().containers;
  const prior = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  f.native.State.StartedAt = newStart;
  f.db.State.StartedAt = nextStart;
  f.state.worker++;
  const preview = () => reviewCheckoutRestart(scope, desired, baseline);
  const recover = (verify = async () => {}, digest?: string) => recoverCheckoutGateway(scope, desired, baseline, verify, digest);
  return { ...f, prior, baseline, desired, preview, recover };
}

it('requires fresh checkout restart evidence on explicit review without changing automatic recovery', async () => {
  const f = await restartedCheckout();
  const preview = await f.preview();
  const probe = f.db.State.Health.Log[0]!;
  await expect(f.recover(async () => { probe.ExitCode = -1; }, preview!.digest)).rejects.toThrow(/inventory or health/);
  await expect(f.preview()).rejects.toThrow(/inventory or health/);
  expect(JSON.parse(fs.readFileSync(f.journal, 'utf8'))).toEqual(f.prior);
  expect(await f.recover()).toBe(true);
  expect(reloadMountedGateway).toHaveBeenCalledOnce();
});

it('renews only the same checkout after Docker restart and resumes a lost monitor update without another HUP', async () => {
  const f = await restartedCheckout();
  expect((await f.start()).digest).toBeNull();
  const plan = await f.preview();
  expect(plan?.containers).toEqual([
    { name: 'sample-dev-db', id: f.db.Id, startedAt: nextStart },
    { name: 'sample-dev-gateway', id, startedAt: newStart },
  ]);
  expect(JSON.parse(fs.readFileSync(f.journal, 'utf8'))).toEqual(f.prior);
  await expect(f.recover(undefined, '0'.repeat(64))).rejects.toThrow(/review changed/);
  expect(await f.recover(undefined, plan!.digest)).toBe(true);
  const current = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  expect(current).toMatchObject({ phase: 'confirmed', operation: plan!.digest, to: f.prior.to,
    group: { id, startedAt: newStart, workers: [{ pid: f.state.worker }] },
    restart: { baseline: f.baseline.digest, previousNative: f.prior.native, current: plan!.current } });
  expect(JSON.parse(fs.readFileSync(join(f.journal, '..', 'checkout-' + current.history.previous + '.json'), 'utf8'))).toEqual(f.prior);
  expect(await f.recover()).toBe(false);
  expect(await f.preview()).toBeNull();
  expect(f.owner.gatewayBaseline(scope)).toEqual(f.baseline);
  const revalidation = await f.rpc.revalidateStack(scope);
  expect(revalidation.current).toBe(plan!.current);
  await f.rpc.revalidateStack({ ...scope, review: revalidation.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  f.checkout(f.reverse.targetCommit);
  const back = await f.rpc.reloadCheckoutGateway(f.reverse);
  await f.rpc.reloadCheckoutGateway({ ...f.reverse, review: back.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
});

it('never repairs an ordinary worker change or a changed peer, label, rendered config, mounted tree or pending receipt', async () => {
  const f = await restartedCheckout();
  const label = f.native.Config.Labels['omnitron.spec-hash'];
  const stopped = () => verifyStoppedGateway(scope, f.desired[0]!, id, f.prior.native, label, f.prior.group.startedAt);
  expect(await stopped()).toBe(true);
  await expect(verifyStoppedGateway(scope, f.desired[0]!, id, f.prior.native, label, newStart)).rejects.toThrow();
  f.native.State.StartedAt = f.prior.group.startedAt;
  await expect(f.recover()).rejects.toThrow(/later start/);
  f.native.State.StartedAt = '2025-01-01T00:00:00Z';
  await expect(f.recover()).rejects.toThrow(/later start/);
  f.native.State.StartedAt = newStart;
  f.native.Config.Labels['omnitron.spec-hash'] = '0'.repeat(16);
  await expect(f.recover()).rejects.toThrow(/creation label/);
  f.native.Config.Labels['omnitron.spec-hash'] = label;
  const peer = f.db.Id;
  f.db.Id = '8'.repeat(64);
  await expect(f.recover()).rejects.toThrow(/identities/);
  f.db.Id = peer;
  f.db.State.Health.Status = 'unhealthy';
  await expect(f.recover()).rejects.toThrow(/health/);
  f.db.State.Health.Status = 'healthy';
  f.state.config = 'd'.repeat(64);
  await expect(f.recover()).rejects.toThrow(/configuration/);
  f.state.config = f.prior.group.configSha256;
  let checks = 0;
  await expect(f.recover(async () => { if (++checks === 2) f.state.worker++; })).rejects.toThrow(/during confirmation/);
  f.write('lua/rule.lua', 'drift');
  await expect(stopped()).rejects.toThrow(/checkout bytes/);
  await expect(f.recover()).rejects.toThrow(/checkout bytes/);
  expect(JSON.parse(fs.readFileSync(f.journal, 'utf8'))).toEqual(f.prior);
  f.checkout(f.forward.targetCommit);
  fs.writeFileSync(f.journal, JSON.stringify({ ...f.prior, phase: 'requested' }));
  await expect(f.recover()).rejects.toThrow(/reconciliation/);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
});

it('uses the immutable creation label and initial binds when no module was selected', async () => {
  const f = await fixture();
  f.checkout(f.forward.sourceCommit);
  const label = f.native.Config.Labels['omnitron.spec-hash'];
  const baseline = f.owner.gatewayBaseline(scope);
  const stopped = () => verifyStoppedGateway(scope, f.desired(), id, baseline.containers.find(c => c.id === id)!.fingerprint,
    label, f.native.State.StartedAt);
  expect(await stopped()).toBe(false);
  expect(await reviewCheckoutRestart(scope, f.owner.getDefinition().containers, baseline)).toBeNull();
  f.checkout(f.forward.targetCommit);
  await expect(stopped()).rejects.toThrow(/label/);
  expect(fs.existsSync(f.journal)).toBe(false);
});

it('jointly reviews the entire restarted stack, preserves the original receipt and returns on the new lifetime', async () => {
  const f = await fixture();
  const request = { ...f.forward, revalidate: true as const };
  const original = f.owner.reviewRevalidation(scope);
  await expect(f.rpc.reloadCheckoutGateway(request)).rejects.toThrow(/changed gateway/);
  f.native.State.StartedAt = newStart;
  f.db.State.StartedAt = nextStart;
  await expect(f.owner.prepareHandoff()).rejects.toThrow(/infrastructure changed during handoff/);
  await expect(f.rpc.reloadCheckoutGateway(f.forward)).rejects.toThrow(/inventory/);
  const forward = await f.rpc.reloadCheckoutGateway(request);
  expect(forward.revalidation).toEqual([
    { name: 'sample-dev-db', id: f.db.Id, startedAt: nextStart },
    { name: 'sample-dev-gateway', id, startedAt: newStart },
  ]);
  expect(forward.containers.every(c => c.changed)).toBe(true);
  expect(forward.launch).toBe('renew');
  expect(forward.previous).toBe(original.digest);
  expect(f.owner.reviewRevalidation(scope)).toEqual(original);
  expect(fs.existsSync(f.journal)).toBe(false);
  await expect(f.rpc.reloadCheckoutGateway({ ...f.forward, review: forward.digest })).rejects.toThrow();
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  await f.rpc.reloadCheckoutGateway({ ...request, review: forward.digest });
  const first = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  expect(first).toMatchObject({ phase: 'confirmed', renewal: { original, current: forward.current } });
  expect(f.owner.reviewRevalidation(scope).digest).toBe(forward.current);
  expect(f.policy()).toBe((await f.start()).digest);
  const snapshot = await f.owner.prepareHandoff();
  const recipient = await InfrastructureService.adoptHandoff(f.logger, JSON.parse(JSON.stringify(snapshot)));
  expect(recipient.reviewRevalidation(scope).digest).toBe(forward.current);
  recipient.dispose();
  f.owner.resumeAfterHandoff();
  f.checkout(f.reverse.targetCommit);
  const reverse = await f.rpc.reloadCheckoutGateway(f.reverse);
  expect(reverse.current).not.toBe(original.digest);
  expect(reverse.revalidation).toBeUndefined();
  await f.rpc.reloadCheckoutGateway({ ...f.reverse, review: reverse.digest });
  const last = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  expect(last.created).toBe(first.created);
  const archive = join(f.journal, '..', 'checkout-' + last.history.previous + '.json');
  expect(JSON.parse(fs.readFileSync(archive, 'utf8'))).toEqual(first);
  expect(f.policy()).toBe(reverse.currentStart);
  expect(f.policy()).toBe((await f.start()).digest);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
  f.checkout(f.forward.targetCommit);
  const again = await f.rpc.reloadCheckoutGateway(f.forward);
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: again.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  fs.writeFileSync(archive, '{}');
  expect((await f.start()).digest).toBeNull();
});

it('refuses replacement, unhealthy peers, a changed mount or creation label before any joint dispatch', async () => {
  const f = await fixture();
  f.native.State.StartedAt = newStart;
  const preview = () => f.rpc.reloadCheckoutGateway({ ...f.forward, revalidate: true });
  const dbId = f.db.Id;
  f.db.Id = '9'.repeat(64);
  await expect(preview()).rejects.toThrow(/identities/);
  f.db.Id = dbId;
  f.db.State.Health.Status = 'unhealthy';
  await expect(preview()).rejects.toThrow(/health/);
  f.db.State.Health.Status = 'healthy';
  f.native.Mounts[0]!.RW = true;
  await expect(preview()).rejects.toThrow(/creation label/);
  f.native.Mounts[0]!.RW = false;
  f.native.Config.Labels['omnitron.spec-hash'] = '0'.repeat(16);
  await expect(preview()).rejects.toThrow(/creation label/);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('invalidates a joint review on peer drift even during the final check before dispatch', async () => {
  const f = await fixture();
  const request = { ...f.forward, revalidate: true as const };
  f.native.State.StartedAt = newStart;
  const { digest, revalidation } = await f.rpc.reloadCheckoutGateway(request);
  expect(revalidation).toHaveLength(1);
  f.db.State.StartedAt = newStart;
  await expect(f.rpc.reloadCheckoutGateway({ ...request, review: digest })).rejects.toThrow(/review changed/);
  const second = await f.rpc.reloadCheckoutGateway(request);
  f.state.beforeVerify = () => { f.db.State.StartedAt = nextStart; };
  await expect(f.rpc.reloadCheckoutGateway({ ...request, review: second.digest })).rejects.toThrow(/during checkout/);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(f.policy()).toBe(f.saved.digest);
  expect(f.state.worker).toBe(10);
});

it('does not adopt a different peer generation after dispatch', async () => {
  const f = await fixture();
  const request = { ...f.forward, revalidate: true as const };
  f.native.State.StartedAt = newStart;
  f.db.State.StartedAt = newStart;
  const { digest } = await f.rpc.reloadCheckoutGateway(request);
  f.state.afterSignal = () => { f.db.State.StartedAt = nextStart; };
  await expect(f.rpc.reloadCheckoutGateway({ ...request, review: digest })).rejects.toThrow(/changed during revalidation/);
  expect(f.policy()).toBe(f.saved.digest);
  await expect(f.rpc.reloadCheckoutGateway(request)).rejects.toThrow(/previously confirmed/);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
});

it('adopts a confirmed renewal after an owner check failed without dispatching again', async () => {
  const f = await fixture();
  const request = { ...f.forward, revalidate: true as const };
  f.native.State.StartedAt = newStart;
  f.db.State.StartedAt = nextStart;
  const { digest } = await f.rpc.reloadCheckoutGateway(request);
  f.state.drift = true;
  await expect(f.rpc.reloadCheckoutGateway({ ...request, review: digest })).rejects.toThrow(/generation changed/);
  expect(f.policy()).toBe(f.saved.digest);
  const adoption = await f.rpc.reloadCheckoutGateway(request);
  expect(adoption.operation).toBe('adopt');
  await f.rpc.reloadCheckoutGateway({ ...request, review: adoption.digest });
  expect(reloadMountedGateway).toHaveBeenCalledTimes(1);
  expect(f.policy()).toBe((await f.start()).digest);
});

it('requires a later gateway start and the same rendered config if returning after another restart', async () => {
  const f = await fixture();
  const first = await f.rpc.reloadCheckoutGateway(f.forward);
  await f.rpc.reloadCheckoutGateway({ ...f.forward, review: first.digest });
  f.checkout(f.reverse.targetCommit);
  const request = { ...f.reverse, revalidate: true as const };
  f.native.State.StartedAt = '2026-10-10T01:00:00Z';
  await expect(f.rpc.reloadCheckoutGateway(request)).rejects.toThrow(/previously confirmed/);
  f.native.State.StartedAt = newStart;
  f.state.config = '7'.repeat(64);
  await expect(f.rpc.reloadCheckoutGateway(request)).rejects.toThrow(/previously confirmed/);
  f.state.config = 'c'.repeat(64);
  const preview = await f.rpc.reloadCheckoutGateway(request);
  f.state.lost = true;
  await expect(f.rpc.reloadCheckoutGateway({ ...request, review: preview.digest })).rejects.toThrow(/lost acknowledgement/);
  await expect(f.rpc.reloadCheckoutGateway(request)).rejects.toThrow(/reconciliation/);
  expect(reloadMountedGateway).toHaveBeenCalledTimes(2);
});

it('blocks the ordinary renewal when the actual checkout and native generation changed together', async () => {
  const f = await fixture();
  f.native.State.StartedAt = '2026-11-11T00:00:00Z';
  f.db.State.StartedAt = '2026-11-11T00:00:01Z';
  expect((await f.start()).digest).toBeNull();
  await expect(f.rpc.revalidateStack(scope)).rejects.toThrow(/Cannot verify/);
  await expect(f.owner.prepareHandoff()).rejects.toThrow(/Preserved infrastructure/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('can renew the original declaration only after a real committed source return and fresh peer review', async () => {
  const f = await fixture();
  f.native.State.StartedAt = '2026-11-11T00:00:00Z';
  const committedReturn = f.commit('A');
  expect(committedReturn).not.toBe(f.forward.sourceCommit);
  const stale = await f.rpc.revalidateStack(scope);
  expect(stale.containers.filter(c => c.changed)).toHaveLength(1);
  f.db.State.StartedAt = '2026-11-11T00:00:01Z';
  await expect(f.rpc.revalidateStack({ ...scope, review: stale.digest })).rejects.toThrow(/changed after review/);
  const refreshed = await f.rpc.revalidateStack(scope);
  expect(refreshed.containers.filter(c => c.changed)).toHaveLength(2);
  expect(refreshed.applied).toBe(false);
  expect(refreshed.launch).toBe('renew');
  await f.rpc.revalidateStack({ ...scope, review: refreshed.digest });
  expect(f.policy()).toBe((await f.start()).digest);
  const handoff = await f.owner.prepareHandoff();
  await expect(InfrastructureService.validateHandoff(handoff)).resolves.toMatchObject({ state: { ready: true } });
  f.owner.resumeAfterHandoff();
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
  const next = f.commit('B');
  const preview = await f.rpc.reloadCheckoutGateway({ ...scope, sourceCommit: committedReturn, targetCommit: next });
  expect(preview.operation).toBe('reload');
  expect(preview.applied).toBe(false);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('rejects a stale retained monitor at adoption when the creation label still matches the original files', async () => {
  const f = await fixture();
  const record = f.owner.captureRecoveryState();
  await expect(InfrastructureService.validateHandoff(record)).rejects.toThrow(/Preserved infrastructure/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('checks file permissions and ignores files outside the four OpenResty binds', async () => {
  const f = await fixture();
  f.commit('A');
  const record = f.owner.captureRecoveryState();
  const lua = record.containers[0]!.volumes.find(v => v.target === '/etc/nginx/lua')!.source;
  fs.symlinkSync('/nonexistent', join(lua, '..', 'unmounted'));
  await expect(InfrastructureService.validateHandoff(record)).resolves.toMatchObject({ state: { ready: true } });
  fs.chmodSync(join(lua, 'rule.lua'), 0o755);
  await expect(InfrastructureService.validateHandoff(record)).rejects.toThrow(/Preserved infrastructure/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('requires a complete accessible mounted tree before a handoff', async () => {
  const f = await fixture();
  f.commit('A');
  const record = f.owner.captureRecoveryState();
  const lua = record.containers[0]!.volumes.find(v => v.target === '/etc/nginx/lua')!.source;
  fs.renameSync(join(lua, 'rule.lua'), join(lua, '..', 'previous'));
  fs.symlinkSync('../previous', join(lua, 'rule.lua'));
  await expect(InfrastructureService.validateHandoff(record)).rejects.toThrow(/Preserved infrastructure/);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('declines an ordinary renewal if the last probe regresses after review and before commit', async () => {
  const f = await fixture();
  f.commit('A');
  f.native.State.StartedAt = newStart;
  const preview = await f.rpc.revalidateStack(scope);
  vi.mocked(existingContainerProbes.inspect).mockResolvedValueOnce([f.native, f.db]).mockImplementationOnce(async () => {
    f.db.State.Health.Log[0]!.ExitCode = -1;
    return [f.native, f.db];
  });
  await expect(f.rpc.revalidateStack({ ...scope, review: preview.digest })).rejects.toThrow(/changed during revalidation/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(f.owner.reviewRevalidation(scope).digest).toBe(preview.previous);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});

it('rejects a module change after ordinary review but before the monitor commits its new generation', async () => {
  const f = await fixture();
  f.commit('A');
  f.native.State.StartedAt = '2026-11-11T00:00:00Z';
  const fresh = await f.rpc.revalidateStack(scope);
  vi.mocked(existingContainerProbes.inspect).mockResolvedValueOnce([f.native, f.db]).mockImplementationOnce(async () => {
    f.write('lua/rule.lua', 'return "uncommitted"');
    return [f.native, f.db];
  });
  await expect(f.rpc.revalidateStack({ ...scope, review: fresh.digest })).rejects.toThrow(/changed during revalidation/);
  expect(f.policy()).toBe(f.saved.digest);
  expect(f.owner.reviewRevalidation(scope).digest).toBe(f.saved.targets[0].infrastructure.digest);
  expect(reloadMountedGateway).not.toHaveBeenCalled();
});
