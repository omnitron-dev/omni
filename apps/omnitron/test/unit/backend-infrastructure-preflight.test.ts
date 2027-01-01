import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { BackendHandoffState } from '../../src/daemon/backend-handoff-types.js';
import type { ContainerState, ResolvedContainer } from '../../src/infrastructure/types.js';

const runtime = vi.hoisted(() => ({ inspect: vi.fn(), create: vi.fn(), start: vi.fn(), remove: vi.fn() }));
vi.mock('../../src/infrastructure/container-runtime.js', async original => ({
  ...await original<typeof import('../../src/infrastructure/container-runtime.js')>(),
  getContainerState: runtime.inspect, createContainer: runtime.create, startContainer: runtime.start, removeContainer: runtime.remove,
}));
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { resolveInfrastructureDefinition } from '../../src/infrastructure/infrastructure-definition.js';
import { backendInfrastructureInput, backendInfrastructureIntentDigest, backendInfrastructureDigest, readBackendInfrastructureInput, validateBackendInfrastructureInput, previewColdInfrastructure } from '../../src/daemon/backend-infrastructure-preflight.js';
import { createDefaultRegistry } from '../../src/infrastructure/presets/index.js';
import { normalizeInfraConfig } from '../../src/infrastructure/config-normalizer.js';
import { withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { containerResources, containerSpecHash, planContainerAction } from '../../src/infrastructure/container-runtime.js';
import { nodeConfigRoot } from '../../src/infrastructure/config-payload.js';
import { preservationDigest } from '../../src/infrastructure/existing-containers.js';
import type { InfrastructureHandoffState } from '../../src/infrastructure/infrastructure.service.js';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
import { GATEWAY_STATIC_ROOT } from '../../src/services/static-carry-forward.js';

beforeEach(() => vi.clearAllMocks());

function preserve(snapshot: InfrastructureHandoffState, ids: string[]) {
  const { labels } = snapshot.containers[0]!;
  const review: NonNullable<InfrastructureHandoffState['preservation']> = {
    protocol: 1, mode: 'preserve', digest: null,
    scope: { project: labels['omnitron.project']!, stack: labels['omnitron.stack']! },
    checks: snapshot.containers.map(({ name }) => ({
      code: 'infrastructure.preserved', state: 'pass', resource: name, message: 'Verified',
    })),
    containers: snapshot.containers.map(({ name }, i) => ({ name, id: ids[i]!, fingerprint: 'a'.repeat(64) })),
  };
  review.digest = preservationDigest(snapshot.containers, review);
  snapshot.preservation = review;
}

it('replays the receiver bindings for shipped services and the gateway before consulting Docker', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'receiver-preview-')));
  setEnvOverride({ HOME: home });
  try {
    const roots = new Map(['tiles', 'gateway'].map(name => [name, nodeConfigRoot(home, 'sample', 'dev', name)]));
    const gateway = roots.get('gateway')!, tools = roots.get('tiles')!;
    mkdirSync(join(gateway, 'lua'), { recursive: true });
    mkdirSync(tools, { recursive: true });
    for (const file of ['nginx.conf', 'lua/maintenance.lua', 'docker-entrypoint.sh', 'maintenance.html'])
      writeFileSync(join(gateway, file), file);
    const file = join(tools, 'worker.conf');
    writeFileSync(file, 'initial');
    const config = { redis: { databases: { gateway: 7 } }, services: {
      tiles: { type: 'daemon' as const, ports: {}, env: {}, configDir: './tools', docker: { image: 'tiles:1',
        volumes: { tools: { source: 'configroot:tiles', target: '/opt/tools', readonly: true } } } },
      gateway: { preset: 'openresty', config: { configDir: 'gateway', port: 8888 } },
    } };
    const snapshot = withInfrastructureScope('sample', 'dev', () => {
      const service = new InfrastructureService(createNullLogger(), resolveInfrastructureDefinition({
        config, configRoots: roots, mounts: {
          redis: { host: 'sample-dev-redis', port: 6379, db: 7 },
          staticLinkRoots: new Map([['gateway', GATEWAY_STATIC_ROOT]]),
        },
      }));
      try { return service.captureRecoveryState(); } finally { service.dispose(); }
    });
    const inspect = (name: string) => {
      const spec = snapshot.containers.find(c => c.name === name)!;
      return { name, status: 'running', image: spec.image, labels: { ...spec.labels, 'omnitron.spec-hash-schema': '2' },
        health: 'healthy', startedAt: new Date(Date.now() - 6000).toISOString(),
        healthCheck: { completedAt: new Date().toISOString(), exitCode: 0 },
        containerId: (snapshot.containers.indexOf(spec) + 1).toString().repeat(64), specHash: containerSpecHash(spec),
        mounts: spec.volumes.map(v => ({ type: 'bind', source: v.source, target: v.target, readOnly: v.readonly })),
        resources: { ...containerResources(spec), cpuQuota: 0, cpuPeriod: 0 } };
    };
    preserve(snapshot, snapshot.containers.map(({ name }) => inspect(name).containerId));
    const input = Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] }));
    runtime.inspect.mockImplementation(async (name: string) => inspect(name));
    const actions = async () => Object.fromEntries((await previewColdInfrastructure(input)).containers.map(c => [c.name, c.action]));
    const retained = { 'sample-dev-redis': 'retain', 'sample-dev-tiles': 'retain', 'sample-dev-gateway': 'retain' };
    expect(await actions()).toEqual(retained);
    expect(runtime.inspect).toHaveBeenCalledTimes(3);
    writeFileSync(file, 'changed');
    expect(await actions()).toEqual({ ...retained, 'sample-dev-tiles': 'unknown' });
    writeFileSync(file, 'initial');
    const moved = join(home, 'moved.conf');
    renameSync(file, moved);
    symlinkSync(moved, file);
    expect(await actions()).toEqual({ ...retained, 'sample-dev-tiles': 'unknown' });
    unlinkSync(file);
    renameSync(moved, file);
    writeFileSync(join(gateway, 'nginx.conf'), 'changed');
    expect(await actions()).toEqual({ ...retained, 'sample-dev-gateway': 'unknown' });
    writeFileSync(join(gateway, 'nginx.conf'), 'nginx.conf');
    runtime.inspect.mockImplementation(async (name: string) => {
      const actual = inspect(name);
      return { ...actual, labels: { ...actual.labels, 'omnitron.stack': 'different' } };
    });
    expect(await actions()).toEqual({ 'sample-dev-redis': 'unknown', 'sample-dev-tiles': 'unknown', 'sample-dev-gateway': 'unknown' });
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.create).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  } finally {
    resetEnvCache();
    rmSync(home, { recursive: true, force: true });
  }
});

function fixture(name: string, image = 'postgres:17') {
  const desired: ResolvedContainer = { name, image, ports: [], volumes: [], environment: {},
    labels: { 'omnitron.managed': 'true', 'omnitron.project': 'tenant', 'omnitron.stack': 'prod', 'omnitron.service': name },
    restart: 'unless-stopped', shmSize: '256m', critical: false };
  const observed: ContainerState = { name, image: desired.image, status: 'running', containerId: '1'.repeat(64),
    labels: desired.labels, specHash: 'd94b439555467d30', resources: { memoryBytes: 0, memoryReservationBytes: 0,
      nanoCpus: 0, shmBytes: 268435456, cpuQuota: 0, cpuPeriod: 0 } };
  const service = new InfrastructureService(createNullLogger(), resolveInfrastructureDefinition({ config: { services: {} }, normalizedServices: {}, appContainers: [desired] }));

  const snapshot = service.captureRecoveryState();
  snapshot.state.services[name] = observed;
  service.dispose();
  return { snapshot, observed };
}

it.each(['service', 'single mount', 'application'])('checks an unrelated gateway %s against its actual spec', async kind => {
  const { snapshot, observed } = fixture('gateway', 'custom-proxy:1');
  const retained = snapshot.containers[0]!;
  const targets = ['/etc/nginx/templates/nginx.conf', '/docker-entrypoint.sh'];
  if (kind === 'application') retained.labels['omnitron.app'] = 'gateway';
  retained.volumes = targets.slice(0, kind === 'application' ? 2 : kind === 'service' ? 0 : 1)
    .map(target => ({ source: '/custom' + target, target, readonly: true }));
  observed.labels = { ...retained.labels, 'omnitron.spec-hash-schema': '2' };
  observed.mounts = retained.volumes.map(({ source, target }) => ({ source, target, type: 'bind', readOnly: true }));
  observed.specHash = containerSpecHash(retained);
  preserve(snapshot, [observed.containerId!]);
  const input = Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] }));
  runtime.inspect.mockResolvedValue(observed);
  expect((await previewColdInfrastructure(input)).containers).toMatchObject([{ action: 'retain' }]);
  runtime.inspect.mockResolvedValue({ ...observed, specHash: containerSpecHash({ ...retained, image: 'custom-proxy:2' }) });
  expect((await previewColdInfrastructure(input)).containers).toMatchObject([{ action: 'replace' }]);
});

it('predicts replacement from a retained gateway declaration even when the running gateway matches the current stack spec', async () => {
  const { snapshot, observed } = fixture('sample-dev-gateway', 'nginx:stable');
  const retained = snapshot.containers[0]!;
  const current = { ...retained, environment: { UPSTREAM: 'api' } };
  const running = { ...observed, specHash: containerSpecHash(current), mounts: [] };
  expect(planContainerAction(current, running).type).toBe('noop');
  runtime.inspect.mockResolvedValue(running);
  const preview = await previewColdInfrastructure(Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] })));
  expect(preview.containers).toEqual([expect.objectContaining({ name: current.name, action: 'replace', id: observed.containerId })]);
  expect(runtime.start).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled(); expect(runtime.remove).not.toHaveBeenCalled();
});

it('reports native health only after ownership has been verified and never forwards probe output', async () => {
  const { snapshot, observed } = fixture('postgres');
  const { legacyContainerSpecHash } = await import('../../src/infrastructure/container-runtime.js');
  const existing = await import('../../src/infrastructure/existing-containers.js');
  const plan = vi.spyOn(existing, 'planLegacyContainer').mockRejectedValue(Error('private diagnostic'));
  const input = Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] }));
  const peer = { ...observed, specHash: legacyContainerSpecHash(snapshot.containers[0]!), health: 'unhealthy' };
  try {
    runtime.inspect.mockResolvedValueOnce({ ...peer, labels: {} });
    expect((await previewColdInfrastructure(input)).containers).toMatchObject([{ action: 'unknown', issue: 'ownership-unverified' }]);
    expect(plan).not.toHaveBeenCalled();
    runtime.inspect.mockResolvedValueOnce(peer);
    const refused = await previewColdInfrastructure(input);
    expect(plan).toHaveBeenCalledOnce();
    expect(refused.containers).toMatchObject([{ action: 'unknown', issue: 'unhealthy' }]);
    expect(JSON.stringify(refused)).not.toContain('private diagnostic');
    runtime.inspect.mockResolvedValueOnce({ ...peer, health: 'healthy' });
    expect((await previewColdInfrastructure(input)).containers[0]).not.toHaveProperty('issue');
    runtime.inspect.mockResolvedValueOnce({ ...peer, health: 'healthy' });
    plan.mockRejectedValueOnce(new existing.LegacyProbePending('private diagnostic'));
    const pending = await previewColdInfrastructure(input);
    expect(pending.containers).toMatchObject([{ action: 'unknown', id: peer.containerId, issue: 'probe-pending' }]);
    expect(JSON.stringify(pending)).not.toContain('private diagnostic');
  } finally {
    plan.mockRestore();
  }
});

it('requires a current native success even for a cold noop without checkout or legacy adoption', async () => {
  const { snapshot, observed } = fixture('postgres');
  observed.specHash = containerSpecHash(snapshot.containers[0]!);
  observed.startedAt = new Date(Date.now() - 6000).toISOString();
  observed.health = 'healthy';
  runtime.inspect.mockResolvedValue(observed);
  const input = Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] }));
  const preview = async () => (await previewColdInfrastructure(input)).containers;
  expect(await preview()).toMatchObject([{ action: 'unknown', issue: 'probe-unverified' }]);
  observed.healthCheck = { completedAt: new Date(Date.now() + 60_000).toISOString(), exitCode: 0 };
  expect(await preview()).toMatchObject([{ action: 'unknown', issue: 'probe-unverified' }]);
  observed.healthCheck = { completedAt: new Date().toISOString(), exitCode: -1 };
  expect(await preview()).toMatchObject([{ action: 'unknown', issue: 'probe-pending', id: observed.containerId }]);
  observed.healthCheck = { completedAt: new Date().toISOString(), exitCode: 0 };
  expect(await preview()).toMatchObject([{ action: 'retain', id: observed.containerId }]);
  expect(runtime.inspect).toHaveBeenCalledTimes(4);
  expect(runtime.start).not.toHaveBeenCalled();
  expect(runtime.create).not.toHaveBeenCalled();
  expect(runtime.remove).not.toHaveBeenCalled();
});

it('separates exact snapshot evidence from stable intent while health observations advance', async () => {
  const { snapshot, observed } = fixture('postgres');
  observed.specHash = containerSpecHash(snapshot.containers[0]!);
  runtime.inspect.mockResolvedValue(observed);
  const serialize = () => JSON.stringify({ protocol: 1, infrastructure: [snapshot], managedDatabase: false });
  const before = serialize();
  snapshot.state.lastReconciled = new Date().toISOString();
  snapshot.state.services['postgres']!.healthCheck = { completedAt: new Date().toISOString(), exitCode: 0 };
  const after = serialize();
  expect(backendInfrastructureDigest(after)).not.toBe(backendInfrastructureDigest(before));
  expect(backendInfrastructureIntentDigest(after)).toBe(backendInfrastructureIntentDigest(before));
  for (const input of [before, after]) {
    const checked = await previewColdInfrastructure(Buffer.from(input));
    expect(checked.digest).toBe(backendInfrastructureDigest(input));
    expect(checked.containers).toEqual([{ name: 'postgres', action: 'retain', id: observed.containerId }]);
  }
  expect(runtime.create).not.toHaveBeenCalled(); expect(runtime.start).not.toHaveBeenCalled(); expect(runtime.remove).not.toHaveBeenCalled();
});

it.each(['definition', 'container-id', 'ownership', 'managed-database'] as const)('invalidates intent when %s changes', change => {
  const { snapshot } = fixture('postgres');
  const input = { protocol: 1, infrastructure: [snapshot], managedDatabase: false };
  const before = backendInfrastructureIntentDigest(JSON.stringify(input));
  if (change === 'definition') snapshot.containers[0]!.image = 'postgres:18';
  if (change === 'container-id') snapshot.state.services['postgres']!.containerId = '2'.repeat(64);
  if (change === 'ownership') snapshot.containers[0]!.labels['omnitron.project'] = 'another';
  if (change === 'managed-database') input.managedDatabase = true;
  expect(backendInfrastructureIntentDigest(JSON.stringify(input))).not.toBe(before);
});

it('checks global and project infrastructure with the actual adoption validator and no mutations', async () => {
  const global = fixture('global-postgres'), project = fixture('project-postgres');
  const state: Omit<BackendHandoffState, 'ticket'> = { protocol: 1, watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] }, executionInventory: 'a'.repeat(64),
    infrastructure: global.snapshot, projects: { projects: [], stacks: [], infrastructure: [
      { key: 'tenant/prod', allocation: { servicePorts: {}, postgresPort: 5432, redisPort: 6379,
        minioPort: 9000, minioConsolePort: 9001, redisDbStart: 0, redisDbEnd: 4, containerPrefix: 'tenant-prod' }, infrastructure: project.snapshot },
    ], resumeBackoff: [], reconciling: false } };
  runtime.inspect.mockImplementation(async (name: string) => structuredClone(name === 'global-postgres' ? global.observed : project.observed));
  const input = backendInfrastructureInput(state), before = structuredClone(state);
  const checked = await validateBackendInfrastructureInput(Buffer.from(input));
  expect(checked).toEqual({ protocol: 1, digest: createHash('sha256').update(input).digest('hex') });
  expect(runtime.inspect.mock.calls).toEqual([
    ['global-postgres', { orThrow: true, fullId: true }], ['project-postgres', { orThrow: true, fullId: true }],
  ]);
  expect(state).toEqual(before);
  project.observed.resources!.shmBytes = 67108864;
  await expect(validateBackendInfrastructureInput(Buffer.from(input))).rejects.toThrow('Enforced container resource limits differ during handoff: project-postgres');
  expect(runtime.create).not.toHaveBeenCalled(); expect(runtime.start).not.toHaveBeenCalled(); expect(runtime.remove).not.toHaveBeenCalled();
});

it('rejects malformed or oversized input before inspecting Docker', async () => {
  for (const input of ['null', '{}', '{"protocol":2,"infrastructure":[]}', '{"protocol":1,"infrastructure":[],"extra":true}', 'not-json']) {
    await expect(validateBackendInfrastructureInput(Buffer.from(input))).rejects.toThrow('Invalid backend infrastructure');
    expect(() => backendInfrastructureIntentDigest(input)).toThrow('Invalid backend infrastructure');
  }
  async function* excessive() { yield Buffer.alloc(16 * 1024 * 1024); yield Buffer.from('x'); }
  await expect(readBackendInfrastructureInput(excessive())).rejects.toThrow('16 MiB');
  expect(runtime.inspect).not.toHaveBeenCalled();
});

it('previews a PostgreSQL preset change using the incoming resolver without operating Docker', async () => {
  const config = { postgres: { port: 5432, databases: {} } };
  const historical = normalizeInfraConfig(config, createDefaultRegistry());
  historical['postgres']!.healthCheck = { type: 'command', target: 'old-probe' };
  const snapshot = withInfrastructureScope('tenant', 'dev', () => {
    const service = new InfrastructureService(createNullLogger(), resolveInfrastructureDefinition({ config, normalizedServices: historical }));
    try { return service.captureRecoveryState(); } finally { service.dispose(); }
  });
  const old = snapshot.containers[0]!;
  runtime.inspect.mockResolvedValue({ name: old.name, image: old.image, containerId: 'a'.repeat(64), status: 'running',
    labels: old.labels, specHash: containerSpecHash(old), mounts: old.volumes.map(v => ({ type: 'volume', name: v.source, source: '/data', target: v.target })),
    resources: { memoryBytes: 0, memoryReservationBytes: 0,
      nanoCpus: 0, shmBytes: 268435456, cpuQuota: 0, cpuPeriod: 0 } });
  const result = await previewColdInfrastructure(Buffer.from(JSON.stringify({ protocol: 1, infrastructure: [snapshot] })));
  expect(result.containers).toEqual([expect.objectContaining({ name: 'tenant-dev-postgres', action: 'replace', changed: ['healthCheck'] })]);
  expect(runtime.remove).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
});
