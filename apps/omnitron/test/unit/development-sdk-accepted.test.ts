import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import * as sdk from '../../bin/sdk.js';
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
    stopOperation: { id: stop, keepInfrastructure: true, phase: 'stopped', intentCommitted: true, supersededAt: time(0) },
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
