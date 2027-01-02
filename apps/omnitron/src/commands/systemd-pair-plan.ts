import { pairCompilers } from '../shared/system-pair-compilers.js';
import { emptySystemPair } from '../shared/dto/runtime-update.js';
import { emptySystemIntent } from '../shared/system-preview.js';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import type { RuntimeApplicationChild, RuntimeUpdateIdentity, RuntimeUpdatePlan, SystemPairProject } from '../shared/dto/runtime-update.js';
import { validReleaseConsumer } from '../shared/release-consumer.js';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const name = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
const positive = z.int().positive();
const count = z.int().nonnegative();
const compiler = z.strictObject({
  pid: positive, packageIndex: positive, sha256: sha,
  version: z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/),
  lifetime: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d{1,20}$/),
});
const scope = z.string().refine(value => value.split('/').length === 2 && value.split('/').every(part => name.safeParse(part).success));
const build = z.strictObject({
  schema: z.literal(1), commit, previous: commit, platform: z.literal('linux'), arch: name,
  node: z.string().regex(/^v\d+\.\d+\.\d+$/), runtime: sha, runId: positive, attempt: positive, archive: sha, bytes: positive,
});
const publication = z.strictObject({
  version, commit, sources: z.array(z.enum(['registry', 'github'])).length(2).refine(items => new Set(items).size === 2),
  packages: positive.max(512), sha256: sha,
});
const qualification = z.strictObject({
  workflowCommit: commit, sourceRun: positive, sourceAttempt: positive, intent: id.optional(), verifiedJob: positive.optional(),
});
const stamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const fleet = z.strictObject({ id, createdAt: stamp, updatedAt: stamp });
const roles = z.strictObject({ owner: sha, guardian: sha, backend: sha });
const absolute = z.string().refine(value => value !== '/' && posix.isAbsolute(value) &&
  posix.resolve(value) === value && !value.includes('\0') && !value.includes('\n') && !value.includes('\r'));
const project = z.strictObject({
  stack: scope, path: absolute, directory: absolute, registeredDirectory: absolute, artifact: sha, manifestSha256: sha,
  deliverySha256: sha, definitionSha256: sha, acceptanceSha256: sha,
});
const application = z.strictObject({
  name: z.string(), generation: id, pid: positive.nullable(), instances: positive, critical: z.boolean(),
  mode: z.enum(['classic', 'bootstrap']), restarts: count,
  children: z.array(z.strictObject({
    name, type: name, pid: positive, instances: positive, restarts: count.nullable(), sampled: z.boolean(),
  })),
  origin: z.discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('confirmed'), releaseId: name, manifestSha256: sha, artifactSha256: sha, treeSha256: sha,
      consumer: z.strictObject({ app: name, releaseId: z.string(), manifestSha256: sha }).optional(),
    }),
    z.strictObject({ state: z.literal('unreported') }),
  ]),
});
const resourceSchema = z.strictObject({
  schemaScope: z.enum(['node', 'enrolled-node', 'all']), database: sha.nullable(),
  containers: z.array(z.strictObject({ name, id: sha })),
});
const hostFields = {
  kind: z.literal('linux-host-readiness'), requestedScope: z.literal('system'),
  activationAuthorized: z.literal(false), rollout: id,
  ownerBaseline: build, baseline: build, candidate: build, backendPublication: publication, publication,
  backendQualification: qualification, qualification,
  host: z.strictObject({
    nodeId: id, target: name, ownerId: id, epoch: positive, version,
    pids: z.strictObject({ backend: positive, owner: positive, guardian: positive }),
    versions: z.strictObject({ backend: version, owner: version, guardian: version }),
    stacks: z.array(scope).min(1).max(1000), apps: z.array(application).min(1),
  }),
};
const pairFields = {
  fleet, restore: roles, target: roles, selectionVerified: z.literal(false), recoveryVerified: z.literal(false),
  projects: z.array(project).min(1).max(1000).optional(),
  stackReviews: z.strictObject({
    windowMinutes: positive.max(60), resources: resourceSchema,
    runtimes: z.array(z.strictObject({ runtime: sha, intent: sha })).length(3),
    stacks: z.array(z.strictObject({ stack: scope, revision: count, digest: sha, definitionSha256: sha })).min(1),
  }),
};
const schema = z.discriminatedUnion('schema', [
  z.strictObject({ schema: z.literal(3), ...hostFields, pair: z.strictObject({ ...pairFields, stage: fleet }) }),
  z.strictObject({ schema: z.literal(4), ...hostFields, pair: z.strictObject({ ...pairFields, handoff: fleet }) }),
  z.strictObject({
    schema: z.literal(5),
    ...z.strictObject(hostFields).omit({ ownerBaseline: true, backendPublication: true, backendQualification: true }).shape,
    host: hostFields.host.omit({ versions: true }).extend({ stacks: z.array(scope).max(1000), apps: z.array(application) }),
    pair: z.strictObject({
      ...z.strictObject(pairFields).omit({ fleet: true }).shape, stage: fleet,
      stackReviews: pairFields.stackReviews.extend({
        runtimes: z.array(pairFields.stackReviews.shape.runtimes.element).length(2),
        stacks: z.array(pairFields.stackReviews.shape.stacks.element),
      }),
    }),
  }),
]);

interface PairApplication {
  handleKey: string;
  pid: number | null;
  generation: string;
  native?: { artifact: string } | { directory: string };
  release: { id: string; manifestSha256: string } | null;
}

export interface PairPlan {
  request: { owner: string; guardian: string; backend: string; target: string };
  /** After the second Fleet handoff the cold return keeps C selected. B is the prior backend. */
  previousBackend?: string;
  hostReview: string;
  nodeId: string;
  ownerId: string;
  ownerPid: number;
  backendPid: number;
  guardianPid: number;
  epoch: number;
  ownerCommit: string;
  backendCommit: string;
  targetCommit: string;
  apps: PairApplication[];
  pids: number[];
  additionalWorkers: number;
  stacks: string[];
  stackReviews: Array<{ stack: string; revision: number; digest: string; definitionSha256: string }>;
  projects?: SystemPairProject[];
  resources: z.infer<typeof resourceSchema>;
  infrastructureDigest: string;
}

function requirePlan(valid: unknown, detail: string): asserts valid {
  if (!valid) throw Error('Invalid system pair plan: ' + detail);
}
const unique = (items: unknown[]) => new Set(items).size === items.length;
const stackOf = (app: string) => app.slice(0, app.lastIndexOf('/'));

/** Consume only the hash-bound plan itself, never summary fields from its Xec envelope. */
export function parsePairPlan(plan: unknown, hostReview: string): PairPlan {
  const json = JSON.stringify(plan);
  requirePlan(sha.safeParse(hostReview).success && json && createHash('sha256').update(json).digest('hex') === hostReview,
    'host review digest changed');
  const parsed = schema.safeParse(JSON.parse(json));
  requirePlan(parsed.success, 'expected a complete schema 3, 4 or 5 assessment and exact application origins');
  const assessment = parsed.data;
  const { baseline: b, candidate: c, pair, host, rollout, publication: current, qualification: ci } = assessment;
  const a = assessment.schema === 5 ? b : assessment.ownerBaseline;
  const builds = assessment.schema === 5 ? [a, c] : [a, b, c];
  const handedOff = assessment.schema === 4;
  const liveBackend = handedOff ? c : b;
  const second = assessment.schema === 4 ? assessment.pair.handoff : assessment.pair.stage;
  requirePlan(builds.every(item => item.commit !== item.previous && item.node === a.node && item.arch === a.arch) &&
    c.previous === b.commit && unique(builds.map(item => item.commit)) &&
    unique(builds.map(item => item.runtime)) && unique(builds.map(item => item.runId)) &&
    unique(builds.map(item => item.archive)) && current.commit === c.commit &&
    (!ci.verifiedJob || ci.intent), 'broken build or publication chain');
  if (assessment.schema !== 5) {
    const { backendPublication: previous, backendQualification: prior, host: source, pair: { fleet: completed } } = assessment;
    requirePlan(b.previous === a.commit && previous.commit === b.commit && source.version === (handedOff ? current : previous).version &&
      source.versions.backend === source.version && source.versions.owner === source.versions.guardian &&
      prior.sourceRun !== ci.sourceRun, 'broken build or publication chain');
    requirePlan(completed.id !== second.id && Date.parse(completed.createdAt) <= Date.parse(completed.updatedAt) &&
      Date.parse(completed.updatedAt) <= Date.parse(second.createdAt), 'inconsistent Fleet transitions or role bindings');
  }
  const { restore, target, stackReviews } = pair;
  requirePlan(rollout === second.id && Date.parse(second.createdAt) <= Date.parse(second.updatedAt) &&
    restore.owner === a.runtime && restore.guardian === a.runtime && restore.backend === liveBackend.runtime &&
    Object.values(target).every(value => value === c.runtime), 'inconsistent Fleet transitions or role bindings');
  const { containers, database } = stackReviews.resources;
  const infrastructureDigest = stackReviews.runtimes.at(-1)!.intent;
  if (!host.apps.length) {
    requirePlan(assessment.schema === 5 && !host.stacks.length && !stackReviews.stacks.length && pair.projects === undefined &&
      stackReviews.resources.schemaScope === 'node' && database === null && !containers.length &&
      stackReviews.windowMinutes === 15 && infrastructureDigest === emptySystemIntent,
    'a dedicated system requires an empty direct inventory');
  }
  requirePlan(unique(containers.map(item => item.name)) && unique([database, ...containers.map(item => item.id)]) &&
    isDeepStrictEqual(stackReviews.runtimes.map(item => item.runtime), builds.map(item => item.runtime)) &&
    stackReviews.runtimes.at(-2)!.intent === infrastructureDigest, 'inconsistent retained infrastructure');
  requirePlan(isDeepStrictEqual(stackReviews.stacks.map(item => item.stack), host.stacks) &&
    unique(stackReviews.stacks.map(item => item.digest)) &&
    isDeepStrictEqual([...new Set(host.apps.map(app => stackOf(app.name)))].sort(), host.stacks) &&
    unique(host.apps.map(app => app.name)) && unique(host.apps.map(app => app.generation)), 'incomplete stack or generation inventory');

  const definitions = new Map(stackReviews.stacks.map(item => [item.stack, item.definitionSha256]));
  const projects = new Set<string>();
  for (const entry of pair.projects ?? []) {
    requirePlan(!projects.has(entry.stack) && definitions.get(entry.stack) === entry.definitionSha256 &&
      (entry.registeredDirectory === entry.directory || entry.registeredDirectory.startsWith(entry.directory + '/')),
      'independent project does not match a unique reviewed stack definition');
    projects.add(entry.stack);
  }
  const pids = [host.pids.guardian, host.pids.backend];
  let additionalWorkers = 0;
  const apps = host.apps.map(app => {
    const { origin, children } = app;
    const suffix = app.name.slice(app.name.lastIndexOf('/') + 1);
    // A project receipt covers the entire stack. Never use it to replace
    // missing evidence for just one member of an otherwise selected release.
    requirePlan(projects.has(stackOf(app.name)) === (origin.state === 'unreported'), 'unbound or mixed application origins');
    requirePlan(name.safeParse(suffix).success &&
      (origin.state !== 'confirmed' || !origin.consumer || validReleaseConsumer(origin.consumer, app.name)) &&
      ((app.mode !== 'bootstrap' && app.pid !== null) || children.length) && unique(children.map(row => row.name)) &&
      unique(children.map(row => row.pid)) && children.every(row =>
        row.sampled === (row.instances > 1) && (row.restarts !== null || row.sampled)), 'invalid application or worker identity');
    // A bootstrap may publish the same PID as one of its children. A sampled
    // pool exposes only one member here. Its full inventory is checked locally.
    pids.push(...new Set([...(app.pid === null ? [] : [app.pid]), ...children.map(row => row.pid)]));
    additionalWorkers += children.reduce((total, row) => total + row.instances - 1, 0);
    const release = origin.state === 'confirmed' ? origin.consumer ?? origin : null;
    const native = app.mode === 'classic' && app.instances === 1 && !children.length && app.pid
      ? origin.state === 'confirmed' ? { artifact: origin.artifactSha256 }
        : { directory: pair.projects!.find(item => item.stack === stackOf(app.name))!.directory }
      : undefined;
    return { handleKey: app.name, pid: app.pid, generation: app.generation, ...(native && { native }),
      release: release && { id: release.releaseId, manifestSha256: release.manifestSha256 } };
  });
  requirePlan(unique([...pids, host.pids.owner]), 'overlapping PID identities');
  return {
    request: { ...restore, target: c.runtime }, hostReview, nodeId: host.nodeId, ownerId: host.ownerId, epoch: host.epoch,
    ownerPid: host.pids.owner, guardianPid: host.pids.guardian, backendPid: host.pids.backend,
    ownerCommit: a.commit, backendCommit: liveBackend.commit, targetCommit: c.commit, stackReviews: stackReviews.stacks,
    ...(handedOff && { previousBackend: b.runtime }),
    ...(pair.projects && { projects: pair.projects }),
    apps, pids, additionalWorkers, stacks: host.stacks, resources: stackReviews.resources, infrastructureDigest,
  };
}

const applicationChild = z.strictObject({
  handleKey: z.string(), generation: id, parentPid: positive, pid: positive,
  parentLifetime: compiler.shape.lifetime, lifetime: compiler.shape.lifetime,
  executable: absolute, sha256: sha, commandSha256: sha, argumentsSha256: sha,
});

/** Bind each direct child to a single classic application and a physical
 * installation. A fresh owner may relocate a release, but only its platform
 * binding suffix can change. No entry under another manifest is admitted. */
export function checkApplicationChildren(binding: PairPlan, home: string, current: RuntimeUpdateIdentity,
  reviewed?: readonly RuntimeApplicationChild[]) {
  const children = current.applicationChildren;
  if (children === undefined) return;
  const original = binding.ownerId === current.ownerId;
  requirePlan(Array.isArray(children) && children.length > 0 && children.length <= 16, 'invalid application child set');
  const seen = new Set([current.ownerPid, current.guardianPid, current.backendPid, ...current.retiredPids]);
  const parents = new Set<number>();
  let previous = '';
  for (const raw of children) {
    const result = applicationChild.safeParse(raw);
    requirePlan(result.success, 'invalid application child evidence');
    const child = result.data;
    const app = binding.apps.find(item => item.handleKey === child.handleKey);
    requirePlan(app?.native && child.handleKey > previous && !seen.has(child.pid) && child.pid > 1 &&
      current.retiredPids.includes(child.parentPid) && ![current.guardianPid, current.backendPid].includes(child.parentPid) &&
      !parents.has(child.parentPid) && (original ? child.parentPid === app.pid && child.generation === app.generation :
        child.generation !== app.generation) && child.parentLifetime.slice(0, 37) === current.ownerLifetime.slice(0, 37) &&
      child.lifetime.slice(0, 37) === current.ownerLifetime.slice(0, 37) &&
      /^\d{1,20}$/.test(current.ownerLifetime.slice(37)) &&
      BigInt(child.parentLifetime.slice(37)) >= BigInt(current.ownerLifetime.slice(37)) &&
      BigInt(child.lifetime.slice(37)) >= BigInt(child.parentLifetime.slice(37)), 'unbound application child');
    previous = child.handleKey;
    seen.add(child.pid);
    parents.add(child.parentPid);
    const identity = (file: string) => {
      requirePlan(/^\/[a-zA-Z0-9._/-]{1,2048}$/.test(file), 'invalid native executable path');
      if (app.release && app.native && 'artifact' in app.native) {
        const prefix = posix.join(home, 'releases/.installed', app.release.manifestSha256, app.native.artifact) + '-';
        requirePlan(file.startsWith(prefix) && /^[a-f0-9]{64}\/dist\/native\/[a-zA-Z0-9_-]+$/.test(file.slice(prefix.length)),
          'application child is outside the selected release');
        return file.slice(prefix.length + 64);
      }
      requirePlan(!app.release && app.native && 'directory' in app.native &&
        posix.basename(posix.dirname(app.native.directory)) === 'releases', 'missing immutable project root');
      const prefix = posix.join(posix.dirname(posix.dirname(app.native.directory)), 'native') + '/';
      requirePlan(file.startsWith(prefix) && /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(file.slice(prefix.length)),
        'application child is outside the immutable native directory');
      return file;
    };
    const path = identity(child.executable);
    if (reviewed) {
      const prior = reviewed.find(item => item.handleKey === child.handleKey);
      requirePlan(prior && (original ? isDeepStrictEqual(child, prior) :
        prior.sha256 === child.sha256 && prior.argumentsSha256 === child.argumentsSha256 &&
        identity(prior.executable) === path && child.lifetime !== prior.lifetime && child.parentLifetime !== prior.parentLifetime),
      'application child differs from its review');
    }
  }
}

/** Compare the original admission, including the saved return image, before either native direction. */
export function assertPairPlan(binding: PairPlan, plan: RuntimeUpdatePlan): void {
  const { before, target, infrastructure, systemPair } = plan;
  const { request, hostReview, resources, previousBackend } = binding;
  const hash = (value: unknown) => sha.safeParse(value).success;
  // A retained launch always starts the target backend, including on rollback.
  // Only the completed second handoff permits this in both directions.
  const direct = request.owner === request.backend;
  requirePlan(systemPair?.direct === (direct ? true : undefined) && !(direct && systemPair?.forwardBoot),
    'the direct cold transition does not match the reviewed deployment path');
  requirePlan(previousBackend === undefined
    ? request.backend !== request.target && plan.configuration === undefined
    : hash(previousBackend) && unique([request.owner, previousBackend, request.target]) &&
      request.backend === request.target && binding.backendCommit === binding.targetCommit &&
      isDeepStrictEqual(plan.configuration, { basis: 'retained-next-start', sha256: systemPair?.restartSha256 }),
  'the retained launch does not match the reviewed backend handoff');
  requirePlan(plan.protocol === 1 && (binding.apps.length
    ? plan.stackAdmissionProtocol === 1 && systemPair?.emptySystem === undefined
    : emptySystemPair(plan)) && systemPair?.hostReview === hostReview &&
    isDeepStrictEqual(systemPair.projects, binding.projects) &&
    [systemPair.nativeReview, systemPair.residentReview, systemPair.restartSha256, systemPair.intentSha256].every(hash) &&
    !plan.consolePublication && !plan.consoleReservation && before.console === null && before.consoleCommit === null &&
    !plan.watches.length && !plan.backupOperations.length && before.scope === 'system' &&
    positive.safeParse(before.revision).success && before.ownerLifetime && before.ownerId === binding.ownerId &&
    before.ownerPid === binding.ownerPid && before.guardianPid === binding.guardianPid && before.backendPid === binding.backendPid &&
    before.processInventory?.epoch === binding.epoch && hash(before.processInventory.digest) &&
    before.owner === request.owner && before.guardian === request.guardian && before.backend === request.backend &&
    before.ownerCommit === binding.ownerCommit && before.backendCommit === binding.backendCommit &&
    target.artifact === request.target && target.commit === binding.targetCommit, 'native role, epoch or build mismatch');
  checkApplicationChildren(binding, plan.instance, before);
  const retiring = new Set(before.retiredPids);
  for (const evidence of pairCompilers(before)) {
    const item = compiler.safeParse(evidence);
    requirePlan(item.success && item.data.packageIndex <= 200_000 &&
      item.data.lifetime.slice(0, 37) === before.ownerLifetime.slice(0, 37) &&
      /^\d{1,20}$/.test(before.ownerLifetime.slice(37)) &&
      BigInt(item.data.lifetime.slice(37)) >= BigInt(before.ownerLifetime.slice(37)),
    'invalid or overlapping compiler evidence');
  }
  requirePlan(retiring.size === before.retiredPids.length && !retiring.has(before.ownerPid) &&
    before.retiredPids.every(pid => positive.safeParse(pid).success) &&
    retiring.size === binding.pids.length + binding.additionalWorkers && binding.pids.every(pid => retiring.has(pid)),
  'retiring process inventory differs from the reviewed applications');
  const containers = new Map(infrastructure.containers.map(item => [item.name, item.id]));
  requirePlan(infrastructure.schemaScope === resources.schemaScope && infrastructure.database === resources.database &&
    infrastructure.digest === binding.infrastructureDigest && infrastructure.coldStackAdmissionProtocol === 1 &&
    infrastructure.runtimeRestartProtocol === 1 && containers.size === infrastructure.containers.length &&
    resources.containers.length === containers.size && resources.containers.every(item => containers.get(item.name) === item.id),
  'retained infrastructure changed');

  const expected = new Map(binding.apps.map(app => [app.handleKey, app]));
  const scopes = new Set(binding.stacks);
  const projects = new Map(binding.projects?.map(item => [item.stack, item]));
  for (const stack of plan.stacks) {
    const key = stack.project + '/' + stack.stack;
    const selection = stack.selection;
    const installed = projects.get(key);
    requirePlan(scopes.delete(key) && stack.runtimeScope.project === stack.project && stack.runtimeScope.stack === stack.stack &&
      stack.enabled && stack.status === 'running' && !stack.preservationRenewal && hash(stack.startReview) && stack.apps.length &&
      ((stack.infrastructureMode === 'preserve' && stack.infrastructureReview === stack.startReview) ||
        (stack.infrastructureMode === 'reconcile' && stack.infrastructureReview === null)) &&
      (installed ? stack.path === installed.path && isDeepStrictEqual(selection, { kind: 'working-tree' }) : selection.kind === 'release') &&
      isDeepStrictEqual(selection, stack.savedSelection), 'stack, saved release or startup review changed');
    for (const app of stack.apps) {
      const seen = expected.get(app.handleKey);
      requirePlan(seen && app.handleKey === key + '/' + app.name && app.status === 'online' && app.health === 'healthy' &&
        app.pid === seen.pid && app.generation === seen.generation && isDeepStrictEqual(app.release, seen.release) &&
        (installed ? seen.release === null : seen.release && selection.kind === 'release' &&
          selection.id === seen.release.id && selection.manifestSha256 === seen.release.manifestSha256),
      'live application or release mismatch');
      expected.delete(app.handleKey);
    }
  }
  requirePlan(!scopes.size && !expected.size && plan.excluded.every(item => !binding.stacks.includes(item.project + '/' + item.stack)),
    'missing, excluded or repeated reviewed application');
}
