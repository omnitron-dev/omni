import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const checkoutHome = vi.hoisted(async () => {
  const fs = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path');
  return fs.mkdtemp(path.join(os.tmpdir(), 'checkout-finalization-'));
});
vi.mock('../../src/config/defaults.js', async original => ({ ...await original<typeof import('../../src/config/defaults.js')>(),
  OMNITRON_HOME: await checkoutHome }));
afterAll(async () => fs.rm(await checkoutHome, { recursive: true, force: true }));
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { ProjectRegistry } from '../../src/project/registry.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import { ProjectService } from '../../src/services/project.service.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HostIngressService } from '../../src/infrastructure/host-ingress.service.js';
import { checkIngressConflicts, normalizeIngressApplication, normalizeIngressSettings, renderHostIngress } from '../../src/infrastructure/host-ingress-config.js';
import { DockerHostIngressRuntime, HOST_INGRESS_CONTAINER } from '../../src/infrastructure/host-ingress-runtime.js';
import { inspectStackContainerOwnership } from '../../src/infrastructure/container-runtime.js';
import { existingContainerProbes, reviewExistingContainers } from '../../src/infrastructure/existing-containers.js';
import type { HostIngressApply, HostIngressRuntime, HostIngressSettings, HostIngressTakeover, HostIngressTakeoverSnapshot } from '../../src/infrastructure/host-ingress-types.js';
import type { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';

let root: string, certs: string, settings: HostIngressSettings, runtime: FakeRuntime, service: HostIngressService;
let serial: Promise<unknown> = Promise.resolve();
const lock: typeof withKernelFileLock = async (_file, body) => { const next = serial.then(body, body); serial = next.catch(() => {}); return next; };
class FakeRuntime implements HostIngressRuntime {
  active: string | null = null;
  failure: 'validate' | 'activate' | 'acknowledge' | null = null;
  persistent = false;
  removed = 0;
  activations = 0;
  events: string[] = [];
  legacyRunning = true;
  legacyRestart = 'unless-stopped';
  legacyFailure: 'inspect' | 'stop' | 'restore' | null = null;
  constructor(readonly directory: string) {}
  async inspectTakeover(_settings: HostIngressSettings, descriptor: HostIngressTakeover): Promise<HostIngressTakeoverSnapshot> {
    this.events.push('inspect-legacy');
    if (this.legacyFailure === 'inspect' || !this.legacyRunning) throw new Error('legacy inspection failed');
    return { descriptor, restartPolicy: { name: 'unless-stopped', maximumRetryCount: 0 }, image: 'legacy-openresty', wasRunning: true };
  }
  async quiesceTakeover() { this.events.push('stop-legacy'); this.legacyRestart = 'no'; if (this.legacyFailure === 'stop') throw new Error('legacy stop failed'); this.legacyRunning = false; }
  async restoreTakeover() { this.events.push('restore-legacy'); if (this.legacyFailure === 'restore') throw new Error('legacy restore failed'); this.legacyRestart = 'unless-stopped'; this.legacyRunning = true; }
  async verifyRetiredTakeover() { if (this.legacyRunning || this.legacyRestart !== 'no') throw new Error('legacy not retired'); }
  async inspect() { return { exists: this.active !== null, running: this.active !== null, id: 'e'.repeat(64) }; }
  fail(at: string) { if (this.failure === at) { if (!this.persistent) this.failure = null; throw new Error(`injected ${at} failure`); } }
  async validate() { this.events.push('validate'); this.fail('validate'); }
  async activate() { this.activations++; this.fail('activate'); this.active = path.basename(await fs.readlink(path.join(this.directory, 'current'))); }
  async acknowledge(_settings: HostIngressSettings, generation: string) { this.fail('acknowledge'); if (this.active !== generation) throw new Error('wrong observed generation'); }
  async observed() { return this.active; }
  async remove() { this.removed++; this.active = null; }
}
function app(name = 'a', port = 4611): HostIngressApply {
  return { expectedGeneration: null, owner: { project: `project-${name}`, stack: 'production', app: 'api' }, reservedPorts: [port, port + 1], routes: [{ domains: [`${name}.example.test`], tls: { certificate: 'certificate.pem', privateKey: 'key.pem' }, locations: [{ path: '/netron', deny: 404 }, { path: '/api/site/', upstream: { host: '127.0.0.1', port }, stripPrefix: true }, { path: '/', upstream: { host: '127.0.0.1', port }, stripPrefix: false }] }] };
}
function takeover(): HostIngressTakeover {
  return { containerId: 'c'.repeat(64), containerName: 'legacy-origin', expectedLabels: { 'omnitron.managed': 'true', 'omnitron.project': 'project-a', 'omnitron.stack': 'production' }, probe: { domain: 'a.example.test', path: '/', status: 200, certificateSha256: 'd'.repeat(64) } };
}
beforeEach(async () => {
  serial = Promise.resolve(); root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-ingress-test-')); certs = path.join(root, 'source'); await fs.mkdir(certs);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certs, 'key.pem'), '-out', path.join(certs, 'certificate.pem'), '-days', '1', '-subj', '/CN=ignored.example.test', '-addext', 'subjectAltName=DNS:a.example.test,DNS:b.example.test,DNS:*.wild.example.test'], { stdio: 'ignore' });
  settings = normalizeIngressSettings({ image: `openresty/openresty@sha256:${'a'.repeat(64)}`, httpPort: 18080, httpsPort: 18443, controlPort: 18280, certificateRoot: certs, proxyPolicy: { mode: 'direct', trustedCidrs: [] } });
  runtime = new FakeRuntime(path.join(root, 'state')); service = new HostIngressService(path.join(root, 'state'), runtime, lock); await service.configure(settings);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('host ingress ownership and publication', () => {
  it('preflights TLS, domains and all ports without snapshots, publication or claiming reservations', async () => {
    const result = await service.check(app()); expect(result).toMatchObject({ valid: true, generation: null, nativeConfigValidated: false, reservedPorts: [4611, 4612] });
    expect((await service.status()).generation).toBe(null); expect(runtime.active).toBe(null);
    await expect(fs.stat(path.join(service.root, 'certificates'))).rejects.toMatchObject({ code: 'ENOENT' });
    const first = await service.apply(app()); const other = app('b', 4710); other.reservedPorts.push(4612);
    await expect(service.check({ ...other, expectedGeneration: first.generation })).rejects.toThrow('TCP port 4612');
    expect((await service.status()).generation).toBe(first.generation);
  });
  it('retains two tenants, reserves all service ports, and removes only the exact owner', async () => {
    const first = await service.apply(app()); const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    expect((await service.status()).applications).toHaveLength(2);
    const wrong = app('b', 4810); wrong.reservedPorts.push(4612);
    await expect(service.apply({ ...wrong, expectedGeneration: second.generation })).rejects.toThrow('TCP port 4612');
    const removed = await service.remove({ owner: app().owner, expectedGeneration: second.generation });
    expect((await service.status()).applications.map((a) => a.owner)).toEqual([app('b').owner]); expect(removed.observedGeneration).toBe(removed.generation);
  });
  it('requires CAS even for same owner, and identical content has one generation', async () => {
    const first = await service.apply(app()); await expect(service.apply(app())).rejects.toThrow('generation conflict');
    const activations = runtime.activations;
    const repeat = await service.apply({ ...app(), expectedGeneration: first.generation }); expect(runtime.activations).toBe(activations); expect(repeat.changed).toBe(false); expect(repeat.generation).toBe(first.generation);
    const results = await Promise.allSettled(['a', 'b'].map((name, i) => service.apply({ ...app(name, 4810 + i * 10), expectedGeneration: first.generation })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1); expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });
  it('rejects duplicate normalized domain across owners without changing the active generation', async () => {
    const first = await service.apply(app()); const other = app('b', 4710); other.routes[0]!.domains = ['A.Example.Test.'];
    await expect(service.apply({ ...other, expectedGeneration: first.generation })).rejects.toThrow('Domain a.example.test'); expect(runtime.active).toBe(first.generation);
  });
  it.each(['validate', 'activate', 'acknowledge'] as const)('restores the previous two-tenant configuration when %s fails', async (failure) => {
    const first = await service.apply(app()); const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    runtime.failure = failure;
    await expect(service.apply({ ...app('a', 4810), expectedGeneration: second.generation })).rejects.toThrow('failure');
    const state = await service.status(); expect(state.generation).toBe(second.generation); expect(state.observedGeneration).toBe(second.generation); expect(state.applications).toHaveLength(2); expect(state.recoveryPending).toBe(false);
  });
  it('keeps a recovery journal after rollback failure, and a new service recovers it', async () => {
    const first = await service.apply(app()); runtime.failure = 'activate'; runtime.persistent = true;
    await expect(service.apply({ ...app('a', 4810), expectedGeneration: first.generation })).rejects.toThrow('rollback needs recovery');
    expect((await service.status()).recoveryPending).toBe(true); runtime.failure = null;
    const restarted = new HostIngressService(service.root, runtime, lock); const state = await restarted.recover();
    expect(state.generation).toBe(first.generation); expect(state.observedGeneration).toBe(first.generation); expect(state.recoveryPending).toBe(false);
  });
  it('undoes an initial failed publication instead of reporting an active generation', async () => {
    runtime.failure = 'acknowledge'; await expect(service.apply(app())).rejects.toThrow('previous generation restored');
    expect((await service.status()).generation).toBe(null); expect(runtime.active).toBe(null); expect(runtime.removed).toBe(1);
  });
  it('recovers both crash windows using durable journal state, not process memory', async () => {
    const first = await service.apply(app()); const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    const journal = { version: 1, previous: first.generation, candidate: second.generation, phase: 'prepared', settingsHash: createHash('sha256').update(JSON.stringify(settings)).digest('hex') };
    await fs.writeFile(path.join(service.root, 'pending.json'), JSON.stringify(journal));
    expect((await service.recover()).generation).toBe(first.generation);
    await fs.unlink(path.join(service.root, 'current')); await fs.symlink(`generations/${second.generation}`, path.join(service.root, 'current'));
    await fs.writeFile(path.join(service.root, 'pending.json'), JSON.stringify({ ...journal, phase: 'acknowledged' }));
    expect((await service.recover()).generation).toBe(second.generation); expect(runtime.active).toBe(second.generation);
  });
  it('reuses other tenants TLS snapshots without touching their external key files', async () => {
    const first = await service.apply(app()); await fs.rename(path.join(certs, 'certificate.pem'), path.join(certs, 'b.pem')); await fs.rename(path.join(certs, 'key.pem'), path.join(certs, 'b.key'));
    const second = app('b', 4710); second.routes[0]!.tls = { certificate: 'b.pem', privateKey: 'b.key' };
    await service.apply({ ...second, expectedGeneration: first.generation }); expect((await service.status()).applications).toHaveLength(2);
  });
  it('checks SAN rather than CN, rejects key mismatch, and rejects certificate path escape', async () => {
    const request = app(); request.routes[0]!.domains = ['ignored.example.test']; await expect(service.apply(request)).rejects.toThrow('SAN');
    execFileSync('openssl', ['genrsa', '-out', path.join(certs, 'wrong.key'), '2048'], { stdio: 'ignore' });
    const mismatch = app(); mismatch.routes[0]!.tls.privateKey = 'wrong.key'; await expect(service.apply(mismatch)).rejects.toThrow('do not match');
    await fs.copyFile(path.join(certs, 'certificate.pem'), path.join(root, 'outside.pem')); await fs.symlink(path.join(root, 'outside.pem'), path.join(certs, 'escape.pem'));
    const escape = app(); escape.routes[0]!.tls.certificate = 'escape.pem'; await expect(service.apply(escape)).rejects.toThrow('escapes');
    const wildcard = app(); wildcard.routes[0]!.domains = ['one.wild.example.test']; expect((await service.apply(wildcard)).changed).toBe(true);
  });
  it('rejects corrupted TLS snapshots on status, idempotence and subsequent publication', async () => {
    const first = await service.apply(app()); const state = await service.status();
    const object = state.applications[0]!.routes[0]!.certificateObject;
    await fs.appendFile(path.join(service.root, 'certificates', object, 'certificate.pem'), '\n');
    await expect(service.status()).rejects.toThrow('TLS snapshot content hash mismatch');
    await expect(service.apply({ ...app(), expectedGeneration: first.generation })).rejects.toThrow('TLS snapshot content hash mismatch');
    await expect(service.apply({ ...app('b', 4710), expectedGeneration: first.generation })).rejects.toThrow('TLS snapshot content hash mismatch');
    expect(runtime.active).toBe(first.generation);
  });

  it('fails closed on modified generation configuration, invalid symlink, and host setting drift', async () => {
    const first = await service.apply(app()); await fs.appendFile(path.join(service.root, 'generations', first.generation, 'nginx.conf'), '# changed');
    await expect(service.status()).rejects.toThrow('content mismatch'); await fs.unlink(path.join(service.root, 'current')); await fs.symlink('/tmp', path.join(service.root, 'current')); await expect(service.status()).rejects.toThrow('current pointer');
    await expect(service.configure({ ...settings, controlPort: 18281 })).rejects.toThrow('immutable');
  });
});

describe('prepared revisions and immutable owner restoration', () => {
  it('holds one tenant in maintenance and restores its exact routes without changing its neighbour', async () => {
    const first = await service.apply(app());
    const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    const before = await service.status();
    const request = app();
    request.expectedGeneration = second.generation;
    request.routes[0]!.locations = [{ path: '/', deny: 503 }];
    const planned = await service.validate(request);
    expect((await service.status()).generation).toBe(second.generation);
    const held = await service.apply({ ...request, preparedOwnerRevision: planned.ownerRevision });
    const during = await service.status();
    expect(during.applications[0]!.routes[0]!.locations).toEqual([{ path: '/', deny: 503 }]);
    expect(during.applications[0]!.reservedPorts).toEqual(before.applications[0]!.reservedPorts);
    expect(during.applications[1]).toEqual(before.applications[1]);
    await expect(service.restoreOwner({ owner: request.owner, fromGeneration: second.generation,
      expectedGeneration: second.generation, expectedOwnerRevision: held.ownerRevision })).rejects.toThrow('generation conflict');
    const restored = await service.restoreOwner({ owner: request.owner, fromGeneration: second.generation,
      expectedGeneration: held.generation, expectedOwnerRevision: held.ownerRevision });
    expect((await service.status()).applications).toEqual(before.applications);
    expect(restored.ownerRevision).toBe(first.ownerRevision);
    expect(restored.observedGeneration).toBe(restored.generation);
  });
  it('validates natively without activation, then binds publication to its planned content', async () => {
    const request = app(); const planned = await service.validate(request);
    expect(planned.nativeConfigValidated).toBe(true); expect(runtime.events).toEqual(['validate']); expect(runtime.active).toBe(null); expect((await service.status()).generation).toBe(null);
    await expect(fs.stat(path.join(service.root, 'pending.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const changed = app('a', 4810); await expect(service.apply({ ...changed, preparedOwnerRevision: planned.ownerRevision })).rejects.toThrow('Prepared ingress owner revision changed');
    const applied = await service.apply({ ...request, preparedOwnerRevision: planned.ownerRevision });
    expect(applied.generation).toBe(planned.candidateGeneration); expect(applied.ownerRevision).toBe(planned.ownerRevision);
  });
  it('restores only one exact owner snapshot without rereading missing source TLS files', async () => {
    const first = await service.apply(app()); const original = (await service.status()).applications[0];
    const changed = await service.apply({ ...app('a', 4810), expectedGeneration: first.generation });
    const second = await service.apply({ ...app('b', 4710), expectedGeneration: changed.generation });
    await fs.rm(certs, { recursive: true });
    const restored = await service.restoreOwner({ owner: app().owner, fromGeneration: first.generation, expectedGeneration: second.generation, expectedOwnerRevision: changed.ownerRevision });
    const state = await service.status(); expect(state.applications[0]).toEqual(original); expect(state.applications[1]!.owner).toEqual(app('b').owner); expect(restored.ownerRevision).toBe(first.ownerRevision);
    await expect(service.restoreOwner({ owner: app().owner, fromGeneration: null, expectedGeneration: restored.generation, expectedOwnerRevision: changed.ownerRevision })).rejects.toThrow('owner revision conflict');
    await service.restoreOwner({ owner: app().owner, fromGeneration: null, expectedGeneration: restored.generation, expectedOwnerRevision: restored.ownerRevision });
    expect((await service.status()).applications.map((a) => a.owner)).toEqual([app('b').owner]);
  });
});

describe('explicit initial origin takeover and recovery', () => {
  it('validates/probes before stopping, retains the retired origin and rolls back the exact initial generation', async () => {
    const input = { ...app(), takeover: takeover() }; const preview = await service.validate(input);
    expect(runtime.events).toEqual(['validate', 'inspect-legacy']); expect(runtime.legacyRunning).toBe(true); expect(runtime.legacyRestart).toBe('unless-stopped');
    const receipt = await service.apply({ ...input, preparedOwnerRevision: preview.ownerRevision });
    expect(runtime.events.slice(2)).toEqual(['validate', 'inspect-legacy', 'stop-legacy']); expect(runtime.legacyRunning).toBe(false); expect(runtime.legacyRestart).toBe('no');
    expect((await service.status()).takeover?.outcome).toBe('committed'); expect(receipt.takeover?.containerId).toBe(takeover().containerId);
    await service.rollbackTakeover({ expectedGeneration: receipt.generation });
    expect(runtime.active).toBe(null); expect(runtime.legacyRunning).toBe(true); expect(runtime.legacyRestart).toBe('unless-stopped'); expect((await service.status()).takeover?.outcome).toBe('rolled-back');
    expect((await service.rollbackTakeover({ expectedGeneration: receipt.generation })).rolledBack).toBe(true);
  });
  it.each(['validate', 'inspect'] as const)('does not stop the legacy origin if %s fails', async (stage) => {
    if (stage === 'validate') runtime.failure = 'validate'; else runtime.legacyFailure = 'inspect';
    await expect(service.apply({ ...app(), takeover: takeover() })).rejects.toThrow(); expect(runtime.events).not.toContain('stop-legacy'); expect(runtime.legacyRunning).toBe(true); expect((await service.status()).recoveryPending).toBe(false);
  });
  it('restores original restart policy after a partially failed stop or failed new-generation acknowledgment', async () => {
    runtime.legacyFailure = 'stop'; await expect(service.apply({ ...app(), takeover: takeover() })).rejects.toThrow('previous generation restored');
    expect(runtime.legacyRunning).toBe(true); expect(runtime.legacyRestart).toBe('unless-stopped');
    runtime.legacyFailure = null; runtime.failure = 'acknowledge'; await expect(service.apply({ ...app(), takeover: takeover() })).rejects.toThrow('previous generation restored');
    expect(runtime.active).toBe(null); expect(runtime.legacyRunning).toBe(true); expect(runtime.legacyRestart).toBe('unless-stopped');
  });
  it('keeps a failed rollback journal and resumes it with a new service instance', async () => {
    runtime.failure = 'acknowledge'; runtime.legacyFailure = 'restore';
    await expect(service.apply({ ...app(), takeover: takeover() })).rejects.toThrow('rollback needs recovery'); expect((await service.status()).recoveryPending).toBe(true);
    runtime.legacyFailure = null; const restarted = new HostIngressService(service.root, runtime, lock); const state = await restarted.recover();
    expect(state.generation).toBe(null); expect(state.takeover?.outcome).toBe('rolled-back'); expect(runtime.legacyRunning).toBe(true);
  });
  it.each(['prepared', 'acknowledged', 'rollback-prepared'] as const)('recovers the %s takeover crash window from a durable journal', async (phase) => {
    const first = await service.apply({ ...app(), takeover: takeover() }); const snapshot = (await service.status()).takeover!.snapshot;
    const journal = { version: 1, previous: null, candidate: first.generation, phase, settingsHash: createHash('sha256').update(JSON.stringify(settings)).digest('hex'), takeover: snapshot };
    if (phase === 'rollback-prepared') { await fs.unlink(path.join(service.root, 'current')); runtime.active = null; }
    await fs.writeFile(path.join(service.root, 'pending.json'), JSON.stringify(journal));
    const restored = await new HostIngressService(service.root, runtime, lock).recover();
    expect(restored.generation).toBe(phase === 'acknowledged' ? first.generation : null);
    expect(runtime.legacyRunning).toBe(phase !== 'acknowledged'); expect(restored.recoveryPending).toBe(false);
  });
  it('retains explicit rollback intent when restoring the old origin fails, then resumes it', async () => {
    const first = await service.apply({ ...app(), takeover: takeover() }); runtime.legacyFailure = 'restore';
    await expect(service.rollbackTakeover({ expectedGeneration: first.generation })).rejects.toThrow('rollback needs recovery');
    expect((await service.status()).recoveryPending).toBe(true); expect(runtime.active).toBe(null);
    runtime.legacyFailure = null; const result = await new HostIngressService(service.root, runtime, lock).recover();
    expect(result.generation).toBe(null); expect(result.takeover?.outcome).toBe('rolled-back'); expect(runtime.legacyRunning).toBe(true);
  });
  it('refuses post-commit takeover rollback after another tenant or generation exists', async () => {
    const first = await service.apply({ ...app(), takeover: takeover() }); const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    await expect(service.rollbackTakeover({ expectedGeneration: first.generation })).rejects.toThrow('advanced');
    await expect(service.apply({ ...app(), takeover: takeover(), expectedGeneration: second.generation })).rejects.toThrow('initial');
    expect((await service.status()).applications).toHaveLength(2); expect(runtime.legacyRunning).toBe(false);
  });
  it('proves the retained listener for its original stack across later ingress generations', async () => {
    const descriptor = takeover(), scope = app().owner;
    expect(await service.retainedOrigin(scope)).toBeNull();
    const first = await service.apply({ ...app(), takeover: descriptor });
    const retained = await service.retainedOrigin(scope);
    expect(retained).toEqual({ name: descriptor.containerName, id: descriptor.containerId, generation: first.generation,
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    expect(await service.retainedOrigin(scope)).toEqual(retained);
    expect(await service.retainedOrigin(app('b').owner)).toBeNull();
    runtime.legacyRunning = true;
    await expect(service.retainedOrigin(scope)).rejects.toThrow('not retired');
    runtime.legacyRunning = false;
    runtime.active = first.generation;
    await expect(service.retainedOrigin(scope)).rejects.toThrow('generation');
    runtime.active = second.generation;
    await service.remove({ owner: scope, expectedGeneration: second.generation });
    await expect(service.retainedOrigin(scope)).rejects.toThrow('owner');
  });
  it('keeps the retired listener protected across unpublication, interruptions and retries', async () => {
    const scope = app().owner, descriptor = takeover();
    const host = { id: 'e'.repeat(64), name: HOST_INGRESS_CONTAINER };
    const legacy = { id: descriptor.containerId, name: descriptor.containerName };
    const first = await service.apply({ ...app(), takeover: descriptor });
    const retained = await service.retainedOrigin(scope);
    const unpublished = await service.remove({ owner: scope, expectedGeneration: first.generation });
    const restart = new HostIngressService(service.root, runtime, lock);
    await expect(restart.retainedOrigin(scope)).rejects.toThrow('owner');
    await expect(restart.retainedOrigin(scope, async () => [host, legacy])).resolves.toEqual({ ...retained, unpublished: true });
    runtime.legacyRunning = true;
    await expect(restart.retainedOrigin(scope, async () => [host, legacy])).rejects.toThrow('not retired');
    runtime.legacyRunning = false;
    for (const missing of [[], [{ ...host, id: 'd'.repeat(64) }], [{ ...host, name: 'foreign' }]])
      await expect(restart.retainedOrigin(scope, async () => missing)).rejects.toThrow('serving host');
    for (const conflict of [{ ...legacy, name: 'other' }, { ...legacy, id: 'f'.repeat(64) }])
      await expect(restart.retainedOrigin(scope, async () => [host, conflict])).rejects.toThrow('identity changed');
    await expect(restart.retainedOrigin(scope, async () => [host])).resolves.toBeNull();
    await expect(service.retainedOrigin(scope, async () => [host])).resolves.toBeNull();
    const replacement = app('b', 4710);
    replacement.routes[0]!.domains = ['a.example.test'];
    await service.apply({ ...replacement, expectedGeneration: unpublished.generation });
    await expect(service.retainedOrigin(scope, async () => [host])).rejects.toThrow('owner');
  });
  it.each([['stopped', false], ['online', false], ['online', true]] as const)(
    'finalizes a full checkout stop with %s apps (listener present: %s) and removes only its registration', async (initial, present) => {
    const first = await service.apply({ ...app(), takeover: takeover() });
    const second = await service.apply({ ...app('b', 4710), expectedGeneration: first.generation });
    const another = app('c', 4810);
    another.routes[0]!.domains = ['c.wild.example.test'];
    const third = await service.apply({ ...another, expectedGeneration: second.generation });
    await service.remove({ owner: app().owner, expectedGeneration: third.generation });
    const before = await service.status();
    expect(before.applications).toHaveLength(2);
    const snapshot = await fs.readFile(path.join(service.root, 'takeover.json'));
    const check = service.retainedOrigin.bind(service);
    const retained = vi.spyOn(HostIngressService.prototype, 'retainedOrigin').mockImplementation(check);
    const host = { id: 'e'.repeat(64), name: HOST_INGRESS_CONTAINER, project: '', stack: '', managed: '' };
    const native = vi.fn(async ({ command, args }: { command: string; args: string[] }) => {
      if (command !== 'docker' || args[0] !== 'ps') throw Error('Unexpected mutation');
      const listener = { id: takeover().containerId, name: takeover().containerName, managed: 'true', project, stack };
      return { stdout: [host, ...(present ? [listener] : [])].map(row => JSON.stringify(row)).join('\n') };
    });
    vi.doMock('@xec-sh/core', () => ({ ExecutionEngine: class { execute = native; async dispose() {} } }));
    const { project, stack } = app().owner, scope = { project, stack }, key = project + '/' + stack;
    const logger = createNullLogger(), store = new DaemonStateStore(logger, path.join(root, 'checkout.sqlite'));
    try {
      const names = ['api', 'site', 'mail'];
      const declaration = { type: 'local', apps: names };
      const config = { apps: names.map(name => ({ name, script: './' + name + '.js' })), stacks: { [stack]: declaration } };
      await fs.writeFile(path.join(root, 'omnitron.config.mjs'), 'export default ' + JSON.stringify(config));
      const registry = new ProjectRegistry(store);
      expect(registry.getWorkspaceDir(project)).toBe(path.join(await checkoutHome, 'projects', project));
      registry.add(project, root);
      registry.setStackEnabled(project, stack, true);
      const apps = names.map(name => ({ name: key + '/' + name, generation: 'generation-' + name }));
      let live = initial === 'online';
      let plan = { ...scope, revision: 2, phase: 'running', apps };
      const orchestrator = {
        inspectStackExecution: async () => structuredClone(plan),
        list: () => apps.map((row, i) => ({ ...row, pid: live ? 100 + i : null, status: live ? 'online' : 'stopped' })),
        stopStackExecution: vi.fn(async ({ operationId, plan: requested }: { operationId: string; plan: unknown }) => {
          expect(requested).toEqual(plan);
          live = false;
          plan = { ...plan, phase: 'stopped', revision: plan.revision + 1 };
          return { ...scope, operationId, revision: plan.revision, stopped: apps.map(row => row.name), observedAt: new Date().toISOString() };
        }),
      };
      const teardown = [takeover().containerName, 'sample-db', 'sample-cache'];
      const monitor = { getTeardownNames: () => teardown, relinquishMonitoring: vi.fn(async () => teardown) };
      const infraManager = Object.assign(new StackInfrastructureManager(logger), { instances: new Map([[key, monitor]]) }) as StackInfrastructureManager;
      const projects: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
        startsInFlight: new Map(), stopsInFlight: new Map(), emit: vi.fn(), logger, orchestrator, registry, infraManager,
        stackStates: new Map([[key, { ...scope, status: 'running', startedAt: Date.now(), config: declaration }]]),
        configRegistry: new Map([[project, { config }]]), daemonStateStore: store, loadProjectConfig: async () => config,
      });
      expect(() => projects.removeProject(project)).toThrow('Stop them first');
      expect((await projects.reviewStackStop(project, stack, true)).digest).toBeNull();
      const review = await projects.reviewStackStop(project, stack);
      expect(review.digest, JSON.stringify(review.targets)).toMatch(/^[a-f0-9]{64}$/);
      expect(review.targets[0]).toMatchObject({ runtime: { phase: 'running' }, containers: [], applications: apps.map(row => row.name) });
      const result = await projects.stopStack(project, stack, review.digest!);
      expect(result).toMatchObject({ status: 'stopped', stopOperation: { phase: 'stopped' } });
      expect(orchestrator.stopStackExecution).toHaveBeenCalledOnce();
      expect(result.apps.every(row => row.status === 'stopped' && row.pid === null)).toBe(true);
      expect(monitor.relinquishMonitoring).toHaveBeenCalledOnce();
      expect(infraManager.getInstance(project, stack)).toBeNull();
      projects.removeProject(project);
      expect(new ProjectRegistry(store).get(project)).toBeNull();
      expect(await fs.readFile(path.join(service.root, 'takeover.json'))).toEqual(snapshot);
      expect(await service.status()).toEqual(before);
      expect(native).toHaveBeenCalled();
    } finally {
      retained.mockRestore();
      vi.doUnmock('@xec-sh/core');
      await store.dispose();
    }
  });
  it('returns the listener to the stack after a confirmed takeover rollback', async () => {
    const first = await service.apply({ ...app(), takeover: takeover() });
    await service.rollbackTakeover({ expectedGeneration: first.generation });
    expect(await service.retainedOrigin(app().owner)).toBeNull();
    expect(runtime.legacyRunning).toBe(true);
  });
  it('rejects wrong owner, short IDs and unrelated probe domains before stopping anything', async () => {
    for (const descriptor of [{ ...takeover(), containerId: 'abc' }, { ...takeover(), expectedLabels: { ...takeover().expectedLabels, 'omnitron.project': 'someone-else' } }, { ...takeover(), probe: { ...takeover().probe, domain: 'b.example.test' } }]) await expect(service.apply({ ...app(), takeover: descriptor })).rejects.toThrow();
    expect(runtime.events).not.toContain('stop-legacy');
  });
});

describe('closed ingress schema and proxy policy', () => {
  it('accepts explicit maintenance without allowing proxy bypasses or arbitrary response configuration', () => {
    const request = app(); request.routes[0]!.locations = [{ path: '/', deny: 503 }];
    expect(normalizeIngressApplication(request).routes[0]!.locations).toEqual([{ path: '/', deny: 503 }]);
    for (const location of [
      { path: '/', deny: 500 }, { path: '/', deny: '503' },
      { path: '/', deny: 503, upstream: { host: '127.0.0.1', port: 4611 } },
      { path: '/', deny: 503, stripPrefix: false },
      { path: '/', deny: 503, headers: { 'Retry-After': '0' } },
    ]) {
      expect(() => normalizeIngressApplication({ ...request, routes: [{ ...request.routes[0], locations: [location] }] })).toThrow();
    }
    request.routes[0]!.locations.push({ path: '/api/', upstream: { host: '127.0.0.1', port: 4611 }, stripPrefix: false });
    expect(() => normalizeIngressApplication(request)).toThrow('overriding child');
  });
  it('marks both exact and descendant maintenance responses as non-cacheable with a bounded retry hint', async () => {
    const request = app(); request.routes[0]!.locations[0] = { path: '/netron', deny: 503 };
    const first = await service.apply(request); const state = await service.status();
    const rendered = renderHostIngress(settings, { version: 1, sequence: 1, generation: first.generation, applications: state.applications });
    const response = 'add_header Retry-After "60" always; add_header Cache-Control "no-store" always; return 503;';
    expect(rendered).toContain(`location = /netron { ${response} }`);
    expect(rendered).toContain(`location ^~ /netron/ { ${response} }`);
    expect(rendered).toContain('proxy_pass http://127.0.0.1:4611;');
  });
  it('rejects remote upstreams, nginx injection, traversal, port conflicts and ambiguous locations', () => {
    const request = app(); (request.routes[0]!.locations[2] as any).upstream.host = '169.254.169.254'; expect(() => normalizeIngressApplication(request)).toThrow('literal loopback');
    for (const name of ['*.example.test', 'a.example.test;return 200', 'a.example.test/evil', '127.0.0.1']) { const r = app(); r.routes[0]!.domains = [name]; expect(() => normalizeIngressApplication(r)).toThrow(); }
    const duplicate = app(); duplicate.routes[0]!.locations.push({ path: '/netron/', upstream: { host: '127.0.0.1', port: 4611 }, stripPrefix: true }); expect(() => normalizeIngressApplication(duplicate)).toThrow('Duplicate location');
    const traversal = app(); traversal.routes[0]!.tls.certificate = '../key'; expect(() => normalizeIngressApplication(traversal)).toThrow('relative');
    const overlarge = app(); overlarge.routes[0]!.maxBodyBytes = 128 * 1024 * 1024 + 1; expect(() => normalizeIngressApplication(overlarge)).toThrow('maxBodyBytes');
    const conflict = normalizeIngressApplication(app()); conflict.reservedPorts.push(settings.controlPort); expect(() => checkIngressConflicts(settings, [conflict])).toThrow('reserved');
    expect(() => normalizeIngressSettings({ ...settings, proxyPolicy: { mode: 'cloudflare-only', trustedCidrs: ['0.0.0.0/0'] } })).toThrow('CIDR');
  });
  it('keeps default Cloudflare settings canonical and admits loopback without trusting its client-IP header', () => {
    const base = { ...settings, proxyPolicy: { mode: 'cloudflare-only', trustedCidrs: ['173.245.48.0/20'] } };
    const normalized = normalizeIngressSettings(base);
    expect(normalized.proxyPolicy).toEqual(base.proxyPolicy);
    expect(normalizeIngressSettings({ ...base, proxyPolicy: { ...base.proxyPolicy, allowLoopbackProbes: false } })).toEqual(normalized);
    const allowed = normalizeIngressSettings({ ...base, proxyPolicy: { ...base.proxyPolicy, allowLoopbackProbes: true } });
    const rendered = renderHostIngress(allowed, { version: 1, generation: '1-aaaaaaaaaaaaaaaa', sequence: 1, applications: [] });
    expect(rendered).toContain('127.0.0.1/32 1;'); expect(rendered).not.toContain('set_real_ip_from 127.0.0.1');
  });
  it('renders prefix rewriting, exact and descendant deny, websocket support and socket-peer trust', async () => {
    const first = await service.apply(app()); const state = await service.status();
    const cf = normalizeIngressSettings({ ...settings, proxyPolicy: { mode: 'cloudflare-only', trustedCidrs: ['173.245.48.0/20', '2400:cb00::/32'] } });
    const output = renderHostIngress(cf, { version: 1, sequence: 1, generation: first.generation, applications: state.applications });
    expect(output).toContain('proxy_pass http://127.0.0.1:4611/;'); expect(output).toContain('proxy_pass http://127.0.0.1:4611;'); expect(output).toContain('location = /netron { return 404; }'); expect(output).toContain('location ^~ /netron/ { return 404; }'); expect(output).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(output).toContain('client_max_body_size 16777216;'); expect(output).toContain('proxy_buffering off;'); expect(output).toContain("log_format ingress_route '$request_method $uri $status';");
    expect(output).toContain('geo $realip_remote_addr $ingress_trusted_proxy'); expect(output).toContain('if ($ingress_trusted_proxy = 0)'); expect(output).toContain('ssl_reject_handshake on'); expect(output).toContain('return 444'); expect(output).toContain('https://$host:18443$request_uri'); expect(output).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
  });
  it('never adopts a foreign host container, and uses no app-managed lifecycle label', async () => {
    const calls: string[][] = []; const exec = async (_file: string, args: string[]) => { calls.push(args); if (args[0] === 'inspect') return JSON.stringify([{ Id: 'a'.repeat(64), Config: { Labels: {}, Image: settings.image }, HostConfig: { NetworkMode: 'host' }, Mounts: [] }]); return ''; };
    const docker = new DockerHostIngressRuntime(service.root, exec); await expect(docker.inspect(settings)).rejects.toThrow('foreign'); await expect(docker.remove(settings)).rejects.toThrow('foreign'); expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    const commands: string[][] = []; const absent = new DockerHostIngressRuntime(service.root, async (_file, args) => { commands.push(args); if (args[0] === 'inspect') throw new Error('No such container: omnitron-host-ingress'); return ''; });
    await absent.validate(settings, '1-aaaaaaaaaaaaaaaa'); const invocation = commands.find((a) => a[0] === 'run')!;
    expect(invocation).toContain('--read-only'); expect(invocation).toContain('never'); expect(invocation.some((a) => a.includes('omnitron.managed'))).toBe(false); expect(invocation).toContain('-t');
  });
  it('pins reload, start and rollback to the inspected identity, stopping before removal', async () => {
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const id = 'a'.repeat(64);
    const current = {
      Id: id, State: { Running: true }, Config: {
        Image: settings.image, Entrypoint: ['/usr/local/openresty/bin/openresty'],
        Cmd: ['-c', '/etc/omnitron-ingress/current/nginx.conf', '-g', 'daemon off;'],
        Labels: { 'omnitron.host-ingress': 'true', 'omnitron.host-ingress.owner': hash(service.root),
          'omnitron.host-ingress.settings': hash(JSON.stringify(settings)) },
      },
      HostConfig: { NetworkMode: 'host', ReadonlyRootfs: true },
      Mounts: [{ Type: 'bind', Source: service.root, Destination: '/etc/omnitron-ingress', RW: false }],
    };
    const calls: string[][] = [];
    let fail = false;
    const docker = new DockerHostIngressRuntime(service.root, async (_file, args) => {
      if (args[0] === 'inspect') return JSON.stringify([current]);
      calls.push(args);
      if (fail) throw Error('stop failed');
      return '';
    });
    await docker.activate(settings);
    expect(calls.shift()?.slice(0, 2)).toEqual(['exec', id]);
    current.State.Running = false;
    await docker.activate(settings);
    expect(calls.shift()).toEqual(['start', id]);
    current.State.Running = true;
    await docker.remove(settings);
    const stop = ['stop', '--time', '30', id];
    expect(calls.splice(0)).toEqual([stop, ['rm', id]]);
    fail = true;
    await expect(docker.remove(settings)).rejects.toThrow('stop failed');
    expect(calls.splice(0)).toEqual([stop]);
    current.Id = '';
    await expect(docker.remove(settings)).rejects.toThrow('foreign');
    expect(calls).toEqual([]);
  });
});

it.skipIf(!process.env['OMNITRON_INGRESS_DOCKER_TEST_IMAGE'])('native OpenResty acknowledges generations, isolates hosts, strips prefixes and keeps the second tenant live', async () => {
  const http = await import('node:http'); const https = await import('node:https');
  const serverA = http.createServer((request, response) => { let size = 0; request.on('data', (chunk) => { size += chunk.length; }); request.on('end', () => response.end(request.method === 'POST' ? `bytes:${size}` : `A:${request.url}`)); });
  const serverB = http.createServer((request, response) => { response.end(`B:${request.url}`); });
  await new Promise<void>((resolve) => serverA.listen(28461, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => serverB.listen(28471, '127.0.0.1', resolve));
  const nativeSettings = { ...settings, image: process.env['OMNITRON_INGRESS_DOCKER_TEST_IMAGE']!, httpPort: 28080, httpsPort: 28443, controlPort: 28280 };
  const directory = path.join(root, 'native'); const docker = new DockerHostIngressRuntime(directory);
  const native = new HostIngressService(directory, docker, lock);
  const ca = await fs.readFile(path.join(certs, 'certificate.pem'));
  const get = (host: string, url: string) => new Promise<{ code: number; body: string; headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
    const request = https.get({ host: '127.0.0.1', port: 28443, servername: host, path: url, ca, headers: { Host: host }, agent: false, timeout: 2000 }, (response) => {
      let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ code: response.statusCode!, body, headers: response.headers }));
    }); request.on('error', reject); request.on('timeout', () => request.destroy(new Error('HTTPS probe timed out')));
  });
  // Control-generation acknowledgment precedes acceptance on every TLS listener.
  // A fresh connection can briefly reach the old worker during graceful reload.
  const ready = (host: string, url: string, expected: { code: number; body?: string; headers?: Record<string, string> }) =>
    expect.poll(() => get(host, url), { timeout: 5000, interval: 100 }).toMatchObject(expected);
  try {
    const state = await docker.inspect(nativeSettings); if (state.exists) throw new Error('Native ingress fixture requires the dedicated container name to be unused');
    await native.configure(nativeSettings); const first = await native.apply(app('a', 28461));
    const upload = (bytes: number) => new Promise<number>((resolve, reject) => {
      const request = https.request({ host: '127.0.0.1', port: 28443, servername: 'a.example.test', path: '/upload', method: 'POST', ca, headers: { Host: 'a.example.test', 'Content-Length': bytes }, agent: false }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode!)); });
      request.on('error', reject); request.end(Buffer.alloc(bytes));
    });
    expect(await upload(2 * 1024 * 1024)).toBe(200);
    await ready('a.example.test', '/api/site/value', { code: 200, body: 'A:/value' });
    expect((await get('a.example.test', '/netron')).code).toBe(404); expect((await get('a.example.test', '/netron/rpc')).code).toBe(404);
    const second = await native.apply({ ...app('b', 28471), expectedGeneration: first.generation });
    await ready('b.example.test', '/hello', { code: 200, body: 'B:/hello' });
    await expect(get('unknown.example.test', '/')).rejects.toThrow();
    const maintenance = app('a', 28461); maintenance.routes[0]!.locations = [{ path: '/', deny: 503 }];
    const held = await native.apply({ ...maintenance, expectedGeneration: second.generation });
    for (const url of ['/', '/api/site/value', '/netron'])
      await ready('a.example.test', url, { code: 503, headers: { 'retry-after': '60', 'cache-control': 'no-store' } });
    expect(await get('b.example.test', '/during-maintenance')).toMatchObject({ code: 200, body: 'B:/during-maintenance' });
    const restored = await native.restoreOwner({ owner: maintenance.owner, fromGeneration: second.generation, expectedGeneration: held.generation, expectedOwnerRevision: held.ownerRevision });
    await ready('a.example.test', '/api/site/restored', { code: 200, body: 'A:/restored' });
    await native.remove({ owner: app().owner, expectedGeneration: restored.generation });
    expect(await get('b.example.test', '/still-live')).toMatchObject({ code: 200, body: 'B:/still-live' });
    await expect(get('a.example.test', '/')).rejects.toThrow();
    const third = await native.status(); const limited = app('b', 28471); limited.routes[0]!.maxBodyBytes = 1024;
    await native.apply({ ...limited, expectedGeneration: third.generation });
    const limitedPost = await new Promise<number>((resolve, reject) => { const request = https.request({ host: '127.0.0.1', port: 28443, servername: 'b.example.test', path: '/', method: 'POST', ca, headers: { Host: 'b.example.test', 'Content-Length': 2048 }, agent: false }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode!)); }); request.on('error', reject); request.end(Buffer.alloc(2048)); });
    expect(limitedPost).toBe(413);
  } finally {
    await docker.remove(nativeSettings);
    await Promise.all([new Promise<void>((resolve) => serverA.close(() => resolve())), new Promise<void>((resolve) => serverB.close(() => resolve()))]);
  }
});


it.skipIf(!process.env['OMNITRON_INGRESS_DOCKER_TEST_IMAGE'])('native Linux kernel lock excludes concurrent publishers and releases after process death', () => {
  const source = fileURLToPath(import.meta.resolve('@xec-sh/ops/utils/file-lock'));
  const fixture = path.resolve(import.meta.dirname, '../fixtures/host-ingress-lock.mjs');
  const output = execFileSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--memory', '128m', '--cpus', '1', '--read-only', '--tmpfs', '/tmp:rw,nosuid,size=4m', '--mount', `type=bind,source=${source},target=/test/file-lock.mjs,readonly`, '--mount', `type=bind,source=${fixture},target=/test/host-ingress-lock.mjs,readonly`, '--entrypoint', 'node', 'node:22.14.0-bookworm-slim', '/test/host-ingress-lock.mjs'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  expect(output.trim()).toBe('exclusive; crash released; exception released');
});

it.skipIf(!process.env['OMNITRON_INGRESS_DOCKER_TEST_IMAGE'])('native origin handoff validates before stop and restores exact container, TLS and restart policy', async () => {
  const http = await import('node:http'); const https = await import('node:https'); const { X509Certificate } = await import('node:crypto');
  const backend = http.createServer((request, response) => { response.statusCode = request.headers['x-real-ip'] === '127.0.0.1' ? 200 : 500; response.end('legacy-and-new-app'); });
  await new Promise<void>((resolve, reject) => { backend.once('error', reject); backend.listen(28481, '127.0.0.1', resolve); });
  const image = process.env['OMNITRON_INGRESS_DOCKER_TEST_IMAGE']!;
  const nativeSettings: HostIngressSettings = normalizeIngressSettings({ ...settings, image, httpPort: 29080, httpsPort: 29443, controlPort: 29280, proxyPolicy: { mode: 'cloudflare-only', trustedCidrs: ['173.245.48.0/20'], allowLoopbackProbes: true } });
  const oldSettings = { ...nativeSettings, controlPort: 29281 };
  const oldRoot = path.join(root, 'legacy'); const oldService = new HostIngressService(oldRoot, new FakeRuntime(oldRoot), lock);
  const newRoot = path.join(root, 'takeover'); const docker = new DockerHostIngressRuntime(newRoot); const native = new HostIngressService(newRoot, docker, lock);
  const legacyName = `omni-ingress-legacy-${path.basename(root)}`;
  let legacyId: string | undefined;
  const inspectLegacy = () => JSON.parse(execFileSync('docker', ['inspect', legacyId!], { encoding: 'utf8' }))[0];
  const ca = await fs.readFile(path.join(certs, 'certificate.pem'));
  const probe = () => new Promise<void>((resolve, reject) => {
    const request = https.get({ host: '127.0.0.1', port: 29443, servername: 'a.example.test', path: '/', ca, headers: { Host: 'a.example.test', 'CF-Connecting-IP': '8.8.8.8' }, agent: false, timeout: 1000 }, (response) => { response.resume(); response.once('end', () => response.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${response.statusCode}`))); });
    request.once('error', reject); request.once('timeout', () => request.destroy(new Error('probe timeout')));
  });
  try {
    if ((await docker.inspect(nativeSettings)).exists) throw new Error('Native takeover fixture requires unused host ingress container');
    await oldService.configure(oldSettings); await oldService.apply(app('a', 28481));
    legacyId = execFileSync('docker', ['run', '-d', '--pull', 'never', '--name', legacyName, '--network', 'host', '--restart', 'unless-stopped', '--read-only', '--tmpfs', '/tmp:rw,nosuid,size=16m', '--memory', '128m', '--cpus', '1', '--label', 'omnitron.managed=true', '--label', 'omnitron.project=project-a', '--label', 'omnitron.stack=production', '--mount', `type=bind,source=${oldRoot},target=/etc/omnitron-ingress,readonly`, '--entrypoint', '/usr/local/openresty/bin/openresty', image, '-c', '/etc/omnitron-ingress/current/nginx.conf', '-g', 'daemon off;'], { encoding: 'utf8' }).trim();
    for (let attempt = 0; ; attempt++) { try { await probe(); break; } catch (error) { if (attempt === 30) throw error; await new Promise((resolve) => setTimeout(resolve, 100)); } }
    const descriptor: HostIngressTakeover = { ...takeover(), containerId: legacyId, containerName: legacyName, probe: { domain: 'a.example.test', path: '/', status: 200, certificateSha256: createHash('sha256').update(new X509Certificate(ca).raw).digest('hex') } };
    await native.configure(nativeSettings);
    const input = { ...app('a', 28481), takeover: descriptor };
    const prepared = await native.validate(input); expect(prepared.nativeConfigValidated).toBe(true); expect(inspectLegacy().State.Running).toBe(true); expect(inspectLegacy().HostConfig.RestartPolicy.Name).toBe('unless-stopped');
    await expect(native.validate({ ...input, takeover: { ...descriptor, probe: { ...descriptor.probe, certificateSha256: '0'.repeat(64) } } })).rejects.toThrow('fingerprint');
    expect(inspectLegacy().State.Running).toBe(true);
    const acknowledge = docker.acknowledge.bind(docker); let failOnce = true;
    docker.acknowledge = async (configuration, generation) => { if (failOnce) { failOnce = false; throw new Error('injected native acknowledgment failure'); } return acknowledge(configuration, generation); };
    await expect(native.apply({ ...input, preparedOwnerRevision: prepared.ownerRevision })).rejects.toThrow('previous generation restored');
    expect(inspectLegacy().State.Running).toBe(true); expect(inspectLegacy().HostConfig.RestartPolicy.Name).toBe('unless-stopped'); await probe();
    const first = await native.apply({ ...input, preparedOwnerRevision: prepared.ownerRevision });
    expect(inspectLegacy().State.Running).toBe(false); expect(inspectLegacy().HostConfig.RestartPolicy.Name).toBe('no'); await probe();
    await native.rollbackTakeover({ expectedGeneration: first.generation });
    expect(inspectLegacy().State.Running).toBe(true); expect(inspectLegacy().HostConfig.RestartPolicy.Name).toBe('unless-stopped'); expect((await docker.inspect(nativeSettings)).exists).toBe(false); await probe();
    const again = await native.apply({ ...input, preparedOwnerRevision: prepared.ownerRevision });
    const second = await native.apply({ ...app('b', 28491), expectedGeneration: again.generation });
    expect(await native.retainedOrigin(app().owner)).toMatchObject({ id: legacyId, name: legacyName, generation: again.generation });
    const probes = { ...existingContainerProbes, inventory: (scope: { project: string; stack: string }) => inspectStackContainerOwnership(scope, [], native) };
    const review = await reviewExistingContainers([], probes, app().owner);
    expect(review.containers).toEqual([]);
    expect(review.retainedIngress?.id).toBe(legacyId);
    expect(review.digest).toMatch(/^[a-f0-9]{64}$/);
    await expect(inspectStackContainerOwnership(app().owner, [legacyName], native)).rejects.toThrow('conflicts');
    await expect(native.rollbackTakeover({ expectedGeneration: again.generation })).rejects.toThrow('advanced');
    expect((await native.status()).observedGeneration).toBe(second.generation); expect(inspectLegacy().State.Running).toBe(false);
  } finally {
    await docker.remove(nativeSettings);
    if (legacyId) execFileSync('docker', ['rm', '-f', legacyId], { stdio: 'ignore' });
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
}, 30_000);
