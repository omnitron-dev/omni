import { createHash, randomUUID } from 'node:crypto';

import type { RuntimeUpdatePlan, SystemPairProject } from '../../src/shared/dto/runtime-update.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const build = (number: number) => ({
  schema: 1, commit: hash(number).slice(0, 40), previous: hash(number - 1).slice(0, 40),
  platform: 'linux', node: 'v24.10.0', arch: 'x64', runtime: hash('runtime' + number),
  runId: number, attempt: 1, archive: hash('tar' + number), bytes: 123,
});
const publish = (version: string, commit: string) => ({
  version, commit, sources: ['registry', 'github'], packages: 7, sha256: hash(version),
});
const operation = (hour: number) => ({
  id: randomUUID(), createdAt: '2026-01-02T0' + hour + ':10:00Z', updatedAt: '2026-01-02T0' + hour + ':15:00Z',
});

export function systemPairPlanFixture() {
  const a = build(4), b = build(5), c = build(6);
  const stage = operation(3);
  const release = { id: 'retained', manifestSha256: hash('retained') };
  const selection = { kind: 'release' as const, ...release };
  const stacks = ['one/main', 'two/main'];
  const host = {
    nodeId: randomUUID(), target: 'worker', ownerId: randomUUID(), epoch: 2, version: '1.2.1',
    pids: { owner: 41, guardian: 42, backend: 43 }, versions: { owner: '1.2.0', guardian: '1.2.0', backend: '1.2.1' },
    stacks, apps: stacks.map((scope, index) => ({
      name: scope + '/api', generation: randomUUID(), pid: (50 + index) as number | null, instances: 1, critical: true,
      mode: index ? 'classic' : 'bootstrap', restarts: 0,
      children: index ? [] : [
        { name: 'http', type: 'server', pid: 50, instances: 1, sampled: false, restarts: 0 },
        { name: 'task', type: 'worker', pid: 52, instances: 2, sampled: true, restarts: null },
      ],
      origin: {
        state: 'confirmed', releaseId: index ? release.id : 'producer',
        manifestSha256: index ? release.manifestSha256 : hash('producer'), artifactSha256: hash('artifact'), treeSha256: hash('tree'),
        ...(!index && { consumer: { app: 'api', releaseId: release.id, manifestSha256: release.manifestSha256 } }),
      },
    })),
  };
  const resources = { schemaScope: 'node' as const, database: hash('db'), containers: [
    { name: 'first', id: hash('one') }, { name: 'second', id: hash('two') },
  ] };
  const raw = {
    schema: 3, kind: 'linux-host-readiness', activationAuthorized: false, requestedScope: 'system',
    rollout: stage.id, ownerBaseline: a, baseline: b, candidate: c,
    backendPublication: publish('1.2.1', b.commit), publication: publish('1.2.2', c.commit),
    backendQualification: { workflowCommit: b.commit, sourceRun: 11, sourceAttempt: 1 },
    qualification: { workflowCommit: c.commit, sourceRun: 12, sourceAttempt: 1, intent: randomUUID(), verifiedJob: 100 },
    host,
    pair: {
      fleet: operation(1), stage, selectionVerified: false, recoveryVerified: false,
      restore: { owner: a.runtime, guardian: a.runtime, backend: b.runtime },
      target: { owner: c.runtime, guardian: c.runtime, backend: c.runtime },
      stackReviews: {
        windowMinutes: 15, resources, stacks: stacks.map(stack => ({
          stack, revision: 20, digest: hash(stack), definitionSha256: hash('definition-' + stack),
        })),
        runtimes: [a, b, c].map(item => ({ runtime: item.runtime, intent: hash(item === a ? 'owner' : 'retain') })),
      },
    },
  };
  const real: RuntimeUpdatePlan = {
    protocol: 1, instance: '/srv/fixture', stackAdmissionProtocol: 1,
    systemPair: { hostReview: hash(raw), nativeReview: hash(1), residentReview: hash(2),
      restartSha256: hash(3), intentSha256: hash(4) },
    before: {
      ...raw.pair.restore, ownerId: host.ownerId, ownerPid: 41, guardianPid: 42, backendPid: 43, revision: 20,
      ownerLifetime: 'fixture', ownerCommit: a.commit, backendCommit: b.commit, scope: 'system', console: null, consoleCommit: null,
      retiredPids: [42, 43, 50, 51, 52, 53], processInventory: { epoch: host.epoch, digest: hash('members') },
    },
    target: { artifact: c.runtime, commit: c.commit },
    stacks: host.apps.map(app => {
      const scope = { project: app.name.split('/')[0]!, stack: 'main' };
      return { ...scope, runtimeScope: { ...scope }, enabled: true, status: 'running', path: '/srv/' + scope.project,
        infrastructureMode: 'preserve', infrastructureReview: hash('start'), startReview: hash('start'),
        selection, savedSelection: { ...selection }, apps: [{ name: 'api', handleKey: app.name, generation: app.generation,
          pid: app.pid, status: 'online', health: 'healthy', release }] };
    }),
    infrastructure: { ...resources, containers: [...resources.containers].reverse(), coldStackAdmissionProtocol: 1,
      runtimeRestartProtocol: 1, digest: hash('retain') },
    backupOperations: [], watches: [], excluded: [],
  };
  return { raw, real };
}

/** Two independent local registrations, one selected release and one accepted project. */
export function systemPairProjectFixture() {
  const { raw: original, real } = systemPairPlanFixture();
  const stack = real.stacks[1]!;
  const review = original.pair.stackReviews.stacks[1]!;
  const project: SystemPairProject = {
    stack: review.stack, path: stack.path, directory: '/srv/builds/current', registeredDirectory: '/srv/builds/current/site',
    artifact: hash('archive'), manifestSha256: hash('manifest'), deliverySha256: hash('delivery'),
    definitionSha256: review.definitionSha256, acceptanceSha256: hash('acceptance'),
  };
  const apps = original.host.apps.map((app, index) => index === 0 ? app : { ...app, origin: { state: 'unreported' } });
  const raw = { ...original, host: { ...original.host, apps }, pair: { ...original.pair, projects: [project] } };
  stack.selection = { kind: 'working-tree' };
  stack.savedSelection = { kind: 'working-tree' };
  stack.apps[0]!.release = null;
  real.systemPair!.hostReview = hash(raw);
  real.systemPair!.projects = [structuredClone(project)];
  return { raw, real };
}

/** Both Fleet operations have succeeded. The two system services still run A. */
export function systemPairHandoffFixture() {
  const { raw: prior, real } = systemPairProjectFixture();
  const { stage: handoff, ...pair } = prior.pair;
  const { candidate, publication, host } = prior;
  const raw = { ...prior, schema: 4,
    host: { ...host, version: publication.version, versions: { ...host.versions, backend: publication.version } },
    pair: { ...pair, handoff, restore: { ...pair.restore, backend: candidate.runtime } },
  };
  real.before.backend = candidate.runtime;
  real.before.backendCommit = candidate.commit;
  real.systemPair!.hostReview = hash(raw);
  real.configuration = { basis: 'retained-next-start', sha256: real.systemPair!.restartSha256 };
  return { raw, real };
}

/** The single Fleet operation staged the destination. Every source role is
 * still on A, so no handoff or intermediate version can supply evidence. */
export function directPairFixture() {
  const { raw: prior, real } = systemPairProjectFixture();
  const { kind, requestedScope, activationAuthorized, rollout, baseline, candidate, publication, qualification } = prior;
  const { versions: _versions, ...host } = prior.host;
  const { fleet: _fleet, ...pair } = prior.pair;
  const { stackReviews } = pair;
  const raw = { schema: 5, kind, requestedScope, activationAuthorized, rollout, baseline, candidate, publication,
    qualification, host, pair: { ...pair, restore: { owner: baseline.runtime, guardian: baseline.runtime, backend: baseline.runtime },
      stackReviews: { ...stackReviews, runtimes: stackReviews.runtimes.slice(1) } } };
  Object.assign(real.before, raw.pair.restore, { ownerCommit: baseline.commit });
  real.systemPair!.hostReview = hash(raw);
  real.systemPair!.direct = true;
  return { raw, real };
}
