import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
import { reviewUserSite } from './user-deploy-site.js';

const { BACKEND_ACTIVITY_COUNTERS } = await tsImport('../../apps/omnitron/src/shared/dto/backend.ts', import.meta.url);
const { stackStopReview } = await tsImport('../../apps/omnitron/src/project/stack-stop-review.ts', import.meta.url);
const sha = value => createHash('sha256').update(value).digest('hex');
function site() {
  const nodeId = randomUUID(), handle = 'example/deployed/api';
  const remote = { project: 'example', stack: 'test' };
  const runtimeScope = { project: 'example', stack: 'deployed' };
  const release = { id: 'release-one', manifestSha256: sha('manifest') };
  const policy = { ...remote, runtimeScope, placement: { recipient: { nodeId } }, sourceCommit: 'a'.repeat(40),
    targetCommit: 'c'.repeat(40), version: '0.4.47', release };
  const endpoint = 'example.invalid:9700';
  const versions = { backend: policy.version, owner: '0.4.44', guardian: '0.4.44' };
  const name = 'api', generation = randomUUID(), ownerId = randomUUID(), now = Date.now();
  const checks = [{ status: 'pass', name: 'available' }];
  const host = { nodeId, target: 'host', version: policy.version, errors: [], pid: 11, build: { commit: policy.targetCommit, dirty: false },
    appsTotal: 1, appsOnline: 1, roles: Object.fromEntries(Object.keys(versions).map((role, i) => [role, {
      version: versions[role], commit: role === 'backend' ? policy.targetCommit : policy.sourceCommit, dirty: false, pid: 11 + i,
    }])), execution: { mode: 'resident', handoffSupported: true, phase: 'active', epoch: 3, owner: { id: ownerId, pid: 12 },
      recovery: { status: 'ready' }, observedAgeMs: 25, connection: { status: 'connected', observedAt: new Date(now - 25).toISOString() },
      blockers: Object.fromEntries([...BACKEND_ACTIVITY_COUNTERS, 'backupOperations'].map(k => [k, 0])),
      supervision: { type: 'independent', ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service', guardianPid: 13 } },
    apps: [{ name: handle, generation, pid: 14, instances: 1, mode: 'classic', restarts: 0, status: 'online', critical: true,
      release: { state: 'confirmed', artifactSha256: sha('artifact'), treeSha256: sha('tree'), launchId: generation, releaseId: release.id,
        manifestSha256: release.manifestSha256 } }],
    health: { overall: 'healthy', timestamp: now, daemon: { status: 'healthy', indicators: checks },
      apps: { [handle]: { status: 'healthy', checks, generation } } } };
  const containers = ['redis', 'gateway'].map(s => ({ name: 'example-test-' + s, id: sha(s) }));
  const status = { name: remote.stack, runtimeScope: remote, type: 'remote', status: 'running', selectedRelease: release,
    config: { type: 'remote', nodes: [{ nodeId, host: 'example.invalid', port: 9700 }] },
    nodes: [{ connected: true, host: 'example.invalid', port: 9700 }],
    placements: [{ nodeKey: endpoint, appsObserved: true, infrastructureObserved: true, errors: [] }],
    launchConfirmation: { ...release, nodeId }, apps: [{ ...host.apps[0], name, handleKey: handle, health: 'healthy' }],
    infrastructureMode: 'preserve', infrastructureReview: sha('start'), infrastructure: { ready: true,
      services: Object.fromEntries(containers.map(c => [c.name, { containerId: c.id, containerName: c.name, nodeKey: endpoint,
        nativeStatus: 'running', status: 'running', health: 'healthy', startedAt: new Date(now - 120_000).toISOString(),
        healthCheck: { completedAt: new Date(now - 5000).toISOString(), exitCode: 0 } }])) },
    health: { status: 'healthy', apps: [{ checks, name, node: endpoint, status: 'healthy' }] } };
  const start = { ...remote, protocol: 1, infrastructure: 'preserve', digest: sha('start'),
    preservation: { status: 'verified', verified: 1, total: 1, matches: true },
    selection: { release: release.id, preparedSource: sha('source'), nodeId },
    targets: [{ node: endpoint, infrastructure: { protocol: 1, mode: 'preserve', digest: sha('infra'), scope: remote,
      checks: containers.map(c => ({ resource: c.name, state: 'pass' })), containers } }] };
  const inventory = { ...remote, protocol: 1, applications: true, keepInfrastructure: true, definition: sha('definition'),
    execution: { ...runtimeScope, revision: 22, phase: 'running', apps: [{ name: handle, generation }] }, containers };
  const stop = stackStopReview(remote, [{ node: endpoint, inventory }], true);
  const local = stackStopReview(runtimeScope, [{ node: 'local', inventory }], true);
  const commands = [];
  const tx = { remote: host, status, start, stop, 'check-release': { ...remote, release: release.id, ok: true } };
  const run = async (result, before, change) => {
    let i = 0;
    const call = async argv => {
      commands.push(argv.join(' '));
      if (['start', 'stop'].includes(argv[1])) assert.ok(argv.includes('--dry-run'));
      const data = structuredClone(tx[argv[0] === 'remote' ? 'remote' : argv[1]]);
      if (argv[0] === 'remote' && i) data.health.timestamp++;
      change?.(data, i);
      ++i;
      return data;
    };
    return reviewUserSite({ policy, result, before, call });
  };
  const replace = () => {
    const next = { ownerId: randomUUID(), epoch: 5, ownerPid: 32, backendPid: 31, guardianPid: 33 };
    host.execution.owner = { id: next.ownerId, pid: next.ownerPid };
    host.execution.supervision.guardianPid = next.guardianPid;
    host.execution.epoch = next.epoch;
    host.pid = next.backendPid;
    for (const role of Object.keys(host.roles)) Object.assign(host.roles[role], { pid: next[role + 'Pid'],
      version: policy.version, commit: policy.targetCommit });
    const fresh = randomUUID();
    for (const app of [host.apps[0], status.apps[0]]) Object.assign(app, { generation: fresh, pid: 34, release: { ...app.release, launchId: fresh } });
    host.health.apps[handle].generation = fresh;
    return { generation: next, action: 'apply', coldReview: sha('cold'), review: sha('review'), commandId: sha('cmd') };
  };
  return { commands, stop, local, run, replace, status, host };
}

test('joins A/A/C, real registered stop and retained local review, then accepts the same release on C/C/C', async () => {
  const f = site();
  const before = await f.run();
  assert.notEqual(f.local.digest, f.stop.digest);
  assert.equal(before.stackReviews[0].digest, f.local.digest);
  assert.equal(before.stackReviews[0].stack, 'example/deployed');
  assert.deepEqual(before.stackReviews[0].managed, {
    origin: { project: 'example', stack: 'test' },
    release: { id: 'release-one', manifestSha256: sha('manifest') },
    applications: [{ name: 'api', artifactSha256: sha('artifact'), treeSha256: sha('tree') }],
  });
  const result = f.replace();
  const post = await f.run(result, before);
  assert.deepEqual(post.generation, result.generation);
  assert.deepEqual(post.stackReviews, []);
  assert.equal(f.commands.filter(c => c.startsWith('remote status')).length, 4);
  assert.equal(f.commands.filter(c => c.startsWith('stack stop')).length, 1);
});

test('requires both readings and exact container, stop, application, health, and node identity', async () => {
  for (const change of [
    (v, i) => { if (i === 0) v.apps[0].release.state = 'unreported'; },
    (v, i) => { if (i === 1) Object.values(v.infrastructure.services)[0].healthCheck.exitCode = -1; },
    (v, i) => { if (i === 2) v.ok = false; },
    (v, i) => { if (i === 3) v.selection.nodeId = randomUUID(); },
    (v, i) => { if (i === 4) v.targets[0].runtime.revision += 1; },
    (v, i) => { if (i === 4) v.digest = sha('foreign'); },
    (v, i) => { if (i === 5) v.apps[0].generation = randomUUID(); },
    (v, i) => { if (i === 5) Object.values(v.infrastructure.services)[0].startedAt = '2026-01-01T00:00:00Z'; },
    (v, i) => { if (i === 6) v.health.timestamp--; },
    (v, i) => { if (i === 6) v.roles.guardian.pid++; },
  ]) await assert.rejects(site().run(undefined, undefined, change));
});

test('refuses stale results, missing prior generation or a replaced native service', async () => {
  const f = site();
  const before = await f.run();
  const result = f.replace();
  await assert.rejects(f.run(result));
  await assert.rejects(f.run({ ...result, generation: { ...result.generation, epoch: 8 } }, before));
  await assert.rejects(f.run(result, { ...before, apps: [f.host.apps[0]] }));
  Object.values(f.status.infrastructure.services)[0].startedAt = '2026-01-01T00:00:00Z';
  await assert.rejects(f.run(result, before), /generations changed/);
});
