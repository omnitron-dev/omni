import { afterAll, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { ProcessManager } from '@omnitron-dev/titan-pm';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { OMNITRON_HOME } from '../../src/config/defaults.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import { GatewayHandoff, type GatewayWitness, type InstalledGatewayTransfer } from '../../src/infrastructure/gateway-handoff.js';
import { releaseTreeDigest, RELEASE_RECEIPT } from '../../src/release/runtime-provenance.js';
import type { InstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { CLOSURE_FILE } from '../../src/release/application-closure.js';
import { closureLibraryDirectories } from '../../src/release/closure-library-path.js';
import { linkFixtureDependencies } from '../helpers/installed-dependencies.js';

const root = await vi.hoisted(async () => {
  const io = await import('node:fs/promises');
  const os = await import('node:os');
  const paths = await import('node:path');
  const home = await io.realpath(await io.mkdtemp(paths.join(os.tmpdir(), 'owner-standby-')));
  vi.stubEnv('OMNITRON_HOME', home);
  return home;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const installation = path.join(root, 'owner');
const events = path.join(root, 'events');

// Both the owner and the application must observe the very same compiled
// adapter. The installed child cannot use a development TypeScript loader.
async function compileOwner() {
  const target = path.join(installation, 'dist/orchestrator');
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(installation, 'package.json'), '{"type":"module"}');
  await linkFixtureDependencies(root);
  await build({
    entryPoints: ['orchestrator.service', 'bootstrap-process', 'bootstrap-loader-child', 'application-runtime-child']
      .map(file => path.resolve(import.meta.dirname, '../../src/orchestrator', file + '.ts')),
    outdir: target, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22',
  });
  const module: typeof import('../../src/orchestrator/orchestrator.service.js') =
    await import(/* @vite-ignore */ pathToFileURL(path.join(target, 'orchestrator.service.js')).href);
  return module.OrchestratorService;
}

async function reservePort() {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('Missing loopback port');
  return { port: address.port, close: () => new Promise<void>(resolve => listener.close(() => resolve())) };
}

async function release(which: 'old' | 'next', port: number) {
  const directory = path.join(root, which);
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
  const record = `import { appendFileSync } from 'node:fs';
    const record = action => appendFileSync(${JSON.stringify(events)}, '${which} ' + action + ' ' + process.pid + '\\n');`;
  const module = `import { Module } from '@omnitron-dev/titan';
    class Fixture {}
    Module({})(Fixture);
    export default Fixture;`;
  await fs.writeFile(path.join(directory, 'api.js'), module);
  await fs.writeFile(path.join(directory, 'worker.js'), record + module + "record('import');");
  await fs.writeFile(path.join(directory, 'bootstrap.js'), `${record}
    import { createToken } from '@omnitron-dev/titan/nexus';
    import { existsSync, readFileSync } from 'node:fs';
    const catalog = ${JSON.stringify(path.join(root, which + '.catalog'))};
    let manifestSha256, runtime;
    export default { name: 'api', version: '1.0.0', processes: [
      { name: 'http', module: './api.js', transports: { http: { port: ${port}, host: '127.0.0.1' } },
        hooks: { afterStart(app) {
          runtime = app.container.resolve(createToken('omnitron.runtime-context'));
          if ('standby' in runtime || !Object.isFrozen(runtime)) throw Error('Unexpected activation control');
          manifestSha256 = runtime.consumer.manifestSha256;
        } },
        customRoutes: [
          { method: 'GET', pattern: '/listener', handler: async () => Response.json({
            port: ${port} + (runtime.portOffset ?? 0), offsetPresent: 'portOffset' in runtime,
            serialized: 'portOffset' in JSON.parse(JSON.stringify(runtime)),
          }) },
          { method: 'GET', pattern: '/catalog', handler: async () => existsSync(catalog)
            ? new Response(readFileSync(catalog, 'utf8')) : new Response(null, { status: 503 }) },
          { method: 'GET', pattern: '/readyz', handler: async request => Response.json({
            challenge: request.headers.get('x-request-id'), pid: process.pid, manifestSha256,
            ready: existsSync(catalog) ? ['catalog.read'] : [],
          }) },
        ] },
      { name: 'worker', module: './worker.js', hooks: {
        afterStart(app) {
          const runtime = app.container.resolve(createToken('omnitron.runtime-context'));
          if (runtime.state !== 'verified') throw Error('Missing installed proof');
          const start = () => record('active');
          if (runtime.standby) runtime.standby.defer('consume', start);
          else start();
        },
        beforeStop() { record('stop'); }
      } },
    ] };
  `);
  const manifestSha256 = (which === 'old' ? '1' : '2').repeat(64);
  const consumer = { app: 'api', manifestSha256, releaseId: which };
  // Linux resolves shared libraries even for dependency-free payloads.
  // Validate the physical closure on every platform before sealing the tree.
  const target = await targetRuntime();
  const closure = { protocol: 1, runtime: target, nodeOptions: '',
    payloadSha256: await releaseTreeDigest(directory, true, false, [CLOSURE_FILE]) };
  await fs.writeFile(path.join(directory, CLOSURE_FILE), JSON.stringify(closure), { mode: 0o600, flag: 'wx' });
  expect(closureLibraryDirectories({ verifiedRoot: directory })).toEqual([]);
  const receipt: InstalledReleaseReceipt = {
    root: directory, version: 2, nodeOptions: '', target, ownerPackage: installation,
    treeSha256: await releaseTreeDigest(directory), installedFrameworkCommit: 'a'.repeat(40),
    frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
    origin: { ...consumer, artifactBytes: 120, artifactSha256: (which === 'old' ? '3' : '4').repeat(64),
      frameworkCommit: 'a'.repeat(40), runtimeOrigin: { projectCommit: manifestSha256.slice(0, 40),
        producerApp: 'api', consumer, entry: { relativeFile: 'bootstrap.js', mode: 'bootstrap' } } },
  };
  await fs.writeFile(path.join(directory, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
  const stack = which === 'old' ? 'deployed' : 'deployed-b';
  const entry = { name: 'sample/' + stack + '/api', bootstrap: 'bootstrap.js', cwd: directory, releaseRoot: directory,
    env: { OMNITRON_STACK: 'production', NODE_OPTIONS: '', NODE_PATH: '' } };
  const config = defineEcosystem({ apps: [entry] });
  const installed = { releaseId: which, manifestSha256, consumer, artifactSha256: receipt.origin.artifactSha256,
    entrySha256: installedEntryRevision(entry, config, root), treeSha256: receipt.treeSha256 };
  return { entry, manifestSha256, config, installed };
}

it('serves both installed HTTP listeners and hands the only worker to the candidate after predecessor exit', async () => {
  expect(OMNITRON_HOME).toBe(root);
  const Owner = await compileOwner();
  const ports = await Promise.all([reservePort(), reservePort()]);
  const [base, shifted] = ports.map(item => item.port).sort((a, b) => a - b) as [number, number];
  await Promise.all(ports.map(item => item.close()));
  const old = await release('old', base);
  const next = await release('next', base);
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { isolation: 'child', testing: { useMockSpawner: false } });
  const db = new DaemonStateStore(logger, path.join(root, 'owner.db'));
  const owner = new Owner(logger, pm, new StateStore(db), root, { reapForeignOrphans: false });
  // Never inventory or manage applications on the surrounding machine.
  Object.assign(owner, { ensureBootReconciled: async () => {}, ensureMetricsPolling: () => {}, persistState: () => {} });
  const log = async () => (await fs.readFile(events, 'utf8')).trim().split('\n');
  const health = async (port: number) => {
    const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(3000) });
    await response.text();
    expect(response.status).toBe(200);
  };
  try {
    await fs.writeFile(path.join(root, 'old.catalog'), 'published');
    const source = await owner.startApp(old.entry, old.config);
    expect(source.release, source.lastExit?.message).toMatchObject({
      state: 'confirmed', manifestSha256: old.manifestSha256,
    });
    await health(base);
    const before = await log();
    expect(before).toEqual([expect.stringMatching(/^old import \d+$/), expect.stringMatching(/^old active \d+$/)]);
    const oldPid = Number(before[1]!.split(' ').at(-1));
    expect(oldPid).not.toBe(process.pid);
    const staged = await owner.startInstalledStandby(next.entry, next.config, {
      source: source.name, generation: source.generation, sourceManifest: old.manifestSha256,
      installed: next.installed, expiresAt: Date.now() + 60_000, portOffset: shifted - base,
      processes: [
        { name: 'http', module: './api.js', instances: 1, provides: [], sideEffects: 'none', tasks: [] },
        { name: 'worker', module: './worker.js', instances: 1, provides: [], sideEffects: 'deferred',
          tasks: [{ label: 'consume', order: 'service' }] },
      ],
    });
    expect(staged.release).toMatchObject({ state: 'confirmed', manifestSha256: next.manifestSha256 });
    await Promise.all([health(base), health(shifted)]);
    const listener = (port: number) => fetch('http://127.0.0.1:' + port + '/listener').then(response => response.json());
    expect(await listener(base)).toEqual({ port: base, offsetPresent: false, serialized: false });
    expect(await listener(shifted)).toEqual({ port: shifted, offsetPresent: true, serialized: false });
    expect(await log()).toEqual(before);
    const plan = await owner.inspectStackExecution({ project: 'sample', stack: 'deployed' });
    const candidate = await owner.inspectStackExecution({ project: 'sample', stack: 'deployed-b' });
    const request = { operationId: randomUUID(), plan };
    const portal = path.join(root, 'portal');
    await fs.mkdir(portal);
    await fs.chmod(portal, 0o755);
    const gateway = new GatewayHandoff(portal, { project: 'sample', stack: 'public' });
    const route = async (slot: 'a' | 'b', manifestSha256: string, generation: string) => {
      const build = slot.repeat(16);
      const dir = path.join(portal, build);
      await fs.mkdir(dir);
      await fs.chmod(dir, 0o755);
      await fs.writeFile(path.join(dir, 'index.html'), slot);
      return { slot, build, manifestSha256, tree: await releaseTreeDigest(dir, true),
        owner: 'local-owner', inventory: 'd'.repeat(64), listeners: { api: generation } };
    };
    const a = await route('a', old.manifestSha256, source.generation);
    const b = await route('b', next.manifestSha256, staged.generation);
    const current = path.join(portal, 'current-sample-public');
    await fs.symlink(a.build, current);
    const witness: GatewayWitness = async ({ generation }, phase) => {
      await health(generation.slot === 'a' ? base : shifted);
      if (phase === 'serving')
        expect(await fs.readFile(path.join(current, 'index.html'), 'utf8')).toBe(generation.slot);
    };
    const original = await gateway.adopt(a, witness);
    const pidB = owner.getApp(staged.name)?.processes?.find(p => p.name === 'http')?.pid;
    if (!pidB) throw Error('Missing candidate HTTP process');
    const transfer: InstalledGatewayTransfer = {
      execution: owner, stop: request, candidate,
      listeners: [{ app: staged.name, process: 'http', pid: pidB, operations: ['catalog.read'] }],
      probe: async (_app, _process, challenge, signal) => {
        const response = await fetch('http://127.0.0.1:' + shifted + '/readyz', {
          headers: { 'x-request-id': challenge }, redirect: 'error', signal,
        });
        return response.json();
      },
      admit: async () => { expect(owner.getApp(staged.name)?.generation).toBe(staged.generation); },
      drain: async () => {
        expect(await fs.readFile(path.join(current, 'index.html'), 'utf8')).toBe('b');
        await Promise.all([health(base), health(shifted)]);
        expect(await log()).toEqual(before);
      },
    };
    const catalog = async (port: number) => {
      const response = await fetch('http://127.0.0.1:' + port + '/catalog', { signal: AbortSignal.timeout(3000) });
      return [response.status, await response.text()];
    };
    await health(shifted);
    expect(await catalog(shifted)).toEqual([503, '']);
    await expect(gateway.switch(original.id, b, witness, transfer)).rejects.toThrow('required operations');
    expect(await gateway.recover(witness)).toEqual(original);
    expect(await catalog(base)).toEqual([200, 'published']);
    expect(await log()).toEqual(before);
    await fs.writeFile(path.join(root, 'next.catalog'), 'candidate');
    expect(await catalog(shifted)).toEqual([200, 'candidate']);
    const switched = await gateway.switch(original.id, b, witness, transfer);
    expect(switched.generation.slot).toBe('b');
    expect(() => process.kill(oldPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    await health(shifted);
    expect(await catalog(shifted)).toEqual([200, 'candidate']);
    const after = await log();
    expect(after).toEqual([...before, 'old stop ' + oldPid, expect.stringMatching(/^next import \d+$/),
      expect.stringMatching(/^next active \d+$/)]);
    const pid = Number(after[4]!.split(' ').at(-1));
    expect(pid).not.toBe(oldPid);
    expect(process.kill(pid, 0)).toBe(true);
    expect(await gateway.switch(original.id, b, witness, transfer)).toEqual(switched);
    expect(await owner.retireInstalledPredecessor(request, candidate)).toMatchObject({ processes: 1 });
    expect(await log()).toEqual(after);
    const suspended = await owner.inspectInstalledStack(plan);
    const resume = { plan: suspended, operationId: randomUUID() };
    await expect(owner.openInstalledStack(resume)).rejects.toThrow('Successor stop');
    expect(await log()).toEqual(after);
  } finally {
    try { await owner.stopAll(); }
    finally {
      try { await pm.shutdown({ force: true, timeout: 10_000 }); }
      finally { await db.dispose(); }
    }
  }
}, 90_000);
