import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedHandoff } from '../config/managed-handoff.js';
import type { ManagedRollbackCompatibility } from '../config/managed-rollback-compatibility.js';
import type { IEcosystemConfig } from '../config/types.js';
import { installedEntryRevision } from '../orchestrator/installed-execution.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import type { RollbackInspection } from '../runtime/rollback.js';
import { topologyRevision } from '../project/topology-plan.js';
import { stackExecutionKey, type StackExecutionPlan } from '../shared/dto/stack-execution.js';

type Execution = Pick<OrchestratorControl, 'getExecutionOwnerPid' | 'getApp' | 'getHandle' |
  'inspectRollbackFacts' | 'getExecutionCapabilities' | 'refreshObservation' |
  'getChildProcessInfo' | 'getWorkerHandle' | 'listHandleNames'>;
interface Scope {
  project: string;
  stack: string;
  nodeId: string;
  owner: string;
  sourceManifest: string;
  targetManifest: string;
  operationId: string;
  source: StackExecutionPlan;
  route: string;
  expiresAt: number;
}

const layers = ['config/default.json', 'config/local.json'] as const;
type Layer = typeof layers[number];
type Role = 'source' | 'requests' | 'target' | 'rollback';
type Files = Readonly<Record<Layer, string | null>>;
interface Policy {
  name: string;
  /** Reject the exact name and every dotted or double-underscore descendant. */
  forbiddenEnvironment: readonly string[];
  forbiddenSettings: readonly string[];
  /** Positive predicates evaluated by the issuer, e.g. a reviewed operating mode. */
  requiredFacts: readonly string[];
  files: Readonly<Record<Role, Files>>;
}

/** These are projections from the local verifier. Never accept a partial inventory,
 * a template environment or the contents of a config file as an observation. */
interface Environment {
  complete: true;
  revision: string;
  keys: readonly string[];
  facts: readonly string[];
}
interface Launch {
  manifestSha256: string;
  artifactSha256: string;
  entrySha256: string;
  treeSha256: string;
  environment: Environment;
  /** The seal must attest absence explicitly (null), including for local.json. */
  files: Readonly<Record<Layer, null | { sha256: string; paths: readonly string[] }>>;
}
interface Member {
  name: string;
  generation: string;
  launches: Readonly<Record<Role, Launch>>;
  processes: readonly {
    name: string;
    id: string;
    pid: number;
    startTime: number;
    environment: Environment;
  }[];
}

/** Receiver-local capability issued under the exclusive allocation. The issuer
 * verifies package origins and projects only keys, pinned file hashes and
 * non-sensitive facts at launch. No RPC, path or arbitrary lookup parameters. */
export interface ManagedRollbackGrant {
  scope: Scope;
  ownerPid: number;
  applications: readonly Policy[];
  inspect(challenge: string): {
    challenge: string;
    observedAt: number;
    exclusive: true;
    owner: string;
    operationId: string;
    applications: readonly Member[];
  };
}

function grantPolicy({ scope, ownerPid, applications }: ManagedRollbackGrant) {
  return { scope, ownerPid, applications };
}

/** Resolve at each inspection, including after worker probes. The local reader
 * can itself invalidate the allocation, so check it again before returning. */
export function managedRollbackObserver(resolve?: () => ManagedRollbackGrant | undefined) {
  if (!resolve) return undefined;
  return (challenge: string) => {
    const grant = resolve();
    check(grant);
    const policy = structuredClone(grantPolicy(grant));
    const observation = structuredClone(grant.inspect(challenge));
    const current = resolve();
    check(current && isDeepStrictEqual(policy, grantPolicy(current)));
    return { ...policy, observation };
  };
}

export interface ManagedRollbackExpectation extends Scope {
  slots?: ManagedHandoff['slots'] | undefined;
  config?: IEcosystemConfig | undefined;
  cwd?: string | undefined;
  execution?: Execution | undefined;
  observe?: ReturnType<typeof managedRollbackObserver>;
}

const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identifier = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const failure = () => Error('Managed rollback compatibility is unconfirmed');

function check(ok: unknown): asserts ok {
  if (!ok) throw failure();
}

function sameNames(expected: readonly string[], actual: readonly string[]) {
  check(Array.isArray(expected) && Array.isArray(actual) && new Set(expected).size === expected.length &&
    isDeepStrictEqual([...expected].sort(), [...actual].sort()));
}

function checkKeys(names: readonly string[], banned: readonly string[]) {
  check(Array.isArray(names) && Array.isArray(banned));
  const normalize = (key: string) => key.toUpperCase().replaceAll('__', '.');
  const prefixes = Array.from(banned, key => {
    check(identifier(key) && normalize(key).split('.').every(Boolean));
    return normalize(key);
  });
  for (const key of names) {
    check(typeof key === 'string' && key.length > 0 && key === key.trim() && !key.includes('\0'));
    const candidate = normalize(key);
    check(!prefixes.some(prefix => candidate === prefix || candidate.startsWith(prefix + '.')));
  }
}

function environment(value: Environment, rule: Policy) {
  check(value.complete === true && digest(value.revision) && value.keys.includes('OMNITRON_STACK'));
  sameNames(rule.requiredFacts, value.facts);
  check(Array.from(rule.requiredFacts).every(identifier));
  checkKeys(value.keys, rule.forbiddenEnvironment);
  check(new Set(value.keys).size === value.keys.length && !value.keys.some(key => key.includes('=')));
  return topologyRevision([value.revision, [...value.keys].sort(), [...value.facts].sort()]);
}

function launch(value: Launch, manifest: string, rule: Policy, role: Role) {
  check(value.manifestSha256 === manifest && digest(value.artifactSha256) &&
    digest(value.treeSha256) && digest(value.entrySha256));
  const files = rule.files[role];
  sameNames(layers, Object.keys(files));
  sameNames(layers, Object.keys(value.files));
  const sealed = layers.map(key => {
    const layer = value.files[key];
    if (layer === null) {
      check(files[key] === null);
      return null;
    }
    check(digest(layer.sha256) && layer.sha256 === files[key]);
    checkKeys(layer.paths, rule.forbiddenSettings);
    return topologyRevision([layer.sha256, [...layer.paths].sort()]);
  });
  return [value.manifestSha256, value.artifactSha256, value.treeSha256, value.entrySha256,
    environment(value.environment, rule), sealed];
}

function inventory(execution: Execution, scope: Scope, ownerPid: number, config: IEcosystemConfig, cwd: string) {
  const { source, sourceManifest } = scope;
  const prefix = scope.project + '/deployed/';
  check(positive(ownerPid) && execution.getExecutionOwnerPid?.() === ownerPid);
  check(source.project === scope.project && source.stack === 'deployed' && source.phase === 'running' &&
    Number.isSafeInteger(source.revision) && source.revision >= 0 && source.apps.length > 0);
  sameNames(source.apps.map(app => app.name), execution.listHandleNames(prefix));
  check(new Set(source.apps.map(app => app.generation)).size === source.apps.length);
  const pids = new Set([ownerPid]);
  const ids = new Set<string>();
  return source.apps.map(({ name, generation, installed }) => {
    check(name.startsWith(prefix) && identifier(name.slice(prefix.length)) && identifier(generation));
    const info = execution.getApp(name);
    const handle = execution.getHandle(name);
    const origin = info?.release;
    check(info && info.name === name && info.status === 'online' && info.generation === generation &&
      origin?.state === 'confirmed' && origin.basis === 'verified-launch' && origin.launchId === generation &&
      (origin.consumer ?? origin).manifestSha256 === sourceManifest && origin.treeSha256 &&
      (!origin.consumer || origin.consumer.app === name.slice(prefix.length)) &&
      handle?.name === name && handle.entry.name === name && handle.entry.env?.['OMNITRON_STACK'] === scope.stack &&
      (handle.entry.env['OMNITRON_PROJECT'] === undefined || handle.entry.env['OMNITRON_PROJECT'] === scope.project) &&
      handle.status === 'online' && handle.topologyProcesses?.length &&
      info.processes?.length && handle.entry.releaseRoot && handle.entry.releaseRoot === handle.entry.cwd &&
      handle.entry.bootstrap && !handle.entry.script && !handle.entry.watch);
    const entry = installedEntryRevision(handle.entry, config, cwd);
    if (installed) check(installed.entrySha256 === entry && installed.treeSha256 === origin.treeSha256 &&
      installed.artifactSha256 === origin.artifactSha256 &&
      installed.releaseId === origin.releaseId && installed.manifestSha256 === origin.manifestSha256 &&
      isDeepStrictEqual(installed.consumer, origin.consumer));
    const singles = handle.topologyProcesses.filter(child => (child.instances ?? 1) === 1);
    const pools = handle.topologyProcesses.filter(child => (child.instances ?? 1) > 1);
    sameNames(singles.map(child => name + '/' + child.name), handle.supervisor?.getChildNames() ?? []);
    sameNames(pools.map(child => child.name), [...handle.topologyPools.keys()]);
    sameNames(handle.topologyProcesses.map(child => child.name), info.processes.map(child => child.name));
    const children = handle.topologyProcesses.flatMap(child => {
      const count = child.instances ?? 1;
      const row = info.processes!.find(p => p.name === child.name);
      check(identifier(child.name) && positive(count) && row?.status === 'online' &&
        row.declaredInstances === count && row.instances === count);
      const workers = count === 1 ? [handle.supervisor?.getChildProcessId(name + '/' + child.name)]
        : handle.topologyPools.get(child.name)?.getWorkerIds();
      check(workers && workers.length === count);
      const members = Array.from(workers, id => {
        check(typeof id === 'string' && id.length && !ids.has(id));
        const worker = execution.getChildProcessInfo(id);
        const pid = execution.getWorkerHandle(id)?.pid;
        check(pid && positive(pid) && !pids.has(pid) && worker?.id === id &&
          worker.name === name + '/' + child.name && worker.status === 'running' &&
          worker.pid === pid && positive(worker.startTime));
        pids.add(pid);
        ids.add(id);
        return { name: child.name, id, pid, startTime: worker.startTime };
      });
      check(members.some(member => member.pid === row.pid));
      return members;
    });
    return { name, generation, entry, release: (origin.consumer ?? origin).releaseId, keys: Object.keys(handle.entry.env).sort(),
      artifact: origin.artifactSha256, tree: origin.treeSha256, children };
  });
}

/** Seal only identities and opaque revisions. Every use repeats the local
 * observation against both sides of the owner inventory. */
function inspectCompatibility(expected: ManagedRollbackExpectation) {
  try {
    const { execution, observe, config, cwd, slots, ...scope } = expected;
    stackExecutionKey(scope);
    check(execution && observe && config && cwd && isAbsolute(cwd) && slots &&
      slots.a.identity.manifestSha256 === scope.sourceManifest && slots.b.identity.manifestSha256 === scope.targetManifest &&
      slots.a.identity.release !== slots.b.identity.release && slots.a.identity.prepared !== slots.b.identity.prepared &&
      positive(scope.expiresAt) && scope.expiresAt > Date.now() &&
      identifier(scope.nodeId) && typeof scope.operationId === 'string' &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(scope.operationId) &&
      [scope.owner, scope.route, scope.sourceManifest, scope.targetManifest].every(digest) &&
      scope.sourceManifest !== scope.targetManifest);
    const ownerPid = execution.getExecutionOwnerPid?.();
    check(ownerPid);
    const current = inventory(execution, scope, ownerPid, config, cwd);
    // Recheck freshness on each use, without making the persistent commitment time-dependent.
    const challenge = randomUUID();
    const started = Date.now();
    const grant = observe(challenge);
    const { observation, applications } = grant;
    check(isDeepStrictEqual(grant.scope, scope) && grant.ownerPid === ownerPid &&
      observation.challenge === challenge && positive(observation.observedAt) &&
      observation.observedAt >= started && observation.observedAt <= Date.now() &&
      observation.exclusive === true && observation.owner === scope.owner && observation.operationId === scope.operationId);
    const names = current.map(app => app.name);
    sameNames(names, applications.map(rule => rule.name));
    sameNames(names, observation.applications.map(app => app.name));
    const prefix = scope.project + '/deployed/';
    for (const slot of [slots.a, slots.b]) sameNames(names, slot.apps.map(app => prefix + app.name));
    check(applications.every(rule => rule.forbiddenEnvironment.length && rule.forbiddenSettings.length) &&
      applications.some(rule => rule.requiredFacts.length));
    const probes: RollbackInspection[] = [];
    const verified = current.map(app => {
      const rule = applications.find(s => s.name === app.name)!;
      const live = observation.applications.find(s => s.name === app.name)!;
      check(live.generation === app.generation && slots.a.identity.release === app.release);
      const sourceApp = slots.a.apps.find(item => prefix + item.name === app.name)!;
      const targetApp = slots.b.apps.find(item => prefix + item.name === app.name)!;
      checkKeys(app.keys, rule.forbiddenEnvironment);
      const { source, target, requests, rollback } = live.launches;
      sameNames(['source', 'target', 'requests', 'rollback'], Object.keys(live.launches));
      sameNames(['source', 'target', 'requests', 'rollback'], Object.keys(rule.files));
      // Both files can be explicitly absent. Validate the rule even in that case.
      checkKeys([], rule.forbiddenSettings);
      const before = launch(source, scope.sourceManifest, rule, 'source');
      const after = launch(target, scope.targetManifest, rule, 'target');
      const passive = launch(requests, scope.targetManifest, rule, 'requests');
      const restore = launch(rollback, scope.sourceManifest, rule, 'rollback');
      check(isDeepStrictEqual(before, restore) && source.artifactSha256 === app.artifact && source.treeSha256 === app.tree &&
        requests.artifactSha256 === target.artifactSha256 && requests.entrySha256 !== target.entrySha256 &&
        isDeepStrictEqual(rule.files.requests, rule.files.target));
      check(source.entrySha256 === app.entry && source.artifactSha256 === sourceApp.artifactSha256 &&
        target.artifactSha256 === targetApp.artifactSha256 && app.keys.every(key => source.environment.keys.includes(key)));
      sameNames(app.children.map(child => child.id), live.processes.map(child => child.id));
      const processes = app.children.map(child => {
        const witness = live.processes.find(p => p.id === child.id)!;
        check(child.startTime <= observation.observedAt && witness.pid === child.pid &&
          witness.name === child.name && witness.startTime === child.startTime &&
          app.keys.every(key => witness.environment.keys.includes(key)));
        return [child, environment(witness.environment, rule)];
      });
      if (rule.requiredFacts.length) probes.push({
        app: app.name, generation: app.generation, manifestSha256: scope.sourceManifest,
        challenge: randomUUID(), requiredFacts: [...rule.requiredFacts],
        workers: app.children.map(({ id, pid }) => ({ id, pid })),
      });
      return { rule, generation: app.generation, before, after, passive, restore, processes };
    });
    check(isDeepStrictEqual(current, inventory(execution, scope, ownerPid, config, cwd)) && Date.now() < scope.expiresAt);
    const proof: ManagedRollbackCompatibility = { protocol: 1,
      digest: topologyRevision(['omnitron/managed-rollback/v1', scope, ownerPid, slots, verified]) };
    return { proof, probes };
  } catch {
    // Never transport errors from credential or configuration providers.
    throw failure();
  }
}

export function reviewManagedRollbackCompatibility(expected: ManagedRollbackExpectation): ManagedRollbackCompatibility {
  return inspectCompatibility(expected).proof;
}

/** A matching projection alone cannot prove an application actually loaded
 * the reviewed mode. Consult each live process through its owner and repeat
 * the full inspection after the asynchronous boundary. */
export async function requireManagedRollbackCompatibility(proof: ManagedRollbackCompatibility | undefined,
  expected: ManagedRollbackExpectation): Promise<void> {
  try {
    const { execution } = expected;
    check(proof && proof.protocol === 1 && digest(proof.digest) && execution &&
      execution.getExecutionCapabilities()['rollbackFacts'] === 1 && execution.refreshObservation);
    const reviewed = inspectCompatibility(expected);
    check(reviewed.probes.length > 0 && isDeepStrictEqual(proof, reviewed.proof));
    await Promise.all(reviewed.probes.map(async probe => {
      const challenge = probe.challenge;
      check(await execution.inspectRollbackFacts(probe) === challenge);
    }));
    await execution.refreshObservation();
    check(execution.getExecutionCapabilities()['rollbackFacts'] === 1 &&
      isDeepStrictEqual(reviewed.proof, proof) &&
      isDeepStrictEqual(reviewed.proof, reviewManagedRollbackCompatibility(expected)));
  } catch {
    throw failure();
  }
}
