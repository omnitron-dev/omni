import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/services/project.service.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { gatewayExecution } from '../../src/project/gateway-execution.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';
import { existingContainerProbes } from '../../src/infrastructure/existing-containers.js';
import { gatewayLocation } from '../../src/infrastructure/gateway-lua-selection.js';
import { observeGateway, reloadMountedGateway } from '../../src/infrastructure/gateway-reload.js';
import { mountedConfigDigest } from '../../src/infrastructure/service-resolver.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';

vi.mock('../../src/project/gateway-execution.js', () => ({ gatewayExecution: vi.fn() }));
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
    State: { Status: 'running', Running: true, StartedAt: '2026-11-01T00:00:00Z', Health: { Status: 'healthy' } },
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
  return { rpc, owner, service, start, policy, saved, forward, reverse, native, db, state, script, journal, checkout, write, logger };
}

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
