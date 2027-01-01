import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { certifiedHost, component, digest, requireHostHealth, uuid } from './inventory.js';

const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const key = ({ project, stack }) => project + '/' + stack;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pins = sample => ({ ownerId: sample.ownerId, epoch: sample.epoch, ownerPid: sample.pids.owner,
  guardianPid: sample.pids.guardian, backendPid: sample.pids.backend });
const roles = generation => [generation.ownerPid, generation.guardianPid, generation.backendPid];

function controllerStack(p, status, host, stackNodeKey) {
  const remote = { project: p.project, stack: p.stack };
  const node = status?.config?.nodes?.[0], peer = status?.nodes?.[0], placement = status?.placements?.[0];
  const nodeId = p.placement.recipient.nodeId;
  if (status?.type !== 'remote' || status.name !== p.stack || status.status !== 'running' ||
      !same(status.runtimeScope, remote) || status.config?.type !== 'remote' || !node || !peer || !placement ||
      status.config.nodes.length !== 1 || status.nodes.length !== 1 || status.placements.length !== 1 ||
      !node.host || node.nodeId !== nodeId || !peer.connected || peer.host !== node.host || peer.port !== (node.port ?? 9700) ||
      !same(status.selectedRelease, p.release) || status.launchConfirmation?.id !== p.release.id ||
      status.launchConfirmation.manifestSha256 !== p.release.manifestSha256 || status.launchConfirmation.nodeId !== nodeId ||
      status.infrastructureMode !== 'preserve' || !digest(status.infrastructureReview) || status.infrastructure?.ready !== true ||
      placement.appsObserved !== true || placement.infrastructureObserved !== true || !same(placement.errors, []) ||
      placement.nodeKey !== stackNodeKey(node.host, node.port) || status.health?.status !== 'healthy')
    throw Error('Unconfirmed registered user release or placement');

  const names = host.apps.map(a => a.name);
  const { apps } = status;
  const checks = status.health.apps;
  if (!same(apps.map(a => a.handleKey).sort(), names) ||
      !same(checks.map(c => c.name).sort(), apps.map(a => a.name).sort()) || checks.some(c =>
        c.node !== placement.nodeKey || c.status !== 'healthy' || !Array.isArray(c.checks) ||
        !c.checks.length || c.checks.some(check => check.status !== 'pass')))
    throw Error('Missing serving applications or healthy stack checks');
  for (const app of apps) {
    const live = host.apps.find(a => a.name === app.handleKey);
    const { release } = app;
    if (app.handleKey !== key(p.runtimeScope) + '/' + app.name || app.status !== 'online' ||
        app.generation !== live.generation || app.pid !== live.pid || app.instances !== live.instances ||
        app.health !== 'healthy' || release?.launchId !== live.generation ||
        release.state !== 'confirmed' || release.releaseId !== p.release.id || release.manifestSha256 !== p.release.manifestSha256 ||
        release.artifactSha256 !== live.origin.artifactSha256 || release.treeSha256 !== live.origin.treeSha256)
      throw Error('The stack and serving application release evidence disagree');
  }
  const services = Object.values(status.infrastructure.services).map(s => {
    if (!component(s.containerName) || !digest(s.containerId) || s.nodeKey !== placement.nodeKey ||
        s.status !== 'running' || s.nativeStatus !== 'running' || s.health !== 'healthy' || !s.healthCheck ||
        s.healthCheck.exitCode !== 0 || !(Date.parse(s.startedAt) > 0) ||
        !(Date.parse(s.healthCheck.completedAt) >= Date.parse(s.startedAt)))
      throw Error('Missing successful native observation of a retained container');
    return { name: s.containerName, id: s.containerId, startedAt: s.startedAt };
  }).sort(byName);
  if (!services.length || new Set(services.map(s => s.id)).size !== services.length ||
      new Set(services.map(s => s.name)).size !== services.length)
    throw Error('Ambiguous retained user infrastructure');
  return { node: placement.nodeKey, services, start: status.infrastructureReview };
}

function confirmStart(p, report, placement, resources) {
  const { selection, preservation, targets } = report;
  const t = targets?.[0], g = t?.infrastructure;
  if (report.protocol !== 1 || report.project !== p.project || report.stack !== p.stack ||
      report.infrastructure !== 'preserve' || report.digest !== placement.start ||
      !digest(selection?.preparedSource) || !same(selection, { release: p.release.id, preparedSource: selection.preparedSource,
        nodeId: p.placement.recipient.nodeId }) || preservation?.status !== 'verified' ||
      preservation.verified !== 1 || preservation.total !== 1 || preservation.matches !== true ||
      targets?.length !== 1 || t.node !== placement.node || t.reason || t.applicationOnly ||
      g?.mode !== 'preserve' || g.protocol !== 1 || !digest(g.digest) || !same(g.scope, { project: p.project, stack: p.stack }) ||
      !same(g.checks.map(c => c.resource).sort(), resources.map(r => r.name)) || g.checks.some(c => c.state !== 'pass') ||
      !same(g.containers.map(({ name, id }) => ({ name, id })).sort(byName), resources))
    throw Error('The retained launch, node or resources changed');
}

// The controller owns the remote registration. Its recipient retains a local
// release with its own scope. Reproduce BOTH hashes over the same definition,
// exact app generations and ordered resource IDs, including managedOrigin.
function stopReview(p, report, placement, resources, apps, stackStopReview) {
  const remote = { project: p.project, stack: p.stack };
  const t = report?.targets?.[0];
  const revision = t?.runtime?.revision;
  const definitionSha256 = t?.definitionSha256;
  if (report?.project !== p.project || report.stack !== p.stack || report.keepInfrastructure !== true ||
      !digest(report.digest) || report.targets?.length !== 1 || t.node !== placement.node ||
      !digest(definitionSha256) || !digest(t.inventorySha256) || !Number.isSafeInteger(revision) || revision < 0 ||
      !same(t.runtime, { ...p.runtimeScope, revision, phase: 'running' }) ||
      !same([...t.applications].sort(), apps.map(a => a.name)) || !same([...t.containers].sort(), resources.map(r => r.name)))
    throw Error('Missing or different retained user release stop review');
  const inventory = { ...remote, protocol: 1, applications: true, keepInfrastructure: true, definition: definitionSha256,
    execution: { ...t.runtime, apps: t.applications.map(name => ({ name, generation: apps.find(a => a.name === name).generation })) },
    containers: t.containers.map(name => resources.find(r => r.name === name)) };
  const replay = stackStopReview(remote, [{ node: placement.node, inventory }], true);
  if (replay.digest !== report.digest || !same(replay.targets, report.targets))
    throw Error('The remote stop report does not bind the observed workload');
  const local = stackStopReview(p.runtimeScope, [{ node: 'local', inventory }], true);
  const applications = apps.map(({ name, origin }) => ({
    name: name.split('/')[2], artifactSha256: origin.artifactSha256, treeSha256: origin.treeSha256,
  })).sort(byName);
  return { stack: key(p.runtimeScope), revision, digest: local.digest, definitionSha256,
    managed: { origin: remote, release: p.release, applications } };
}

function replacement(before, observed, result) {
  const current = pins(observed);
  const prior = before.generation;
  const shape = ({ name, instances, critical, mode, origin, children }) => ({
    name, instances, critical, mode, origin, children: children.map(({ name, type, instances }) => ({ name, type, instances })),
  });
  const old = new Set(before.apps.map(app => app.generation));
  if (!same(result.generation, current) || prior.ownerId === current.ownerId || current.epoch !== prior.epoch + 2 ||
      new Set([...roles(current), ...roles(prior)]).size !== 6 || !same(before.apps.map(shape), observed.apps.map(shape)) ||
      observed.apps.some(a => old.has(a.generation) || a.restarts !== 0 ||
        a.children.some(c => c.restarts !== null && c.restarts !== 0)))
    throw Error('The new user pair or applications do not match the admitted replacement');
}

/** Read only. The caller provides a pinned registration, command-result
 * decoder and durable previous review. A return retains the selected backend. */
export async function reviewUserSite({ call, signal, policy, result, before, wait, source = false, checkHost }) {
  const p = structuredClone(policy);
  const node = p.placement.recipient.nodeId;
  if (!uuid(node) || ![p.project, p.stack, p.runtimeScope.project, p.runtimeScope.stack, p.release.id].every(component) ||
      p.project !== p.runtimeScope.project || !digest(p.release.manifestSha256) ||
      ![p.sourceCommit, p.targetCommit].every(commit => /^[0-9a-f]{40}$/.test(commit)) || p.sourceCommit === p.targetCommit ||
      result && (source || !before || !['apply', 'restore'].includes(result.action) ||
        ![result.review, result.coldReview, result.commandId].every(digest)))
    throw Error('Expected a qualified user pair and a single pinned release');
  const read = async (args, timeout = 120_000) => {
    signal?.throwIfAborted();
    const data = await call(args, timeout);
    signal?.throwIfAborted();
    if (!same(p, policy)) throw Error('The user site policy changed during observation');
    return data;
  };
  const { tsImport } = await import('tsx/esm/api');
  const { stackNodeKey } = await tsImport('../../apps/omnitron/src/project/stack-placement.ts', import.meta.url);
  const full = result?.action === 'apply';
  const serving = { version: p.version, commit: p.targetCommit };
  const observation = (expected, after) => certifiedHost(async budget => ({
    status: await read(['remote', 'status', node, '--health'], budget()), node,
    previous: full ? p.targetCommit : p.sourceCommit, ...(!full && !source && { serving }),
  }), ({ status }, host) => {
    if (status.build?.commit !== (source ? p.sourceCommit : p.targetCommit) || status.build.dirty !== false ||
        (source ? host.version === p.version : host.version !== p.version) ||
        !same(host.stacks, [key(p.runtimeScope)]) || host.apps.some(app => app.origin.state !== 'confirmed' ||
          app.origin.releaseId !== p.release.id || app.origin.manifestSha256 !== p.release.manifestSha256))
      throw Error('Different serving build, stack or application release');
    checkHost?.(status, host);
    if (result) replacement(before, host, result);
    return { host, at: requireHostHealth(status, host, after) };
  }, expected, signal, { wait });
  const { host, at } = await observation();
  const command = (verb, ...args) => read(['stack', verb, p.project, p.stack, ...args]);
  const running = async () => controllerStack(p, await command('status'), host, stackNodeKey);
  const placement = await running();
  const resources = placement.services.map(({ name, id }) => ({ name, id }));
  const retained = hash([placement.start, placement.services]);
  if (before && (!same(before.resources, resources) || before.retained !== retained))
    throw Error('The user gateway, retained launch or resource generations changed');
  const release = await command('check-release', p.release.id);
  if (release.project !== p.project || release.stack !== p.stack || release.release !== p.release.id || release.ok !== true)
    throw Error('The reviewed application release is unavailable');
  const stackReviews = [];
  if (!result) {
    const { stackStopReview } = await tsImport('../../apps/omnitron/src/project/stack-stop-review.ts', import.meta.url);
    confirmStart(p, await command('start', '--dry-run', '--infrastructure', 'preserve', '--release', p.release.id), placement, resources);
    const stop = await command('stop', '--dry-run', '--keep-infrastructure');
    stackReviews.push(stopReview(p, stop, placement, resources, host.apps, stackStopReview));
  }
  if (!same(placement, await running())) throw Error('The retained containers changed while reviewing the user release');
  await observation(host, at);
  return { generation: pins(host), stackReviews, resources, apps: host.apps, retained };
}
