import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sha, site } from './user-deploy-site.fixture.js';

test('previews the same managed release, start and retained stop on A/A/A before the backend switch', async () => {
  const f = site();
  const candidate = await f.run();
  const source = change => f.run(undefined, undefined, change, true);
  await assert.rejects(source());
  f.host.version = f.host.roles.backend.version = f.host.roles.owner.version;
  f.host.build.commit = f.host.roles.backend.commit = f.host.roles.owner.commit;
  assert.deepEqual(await source(), candidate);
  await assert.rejects(f.run());
  for (const drift of [
    (v, i) => { if (i === 2) v.ok = false; },
    (v, i) => { if (i === 3) v.preservation.matches = false; },
    (v, i) => { if (i === 4) v.targets[0].containers.pop(); },
    (v, i) => { if (i === 6) v.build.commit = 'f'.repeat(40); },
  ]) await assert.rejects(source(drift));
});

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
