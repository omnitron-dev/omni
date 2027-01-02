import { readProcessLifetime, compareProcessLifetimes } from '@omnitron-dev/common/process-identity';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { KernelRollout, KernelRolloutTarget, LegacyStageFenceObservation, StageFenceRecipient } from '../shared/dto/nodes.js';
import { readNativeFence } from './legacy-stage-fence.js';
import { runtimeRetention, type RetentionReview, type RuntimeRetention } from '../shared/runtime-retention.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';
import { describeFailure } from './audit.service.js';
import { assertKernelReplacement, assertRolloutOwnerAvailable, ManagedRolloutFailure, pinnedRolloutEndpoint, rolloutRecipient,
  type ManagedRolloutObservation, type ManagedSelection } from './managed-rollout.js';
import { assertBackendHandoffAdmission } from '../daemon/backend-handoff-types.js';
import { InitialNodeJournal } from './initial-node-journal.js';

type Store = Pick<DaemonStateStore, 'kvGetSync' | 'kvSetSync' | 'kvUpdateSync' | 'kvInsertOnceSync'> &
  Partial<Pick<DaemonStateStore, 'initSync'>>;
type Revalidate = () => Promise<void>;
type Driver = Pick<RemoteDeployer, 'inspectManagedRollout' | 'observeSupersedingRuntime'> & {
  activateManagedRollout(target: DeployTarget, preflight: ManagedRolloutObservation, beforeDispatch: () => Promise<void>): Promise<void>;
  reconcileManagedRollout(target: DeployTarget, preflight: ManagedRolloutObservation, options: { detailed: true }): Promise<ManagedSelection>;
};
type NodeSource = {
  listNodes(): Array<{ id: string; name: string; isLocal?: boolean }>;
  nodeToDeployTarget(id: string): Promise<DeployTarget>;
};
const INDEX = 'fleet:kernel:v1:index';
const recordKey = (id: string) => 'fleet:kernel:v1:plan:' + id;
const uuid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const now = () => new Date().toISOString();
const hash = (value: unknown, length: number) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
function validObservation(p: ManagedRolloutObservation, commit: string, requireAdmission = true) {
  if (requireAdmission || p?.admission !== undefined) {
    try { assertBackendHandoffAdmission(p?.admission); } catch { return false; }
    if (p.admission.backend.pid !== p.backendPid || p.admission.backend.controller.ownerId !== p.ownerId) return false;
  }
  return p && p.commit === commit && hash(p.previous, 64) && hash(p.candidate, 64) && hash(p.appsDigest, 64) &&
    typeof p.ownerId === 'string' && p.ownerId.length > 0 && positive(p.ownerPid) && positive(p.backendPid) && positive(p.selectionRevision);
}
// Keep a single intent in the original slot. Older controllers reject an array
// and cannot accidentally drop an unresolved intent on rollback.
type Index = { latest: string; active: string | string[] | null };
type Writer = { token: string; pid: number; started: number; birth: string | null; lifetime?: string | null };
type Record = {
  rollout: KernelRollout;
  requestNodes: string[] | null;
  observations: Array<{ endpoint: string; preflight: ManagedRolloutObservation } | null>;
  /** Persisted before passive installation so a restarted request cannot change recipient. */
  stageEndpoints?: Array<string | null>;
  writer: Writer | null;
  revision: number;
};

function rolloutView(record: Record): KernelRollout {
  const { rollout } = record;
  // Project only the saved revision from the validated per-recipient evidence.
  // A read must not rewrite a historical plan or expose endpoint/admission data.
  return { ...rollout, targets: rollout.targets.map((target, i) => {
    const view = { ...target }, pin = record.observations[i];
    if (pin) view.preflightSelectionRevision = pin.preflight.selectionRevision;
    else delete view.preflightSelectionRevision;
    return view;
  }) };
}

function checkIndex(index: Index | null) {
  if (index === null) return null;
  const { active } = index;
  if (!uuid(index.latest) || (Array.isArray(active)
    ? active.length < 2 || active.length > 128 || !active.every(uuid) || new Set(active).size !== active.length
    : active !== null && !uuid(active))) throw Error('Corrupt kernel rollout index');
  return index;
}

function holders(index: Index | null) {
  const active = index?.active;
  return Array.isArray(active) ? active : active ? [active] : [];
}

function release(index: Index, id: string) {
  const retained = holders(index).filter(other => other !== id);
  index.active = retained.length > 1 ? retained : retained[0] ?? null;
}

// Dispatch is serial. A lost reply must identify exactly one target, preceded
// only by successes and followed only by targets that never ran.
function dispatchIndex(rollout: KernelRollout) {
  const { targets, state, id } = rollout;
  const i = targets.findIndex(node => node.state === 'uncertain' || node.state === 'running');
  if (i === -1 && state === 'running') return i; // Worker stopped between dispatches.
  if (!targets[i]?.nodeId || targets[i].state !== state ||
      targets.some((node, j) => j < i ? node.state !== 'succeeded' : j > i && !['ready', 'current'].includes(node.state)))
    throw Error('Corrupt kernel rollout dispatch: ' + id);
  return i;
}

/** Derived only from committed dispatch evidence. The registry may have
 * removed or renamed a target, or enrolled the same machine a second time. */
class RecipientFences {
  readonly fencedOwners = new Map<string, string>();
  private readonly fingerprints = new Map<string, string>();
  private readonly addresses = new Map<string, string>();

  retain(record: Record, requested: string[]) {
    const { id, targets } = record.rollout;
    const i = dispatchIndex(record.rollout);
    const pin = record.observations[i];
    if (!pin) throw Error('Reconcile the interrupted kernel rollout between dispatches: ' + id);
    if (requested.includes(targets[i]!.nodeId)) throw Error('Reconcile the unconfirmed kernel rollout for this node: ' + id);
    const { fingerprint, address } = this.checkEndpoint(pin.endpoint);
    assertRolloutOwnerAvailable(pin.preflight.ownerId, this);
    this.fencedOwners.set(pin.preflight.ownerId, id);
    this.fingerprints.set(fingerprint, id);
    this.addresses.set(address, id);
  }

  checkEndpoint(endpoint: string) {
    const recipient = rolloutRecipient(endpoint);
    const id = this.fingerprints.get(recipient.fingerprint) ?? this.addresses.get(recipient.address);
    if (id) throw Error('Reconcile the unconfirmed kernel rollout for this SSH recipient: ' + id);
    return recipient;
  }
}

// Distinguish a reused PID from the original controller. When an OS cannot
// identify a live PID, its journal stays fenced until that PID exits.
function processBirth(pid: number): string | null {
  const life = readProcessLifetime(pid);
  return life.state === 'alive' ? life.identity : null;
}

/** One durable intent is committed before dispatch. The node driver checks the
 * pinned host and retains the remote deployment lease through handoff/rollback. */
export class KernelRolloutService {
  // Older readers compare `birth` as an opaque string. Keep that legacy field
  // null so rollback cannot mistake our canonical identity for PID reuse.
  private readonly writer: Writer = { token: randomUUID(), pid: process.pid, started: performance.timeOrigin,
    birth: null, lifetime: processBirth(process.pid) };
  private readonly jobs = new Map<string, symbol>();
  readonly initial: InitialNodeJournal;
  constructor(private readonly store: Store, private readonly nodes: NodeSource, private readonly driver: Driver,
    private readonly onError: (error: unknown) => void, private readonly assertController: () => void,
    private readonly controllerOwner: () => string | null) {
    this.initial = new InitialNodeJournal(store, assertController, onError);
  }

  activeCount(): number { return this.jobs.size + this.initial.activeCount; }

  /** A planned direct stage is NOT terminal. The recipient must independently
   * prove its exact owner and selector were consumed by an accepted cold boot.
   * Keep overlapping plans and unconfirmed operations pinned. */
  retention(target: DeployTarget, review: RetentionReview): RuntimeRetention {
    this.assertController();
    const db = this.store.initSync?.();
    const id = target.registrationId, endpoint = pinnedRolloutEndpoint(target);
    if (!db || !id || db.inTransaction) throw Error('No independent runtime inventory');
    const machine = rolloutRecipient(endpoint);
    return db.transaction(() => {
      const index = checkIndex(this.store.kvGetSync<Index>(INDEX, { strict: true }));
      const prefix = recordKey('');
      const rows = db.prepare('SELECT key FROM state_kv WHERE key GLOB ? LIMIT 4097').all(prefix + '*') as { key: string }[];
      if (!index || !rows.length || rows.length > 4096 || holders(index).length ||
          !rows.some(row => row.key === recordKey(index.latest))) throw Error('Incomplete or busy runtime inventory');
      const plans: Array<{ edge: RuntimeRetention['after']; staged: boolean }> = [];
      for (const row of rows) {
        const record = this.read(row.key.slice(prefix.length));
        if (!record || ['planning', 'running', 'uncertain'].includes(record.rollout.state))
          throw Error('Unconfirmed rollout in runtime inventory');
        const { rollout, observations } = record;
        rollout.targets.forEach((node, i) => {
          const pin = observations[i];
          const address = pin && rolloutRecipient(pin.endpoint);
          if (node.nodeId !== id && address?.fingerprint !== machine.fingerprint && address?.address !== machine.address) return;
          if (!pin || node.nodeId !== id || pin.endpoint !== endpoint || !pin.preflight.admission)
            throw Error('Unconfirmed recipient in runtime inventory');
          const { previous, candidate, selectionRevision, ownerId } = pin.preflight;
          const staged = rollout.stage === true && record.stageEndpoints?.[i] === endpoint &&
            (review.scope === 'system' ? rollout.state === 'planned' && node.state === 'ready'
              : rollout.state === 'succeeded' && node.state === 'succeeded');
          plans.push({ edge: { previous, candidate, selectionRevision, ownerId }, staged });
        });
      }
      const after = plans.filter(p => p.staged && isDeepStrictEqual(p.edge, review.after));
      const before = plans.filter(p => p.staged && p.edge.candidate === review.after.previous &&
        p.edge.selectionRevision + 1 === review.after.selectionRevision);
      if (after.length !== 1 || before.length !== 1) throw Error('Missing consecutive rollout evidence');
      const source = before[0]!.edge;
      const other = plans.filter(p => p !== before[0] && [p.edge.previous, p.edge.candidate].includes(source.previous));
      if (other.length > 1 || other.some(p => !p.staged)) throw Error('Additional rollout retains the predecessor');
      return runtimeRetention.parse({ ...review, before: source, ...(other.length && { earlier: other[0]!.edge }) });
    }).deferred();
  }

  /** A recorded observation is independent of every rollout and grants no execution authority. */
  stageFenceEvidence(id: string, actorId: string, scope: StageFenceRecipient & { inspectorArtifact: string },
    fresh?: LegacyStageFenceObservation): LegacyStageFenceObservation | null {
    this.assertController();
    if (!uuid(id) || !actorId || !scope.nodeId || !scope.sshFingerprint || !hash(scope.endpointSha256, 64) || !hash(scope.inspectorArtifact, 64))
      throw Error('Invalid Fleet observation ID or recipient binding');
    if (fresh && (fresh.record || fresh.nodeId !== scope.nodeId || fresh.endpointSha256 !== scope.endpointSha256 ||
        fresh.sshFingerprint !== scope.sshFingerprint || fresh.inspectorArtifact !== scope.inspectorArtifact))
      throw Error('Live observation differs from the reviewed Fleet recipient');
    const key = 'fleet:kernel:v1:stage-observation:' + id;
    const saved = fresh ? this.store.kvInsertOnceSync(key, { ...readNativeFence(fresh), ...scope, record: { id, actorId, at: now() } }) :
      this.store.kvGetSync<LegacyStageFenceObservation>(key, { strict: true });
    if (!saved) return null;
    const record = saved.record;
    if (record?.id !== id || typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) throw Error('Corrupt Fleet stage observation');
    if (record.actorId !== actorId || saved.nodeId !== scope.nodeId || saved.sshFingerprint !== scope.sshFingerprint ||
        saved.endpointSha256 !== scope.endpointSha256 || saved.inspectorArtifact !== scope.inspectorArtifact)
      throw Error('Fleet observation ID belongs to another administrator, registered endpoint or inspector');
    const observation = readNativeFence(saved);
    if (fresh && !isDeepStrictEqual(observation, readNativeFence(fresh)))
      throw Error('The first observation with this ID recorded different machine evidence');
    return { ...observation, ...scope, record: { id, actorId, at: record.at } };
  }

  private mayStillRun(id: string, writer: Writer) {
    if (writer.token === this.writer.token) return this.jobs.has(id);
    if (writer.pid === process.pid) return writer.started === performance.timeOrigin;
    const life = readProcessLifetime(writer.pid);
    if (life.state === 'dead') return false;
    const lifetime = writer.lifetime ?? writer.birth;
    return life.state === 'unknown' || !lifetime || compareProcessLifetimes(lifetime, life.identity) !== 'different';
  }

  private read(id: string): Record | null {
    if (!uuid(id)) throw Error('Invalid kernel rollout ID');
    const result = this.store.kvGetSync<Record>(recordKey(id), { strict: true });
    if (result) {
      const { rollout, observations, writer, revision } = result;
      const states = ['planning', 'planned', 'blocked', 'running', 'succeeded', 'failed', 'uncertain'];
      if (rollout?.id !== id || typeof rollout.stage !== 'boolean' || (result.requestNodes !== null && !Array.isArray(result.requestNodes)) || !hash(rollout.commit, 40) || !states.includes(rollout.state) ||
          !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(rollout.targets) || rollout.targets.length === 0 ||
          !Array.isArray(observations) || observations.length !== rollout.targets.length ||
          (result.stageEndpoints !== undefined && (!Array.isArray(result.stageEndpoints) ||
            result.stageEndpoints.length !== rollout.targets.length || result.stageEndpoints.some(pin => pin !== null && typeof pin !== 'string'))) ||
          (['planning','running','uncertain'].includes(rollout.state) && !writer) ||
          (writer !== null && (!uuid(writer?.token) || !positive(writer.pid) || !Number.isFinite(writer.started) ||
            (writer.birth !== null && typeof writer.birth !== 'string') ||
            (writer.lifetime !== undefined && writer.lifetime !== null && typeof writer.lifetime !== 'string'))) ||
          rollout.targets.some((node, i) => {
            if (!node || typeof node.nodeId !== 'string' || !['pending','ready','blocked','current','running','succeeded','failed','rolled-back','uncertain'].includes(node.state)) return true;
            const pin = observations[i];
            if (node.supersession !== undefined) {
              const proof = node.supersession;
              if (!proof || !pin || rollout.state !== 'failed' || node.state !== 'failed' || writer ||
                  !Number.isFinite(Date.parse(proof.observedAt)) ||
                  (proof.originalReason !== null && typeof proof.originalReason !== 'string')) return true;
              try { assertKernelReplacement(proof, pin.preflight, proof.commit); } catch { return true; }
            }
            if (node.state === 'pending') return pin !== null || rollout.state !== 'planning';
            if (node.state === 'blocked') return pin !== null || !['planning','blocked'].includes(rollout.state);
            return !pin || typeof pin.endpoint !== 'string' || !validObservation(pin.preflight, rollout.commit, false) ||
              !isDeepStrictEqual(node.backupOperations, pin.preflight.admission?.backups) ||
              node.previous !== pin.preflight.previous || node.candidate !== pin.preflight.candidate ||
              node.ownerId !== pin.preflight.ownerId || node.ownerPid !== pin.preflight.ownerPid;
          })) throw Error('Corrupt kernel rollout record: ' + id);
    }
    return result;
  }

  /** All records and the active set share one FULL synchronous SQLite transaction. */
  private change(id: string, update: (record: Record, index: Index) => void | boolean) {
    let updated!: Record;
    this.store.kvUpdateSync<Index>(INDEX, index => {
      const record = this.read(id);
      checkIndex(index);
      if (!record || !index) throw Error('No kernel rollout ' + id);
      updated = record;
      if (update(record, index) === false) return index;
      record.revision++;
      record.rollout.updatedAt = now();
      this.store.kvSetSync(recordKey(id), record);
      return index;
    });
    return updated;
  }

  get(id?: string): KernelRollout | null {
    const key = id === undefined ? checkIndex(this.store.kvGetSync<Index>(INDEX, { strict: true }))?.latest : id;
    if (key === undefined) return null;
    const record = this.read(key);
    if (!record && id === undefined) throw Error('The latest kernel rollout record is missing');
    if (!record) return null;
    const rollout = record.rollout;
    if (rollout.state === 'planning' && record.writer && !this.mayStillRun(id ?? rollout.id, record.writer)) {
      this.abandonPlanning(rollout);
    }
    if (rollout.state === 'running' && record.writer && !this.mayStillRun(record.rollout.id, record.writer)) {
      rollout.state = 'uncertain'; rollout.reason = 'The originating rollout worker stopped. Reconcile the recorded dispatch before updating that node.';
      for (const target of rollout.targets) if (target.state === 'running') { target.state = 'uncertain'; target.reason = rollout.reason; }
    }
    return rolloutView(record);
  }

  private abandonPlanning(rollout: KernelRollout) {
    rollout.state = 'blocked';
    rollout.reason = 'The preflight worker stopped. Repeat the plan request or create another plan to recheck every target.';
    for (const node of rollout.targets) if (node.state === 'pending') {
      node.state = 'blocked'; node.reason = 'Preflight did not finish';
    }
  }

  /** Called inside the index transaction. One preflight or activation may run
   * at a time. An interrupted handoff keeps its own recipient fenced until
   * reconciliation. Concurrent reconciliation can only shrink this snapshot. */
  private claim(index: Index, id: string, requested: string[], planning: boolean) {
    const fences = new RecipientFences();
    const retained: string[] = [];
    for (const key of holders(index)) {
      const held = this.read(key);
      if (!held?.writer) throw Error('Missing or corrupt kernel rollout holder: ' + key);
      const state = held.rollout.state;
      if (state === 'planning' && planning && !this.mayStillRun(key, held.writer)) {
        if (key !== id) {
          this.abandonPlanning(held.rollout); held.rollout.updatedAt = now(); held.revision++; held.writer = null;
          this.store.kvSetSync(recordKey(key), held);
        }
        continue;
      }
      if (state !== 'uncertain' && !(state === 'running' && !this.mayStillRun(key, held.writer)))
        throw Error('Another kernel rollout holds the controller: ' + key);
      fences.retain(held, requested);
      retained.push(key);
    }
    if (retained.length >= 128) throw Error('Reconcile a pending kernel rollout before claiming another recipient');
    index.latest = id;
    index.active = retained.length ? [...retained, id] : id;
    return fences;
  }

  async plan(commit: string, nodeIds?: string[], id: string = randomUUID(), stage = false, revalidate?: Revalidate): Promise<KernelRollout> {
    this.assertController();
    if (typeof stage !== 'boolean') throw Error('stage must be boolean');
    if (!hash(commit, 40)) throw Error('Supply the full 40-character Git commit of a staged runtime');
    if (nodeIds !== undefined && (!Array.isArray(nodeIds) || nodeIds.length === 0 || nodeIds.length > 128 ||
        nodeIds.some(nodeId => typeof nodeId !== 'string' || !nodeId || nodeId.length > 256) || new Set(nodeIds).size !== nodeIds.length))
      throw Error('Select one to 128 distinct node IDs in rollout order');
    let pending: { rollout: KernelRollout; fences: RecipientFences } | undefined;
    this.store.kvUpdateSync<Index>(INDEX, index => {
      checkIndex(index);
      const existing = this.read(id);
      if (existing) {
        if (existing.rollout.commit !== commit || existing.rollout.stage !== stage || JSON.stringify(existing.requestNodes) !== JSON.stringify(nodeIds ?? null))
          throw Error('The request ID is already bound to a different rollout');
        if (!index) throw Error('Missing kernel rollout index');
        if (existing.rollout.state !== 'planning' || this.mayStillRun(id, existing.writer!)) return index;
      }
      const nodes = this.nodes.listNodes();
      const ids = existing?.rollout.targets.map(n => n.nodeId) ?? nodeIds ??
        nodes.filter(n => !n.isLocal).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(n => n.id);
      if (!ids.length || ids.length > 128) throw Error('Select between one and 128 remote nodes');
      const next = index ?? { latest: id, active: null };
      const fences = this.claim(next, id, ids, true);
      const at = now();
      const rollout: KernelRollout = { id, commit, stage, createdAt: existing?.rollout.createdAt ?? at, updatedAt: at, state: 'planning', reason: null,
        targets: ids.map(nodeId => ({ nodeId, name: nodes.find(n => n.id === nodeId)?.name ?? nodeId, state: 'pending', reason: null,
          previous: null, candidate: null, ownerId: null, ownerPid: null, backupOperations: [] })) };
      const record: Record = { rollout, requestNodes: nodeIds ?? null, observations: ids.map(() => null), writer: this.writer, revision: (existing?.revision ?? -1) + 1 };
      if (stage && (!existing || existing.stageEndpoints)) record.stageEndpoints = existing?.stageEndpoints ?? ids.map(() => null);
      pending = { rollout, fences };
      this.store.kvSetSync(recordKey(id), record);
      return next;
    });
    if (pending) this.launch(id, () => this.qualify(pending!.rollout, pending!.fences, revalidate));
    return this.get(id)!;
  }

  private launch(id: string, job: () => Promise<void>) {
    const jobId = Symbol();
    this.jobs.set(id, jobId);
    void job().catch(this.onError).finally(() => {
      if (this.jobs.get(id) === jobId) this.jobs.delete(id);
    });
  }

  private assertRemoteOwner(owner: string) {
    if (this.controllerOwner() === owner) throw Error('This SSH target is the initiating controller. Use the supervised local backend upgrade.');
  }

  private async qualify(rollout: KernelRollout, fences: RecipientFences, revalidate?: Revalidate) {
    const fingerprints = new Set<string>(), owners = new Set<string>();
    const { id, commit } = rollout;
    for (const [i, target] of rollout.targets.entries()) {
      let pin: Record['observations'][number] = null;
      try {
        this.assertController();
        const node = this.nodes.listNodes().find(n => n.id === target.nodeId);
        if (!node) throw Error('Node is absent from the controller registry');
        if (node.isLocal) throw Error('Use local backend upgrade with its independent supervisor. The controller cannot certify its own handoff over this RPC.');
        const connection = await this.nodes.nodeToDeployTarget(target.nodeId);
        const endpoint = pinnedRolloutEndpoint(connection);
        fences.checkEndpoint(endpoint);
        if (fingerprints.has(connection.expectedHostFingerprint!)) throw Error('Another target has the same SSH host key');
        fingerprints.add(connection.expectedHostFingerprint!);
        if (rollout.stage) {
          await revalidate?.();
          this.change(id, (record, index) => {
            if (!holders(index).includes(id) || record.writer?.token !== this.writer.token || record.rollout.state !== 'planning')
              throw Error('Kernel preflight writer was fenced');
            if (!record.stageEndpoints) throw Error('Interrupted legacy staging has no recorded recipient. Review the node and create a fresh stage plan.');
            if (record.stageEndpoints[i] !== null && record.stageEndpoints[i] !== endpoint)
              throw Error('The registered staging endpoint changed after dispatch. Review the node and create a fresh stage plan.');
            record.stageEndpoints[i] = endpoint;
          });
        }
        this.assertController();
        const localOwner = this.controllerOwner();
        const observed = rollout.stage ? await this.driver.inspectManagedRollout(connection, commit, {
          stage: true, ...(localOwner && { excludeOwnerId: localOwner }),
          ...(fences.fencedOwners.size && { fencedOwners: fences.fencedOwners }),
          ...(revalidate && { beforeStage: async () => { await revalidate(); this.assertController(); } }),
        }) : await this.driver.inspectManagedRollout(connection, commit);
        if (!validObservation(observed, commit)) throw Error('Invalid runtime or owner evidence');
        this.assertRemoteOwner(observed.ownerId);
        assertRolloutOwnerAvailable(observed.ownerId, fences);
        if (owners.has(observed.ownerId)) throw Error('Another target resolves to this execution owner');
        owners.add(observed.ownerId);
        pin = { endpoint, preflight: observed };
        Object.assign(target, { previous: observed.previous, candidate: observed.candidate, ownerId: observed.ownerId, ownerPid: observed.ownerPid,
          backupOperations: structuredClone(observed.admission.backups), state: observed.previous === observed.candidate ? 'current' : 'ready' });
      } catch (error) { target.state = 'blocked'; target.reason = describeFailure(error); }
      this.change(id, (record, index) => {
        if (!holders(index).includes(id) || record.writer?.token !== this.writer.token || record.rollout.state !== 'planning')
          throw Error('Kernel preflight writer was fenced');
        record.rollout.targets[i] = target; record.observations[i] = pin;
        if (i === rollout.targets.length - 1) {
          const blocked = record.rollout.targets.some(n => n.state === 'blocked');
          record.rollout.state = blocked ? 'blocked' : 'planned';
          record.rollout.reason = blocked ? 'At least one selected target could not be qualified. No handoff is authorized.' : null;
          record.writer = null; release(index, id);
        }
      });
    }
  }

  start(id: string, revalidate?: Revalidate): KernelRollout {
    let execute = false;
    const record = this.change(id, (run, index) => {
      if (run.rollout.state === 'running' || run.rollout.state === 'succeeded') return false;
      this.assertController();
      if (run.rollout.state !== 'planned') throw Error('Only a reviewed ready plan can start. Reconcile uncertain outcomes or create a new plan.');
      if (run.observations.some(pin => !pin || !validObservation(pin.preflight, run.rollout.commit)))
        throw Error('This historical plan has no reviewed backup admission. Prepare a new plan before activation.');
      const fences = this.claim(index, id, run.rollout.targets.map(node => node.nodeId), false);
      for (const pin of run.observations) {
        fences.checkEndpoint(pin!.endpoint);
        assertRolloutOwnerAvailable(pin!.preflight.ownerId, fences);
      }
      run.writer = this.writer; run.rollout.state = 'running'; execute = true;
      return true;
    });
    if (execute) this.launch(id, () => this.execute(record, revalidate));
    return this.get(id)!;
  }

  private updateRunning(id: string, update: (run: KernelRollout) => void) {
    return this.change(id, (record, index) => {
      if (!holders(index).includes(id) || record.writer?.token !== this.writer.token || record.rollout.state !== 'running')
        throw Error('Kernel rollout writer was fenced');
      update(record.rollout);
      if (!['running','uncertain'].includes(record.rollout.state)) release(index, id);
    });
  }

  private async connection(id: string, endpoint: string) {
    const target = await this.nodes.nodeToDeployTarget(id);
    if (pinnedRolloutEndpoint(target) !== endpoint) throw Error('Node endpoint or enrolled identity changed after plan review');
    return target;
  }

  private async execute(record: Record, revalidate?: Revalidate) {
    const { id, targets } = record.rollout;
    for (const [i, node] of targets.entries()) {
      const pin = record.observations[i]!;
      const update = (state: KernelRolloutTarget['state'], reason: string | null, global?: KernelRollout['state']) =>
        this.updateRunning(id, run => {
          run.targets[i]!.state = state; run.targets[i]!.reason = reason;
          if (global) { run.state = global; run.reason = reason; }
        });
      let dispatched = false;
      try {
        const target = await this.connection(node.nodeId, pin.endpoint);
        await revalidate?.();
        this.assertController();
        this.assertRemoteOwner(pin.preflight.ownerId);
        if (node.state === 'current') {
          const current = await this.driver.reconcileManagedRollout(target, pin.preflight, { detailed: true });
          if (current !== 'candidate') throw Error('Previously current target changed after planning');
          update('succeeded', 'Already current. Reverified owner, selection and applications.');
          continue;
        }
        await this.driver.activateManagedRollout(target, pin.preflight, async () => {
          await revalidate?.();
          await this.connection(node.nodeId, pin.endpoint);
          this.assertController();
          this.assertRemoteOwner(pin.preflight.ownerId);
          update('running', null);
          dispatched = true;
        });
        update('succeeded', null);
      } catch (error) {
        const outcome = !dispatched ? 'unchanged' : error instanceof ManagedRolloutFailure ? error.outcome : 'uncertain';
        const reason = dispatched ? describeFailure(error) : 'Handoff was not dispatched. ' + describeFailure(error);
        update(outcome === 'uncertain' ? 'uncertain' : outcome === 'rolled-back' ? 'rolled-back' : 'failed', reason,
          outcome === 'uncertain' ? 'uncertain' : 'failed');
        return;
      }
    }
    this.updateRunning(id, run => { run.state = 'succeeded'; run.reason = null; });
  }

  /** Never infer that an old switch completed from an unrelated later install.
   * Record the observed successor, preserve the unconfirmed dispatch and stop
   * the batch. A separate plan is required for every subsequent change. */
  async reconcileSuperseded(id: string, commit: string, revalidate: Revalidate): Promise<KernelRollout> {
    this.assertController();
    const record = this.read(id);
    const active = holders(checkIndex(this.store.kvGetSync<Index>(INDEX, { strict: true })));
    if (!record || !active.includes(id) || record.rollout.state !== 'uncertain' || !record.writer ||
        this.mayStillRun(id, record.writer) || !hash(commit, 40) || record.rollout.commit === commit)
      throw Error('Review a different installed commit for the active uncertain rollout after its writer exits');
    const i = dispatchIndex(record.rollout);
    const { nodeId } = record.rollout.targets[i]!, pin = record.observations[i]!;
    const registered = async () => {
      this.assertRemoteOwner(pin.preflight.ownerId);
      if (!this.nodes.listNodes().some(n => n.id === nodeId && !n.isLocal))
        throw Error('The original remote recipient is unavailable');
      return this.connection(nodeId, pin.endpoint);
    };
    const proof = await this.driver.observeSupersedingRuntime(await registered(), pin.preflight, commit);
    assertKernelReplacement(proof, pin.preflight, commit);
    await registered();
    await revalidate();
    this.assertController();
    this.assertRemoteOwner(proof.ownerId);
    return rolloutView(this.change(id, (current, index) => {
      if (!holders(index).includes(id) || current.revision !== record.revision || current.rollout.state !== 'uncertain' ||
          !current.writer || this.mayStillRun(id, current.writer))
        throw Error('Rollout changed while its replacement was being observed');
      const target = current.rollout.targets[i]!;
      target.supersession = { ...proof, observedAt: now(), originalReason: target.reason };
      target.state = 'failed';
      target.reason = 'Original handoff unconfirmed. Replaced by ' + proof.commit + ' at selection ' + proof.selectionRevision + '.';
      current.rollout.state = 'failed';
      current.rollout.reason = 'Superseded. No remaining targets were started. Create a new plan.';
      current.writer = null;
      release(index, id);
    }));
  }

  async reconcile(id: string): Promise<KernelRollout> {
    this.assertController();
    const record = this.read(id);
    if (!record) throw Error('No kernel rollout ' + id);
    if (record.rollout.state !== 'uncertain' && !(record.rollout.state === 'running' && record.writer && !this.mayStillRun(record.rollout.id, record.writer)))
      throw Error('Only an uncertain rollout or one whose original writer exited can be reconciled');
    const i = dispatchIndex(record.rollout);
    let result: ManagedSelection | undefined;
    if (i !== -1) {
      const pin = record.observations[i]!;
      try {
        this.assertRemoteOwner(pin.preflight.ownerId);
        result = await this.driver.reconcileManagedRollout(await this.connection(record.rollout.targets[i]!.nodeId, pin.endpoint), pin.preflight, { detailed: true });
        if (result !== 'unchanged' && result !== 'rolled-back' && result !== 'candidate') throw Error('The node could not prove a terminal selection');
      } catch (error) {
        const reason = 'Reconciliation could not certify this node: ' + describeFailure(error);
        this.change(id, (current, index) => {
          if (!holders(index).includes(id) || current.revision !== record.revision) return false;
          current.rollout.state = 'uncertain'; current.rollout.reason = reason;
          current.rollout.targets[i]!.state = 'uncertain'; current.rollout.targets[i]!.reason = reason;
          return true;
        });
        throw new Error(reason, { cause: error });
      }
    }
    this.assertController();
    return rolloutView(this.change(id, (current, index) => {
      if (!holders(index).includes(id) || current.revision !== record.revision) throw Error('Rollout changed while its node was being observed');
      if (result) {
        const target = current.rollout.targets[i]!;
        target.state = result === 'candidate' ? 'succeeded' : result === 'rolled-back' ? 'rolled-back' : 'failed';
        target.reason = {
          candidate: 'Candidate confirmed by reconciliation',
          'rolled-back': 'Return to the previous runtime confirmed by reconciliation',
          unchanged: 'The original runtime, PID and selection revision are still in place',
        }[result];
      }
      const complete = current.rollout.targets.every(n => n.state === 'succeeded');
      current.rollout.state = complete ? 'succeeded' : 'failed';
      current.rollout.reason = complete ? 'Confirmed by reconciliation' : 'Reconciled. Create a new plan for remaining targets.';
      current.writer = null; release(index, id);
    }));
  }
}
