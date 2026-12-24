import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionEngine } from '@xec-sh/core';
import { releaseFileHashes, sha256File, writePortableArchive } from '../../src/release/portable-archive.js';
import { readBuildStamp } from '../../src/shared/build-stamp.js';
import type { IProjectInfo, IStackInfo, StackStartReview } from '../../src/shared/dto/project.js';
import type { SystemPairProject } from '../../src/shared/dto/runtime-update.js';
import { forwardHost, fixtureInfrastructure, checkFixtureInfrastructure } from './transition-owned.js';

type Site = { account: string; instance: string; state: string; run(args: string[]): Promise<any> };
type Builds = { a: string; b: string; c: string; operator: string };
type Binding = Omit<SystemPairProject, 'definitionSha256'>;
const root = '/var/lib/omnitron-transition/fixture';
const projects = ['transition-alpha', 'transition-beta'];
const companion = root + '/native/fixture/timer';
const encode = (value: unknown) => JSON.stringify(value) + '\n';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

async function assertGuest(site: Site) {
  assert.ok(process.platform === 'linux' && process.arch === 'x64' && process.getuid?.() && process.geteuid?.() === process.getuid() &&
    process.env['CI'] === 'true' && process.env['GITHUB_ACTIONS'] === 'true' &&
    process.env['RUNNER_ENVIRONMENT'] === 'github-hosted', 'Disposable Linux CI guest required');
  assert.ok((await fs.stat('/run/systemd/system')).isDirectory());
  assert.match(site.account, /^omniqa[a-f0-9]{8}$/);
  assert.equal(site.instance, '/var/lib/' + site.account + '/.omnitron');
  assert.equal(site.state, site.instance);
  const base = path.dirname(root);
  assert.equal(await fs.realpath(base), base);
  const stat = await fs.lstat(base);
  assert.ok(stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o022));
}

/** No setup or recovery path replaces an existing tree, registry or application. */
function installer(engine: ExecutionEngine) {
  async function sudo(command: 'mkdir' | 'install', args: string[]) {
    await engine.execute({ command: '/usr/bin/sudo', args: ['-n', '--', '/usr/bin/' + command, ...args],
      adapter: 'local', shell: false, timeout: 30_000, envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  }
  return {
    async mkdir(directory: string) {
      assert.ok(directory === root || (directory.startsWith(root + '/') && path.resolve(directory) === directory));
      await sudo('mkdir', ['-m', '0755', '--', directory]);
      const stat = await fs.lstat(directory);
      assert.ok(stat.uid === 0 && stat.isDirectory() && !(stat.mode & 0o022) && await fs.realpath(directory) === directory);
    },
    async file(source: string, destination: string) {
      assert.ok(destination.startsWith(root + '/') && path.resolve(destination) === destination);
      const sha = await sha256File(source);
      const executable = destination === companion && source === '/usr/bin/sleep';
      await sudo('install', ['-m', executable ? '0555' : '0444', '--', source, destination]);
      const stat = await fs.lstat(destination);
      assert.ok(stat.uid === 0 && stat.isFile() && !(stat.mode & 0o222));
      assert.equal(await sha256File(destination), sha);
      return sha;
    },
  };
}

async function stage(site: Site, name: string, temp: string, revision: string, install: ReturnType<typeof installer>) {
  const tree = path.join(temp, name), service = path.join(tree, 'service');
  await fs.mkdir(service, { recursive: true });
  const config = {
    project: name,
    stacks: { local: { type: 'local', apps: ['worker'], ...fixtureInfrastructure(name), watch: false } },
    apps: [{ name: 'worker', cwd: '.', script: './worker.js', enabled: true, watch: false, restartPolicy: { enabled: false },
      readiness: { intervalMs: 1000, probes: [{ name: 'cycle', type: 'heartbeat',
        file: path.join(site.instance, name + '.heartbeat.json'), maxAgeMs: 15_000 }] } }],
  };
  await fs.writeFile(path.join(service, 'package.json'), encode({ name, private: true, type: 'module',
    ...(name === projects[0] && { companion }) }));
  await fs.writeFile(path.join(service, 'omnitron.config.js'), 'export default ' + encode(config));
  await fs.copyFile(new URL('./transition-worker.js', import.meta.url), path.join(service, 'worker.js'));
  await fs.writeFile(path.join(service, 'input.txt'), name + '\n');
  const files = await releaseFileHashes(tree);
  const manifest = encode({ profile: 'transition-release/1', revision, files });
  await fs.writeFile(path.join(tree, 'release.json'), manifest);
  const archive = path.join(temp, name + '.tgz');
  await writePortableArchive(tree, archive, { exclusive: true, regularFilesOnly: true });
  const artifact = await install.file(archive, path.join(root, name + '.tgz'));
  const directory = path.join(root, 'releases', revision + '-' + artifact.slice(0, 12));
  const registeredDirectory = path.join(directory, 'service');
  const delivery = encode({ schema: 2, revision, artifact });
  await fs.writeFile(path.join(tree, 'delivery.json'), delivery);
  await install.mkdir(directory);
  await install.mkdir(registeredDirectory);
  for (const [relative, digest] of Object.entries({ ...files, 'release.json': hash(manifest), 'delivery.json': hash(delivery) })) {
    assert.equal(await install.file(path.join(tree, relative), path.join(directory, relative)), digest);
  }
  return { stack: name + '/local', path: registeredDirectory, directory, registeredDirectory,
    artifact, manifestSha256: hash(manifest), deliverySha256: hash(delivery) };
}

async function registry(site: Site) {
  const result: { online: boolean; projects: IProjectInfo[] } = await site.run(['project', 'list']);
  assert.equal(result.online, true);
  return result.projects;
}

async function observation(site: Site, project: string) {
  const info: IStackInfo = await site.run(['stack', 'status', project, 'local']);
  assert.equal(info.name, 'local');
  assert.equal(info.type, 'local');
  assert.equal(info.status, 'running');
  checkFixtureInfrastructure(info);
  assert.equal(info.config.watch, false);
  assert.ok(!Object.hasOwn(info, 'selectedRelease'));
  assert.equal(info.apps.length, 1);
  const app = info.apps[0]!;
  assert.equal(app.handleKey, project + '/local/worker');
  assert.ok(app.pid && app.generation && app.status === 'online' && app.restarts === 0);
  assert.ok(app.release?.state === 'unreported' && app.release.releaseId === undefined);
  const health = info.health;
  assert.ok(health?.status === 'healthy' && health.observedAt && app.health === 'healthy');
  assert.equal(health.apps.length, 1);
  const sample = health.apps[0]!;
  assert.ok(sample.status === 'healthy' && sample.checks.every(row => row.status === 'pass') &&
    sample.checks.some(row => row.name === 'cycle: project input'));
  return { project, name: app.handleKey, pid: app.pid, generation: app.generation, review: info.infrastructureReview,
    observedAt: health.observedAt };
}

/** Observe two fresh, generation-bound worker heartbeats. */
export async function verifyTransitionProjects(site: Site) {
  await assertGuest(site);
  const first = [];
  for (const name of projects) first.push(await observation(site, name));
  await delay(1100);
  const current = [];
  for (const { observedAt, ...identity } of first) {
    const next = await observation(site, identity.project);
    const { observedAt: at, ...now } = next;
    assert.deepEqual(now, identity);
    assert.ok(Date.parse(at) > Date.parse(observedAt));
    current.push(next);
  }
  return current;
}

// Cold owners load the first registered project. Register through the original
// release before its first boot, leaving both stacks disabled until reviewed.
export async function registerTransitionProjects(site: Site, build: Builds) {
  await assertGuest(site);
  const operator = readBuildStamp(path.join(build.operator, 'packages/0/dist'));
  assert.ok(operator && !operator.dirty && /^[0-9a-f]{40}$/.test(operator.commit));
  assert.equal(operator.commit, process.env['OPERATOR']);
  const engine = new ExecutionEngine({ quiet: true, enableEvents: false });
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'transition-projects-'));
  try {
    const install = installer(engine);
    await install.mkdir(root);
    await install.mkdir(root + '/releases');
    await install.mkdir(root + '/native');
    await install.mkdir(root + '/native/fixture');
    await install.file('/usr/bin/sleep', companion);
    const staged = new Map<string, Omit<Binding, 'acceptanceSha256'>>();
    for (const name of projects) {
      const binding = await stage(site, name, temp, operator.commit, install);
      staged.set(name, binding);
      await site.run(['project', 'add', name, binding.path]);
    }
    return { staged, operator };
  } finally {
    await engine.dispose();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function installTransitionProjects(site: Site, registration: Awaited<ReturnType<typeof registerTransitionProjects>>): Promise<Binding[]> {
  await assertGuest(site);
  const { staged, operator } = registration;
  const initial = await registry(site);
  assert.equal(initial.length, projects.length);
  const engine = new ExecutionEngine({ quiet: true, enableEvents: false });
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'transition-observations-'));
  try {
    const install = installer(engine);
    const reviews = new Map<string, string>();
    for (const name of projects) {
      const registered = initial.find(item => item.name === name);
      assert.equal(registered?.path, staged.get(name)!.path);
      assert.deepEqual(registered?.enabledStacks, []);
      if (forwardHost()) {
        // Provision in the ordinary stack owner, then bind the verified
        // preservation policy. Only the imported third stack keeps reconciliation.
        const result = await site.run(['stack', 'start', name, 'local', '--working-tree',
          '--infrastructure', 'reconcile']);
        assert.equal(result.outcome, 'confirmed');
        assert.equal(result.online, 1);
        assert.equal(result.infrastructureMode, 'reconcile');
        assert.equal(result.infrastructure.ready, true);
        const stop = ['stack', 'stop', name, 'local', '--keep-infrastructure'];
        const preview = await site.run([...stop, '--dry-run']);
        assert.equal(preview.keepInfrastructure, true);
        assert.match(preview.digest, /^[a-f0-9]{64}$/);
        assert.equal(preview.targets.length, 1);
        assert.equal(preview.targets[0].containers.length, 1);
        const stopped = await site.run([...stop, '--review', preview.digest]);
        assert.equal(stopped.action, 'stopped');
        assert.equal(stopped.operation.keepInfrastructure, true);
      }
      const start = ['stack', 'start', name, 'local', '--working-tree', '--infrastructure', 'preserve'];
      const review: StackStartReview = await site.run([...start, '--dry-run']);
      assert.deepEqual(review.selection, { workingTree: true });
      assert.equal(review.targets.length, 1);
      assert.equal(review.targets[0]?.infrastructure?.containers.length, forwardHost() ? 1 : 0);
      assert.ok(review.digest && /^[a-f0-9]{64}$/.test(review.digest));
      reviews.set(name, review.digest);
      const result = await site.run([...start, '--review', review.digest]);
      assert.equal(result.outcome, 'confirmed');
      assert.equal(result.online, 1);
    }
    const registrations = await registry(site);
    assert.equal(registrations.length, projects.length);
    const evidence: Binding[] = [];
    for (const observed of await verifyTransitionProjects(site)) {
      const name = observed.project;
      const binding = staged.get(name)!;
      const registration = registrations.find(item => item.name === name);
      assert.equal(registration?.path, binding.path);
      assert.deepEqual(registration?.enabledStacks, ['local']);
      assert.equal(observed.review, reviews.get(name));
      const acceptance = name + '.acceptance.json';
      await fs.writeFile(path.join(temp, acceptance), encode({ protocol: 1, account: site.account, revision: operator.commit,
        ...binding, ...observed, acceptedAt: new Date().toISOString() }), { flag: 'wx' });
      evidence.push({ ...binding, acceptanceSha256: await install.file(path.join(temp, acceptance), path.join(root, acceptance)) });
    }
    return evidence;
  } finally {
    await engine.dispose();
    await fs.rm(temp, { recursive: true, force: true });
  }
}
