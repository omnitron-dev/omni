import '@xec-sh/cli/globals';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { parsePairPlan } from '../../src/commands/systemd-pair-plan.js';
import type { SystemPairProject } from '../../src/shared/dto/runtime-update.js';
import { assertChangedSite, assertHotHandoff, nativeEffects, observeTransitionSite, receiptSummary,
  type Native } from './transition-evidence.js';
import { forwardHost } from './transition-owned.js';
import { verifyTransitionProjects } from './transition-project.js';
import type { setupTransitionSite } from './transition-site.js';

type Site = Awaited<ReturnType<typeof setupTransitionSite>>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const mark = (stage: string) => console.log(JSON.stringify({ stage, at: new Date().toISOString() }));
const identity = /^[a-f0-9]{64}$/;

// Bind a real write on each isolated stack to its original image, full Docker
// identity and start time. No container may be replaced, restarted or adopted.
async function witness(containers: { id: string; name: string }[]) {
  assert(forwardHost() && containers.length === 3);
  const docker = async (...args: string[]) => {
    const result = await $.execute({ command: '/usr/bin/docker', args, adapter: 'local', shell: false,
      envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 30_000, nothrow: true });
    assert(result.ok && !result.stderr && !result.signal && !result.aborted, 'Docker did not confirm the isolated observation');
    return result.stdout.trim();
  };
  const image = await docker('image', 'inspect', '--format', '{{.Id}}', 'redis:7-alpine');
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const seeds = containers.map(() => randomUUID());
  const observe = async (write: boolean) => {
    assert.deepEqual((await docker('ps', '--all', '--quiet', '--no-trunc')).split('\n').sort(),
      containers.map(c => c.id).sort());
    const state = [];
    for (const [index, { id, name }] of containers.entries()) {
      assert.match(id, identity);
      const rows = JSON.parse(await docker('container', 'inspect', id));
      assert.equal(rows.length, 1);
      const item = rows[0];
      const project = item.Config.Labels['omnitron.project'];
      assert(['transition-alpha', 'transition-beta', 'transition-import'].includes(project));
      assert.equal(item.Config.Labels['omnitron.stack'], 'local');
      assert.equal(item.Config.Labels['omnitron.service'], 'redis');
      assert.equal(item.Id, id);
      assert.equal(item.Name, '/' + name);
      assert.equal(item.Image, image);
      assert.equal(item.State.Status, 'running');
      assert.equal(item.State.Health.Status, 'healthy');
      assert.equal(item.RestartCount, 0);
      const command = ['exec', id, 'redis-cli', '--raw'];
      const key = 'system-transition:' + project;
      if (write) assert.equal(await docker(...command, 'SET', key, seeds[index]!, 'NX'), 'OK');
      assert.equal(await docker(...command, 'GET', key), seeds[index]);
      state.push({ id, name, project, started: item.State.StartedAt, mounts: item.Mounts, value: seeds[index] });
    }
    assert.equal(new Set(state.map(row => row.project)).size, 3);
    return digest(state);
  };
  const resources = await observe(true);
  return { resources, image: image.slice(7), verify: async () => assert.equal(await observe(false), resources) };
}

export async function exerciseForward(site: Site, projects: Omit<SystemPairProject, 'definitionSha256'>[],
  started: string, builds: Native[], node: string, cli: string,
  // Keep the verifier in the same tsImport context as the release it recorded.
  verifyTransitionRelease: typeof import('./transition-release.js').verifyTransitionRelease) {
  assert(forwardHost());
  const [a, b, c] = builds;
  assert(a && b && c && builds.length === 3);
  const observer = observeTransitionSite(site, a, b, c, true);
  const prior = await observer.read(false, false);
  await site.switchBackend(true);
  const { plan, revision, host, hostReview } = await observer.plan(projects, started);
  assertHotHandoff(prior.host, host);
  const binding = parsePairPlan(plan, hostReview);
  assert.equal(binding.previousBackend, b.runtime);
  assert.equal(binding.projects?.length, 2);
  const storage = await witness(binding.resources.containers);
  const payload = async () => {
    await verifyTransitionProjects(site);
    const { producer, consumer, artifactSha256, commit } = await verifyTransitionRelease(site);
    return digest({ producer, consumer, artifactSha256, commit });
  };
  const expectedPayload = await payload();
  const selector = async () => {
    const installation = await site.run(['backend', 'installation']);
    assert.equal(installation.activation, null);
    assert.equal(installation.selection.current, c.runtime);
    assert.equal(installation.selection.bootstrap, c.runtime);
    assert.equal(installation.selection.revision, revision);
    return digest(installation.selection);
  };
  const pinned = await selector();
  const input = path.join(process.env['RUNNER_TEMP']!, 'forward-plan.json');
  const file = '/var/lib/omnitron-transition/forward-plan.json';
  await fs.writeFile(input, JSON.stringify(plan), { mode: 0o600, flag: 'wx' });
  await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
  await $.execute({ command: '/usr/bin/sudo', adapter: 'local', shell: false,
    args: ['-n', '--', '/usr/bin/install', '-m', '0600', '--', input, file] });

  const dispatch = async (operation: 'prepare' | 'apply' | 'reconcile' | 'review-forward' | 'resume-forward' | 'verify-forward',
    phase: 'prepared' | 'forward-prepared' | 'accepted' | 'refused', review?: string, recovery?: string): Promise<string> => {
    mark('forward-' + operation + '-' + phase);
    const result = await $.execute({ command: '/usr/bin/sudo', shell: false, adapter: 'local', timeout: 900_000, nothrow: true,
      args: ['-n', '--', '/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
        node, cli, '--json', 'service', 'system-transition', operation, '--account', site.account,
        '--instance', site.instance, '--state', site.state, '--revision', String(revision),
        '--plan', file, '--host-review', hostReview, ...(review ? ['--review', review] : []),
        ...(recovery ? ['--recovery-review', recovery] : [])] });
    assert(!result.aborted && !result.signal, 'Lost isolated operator response');
    if (phase === 'refused') {
      assert.equal(result.exitCode, 1);
      assert(result.stderr.split('\n').some(line => line.startsWith('{"ok":false,') && JSON.parse(line).ok === false));
      return '';
    }
    if (result.exitCode !== 0) {
      const location = result.stderr.match(/(?:worker|idle|forward|result) system[a-z-]+:\d+/)?.[0];
      throw Error('Isolated operator rejected ' + operation + (location ? ' at ' + location : ''));
    }
    const { ok, data } = JSON.parse(result.stdout);
    assert.equal(ok, true);
    assert.equal(data.hostReview, hostReview);
    assert.equal(data.phase, phase);
    assert.deepEqual([...data.stacks].sort(), host.stacks);
    assert.equal(data.containers, 3);
    assert.equal(data.applications, 3);
    assert.match(data.review, identity);
    if (recovery) assert.equal(data.review, recovery);
    return data.review;
  };

  const original = await dispatch('prepare', 'prepared');
  assert.deepEqual(nativeEffects(await site.nativeReceipt(original), original, hostReview), []);
  await dispatch('apply', 'refused', original);
  const native = await site.nativeReceipt(original);
  const effects = nativeEffects(native, original, hostReview);
  assert.equal(effects.length, 7);
  assert(effects.every(item => item.completed));
  const held = await site.receipt();
  const refusal = receiptSummary(held, original);
  assert.equal(refusal.phase, 'recovery-required');
  assert.equal(refusal.original, 'infrastructure');
  assert.equal(refusal.recovery, 'infrastructure-drift');
  assert(!refusal.restoreAttempted && !refusal.retirementRecorded);
  const replacement = await observer.read(true);
  assertChangedSite(host, replacement.host);
  await storage.verify();
  assert.equal(await payload(), expectedPayload);
  const { blocked, waitIdle } = await site.losePair(original, replacement.host.pids);
  const unchanged = async () => {
    assert.equal(sha(await site.nativeReceipt(original)), sha(native));
    assert.equal(sha(await site.receipt()), sha(held));
  };
  await dispatch('reconcile', 'refused', original);
  await unchanged();
  await waitIdle();
  const successor = await dispatch('review-forward', 'forward-prepared', original);
  assert.notEqual(successor, original);
  const prepared = await site.forwardMarker(successor, 'prepared', true);
  await site.forwardMarker(successor, 'authorized', false);
  await site.forwardMarker(successor, 'accepted', false);
  const wrong = (successor[0] === '0' ? '1' : '0') + successor.slice(1);
  await waitIdle();
  await dispatch('resume-forward', 'refused', original, wrong);
  await unchanged();
  await site.forwardMarker(wrong, 'authorized', false);
  await site.forwardMarker(successor, 'authorized', false);
  await storage.verify();
  await waitIdle();
  await dispatch('resume-forward', 'accepted', original, successor);
  const accepted = await site.receipt();
  assert.equal(receiptSummary(accepted, successor).phase, 'accepted');
  const serving = await observer.read(true);
  assertChangedSite(host, serving.host);
  assertChangedSite(replacement.host, serving.host);
  assert.equal(serving.host.pids.owner, blocked.owner);
  assert.equal(serving.host.pids.guardian, blocked.guardian);
  const verify = async () => {
    assert.equal(await site.forwardMarker(successor, 'prepared', true), prepared);
    assert.equal(await site.forwardMarker(successor, 'authorized', true), prepared);
    assert.equal(await site.forwardMarker(successor, 'accepted', true), digest(JSON.parse(accepted)));
    assert(isDeepStrictEqual(await observer.read(true), serving), 'Serving generations changed');
    assert.equal(await selector(), pinned);
    assert.equal(sha(await site.nativeReceipt(original)), sha(native));
    assert.equal(sha(await site.historicReceipt(original)), sha(held));
    assert.equal(sha(await site.receipt()), sha(accepted));
    assert.equal(await payload(), expectedPayload);
    await storage.verify();
  };
  await verify();
  await dispatch('verify-forward', 'accepted', original, successor);
  await verify();
  mark('verified-forward-recovery');
  return { hostReview, original, successor, native: sha(native), held: sha(held), accepted: sha(accepted),
    selector: pinned, resources: storage.resources, image: storage.image, payload: expectedPayload,
    before: digest(host), replacement: digest(replacement), blocked: digest(blocked), serving: digest(serving),
    revision, stacks: host.stacks.length, applications: host.apps.length, containers: binding.resources.containers.length,
    effects: effects.length, originalRefused: true, bothReplaced: true, startupHeld: true, staleReviewDenied: true,
    acceptedTwice: true, nativeUnchanged: true };
}
