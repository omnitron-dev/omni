import { expect, it, vi } from 'vitest';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { OWNER_CAPABILITIES } from '../../src/daemon/execution-capabilities.js';
import { gatewayProbe } from '../../src/infrastructure/gateway-probe.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { initialRoute, requestInstallations } from '../../src/project/initial-listener-installation.js';
import { installationDigest, managedInstallationDigest, managedReleaseHandoff, managedWitness, resolveManagedHandoff, type ManagedHandoff } from '../../src/project/managed-handoff.js';
import { renderNodeAppConfig } from '../../src/project/node-app-config.js';
import type { HandoffRequest } from '../../src/project/release-handoff.js';

vi.mock(import('../../src/infrastructure/gateway-listeners.js'), async original => ({
  ...await original(), verifySelectedSockets: vi.fn(async (_scope, _roles, _binding, _slot, confirm, _host, _initial, probe) => {
    await confirm();
    if (probe) {
      await probe();
      await confirm();
    }
  }),
}));
vi.mock(import('../../src/infrastructure/gateway-probe.js'), () => ({ gatewayProbe: vi.fn() }));

function fixture() {
  const owner = 'a'.repeat(64), retained = 'b'.repeat(64);
  const slot = (id: 'a' | 'b') => ({
    identity: { release: 'release-' + id, prepared: (id === 'a' ? '1' : '2').repeat(64), manifestSha256: id.repeat(64) },
    build: id.repeat(16), tree: (id === 'a' ? '3' : '4').repeat(64), apps: [{
      name: 'api', directory: 'verified-' + id, file: 'dist/' + id + '.js', artifactSha256: '9'.repeat(64),
      processes: [{ name: 'http', module: './api.js', instances: 1, provides: [], sideEffects: 'none' as const, tasks: [] }],
      operations: { http: ['read.' + id] },
    }],
  });
  const slots = { a: slot('a'), b: slot('b') };
  const review: ManagedHandoff = { protocol: 1, nodeId: 'node', owner, inventory: retained, slots,
    sockets: { container: 'f'.repeat(64), volume: 'ports', offset: 10000, ports: { api: 4200 } } };
  const scope = { project: 'sample', stack: 'web' };
  const pair: HandoffRequest = {
    ...scope, nodeId: review.nodeId, source: { ...slots.a.identity }, target: { ...slots.b.identity },
    statics: { source: slots.a.tree, target: slots.b.tree }, definition: '3'.repeat(64), route: '4'.repeat(64),
    membership: '5'.repeat(64), retention: { owner, inventory: retained, mode: 'applications-only',
      continuity: 'interrupted', sourcePlacement: '6'.repeat(64), infrastructure: '7'.repeat(64),
      forward: '8'.repeat(64), rollback: '9'.repeat(64) },
  };
  const dir = '/opt/omnitron/artifacts/sample/api/verified-a';
  const config = defineEcosystem({ apps: [{ name: 'api', bootstrap: dir + '/dist/a.js', cwd: dir, releaseRoot: dir,
    env: { SAMPLE: 'local' } }] });
  return { config, review, pair };
}

it('binds independent executable, process and operation lists in each direction without taking environment from the caller', () => {
  const { config, pair, review } = fixture();
  const body = renderNodeAppConfig({ project: pair.project, sourceStack: pair.stack, artifactRoot: '/opt/omnitron/artifacts',
    artifacts: [{ app: 'api', version: 'verified-a' }], apps: config.apps, installedHandoff: review });
  expect(body).toContain('"installedHandoff"');
  const forward = resolveManagedHandoff(pair, review, config);
  expect(forward.apps[0]).toMatchObject({ operations: { http: ['read.b'] }, entry: { name: 'sample/deployed-b/api',
    env: { SAMPLE: 'local', OMNITRON_STACK: 'web' }, bootstrap: '/opt/omnitron/artifacts/sample/api/verified-b/dist/b.js' } });
  const back = resolveManagedHandoff({ ...pair, target: pair.source, source: pair.target,
    statics: { source: review.slots.b.tree, target: review.slots.a.tree } }, review, config);
  expect(back.apps[0]).toMatchObject({ operations: { http: ['read.a'] }, entry: { name: 'sample/deployed/api',
    bootstrap: '/opt/omnitron/artifacts/sample/api/verified-a/dist/a.js' } });
  expect(config.apps[0]!.name).toBe('api');
});

it('requires continuity on the same listener of both releases before opening either slot', () => {
  const { config, pair, review } = fixture();
  const { a, b } = review.slots;
  const reverse = { ...pair, source: pair.target, target: pair.source, statics: { source: b.tree, target: a.tree } };
  const prior = a.apps[0]!, next = b.apps[0]!;
  const submit = 'continuity.orders.submit.v1', receipt = 'continuity.orders.receipt.v1';
  next.operations = { http: ['read.b', submit, receipt] };
  for (const request of [pair, reverse]) {
    for (const operations of [
      { http: ['read.a'] },
      { http: [submit], worker: [receipt] },
      { http: [submit, 'continuity.orders.receipt.v2'] },
    ]) {
      prior.operations = operations;
      expect(() => resolveManagedHandoff(request, review, config)).toThrow(/operation coverage/);
    }
    prior.operations = { http: [receipt, submit, 'read.a'] };
    expect(resolveManagedHandoff(request, review, config).apps[0]?.operations)
      .toEqual(request === pair ? next.operations : prior.operations);
  }
});

it('rejects ambiguous operation lists on the other side before creating a handoff', () => {
  const { config, pair, review } = fixture();
  for (const operations of [['continuity.'], ['continuity..'], ['status', 'status'], [], Array<string>(1)]) {
    review.slots.a.apps[0]!.operations = { http: operations };
    expect(() => resolveManagedHandoff(pair, review, config)).toThrow(/operation/);
  }
});

it('refuses moving protected operations between apps before acquiring admission or touching the host', async () => {
  const { config, pair, review } = fixture();
  const operation = 'continuity.orders.submit.v1';
  config.apps.push({ ...config.apps[0]!, name: 'other' });
  for (const slot of ['a', 'b'] as const) {
    const side = review.slots[slot];
    const first = side.apps[0]!;
    const required = { http: [operation] };
    const ordinary = { http: ['status'] };
    side.apps = [{ ...first, operations: slot === 'a' ? required : ordinary },
      { ...first, name: 'other', operations: slot === 'a' ? ordinary : required }];
  }
  const admit = vi.fn();
  const host = { config, admit } as unknown as Parameters<typeof managedReleaseHandoff>[3];
  await expect(managedReleaseHandoff(pair, undefined, review, host)).rejects.toThrow(/operation coverage/);
  expect(admit).not.toHaveBeenCalled();
});

it('requires a local source check on the enrolled route before resolving any installation', async () => {
  const { config, pair, review } = fixture();
  review.initial = { route: pair.route, expiresAt: Date.now() + 30_000,
    operationId: '7416bd63-b8be-48b9-aaaf-18d99616a872',
    source: { project: pair.project, stack: 'deployed', revision: 1, phase: 'running',
      apps: [{ name: 'sample/deployed/api', generation: 'active' }] } };
  const admit = vi.fn();
  const host = { config, admit } as unknown as Parameters<typeof managedReleaseHandoff>[3];
  await expect(managedReleaseHandoff(pair, undefined, review, host)).rejects.toThrow('Missing initial source approval');
  expect(admit).not.toHaveBeenCalled();
});

it('requires the full reviewed pair even when only one slot is being opened', () => {
  const { config, pair, review } = fixture();
  for (const request of [{ ...pair, nodeId: 'foreign' }, { ...pair, statics: { source: 'f'.repeat(64), target: review.slots.b.tree } },
    { ...pair, source: { ...pair.source, prepared: '0'.repeat(64) } }, { ...pair, target: { ...pair.target, release: 'other' } }])
    expect(() => resolveManagedHandoff(request, review, config)).toThrow(/pair/);
  for (const file of ['../app.js', '/app.js', 'dist/../../app.js', 'arbitrary.ts', 'dist\\app.js']) {
    review.slots.a.apps[0]!.file = file;
    expect(() => resolveManagedHandoff(pair, review, config)).toThrow(/installation/);
  }
  review.slots.a.apps[0]!.file = 'dist/a.js';
  review.slots.a.apps[0]!.directory = 'verified-b';
  expect(() => resolveManagedHandoff(pair, review, config)).toThrow(/reuse/);
});

it('only selects an independent request-only installation with a pinned former generation', () => {
  const { config, pair: request, review: policy } = fixture();
  const { a, b } = policy.slots;
  policy.initial = {
    operationId: '7416bd63-b8be-48b9-aaaf-18d99616a872', expiresAt: 1000, route: request.route,
    listeners: [{ app: 'sample/deployed/api', process: 'http', pid: 23, transport: 'http', port: 4200, host: '127.0.0.1' }],
    source: { project: 'sample', stack: 'deployed', revision: 3, phase: 'running',
      apps: [{ name: 'sample/deployed/api', generation: 'active' }] },
  };
  const generation = { slot: 'a' as const, build: a.build, manifestSha256: a.identity.manifestSha256, tree: a.tree,
    owner: policy.owner, inventory: policy.inventory, listeners: { api: 'active' } };
  const binding = { policy, request, generation };
  const open = () => requestInstallations(binding, config);
  expect(open).toThrow(/own reviewed installation/);
  const item = b.apps[0]!;
  item.requestOnly = { file: 'dist/requests.js', directory: 'sealed-requests', adapterSha256: 'd'.repeat(64),
    profile: { portOffset: 10000, processes: [{ name: 'http', module: './api.js', instances: 1, provides: [], tasks: [] }] } };
  a.apps[0]!.operations = { http: ['catalog.read', 'orders.submit'] };
  item.operations = { http: ['catalog.read'] };
  expect(open).toThrow(/operation coverage/);
  item.operations = { http: ['orders.submit', 'catalog.read'] };
  const first = open();
  const proof = managedInstallationDigest(b);
  expect(installationDigest(b.identity, [{ app: 'api', directory: item.directory, requestDirectory: 'sealed-requests' }]))
    .toBe(proof);
  expect(installationDigest(a.identity, [{ app: 'api', directory: item.directory, requestDirectory: 'sealed-requests' }]))
    .not.toBe(proof);
  expect(() => managedInstallationDigest(a)).toThrow(/paired/);
  expect(first.apps[0]!.candidate.entry).toMatchObject({ name: 'sample/requests/api',
    bootstrap: '/opt/omnitron/artifacts/sample/api/sealed-requests/dist/requests.js' });
  expect(first.apps[0]!.candidate.operations).toEqual(item.operations);
  const receipt = { digest: '5'.repeat(64), plan: { project: 'sample', stack: 'requests', phase: 'running' as const,
    revision: 7, apps: [{ name: 'sample/requests/api', generation: 'passive' }] }, listeners: [] };
  expect(initialRoute(binding, receipt).listeners).toEqual({ api: 'passive' });
  receipt.plan.apps[0]!.generation = 'active';
  expect(() => initialRoute(binding, receipt)).toThrow(/membership/);
  item.requestOnly.directory = a.apps[0]!.directory;
  expect(managedInstallationDigest(b)).not.toBe(proof);
  expect(open).toThrow(/own reviewed installation/);
  item.requestOnly.directory = b.apps[0]!.directory;
  expect(open).toThrow(/installation/);
  item.requestOnly.directory = 'sealed-requests';
  item.requestOnly.profile.portOffset = 1;
  expect(open).toThrow(/own reviewed installation/);
  item.requestOnly.profile.portOffset = 10000;
  policy.initial.source.apps[0]!.generation = 'replaced';
  expect(open).toThrow(/allocation/);
});

function observation(phase: 'standby' | 'running') {
  const { config, pair, review } = fixture();
  const resolved = resolveManagedHandoff(pair, review, config);
  const { entry, artifactSha256 } = resolved.apps[0]!;
  const handle = new AppHandle(entry, 'bootstrap');
  handle.status = 'online';
  const http = { host: '127.0.0.1', port: 14200 };
  handle.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http } }];
  const { name, generation } = handle;
  const plan = { project: 'sample', stack: 'deployed-b', phase, revision: 1, apps: [{ name, generation }] };
  let pid = 23;
  const admit = vi.fn(async () => {});
  const witness = managedWitness(pair, review, {
    cwd: '/runtime', config, admit, store: { kvGetSync: vi.fn(), kvUpdateSync: vi.fn() },
    execution: {
      getExecutionCapabilities: () => OWNER_CAPABILITIES, getHandle: () => handle, inspectStackExecution: async () => plan,
      getApp: () => ({ name, generation, pid, mode: 'bootstrap', status: 'online', instances: 1, cpu: 0, memory: 0,
        uptime: 1, port: null, critical: false, restarts: 0, processes: [{ name: 'http', pid, type: 'server', status: 'online',
          instances: 1, declaredInstances: 1, uptime: 1, cpu: 0, memory: 0, restarts: 0 }],
        release: { state: 'confirmed', basis: 'verified-launch', launchId: generation, observedAt: new Date().toISOString(),
          artifactSha256, releaseId: pair.target.release, manifestSha256: pair.target.manifestSha256 } }),
      startInstalledStandby: vi.fn(), retireInstalledPredecessor: vi.fn(),
    },
  });
  const next = { id: '1'.repeat(64), generation: { ...resolved.gateway, listeners: { api: generation } } };
  return { witness, next, http, plan, admit, rotate: () => { pid++; } };
}

it('rejects a changed process or swapped port while observing the registered service', async () => {
  const { witness, next, http, rotate } = observation('standby');
  await witness(next, 'standby');
  http.port = 14201;
  await expect(witness(next, 'standby')).rejects.toThrow(/different application/);
  http.port = 14200;
  const { verifySelectedSockets } = await import('../../src/infrastructure/gateway-listeners.js');
  vi.mocked(verifySelectedSockets).mockImplementationOnce(async (_scope, _roles, _binding, _slot, confirm) => {
    rotate();
    await confirm();
  });
  await expect(witness(next, 'standby')).rejects.toThrow(/changed/);
  await expect(witness(next, 'return')).rejects.toThrow(/scope/);
});

it.each(['stable', 'revision', 'admission'])('rechecks the owner after a successful return probe (%s)', async change => {
  const { witness, next, plan, admit } = observation('running');
  const probe = vi.fn<ReturnType<typeof gatewayProbe>>(async (_app, _process, challenge) => {
    if (change === 'revision') plan.revision++;
    if (change === 'admission') admit.mockRejectedValueOnce(Error('Admission revoked'));
    return { challenge, pid: 23, manifestSha256: next.generation.manifestSha256, ready: ['read.b'] };
  });
  vi.mocked(gatewayProbe).mockReturnValueOnce(probe);
  const result = witness(next, 'return');
  if (change === 'stable') await result;
  else await expect(result).rejects.toThrow(change === 'revision' ? /Gateway changed/ : /revoked/);
  expect(probe).toHaveBeenCalledTimes(1);
});
