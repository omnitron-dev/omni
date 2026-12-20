import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, expect, it, vi } from 'vitest';
import { ProcessManager } from '@omnitron-dev/titan-pm';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { releaseTreeDigest, RELEASE_RECEIPT } from '../../src/release/runtime-provenance.js';
import type { InstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { CLOSURE_FILE } from '../../src/release/application-closure.js';
import { linkFixtureDependencies } from '../helpers/installed-dependencies.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import { initialPairDigest, startInitialListeners, verifyInitialListeners, type InitialListeners } from '../../src/orchestrator/initial-handoff.js';

const root = await vi.hoisted(async () => {
  const io = await import('node:fs/promises');
  const os = await import('node:os');
  const paths = await import('node:path');
  const home = await io.realpath(await io.mkdtemp(paths.join(os.tmpdir(), 'first-entry-')));
  vi.stubEnv('OMNITRON_HOME', home);
  return home;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const installation = path.join(root, 'owner');
const sdk = path.join(root, 'node_modules/@omnitron-dev/omnitron');
const events = path.join(root, 'events');

async function compile() {
  await linkFixtureDependencies(root);
  await fs.mkdir(installation);
  await fs.writeFile(path.join(installation, 'package.json'), '{"type":"module"}');
  const src = path.resolve(import.meta.dirname, '../../src');
  // Also exercise a separately supplied immutable incumbent source tree. Do
  // not substitute the incumbent adapter for the application's own SDK.
  const owner = process.env['OMNITRON_TEST_OWNER_SOURCE'] ?? src;
  const target = path.join(installation, 'dist/orchestrator');
  const common = { bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22' } as const;
  await build({ ...common, outdir: target, entryPoints:
    ['orchestrator.service', 'bootstrap-process', 'bootstrap-loader-child', 'application-runtime-child']
      .map(file => path.join(owner, 'orchestrator', file + '.ts')) });
  await fs.mkdir(sdk, { recursive: true });
  await fs.writeFile(path.join(sdk, 'package.json'), '{"type":"module","main":"./dist/index.js"}');
  await build({ ...common, splitting: true, outdir: path.join(sdk, 'dist'), entryPoints: {
    index: path.join(src, 'index.ts'), 'orchestrator/bootstrap-process': path.join(src, 'orchestrator/bootstrap-process.ts'),
  } });
  const module: typeof import('../../src/orchestrator/orchestrator.service.js') =
    await import(/* @vite-ignore */ pathToFileURL(path.join(target, 'orchestrator.service.js')).href);
  return module.OrchestratorService;
}

async function port() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing loopback port');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

async function fixture(passive: boolean, base: number, offset: number) {
  const id = passive ? 'requests' : 'live';
  const directory = path.join(root, id);
  await fs.mkdir(directory);
  if (passive) await fs.cp(sdk, path.join(directory, 'node_modules/@omnitron-dev/omnitron'), { recursive: true });
  await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
  const record = `import { appendFileSync } from 'node:fs';
    const record = action => appendFileSync(${JSON.stringify(events)}, '${id} ' + action + ' ' + process.pid + '\\n');`;
  const module = `import { Module } from '@omnitron-dev/titan';
    class Fixture {}
    Module({})(Fixture);
    export default Fixture;`;
  const dist = path.join(directory, 'dist');
  await fs.mkdir(dist);
  await fs.writeFile(path.join(dist, 'http.js'), record + module + "record('listener');");
  await fs.writeFile(path.join(dist, 'worker.js'), record + module + "record('worker');");
  const definition = `${record}
    import { createToken } from '@omnitron-dev/titan/nexus';
    import { defineRequestOnly } from '@omnitron-dev/omnitron';
    let runtime;
    const definition = { name: 'api', version: '1.0.0', processes: [
      { name: 'http', module: './http.js', transports: { http: { port: ${base}, host: '127.0.0.1' } },
        hooks: { afterStart(app) {
          runtime = app.container.resolve(createToken('omnitron.runtime-context'));
          const start = () => record('scheduled');
          if (runtime.standby) runtime.standby.defer('refresh', start, 'scheduler');
          else start();
        } },
        customRoutes: [{ method: 'GET', pattern: '/readyz', handler: async request => Response.json({
          challenge: request.headers.get('x-request-id'), pid: process.pid,
          manifestSha256: runtime.consumer.manifestSha256,
          ready: runtime.state === 'verified' && (!runtime.standby || (!runtime.standby.active &&
            runtime.portOffset === ${offset} && Object.isFrozen(runtime.standby))) ? ['catalog.read'] : [],
        }) }] },
      { name: 'job', module: './worker.js' },
    ] };`;
  await fs.writeFile(path.join(dist, 'bootstrap.js'), definition + 'export default definition;');
  if (passive) await fs.writeFile(path.join(dist, 'requests.js'), definition + `
    export default defineRequestOnly(definition, {
      portOffset: ${offset}, processes: [{ name: 'http', module: './http.js', instances: 1,
        provides: [], tasks: [{ label: 'refresh', order: 'scheduler' }] }],
    });`);
  const bootstrap = passive ? 'dist/requests.js' : 'dist/bootstrap.js';
  const target = await targetRuntime();
  const consumer = { app: 'api', manifestSha256: (passive ? '1' : '2').repeat(64), releaseId: id };
  const closure = { protocol: 1, runtime: target, nodeOptions: '',
    payloadSha256: await releaseTreeDigest(directory, true, false, [CLOSURE_FILE]) };
  await fs.writeFile(path.join(directory, CLOSURE_FILE), JSON.stringify(closure), { mode: 0o600, flag: 'wx' });
  const receipt: InstalledReleaseReceipt = {
    root: directory, version: 2, nodeOptions: '', target, ownerPackage: installation,
    treeSha256: await releaseTreeDigest(directory), installedFrameworkCommit: 'a'.repeat(40),
    frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
    origin: { ...consumer, artifactBytes: 120, artifactSha256: (passive ? '3' : '4').repeat(64),
      frameworkCommit: 'a'.repeat(40), runtimeOrigin: { projectCommit: consumer.manifestSha256.slice(0, 40),
        producerApp: 'api', consumer, entry: { relativeFile: bootstrap, mode: 'bootstrap' } } },
  };
  await fs.writeFile(path.join(directory, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
  const entry = { name: 'sample/' + (passive ? 'requests' : 'deployed') + '/api',
    bootstrap, cwd: directory, releaseRoot: directory,
    env: { OMNITRON_STACK: 'production', NODE_OPTIONS: '', NODE_PATH: '' } };
  return { entry, consumer, receipt };
}

it('serves a second installed HTTP listener through startApp without starting a second job or scheduler', async () => {
  const Owner = await compile();
  const ports = [await port(), await port()].sort((a, b) => a - b);
  const base = ports[0]!, second = ports[1]!;
  const a = await fixture(false, base, second - base);
  const b = await fixture(true, base, second - base);
  const ordinaryRoot = path.join(root, 'ordinary');
  await fs.cp(b.entry.cwd, ordinaryRoot, { recursive: true });
  const ordinaryEntry = { ...b.entry, name: 'sample/deployed-b/api', bootstrap: 'dist/bootstrap.js',
    cwd: ordinaryRoot, releaseRoot: ordinaryRoot };
  const ordinaryReceipt = structuredClone(b.receipt);
  ordinaryReceipt.root = ordinaryRoot;
  ordinaryReceipt.origin.runtimeOrigin!.entry.relativeFile = ordinaryEntry.bootstrap;
  const receiptFile = path.join(ordinaryRoot, RELEASE_RECEIPT);
  await fs.writeFile(receiptFile, JSON.stringify(ordinaryReceipt));
  const config = defineEcosystem({ apps: [a.entry, b.entry] });
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { isolation: 'child', testing: { useMockSpawner: false } });
  const db = new DaemonStateStore(logger, path.join(root, 'owner.db'));
  const owner = new Owner(logger, pm, new StateStore(db), root, { reapForeignOrphans: false });
  Object.assign(owner, { ensureBootReconciled: async () => {}, ensureMetricsPolling: () => {}, persistState: () => {} });
  const probe = async (port: number) => {
    const response = await fetch('http://127.0.0.1:' + port + '/readyz',
      { headers: { 'x-request-id': 'challenge' }, signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(200);
    return await response.json();
  };
  try {
    const first = await owner.startApp(a.entry, config);
    expect(first.status, first.lastExit?.message).toBe('online');
    const serving = await probe(base);
    expect(serving).toMatchObject({ challenge: 'challenge', manifestSha256: a.consumer.manifestSha256, ready: ['catalog.read'] });
    const runtime = { root: installation, executable: process.execPath, commit: 'a'.repeat(40),
      target: await targetRuntime(), execution: { mode: 'resident' as const, protocol: 1 as const,
        ownerId: randomUUID(), pid: process.pid, epoch: 1, lifetime: 'isolated' } };
    const execution = Object.assign(owner, {
      getExecutionOwnerPid: () => process.pid, getExecutionOwnerRuntime: async () => runtime,
    });
    const confirm = vi.fn(async () => {});
    const host = { execution, store: db, cwd: root, config, confirm };
    const adapter = path.join(b.entry.cwd, 'node_modules/@omnitron-dev/omnitron/dist/orchestrator/bootstrap-process.js');
    const input: InitialListeners = {
      source: await owner.inspectStackExecution({ project: 'sample', stack: 'deployed' }),
      stack: 'production', owner: runtime, sourceManifest: a.consumer.manifestSha256, operationId: randomUUID(),
      expiresAt: Date.now() + 60000, apps: [{
        ordinary: { entry: ordinaryEntry, installed: {
          entrySha256: installedEntryRevision(ordinaryEntry, config, root), treeSha256: ordinaryReceipt.treeSha256,
          releaseId: b.consumer.releaseId, manifestSha256: b.consumer.manifestSha256,
          artifactSha256: ordinaryReceipt.origin.artifactSha256, consumer: b.consumer,
        } },
        seals: await initialPairDigest(ordinaryEntry, b.entry),
        entry: b.entry, requestOnly: { portOffset: second - base, processes: [{ name: 'http', module: './http.js',
          instances: 1, provides: [], tasks: [{ label: 'refresh', order: 'scheduler' }] }] },
        adapterSha256: createHash('sha256').update(await fs.readFile(adapter)).digest('hex'),
        operations: { http: ['catalog.read'] },
        installed: { entrySha256: installedEntryRevision(b.entry, config, root), treeSha256: b.receipt.treeSha256,
          releaseId: b.consumer.releaseId, manifestSha256: b.consumer.manifestSha256,
          artifactSha256: b.receipt.origin.artifactSha256, consumer: b.consumer },
      }],
    };
    const launch = owner.startApp.bind(owner);
    const start = vi.spyOn(owner, 'startApp');
    const normalFile = path.join(ordinaryRoot, ordinaryEntry.bootstrap);
    const original = await fs.readFile(normalFile);
    await fs.appendFile(normalFile, '\n// drift');
    await expect(startInitialListeners(input, host)).rejects.toThrow('installed entry changed');
    await fs.writeFile(normalFile, original);
    const wrongOrigin = structuredClone(ordinaryReceipt);
    wrongOrigin.origin.runtimeOrigin!.projectCommit = 'b'.repeat(40);
    await fs.writeFile(receiptFile, JSON.stringify(wrongOrigin));
    await expect(startInitialListeners(input, host)).rejects.toThrow('different origins');
    await fs.writeFile(receiptFile, JSON.stringify(ordinaryReceipt));
    const aliased = structuredClone(input);
    aliased.apps[0]!.ordinary.entry.cwd = b.entry.cwd;
    aliased.apps[0]!.ordinary.entry.releaseRoot = b.entry.cwd;
    await expect(startInitialListeners(aliased, host)).rejects.toThrow('must be separate');
    expect(start).not.toHaveBeenCalled();
    const unknown = structuredClone(input);
    delete unknown.owner.execution!.lifetime;
    await expect(startInitialListeners(unknown, host)).rejects.toThrow('native initial listener owner proof');
    const other = structuredClone(input);
    other.owner.execution!.lifetime = 'reused-pid';
    await expect(startInitialListeners(other, host)).rejects.toThrow(/owner/i);
    confirm.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('exclusive admission revoked'));
    await expect(startInitialListeners(input, host)).rejects.toThrow('exclusive admission revoked');
    expect(start).not.toHaveBeenCalled();

    // Absence after an uncertain submission is not proof that a fork never ran.
    const uncertain = new DaemonStateStore(logger, path.join(root, 'uncertain.db'));
    try {
      start.mockRejectedValueOnce(Error('submission timed out'));
      const isolated = { ...host, store: uncertain };
      await expect(startInitialListeners(input, isolated)).rejects.toThrow('submission timed out');
      await expect(startInitialListeners(input, isolated)).rejects.toThrow('refusing replay');
      expect(start).toHaveBeenCalledTimes(1);
    } finally { await uncertain.dispose(); }
    start.mockClear().mockImplementationOnce(async (...args) => {
      const next = await launch(...args);
      expect(next.status, next.lastExit?.message).toBe('online');
      throw Error('lost after fork');
    });
    const wrong = structuredClone(input);
    wrong.apps[0]!.adapterSha256 = '0'.repeat(64);
    await expect(startInitialListeners(wrong, host)).rejects.toThrow('SDK adapter');
    expect(start).not.toHaveBeenCalled();
    await expect(startInitialListeners(input, host)).rejects.toThrow('lost after fork');
    await fs.appendFile(normalFile, '\n// drift after lost reply');
    await expect(startInitialListeners(input, host)).rejects.toThrow('installed entry changed');
    expect(start).toHaveBeenCalledTimes(1);
    await fs.writeFile(normalFile, original);
    // Re-resolving both installations can produce a matching pair that was
    // never admitted for this particular submission.
    const passiveFile = path.join(b.entry.cwd, RELEASE_RECEIPT);
    const replaced = structuredClone(b.receipt);
    replaced.origin.runtimeOrigin!.projectCommit = wrongOrigin.origin.runtimeOrigin!.projectCommit;
    await fs.writeFile(receiptFile, JSON.stringify(wrongOrigin));
    await fs.writeFile(passiveFile, JSON.stringify(replaced));
    await expect(startInitialListeners(input, host)).rejects.toThrow('receipts changed');
    const refreshed = structuredClone(input);
    refreshed.apps[0]!.seals = await initialPairDigest(ordinaryEntry, b.entry);
    await expect(startInitialListeners(refreshed, host)).rejects.toThrow('Conflicting');
    expect(start).toHaveBeenCalledTimes(1);
    await fs.writeFile(receiptFile, JSON.stringify(ordinaryReceipt));
    await fs.writeFile(passiveFile, JSON.stringify(b.receipt));
    await expect(startInitialListeners({ ...input, operationId: randomUUID() }, host)).rejects.toThrow('Conflicting');
    const receipt = await startInitialListeners(input, host);
    expect(receipt.listeners).toHaveLength(1);
    expect(await startInitialListeners(input, host)).toEqual(receipt);
    await verifyInitialListeners(input, host, receipt);
    await fs.appendFile(normalFile, '\n// drift after confirmation');
    await expect(verifyInitialListeners(input, host, receipt)).rejects.toThrow('installed entry changed');
    await expect(startInitialListeners(input, host)).rejects.toThrow('installed entry changed');
    await fs.writeFile(normalFile, original);
    await fs.writeFile(receiptFile, JSON.stringify({ ...ordinaryReceipt, ownerPackage: root }));
    await expect(verifyInitialListeners(input, host, receipt)).rejects.toThrow('receipts changed');
    await fs.writeFile(receiptFile, JSON.stringify(ordinaryReceipt));
    await verifyInitialListeners(input, host, receipt);
    expect(start).toHaveBeenCalledTimes(1);
    const changed = structuredClone(receipt);
    changed.listeners[0]!.pid += 1;
    await expect(verifyInitialListeners(input, host, changed)).rejects.toThrow('receipt');
    expect(start).toHaveBeenCalledTimes(1);
    expect(await probe(second)).toMatchObject({ challenge: 'challenge', manifestSha256: b.consumer.manifestSha256,
      ready: ['catalog.read'] });
    expect(await probe(base)).toEqual(serving);
    const lines = (await fs.readFile(events, 'utf8')).trim().split('\n').map(s => s.split(' ').slice(0, 2).join(' '));
    expect(lines.sort()).toEqual(['live listener', 'live scheduled', 'live worker', 'requests listener']);
  } finally {
    try { await owner.stopAll(); }
    finally {
      try { await pm.shutdown({ force: true, timeout: 10_000 }); }
      finally { await db.dispose(); }
    }
  }
}, 90000);
