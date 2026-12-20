import { describe, expect, it, vi } from 'vitest';
import type { ManagedHandoff, SlotReview } from '../../src/config/managed-handoff.js';
import { gatewaySelection, type GatewayWitness } from '../../src/infrastructure/gateway-handoff.js';
import { verifySelectedSockets } from '../../src/infrastructure/gateway-listeners.js';
import { inventory } from '../../src/infrastructure/installed-handoff.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { adoptInitialRoute, incumbentRoute, reviewInitialRoute, type InitialRouteHost } from '../../src/project/initial-route.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { readInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { readBootstrapMetadata } from '../../src/project/bootstrap-metadata.js';
import { requestSocketBindings } from '../../src/project/initial-listener-installation.js';
import type { StackExecutionPlan } from '../../src/shared/dto/stack-execution.js';

vi.mock(import('../../src/infrastructure/gateway-listeners.js'), async original => ({
  ...await original(), verifySelectedSockets: vi.fn(async (_scope, _roles, _binding, _slot, confirm) => { await confirm(); }),
}));

const scope = { project: 'sample', stack: 'web' };
vi.mock(import('../../src/release/installed-origin.js'), async original => ({
  ...await original(), readInstalledReleaseReceipt: vi.fn(),
}));
vi.mock(import('../../src/release/runtime-provenance.js'), async original => ({
  ...await original(), releaseTreeDigest: vi.fn(),
}));
vi.mock(import('../../src/project/bootstrap-metadata.js'), async original => ({
  ...await original(), readBootstrapMetadata: vi.fn(),
}));
const consumer = { releaseId: 'release-a', manifestSha256: 'a'.repeat(64), app: 'api' };
function fixture() {
  const name = 'sample/deployed/api';
  const handle = new AppHandle({ name, bootstrap: '/test/api.js' }, 'bootstrap');
  handle.status = 'online';
  const http = { host: '0.0.0.0', port: 4001 };
  const websocket = { host: '127.0.0.1', port: 4002 };
  handle.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http, websocket } }];
  const generation = handle.generation;
  const owner = { root: '/test', executable: '/test/runtime', commit: 'f'.repeat(40),
    execution: { mode: 'resident' as const, protocol: 1 as const, lifetime: 'first-boot', pid: 9, ownerId: 'first', epoch: 1 } };
  const source: StackExecutionPlan = { project: scope.project, stack: 'deployed', phase: 'running',
    revision: 9, apps: [{ name, generation }] };
  const other: StackExecutionPlan = { project: scope.project, stack: 'deployed-b', phase: 'running', revision: 0, apps: [] };
  const slot = (letter: 'a' | 'b'): SlotReview => ({
    identity: { release: 'release-' + letter, prepared: letter.repeat(64), manifestSha256: letter.repeat(64) },
    build: letter.repeat(16), tree: letter.repeat(64),
    apps: [{ name: 'api', directory: 'ordinary-' + letter, file: 'dist/app.js',
      operations: { http: ['status'] }, processes: [], artifactSha256: letter.repeat(64),
      ...(letter === 'b' && { requestOnly: { directory: 'passive', file: 'dist/passive.js', adapterSha256: 'd'.repeat(64),
        profile: { portOffset: 10000, processes: [] } } }) }],
  });
  const a = slot('a'), b = slot('b');
  const retained = 'c'.repeat(64);
  const selection = gatewaySelection(scope, { slot: 'a', tree: a.tree, build: a.build, owner: stackDefinitionFingerprint(owner),
    manifestSha256: a.identity.manifestSha256, inventory: retained, listeners: { ws: generation, api: generation } });
  const policy: ManagedHandoff = {
    protocol: 1, nodeId: 'node', slots: { a, b }, inventory: retained, owner: selection.generation.owner,
    sockets: { container: 'd'.repeat(64), volume: 'private', offset: 10000, ports: { api: 4001, ws: 4002 } },
    initial: { operationId: '8ec7d082-6963-4d26-9b02-e81d48ff0ee3', source: structuredClone(source),
      route: selection.id, expiresAt: Date.now() + 90_000,
      listeners: [{ app: name, process: 'http', pid: 32, transport: 'websocket', port: 4002, host: '127.0.0.1' },
        { app: name, process: 'http', pid: 32, transport: 'http', port: 4001, host: '0.0.0.0' }] },
  };
  const pid = { value: 32 };
  const adopt = vi.fn(async (_g: unknown, witness: GatewayWitness) => {
    await witness(selection, 'serving');
    return selection;
  });
  const confirm = vi.fn(async () => {});
  const host: InitialRouteHost = {
    gateway: { adopt, selected: async () => selection }, confirm,
    execution: {
      getExecutionCapabilities: () => ({ stackControl: 1, installedStackStart: 1,
        stoppedStackReconciliation: 1, applicationRuntimeResolution: 2, executionScopes: 1 }),
      getExecutionOwnerRuntime: async () => owner, getExecutionOwnerPid: () => 9,
      inspectStackExecution: async ({ stack }) => stack === 'deployed' ? source : other,
      getHandle: () => handle, getApp: () => ({
        name, generation, pid: 20, mode: 'bootstrap', status: 'online', instances: 1, cpu: 0, memory: 0, uptime: 1,
        port: null, critical: false, restarts: 0,
        processes: [{ name: 'http', pid: pid.value, type: 'server', status: 'online',
          instances: 1, declaredInstances: 1, uptime: 1, cpu: 0, memory: 0, restarts: 0 }],
        release: { state: 'confirmed', basis: 'verified-launch', launchId: generation, observedAt: new Date().toISOString(),
          artifactSha256: 'a'.repeat(64), releaseId: 'release-a', manifestSha256: 'a'.repeat(64), consumer,
          treeSha256: '3'.repeat(64) },
      }),
    },
  };
  return { host, selection, policy, pid, owner, confirm, source, other, adopt, http, handle };
}

describe('first gateway enrollment', () => {
  it.each([
    ['source', ['catalog.read', 'orders.submit'], ['catalog.read']],
    ['return', ['catalog.read'], ['catalog.read', 'orders.submit']],
    ['replacement', ['catalog.read', 'orders.submit'], ['catalog.read', 'orders.cancel']],
    ['duplicate', ['catalog.read', 'orders.submit'], ['catalog.read', 'catalog.read']],
    ['empty', [], []],
    ['malformed', ['catalog read'], ['catalog read']],
  ] as const)('refuses incomplete %s coverage before adopting any route', async (_, before, after) => {
    const { policy, host, adopt, confirm } = fixture();
    policy.slots.a.apps[0]!.operations = { http: before };
    policy.slots.b.apps[0]!.operations = { http: after };
    await expect(adoptInitialRoute(scope, policy, host, '0'.repeat(64))).rejects.toThrow(/operation coverage/);
    expect(adopt).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('requires the operation review on the actual pinned process in both releases', () => {
    const { policy, selection } = fixture();
    policy.slots.a.apps[0]!.operations = { http: ['catalog.read', 'orders.submit'] };
    const candidate = ['orders.submit', 'catalog.read'];
    policy.slots.b.apps[0]!.operations = { http: candidate };
    expect(incumbentRoute(scope, policy)).toEqual(selection);
    expect(candidate).toEqual(['orders.submit', 'catalog.read']);
    for (const slot of Object.values(policy.slots)) slot.apps[0]!.operations = { other: candidate };
    expect(() => incumbentRoute(scope, policy)).toThrow(/operation coverage/);
  });

  it('requires both the sealed entry and live owner for a snapshot that projects only HTTP', async () => {
    const { policy, host, handle, http } = fixture();
    const root = import.meta.dirname;
    const file = import.meta.filename;
    const relativeFile = 'initial-route.test.ts';
    handle.entry.releaseRoot = root;
    handle.entry.bootstrap = file;
    handle.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http } }];
    vi.mocked(readInstalledReleaseReceipt).mockResolvedValue({
      version: 2, root, treeSha256: '3'.repeat(64), installedFrameworkCommit: 'f'.repeat(40),
      artifactPayloadUnchanged: true, frameworkContentUnchanged: true,
      origin: { ...consumer, artifactSha256: 'a'.repeat(64), artifactBytes: 123, frameworkCommit: 'f'.repeat(40),
        runtimeOrigin: { projectCommit: 'c'.repeat(40), consumer, producerApp: 'api',
          entry: { mode: 'bootstrap', relativeFile } } },
    });
    const websocket = { host: '127.0.0.1', port: 4002, path: '/ws' };
    vi.mocked(readBootstrapMetadata).mockResolvedValue({
      definition: { name: 'api', version: '1', processes: [
        { name: 'http', module: './api.js', transports: { http, websocket } },
      ] },
      metadata: { version: 1, capturedAt: new Date().toISOString(), bootstrap: file, definition: {},
        source: { path: file, sha256: '5'.repeat(64) } },
    });
    const review = () => reviewInitialRoute(scope, policy, host);
    vi.mocked(releaseTreeDigest).mockResolvedValueOnce('8'.repeat(64)).mockResolvedValue('3'.repeat(64));
    await expect(review()).rejects.toThrow('not sealed');
    expect(readBootstrapMetadata).not.toHaveBeenCalled();
    expect((await review()).id).toBe(policy.initial!.route);
    expect(readBootstrapMetadata).toHaveBeenCalledTimes(1);
    expect(handle.topologyProcesses[0]!.transports?.websocket).toBeUndefined();
    websocket.port++;
    await expect(review()).rejects.toThrow('declarations differ');
  });

  it('requires exactly one independent PID for both transports in the request-only group', () => {
    const { policy } = fixture();
    const member = { app: 'sample/requests/api', process: 'http', pid: 77, operations: ['status'] };
    const receipt = { plan: policy.initial!.source, digest: '5'.repeat(64), listeners: [member] };
    const check = () => requestSocketBindings(policy, receipt);
    expect(check().map(pin => [pin.transport, pin.host, pin.port, pin.pid])).toEqual([
      ['websocket', '127.0.0.1', 14002, 77], ['http', '127.0.0.1', 14001, 77],
    ]);
    member.pid = 32;
    expect(check).toThrow('ambiguous');
    member.pid = 77;
    receipt.listeners.push(member);
    expect(check).toThrow('ambiguous');
    receipt.listeners.length = 0;
    expect(check).toThrow('ambiguous');
  });
  it('pins the old owner, binds HTTP and WS and only accepts the reviewed selection', async () => {
    const { host, policy, selection, adopt, source } = fixture();
    expect(incumbentRoute(scope, policy)).toEqual(selection);
    expect(() => inventory(host, source, 'a'.repeat(64))).toThrow('Unsafe installed listener');
    const review = await reviewInitialRoute(scope, policy, host);
    expect(adopt).not.toHaveBeenCalled();
    await expect(adoptInitialRoute(scope, policy, host, '0'.repeat(64))).rejects.toThrow('approval changed');
    expect(adopt).not.toHaveBeenCalled();
    expect(await adoptInitialRoute(scope, policy, host, review.digest)).toBe(selection.id);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(verifySelectedSockets).mock.lastCall?.[6]).toEqual(policy.initial!.listeners);
  });

  it.each([
    (f: ReturnType<typeof fixture>) => { f.owner.execution.lifetime = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.pid.value++; },
    (f: ReturnType<typeof fixture>) => { f.source.revision++; },
    (f: ReturnType<typeof fixture>) => { f.other.revision++; },
    (f: ReturnType<typeof fixture>) => { f.http.port++; },
    (f: ReturnType<typeof fixture>) => { f.policy.initial!.expiresAt = Date.now(); },
    (f: ReturnType<typeof fixture>) => { f.policy.slots.a.apps[0]!.artifactSha256 = '3'.repeat(64); },
    (f: ReturnType<typeof fixture>) => { f.policy.sockets.ports['ws'] = 4400; },
    (f: ReturnType<typeof fixture>) => { f.policy.initial!.route = '2'.repeat(64); },
    (f: ReturnType<typeof fixture>) => { f.policy.initial!.listeners![0]!.transport = 'http'; },
    (f: ReturnType<typeof fixture>) => { f.confirm.mockRejectedValue(Error('rollback revoked')); },
  ])('rejects drift before changing the route case %#', async change => {
    const f = fixture();
    const review = await reviewInitialRoute(scope, f.policy, f.host);
    change(f);
    await expect(adoptInitialRoute(scope, f.policy, f.host, review.digest)).rejects.toThrow();
    expect(f.adopt).not.toHaveBeenCalled();
  });

  it('rechecks the owner again inside the publication lock', async () => {
    const f = fixture();
    const review = await reviewInitialRoute(scope, f.policy, f.host);
    f.adopt.mockImplementationOnce(async (_g, witness) => {
      f.pid.value++;
      await witness(f.selection, 'serving');
      return f.selection;
    });
    await expect(adoptInitialRoute(scope, f.policy, f.host, review.digest)).rejects.toThrow('resident process');
  });
});
