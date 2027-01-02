import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import * as sdk from '../../bin/sdk.js';
import { renewalDigest, renewalMembers, renewalRegistration, type SourceRenewal } from '../../bin/source-renewal.js';
import { sameRegistryGenerations } from '../../src/daemon/runtime-update.js';
import type { RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../../src/shared/dto/runtime-update.js';

// Internal reader. It does not extend the public SDK command API.
const { acceptsRuntimeLaunch } = sdk as typeof sdk & { acceptsRuntimeLaunch(input: unknown): boolean };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scope = { project: 'workspace', stack: 'dev' };
const target = { ...scope, workingTree: true, infrastructure: 'preserve' };
const review = digest(target);
const root = '/fixture/consumer';
const names = ['api', 'worker'];
const handle = (name: string) => `${scope.project}/${scope.stack}/${name}`;
const time = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const build = (key: string) => ({ artifact: digest(key), commit: digest([key]).slice(0, 40) });
const old = build('old');
const next = build('next');

function owner(index: number) {
  return {
    id: randomUUID(), pid: 1000 * index,
    apps: names.map((name, i) => ({
      name, handleKey: handle(name), pid: 1000 * index + 10 + i, generation: randomUUID(),
      status: 'online' as const, health: 'healthy' as const, release: null,
    })),
  };
}

function update(from: ReturnType<typeof owner>, to: ReturnType<typeof owner>, rollback: boolean) {
  const phase = rollback ? 'rolled-back' : 'accepted';
  const serving = rollback ? old : next;
  const plan: RuntimeUpdatePlan = {
    protocol: 1, stackAdmissionProtocol: 1, instance: '/fixture/home', target: next,
    configuration: { basis: 'retained-next-start', sha256: digest(from.id) },
    before: {
      ownerId: from.id, ownerPid: from.pid, ownerLifetime: 'owner-' + from.pid, scope: 'user',
      owner: old.artifact, backend: old.artifact, guardian: old.artifact, console: old.artifact,
      ownerCommit: old.commit, backendCommit: old.commit, consoleCommit: old.commit,
      guardianPid: from.pid + 1, backendPid: from.pid + 2, revision: 1,
      retiredPids: [from.pid + 1, from.pid + 2, ...from.apps.map(app => app.pid)],
    },
    stacks: [{
      ...scope, runtimeScope: { ...scope }, path: root, enabled: true, status: 'running',
      infrastructureMode: 'preserve', infrastructureReview: review, startReview: review,
      selection: { kind: 'working-tree' }, savedSelection: { kind: 'unreported' }, apps: from.apps,
    }],
    backupOperations: [], excluded: [],
    infrastructure: { schemaScope: 'node', digest: digest('infra'), containers: [], database: null },
    // The second process opts out of source watching.
    watches: [{ name: handle('api'), directory: root + '/apps/api' }],
  };
  return {
    protocol: 1, digest: digest(plan), plan, phase, updatedAt: time(rollback ? 2 : 4),
    ...(rollback && { restoreAttempted: true }),
    acceptance: {
      ownerId: to.id, owner: serving.artifact, backend: serving.artifact, guardian: serving.artifact,
      console: serving, watches: structuredClone(plan.watches),
      stacks: [{ ...scope, selection: { kind: 'working-tree' },
        apps: to.apps.map(({ handleKey, generation, health, release }) => ({ handleKey, generation, health, release })) }],
    },
  } satisfies RuntimeUpdateReceipt;
}

function fixture(afterRollback = false) {
  const initial = owner(1), prior = afterRollback ? owner(2) : initial, current = owner(3);
  const history = afterRollback ? [update(initial, prior, true)] : [];
  const receipt = update(prior, current, false);
  const stop = randomUUID();
  const attempt = {
    protocol: 1, mode: 'registry', state: 'confirmed', profile: { root, source: '/fixture/previous' },
    target, digest: review, stop, transition: randomUUID(),
    launch: { stack: scope.stack, scope, stop, applications: names.map(name => [handle(name), [name, randomUUID()]]) },
    generations: initial.apps.map(app => [app.handleKey, app.generation]),
  };
  const stamp = { commit: next.commit, dirty: false, builtAt: time(0) };
  const status = {
    build: { ...stamp }, pid: current.pid + 2,
    execution: {
      mode: 'resident', phase: 'active', epoch: 3, observedAgeMs: 15, connection: { status: 'connected' },
      owner: { id: current.id, pid: current.pid, startedAt: time(3) }, ownerBuild: { ...stamp },
      supervision: { type: 'independent', guardianBuild: { ...stamp }, guardianPid: current.pid + 1 },
      recovery: { status: 'ready' },
      consoleStartup: { required: true, state: 'ready', review: { digest: receipt.digest, direction: 'target' } },
    },
    apps: current.apps.map(({ handleKey, generation, pid, status }) => ({ name: handleKey, generation, pid, status })),
  };
  const live = {
    name: scope.stack, type: 'local', runtimeScope: { ...scope }, status: 'running', config: { type: 'local', watch: true },
    stopOperation: { id: stop, keepInfrastructure: true, phase: 'stopped', intentCommitted: true,
      startedAt: time(-2), completedAt: time(-1), supersededAt: time(0) },
    infrastructureMode: 'preserve', infrastructureReview: review, health: { status: 'healthy' },
    apps: current.apps.map(app => ({ ...app, release: { state: 'unreported', reason: 'Working tree' } })),
  };
  return { attempt, receipt, history, status, live };
}

it.each([false, true])('proves a cold launch without rewriting the original SDK generations (rollback=%s)', rollback => {
  const input = fixture(rollback);
  input.status.apps.reverse();
  input.live.apps.reverse();
  const before = structuredClone(input);
  expect(acceptsRuntimeLaunch(input)).toBe(true);
  expect(input).toEqual(before);
});

it('accepts a pool without a representative PID and scopes owner observations to the reviewed stack', () => {
  const input = fixture();
  Object.assign(input.live.apps[1]!, { pid: null, release: null });
  Object.assign(input.status.apps[1]!, { pid: null, release: { state: 'unreported', reason: 'Working tree' } });
  input.status.apps.push({ name: 'another/dev/api', generation: randomUUID(), pid: 7001, status: 'online' });
  expect(acceptsRuntimeLaunch(input)).toBe(true);
});

type Evidence = ReturnType<typeof fixture>;

function newReview(registeredPath = root) {
  // A separate ordinary stop/start and a newer checkout. No retrospective
  // chain to the installed SDK generations can be claimed.
  const f = fixture(true);
  const attempt = Object.assign(f.attempt, { review: digest('selection'), distribution: {
    revision: digest('earlier project').slice(0, 40), framework: digest('framework').slice(0, 40),
    lock: digest('lock'), inputs: digest('inputs'), release: { sha256: digest('release') }, imports: 4,
  } });
  f.live.stopOperation.id = randomUUID();
  f.receipt.plan.stacks[0]!.path = registeredPath;
  const binding = {
    protocol: 1 as const, registeredPath, root,
    revision: digest('new commit').slice(0, 40), tree: digest('source tree').slice(0, 40),
    transition: attempt.transition, stop: f.live.stopOperation.id, attemptSha256: digest(attempt), review: attempt.review,
    framework: attempt.distribution.framework, inputs: attempt.distribution.inputs, release: attempt.distribution.release.sha256,
    lock: attempt.distribution.lock, imports: 4,
  };
  f.receipt.plan.stacks[0]!.registrySdk = { ...binding };
  const acceptance: NonNullable<RuntimeUpdateReceipt['acceptance']> = f.receipt.acceptance;
  acceptance.stacks[0]!.registrySdk = { ...binding };
  f.receipt.digest = digest(f.receipt.plan);
  f.status.execution.consoleStartup.review.digest = f.receipt.digest;
  return { ...f, receipt: { ...f.receipt, acceptance }, attempt, history: [], binding };
}

it('reuses only the same accepted owner and healthy post-start generations in prepare, review and reconcile', () => {
  const { plan, acceptance } = newReview().receipt;
  const stack = plan.stacks[0]!;
  const live = structuredClone(acceptance);
  expect(sameRegistryGenerations(plan, acceptance)).toBe(false);
  plan.before.ownerId = acceptance.ownerId;
  for (const app of stack.apps) app.generation = acceptance.stacks[0]!.apps.find(a => a.handleKey === app.handleKey)!.generation;
  stack.apps.reverse();
  expect(sameRegistryGenerations(plan, acceptance)).toBe(true);
  stack.apps[0]!.health = 'degraded';
  expect(sameRegistryGenerations(plan, acceptance)).toBe(false);
  stack.apps[0]!.health = 'healthy';
  stack.apps[0]!.generation = randomUUID();
  expect(sameRegistryGenerations(plan, acceptance)).toBe(false);
  live.stacks[0]!.apps.reverse();
  expect(sameRegistryGenerations(plan, acceptance, live)).toBe(true);
  expect(sameRegistryGenerations(plan, acceptance, { ...live, ownerId: randomUUID() })).toBe(false);
  live.stacks[0]!.apps[0]!.generation = randomUUID();
  expect(sameRegistryGenerations(plan, acceptance, live)).toBe(false);
  delete stack.registrySdk;
  expect(sameRegistryGenerations(plan)).toBe(true);
});

it('confirms only a newly reviewed registry checkout with independent file and owner evidence', () => {
  const input = newReview();
  const prior = structuredClone(input);
  expect(acceptsRuntimeLaunch(input)).toBe(true);
  expect(input).toEqual(prior);
  expect(acceptsRuntimeLaunch({ ...input, binding: undefined })).toBe(false);
});

it('rejects a signed-off tree and commit in a different Git format from the installed consumer', () => {
  const input = newReview();
  input.binding.revision = digest('different format');
  input.binding.tree = digest('matching tree length');
  input.receipt.plan.stacks[0]!.registrySdk = { ...input.binding };
  input.receipt.acceptance.stacks[0]!.registrySdk = { ...input.binding };
  input.status.execution.consoleStartup.review.digest = input.receipt.digest = digest(input.receipt.plan);
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

it('accepts a registered project alias with the canonical SDK root', () => {
  const input = newReview('/fixture/registered');
  expect(input.binding.registeredPath).not.toBe(input.attempt.profile.root);
  expect(acceptsRuntimeLaunch(input)).toBe(true);
});

it.each(['/fixture/registered', root])('requires an exact live catalogue match for an imported configuration under %s', base => {
  const input = newReview('/fixture/registered');
  const { attempt, binding, receipt, live, status } = input;
  const planned = receipt.plan.stacks[0]!, accepted = receipt.acceptance.stacks[0]!;
  const published = { project: 'public', stack: 'local' };
  // The owner continues to report workspace/dev handles under the public alias.
  attempt.target = { ...attempt.target, ...published };
  attempt.launch.stack = live.name = published.stack;
  Object.assign(planned, published);
  Object.assign(accepted, published);
  binding.attemptSha256 = digest(attempt);
  planned.registrySdk = { ...binding };
  accepted.registrySdk = { ...binding };
  const registration = { registeredPath: binding.registeredPath, directory: base + '/deploy/development' };
  function review(directory: string) {
    planned.path = directory;
    receipt.digest = digest(receipt.plan);
    status.execution.consoleStartup.review.digest = receipt.digest;
  }
  review(registration.directory);
  expect(acceptsRuntimeLaunch({ ...input, registration })).toBe(true);
  expect(acceptsRuntimeLaunch(input)).toBe(false);
  for (const change of [{ registeredPath: '/fixture/other' }, { directory: base + '/deploy/other' }])
    expect(acceptsRuntimeLaunch({ ...input, registration: { ...registration, ...change } })).toBe(false);
  for (const directory of [base + '-copy/deploy', base + '/../outside', '/fixture/foreign']) {
    review(directory);
    expect(acceptsRuntimeLaunch({ ...input, registration: { ...registration, directory } })).toBe(false);
  }
  review(registration.directory);
  live.runtimeScope.stack = 'other';
  expect(acceptsRuntimeLaunch({ ...input, registration })).toBe(false);
});

it.each(['registeredPath', 'root'] as const)('checks %s even when the plan and acceptance agree', key => {
  const input = newReview('/fixture/registered');
  input.receipt.plan.stacks[0]!.registrySdk![key] = '/fixture/substituted';
  input.receipt.acceptance.stacks[0]!.registrySdk![key] = '/fixture/substituted';
  input.receipt.digest = digest(input.receipt.plan);
  input.status.execution.consoleStartup.review.digest = input.receipt.digest;
  expect(acceptsRuntimeLaunch(input)).toBe(false);
  // Even three matching claims must agree with the plan path and original SDK root.
  input.binding[key] = '/fixture/substituted';
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

it.each(['registeredPath', 'root', 'revision', 'tree', 'framework', 'lock', 'inputs', 'release', 'review', 'attemptSha256', 'transition', 'stop', 'imports'] as const)(
  'rejects a different %s at any registry review boundary', key => {
    for (const step of ['plan', 'acceptance', 'live']) {
      const input = newReview();
      const proof = step === 'live' ? input.binding : step === 'plan'
        ? input.receipt.plan.stacks[0]!.registrySdk! : input.receipt.acceptance.stacks[0]!.registrySdk!;
      Object.assign(proof, { [key]: key === 'imports' ? 9 : digest('another value').slice(0, String(proof[key]).length) });
      input.receipt.digest = digest(input.receipt.plan);
      input.status.execution.consoleStartup.review.digest = input.receipt.digest;
      expect(acceptsRuntimeLaunch(input)).toBe(false);
    }
  },
);

it('requires the current retained stop, complete owner response and a new generation for every member', () => {
  const changes: Array<(f: ReturnType<typeof newReview>) => void> = [
    f => { delete f.receipt.plan.stacks[0]!.registrySdk; },
    f => { delete f.receipt.acceptance.stacks[0]!.registrySdk; },
    f => { f.live.stopOperation.intentCommitted = false; },
    f => { f.live.stopOperation.keepInfrastructure = false; },
    f => { f.live.stopOperation.supersededAt = ''; },
    f => { f.live.stopOperation.completedAt = 'invalid'; },
    f => { f.live.stopOperation.supersededAt = time(-3); },
    f => { f.live.stopOperation.supersededAt = new Date(Date.now() + 60_000).toISOString(); },
    f => { Object.assign(f.live.stopOperation, { error: 'failed' }); },
    f => {
      const app = f.receipt.acceptance.stacks[0]!.apps[0]!;
      const first = f.attempt.generations.find(([key]) => key === app.handleKey)![1]!;
      app.generation = first;
      Object.assign(f.live.apps[0]!, { generation: first });
      Object.assign(f.status.apps[0]!, { generation: first });
    },
    f => { f.live.stopOperation.id = f.attempt.stop; },
    f => { f.receipt.plan.stacks[0]!.path += '-other'; },
    f => { f.receipt.acceptance.stacks[0]!.apps.pop(); },
    f => { f.status.execution.owner.id = randomUUID(); },
    f => { f.receipt.plan.stacks[0]!.apps[1]!.generation = f.live.apps[0]!.generation; },
    f => { f.receipt.plan.watches[0]!.directory += '-other'; },
    f => { f.receipt.acceptance.stacks[0]!.apps[0]!.health = 'degraded'; },
    f => { f.receipt.phase = 'rolled-back'; },
  ];
  for (const change of changes) {
    const input = newReview();
    change(input);
    input.receipt.digest = digest(input.receipt.plan);
    input.status.execution.consoleStartup.review.digest = input.receipt.digest;
    expect(acceptsRuntimeLaunch(input)).toBe(false);
  }
});

it('follows a rollback and two different accepted builds only with the exact intermediate owner and generations', () => {
  const input = fixture(true);
  const middle = input.receipt;
  const final = update(owner(3), owner(4), false);
  const previous = final.plan.before;
  Object.assign(previous, {
    ownerId: middle.acceptance.ownerId, owner: next.artifact, backend: next.artifact,
    guardian: next.artifact, console: next.artifact,
    ownerCommit: next.commit, backendCommit: next.commit, consoleCommit: next.commit,
  });
  for (const row of final.plan.stacks[0]!.apps) {
    row.generation = middle.acceptance.stacks[0]!.apps.find(app => app.handleKey === row.handleKey)!.generation;
  }
  const latest = build('latest');
  final.plan.target = latest;
  final.updatedAt = time(6);
  final.digest = digest(final.plan);
  Object.assign(final.acceptance, { backend: latest.artifact, owner: latest.artifact, guardian: latest.artifact, console: latest });
  input.receipt = final;
  input.history.unshift(middle);
  const execution = input.status.execution;
  execution.epoch++;
  execution.owner.id = final.acceptance.ownerId;
  execution.owner.pid = 4000;
  execution.consoleStartup.review.digest = final.digest;
  for (const stamp of [input.status.build, execution.ownerBuild, execution.supervision.guardianBuild]) stamp.commit = latest.commit;
  for (const [index, row] of final.acceptance.stacks[0]!.apps.entries()) {
    for (const apps of [input.status.apps, input.live.apps]) Object.assign(apps[index]!, { generation: row.generation, pid: 4010 + index });
  }
  expect(acceptsRuntimeLaunch(input)).toBe(true);
  const altered = structuredClone(input);
  altered.receipt.plan.before.backend = old.artifact;
  altered.receipt.digest = digest(altered.receipt.plan);
  altered.status.execution.consoleStartup.review.digest = altered.receipt.digest;
  expect(acceptsRuntimeLaunch(altered)).toBe(false);
  input.history.shift();
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

const invalid: [string, (input: Evidence) => void][] = [
  ['aborted current receipt', ({ receipt }) => { Object.assign(receipt, { phase: 'aborted' }); }],
  ['unacknowledged SDK selection', ({ attempt }) => { attempt.state = 'requested'; }],
  ['different SDK launch digest', ({ attempt }) => { attempt.digest = digest('another start'); }],
  ['changed generation before shutdown', ({ attempt }) => { attempt.generations[1]![1] = randomUUID(); }],
  ['unverified plan', ({ receipt }) => { receipt.plan.configuration!.sha256 = digest('changed'); }],
  ['unaccepted current plan', ({ receipt }) => { Object.assign(receipt, { phase: 'verifying' }); }],
  ['another accepted owner', ({ receipt }) => { receipt.acceptance.ownerId = randomUUID(); }],
  ['duplicate accepted handle', ({ receipt }) => { receipt.acceptance.stacks[0]!.apps[1]!.handleKey = handle('api'); }],
  ['lost application', ({ receipt }) => { receipt.acceptance.stacks[0]!.apps.pop(); }],
  ['unconfirmed generation', ({ receipt }) => { receipt.acceptance.stacks[0]!.apps[1]!.generation = randomUUID(); }],
  ['disconnected owner', ({ status }) => { status.execution.connection.status = 'unavailable'; }],
  ['stale observation', ({ status }) => { status.execution.observedAgeMs = 5001; }],
  ['dirty backend', ({ status }) => { status.build.dirty = true; }],
  ['wrong owner build', ({ status }) => { status.execution.ownerBuild.commit = old.commit; }],
  ['wrong guardian build', ({ status }) => { status.execution.supervision.guardianBuild.commit = old.commit; }],
  ['different cold plan', ({ status }) => { status.execution.consoleStartup.review.digest = digest('another plan'); }],
  ['rollback in progress', ({ status }) => { status.execution.consoleStartup.review.direction = 'previous'; }],
  ['missing owner observation', ({ status }) => { status.apps.pop(); }],
  ['different process', ({ status }) => { status.apps[1]!.pid++; }],
  ['missing PID from both observations', ({ status, live }) => {
    Reflect.deleteProperty(status.apps[1]!, 'pid');
    Reflect.deleteProperty(live.apps[1]!, 'pid');
  }],
  ['release conflict in owner status', ({ status }) => {
    Object.assign(status.apps[1]!, { release: { state: 'modified', reason: 'Changed files' } });
  }],
  ['partly reused generation set', ({ receipt, live, status }) => {
    const generation = receipt.plan.stacks[0]!.apps[1]!.generation;
    for (const apps of [receipt.acceptance.stacks[0]!.apps, live.apps, status.apps]) Object.assign(apps[1]!, { generation });
  }],
  ['another generation in owner status', ({ status }) => { status.apps[1]!.generation = randomUUID(); }],
  ['new stop', ({ live }) => { live.stopOperation.id = randomUUID(); }],
  ['different physical scope', ({ live }) => { live.runtimeScope.project = 'other'; }],
  ['changed preservation', ({ live }) => { live.infrastructureReview = digest('other'); }],
  ['unhealthy stack', ({ live }) => { live.health.status = 'unhealthy'; }],
  ['degraded application', ({ live }) => { Object.assign(live.apps[1]!, { health: 'degraded' }); }],
  ['changed release', ({ live }) => { live.apps[1]!.release.state = 'modified'; }],
  ['unreviewed restart after acceptance', ({ status, live }) => {
    const generation = randomUUID();
    status.apps[1]!.generation = generation;
    live.apps[1]!.generation = generation;
  }],
];
it.each(invalid)('rejects %s', (_label, change) => {
  const input = fixture();
  change(input);
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

it.each(['start', 'release', 'scope', 'name'] as const)('rejects a valid plan for a different %s', field => {
  const input = fixture();
  const { plan } = input.receipt;
  const stack = plan.stacks[0]!;
  if (field === 'start') stack.startReview = stack.infrastructureReview = digest('other');
  if (field === 'release') stack.selection = { kind: 'release', id: 'other', manifestSha256: digest('other') };
  if (field === 'scope') stack.runtimeScope.stack = 'other';
  if (field === 'name') stack.apps[1]!.name = 'other';
  // Keep both digest checks valid so the test exercises the reviewed launch itself.
  input.receipt.digest = digest(plan);
  input.status.execution.consoleStartup.review.digest = input.receipt.digest;
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

it.each(['absent', 'failed', 'owner', 'generation', 'ambiguous', 'late'] as const)('rejects a broken rollback link (%s)', fault => {
  const input = fixture(true);
  const previous = input.history[0]!;
  if (fault === 'absent') input.history = [];
  if (fault === 'failed') Object.assign(previous, { phase: 'failed' });
  if (fault === 'owner') previous.acceptance.ownerId = randomUUID();
  if (fault === 'generation') previous.acceptance.stacks[0]!.apps[1]!.generation = randomUUID();
  if (fault === 'ambiguous') {
    const other = structuredClone(previous);
    other.plan.before.revision++;
    other.digest = digest(other.plan);
    input.history.push(other);
  }
  if (fault === 'late') previous.updatedAt = time(5);
  expect(acceptsRuntimeLaunch(input)).toBe(false);
});

// A scoped baseline is separate from the last accepted system update.
// Its new generations must not be admitted by the unmodified cold verifier.
function scopedFixture() {
  const input = newReview();
  const watch = input.receipt.acceptance.watches[0]!;
  const children = [{ name: 'worker', type: 'worker', pid: 7001, status: 'online',
    instances: 2, declaredInstances: 2, restarts: null }];
  const live = { ...input.live, startedAt: time(8), infrastructure: { ready: true },
    health: { ...input.live.health, observedAt: time(9) },
    stopOperation: { ...input.live.stopOperation, id: randomUUID(), nodes: [],
      startedAt: time(5), completedAt: time(6), supersededAt: time(7) },
    apps: input.live.apps.map(app => ({ ...app, generation: randomUUID(), instances: 1, restarts: 0, pid: app.pid + 100 })) };
  const status = { ...input.status, apps: live.apps.map(({ handleKey, instances, restarts, generation, pid, status }, i) =>
    ({ name: handleKey, instances, restarts, generation, pid, status, processes: i ? children : [] })) };
  const view = { enabled: true, watching: true,
    apps: [{ ...watch, generation: live.apps[0]!.generation, definitionRevision: 1 }] };
  const binding = { ...input.binding, revision: digest('fourth').slice(0, 40), tree: digest('fourth tree').slice(0, 40),
    stop: live.stopOperation.id };
  return { ...input, live, status, view, binding, registration: { registeredPath: root, directory: root } };
}

const { registryStackReview } = sdk as typeof sdk & {
  registryStackReview(input: unknown): { digest: string; plan: { registrySdk: unknown; processes: unknown[] } };
};
type Scoped = ReturnType<typeof scopedFixture>;

function twice(f: ReturnType<typeof newReview> | Scoped, historical = false, directory = root) {
  const chain: SourceRenewal[] = [];
  const apps = historical ? f.receipt.plan.stacks[0]!.apps : f.live.apps;
  const ownerId = historical ? f.receipt.plan.before.ownerId : f.status.execution.owner.id;
  for (const index of [0, 1]) {
    const prior = chain.at(-1);
    const draft: Omit<SourceRenewal, 'digest'> = { ...scope,
      ownerId, epoch: f.status.execution.epoch, stop: f.live.stopOperation.id,
      registration: renewalRegistration(directory, time(0)), parent: prior?.digest ?? null,
      previous: prior?.current ?? digest('native'), current: digest(['native', index]),
      savedStart: prior?.currentStart ?? f.live.infrastructureReview, currentStart: digest(['start', index]),
      group: digest('group'), members: renewalMembers(apps), attempts: [[handle('api'), 4], [handle('worker'), null]] };
    chain.push({ ...draft, digest: renewalDigest(draft) });
  }
  return { sourceRenewals: chain, infrastructureReview: chain[1]!.currentStart };
}

it('follows two approved native renewals across the next cold handoff, never a partial or substituted chain', () => {
  const f = newReview();
  const live = { ...f.live, ...twice(f) };
  const registration = { registeredPath: root, directory: root, renewal: renewalRegistration(root, time(0)) };
  const sample = { ...f, registration, live };
  expect(acceptsRuntimeLaunch(sample)).toBe(true);
  for (const reason of ['skipped', 'owner', 'registration', 'stop', 'attempt', 'process']) {
    const input = structuredClone(sample), first = input.live.sourceRenewals[0]!;
    if (reason === 'skipped') input.live.sourceRenewals.shift();
    if (reason === 'owner') first.ownerId = randomUUID();
    if (reason === 'registration') input.registration.renewal = digest('another');
    if (reason === 'stop') first.stop = randomUUID();
    if (reason === 'attempt') first.attempts[0]![1] = 5;
    if (reason === 'process') input.live.apps[0]!.pid++;
    expect(acceptsRuntimeLaunch(input)).toBe(false);
  }
  const before = f.receipt.plan.stacks[0]!;
  const historical = twice(f, true);
  Object.assign(before, historical, { startReview: historical.infrastructureReview });
  f.receipt.digest = digest(f.receipt.plan);
  f.status.execution.consoleStartup.review.digest = f.receipt.digest;
  expect(acceptsRuntimeLaunch({ ...sample, live: { ...f.live, ...historical } })).toBe(true);
  expect(acceptsRuntimeLaunch(sample)).toBe(false);
});

it('reopens the same scoped review after Docker restarts before a first handoff', () => {
  const f = scopedFixture();
  f.live.infrastructureReview = digest('changed checkout launch');
  const expected = registryStackReview({ ...f, startReview: f.live.infrastructureReview });
  const live = { ...f.live, ...twice(f) };
  expect(registryStackReview({ ...f, live, startReview: live.infrastructureReview })).toEqual(expected);
  live.sourceRenewals.splice(0, 1);
  expect(() => registryStackReview({ ...f, live, startReview: live.infrastructureReview })).toThrow();
});

it('binds a newer working-tree start to the same accepted owner without touching another stack or rewriting evidence', () => {
  const f = scopedFixture(), before = structuredClone(f);
  const result = registryStackReview(f);
  expect(result.digest).toEqual(digest(result.plan));
  expect(result.plan.registrySdk).toEqual(f.binding);
  expect(result.plan.processes).toHaveLength(2);
  expect(f).toEqual(before);
  expect(acceptsRuntimeLaunch(f)).toBe(false);
  f.status.apps.reverse(); f.live.apps.reverse();
  f.status.apps.push({ ...f.status.apps[0]!, name: 'other/dev/worker' });
  f.view.apps.push({ ...f.view.apps[0]!, name: 'other/dev/worker' });
  expect(registryStackReview(f)).toEqual(result);
});

const scopedRefusals: [string, (f: Scoped) => void][] = [
  ['missing local acceptance', f => { Object.assign(f.receipt, { phase: 'aborted' }); }],
  ['inconsistent local approval', f => { f.receipt.acceptance.stacks[0]!.registrySdk!.imports++; }],
  ['stale observation', f => { f.status.execution.observedAgeMs = 5001; }],
  ['superseded owner', f => { f.status.execution.owner.id = randomUUID(); }],
  ['unsettled controller', f => { f.status.execution.recovery.status = 'pending'; }],
  ['invalid guardian', f => { f.status.execution.supervision.guardianPid = f.status.pid; }],
  ['missing original stop', f => { f.live.stopOperation.intentCommitted = false; }],
  ['reusing original SDK stop', f => { f.binding.stop = f.live.stopOperation.id = f.attempt.stop; }],
  ['reusing accepted runtime stop', f => {
    const stop = f.receipt.plan.stacks[0]!.registrySdk!.stop;
    Object.assign(f.binding, { stop }); Object.assign(f.live.stopOperation, { id: stop });
  }],
  ['shutdown before acceptance', f => { f.live.stopOperation.startedAt = time(4); }],
  ['start before stop', f => { f.live.startedAt = time(5); }],
  ['retired process health', f => { f.live.health.observedAt = time(6); }],
  ['infrastructure not preserved', f => { f.live.stopOperation.keepInfrastructure = false; }],
  ['unavailable infrastructure', f => { f.live.infrastructure.ready = false; }],
  ['unhealthy stack at review', f => { f.live.health.status = 'unhealthy'; }],
  ['partial readiness', f => { Object.assign(f.live.apps[0]!, { health: 'degraded' }); }],
  ['changed registration', f => { f.registration.directory += '-shadow'; }],
  ['changed physical scope', f => { f.live.runtimeScope.project += '-shadow'; }],
  ['new application', f => { f.live.apps.push({ ...f.live.apps[1]!, name: 'extra' }); }],
  ['extra physical process', f => { f.status.apps.push({ ...f.status.apps[1]!, name: handle('extra') }); }],
  ['unknown process', f => { f.status.apps.pop(); }],
  ['mixed generations', f => { for (const rows of [f.live.apps, f.status.apps])
    Object.assign(rows[1]!, { generation: f.receipt.acceptance.stacks[0]!.apps[1]!.generation }); }],
  ['incomplete pool', f => { f.status.apps[1]!.processes[0]!.instances--; }],
  ['process not running', f => { f.status.apps[1]!.processes[0]!.status = 'crashed'; }],
  ['different instances', f => { f.status.apps[0]!.instances++; }],
  ['different restarts', f => { f.status.apps[0]!.restarts++; }],
  ['missing watch', f => { f.view.apps.pop(); }],
  ['additional watch', f => { f.view.apps.push({ ...f.view.apps[0]! }); }],
  ['unregistered watch', f => { f.view.apps.push({ ...f.view.apps[0]!, name: handle('other') }); }],
  ['watch suspended', f => { f.view.watching = false; }],
  ['previous watch generation', f => { f.view.apps[0]!.generation = randomUUID(); }],
  ['different watch path', f => { f.view.apps[0]!.directory += '-removed'; }],
];
it.each(scopedRefusals)('refuses a scoped registry review with %s', (_case, change) => {
  const f = scopedFixture();
  change(f);
  expect(() => registryStackReview(f)).toThrow();
});
it.each(['registeredPath', 'root', 'framework', 'lock', 'inputs', 'release', 'review', 'attemptSha256', 'transition', 'imports'] as const)(
  'refuses a scoped review with a different %s', key => {
    const f = scopedFixture();
    Object.assign(f.binding, { [key]: key === 'imports' ? 33 : digest('unaccepted').slice(0, String(f.binding[key]).length) });
    expect(() => registryStackReview(f)).toThrow();
  });
it.each(['epoch', 'child', 'definition'] as const)('requires a distinct review after %s changes', kind => {
  const f = scopedFixture(), before = registryStackReview(f);
  if (kind === 'epoch') f.status.execution.epoch++;
  if (kind === 'child') f.status.apps[1]!.processes[0]!.pid++;
  if (kind === 'definition') f.view.apps[0]!.definitionRevision++;
  expect(registryStackReview(f).digest).not.toEqual(before.digest);
});

// The controller, immutable package archive and transition fence are fixtures.
// Git, private receipts, workspace locks, pnpm frozen inspection, the public
// SDK command, both health observations and the subsequent status are real.
const ports = vi.hoisted(() => ({
  service: vi.fn(), client: vi.fn(), status: vi.fn(), files: vi.fn(), runtimeFiles: vi.fn(), archive: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('@omnitron-dev/omnitron/operations', () => ({
  createDaemonClient: ports.client, assertExecutionCapabilities: vi.fn(), LONG_REQUEST_TIMEOUT: 120_000,
}));
vi.mock('../../bin/sdk-transition.js', async (actual) => ({
  ...await actual<Record<string, unknown>>(),
  sdkTransitionStatus: ports.status, verifySdkInstallation: ports.files, verifyRuntimeRegistryInstallation: ports.runtimeFiles,
}));
vi.mock('../../dist/release/vendored-sdk.js', () => ({ inspectRegistrySdk: ports.archive }));
vi.mock('../../dist/daemon/runtime-update.js', () => import('../../src/daemon/runtime-update.js'));
vi.mock('../../dist/daemon/runtime-update-host.js', () => import('../../src/daemon/runtime-update-host.js'));
vi.mock('../../dist/project/local-stack-inventory.js', () => import('../../src/project/local-stack-inventory.js'));
vi.mock('../../dist/project/sdk-checkout.js', () => import('../../src/project/sdk-checkout.js'));
vi.mock('/dist/project/sdk-checkout.js', () => import('../../src/project/sdk-checkout.js'));
vi.mock('../../dist/commands/stack-readiness.js', () => import('../../src/commands/stack-readiness.js'));

function inspectionLaunches() {
  const calls = vi.mocked(spawn).mock.calls.filter(([program]) => program === 'pnpm').map(([, argv]) => argv);
  const groups: string[][] = [];
  for (const args of calls) {
    if (args?.includes('--version')) groups.push([]);
    else {
      const command = ['list', 'install', 'patchedDependencies', 'nodeLinker', 'virtualStoreDir'].find(arg => args?.includes(arg));
      if (!command || !groups.length) throw Error('Unexpected or unpinned pnpm inspection');
      groups.at(-1)!.push(command);
    }
  }
  // Only simultaneous reads can share a pin. The isolated lock inspection,
  // installation and subsequent inventory must each select pnpm again.
  expect(groups.map(group => group.sort())).toEqual([
    ['list', 'patchedDependencies'], ['install'], ['list'], ['nodeLinker', 'virtualStoreDir'],
    ['list'], ['list', 'nodeLinker', 'virtualStoreDir'],
  ]);
  expect(calls).toHaveLength(16);
}

it.each([[false, 'sha1'], [true, 'sha256']] as const)('reattests once per stop without reissuing launches (%s, %s)',
  (changedLaunch, format) => registryWorkspace(changedLaunch, format), 120_000);

it.each(['package.json', 'pnpm-workspace.yaml', '.npmrc', 'OMNITRON_SDK_INSPECTION_PNPM'].flatMap(input => [
  { input, stage: 'initial', pin: 1, count: 2 }, { input, stage: 'final', pin: 6, count: 3 },
]))('rejects a changed $input across the $stage simultaneous SDK reads', async ({ input, pin, count }) => {
    await registryWorkspace(false, 'sha1', async (checkout, inspect) => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const spy = vi.mocked(spawn);
      let pins = 0, issued = 0, closed = 0, simultaneous = 0;
      spy.mockClear().mockImplementation((program, args, options) => {
        const child = actual.spawn(program, args, options);
        if (program !== 'pnpm' || !Array.isArray(args)) return child;
        if (args.includes('--version')) pins++;
        else if (pins === pin) {
          issued++;
          child.once('close', () => {
            if (!closed) simultaneous = issued;
            // No sleep or mocked command output. All simultaneous readers
            // consumed the original files before this last close is delivered.
            if (++closed !== count) return;
            if (input === 'OMNITRON_SDK_INSPECTION_PNPM') vi.stubEnv(input, path.join(checkout, 'other-pnpm'));
            else appendFileSync(path.join(checkout, input), '\n');
          });
        }
        return child;
      });
      try {
        await expect(inspect()).rejects.toThrow('SDK inspection inputs changed');
        expect({ simultaneous, closed }).toEqual({ simultaneous: count, closed: count });
        if (pin === 1) {
          expect(pins).toBe(1);
          expect(spy.mock.calls.some(([, args]) => args?.includes('install'))).toBe(false);
        } else inspectionLaunches();
      } finally { spy.mockImplementation(actual.spawn); }
    });
  }, 45_000);

async function registryWorkspace(changedLaunch: boolean, format: 'sha1' | 'sha256',
  probe?: (checkout: string, inspect: () => Promise<unknown>) => Promise<void>) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'registry-stack-')));
  const checkout = path.join(temp, 'current'), source = path.join(temp, 'previous');
  const home = path.join(temp, 'home'), records = path.join(home, 'runtime/local-updates');
  const state = (dir: string) => path.join(dir, '.omnitron/dev-sdk');
  const json = (file: string, input: unknown) => fs.writeFile(file, JSON.stringify(input), { mode: 0o600 });
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim();
  const commit = async (dir: string, message: string) => {
    await git(dir, 'add', '.');
    await git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', message);
  };
  const api = { name: 'api', cwd: path.join(checkout, 'apps/api'), script: 'start.js' };
  const worker = { name: 'worker', cwd: path.join(checkout, 'apps/worker'), script: 'start.js',
    watch: false, staticCheckoutFiles: ['site.css'] };
  const style = path.join(worker.cwd, 'site.css');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('OMNITRON_HOME', home);
  try {
    const name = '@omnitron-dev/probe';
    const manifest = { name: 'fixture', private: true, dependencies: { [name]: '1.0.0' } };
    const settings = 'packages: []\noffline: true\npmOnFail: ignore\nnodeLinker: isolated\n';
    const lock = JSON.stringify({ lockfileVersion: '9.0', settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: { '.': { dependencies: { [name]: { specifier: '1.0.0', version: '1.0.0' } } } },
      packages: { [name + '@1.0.0']: { resolution: { integrity: 'sha512-' + 'A'.repeat(86) + '==' } } },
      snapshots: { [name + '@1.0.0']: {} } }) + '\n';
    for (const dir of [source, checkout]) {
      await fs.mkdir(state(dir), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(state(dir), 'operation.sqlite'), '', { mode: 0o600 });
      await git(dir, 'init', '-q', '--object-format=' + format);
      await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules/\n.omnitron/\n');
      await json(path.join(dir, 'package.json'), manifest);
      await fs.writeFile(path.join(dir, 'pnpm-workspace.yaml'), settings);
      await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), lock);
      await fs.writeFile(path.join(dir, 'entry.js'), dir === source ? 'void 0' : 'void 1');
      await fs.mkdir(path.join(dir, 'research'));
      await fs.writeFile(path.join(dir, 'research/notes.md'), 'original notes');
      if (dir === checkout && changedLaunch) {
        for (const app of [api, worker]) {
          await fs.mkdir(app.cwd, { recursive: true });
          await fs.writeFile(path.join(app.cwd, app.script), 'void 0');
        }
        await fs.writeFile(path.join(dir, 'omnitron.config.js'), 'export default {}');
        await json(path.join(worker.cwd, 'package.json'), { private: true });
        await fs.writeFile(style, 'body {}');
      }
      await commit(dir, 'Initial fixture');
    }
    const installationRevision = await git(checkout, 'rev-parse', 'HEAD');
    const installationTree = await git(checkout, 'rev-parse', 'HEAD^{tree}');
    await fs.writeFile(path.join(checkout, 'research/notes.md'), 'second revision');
    await commit(checkout, 'Edit notes after SDK installation');
    const store = path.join(checkout, 'node_modules/.pnpm'), entry = path.join(store, 'probe');
    await fs.mkdir(entry, { recursive: true });
    await fs.mkdir(path.join(checkout, 'node_modules/@omnitron-dev'));
    await json(path.join(entry, 'package.json'), { name, version: '1.0.0' });
    await fs.symlink(entry, path.join(checkout, 'node_modules', name));
    await json(path.join(checkout, 'node_modules/.modules.yaml'), { nodeLinker: 'isolated', virtualStoreDir: '.pnpm' });
    await fs.writeFile(path.join(store, 'lock.yaml'), lock);
    await fs.mkdir(records, { recursive: true, mode: 0o700 });
    const revision = await git(checkout, 'rev-parse', 'HEAD'), previousRevision = await git(source, 'rev-parse', 'HEAD');
    const initial = scopedFixture();
    const { attempt, receipt, status, live, view } = initial;
    receipt.plan.watches[0]!.directory = receipt.acceptance.watches[0]!.directory = view.apps[0]!.directory = api.cwd;
    view.apps[0]!.definitionRevision = 0;
    const release = { ...attempt.distribution.release, directory: path.join(temp, 'archives') };
    const distribution = { ...attempt.distribution, directory: checkout, revision: installationRevision, release, imports: 1,
      lock: createHash('sha256').update(lock).digest('hex'), inputs: digest({ manifests: [['', manifest]],
        settings: [['pnpm-workspace.yaml', settings], ['.npmrc', null]],
        installation: { nodeLinker: 'isolated', virtualStoreDir: store } }) };
    const plan = { operation: 'registry', before: { directory: source, revision: previousRevision }, after: distribution,
      start: { target, stop: attempt.stop, digest: attempt.digest } };
    Object.assign(attempt, { previousRevision, distribution, plan, profile: { root: checkout, source }, review: digest(plan) });
    const planned = receipt.plan.stacks[0]!, accepted = receipt.acceptance.stacks[0]!;
    planned.path = checkout;
    const base = { ...planned.registrySdk!, root: checkout, registeredPath: checkout, attemptSha256: digest(attempt),
      revision: installationRevision, tree: installationTree,
      review: attempt.review, lock: distribution.lock, inputs: distribution.inputs, imports: 1 };
    planned.registrySdk = accepted.registrySdk = base;
    receipt.plan.instance = home;
    status.execution.consoleStartup.review.digest = receipt.digest = digest(receipt.plan);
    const originalFile = path.join(state(checkout), 'start-attempts.json');
    await json(originalFile, { 'workspace/dev': attempt });
    const original = await fs.readFile(originalFile, 'utf8');
    await json(path.join(records, 'current.json'), receipt);
    const transition = { id: attempt.transition, phase: 'committed', launch: { ...attempt.launch, target,
      generations: attempt.generations, digest: attempt.digest }, review: attempt.review, source };
    ports.status.mockResolvedValue(transition);
    ports.runtimeFiles.mockClear().mockImplementation(ports.files);
    ports.archive.mockImplementation(async (_root, _lock, projectCommit) => ({ release, frameworkCommit: distribution.framework,
      projectCommit, verifyInstallation: vi.fn(), verifyWorkingArchives: vi.fn() }));
    Object.assign(status.execution, { ownerRuntime: { node: process.version, platform: process.platform,
      abi: process.versions.modules, arch: process.arch } });
    let timeTick = 10;
    const read = () => ({ ...live, health: { ...live.health, observedAt: time(timeTick++),
      apps: names.map(name => ({ name, node: 'local', status: 'healthy', checks: [] })) } });
    const getStack = vi.fn(async () => read());
    const failedProbe = () => {
      const sample = structuredClone(read());
      sample.health.status = 'unhealthy';
      sample.health.apps[0]!.status = 'unhealthy';
      Object.assign(sample.apps[0]!, { health: 'unhealthy' });
      return sample;
    };
    const start = vi.fn(), stop = vi.fn();
    const launchDigest = changedLaunch ? digest('new reviewed bootstrap') : review;
    live.infrastructureReview = launchDigest;
    const reviewStart = vi.fn(async () => ({ protocol: 1, ...scope, digest: launchDigest as string | null,
      infrastructure: 'preserve', selection: { workingTree: true } }));
    ports.service.mockResolvedValue({ listProjects: async () => [{ name: scope.project, path: checkout, registeredAt: time(0), enabledStacks: ['dev'] }],
      getStack, assertSdkMutable: vi.fn(), startStack: start, stopStack: stop,
      reviewStackStart: reviewStart });
    const observe = vi.fn(async () => structuredClone(status));
    const publication = { attempt: 2, accepted: 2, state: 'stable' };
    ports.client.mockReturnValue({ status: observe, service: ports.service,
      inspectSourceWatch: async ({ name }: { name: string }) => ({ name, online: true, registration: structuredClone(view.apps[0]), build: publication }),
      getWatchStatus: async () => structuredClone(view), disconnect: vi.fn() });
    const args = ['reattest', '--project-dir', checkout, '--stack', 'dev', '--revision', revision];
    if (probe) {
      ports.files.mockClear();
      await probe(checkout, () => sdk.sdkCommand([...args, '--check']));
      expect(ports.runtimeFiles).not.toHaveBeenCalled();
      expect(ports.files).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(await fs.readFile(originalFile, 'utf8')).toBe(original);
      expect((await fs.readdir(state(checkout))).filter(name => name.startsWith('registry-review-'))).toEqual([]);
      return;
    }
    await expect(sdk.inspectSdk(checkout, 'dev')).rejects.toThrow('does not prove');
    expect(ports.runtimeFiles).not.toHaveBeenCalled();
    ports.files.mockClear();
    const pending = structuredClone(status);
    pending.execution.recovery.status = 'pending';
    observe.mockResolvedValueOnce(status).mockResolvedValueOnce(pending);
    vi.mocked(spawn).mockClear();
    await sdk.sdkCommand([...args, '--check']);
    const preview = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(preview).toMatchObject({ state: 'reviewed', revision, confirmed: names });
    expect(preview.evidence.registrySdk).toMatchObject({ revision, tree: await git(checkout, 'rev-parse', 'HEAD^{tree}'),
      framework: distribution.framework });
    inspectionLaunches();
    expect(ports.files).toHaveBeenCalledTimes(1);
    expect(ports.runtimeFiles).toHaveBeenCalledTimes(1);
    const proofs = async () => (await fs.readdir(state(checkout))).filter(name => name.startsWith('registry-review-'));
    expect(await proofs()).toEqual([]);
    if (!changedLaunch) {
      const check = () => sdk.reattestRegistrySdk(checkout, 'dev', revision, { check: true });
      ports.files.mockClear();
      const unavailable = structuredClone(status);
      unavailable.execution.connection.status = 'disconnected';
      const wrongBuild = structuredClone(status);
      wrongBuild.execution.supervision.guardianBuild.commit = old.commit;
      const stalePending = structuredClone(pending);
      stalePending.execution.observedAgeMs = 5001;
      const invalidAge = structuredClone(status);
      invalidAge.execution.observedAgeMs = Number.NaN;
      for (const [sample, reason] of [
        [unavailable, 'owner disconnected'],
        [wrongBuild, 'guardian build mismatch'],
        [stalePending, 'stale owner observation'],
        [invalidAge, 'invalid owner observation age'],
      ] as const) {
        observe.mockResolvedValueOnce(status).mockResolvedValueOnce(sample);
        await expect(check()).rejects.toThrow(reason);
      }
      expect(ports.files).not.toHaveBeenCalled();
      expect(await proofs()).toEqual([]);
      const partial = failedProbe();
      partial.health.apps[1]!.status = 'unknown';
      Object.assign(partial.apps[1]!, { health: 'unknown' });
      getStack.mockResolvedValueOnce(read()).mockResolvedValueOnce(partial);
      await expect(check()).rejects.toThrow('incomplete or stale');
      // localStack reads the selection once before the owner observations.
      const failAtReview = () => getStack.mockResolvedValueOnce(read()).mockResolvedValueOnce(failedProbe());
      const stale = read();
      failAtReview().mockResolvedValueOnce(stale);
      await expect(check()).rejects.toThrow('incomplete or stale');
      const moved = structuredClone(status);
      moved.apps[1]!.processes[0]!.pid++;
      failAtReview();
      observe.mockResolvedValueOnce(status).mockResolvedValueOnce(status).mockResolvedValueOnce(moved);
      await expect(check()).rejects.toThrow('changed during');
      expect(ports.files).not.toHaveBeenCalled();
      getStack.mockClear();
      failAtReview();
      observe.mockResolvedValueOnce(status).mockResolvedValueOnce(pending);
      ports.files.mockImplementationOnce(() => { getStack.mockResolvedValueOnce(failedProbe()); });
      await expect(check()).resolves.toMatchObject({ digest: preview.digest });
      expect(getStack).toHaveBeenCalledTimes(8);
      expect(ports.files).toHaveBeenCalledTimes(1);
      expect(await proofs()).toEqual([]);
    }
    const runtime = { ...planned, startReview: launchDigest, infrastructureReview: launchDigest,
      apps: live.apps.map(app => ({ ...app, release: null })) };
    delete runtime.registrySdk;
    const authority = { instance: home, ownerId: status.execution.owner.id, archiveScope: {} };
    const inspect = (stack = runtime, owner: Parameters<typeof sdk.inspectRuntimeRegistrySdk>[4] = authority) =>
      sdk.inspectRuntimeRegistrySdk(checkout, stack, live.stopOperation.id, undefined, owner);
    const gate = (reviewed?: (typeof runtime)[]) => sdk.preflightRuntimeRegistrySdks(
      [{ registeredPath: checkout, stack: runtime, stop: live.stopOperation.id }], authority, reviewed);
    // Match the entire diagnostic. Git paths, file names and commit IDs stay private.
    const checkoutError = (detail: string) =>
      new Error('Expected clean vendored checkouts including lifecycle scripts at their reviewed revisions. SDK ' + detail);
    const dirtyPrevious = checkoutError('rollback checkout (--previous) for workspace/dev has uncommitted changes.');
    if (!changedLaunch) {
      await gate();
      const baseline = await inspect();
      expect(baseline?.revision).toBe(installationRevision);
      expect(baseline?.tree).toBe(installationTree);
      expect(baseline?.scopedReview).toBeUndefined();
      await fs.writeFile(path.join(checkout, 'research/notes.md'), 'staged notes');
      await git(checkout, 'add', 'research/notes.md');
      await fs.writeFile(path.join(checkout, 'research/notes.md'), 'changed notes');
      await fs.writeFile(path.join(checkout, 'draft.txt'), 'private draft');
      const dirty = await git(checkout, 'status', '--porcelain');
      await gate();
      expect(await inspect()).toEqual(baseline);
      expect(await git(checkout, 'status', '--porcelain')).toBe(dirty);
      expect(await git(checkout, 'show', ':research/notes.md')).toBe('staged notes');
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision, { check: true })).rejects.toThrow();
      await commit(checkout, 'Update notes');
      await gate([{ ...runtime, registrySdk: baseline! }]);
      expect(await inspect()).toEqual(baseline);
      await expect(gate([{ ...runtime, registrySdk: { ...baseline!, revision } }])).rejects.toThrow('evidence changed');
      await expect(gate([{ ...runtime, registrySdk: { ...baseline!, tree: await git(checkout, 'rev-parse', 'HEAD^{tree}') } }]))
        .rejects.toThrow('evidence changed');
      await json(path.join(checkout, 'package.json'), { ...manifest, omnitron: { release: { frameworkInput: 'vendored' } } });
      await expect(inspect()).rejects.toThrow('manifest differs');
      await json(path.join(checkout, 'package.json'), manifest);
      await fs.writeFile(path.join(checkout, 'pnpm-lock.yaml'), lock + '\n');
      await expect(inspect()).rejects.toThrow(/lock|differs/i);
      await fs.writeFile(path.join(checkout, 'pnpm-lock.yaml'), lock);
      expect(await inspect()).toEqual(baseline);
      await git(checkout, 'checkout', '-q', '--detach', revision);
    }
    if (changedLaunch) {
      await expect(gate()).rejects.toThrow(/exact accepted.*workspace\/dev.*local-sync --status/);
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision)).rejects.toThrow('approve the exact digest');
      await expect(inspect()).rejects.toThrow('exact accepted');
      const sample = await reviewStart();
      const refused = (message: string) => ({ ...sample, digest: null, targets: [{ node: 'local',
        infrastructure: { protocol: 1, mode: 'preserve', digest: null, checks: [
          { code: 'infrastructure.preserved', state: 'pass' },
          { code: 'infrastructure.preservation-blocked', state: 'blocked', resource: 'private-resource', message },
        ] } }] });
      const probe = refused('Cannot preserve: latest native probe failed.');
      const approve = () => sdk.sdkCommand([...args, '--review', preview.digest]);
      for (const [reason, result] of [
        ['native-probe-failed', probe],
        ['infrastructure.preservation-blocked', refused('Cannot preserve: latest native probe failed. private-detail')],
        ['infrastructure-review-required', { ...sample, digest: null }],
        ['infrastructure-review-invalid', { ...sample, digest: 'private-invalid' }],
        ['infrastructure-review-invalid', { ...probe, stack: 'private-other' }],
        ['infrastructure-review-unavailable', Error('private-transport')],
      ] as const) {
        reviewStart.mockClear();
        if (result instanceof Error) reviewStart.mockRejectedValueOnce(result);
        else reviewStart.mockResolvedValueOnce(result);
        const error = await approve().catch((failure: unknown) => failure);
        expect(error).toMatchObject({ code: reason, message: expect.stringContaining('[' + reason + ']') });
        expect(String(error)).not.toContain('private-');
        expect(reviewStart).toHaveBeenCalledOnce();
      }
      // A failed final observation cannot persist approval, repeat the
      // measurement or send a start. An explicit fresh check can still
      // recover the identical digest under the same owner and processes.
      ports.runtimeFiles.mockClear();
      reviewStart.mockClear().mockResolvedValueOnce(sample).mockResolvedValueOnce(probe);
      await expect(approve()).rejects.toThrow(/preservation not ready.*workspace\/dev.*stack start workspace dev --dry-run/);
      expect(reviewStart).toHaveBeenCalledTimes(2);
      expect(ports.runtimeFiles).toHaveBeenCalledOnce();
      expect(await proofs()).toEqual([]);
      await sdk.sdkCommand([...args, '--check']);
      expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ state: 'reviewed', digest: preview.digest });
      expect(await proofs()).toEqual([]);
      reviewStart.mockResolvedValueOnce(sample).mockResolvedValueOnce({ ...sample, digest: review });
      await expect(approve()).rejects.toThrow(/infrastructure-review-changed.*launch or infrastructure changed/);
      expect(start).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      live.infrastructureReview = review;
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision, { check: true })).rejects.toThrow('owner is not ready');
      live.infrastructureReview = launchDigest;
      expect(await proofs()).toEqual([]);
    }
    ports.files.mockClear();
    const changed = structuredClone(status);
    changed.apps[1]!.processes[0]!.pid++;
    observe.mockResolvedValueOnce(status).mockResolvedValueOnce(pending).mockResolvedValueOnce(changed);
    await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision)).rejects.toThrow('inventory changed');
    expect(ports.files).not.toHaveBeenCalled();
    await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision, { review: digest('other') })).rejects.toThrow('has changed');
    ports.files.mockImplementationOnce(() => { status.execution.epoch++; });
    await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision)).rejects.toThrow('changed during');
    status.execution.epoch--;
    expect(await proofs()).toEqual([]);
    ports.runtimeFiles.mockClear();
    await sdk.sdkCommand(changedLaunch ? [...args, '--review', preview.digest] : args);
    expect(ports.runtimeFiles).toHaveBeenCalledTimes(changedLaunch ? 1 : 0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ state: 'accepted', digest: preview.digest });
    expect(await proofs()).toHaveLength(1);
    const proof = path.join(state(checkout), (await proofs())[0]!);
    const bytes = await fs.readFile(proof, 'utf8');
    const first = await fs.stat(proof);
    expect((await sdk.reattestRegistrySdk(checkout, 'dev', revision, { review: preview.digest })).digest).toBe(preview.digest);
    expect((await fs.stat(proof)).ino).toBe(first.ino);
    expect(await sdk.inspectSdk(checkout, 'dev')).toMatchObject({ refresh: { confirmed: names,
      evidence: { kind: 'stack-reattest', registrySdk: { revision, stop: live.stopOperation.id }, review: preview.digest } } });
    view.apps[0]!.definitionRevision++;
    await expect(sdk.inspectSdk(checkout, 'dev')).rejects.toThrow('different or untrusted');
    expect(await fs.readFile(originalFile, 'utf8')).toBe(original);
    expect(JSON.parse(await fs.readFile(path.join(records, 'current.json'), 'utf8'))).toEqual(receipt);
    if (changedLaunch) {
      view.apps[0]!.definitionRevision--;
      await expect(inspect(runtime, { ...authority, ownerId: randomUUID() })).rejects.toThrow('owner or serving generations');
      await expect(inspect(runtime, { ...authority, instance: temp })).rejects.toThrow('exact accepted');
      const otherGeneration = structuredClone(runtime);
      otherGeneration.apps[1]!.generation = randomUUID();
      await expect(inspect(otherGeneration)).rejects.toThrow(/owner or serving generations.*workspace\/dev.*Watch status.*local-sync --status/);
      const rebuilt = structuredClone(runtime);
      rebuilt.apps[0]!.generation = randomUUID();
      rebuilt.apps[0]!.pid++;
      const watcher = { name: rebuilt.apps[0]!.handleKey, directory: api.cwd };
      await expect(inspect(rebuilt)).rejects.toThrow('owner or serving generations');
      await expect(inspect(rebuilt, { ...authority, watches: [{ ...watcher, directory: worker.cwd }] }))
        .rejects.toThrow('owner or serving generations');
      await expect(inspect(otherGeneration, { ...authority, watches: [watcher] })).rejects.toThrow('owner or serving generations');
      expect(await inspect(rebuilt, { ...authority, watches: [watcher] })).toEqual(await inspect());
      ports.runtimeFiles.mockClear();
      const archives = ports.archive.mock.calls.length;
      await gate();
      await fs.writeFile(path.join(source, 'entry.js'), 'void 2');
      await expect(gate()).rejects.toThrow(dirtyPrevious);
      expect(ports.archive).toHaveBeenCalledTimes(archives);
      expect(ports.runtimeFiles).not.toHaveBeenCalled();
      await expect(inspect()).rejects.toThrow(dirtyPrevious);
      await commit(source, 'Changed rollback checkout');
      await expect(gate()).rejects.toThrow(checkoutError('rollback checkout (--previous) for workspace/dev is at a different revision.'));
      await git(source, 'checkout', '-q', '--detach', previousRevision);
      const pin = await inspect();
      expect(ports.archive.mock.calls.at(-1)?.[4]).toBe(authority.archiveScope);
      expect(ports.runtimeFiles).toHaveBeenCalledTimes(2);
      expect(pin?.scopedReview).toEqual({ startReview: launchDigest, digest: preview.digest });
      const approved = [{ ...runtime, registrySdk: pin! }];
      await gate(approved);
      const parsed = ports.archive.mock.calls.length;
      await fs.writeFile(path.join(checkout, 'entry.js'), 'void 3');
      await gate(approved);
      const runtimeStatus = (id: string) =>
        sdk.sdkCommand(['status', '--project-dir', checkout, '--stack', 'dev', '--runtime-review', id]);
      await expect(runtimeStatus(digest('unapproved'))).rejects.toThrow('Missing or changed runtime stop approval');
      expect(ports.archive).toHaveBeenCalledTimes(parsed);
      expect(ports.runtimeFiles).toHaveBeenCalledTimes(2);
      await runtimeStatus(preview.digest);
      const result = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(result).toMatchObject({ projectCommit: revision, refresh: { evidence: {
        ...preview.evidence, kind: 'runtime-reattest', review: preview.digest } } });
      await expect(sdk.inspectSdk(checkout, 'dev')).rejects.toThrow('uncommitted changes');
      await commit(checkout, 'changed checkout');
      for (const prior of [undefined, approved]) await gate(prior);
      const generation = live.apps[0]!.generation;
      const rebuild = (id: typeof generation) => {
        live.apps[0]!.generation = status.apps[0]!.generation = view.apps[0]!.generation = id;
      };
      rebuild(randomUUID());
      await runtimeStatus(preview.digest);
      expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toEqual(result);
      publication.accepted--;
      await expect(runtimeStatus(preview.digest)).rejects.toThrow('not accepted');
      publication.accepted++;
      rebuild(generation);
      expect(await fs.readFile(proof, 'utf8')).toBe(bytes);
      await git(checkout, 'checkout', '-q', '--detach', revision);
      // Two Docker renewals before the first handoff keep the original scoped
      // approval. Both the live SDK reader and the cold admission must agree.
      const renewed = twice(initial, false, checkout);
      Object.assign(runtime, renewed, { startReview: renewed.infrastructureReview });
      Object.assign(live, renewed);
      const launch = await reviewStart();
      reviewStart.mockResolvedValue({ ...launch, digest: renewed.infrastructureReview });
      await gate();
      expect(await inspect()).toEqual(pin);
      expect(await sdk.inspectSdk(checkout, 'dev')).toMatchObject({ refresh: {
        evidence: { kind: 'stack-reattest', review: preview.digest } } });
      await expect(inspect({ ...runtime, sourceRenewals: renewed.sourceRenewals.slice(1) })).rejects.toThrow('renewal');
      runtime.registrySdk = pin!;
      expect(await inspect()).toEqual(pin);
      const stripped = structuredClone(runtime);
      delete stripped.registrySdk!.scopedReview;
      await expect(inspect(stripped)).rejects.toThrow('evidence changed');
      await expect(inspect({ ...runtime, startReview: review })).rejects.toThrow('does not match');

      // The owner replacement retains both the original installation proof
      // and a direct pin to the scoped launch. No live generation is reused.
      await json(path.join(records, receipt.digest + '.json'), receipt);
      const successor = structuredClone(receipt);
      successor.plan.before.ownerId = authority.ownerId;
      successor.plan.stacks = [runtime];
      const configuration = { protocol: 1, registryDigest: digest('registry'), inventoryDigest: digest('inventory'),
        ownerId: authority.ownerId, projects: [], stacks: [{ ...scope, path: checkout, definition: { type: 'local' },
          entries: [api, worker], launches: [api, worker].map(app => ({ ...app, name: handle(app.name) })),
          review: await reviewStart() }] };
      successor.plan.configuration!.sha256 = digest(configuration);
      await json(path.join(records, 'configuration-' + digest(configuration) + '.json'), configuration);
      successor.acceptance.ownerId = status.execution.owner.id = randomUUID();
      successor.acceptance.stacks[0]!.registrySdk = pin!;
      for (const [i, app] of live.apps.entries()) {
        app.generation = status.apps[i]!.generation = successor.acceptance.stacks[0]!.apps[i]!.generation = randomUUID();
        view.apps.filter(w => w.name === app.handleKey).forEach(w => { w.generation = app.generation; });
      }
      successor.digest = status.execution.consoleStartup.review.digest = digest(successor.plan);
      await json(path.join(records, 'current.json'), successor);
      expect(await inspect()).toEqual(pin);
      const inherited = { ...runtime, apps: live.apps.map(app => ({ ...app, release: null })) };
      delete inherited.registrySdk;
      const successorOwner = { instance: home, ownerId: status.execution.owner.id };
      expect(await inspect(inherited, successorOwner)).toEqual(pin);
      expect(await sdk.inspectSdk(checkout, 'dev')).toMatchObject({ refresh: { confirmed: names,
        evidence: { kind: 'local-sync', registrySdk: pin } } });
      const tampered = JSON.parse(bytes);
      tampered.plan.epoch++;
      tampered.digest = digest(tampered.plan);
      await json(proof, tampered);
      await expect(inspect(inherited, successorOwner)).rejects.toThrow(/owner or serving generations.*workspace\/dev.*local-sync --status/);
      await expect(sdk.inspectSdk(checkout, 'dev')).rejects.toThrow('does not prove');
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', revision, { check: true })).rejects.toThrow('different scoped SDK evidence');
      await fs.writeFile(proof, bytes);

      // Real accepted handoff. No application input or watch changed.
      const readNative = () => sdk.preflightRuntimeRegistrySdks(
        [{ registeredPath: checkout, stack: inherited, stop: live.stopOperation.id }], successorOwner);
      await readNative();
      await fs.writeFile(path.join(checkout, 'research/notes.md'), 'changed notes');
      await readNative();
      expect(await inspect(inherited, successorOwner)).toEqual(pin);
      await commit(checkout, 'Update notes');
      const notes = await git(checkout, 'rev-parse', 'HEAD');
      await readNative();
      expect(await inspect(inherited, successorOwner)).toEqual(pin);
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', notes, { check: true })).rejects.toThrow('outside the accepted static boundary');
      await git(checkout, 'checkout', '-q', '--detach', revision);
      await readNative();

      // Static reviews after this handoff use the same stop approval and
      // original accepted tree. Neither a preview nor a stale digest writes.
      const assetProof = (key: string) => path.join(state(checkout), 'registry-checkout-' + key + '.json');
      const changeStyle = async (color: string) => {
        await fs.writeFile(style, 'body { color: ' + color + ' }');
        await commit(checkout, color);
        const head = await git(checkout, 'rev-parse', 'HEAD');
        const value = await sdk.reattestRegistrySdk(checkout, 'dev', head, { check: true });
        await expect(fs.stat(assetProof(value.digest))).rejects.toMatchObject({ code: 'ENOENT' });
        return value;
      };
      const approve = async (value: Awaited<ReturnType<typeof changeStyle>>) => {
        const result = await sdk.reattestRegistrySdk(checkout, 'dev', value.revision, { review: value.digest });
        expect(result).toEqual({ ...value, state: 'accepted' });
        expect(await sdk.inspectSdk(checkout, 'dev')).toMatchObject({ refresh: { evidence: value.evidence } });
        const stored = await fs.readFile(assetProof(value.digest), 'utf8');
        expect(JSON.parse(stored).plan).toMatchObject({ startReview: launchDigest, accepted: successor.digest,
          servingReview: renewed.infrastructureReview, checkout: { revision, tree: pin!.tree, changes: 1 } });
        return stored;
      };
      const firstAsset = await changeStyle('navy'), firstBytes = await approve(firstAsset);
      // A separately reviewed stylesheet does not replace the installation
      // or its original stop approval in an Omnitron-only update.
      await readNative();
      expect(await inspect(inherited, successorOwner)).toEqual(pin);
      const nextAsset = await changeStyle('green');
      const replay = () => sdk.reattestRegistrySdk(checkout, 'dev', nextAsset.revision, { review: nextAsset.digest });
      const physical = live.runtimeScope;
      live.runtimeScope = { ...physical, project: 'other' };
      await expect(replay()).rejects.toThrow('working-tree start');
      live.runtimeScope = physical;
      const replaced = structuredClone(renewed.sourceRenewals);
      replaced[1]!.parent = digest('unrelated predecessor');
      replaced[1]!.digest = renewalDigest(replaced[1]!);
      for (const sourceRenewals of [replaced, [...renewed.sourceRenewals].reverse(), renewed.sourceRenewals.slice(1)]) {
        Object.assign(live, { sourceRenewals });
        await expect(replay()).rejects.toThrow('Incomplete source renewal history');
      }
      Object.assign(live, renewed);
      await expect(sdk.reattestRegistrySdk(checkout, 'dev', nextAsset.revision,
        { review: firstAsset.digest })).rejects.toThrow('has changed');
      await expect(fs.stat(assetProof(nextAsset.digest))).rejects.toMatchObject({ code: 'ENOENT' });
      await approve(nextAsset);
      await json(proof, tampered);
      await expect(sdk.inspectSdk(checkout, 'dev')).rejects.toThrow('different scoped SDK evidence');
      await fs.writeFile(proof, bytes);
      expect(await sdk.inspectSdk(checkout, 'dev')).toMatchObject({ refresh: { evidence: nextAsset.evidence } });
      expect(await fs.readFile(assetProof(firstAsset.digest), 'utf8')).toBe(firstBytes);
      expect(await proofs()).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(path.join(records, 'current.json'), 'utf8'))).toEqual(successor);

      // A fresh stop under the successor can be approved independently.
      Reflect.deleteProperty(live, 'sourceRenewals');
      live.infrastructureReview = launchDigest;
      reviewStart.mockResolvedValue(launch);
      live.stopOperation.id = randomUUID();
      for (const [i, app] of live.apps.entries()) {
        app.generation = status.apps[i]!.generation = randomUUID();
        view.apps.filter(w => w.name === app.handleKey).forEach(w => { w.generation = app.generation; });
      }
      const second = await sdk.reattestRegistrySdk(checkout, 'dev', nextAsset.revision, { check: true });
      expect(second.digest).not.toBe(preview.digest);
      await sdk.reattestRegistrySdk(checkout, 'dev', nextAsset.revision, { review: second.digest });
      expect(await proofs()).toHaveLength(2);
      expect(await fs.readFile(originalFile, 'utf8')).toBe(original);
    }
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    // The next inspection of the same workspace must observe a changed pin.
    vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', '');
    await json(path.join(checkout, 'package.json'), { ...manifest, packageManager: 'pnpm@0.0.1' });
    vi.mocked(spawn).mockClear();
    await expect(sdk.inspectSdk(checkout)).rejects.toThrow('exact project package-manager pin');
    expect(vi.mocked(spawn).mock.calls.filter(([program]) => program === 'pnpm'))
      .toEqual([['pnpm', expect.arrayContaining(['--version']), expect.anything()]]);
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(temp, { recursive: true, force: true });
  }
}
