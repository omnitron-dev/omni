import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { GATEWAY_STATIC_ROOT, gatewayStaticLinkName } from '../services/static-carry-forward.js';
import { releaseTreeDigest } from '../release/runtime-provenance.js';
import { withControlDeadline } from '../daemon/private-control-client.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import type { ManagedHandoff } from '../config/managed-handoff.js';
import type { StackExecutionStop, StackExecutionPlan } from '../shared/dto/stack-execution.js';
import { drainGatewaySockets, ensureStandbySockets, verifyExistingSockets, verifyGatewayPorts, type GatewaySocketBinding } from './gateway-listeners.js';

type Scope = { project: string; stack: string };
type Slot = 'a' | 'b';

/** One immutable, owner-attested set of HTTP and streaming listeners. */
export interface GatewayGeneration {
  readonly manifestSha256: string;
  readonly owner: string;
  readonly inventory: string;
  readonly slot: Slot;
  readonly build: string;
  readonly tree: string;
  readonly listeners: Readonly<Record<string, string>>;
}

export type GatewaySelection = { id: string; generation: GatewayGeneration };
type Selection = GatewaySelection;
type Transition = {
  from: string; to: string; state: 'pending' | 'accepted' | 'returned' | 'delegating';
  /** Exact request which may have reached the owner. */
  work?: string;
  /** Current assignment survives a later, uncommitted transfer and its rollback. */
  assignment?: string;
  requests?: true;
};
type Execution = Pick<OrchestratorControl,
  'inspectStackExecution' | 'refreshObservation' | 'getApp' | 'retireInstalledPredecessor'> &
  Partial<Pick<OrchestratorControl, 'getHandle'>>;
type ListenerReview = { app: string; process: string; pid: number; operations: readonly string[] };
type ListenerProbe = (app: string, process: string, challenge: string, signal: AbortSignal) => Promise<unknown>;
/** Receiver-local authority. The signed request is revalidated by the
 * recipient at the boundary, even when resuming after a lost reply. */
export interface InstalledGatewayTransfer {
  execution: Execution;
  stop: StackExecutionStop;
  candidate: StackExecutionPlan;
  /** Required operations come from the receiver's review. The local, read-only
   * adapter must probe the candidate directly, never through the selected route. */
  listeners: readonly ListenerReview[];
  probe: ListenerProbe;
  /** Only the receiver may supply this reviewed binding for a native gateway. */
  sockets?: GatewaySocketBinding;
  admit: () => Promise<void>;
  drain: (prior: Readonly<Selection>) => Promise<void>;
}
type Phase = 'standby' | 'serving' | 'return' | 'attached';
/** Must verify the live owner, the listener bindings in the gateway namespace and
 * the exclusive worker assignment. A successful socket connect alone cannot grant this. */
export type GatewayWitness = (selection: Readonly<Selection>, phase: Phase) => Promise<void>;

const digest = /^[0-9a-f]{64}$/;
const name = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const scopeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,126}$/;
const allocationStack = { a: 'deployed', b: 'deployed-b' } as const;

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Only the first passive allocation is already running. Reused slots advance
// their durable revision exactly once when the owner rotates the delegation.
function assignment(plan: StackExecutionPlan, sockets?: GatewaySocketBinding) {
  const revision = plan.phase === 'standby' ? plan.revision + 1 : plan.revision;
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(plan.revision) || plan.revision < 0)
    throw Error('Invalid gateway allocation revision');
  return hash([plan.project, plan.stack, revision, plan.apps.map(app => [app.name, app.generation]),
    sockets && [sockets.container, sockets.volume, sockets.offset, Object.entries(sockets.ports).sort()]]);
}

async function verifyAllocation(owner: Execution, allocation: StackExecutionPlan) {
  const { project, stack } = allocation;
  if (!isDeepStrictEqual(await owner.inspectStackExecution({ project, stack }), allocation))
    throw Error('Gateway allocation changed');
}

async function verifyListenerMembership(owner: Execution, candidate: StackExecutionPlan, manifest: string,
  listeners: readonly ListenerReview[]) {
  if (!Array.isArray(listeners) || !listeners.length || listeners.length > 128 ||
      new Set(listeners.map(listener => listener.pid)).size !== listeners.length)
    throw Error('Missing gateway operation review');
  await owner.refreshObservation?.();
  const remaining = new Set(listeners);
  for (const app of candidate.apps) {
    const info = owner.getApp(app.name);
    const servers = info?.processes?.filter(p => p.type === 'server');
    if (!info || info.name !== app.name || info.generation !== app.generation || info.status !== 'online' ||
        info.release?.state !== 'confirmed' || info.release.launchId !== app.generation ||
        (info.release.consumer ?? info.release).manifestSha256 !== manifest || !servers?.length)
      throw Error('Candidate lost its confirmed gateway listeners');
    for (const child of servers) {
      const reviewed = listeners.find(item => item.app === app.name && item.process === child.name);
      if (!reviewed || !remaining.delete(reviewed) || !Number.isSafeInteger(reviewed.pid) || reviewed.pid < 1 ||
          child.pid !== reviewed.pid || child.status !== 'online' || child.instances !== 1 || child.declaredInstances !== 1 ||
          !Array.isArray(reviewed.operations) || !reviewed.operations.length || reviewed.operations.length > 128 ||
          new Set(reviewed.operations).size !== reviewed.operations.length ||
          reviewed.operations.some((op: unknown) => typeof op !== 'string' || !identifier.test(op)))
        throw Error('Gateway listener differs from its operation review');
    }
  }
  if (remaining.size) throw Error('Unexpected gateway listener in operation review');
}

/** A listening process can still be waiting for service dependencies. Require a
 * fresh answer from every reviewed child before publishing and before retiring
 * the predecessor. No cached health or response from the old PID can qualify. */
export async function checkListenerOperations(owner: Execution, candidate: StackExecutionPlan, manifest: string,
  listeners: readonly ListenerReview[], probe: ListenerProbe) {
  if (typeof probe !== 'function') throw Error('Missing gateway operation review');
  await verifyListenerMembership(owner, candidate, manifest, listeners);
  const controller = new AbortController();
  try {
    await withControlDeadline(Promise.all(listeners.map(async ({ app, process, pid, operations }) => {
      const challenge = randomUUID();
      const answer = await probe(app, process, challenge, controller.signal);
      if (!isDeepStrictEqual(answer, { challenge, pid, manifestSha256: manifest, ready: operations }))
        throw Error('Candidate did not confirm its required operations');
    })), 5000, 'Gateway readiness deadline expired');
  } finally { controller.abort(); }
  await verifyListenerMembership(owner, candidate, manifest, listeners);
}

function canonical(generation: GatewayGeneration): GatewayGeneration {
  const { manifestSha256, owner, inventory, slot, build, tree, listeners } = generation;
  const entries = Object.entries(listeners);
  if (![manifestSha256, inventory, tree].every(v => typeof v === 'string' && digest.test(v)) ||
      typeof owner !== 'string' || !identifier.test(owner) || (slot !== 'a' && slot !== 'b') ||
      typeof build !== 'string' || !/^[0-9a-f]{16}$/.test(build) || !entries.length || entries.length > 128 ||
      entries.some(([key, value]) => !name.test(key) || typeof value !== 'string' || !identifier.test(value)))
    throw Error('Invalid gateway generation');
  return { manifestSha256, owner, inventory, slot, build, tree, listeners: Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : 1)) };
}

export function gatewaySelection(scope: Scope, generation: GatewayGeneration): GatewaySelection {
  const { project, stack } = scope;
  if (!scopeName.test(project) || !scopeName.test(stack) || project.length + stack.length > 221)
    throw Error('Invalid gateway scope');
  const normalized = canonical(generation);
  const id = hash(['gateway/v1', 'live-' + project + '-' + stack, normalized]);
  Object.freeze(normalized.listeners);
  return Object.freeze({ id, generation: Object.freeze(normalized) });
}

async function sync(path: string) {
  const dir = await open(path, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

async function regularDirectory(path: string) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.mode & 0o022 || !(st.mode & 0o001) ||
      (st.uid !== 0 && st.uid !== process.getuid?.()) || await realpath(path) !== path)
    throw Error('Unsafe gateway directory');
}

async function writeNew(path: string, bytes: string) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}

async function optional<T>(action: () => Promise<T>): Promise<T | undefined> {
  try { return await action(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** The gateway mounts the trusted static root read-only. The live link is the
 * only commit point. Existing connections keep their accepted sockets. */
export class GatewayHandoff {
  private readonly scope: Scope;
  private readonly project: string;
  private readonly current: string;
  private readonly live: string;
  private readonly routes: string;
  private readonly traffic?: Pick<ManagedHandoff, 'sockets' | 'initial'>;
  constructor(private readonly root: string, scope: Scope, policy?: ManagedHandoff) {
    const { project, stack } = scope;
    if (!scopeName.test(project) || !scopeName.test(stack) || project.length + stack.length > 221)
      throw Error('Invalid gateway scope');
    this.project = project;
    this.scope = { project, stack };
    this.current = gatewayStaticLinkName(project, stack);
    this.live = 'live-' + project + '-' + stack;
    this.routes = 'routes-' + project + '-' + stack;
    if (policy) this.traffic = structuredClone({ sockets: policy.sockets, ...(policy.initial && { initial: policy.initial }) });
  }

  assertRoot(root: string) {
    if (this.root !== root) throw Error('Gateway root differs from the installed operation');
  }

  /** A partial publication or a pending journal must not look like a
   * registration that has never used the live gateway. */
  async hasSelectionState() {
    return !!(await optional(() => lstat(join(this.root, this.live))) ||
      await optional(() => lstat(join(this.root, this.routes))) ||
      await optional(() => lstat(join(this.root, '.' + this.live + '.json'))) ||
      await optional(() => readlink(join(this.root, this.current))) === this.live + '/portal');
  }

  private describe(generation: GatewayGeneration): Selection {
    return gatewaySelection(this.scope, generation);
  }

  private async fleetPublisher() {
    if (this.root !== GATEWAY_STATIC_ROOT || process.getuid?.() === 0) return undefined;
    await regularDirectory(this.root);
    if ((await lstat(this.root)).uid !== 0) return undefined;
    const { requestGatewayPublication } = await import('./gateway-publisher.js');
    // Only the node's allocation supplies ports and process pins. The
    // administrator's link grant cannot supply an alternate observation.
    const traffic = this.traffic;
    const drain: import('./gateway-publisher.js').PublicationDrain | undefined = traffic && (async (grant, from, to) => {
      const { sockets, initial } = traffic;
      if (sockets.container !== grant.binding.container || sockets.volume !== grant.binding.volume)
        throw Error('Gateway socket allocation differs from the reviewed gateway');
      const pins = initial?.route === from.id ? initial.listeners : undefined;
      if (initial?.route === from.id && (!pins?.length || from.generation.slot !== 'a'))
        throw Error('Missing original gateway listener inventory');
      const confirm = async () => {
        if (!isDeepStrictEqual(await this.selected(), to)) throw Error('Gateway changed during request drain');
      };
      await drainGatewaySockets(this.live.slice('live-'.length), Object.keys(from.generation.listeners),
        sockets, from.generation.slot, confirm, undefined, pins);
      await confirm();
    });
    return (scope: Scope, request: Parameters<typeof requestGatewayPublication>[1], witness: GatewayWitness) =>
      requestGatewayPublication(scope, request, witness, drain);
  }

  private links({ slot, build, listeners }: GatewayGeneration) {
    return new Map([['portal', '../../' + build], ...Object.keys(listeners).map(role =>
      [role + '.sock', '/run/omnitron/upstreams/' + (slot === 'b' ? 'b/' : '') + role + '.sock'] as const)]);
  }

  private async verifyBuild({ build, tree }: GatewayGeneration) {
    const dir = join(this.root, build);
    await regularDirectory(dir);
    const publisher = (await lstat(dir)).uid === 0 ? 'administrator' : 'service';
    if (await releaseTreeDigest(dir, true, false, [], undefined, publisher) !== tree)
      throw Error('Gateway static tree differs from release');
  }

  private async inspect(id: string): Promise<Selection> {
    if (!digest.test(id)) throw Error('Invalid gateway route ID');
    const routes = join(this.root, this.routes), directory = join(routes, id);
    await regularDirectory(routes);
    await regularDirectory(directory);
    const path = join(directory, 'generation.json');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 64 * 1024 || stat.mode & 0o022 || stat.nlink !== 1 ||
        stat.uid !== (await lstat(directory)).uid) throw Error('Invalid gateway generation file');
    const raw = await readFile(path, 'utf8');
    const selection = this.describe(JSON.parse(raw));
    if (selection.id !== id || JSON.stringify(selection.generation) !== raw) throw Error('Gateway receipt changed');
    const links = this.links(selection.generation);
    if ((await readdir(directory)).length !== links.size + 1) throw Error('Unexpected gateway route entry');
    for (const [key, value] of links) {
      if (await readlink(join(directory, key)) !== value) throw Error('Gateway route binding changed');
    }
    return selection;
  }

  private async selectedId() {
    const link = await readlink(join(this.root, this.live));
    const [parent, id, ...extra] = link.split('/');
    if (parent !== this.routes || !id || !digest.test(id) || extra.length) throw Error('Unexpected gateway selector');
    return id;
  }

  private async attachedId() {
    if (await readlink(join(this.root, this.current)) !== this.live + '/portal') throw Error('Gateway static selector differs');
    return this.selectedId();
  }

  async selected(): Promise<Selection> {
    await regularDirectory(this.root);
    const id = await this.attachedId();
    const result = await this.inspect(id);
    if (await this.attachedId() !== id) throw Error('Gateway selection changed during observation');
    return result;
  }

  /** Bind an infrastructure review to the exact serving generation, even
   * when two releases have identical public files. Legacy stacks have no
   * route selector. A half-adopted stack cannot use the legacy path. */
  async preservationId(buildPath: string, tree: string): Promise<string | undefined> {
    const link = await readlink(join(this.root, this.current));
    if (link !== this.live + '/portal' && !await optional(() => lstat(join(this.root, this.live))) &&
        !await optional(() => lstat(join(this.root, this.routes)))) {
      if (link !== buildPath && link !== buildPath.slice(this.root.length + 1)) throw Error('Unexpected gateway static link');
      return undefined;
    }
    const active = await this.selected();
    const change = await this.read();
    if (change && (change.state === 'pending' || change.state === 'delegating' ||
        active.id !== (change.state === 'accepted' ? change.to : change.from)))
      throw Error('Gateway transition requires reconciliation');
    if (active.generation.tree !== tree || join(this.root, active.generation.build) !== buildPath ||
        (await this.selected()).id !== active.id) throw Error('Gateway route changed during review');
    return active.id;
  }

  private async stage(selection: Selection) {
    await this.verifyBuild(selection.generation);
    const routes = join(this.root, this.routes), target = join(routes, selection.id);
    if (await mkdir(routes, { recursive: true, mode: 0o755 })) await chmod(routes, 0o755);
    await regularDirectory(routes);
    if (!await optional(() => lstat(target))) {
      const tmp = join(routes, '.' + randomUUID());
      await mkdir(tmp, { mode: 0o755 });
      await writeNew(join(tmp, 'generation.json'), JSON.stringify(selection.generation));
      await chmod(join(tmp, 'generation.json'), 0o644);
      for (const [key, value] of this.links(selection.generation)) await symlink(value, join(tmp, key));
      await chmod(tmp, 0o755);
      await sync(tmp);
      await rename(tmp, target);
      await sync(routes);
    }
    await this.inspect(selection.id);
  }

  private async publish(link: string, dest: string) {
    const temp = join(this.root, '.' + randomUUID());
    await symlink(dest, temp);
    try { await rename(temp, join(this.root, link)); }
    finally { await optional(() => unlink(temp)); }
    await sync(this.root);
  }

  private async locked<T>(action: () => Promise<T>): Promise<T> {
    await regularDirectory(this.root);
    const locks = join(this.root, '.gateway-locks');
    await mkdir(locks, { mode: 0o700, recursive: true });
    return withKernelFileLock(join(locks, this.live + '.lock'), action);
  }

  /** Bind an already serving build before the gateway enables live routing.
   * A retry after either rename can finish only the same adoption. */
  async adopt(generation: GatewayGeneration, witness: GatewayWitness, admission?: string) {
    const active = this.describe(generation);
    const publisher = await this.fleetPublisher();
    if (publisher) {
      if (!admission) throw Error('Fleet gateway adoption requires an initial route review');
      return publisher(this.scope, { operation: 'adopt', source: active.id, admission }, witness);
    }
    return this.locked(async () => {
      const link = await readlink(join(this.root, this.current));
      const existing = await optional(() => this.selectedId());
      if (active.generation.slot !== 'a' || (existing && existing !== active.id) ||
          (link !== active.generation.build && !(existing && link === this.live + '/portal')))
        throw Error('Existing gateway does not match the adoption');
      await this.stage(active);
      await witness(active, 'serving');
      if (await readlink(join(this.root, this.current)) !== link || await optional(() => this.selectedId()) !== existing)
        throw Error('Gateway changed during adoption');
      await this.inspect(active.id);
      if (!existing) await this.publish(this.live, this.routes + '/' + active.id);
      if (link === active.generation.build) await this.publish(this.current, this.live + '/portal');
      // Reading back the host symlinks alone cannot prove the gateway sees
      // the mounted namespace. Keep the same lock across both observations.
      const attached = await this.selected();
      if (attached.id !== active.id) throw Error('Gateway adoption lost its selector');
      await witness(attached, 'attached');
      if ((await this.selected()).id !== active.id) throw Error('Gateway changed during attachment');
      return attached;
    });
  }

  private async record(change: Transition) {
    const tmp = join(this.root, '.' + randomUUID());
    await writeNew(tmp, JSON.stringify(change));
    await chmod(tmp, 0o644);
    await rename(tmp, join(this.root, '.' + this.live + '.json'));
    await sync(this.root);
  }

  /** Each owner operation and candidate generation belongs to just one edge,
   * including after a failed drain or multiple changes of the serving slot.
   * A retry before publication can only rejoin the same reviewed request. */
  private async reserveWorkers(stop: StackExecutionStop, next: StackExecutionPlan, work: string, initial?: string) {
    const directory = join(this.root, this.routes);
    const claim = async (key: string, expected: string) => {
      const path = join(directory, '.claim-' + hash(key));
      const existing = await optional(() => readFile(path, 'utf8'));
      if (existing === undefined) {
        // A crash before publication must not strand an empty claim.
        const tmp = join(directory, '.' + randomUUID());
        await writeNew(tmp, expected);
        await rename(tmp, path);
      } else if (existing !== expected) throw Error('Worker operation or generation was already used');
    };
    await claim('operation/' + stop.operationId, work);
    if (initial) for (const app of stop.plan.apps) await claim('generation/' + app.generation, initial);
    for (const app of next.apps) await claim('generation/' + app.generation, work);
    await sync(directory);
  }

  private async read(): Promise<Transition | undefined> {
    const raw = await optional(() => readFile(join(this.root, '.' + this.live + '.json'), 'utf8'));
    if (raw === undefined) return undefined;
    const value: Transition = JSON.parse(raw);
    if (!digest.test(value.from) || !digest.test(value.to) || value.from === value.to ||
        (value.requests !== undefined && (value.requests !== true || value.assignment || value.work)) ||
        !['pending', 'accepted', 'returned', 'delegating'].includes(value.state) ||
        (value.state === 'delegating' && !value.work) ||
        (value.assignment !== undefined && (typeof value.assignment !== 'string' || !digest.test(value.assignment))) ||
        (value.state === 'accepted' && Boolean(value.work) !== Boolean(value.assignment)) ||
        (value.work !== undefined && (typeof value.work !== 'string' || !digest.test(value.work) ||
          !['delegating', 'accepted'].includes(value.state)))) throw Error('Invalid gateway change record');
    return value;
  }

  private async restore(change: Transition, witness: GatewayWitness) {
    // A broken candidate descriptor can be the reason for the return.
    // Bind the selector itself without following that failed directory.
    const active = await this.attachedId();
    if (active !== change.to && active !== change.from) throw Error('A different release owns the gateway');
    const source = await this.inspect(change.from);
    await this.verifyBuild(source.generation);
    await witness(source, 'return');
    await this.inspect(change.from);
    const current = await this.attachedId();
    if (current === change.to) await this.publish(this.live, this.routes + '/' + change.from);
    else if (current !== change.from) throw Error('A different release owns the gateway');
    if ((await this.selected()).id !== source.id) throw Error('Gateway lost selection on return');
    await witness(source, 'serving');
    if ((await this.selected()).id !== source.id) throw Error('Gateway changed during return');
    await this.record({ ...change, state: 'returned' });
  }

  /** Reconcile an interrupted exchange before any old listener may be retired. */
  async recover(witness: GatewayWitness, pair?: { from: string; to: string }) {
    const publisher = await this.fleetPublisher();
    if (publisher) return publisher(this.scope, { operation: 'recover' }, witness);
    return this.locked(async () => {
      const prior = await this.read();
      if (pair && (prior?.from !== pair.from || prior.to !== pair.to || prior.assignment || prior.work ||
          (prior.state !== 'pending' && prior.state !== 'returned')))
        throw Error('The gateway journal differs from the approved return');
      if (prior?.state === 'delegating') throw Error('Resume the exact installed worker transfer');
      if (prior?.state === 'pending' && prior.requests) throw Error('Resume the reviewed request listener exchange');
      if (prior?.state === 'pending') await this.restore(prior, witness);
      return this.selected();
    });
  }

  async switch(expected: string, next: GatewayGeneration, witness: GatewayWitness, transfer?: InstalledGatewayTransfer) {
    const publisher = await this.fleetPublisher();
    if (publisher) {
      if (transfer) throw Error('The first gateway publication cannot delegate background work');
      return publisher(this.scope, { operation: 'switch', source: expected, target: this.describe(next).id }, witness);
    }
    return this.exchange(expected, next, witness, transfer);
  }

  /** Only the first, separately witnessed request group can return traffic to
   * the same release's ordinary listeners. This does not move a worker grant. */
  async moveRequests(source: GatewayGeneration, next: GatewayGeneration, witness: GatewayWitness,
    verifyRequests: (generation: GatewayGeneration) => Promise<void>) {
    const from = this.describe(source), to = this.describe(next);
    const a = from.generation, b = to.generation;
    if (typeof verifyRequests !== 'function' || a.slot === b.slot || a.build !== b.build || a.tree !== b.tree ||
        a.manifestSha256 !== b.manifestSha256 || a.owner !== b.owner || a.inventory !== b.inventory)
      throw Error('The request listener exchange must preserve the reviewed release');
    const requests = a.slot === 'b' ? from : to;
    const confirm = async () => verifyRequests(requests.generation);
    const attest: GatewayWitness = async (selection, phase) => {
      if (selection.id !== from.id && selection.id !== to.id) throw Error('Unexpected request listener generation');
      // A failed return to B must not require B to be healthy to restore
      // the ordinary, independently verified A listeners.
      if (a.slot === 'b' || selection.id === requests.id) await confirm();
      await witness(selection, phase);
    };
    const publisher = await this.fleetPublisher();
    if (publisher) return publisher(this.scope, { operation: 'moveRequests', source: from.id, target: to.id }, attest);
    return this.exchange(from.id, b, attest, undefined, true);
  }

  private async exchange(expected: string, next: GatewayGeneration, witness: GatewayWitness,
    transfer?: InstalledGatewayTransfer, requests = false) {
    const candidate = this.describe(next);
    const request = transfer && structuredClone({ stop: transfer.stop, candidate: transfer.candidate, listeners: transfer.listeners,
      ...(transfer.sockets && { sockets: transfer.sockets }) });
    const work = request && hash([expected, candidate.id, request]);
    const nextAssignment = request && assignment(request.candidate, request.sockets);
    return this.locked(async () => {
      const prior = await this.read();
      if (prior?.state === 'pending' && Boolean(prior.requests) !== requests)
        throw Error('Resume the reviewed request listener exchange');
      if (prior?.requests && !requests && ((prior.from === expected && prior.to === candidate.id) ||
          (prior.to === expected && prior.from === candidate.id)))
        throw Error('Resume the reviewed request listener exchange');
      if (requests && (prior?.assignment || prior?.work || !prior ||
          (prior.requests ? !((prior.from === expected && prior.to === candidate.id) ||
            (prior.to === expected && prior.from === candidate.id && prior.state !== 'pending')) :
            candidate.generation.slot !== 'a' || prior.state !== 'accepted' || prior.to !== expected)))
        throw Error('The request listener exchange requires a published request group');
      const ready = async () => {
        if (!request || !transfer) return;
        await checkListenerOperations(transfer.execution, request.candidate, candidate.generation.manifestSha256,
          request.listeners, transfer.probe);
      };
      const witnessSelected = async () => {
        const observed = await this.selected();
        if (observed.id !== candidate.id) throw Error('Gateway lost selection');
        await witness(observed, 'serving');
        if ((await this.selected()).id !== candidate.id) throw Error('Gateway changed during acceptance');
        return observed;
      };
      const verifyRunningPair = async () => {
        if (!request || !transfer) throw Error('Missing worker transfer identity');
        const owner = transfer.execution;
        await verifyListenerMembership(owner, request.candidate, candidate.generation.manifestSha256, request.listeners);
        await verifyAllocation(owner, request.candidate);
        await verifyAllocation(owner, request.stop.plan);
      };
      // A running process can lose its socket while the old route drains.
      // Require the same live evidence on first dispatch and on re-entry.
      const verifyAfterDrain = async (handoff: InstalledGatewayTransfer) => {
        await witnessSelected();
        await ready();
        if ((await this.selected()).id !== candidate.id) throw Error('Gateway changed during drain');
        await handoff.admit();
        await verifyRunningPair();
      };
      // The durable request pins the operations challenged before retirement.
      // A service can degrade after taking over. Prove who owns the route and
      // workers so the controller can assess health and authorize a fresh return.
      const confirmServing = async (selected: Selection) => {
        if (request && transfer) {
          const owner = transfer.execution;
          const { candidate: promoted, stop: { plan }, listeners } = request;
          const revision = promoted.revision + (promoted.phase === 'standby' ? 1 : 0);
          await verifyListenerMembership(owner, promoted, selected.generation.manifestSha256, listeners);
          await verifyAllocation(owner, { ...plan, phase: 'stopped', revision: plan.revision + 1 });
          await verifyAllocation(owner, { ...promoted, phase: 'running', revision });
        }
        await witness(selected, 'serving');
        if (request && transfer)
          await verifyListenerMembership(transfer.execution, request.candidate, selected.generation.manifestSha256,
            request.listeners);
        if ((await this.selected()).id !== selected.id) throw Error('Route changed during worker transfer');
      };
      const delegate = async () => {
        if (!transfer || !request || !work || !nextAssignment || (await this.selected()).id !== candidate.id)
          throw Error('Resume the exact installed worker transfer');
        const receipt = await transfer.execution.retireInstalledPredecessor(structuredClone(request.stop),
          structuredClone(request.candidate));
        if (!receipt || !digest.test(receipt.fingerprint) || !Number.isSafeInteger(receipt.processes) || receipt.processes < 0)
          throw Error('Invalid owner worker confirmation');
        await confirmServing(candidate);
        await this.record({ from: expected, to: candidate.id, state: 'accepted', work, assignment: nextAssignment });
        return candidate;
      };
      if (prior?.state === 'delegating') {
        if (!transfer || !request || !work || work !== prior.work || expected !== prior.from || candidate.id !== prior.to)
          throw Error('Resume the exact installed worker transfer');
        // On recovery an earlier dispatch may already have retired the source.
        // Refusal to renew permission cannot establish that it is still live.
        await transfer.admit();
        const { plan } = request.stop;
        const owner = transfer.execution;
        const source = await owner.inspectStackExecution({ project: plan.project, stack: plan.stack });
        if (source.phase === 'running') {
          // The original call might never have reached the owner. Qualify
          // this dispatch again without ever undoing an ambiguous switch.
          if (!isDeepStrictEqual(source, plan)) throw Error('Gateway allocation changed');
          const predecessor = await this.inspect(prior.from);
          await this.verifyBuild(candidate.generation);
          await witnessSelected();
          await ready();
          await verifyRunningPair();
          if ((await this.selected()).id !== candidate.id) throw Error('Gateway changed before drain');
          // Connections may have arrived since the recorded drain. Check
          // the selected sockets again after waiting on the predecessor.
          await transfer.drain(predecessor);
          await verifyAfterDrain(transfer);
        } else if ((source.phase !== 'stopping' && source.phase !== 'stopped') ||
            !isDeepStrictEqual(source, { ...plan, phase: source.phase, revision: plan.revision + 1 })) {
          throw Error('Gateway allocation changed');
        }
        return delegate();
      }
      if (prior?.state === 'pending') {
        if (prior.from !== expected || prior.to !== candidate.id)
          throw Error('Resume the exact interrupted gateway operation');
        await this.restore(prior, witness);
        throw Error('Interrupted gateway switch was returned to the original release');
      }
      const current = await this.selected();
      if (prior && current.id !== (prior.state === 'accepted' ? prior.to : prior.from))
        throw Error('A different release owns the gateway');
      // A retry of the reverse operation after a lost reply must not
      // reopen the same forward edge when the original route is live again.
      if (!transfer && !prior?.assignment && prior?.state === 'returned' && expected === prior.to && candidate.id === prior.from) {
        await witness(current, 'serving');
        return current;
      }
      if (prior?.from === expected && prior.to === candidate.id) {
        if (prior.state === 'returned') throw Error('This gateway generation was already rolled back');
        if (prior.work !== work || prior.assignment !== nextAssignment) throw Error('Gateway worker transfer identity changed');
        if (current.id !== prior.to) throw Error('A different release owns the gateway');
        await confirmServing(current);
        return current;
      }
      // A static-only change cannot transfer duties back to a retired owner.
      // Preserve this constraint across a controller restart and a fresh build.
      if (prior?.assignment && !transfer) throw Error('A delegated gateway requires a worker transfer');
      const a = current.generation, b = candidate.generation;
      if (current.id !== expected || a.owner !== b.owner || a.inventory !== b.inventory || a.slot === b.slot ||
          (a.manifestSha256 === b.manifestSha256) !== requests || !isDeepStrictEqual(Object.keys(a.listeners), Object.keys(b.listeners)) ||
          (requests && Object.values(a.listeners).some(id => Object.values(b.listeners).includes(id))) ||
          Object.keys(a.listeners).some(key => a.listeners[key] === b.listeners[key]))
        throw Error('Incompatible source, owner, inventory or listener generation');
      const confirm = async () => {
        if (!request || !transfer) return;
        const { plan } = request.stop, replacement = request.candidate;
        const prefix = this.project + '/' + allocationStack[a.slot] + '/';
        const target = this.project + '/' + allocationStack[b.slot] + '/';
        const apps = [...plan.apps, ...replacement.apps];
        if (plan.stack !== allocationStack[a.slot] || replacement.stack !== allocationStack[b.slot] ||
            plan.project !== this.project || replacement.project !== this.project ||
            plan.phase !== 'running' || replacement.phase !== (prior?.assignment ? 'standby' : 'running') ||
            (prior?.assignment ? assignment(plan, request.sockets) !== prior.assignment : a.slot !== 'a') ||
            !/^[a-f0-9-]{36}$/.test(request.stop.operationId) ||
            !plan.apps.length || plan.apps.length !== replacement.apps.length ||
            new Set(apps.map(app => app.generation)).size !== apps.length ||
            new Set(apps.map(app => app.name)).size !== apps.length ||
            apps.some(app => !identifier.test(app.generation)) ||
            plan.apps.some((app, i) => !app.name.startsWith(prefix) || !scopeName.test(app.name.slice(prefix.length)) ||
              replacement.apps[i]?.name !== target + app.name.slice(prefix.length)) ||
            Object.keys(a.listeners).some(role => !plan.apps.some((app, i) =>
              app.generation === a.listeners[role] && replacement.apps[i]?.generation === b.listeners[role])))
          throw Error('Invalid gateway worker inventories');
        const owner = transfer.execution;
        await owner.refreshObservation?.();
        for (const [allocation, generation] of [[plan, a], [replacement, b]] as const) {
          await verifyAllocation(owner, allocation);
          for (const app of allocation.apps) {
            const currentApp = owner.getApp(app.name);
            if (!currentApp || currentApp.name !== app.name || currentApp.generation !== app.generation ||
                currentApp.status !== 'online' || currentApp.release?.state !== 'confirmed' || currentApp.release.launchId !== app.generation ||
                (currentApp.release.consumer ?? currentApp.release).manifestSha256 !== generation.manifestSha256)
              throw Error('Gateway process evidence changed');
          }
        }
        if (request.sockets) {
          if (!owner.getHandle) throw Error('Missing gateway topology evidence');
          const topology = (p: StackExecutionPlan) => p.apps.map(app => {
            const handle = owner.getHandle?.(app.name);
            if (!handle || handle.name !== app.name || !handle.topologyProcesses || handle.status !== 'online')
              throw Error('Missing gateway topology evidence');
            return handle.topologyProcesses;
          });
          const [base, shifted] = a.slot === 'a' ? [plan, replacement] : [replacement, plan];
          verifyGatewayPorts(request.sockets, topology(base), topology(shifted));
        }
        await transfer.admit();
      };
      await confirm();
      await this.stage(candidate);
      await this.verifyBuild(a);
      await witness(current, 'serving');
      if (request?.sockets) {
        const sockets = prior?.assignment ? verifyExistingSockets : ensureStandbySockets;
        await sockets(this.live.slice('live-'.length), Object.keys(a.listeners), request.sockets, async () => {
          await confirm();
          if ((await this.selected()).id !== expected) throw Error('Gateway changed during socket preparation');
        });
      }
      await witness(candidate, 'standby');
      await ready();
      if (request?.sockets) await confirm();
      if ((await this.selected()).id !== expected) throw Error('Gateway selection changed before switch');
      await this.inspect(candidate.id);
      if (request && work) await this.reserveWorkers(request.stop, request.candidate, work, prior?.assignment ? undefined : expected);
      const change: Transition = { from: expected, to: candidate.id, state: 'pending',
        ...(requests && { requests: true }),
        ...(prior?.assignment && { assignment: prior.assignment }) };
      await this.record(change);
      try {
        await this.publish(this.live, this.routes + '/' + candidate.id);
        const observed = await witnessSelected();
        if (transfer) {
          if (!work) throw Error('Missing worker transfer identity');
          await transfer.drain(current);
          await confirm();
          // A failed final admission still leaves the pending route reversible.
          // Once dispatch is recorded, recovery must rejoin this exact request.
          await verifyAfterDrain(transfer);
          await this.record({ ...change, state: 'delegating', work });
        } else {
          const reverse = prior?.state === 'accepted' && prior.to === expected && prior.from === candidate.id;
          await this.record(reverse ? { ...change, from: prior.from, to: prior.to, state: 'returned' } : { ...change, state: 'accepted' });
          return observed;
        }
      } catch (error) {
        try { await this.restore(change, witness); }
        catch (cause) { throw new AggregateError([error, cause], 'Gateway rollback requires reconciliation', { cause }); }
        throw error;
      }
      // Keep uncertain owner acknowledgements outside the route rollback.
      return delegate();
    });
  }
}
