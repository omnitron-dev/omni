import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import { parsePairPlan, assertPairPlan, checkApplicationChildren } from '../../src/commands/systemd-pair-plan.js';
import { directPairFixture, systemPairPlanFixture as fixture, systemPairHandoffFixture, systemPairProjectFixture } from './systemd-pair-plan.fixture.js';
import type { RuntimeUpdatePlan } from '../../src/shared/dto/runtime-update.js';
import { directPairConfiguration } from '../../src/shared/dto/runtime-update.js';
import { emptySystemIntent } from '../../src/shared/system-preview.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

it('binds a dedicated direct review to zero resources and just the three native roles', () => {
  const { raw, real } = directPairFixture();
  const resources = { schemaScope: 'node' as const, containers: [], database: null };
  const { projects: _unused, ...pair } = raw.pair;
  const stackReviews = { ...pair.stackReviews, resources, stacks: [],
    runtimes: pair.stackReviews.runtimes.map(r => ({ ...r, intent: emptySystemIntent })) };
  const empty = { ...raw, host: { ...raw.host, apps: [], stacks: [] }, pair: { ...pair, stackReviews } };
  const binding = parsePairPlan(empty, hash(empty));
  expect(binding.apps).toEqual([]);
  const { systemPair, before } = real;
  delete real.stackAdmissionProtocol;
  delete systemPair!.projects;
  systemPair!.hostReview = binding.hostReview;
  systemPair!.emptySystem = true;
  before.retiredPids = [before.guardianPid, before.backendPid];
  real.stacks = [];
  real.infrastructure = { ...real.infrastructure, ...resources, digest: emptySystemIntent };
  assertPairPlan(binding, real);
  expect(directPairConfiguration(real)).toBe(systemPair!.restartSha256);
  const { emptySystem: _empty, ...missingFlag } = systemPair!;
  for (const delta of [
    { before: { ...before, retiredPids: [...before.retiredPids, 500] } },
    { before: { ...before, scope: 'user' as const } }, { stackAdmissionProtocol: 1 as const },
    { excluded: fixture().real.stacks.map(({ project, stack }) => ({ project, stack, reason: 'remote' as const })) },
    { infrastructure: { ...real.infrastructure, database: hash('unexpected') } },
    { systemPair: { ...systemPair!, projects: [] } }, { systemPair: missingFlag },
  ]) {
    const plan = { ...real, ...delta };
    expect(() => assertPairPlan(binding, plan)).toThrow();
    expect(() => directPairConfiguration(plan)).toThrow();
  }
  for (const changed of [
    { host: { ...empty.host, apps: raw.host.apps } }, { host: { ...empty.host, stacks: raw.host.stacks } },
    { pair: { ...empty.pair, projects: raw.pair.projects } }, { schema: 4 }, { schema: 3 },
    ...[{ resources: { ...resources, database: hash('db') } }, { resources: { ...resources, schemaScope: 'enrolled-node' } },
      { resources: { ...resources, containers: raw.pair.stackReviews.resources.containers } },
      { stacks: raw.pair.stackReviews.stacks }, { runtimes: raw.pair.stackReviews.runtimes }]
      .map(change => ({ pair: { ...empty.pair, stackReviews: { ...stackReviews, ...change } } })),
  ]) {
    const value = { ...empty, ...changed };
    expect(() => parsePairPlan(value, hash(value))).toThrow();
  }
});

it('binds a direct replacement of the three incumbent roles and refuses a retained backend on return', () => {
  const { raw, real } = directPairFixture();
  const binding = parsePairPlan(raw, hash(raw));
  expect(binding.request).toEqual({ ...raw.pair.restore, target: raw.candidate.runtime });
  expect(binding.previousBackend).toBeUndefined();
  assertPairPlan(binding, real);
  real.configuration = { basis: 'retained-next-start', sha256: real.systemPair!.restartSha256 };
  expect(() => assertPairPlan(binding, real)).toThrow('retained');
  delete real.configuration;
  delete real.systemPair!.direct;
  expect(() => assertPairPlan(binding, real)).toThrow('direct');
});

it('refuses mixed and direct evidence even under a newly computed review', () => {
  const { raw } = directPairFixture();
  const { pair, host, candidate } = raw;
  const { runtimes } = pair.stackReviews;
  for (const changed of [
    { ownerBaseline: raw.baseline }, { backendQualification: raw.qualification },
    { host: { ...host, versions: fixture().raw.host.versions } },
    { pair: { ...pair, fleet: pair.stage } }, { rollout: randomUUID() },
    { pair: { ...pair, restore: { ...pair.restore, backend: candidate.runtime } } },
    { candidate: { ...candidate, previous: candidate.commit } },
    { pair: { ...pair, stackReviews: { ...pair.stackReviews, runtimes: [...runtimes, ...runtimes] } } },
    { pair: { ...pair, stackReviews: { ...pair.stackReviews, runtimes: [...runtimes].reverse() } } },
    { pair: { ...pair, stackReviews: { ...pair.stackReviews, runtimes: [{ ...runtimes[0], intent: hash('drift') }, runtimes[1]] } } },
  ]) {
    const plan = { ...raw, ...changed };
    expect(() => parsePairPlan(plan, hash(plan))).toThrow();
  }
});

it.each(['ownerCompilers', 'backendCompilers'] as const)('binds %s to the reviewed boot without extending the application set', key => {
  const { raw, real } = fixture();
  const binding = parsePairPlan(raw, hash(raw));
  const boot = randomUUID();
  real.before.ownerLifetime = boot + ':120';
  const valid = { pid: 981, lifetime: boot + ':123', packageIndex: 12, version: '1.2.3', sha256: hash('compiler') };
  real.before[key] = [valid, { ...valid, pid: 983 }];
  assertPairPlan(binding, real);
  real.before[key === 'ownerCompilers' ? 'backendCompilers' : 'ownerCompilers'] = [{ ...valid, pid: 982 }];
  assertPairPlan(binding, real);
  for (const invalid of [[], [valid, valid], [{ ...valid, pid: 983 }, valid],
    [valid, { ...valid, pid: 983, sha256: hash('other') }], [valid, { ...valid, pid: 983, version: '1.2.4' }],
    [valid, { ...valid, pid: 983, packageIndex: 13 }], Array.from({ length: 17 }, (_, i) => ({ ...valid, pid: 990 + i }))]) {
    real.before[key] = invalid;
    expect(() => assertPairPlan(binding, real)).toThrow('compiler');
  }
  for (const drift of [{ pid: real.before.ownerPid }, ...real.before.retiredPids.map(pid => ({ pid })),
    { pid: 982 }, { pid: -1 }, { lifetime: boot + ':119' }, { lifetime: randomUUID() + ':123' }, { packageIndex: 0 },
    { version: 'arbitrary' }, { sha256: '' }, { unreviewed: true }]) {
    real.before[key] = [{ ...valid, ...drift }];
    expect(() => assertPairPlan(binding, real)).toThrow('compiler');
  }
});

it('binds both qualified Fleets, consumer release, sampled workers and all retained containers', () => {
  const { raw, real } = fixture();
  const binding = parsePairPlan(raw, hash(raw));
  expect(binding.request).toEqual({ ...raw.pair.restore, target: raw.candidate.runtime });
  expect(binding).not.toHaveProperty('previousBackend');
  expect(binding.hostReview).toBe(real.systemPair!.hostReview);
  expect(binding.additionalWorkers).toBe(1);
  expect(binding.apps[0]!.release?.id).toBe('retained');
  assertPairPlan(binding, real);
  raw.host.apps.pop();
  assertPairPlan(binding, real);
});

it('keeps the active backend through both cold starts after two completed handoffs', () => {
  const { raw, real } = systemPairHandoffFixture();
  const binding = parsePairPlan(raw, hash(raw));
  expect(binding.request).toEqual({
    owner: raw.ownerBaseline.runtime, guardian: raw.ownerBaseline.runtime,
    backend: raw.candidate.runtime, target: raw.candidate.runtime,
  });
  expect(binding.previousBackend).toBe(raw.baseline.runtime);
  expect(binding.backendCommit).toBe(raw.candidate.commit);
  expect(binding.apps.map(app => app.release?.id ?? null)).toEqual(['retained', null]);
  assertPairPlan(binding, real);
  const { previousBackend, ...missing } = binding;
  expect(() => assertPairPlan(missing, real)).toThrow('retained launch');
  for (const invalid of ['', raw.candidate.runtime, raw.ownerBaseline.runtime])
    expect(() => assertPairPlan({ ...binding, previousBackend: invalid }, real)).toThrow('retained launch');
  real.before.backend = previousBackend!;
  expect(() => assertPairPlan(binding, real)).toThrow('native role');
});

it('allows the exact retained configuration only after the second backend handoff', () => {
  const { raw, real } = systemPairHandoffFixture();
  const binding = parsePairPlan(raw, hash(raw));
  const retained = real.configuration!;
  const staged = fixture();
  const original = parsePairPlan(staged.raw, hash(staged.raw));
  expect(() => assertPairPlan(original, { ...staged.real, configuration: retained })).toThrow('retained launch');
  delete real.configuration;
  expect(() => assertPairPlan(binding, real)).toThrow('retained launch');
  for (const configuration of [null, {}, { ...retained, sha256: hash('other') }, { ...retained, basis: 'other' },
    { ...retained, unchecked: true }]) {
    Object.assign(real, { configuration });
    expect(() => assertPairPlan(binding, real)).toThrow('retained launch');
  }
});

const handoffChanges: Record<string, (plan: ReturnType<typeof systemPairHandoffFixture>['raw']) => void> = {
  'completed handoff marked as staged': plan => { plan.schema = 3; },
  'absent handoff': plan => { Reflect.deleteProperty(plan.pair, 'handoff'); },
  'completed and staged together': plan => { Object.assign(plan.pair, { stage: plan.pair.handoff }); },
  'reused rollout': plan => { plan.pair.fleet.id = plan.pair.handoff.id; },
  'earlier rollout': plan => { plan.rollout = plan.pair.fleet.id; },
  'overlapping transitions': plan => { plan.pair.handoff.createdAt = plan.pair.fleet.createdAt; },
  'previous host version': plan => {
    plan.host.version = plan.backendPublication.version;
    plan.host.versions.backend = plan.host.version;
  },
  'stale version stamp': plan => { plan.host.versions.backend = plan.backendPublication.version; },
  'previous backend identity': plan => { plan.pair.restore.backend = plan.baseline.runtime; },
  'new owner in original pair': plan => { plan.pair.restore.owner = plan.candidate.runtime; },
  'old guardian in target pair': plan => { plan.pair.target.guardian = plan.ownerBaseline.runtime; },
  'missing intermediate build': plan => { Reflect.deleteProperty(plan, 'baseline'); },
  'missing intermediate runtime review': plan => { plan.pair.stackReviews.runtimes.splice(1, 1); },
  'different intermediate intent': plan => { plan.pair.stackReviews.runtimes[1]!.intent = hash('changed'); },
  'absent qualification': plan => { Reflect.deleteProperty(plan, 'backendQualification'); },
  'unproven project': plan => { plan.pair.projects = []; },
  'empty applications': plan => { plan.host.apps = []; },
  'missing stack reviews': plan => { plan.pair.stackReviews.stacks = []; },
  'unauthorized activation': plan => { plan.activationAuthorized = true; },
};
it.each(Object.keys(handoffChanges))('refuses a rehashed post-handoff plan with %s', key => {
  const { raw } = systemPairHandoffFixture();
  handoffChanges[key]!(raw);
  expect(() => parsePairPlan(raw, hash(raw))).toThrow();
});

it('does not accept the CLI envelope or permit a stale digest over a newer plan', () => {
  const { raw } = fixture();
  const token = hash(raw);
  expect(() => parsePairPlan({ plan: raw }, token)).toThrow();
  raw.host.epoch++;
  expect(() => parsePairPlan(raw, token)).toThrow('digest');
});

it('requires exact worker PIDs and generation for an application without its own process', () => {
  const { raw, real } = fixture();
  raw.host.apps[0]!.pid = null;
  real.systemPair!.hostReview = hash(raw);
  const binding = parsePairPlan(raw, hash(raw));
  const app = real.stacks[0]!.apps[0]!;
  expect(() => assertPairPlan(binding, real)).toThrow();
  app.pid = null;
  assertPairPlan(binding, real);
  const original = app.generation;
  app.generation = randomUUID();
  expect(() => assertPairPlan(binding, real)).toThrow();
  app.generation = original;
  real.before.retiredPids[2] = 99;
  expect(() => assertPairPlan(binding, real)).toThrow();
  raw.host.apps[0]!.children = [];
  expect(() => parsePairPlan(raw, hash(raw))).toThrow();
});

const externalChanges: Record<string, (plan: ReturnType<typeof fixture>['raw']) => void> = {
  'schema 2': plan => { plan.schema = 2; },
  'missing root and workers': plan => { plan.host.apps[1]!.pid = null; },
  'application origin': plan => { plan.host.apps[0]!.origin.state = 'unreported'; },
  'consumer identity': plan => { plan.host.apps[0]!.origin.consumer!.app = 'other'; },
  'producer evidence': plan => { plan.host.apps[0]!.origin.treeSha256 = 'short'; },
  'overlapping PIDs': plan => { plan.host.apps[1]!.pid = plan.host.pids.owner; },
  'generation': plan => { plan.host.apps[1]!.generation = plan.host.apps[0]!.generation; },
  'pool sample': plan => { plan.host.apps[0]!.children[1]!.sampled = false; },
  'owner archive': plan => { plan.ownerBaseline.archive = plan.baseline.archive; },
  'owner chain': plan => { plan.baseline.previous = plan.candidate.commit; },
  'backend publication': plan => { plan.backendPublication.commit = plan.ownerBaseline.commit; },
  'candidate receipt': plan => { plan.candidate.runId = plan.baseline.runId; },
  'node version': plan => { plan.candidate.node = 'v24.10.1'; },
  'stage ID': plan => { plan.rollout = randomUUID(); },
  'duplicate request': plan => { plan.pair.fleet.id = plan.pair.stage.id; },
  'out of order': plan => { plan.pair.fleet.updatedAt = plan.pair.stage.updatedAt; },
  'unreviewed scope': plan => { plan.pair.stackReviews.stacks.pop(); },
  'wrong role': plan => { plan.pair.restore.guardian = plan.baseline.runtime; },
  'unbound reverse intent': plan => { plan.pair.stackReviews.runtimes[1]!.intent = hash('wrong'); },
  'container alias': plan => { plan.pair.stackReviews.resources.containers[0]!.id = hash('db'); },
};
it.each(Object.keys(externalChanges))('refuses a rehashed external plan with changed %s', key => {
  const { raw } = fixture();
  externalChanges[key]!(raw);
  expect(() => parsePairPlan(raw, hash(raw))).toThrow();
});

const internalChanges: Record<string, (plan: RuntimeUpdatePlan) => void> = {
  'host digest': plan => { plan.systemPair!.hostReview = hash('other'); },
  'owner ID': plan => { plan.before.ownerId = randomUUID(); },
  'guardian PID': plan => { plan.before.guardianPid = 1; },
  'epoch': plan => { plan.before.processInventory!.epoch++; },
  'missing pool member': plan => { plan.before.retiredPids.pop(); },
  'swapped child': plan => { plan.before.retiredPids[4] = 11; },
  'unknown PID': plan => { plan.before.retiredPids.push(99); },
  'backend commit': plan => { plan.before.backendCommit = hash('other').slice(0, 40); },
  'candidate runtime': plan => { plan.target.artifact = hash('other'); },
  'changed definition': plan => { plan.stacks[0]!.startReview = hash('other'); },
  'switch to working tree': plan => { plan.stacks[0]!.selection = { kind: 'working-tree' }; },
  'altered saved release': plan => { plan.stacks[0]!.savedSelection = { kind: 'unreported' }; },
  'altered launch': plan => { plan.stacks[0]!.apps[0]!.release = { id: 'producer', manifestSha256: hash('producer') }; },
  'unhealthy application': plan => { plan.stacks[1]!.apps[0]!.health = 'degraded'; },
  'new generation': plan => { plan.stacks[0]!.apps[0]!.generation = randomUUID(); },
  'stack scope': plan => { plan.stacks[0]!.runtimeScope.stack = 'other'; },
  'missing stack': plan => { plan.stacks.pop(); },
  'repeated application': plan => { plan.stacks[0]!.apps.push(plan.stacks[0]!.apps[0]!); },
  'excluded running stack': plan => { plan.excluded.push({ project: 'two', stack: 'main', reason: 'remote' }); },
  'replacement database': plan => { plan.infrastructure.database = null; },
  'container identity': plan => { plan.infrastructure.containers[1]!.id = hash('other'); },
  'intent': plan => { plan.infrastructure.digest = hash('other'); },
};
it.each(Object.keys(internalChanges))('refuses an internal observation with changed %s', key => {
  for (const { raw, real } of [fixture(), systemPairHandoffFixture()]) {
    const binding = parsePairPlan(raw, hash(raw));
    internalChanges[key]!(real);
    expect(() => assertPairPlan(binding, real)).toThrow();
  }
});

it('binds an independent project only to a complete native working-tree stack and its original definition', () => {
  const { raw, real } = systemPairProjectFixture();
  const binding = parsePairPlan(raw, hash(raw));
  expect(binding.projects).toEqual(real.systemPair!.projects);
  expect(binding.apps.map(app => app.release?.id ?? null)).toEqual(['retained', null]);
  assertPairPlan(binding, real);
  raw.pair.projects[0]!.path = '/different';
  assertPairPlan(binding, real);
});

it('accepts the registered directory at the verified root itself', () => {
  const { raw, real } = systemPairProjectFixture();
  const project = raw.pair.projects[0]!;
  project.registeredDirectory = project.directory;
  real.systemPair!.hostReview = hash(raw);
  real.systemPair!.projects = [structuredClone(project)];
  assertPairPlan(parsePairPlan(raw, hash(raw)), real);
});

it('rejects absence of a project receipt for an unreported origin, including a genuine release peer', () => {
  const { raw } = systemPairProjectFixture();
  const missing = structuredClone(raw);
  Reflect.deleteProperty(missing.pair, 'projects');
  expect(() => parsePairPlan(missing, hash(missing))).toThrow('origins');
  const mixed = structuredClone(raw);
  mixed.host.apps.push({ ...mixed.host.apps[0]!, name: 'two/main/worker', pid: 66, generation: randomUUID(), children: [],
    mode: 'classic', origin: fixture().raw.host.apps[1]!.origin });
  expect(() => parsePairPlan(mixed, hash(mixed))).toThrow('origins');
  Object.assign(raw.host.apps[1]!.origin, { releaseId: 'embedded' });
  expect(() => parsePairPlan(raw, hash(raw))).toThrow();
});

const projectChanges: Record<string, (plan: ReturnType<typeof systemPairProjectFixture>['raw']) => void> = {
  'duplicate scope': plan => { plan.pair.projects.push(plan.pair.projects[0]!); },
  'missing stack': plan => { plan.pair.projects[0]!.stack = 'other/main'; },
  'switched definition': plan => { plan.pair.stackReviews.stacks[1]!.definitionSha256 = hash('changed'); },
  'relative registration': plan => { plan.pair.projects[0]!.path = 'relative'; },
  'unresolved directory': plan => { plan.pair.projects[0]!.directory = '/srv/x/../current'; },
  'sibling prefix': plan => { plan.pair.projects[0]!.registeredDirectory = '/srv/builds/current-copy'; },
  'parent traversal': plan => { plan.pair.projects[0]!.registeredDirectory = '/srv/builds/current/../copy'; },
  'missing registered directory': plan => { Reflect.deleteProperty(plan.pair.projects[0]!, 'registeredDirectory'); },
  'invalid archive digest': plan => { plan.pair.projects[0]!.artifact = 'archive'; },
  'missing acceptance': plan => { Reflect.deleteProperty(plan.pair.projects[0]!, 'acceptanceSha256'); },
};
it.each(Object.keys(projectChanges))('rejects unauthenticated project evidence, %s', key => {
  const { raw } = systemPairProjectFixture();
  projectChanges[key]!(raw);
  expect(() => parsePairPlan(raw, hash(raw))).toThrow();
});

const projectObservations: Record<string, (plan: RuntimeUpdatePlan) => void> = {
  'missing proof': plan => { delete plan.systemPair!.projects; },
  'changed directory': plan => { plan.systemPair!.projects![0]!.directory = '/other'; },
  'changed registered directory': plan => { plan.systemPair!.projects![0]!.registeredDirectory = '/srv/builds/current/other'; },
  'changed delivery': plan => { plan.systemPair!.projects![0]!.deliverySha256 = hash('different'); },
  'changed registration': plan => { plan.stacks[1]!.path = '/different'; },
  'changed selection': plan => {
    plan.stacks[1]!.selection = plan.stacks[0]!.selection;
    plan.stacks[1]!.savedSelection = plan.stacks[0]!.selection;
  },
  'changed saved selection': plan => { plan.stacks[1]!.savedSelection = { kind: 'unreported' }; },
  'added release': plan => { plan.stacks[1]!.apps[0]!.release = plan.stacks[0]!.apps[0]!.release; },
  'other stack switched to project': plan => {
    plan.stacks[0]!.selection = { kind: 'working-tree' };
    plan.stacks[0]!.savedSelection = { kind: 'working-tree' };
    plan.stacks[0]!.apps[0]!.release = null;
  },
};
it.each(Object.keys(projectObservations))('rejects a changed independent project on the receiver, %s', key => {
  const { raw, real } = systemPairProjectFixture();
  const binding = parsePairPlan(raw, hash(raw));
  projectObservations[key]!(real);
  expect(() => assertPairPlan(binding, real)).toThrow();
});

it('binds native children to a classic generation, artifact and executable across relocation', () => {
  const { raw, real } = fixture();
  const binding = parsePairPlan(raw, hash(raw));
  const host = raw.host.apps[1]!, boot = randomUUID();
  const executable = real.instance + '/releases/.installed/' + host.origin.manifestSha256 + '/' +
    host.origin.artifactSha256 + '-' + hash('binding') + '/dist/native/engine';
  const child = { handleKey: host.name, generation: host.generation, parentPid: 51,
    parentLifetime: boot + ':201', pid: 62, lifetime: boot + ':212', executable,
    sha256: hash('program'), commandSha256: hash('command'), argumentsSha256: hash('arguments') };
  real.before.ownerLifetime = boot + ':200';
  real.before.applicationChildren = [child];
  assertPairPlan(binding, real);
  for (const drift of [{ handleKey: raw.host.apps[0]!.name }, { generation: randomUUID() },
    { parentPid: 50 }, { lifetime: boot + ':197' }, { pid: 53 }, { sha256: '' },
    { executable: executable.replace(host.origin.artifactSha256, hash('other')) },
    { executable: executable.replace('/dist/', '/../../') }, { extra: true }]) {
    real.before.applicationChildren = [{ ...child, ...drift }];
    expect(() => assertPairPlan(binding, real)).toThrow('application child');
  }
  const next = { ...child, generation: randomUUID(), parentPid: 71, pid: 72,
    parentLifetime: boot + ':320', lifetime: boot + ':330', commandSha256: hash('relocated'),
    executable: executable.replace(hash('binding'), hash('rebound')) };
  const verify = (evidence: typeof next) => checkApplicationChildren(binding, real.instance, {
    ...real.before, ownerId: randomUUID(), ownerPid: 68, ownerLifetime: boot + ':300',
    retiredPids: [42, 43, 71], applicationChildren: [evidence],
  }, [child]);
  verify(next);
  for (const drift of [{ sha256: hash('different') }, { argumentsSha256: hash('new arguments') },
    { generation: child.generation }, { executable: next.executable + '-other' }])
    expect(() => verify({ ...next, ...drift })).toThrow('application child');
});

it('only accepts the physical native sibling of the independently reviewed immutable project', () => {
  const { raw, real } = systemPairProjectFixture();
  const project = raw.pair.projects[0]!;
  project.directory = '/opt/example/releases/revision';
  project.registeredDirectory = project.directory + '/site';
  real.systemPair!.projects = [project];
  real.systemPair!.hostReview = hash(raw);
  const binding = parsePairPlan(raw, hash(raw));
  const boot = randomUUID(), app = binding.apps[1]!;
  real.before.ownerLifetime = boot + ':1';
  const child = { handleKey: app.handleKey, generation: app.generation, parentPid: 51,
    parentLifetime: boot + ':3', pid: 70, lifetime: boot + ':4', executable: '/opt/example/native/version/worker',
    sha256: hash('program'), commandSha256: hash('command'), argumentsSha256: hash('arguments') };
  real.before.applicationChildren = [child];
  assertPairPlan(binding, real);
  for (const executable of ['/opt/other/native/version/worker', '/opt/example/private/worker', '/usr/bin/worker']) {
    real.before.applicationChildren = [{ ...child, executable }];
    expect(() => assertPairPlan(binding, real)).toThrow('application child');
  }
});
