import { isDeepStrictEqual } from 'node:util';
import { checkedEmptyReports } from '../../apps/omnitron/src/shared/system-preview.ts';
import { component, digest } from './inventory.js';

function retainedResources(infrastructure) {
  const { schemaScope, digest: intent, database, containers, coldStackAdmissionProtocol, runtimeRestartProtocol } = infrastructure ?? {};
  if (!['node', 'enrolled-node', 'all'].includes(schemaScope) || !digest(intent) ||
      !(database === null || digest(database)) || !Array.isArray(containers) ||
      ![coldStackAdmissionProtocol, runtimeRestartProtocol].every(value => value === undefined || value === 1))
    throw Error('Incomplete retained infrastructure preview');
  const names = new Set(), ids = new Set([database]);
  const resources = containers.map(item => {
    const { name, id } = item ?? {};
    if (!component(name) || !digest(id) || names.has(name) || ids.has(id) ||
        item.action !== undefined && item.action !== 'retain')
      throw Error('Ambiguous retained resource in stack preview');
    names.add(name);
    ids.add(id);
    return { name, id };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { schemaScope, database, containers: resources };
}

// This is an offline comparison, never a stop permit. Use the same canonical
// evidence and digest as ProjectService. The public stack report omits the
// generation and container IDs used to compute it. Supply them independently
// from the live role inventory and the runtime's retained-resource preview.
export async function compareStackReviews(host, pair, reports, baseline) {
  // The restore backend is already C after a second successful handoff.
  // Keep the independent B preview even though it no longer serves requests.
  const stage = pair.handoff ?? pair.stage;
  const direct = pair.stage && !pair.fleet;
  const mixed = stage && !direct;
  const intermediate = pair.handoff ? baseline : pair.restore.backend;
  const runtimes = mixed ? [pair.restore.owner, intermediate, pair.target.owner] : [pair.restore.owner, pair.target.owner];
  if (!runtimes.every(digest) || new Set(runtimes).size !== runtimes.length)
    throw Error('Expected distinct retained runtime hashes');
  if (!host.stacks.length) {
    if (!direct || pair.handoff !== undefined || pair.fleet !== undefined || host.versions !== undefined ||
        !isDeepStrictEqual(host.apps, []) || pair.projects !== undefined ||
        ![pair.restore, pair.target].every(roles => roles.guardian === roles.owner && roles.backend === roles.owner) ||
        pair.restore.owner !== baseline)
      throw Error('Only a direct system replacement may review an empty host');
    const observed = checkedEmptyReports(reports, runtimes);
    if (observed.some(item => item.ownerId !== host.ownerId || item.epoch !== host.epoch ||
        !(Date.parse(item.checkedAt) >= Date.parse(stage.updatedAt))))
      throw Error('Empty system preview predates the stage or differs from the serving owner');
    const { minutes, infrastructure } = observed[0].backupWindow;
    return { windowMinutes: minutes, resources: retainedResources(infrastructure),
      runtimes: observed.map(({ backupWindow: window }) => ({ runtime: window.target, intent: window.infrastructure.digest })),
      stacks: host.stacks };
  }
  if (reports.length !== host.stacks.length * runtimes.length)
    throw Error(mixed ? 'Supply three runtime previews for every running stack' :
      'Supply both runtime previews for every running stack');
  const { tsImport } = await import('tsx/esm/api');
  const { stackStopReview } = await tsImport('../../apps/omnitron/src/project/stack-stop-review.ts', import.meta.url);
  const stacks = new Map(), intents = new Map(), seen = new Set();
  let resources, windowMinutes;
  for (const input of reports) {
    const report = input?.ok === true ? input.data : input;
    const { project, stack, checkedAt, targets, backupWindow } = report ?? {};
    const key = project + '/' + stack;
    const { target, minutes, infrastructure } = backupWindow ?? {};
    if (!component(project) || !component(stack) || !host.stacks.includes(key) || !runtimes.includes(target) ||
        seen.has(key + '/' + target) || input?.ok === false || report.keepInfrastructure !== true ||
        !digest(report.digest) || !Array.isArray(targets) || targets.length !== 1 ||
        typeof checkedAt !== 'string' || !(Date.parse(checkedAt) >= Date.parse((stage ?? pair.fleet).updatedAt)) ||
        !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60 || (windowMinutes ?? minutes) !== minutes)
      throw Error('Missing, outdated or conflicting stack review');
    seen.add(key + '/' + target);
    windowMinutes = minutes;
    const retained = retainedResources(infrastructure);
    resources ??= retained;
    if (!isDeepStrictEqual(retained, resources) ||
        intents.has(target) && intents.get(target) !== infrastructure.digest)
      throw Error('Retained infrastructure differs between stack reviews');
    intents.set(target, infrastructure.digest);

    const item = targets[0];
    const revision = item?.runtime?.revision;
    if (item?.node !== 'local' || item.reason !== undefined || !digest(item.definitionSha256) ||
        !Array.isArray(item.containers) || new Set(item.containers).size !== item.containers.length ||
        !Number.isSafeInteger(revision) || revision < 0)
      throw Error('Expected one complete local stack review');
    const scope = { project, stack };
    const apps = host.apps.filter(app => app.name.startsWith(key + '/')).map(({ name, generation }) => ({ name, generation }));
    const containers = item.containers.map(name => {
      const resource = retained.containers.find(row => row.name === name);
      if (!resource) throw Error('Stack container missing from the retained runtime preview');
      return resource;
    });
    const replay = stackStopReview(scope, [{ node: 'local', inventory: {
      ...scope, protocol: 1, applications: true, keepInfrastructure: true, definition: item.definitionSha256,
      execution: { ...scope, phase: 'running', revision, apps }, containers,
    } }], true);
    if (replay.digest !== report.digest || !isDeepStrictEqual(replay.targets, targets) ||
        stacks.has(key) && stacks.get(key).digest !== report.digest)
      throw Error('Stack review differs from the running generations, definition or retained resources');
    stacks.set(key, { stack: key, revision, digest: report.digest,
      ...(stage && { definitionSha256: item.definitionSha256 }) });
  }
  if (stage && intents.get(intermediate) !== intents.get(pair.target.owner))
    throw Error('Intermediate and target infrastructure intents differ');
  return { windowMinutes, resources, runtimes: runtimes.map(runtime => ({ runtime, intent: intents.get(runtime) })),
    stacks: host.stacks.map(stack => stacks.get(stack)) };
}
