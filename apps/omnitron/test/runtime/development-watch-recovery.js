// Run with the candidate's node and its packages/0/dist, or a built checkout dist.
// Only the resident owner inside this fixture may launch or replace the worker.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { cleanupFixture } from './fixture-cleanup.mjs';

const dist = await fs.realpath(process.argv[2]);
const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'watch-')));
const execution = path.join(directory, 'e');
const socket = path.join(execution, 'owner.sock');
process.env.OMNITRON_HOME = directory;
process.env.OMNITRON_NO_INFRA = '1';
process.env.OMNITRON_SOCKET = path.join(directory, 'controller.sock');
const load = name => import(pathToFileURL(path.join(dist, name + '.js')));
const { ExecutionClient } = await load('daemon/execution-client');
const { DEFAULT_DAEMON_CONFIG, DEFAULT_ECOSYSTEM } = await load('config/defaults');
const { resolveInstalledDependency } = await load('release/package-resolution');
const { OWN_BUILD } = await load('shared/build-stamp');
const sdk = path.dirname(dist);
const titan = await resolveInstalledDependency(sdk, '@omnitron-dev/titan');
assert.ok(titan, 'The candidate SDK must resolve its own Titan');
const cwd = path.join(directory, 'app');
const src = path.join(cwd, 'src');
const bootstrap = path.join(src, 'bootstrap.ts');
const entry = { name: 'sample/dev/probe', cwd, bootstrap: 'src/bootstrap.ts', enabled: true,
  watch: 'src', restartPolicy: { enabled: false } };
const config = { ...DEFAULT_ECOSYSTEM, apps: [entry] };

const topology = module => `import {defineSystem} from '@omnitron-dev/omnitron/config';
export default defineSystem({name:'sample',version:'1.0.0',processes:[{name:'probe',module:'./${module}.js'}]});`;
const worker = version => `import {createServer} from 'node:http';
import {Module} from '@omnitron-dev/titan/decorators';
import {createToken} from '@omnitron-dev/titan/nexus';
const server=createServer((_,res)=>res.end(JSON.stringify({version:'${version}',pid:process.pid,parent:process.ppid})));
class Probe { onDestroy(){ server.close(); } }
Module({providers:[[createToken('sample-probe'),{useFactory:()=>{
  server.listen(${JSON.stringify(directory + '/')}+process.pid+'.sock');
  return true;
}}]]})(Probe);
export default Probe;`;

async function request(pid) {
  const response = http.get({ socketPath: path.join(directory, pid + '.sock'), path: '/', agent: false,
    signal: AbortSignal.timeout(2000) });
  const [incoming] = await once(response, 'response');
  assert.equal(incoming.statusCode, 200);
  let body = '';
  for await (const part of incoming) body += part;
  return JSON.parse(body);
}

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const client = new ExecutionClient(socket, logger);
let owner, exited, acquired, failure;

async function observe() {
  const { apps, workers, watchedApps } = await client.recoverySnapshot();
  const app = apps.find(item => item.info.name === entry.name)?.info;
  if (app?.status !== 'online' || workers.length !== 1 || !workers[0].pid ||
      !watchedApps.some(row => row.name === entry.name && row.generation === app.generation)) return null;
  const pid = workers[0].pid;
  const payload = await request(pid);
  assert.equal(payload.pid, pid);
  assert.equal(payload.parent, owner.pid);
  assert.ok(app.generation);
  return { pid, generation: app.generation, version: payload.version };
}

async function waitForVersion(version) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    try {
      const current = await observe();
      if (current?.version === version) {
        const status = await client.orchestrator.inspectSourceWatch(entry.name);
        if (status.online && status.registration?.generation === current.generation && status.build?.state === 'stable') {
          assert.ok(status.build.accepted > 0);
          assert.equal(status.build.accepted, status.build.attempt);
          return current;
        }
      }
    } catch (error) {
      // During the successful switch there can be a short gap between workers.
      if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) throw error;
    }
    await delay(150);
  }
  throw Error('The watcher did not serve ' + version);
}

const published = () => Promise.all(['bootstrap.js', 'probe.js'].map(async name =>
  createHash('sha256').update(await fs.readFile(path.join(cwd, '.omnitron-build', name))).digest('hex')));

let lastRejectedAttempt = 0;
// Poll beyond esbuild's debounce and the post-online restart cooldown. During a
// rejected edit even one failed HTTP call, missing watch or changed PID fails.
async function continuous(expected, bundles, stage, state = 'failed') {
  const end = performance.now() + 4000;
  const deadline = end + 11_000;
  for (let requests = 1; ; requests++) {
    assert.deepEqual(await observe(), expected, stage);
    assert.deepEqual(await published(), bundles, stage + ' changed a published bundle');
    if (performance.now() >= end) {
      const status = await client.orchestrator.inspectSourceWatch(entry.name);
      assert.ok(status.online, stage);
      assert.equal(status.registration?.generation, expected.generation, stage);
      // A previous failure cannot prove that the next edit was observed.
      if (state === 'failed' && performance.now() < deadline &&
          (status.build?.state !== state || status.build.attempt <= lastRejectedAttempt)) {
        await delay(150);
        continue;
      }
      assert.equal(status.build?.state, state, stage);
      assert.ok(status.build.accepted > 0, stage);
      if (state === 'failed') {
        assert.ok(status.build.attempt > status.build.accepted, stage);
        assert.ok(status.build.attempt > lastRejectedAttempt, stage);
        lastRejectedAttempt = status.build.attempt;
      }
      return requests;
    }
    await delay(150);
  }
}

try {
  await fs.mkdir(execution, { mode: 0o700 });
  await fs.mkdir(src, { recursive: true });
  const dependencies = path.join(cwd, 'node_modules/@omnitron-dev');
  await fs.mkdir(dependencies, { recursive: true });
  await fs.symlink(titan, path.join(dependencies, 'titan'));
  await fs.symlink(sdk, path.join(dependencies, 'omnitron'));
  await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'sample', type: 'module' }));
  await fs.writeFile(bootstrap, topology('first'));
  await fs.writeFile(path.join(src, 'first.ts'), worker('initial'));
  const boot = path.join(directory, 'boot.json');
  await fs.writeFile(boot, JSON.stringify({ directory: execution, cwd: directory, config,
    daemonConfig: { ...DEFAULT_DAEMON_CONFIG, logDir: path.join(directory, 'logs') } }), { mode: 0o600 });
  const output = await fs.open(path.join(directory, 'owner.log'), 'a', 0o600);
  try {
    owner = fork(path.join(dist, 'daemon/execution-entry.js'), [boot], {
      cwd: directory, execArgv: [], detached: true, stdio: ['ignore', output.fd, output.fd, 'ipc'],
      env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, OMNITRON_HOME: directory, OMNITRON_NO_INFRA: '1' },
    });
    exited = once(owner, 'exit');
  } finally { await output.close(); }
  const [ready] = await Promise.race([once(owner, 'message', { signal: AbortSignal.timeout(30_000) }),
    exited.then(() => { throw Error('Private owner exited before startup'); })]);
  assert.equal(ready.type, 'execution-ready');
  const snapshot = await client.connect();
  assert.deepEqual(snapshot.ownerBuild, OWN_BUILD);
  await client.acquire();
  acquired = true;
  client.orchestrator.devMode = true;
  await client.orchestrator.startApp(entry, config);

  const initial = await waitForVersion('initial');
  const original = await published();
  const next = path.join(src, 'next.ts');
  await fs.writeFile(bootstrap, topology('next'));
  const missing = await continuous(initial, original, 'Missing process module');
  await fs.writeFile(next, 'export default class { broken( }');
  const invalid = await continuous(initial, original, 'Invalid new process module');
  await fs.writeFile(next, worker('repaired'));
  const repaired = await waitForVersion('repaired');
  assert.notEqual(repaired.pid, initial.pid);
  assert.notEqual(repaired.generation, initial.generation);
  const replacement = await published();
  assert.notEqual(original[0], replacement[0]);
  assert.notEqual(original[1], replacement[1]);
  await fs.writeFile(next, 'export const invalid = ;');
  const existing = await continuous(repaired, replacement, 'Invalid existing process module');
  await fs.writeFile(next, "import { installed } from '@sample/late';\n" +
    "if (!installed) throw Error('Expected the installed package');\n" + worker('updated'));
  const unresolved = await continuous(repaired, replacement, 'Missing static package import');
  // Install the package without modifying either watched source.
  const late = path.join(cwd, 'node_modules/@sample/late');
  await fs.mkdir(late, { recursive: true });
  await fs.writeFile(path.join(late, 'index.mjs'), 'export const installed = true;');
  await fs.writeFile(path.join(late, 'package.json'), JSON.stringify({ exports: { import: './index.mjs' } }));
  const updated = await waitForVersion('updated');
  assert.notEqual(updated.pid, repaired.pid);
  assert.notEqual(updated.generation, repaired.generation);
  await continuous(updated, await published(), 'Unexpected duplicate restart', 'stable');
  assert.equal(await fs.readFile(bootstrap, 'utf8'), topology('next'));
  console.log(JSON.stringify({ test: 'development-watch-recovery', build: OWN_BUILD, owner: owner.pid,
    initial, repaired, updated, successfulDuringErrors: { missing, invalid, existing, unresolved } }));
} catch (error) { failure = { error }; }
finally {
  await cleanupFixture(directory, failure, async attempt => {
    if (acquired) {
      await attempt('watch', () => client.orchestrator.setWatchMode(false));
      await attempt('workers', () => client.orchestrator.stopAll(false));
      await attempt('owner', () => client.shutdownOwner());
    }
    await attempt('client', () => client.close());
    if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill('SIGTERM');
    if (exited) await attempt('owner exit', () => Promise.race([exited,
      delay(35_000, undefined, { ref: false }).then(() => { throw Error('Private owner did not exit'); })]));
  });
}
await fs.rm(directory, { recursive: true, force: true });
