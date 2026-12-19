import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:net';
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
  await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
  const record = `import { appendFileSync } from 'node:fs';
    const record = action => appendFileSync(${JSON.stringify(events)}, '${id} ' + action + ' ' + process.pid + '\\n');`;
  const module = `import { Module } from '@omnitron-dev/titan';
    class Fixture {}
    Module({})(Fixture);
    export default Fixture;`;
  await fs.writeFile(path.join(directory, 'http.js'), record + module + "record('listener');");
  await fs.writeFile(path.join(directory, 'worker.js'), record + module + "record('worker');");
  await fs.writeFile(path.join(directory, 'bootstrap.js'), `${record}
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
    ] };
    export default ${passive ? `defineRequestOnly(definition, {
      portOffset: ${offset}, processes: [{ name: 'http', module: './http.js', instances: 1,
        provides: [], tasks: [{ label: 'refresh', order: 'scheduler' }] }],
    })` : 'definition'};`);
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
        producerApp: 'api', consumer, entry: { relativeFile: 'bootstrap.js', mode: 'bootstrap' } } },
  };
  await fs.writeFile(path.join(directory, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
  const entry = { name: 'sample/' + (passive ? 'requests' : 'deployed') + '/api',
    bootstrap: 'bootstrap.js', cwd: directory, releaseRoot: directory,
    env: { OMNITRON_STACK: 'production', NODE_OPTIONS: '', NODE_PATH: '' } };
  return { entry, consumer, receipt };
}

it('serves a second installed HTTP listener through startApp without starting a second job or scheduler', async () => {
  const Owner = await compile();
  const ports = [await port(), await port()].sort((a, b) => a - b);
  const base = ports[0]!, second = ports[1]!;
  const a = await fixture(false, base, second - base);
  const b = await fixture(true, base, second - base);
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
    const next = await owner.startApp(b.entry, config);
    expect(next.status, next.lastExit?.message).toBe('online');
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
