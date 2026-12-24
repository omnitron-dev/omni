import assert from 'node:assert/strict';
import { forwardHost, checkFixtureInfrastructure } from './transition-owned.js';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ExecutionEngine } from '@xec-sh/core';
import type { LoadedRelease } from '../../src/release/load.js';
import { sha256File } from '../../src/release/portable-archive.js';
import { readBuildStamp } from '../../src/shared/build-stamp.js';
import type { IProjectInfo, IStackInfo, SelectedRelease, StackStartReview } from '../../src/shared/dto/project.js';
import { buildTransitionPayload, transitionImport as project } from './transition-release-build.js';

type Site = { account: string; instance: string; state: string; run(args: string[]): Promise<any> };
type Builds = { a: string; b: string; c: string; operator: string };
type Proof = { producer: SelectedRelease; consumer: SelectedRelease; artifactSha256: string; checkout: string; commit: string };
const installed = new WeakMap<Site, Proof>();
const base = '/var/lib/omnitron-transition';

async function assertGuest(site: Site) {
  const env = process.env;
  assert(process.platform === 'linux' && process.arch === 'x64' && process.getuid?.() && process.geteuid?.() === process.getuid() &&
    env['CI'] === 'true' && env['GITHUB_ACTIONS'] === 'true' && env['RUNNER_ENVIRONMENT'] === 'github-hosted' &&
    env['GITHUB_REPOSITORY'] === 'omnitron-dev/omni' && env['GITHUB_REF'] === 'refs/heads/main' &&
    env['GITHUB_WORKFLOW'] === 'Qualify an isolated system service transition' && /^\d+$/.test(env['GITHUB_RUN_ID'] ?? ''),
  'Disposable GitHub-hosted transition job required');
  assert.equal((await fs.readFile('/proc/1/comm', 'utf8')).trim(), 'systemd');
  assert.match(site.account, /^omniqa[a-f0-9]{8}$/);
  assert.equal(site.instance, '/var/lib/' + site.account + '/.omnitron');
  assert.equal(site.state, site.instance);
  const stat = await fs.lstat(base);
  assert.ok(stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o022) && await fs.realpath(base) === base);
}

async function registry(site: Site) {
  const result: { online: boolean; projects: IProjectInfo[] } = await site.run(['project', 'list']);
  assert.equal(result.online, true);
  return result.projects;
}

// Both repositories belong to the throwaway service account. Only the consumer
// is registered. Its checkout has no runnable application or build output.
function guestFiles(site: Site, engine: ExecutionEngine, temp: string) {
  const home = path.dirname(site.instance);
  async function user(command: 'git' | 'mkdir' | 'install' | 'sha256sum' | 'realpath', ...args: string[]) {
    const result = await engine.execute({ adapter: 'local', command: '/usr/bin/sudo',
      args: ['-n', '-u', site.account, '--', '/usr/bin/env', '-i', '-C', home, 'HOME=' + home,
        'PATH=/usr/bin:/bin', 'LC_ALL=C', '/usr/bin/' + command, ...args],
      shell: false, timeout: 30_000, envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    return result.stdout.trim();
  }
  let serial = 0;
  async function copy(from: string, to: string) {
    assert.ok(path.resolve(to) === to && to.startsWith(home + '/'));
    const bridge = path.join(temp, 'transfer-' + ++serial);
    const digest = await sha256File(from);
    await fs.copyFile(from, bridge, constants.COPYFILE_EXCL);
    await fs.chmod(bridge, 0o444);
    await user('install', '-m', '0600', '--', bridge, to);
    assert.equal(await user('sha256sum', '--', to), digest + '  ' + to);
  }
  return {
    async checkout(name: string, source: string, files: string[]) {
      const directory = path.join(home, name);
      await user('mkdir', '-m', '0700', '--', directory);
      const git = (...args: string[]) => user('git', '-C', directory, '-c', 'core.hooksPath=/dev/null', ...args);
      await git('init', '--quiet', '--initial-branch=main');
      for (const file of files) await copy(path.join(source, file), path.join(directory, file));
      await git('add', '--', ...files);
      await git('-c', 'user.name=Transition fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', name);
      assert.equal(await git('status', '--porcelain'), '');
      const commit = await git('rev-parse', 'HEAD');
      const manifestBlob = await git('rev-parse', 'HEAD:package.json');
      assert.match(commit, /^[0-9a-f]{40}$/);
      assert.match(manifestBlob, /^[0-9a-f]{40}$/);
      return { directory, commit, manifestBlob };
    },
    async deliver(release: LoadedRelease) {
      const releases = path.join(site.instance, 'releases');
      await user('mkdir', '-p', '-m', '0700', '--', releases);
      assert.equal(await user('realpath', '-e', releases), releases);
      const target = path.join(releases, release.id);
      await user('mkdir', '-m', '0700', '--', target, target + '/artifacts');
      assert.equal(release.files.length, 1);
      const archive = release.files[0]!.path;
      await copy(archive, path.join(target, 'artifacts', path.basename(archive)));
      await copy(path.join(release.root, 'manifest.json'), target + '/manifest.json');
    },
  };
}

async function buildRelease(site: Site, builds: Builds, temp: string, guest: ReturnType<typeof guestFiles>): Promise<Proof> {
  assert.deepEqual(builds, { a: base + '/a', b: base + '/b', c: base + '/c', operator: base + '/operator' });
  const dist = path.join(builds.operator, 'packages/0/dist');
  const stamp = readBuildStamp(dist);
  assert.ok(stamp && !stamp.dirty && /^[0-9a-f]{40}$/.test(stamp.commit));
  assert.equal(stamp.commit, process.env['OPERATOR']);
  const { version } = JSON.parse(await fs.readFile(path.join(dist, '../package.json'), 'utf8'));
  assert.ok(typeof version === 'string' && version.length);
  // Run the build libraries from the exact sealed operator identified in the manifests.
  const load = (name: string) => import(pathToFileURL(path.join(dist, name + '.js')).href);
  const { ArtifactBuilder } = await load('project/artifact-builder') as typeof import('../../src/project/artifact-builder.js');
  const { assembleManifest } = await load('release/builder') as typeof import('../../src/release/builder.js');
  const { loadRelease } = await load('release/load') as typeof import('../../src/release/load.js');
  const { importReleaseArtifacts } = await load('release/import-artifacts') as typeof import('../../src/release/import-artifacts.js');
  const { targetRuntime } = await load('release/target-runtime') as typeof import('../../src/release/target-runtime.js');
  const { extractFrozenArchive, verifyFrozenApplication } = await load('release/frozen-installation') as typeof import('../../src/release/frozen-installation.js');
  const target = await targetRuntime();
  assert.equal(target.executableSha256, await sha256File(base + '/node'));
  const result = await buildTransitionPayload({
    ArtifactBuilder, assembleManifest, loadRelease, importReleaseArtifacts, extractFrozenArchive, verifyFrozenApplication,
  }, { version, target, framework: stamp.commit, temp, instance: site.instance, checkout: guest.checkout });
  const { producer, consumer, artifactSha256, checkout, commit } = result;
  await guest.deliver(producer);
  await guest.deliver(consumer);
  const selected = ({ id, manifestSha256 }: LoadedRelease) => ({ id, manifestSha256 });
  return { producer: selected(producer), consumer: selected(consumer), artifactSha256, checkout, commit };
}

async function observation(site: Site, proof: Proof) {
  const info: IStackInfo = await site.run(['stack', 'status', project, 'local']);
  assert.equal(info.type, 'local');
  assert.equal(info.status, 'running');
  checkFixtureInfrastructure(info, true);
  assert.equal(info.config.watch, false);
  assert.deepEqual(info.selectedRelease, proof.consumer);
  assert.equal(info.apps.length, 1);
  const app = info.apps[0]!;
  assert.equal(app.handleKey, project + '/local/worker');
  assert.ok(app.pid && app.generation && app.status === 'online' && app.restarts === 0);
  const receipt = app.release;
  assert.ok(receipt?.state === 'confirmed');
  assert.equal(receipt.basis, 'verified-launch');
  assert.equal(receipt.launchId, app.generation);
  assert.equal(receipt.releaseId, proof.producer.id);
  assert.equal(receipt.manifestSha256, proof.producer.manifestSha256);
  assert.equal(receipt.artifactSha256, proof.artifactSha256);
  assert.deepEqual(receipt.consumer, { releaseId: proof.consumer.id, manifestSha256: proof.consumer.manifestSha256, app: 'worker' });
  const health = info.health;
  assert.ok(health?.status === 'healthy' && health.observedAt && app.health === 'healthy');
  assert.equal(health.apps.length, 1);
  const sample = health.apps[0]!;
  assert.ok(sample.status === 'healthy' && sample.checks.every(row => row.status === 'pass') &&
    sample.checks.some(row => row.name === 'cycle: project input'));
  return { project, name: app.handleKey, pid: app.pid, generation: app.generation, review: info.infrastructureReview,
    producer: proof.producer, consumer: proof.consumer, artifactSha256: proof.artifactSha256, commit: proof.commit,
    observedAt: health.observedAt };
}

export async function verifyTransitionRelease(site: Site) {
  await assertGuest(site);
  const proof = installed.get(site);
  assert.ok(proof, 'Expected the release installed in this rehearsal');
  const registration = (await registry(site)).find(row => row.name === project);
  assert.equal(registration?.path, proof.checkout);
  assert.deepEqual(registration?.enabledStacks, ['local']);
  const { observedAt, ...first } = await observation(site, proof);
  await delay(1100);
  const second = await observation(site, proof);
  const { observedAt: at, ...next } = second;
  assert.deepEqual(next, first);
  assert.ok(Date.parse(at) > Date.parse(observedAt));
  return second;
}

export async function installTransitionRelease(site: Site, builds: Builds) {
  await assertGuest(site);
  assert.deepEqual((await registry(site)).map(row => row.name).sort(), ['transition-alpha', 'transition-beta']);
  const engine = new ExecutionEngine({ quiet: true, enableEvents: false });
  const temp = await fs.mkdtemp('/tmp/omnitron-transition-release-');
  let proof: Proof;
  try {
    // Only the neutral transfer files need to be readable by the service account.
    await fs.chmod(temp, 0o711);
    proof = await buildRelease(site, builds, temp, guestFiles(site, engine, temp));
  } finally {
    try { await engine.dispose(); } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
  await site.run(['project', 'add', project, proof.checkout]);
  for (const action of ['prepare-release', 'check-release']) {
    const result = await site.run(['stack', action, project, 'local', proof.consumer.id]);
    assert.equal(result.ok, true);
    if (action === 'prepare-release') assert.equal(result.prepared, true);
  }
  if (forwardHost()) {
    const result = await site.run(['stack', 'start', project, 'local', '--release', proof.consumer.id,
      '--infrastructure', 'reconcile']);
    assert.equal(result.outcome, 'confirmed');
    assert.equal(result.online, 1);
    installed.set(site, proof);
    return verifyTransitionRelease(site);
  }
  const start = ['stack', 'start', project, 'local', '--release', proof.consumer.id, '--infrastructure', 'preserve'];
  const review: StackStartReview = await site.run([...start, '--dry-run']);
  assert.deepEqual(review.selection, { release: proof.consumer.id });
  assert.equal(review.targets.length, 1);
  assert.deepEqual(review.targets[0]?.infrastructure?.containers, []);
  assert.ok(review.digest && /^[a-f0-9]{64}$/.test(review.digest));
  const result = await site.run([...start, '--review', review.digest]);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.online, 1);
  installed.set(site, proof);
  const evidence = await verifyTransitionRelease(site);
  assert.equal(evidence.review, review.digest);
  return evidence;
}
