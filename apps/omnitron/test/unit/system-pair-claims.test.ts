import 'reflect-metadata';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import { withPairClaims } from '../../src/daemon/system-pair-claims.js';
import { claimColdStart } from '../../src/project/cold-stack-start.js';
import { LocalReleaseSelection } from '../../src/project/local-release-selection.js';
import { ProjectRegistry } from '../../src/project/registry.js';
import type { RuntimeUpdateOwner, RuntimeUpdatePlan } from '../../src/shared/dto/runtime-update.js';
import { fixture, sha } from './system-pair-fixture.js';

const initial = { ownerPid: 61, ownerLifetime: '01234567-0000-0000-0000-000000000001:1234' };
const owner = { ...initial, ownerId: randomUUID() };
const registeredAt = '2026-01-01T00:00:00.000Z';
const key = 'lifecycle:cold-start:example-1/production';
const account = 'example-0/production:' + registeredAt;
let store: DaemonStateStore;
let plan: RuntimeUpdatePlan;
let digest: string;
let registry: string;
let home: string;

function claim(runtime: RuntimeUpdateOwner) {
  for (const stack of plan.stacks) claimColdStart(store, {
    digest, direction: 'target', scope: stack.runtimeScope, review: stack.startReview, ...runtime,
  });
}
const inspect = () => withPairClaims(plan, initial, digest, registry, (lifecycle, id) => ({ lifecycle, id }));

it('rejects an operation in progress and binds the idle journal to the reviewed lifecycle', () => {
  const before = inspect();
  store.kvSetSync('execution.operation.active', { protocol: 1, claims: { active: 'fixture' } });
  expect(inspect).toThrow('operation claims');
  store.kvSetSync('execution.operation.active', { protocol: 1, claims: {} });
  expect(inspect().lifecycle).not.toBe(before.lifecycle);
});

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'system-pair-claims-'));
  await mkdir(path.join(home, 'data'), { mode: 0o700 });
  store = new DaemonStateStore(createNullLogger(), path.join(home, 'data/daemon-state.db'));
  plan = fixture(home).plan;
  const project = plan.stacks[1]!;
  project.infrastructureMode = 'reconcile';
  project.infrastructureReview = null;
  project.selection = project.savedSelection = { kind: 'working-tree' };
  project.apps[0]!.release = null;
  for (const stack of plan.stacks) {
    stack.startReview = sha('6');
    store.upsertProjectSync({ name: stack.project, path: stack.path, added_at: registeredAt, last_seen: registeredAt });
    store.kvSetSync('project:' + stack.project + ':enabled-stacks', [stack.stack]);
    if (stack.selection.kind === 'release') {
      const { id, manifestSha256 } = stack.selection;
      new LocalReleaseSelection(store, stack.runtimeScope, registeredAt).select(0, { id, manifestSha256 });
      store.kvSetSync('lifecycle:infrastructure:' + account, { mode: 'preserve', review: stack.startReview });
    }
  }
  digest = runtimeUpdatePlanDigest(plan);
  registry = ProjectRegistry.readRecoveryDigest(store.dbPath);
  claim(owner);
});
afterEach(async () => {
  await store.dispose();
  await rm(home, { recursive: true, force: true });
});

it('joins real claims to the original lifetime and fences concurrent writers during the decision', () => {
  const before = inspect();
  expect(before.id).toBe(owner.ownerId);
  expect(before.lifecycle).toMatch(/^[a-f0-9]{64}$/);
  store.initSync().pragma('busy_timeout = 0');
  withPairClaims(plan, owner, digest, registry, observed => {
    expect(observed).toBe(before.lifecycle);
    expect(() => store.kvDeleteSync(key)).toThrow(/locked/);
  });
  expect(inspect()).toEqual(before);
  store.kvSetSync('lifecycle:unrelated', 1);
  expect(inspect().lifecycle).not.toBe(before.lifecycle);
});

it('keeps one target attempt per digest, then requires every new claim to match the observed owner', () => {
  const before = inspect();
  const next = { ownerId: randomUUID(), ownerPid: 81, ownerLifetime: initial.ownerLifetime + '1' };
  expect(() => claim(next)).toThrow('already attempted');
  plan.systemPair!.forwardBoot = {
    ...next, priorOwner: owner, predecessor: digest, receiptSha256: sha('1'), operatorSha256: sha('2'),
    lifecycleSha256: before.lifecycle, registrySha256: registry, guardianPid: 91,
    guardianLifetime: initial.ownerLifetime + '2', fenceSha256: sha('4'), unclaimedEpoch: 12,
  };
  expect(inspect).toThrow('Invalid system pair claim request');
  digest = runtimeUpdatePlanDigest(plan);
  expect(() => withPairClaims(plan, next, digest, registry, () => true)).toThrow('Incomplete');
  claim(next);
  expect(inspect).toThrow('owner');
  expect(() => withPairClaims(plan, { ...next, ownerId: owner.ownerId }, digest, registry, () => true)).toThrow('owner');
  const after = withPairClaims(plan, next, digest, registry, (lifecycle, id) => ({ lifecycle, id }));
  expect(after.lifecycle).not.toBe(before.lifecycle);
  expect(after.id).toBe(next.ownerId);
});

it.each(['missing', 'mixed', 'pid', 'lifetime', 'reverse', 'extra', 'invalid', 'replayed'] as const)(
  'refuses %s cold ownership evidence before entering the callback', fault => {
    const entry = { digest, target: owner };
    switch (fault) {
      case 'missing': store.kvDeleteSync(key); break;
      case 'mixed': store.kvSetSync(key, { ...entry, target: { ...owner, ownerId: randomUUID() } }); break;
      case 'pid': store.kvSetSync(key, { ...entry, target: { ...owner, ownerPid: 71 } }); break;
      case 'lifetime': store.kvSetSync(key, { ...entry, target: { ...owner, ownerLifetime: initial.ownerLifetime + '7' } }); break;
      case 'reverse': store.kvSetSync(key, { ...entry, previous: owner }); break;
      case 'extra': store.kvSetSync(key + '-other', entry); break;
      case 'invalid': store.kvSetSync(key, { digest: 'bad' }); break;
      case 'replayed': store.kvSetSync(key, { ...entry, digest: sha('a') }); break;
      default: throw Error('Unknown claim case');
    }
    let called = false;
    expect(() => withPairClaims(plan, initial, digest, registry, () => { called = true; })).toThrow(/cold claim/);
    expect(called).toBe(false);
  });

it('rejects duplicate fields even when the last value would match the reviewed owner', () => {
  const duplicate = '{"target":null,"digest":"' + digest + '","target":' + JSON.stringify(owner) + '}';
  store.initSync().prepare('UPDATE state_kv SET value = ? WHERE key = ?').run(duplicate, key);
  expect(inspect).toThrow('Unreadable system pair lifecycle evidence');
});

it('refuses changed release, policy, registry and disabled intent in the same database', () => {
  store.kvSetSync('lifecycle:local-release:' + account, { revision: 2, release: null });
  expect(inspect).toThrow('selection');
  store.kvSetSync('lifecycle:infrastructure:' + account, { mode: 'preserve', review: null });
  expect(inspect).toThrow('policy');
  store.kvSetSync('project:example-0:enabled-stacks', []);
  expect(inspect).toThrow('registry');
  registry = ProjectRegistry.readRecoveryDigest(store.dbPath);
  expect(inspect).toThrow('disabled');
});

it('rejects asynchronous decisions and releases the writer fence after a refusal', () => {
  expect(() => withPairClaims(plan, initial, digest, registry, async () => true)).toThrow('request');
  expect(() => withPairClaims(plan, initial, digest, registry, () => Promise.resolve())).toThrow('synchronous');
  expect(() => withPairClaims(plan, initial, digest, registry, () => { throw Error('refused'); })).toThrow('refused');
  store.kvDeleteSync(key);
  expect(inspect).toThrow('Incomplete');
});
