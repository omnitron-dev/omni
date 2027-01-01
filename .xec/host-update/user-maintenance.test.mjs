import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmUserMaintenance, holdUserMaintenance, planUserHold, releaseUserMaintenance } from './user-maintenance.js';

import { fixture, sha } from './user-maintenance.fixture.js';

test('exact registered gateway, lost hold and release replies and process re-entry never repeat an effect', async () => {
  const f = fixture();
  f.plan = await planUserHold(f);
  f.state.lost.push('hold', 'release');
  const held = await holdUserMaintenance(f);
  assert.deepEqual(await holdUserMaintenance(f), held);
  const options = { ...f, ...held };
  await confirmUserMaintenance(options);
  const result = { released: true, review: f.plan.review };
  assert.deepEqual(await releaseUserMaintenance(options), result);
  assert.deepEqual(await releaseUserMaintenance(options), result);
  await assert.rejects(holdUserMaintenance(f));
  assert.deepEqual(f.effects(), ['hold', 'release']);
});

test('legacy replies, an unapproved gateway or changed generation refuse before a hold', async () => {
  const f = fixture();
  f.state.prior = true;
  await assert.rejects(planUserHold(f));
  f.state.prior = false;
  await assert.rejects(planUserHold({ ...f, resources: f.resources.slice(1) }));
  const plan = structuredClone(await planUserHold(f));
  plan.baseline.site.gateway.startedAt = new Date().toISOString();
  await assert.rejects(holdUserMaintenance({ ...f, plan }));
  assert.deepEqual(f.effects(), []);
});

test('a durable claim before dispatch precludes retries even if the gateway remained open', async () => {
  const f = fixture();
  f.plan = await planUserHold(f);
  f.state.refused = true;
  await assert.rejects(holdUserMaintenance(f));
  f.state.refused = false;
  await assert.rejects(holdUserMaintenance(f));
  assert.deepEqual(f.effects(), ['hold']);
});

test('intervening generation changes and unconfirmed workload prevent release', async () => {
  const f = fixture();
  f.plan = await planUserHold(f);
  const held = await holdUserMaintenance(f);
  const options = { ...f, ...held };
  await assert.rejects(releaseUserMaintenance({ ...options, verifyReady: async () => false }));
  await assert.rejects(releaseUserMaintenance({ ...options, verifyReady: async () => {
    f.baseline.site.gateway.id = sha('changed');
    return true;
  } }));
  assert.deepEqual(f.effects(), ['hold']);
});

test('a racing hold cannot win an existing atomic claim', async () => {
  const f = fixture();
  f.plan = await planUserHold(f);
  const attempts = await Promise.allSettled([holdUserMaintenance(f), holdUserMaintenance(f)]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(f.effects(), ['hold']);
});
