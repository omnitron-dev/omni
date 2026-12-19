import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ControllerHandoff, ProcessManager } from '@omnitron-dev/titan-pm';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { ExecutionClient } from '../../src/daemon/execution-client.js';
import { OWNER_CAPABILITIES, REQUIRED_OWNER_CAPABILITIES } from '../../src/daemon/execution-capabilities.js';
import { EXECUTION_MUTATIONS, ExecutionHostService } from '../../src/daemon/execution-host.js';
import { ExecutionJournal } from '../../src/daemon/execution-journal.js';
import { recoveryState } from '../../src/daemon/recovery-state.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import type { StandbyPermit } from '../../src/orchestrator/standby-topology.js';

const entry = { name: 'sample/deployed-b/api', bootstrap: 'dist/bootstrap.js', releaseRoot: '/fixture',
  env: { OMNITRON_STACK: 'production' } };
const config = defineEcosystem({ apps: [entry] });
const permit: StandbyPermit = {
  source: 'sample/deployed/api', generation: randomUUID(), sourceManifest: 'a'.repeat(64),
  installed: { releaseId: 'next', artifactSha256: 'b'.repeat(64), entrySha256: 'c'.repeat(64),
    manifestSha256: 'd'.repeat(64), treeSha256: 'e'.repeat(64) },
  expiresAt: Number.MAX_SAFE_INTEGER, portOffset: 1000,
  processes: [{ name: 'http', module: './http.js', instances: 1, sideEffects: 'deferred', provides: [],
    tasks: [{ label: 'refresh', order: 'scheduler' }] }],
};
const stop = { operationId: randomUUID(), plan: { project: 'sample', stack: 'deployed', phase: 'running' as const,
  revision: 8, apps: [{ name: permit.source, generation: permit.generation }] } };
const next = { project: 'sample', stack: 'deployed-b', phase: 'running' as const, revision: 0,
  apps: [{ name: entry.name, generation: randomUUID() }] };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

// Substitute the process launch and retirement only. Exercise the actual
// private Netron service, controller grant, replay fence and inventory view.
async function fixture(replaced = false) {
  const logger = createNullLogger();
  const dir = await mkdtemp(join(tmpdir(), 'owner-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = new DaemonStateStore(logger, join(dir, 'state.db'));
  cleanup.push(() => db.dispose());
  const pm = new ProcessManager(logger, { livenessSweepIntervalMs: 0 });
  cleanup.push(() => pm.shutdown());
  const owner = new OrchestratorService(logger, pm, new StateStore(db), dir, { reapForeignOrphans: false });
  const handles = new Map<string, AppHandle>();
  Object.assign(owner, { handles });
  const app = new AppHandle(entry, 'bootstrap');
  app.status = 'online';
  app.pid = process.pid;
  app.topologyProcesses = [{ name: 'http', module: './http.js',
    transports: { http: { port: 8000 }, websocket: { port: 8001 } } }];
  // A native handle cannot cross the wire. This cycle would reject serialization.
  Object.assign(app, { native: app });
  const start = vi.spyOn(owner, 'startInstalledStandby').mockImplementation(async () => {
    handles.set(app.name, app);
    return replaced ? new AppHandle(entry, 'bootstrap') : app;
  });
  const result = { fingerprint: 'd'.repeat(64), processes: 1 };
  const retire = vi.spyOn(owner, 'retireInstalledPredecessor').mockResolvedValue(result);
  const identity = { id: randomUUID(), pid: process.pid, startedAt: new Date().toISOString() };
  const journal = new ExecutionJournal(join(dir, 'controller.json'));
  const fence = new ControllerHandoff(identity, { ownerId: identity.id, controllerId: 'first', epoch: 1 },
    grant => journal.write({ protocol: 1, owner: identity, grant }));
  const host = new ExecutionHostService(owner, fence, journal);
  const socket = join(dir, 'owner.sock');
  const server = new Netron(logger);
  server.registerTransportServer('unix', { name: 'owner', options: { path: socket, mode: 0o600 } });
  server.configureAuth(new AuthenticationManager(logger, {
    authenticate: async () => { throw Error('Local socket required'); },
    validateToken: async () => { throw Error('No bearer token'); }, tokenCache: { enabled: false },
  }), new AuthorizationManager(logger));
  server.setTransportAuthContext('unix', { userId: 'local', roles: ['execution-controller'], permissions: [] });
  await server.peer.exposeService(host);
  await server.start();
  cleanup.push(() => server.stop());
  const client = new ExecutionClient(socket, logger);
  cleanup.push(() => client.close());
  await client.connect();
  const grant = await client.acquire();
  return { app, host, grant, start, retire, result, control: client.orchestrator };
}

it('stages and retires through private owner mutations and never exports direct process activation', async () => {
  const { app, grant, host, start, retire, result, control } = await fixture();
  expect(EXECUTION_MUTATIONS).not.toContain('activateInstalledStandby');
  expect(Reflect.get(control, 'activateInstalledStandby')).toBeUndefined();
  const view = await control.startInstalledStandby(entry, config, permit);
  expect(view).toMatchObject({ name: entry.name, generation: app.generation, status: 'online' });
  expect(view.topologyProcesses).toEqual([{ name: 'http', transports: app.topologyProcesses![0]!.transports }]);
  expect(view).not.toHaveProperty('native');
  expect(start).toHaveBeenCalledWith(entry, config, permit);
  const candidate = { ...next, apps: [{ name: view.name, generation: view.generation }] };
  await expect(control.retireInstalledPredecessor(stop, candidate)).resolves.toEqual(result);
  expect(retire).toHaveBeenCalledWith(stop, candidate);
  const replay = await host.mutate({ grant, sequence: 2, method: 'retireInstalledPredecessor', args: [stop, candidate],
    appLogTails: 'on-demand' });
  expect(replay.value).toEqual(result);
  expect(retire).toHaveBeenCalledTimes(1);
});

it('rejects an online replacement instead of returning a different generation', async () => {
  const { control } = await fixture(true);
  await expect(control.startInstalledStandby(entry, config, permit)).rejects.toThrow('observed generation');
});

it('prevents the previous controller from retiring or staging after a grant transfer', async () => {
  const { host, grant, control, start, retire } = await fixture();
  const { ticket, snapshot } = await host.prepare({ grant, candidateId: randomUUID(), appLogTails: 'on-demand' });
  await host.commit({ ticket, inventoryDigest: snapshot.inventoryDigest });
  await expect(control.retireInstalledPredecessor(stop, next)).rejects.toThrow('no longer owns');
  await expect(control.startInstalledStandby(entry, config, permit)).rejects.toThrow('no longer owns');
  expect(start).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
});

it('refuses an incomplete retirement acknowledgment', async () => {
  const { control, retire } = await fixture();
  retire.mockResolvedValue({ processes: 1, fingerprint: '' });
  await expect(control.retireInstalledPredecessor(stop, next)).rejects.toThrow('Invalid standby retirement receipt');
});

it.each([undefined, { stackControl: 1 }, { ...OWNER_CAPABILITIES, installedStandby: 1 },
  { ...OWNER_CAPABILITIES, installedStandby: 3 },
  { ...OWNER_CAPABILITIES, installedStackStart: 2 }, { ...OWNER_CAPABILITIES, stoppedStackReconciliation: 2 }])(
  'refuses unsupported overlap before invalidation or RPC without raising global requirements', async capabilities => {
    expect(REQUIRED_OWNER_CAPABILITIES).toEqual({ stackControl: 1 });
    const client = new ExecutionClient('/unused', createNullLogger());
    const remote = { mutate: vi.fn() };
    Object.assign(client, { remote, inventory: { capabilities }, observedAt: performance.now() });
    const token = recoveryState.token();
    await expect(client.orchestrator.startInstalledStandby(entry, config, permit)).rejects.toThrow('required capabilities');
    await expect(client.orchestrator.retireInstalledPredecessor(stop, next)).rejects.toThrow('required capabilities');
    expect(remote.mutate).not.toHaveBeenCalled();
    expect(recoveryState.token()).toBe(token);
  },
);
