import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ExistingInfrastructureReview, PlacementProvisionIntent } from '../shared/dto/project.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import type { StackExecutionPlan, StackExecutionReceipt, StackExecutionScope } from '../shared/dto/stack-execution.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { validReleaseConsumer } from '../shared/release-consumer.js';
import type { StopAudience, StopPermit, StopRecipient } from '../cluster/stop-authority.js';

export interface NodeStackStopRequest extends StackExecutionScope { applications: boolean; audience?: StopAudience; keepInfrastructure?: boolean }
export interface NodeStackStopExecution extends StackExecutionScope { operationId: string; permit?: StopPermit; keepInfrastructure?: boolean }
export interface NodeStackStopReceipt extends StackExecutionScope {
  protocol: 1;
  operationId: string;
  outcome: 'stopped';
  observedAt: string;
  applications: StackExecutionReceipt | null;
  removedContainers: string[];
  keepInfrastructure?: true;
  keptContainers?: string[];
  authority?: { clusterId: string; nodeId: string; epoch: string };
}
export interface NodeStackStopPlan extends NodeStackStopRequest {
  protocol: 1;
  operationId: string;
  expiresAt: number;
  execution: StackExecutionPlan | null;
  definition: string;
  containers: Array<{ id: string; name: string }>;
}
type ProvisionedPlacement = PlacementProvisionIntent & { inventory: string };
/** Internal receiver evidence from the creation and a separate native specification review. */
type PlacementCreation = { protocol: 1; mode: 'created'; scope: StackExecutionScope;
  containers: NodeStackStopPlan['containers']; created: NodeStackStopPlan['containers'] };
type PlacementObservation = ExistingInfrastructureReview | PlacementCreation |
  { protocol: 1; mode: 'resume'; scope: StackExecutionScope; containers: NodeStackStopPlan['containers'] };
export interface StoppedReleaseEvidence {
  operationId: string; observedAt: string; release: string; manifestSha256: string;
  apps: Array<{ name: string; generation: string; artifactSha256: string }>;
}
export type NodeStackStopInventory = Omit<NodeStackStopPlan, 'expiresAt' | 'operationId'> & {
  /** Local, label-scoped inventory for a checkout with no in-memory monitor. */
  coldGateway?: true;
  provisioned?: ProvisionedPlacement;
  stoppedRelease?: StoppedReleaseEvidence;
};
interface StopRecord {
  plan: NodeStackStopPlan;
  /** Private retention pin. Never used to authorize a start or an installed rollback. */
  archiveRollback?: { id: string; manifestSha256: string };
  phase: 'prepared' | 'applying' | 'failed' | 'stopped';
  receipt?: NodeStackStopReceipt;
  provisioned?: ProvisionedPlacement;
  error?: string;
  suspended?: boolean;
}
export interface NodeStopDefinition {
  runtime: StackExecutionScope | null;
  fingerprint: string;
  /** The registered resume policy remains attached to the canonical allocation. */
  installed?: { registration: StackExecutionScope; plan: StackExecutionPlan };
}
interface StackStopPorts {
  execution: Pick<OrchestratorControl, 'inspectStackExecution' | 'stopStackExecution'> & Partial<Pick<OrchestratorControl, 'list'>>;
  /** Fails closed for unbound legacy app allocations. Never guesses ownership. */
  definition(scope: NodeStackStopRequest, cached?: boolean): Promise<NodeStopDefinition>;
  containers(scope: StackExecutionScope): Promise<Array<{ id: string; name: string }>>;
  disableResume(scope: StackExecutionScope, keepInfrastructure?: boolean): void;
  /** Runs inside the same state-store transaction that commits a verified full stop. */
  forgetInfrastructureHold(scope: StackExecutionScope): void;
  /** Snapshot old launch handles before stopping. Persist only inside the
   * verified stop transaction. Missing retention evidence cannot fail a stop. */
  captureInstallations?(plan: NodeStackStopPlan, release: NonNullable<StopRecord['archiveRollback']>):
    ((receipt: StackExecutionReceipt) => void) | undefined;
  holdInfrastructure?(scope: StackExecutionScope): Promise<void>;
  retireInfrastructure(scope: StackExecutionScope): Promise<void>;
  removeContainer(id: string): Promise<void>;
}
const RECORDS = 'lifecycle:node-stack-stops:v1';
type Records = Record<string, StopRecord>;

/** Durable node-side receipt. The controller never infers a stop from a lost connection. */
export class NodeStackStop {
  private readonly active = new Map<string, { id: string; signature: string | undefined; keepInfrastructure: boolean; promise: Promise<NodeStackStopReceipt> }>();
  private recipient?: StopRecipient;
  private preparing = 0;
  constructor(private readonly store: Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>, private readonly ports: StackStopPorts) {}
  setRecipient(recipient: StopRecipient): void { this.recipient = recipient; }
  private readonly gatewayChanges = new Set<string>();
  get busy(): boolean { return this.preparing > 0 || this.active.size > 0 || this.gatewayChanges.size > 0; }

  private records(): Records {
    const records = this.store.kvGetSync<Records>(RECORDS, { strict: true }) ?? {};
    for (const [key, record] of Object.entries(records)) {
      if (!record?.plan || record.plan.protocol !== 1 || stackExecutionKey(record.plan) !== key ||
          !['prepared', 'applying', 'failed', 'stopped'].includes(record.phase) ||
          (record.plan.keepInfrastructure !== undefined && typeof record.plan.keepInfrastructure !== 'boolean')) throw new Error('Corrupt node stack-stop journal');
    }
    return records;
  }
  private write(scope: StackExecutionScope, change: (record: StopRecord | undefined) => StopRecord): StopRecord {
    const key = stackExecutionKey(scope);
    return this.store.kvUpdateSync<Records>(RECORDS, () => {
      const records = this.records();
      records[key] = change(records[key]);
      return records;
    })[key]!;
  }
  assertMutable(scope?: StackExecutionScope): void {
    if (scope ? this.gatewayChanges.has(stackExecutionKey(scope)) : this.gatewayChanges.size)
      throw Error('A gateway transition owns the allocation');
    const records = this.records();
    const keys = scope ? [stackExecutionKey(scope)] : Object.keys(records);
    for (const key of keys) {
      const record = records[key];
      if (record?.suspended || record?.phase === 'applying' || record?.phase === 'failed' || this.active.has(key)) {
        throw new Error(`Stack '${key}' has an unconfirmed stop (${record?.plan.operationId ?? 'in progress'}); reconcile it before deployment`);
      }
    }
  }
  private async withGateway<T>(scope: StackExecutionScope, work: (key: string) => Promise<T>) {
    const key = stackExecutionKey(scope);
    this.assertMutable(scope);
    if (this.preparing) throw Error('A stop review is in progress');
    this.gatewayChanges.add(key);
    try { return await work(key); }
    finally { this.gatewayChanges.delete(key); }
  }

  /** Reserve an independent local allocation before draining earlier provisioning.
   * The caller must recheck the owner generations around the native effect. */
  withLocalGateway<T>(scope: StackExecutionScope, phase: 'running' | 'stopped', work: () => Promise<T>) {
    return this.withGateway(scope, async key => {
      const record = this.records()[key];
      if (this.recipient || (record?.phase === 'prepared' &&
          (!Number.isSafeInteger(record.plan.expiresAt) || record.plan.expiresAt >= Date.now())))
        throw Error('A local gateway requires independent ownership without a pending stop');
      const execution = await this.ports.execution.inspectStackExecution(scope);
      if (execution.phase !== phase || stackExecutionKey(execution) !== key || phase === 'running' && !execution.apps.length)
        throw Error('A local gateway requires the ' + phase + ' stack');
      return work();
    });
  }

  /** Scope an in-place reload to the exact completed application stop.
   * Re-observe the stopped owner and every retained container under the fence. */
  withStoppedGateway<T>(scope: StackExecutionScope, stop: string, id: string, inventory: string, work: () => Promise<T>) {
    return this.withGateway(scope, async key => {
      const record = this.records()[key], plan = record?.plan, result = record?.receipt;
      const apps = result?.applications;
      if (!stop || !plan || record?.phase !== 'stopped' || record.suspended || record.provisioned || !plan.keepInfrastructure ||
          !plan.applications || !plan.execution || plan.operationId !== stop || !result?.keepInfrastructure ||
          result.outcome !== 'stopped' || result.operationId !== stop || result.removedContainers.length ||
          !apps || apps.operationId !== stop || stackExecutionKey(plan.execution) !== stackExecutionKey(apps) ||
          !isDeepStrictEqual(plan.audience, this.recipient?.audience) ||
          result.authority?.nodeId !== plan.audience?.nodeId || result.authority?.clusterId !== plan.audience?.clusterId ||
          stackExecutionKey(result) !== key || stackExecutionKey(plan) !== key ||
          !plan.containers.some(c => c.id === id) || !inventory || provisionedInventory(plan.containers) !== inventory ||
          !isDeepStrictEqual(result.keptContainers, plan.containers.map(c => c.id)))
        throw Error('Gateway update requires the matching completed preservation stop');
      const now = await this.inspect({ ...scope, applications: true, keepInfrastructure: true,
        ...(this.recipient && { audience: this.recipient.audience }) }, false);
      if (now.execution?.phase !== 'stopped' || now.execution.revision !== apps.revision ||
          stackExecutionKey(now.execution) !== stackExecutionKey(apps) || now.definition !== plan.definition ||
          provisionedInventory(now.containers) !== inventory || !isDeepStrictEqual(this.records()[key], record))
        throw Error('Stopped gateway ownership changed');
      return work();
    });
  }

  completedStop(scope: StackExecutionScope): { plan: NodeStackStopPlan; receipt: NodeStackStopReceipt } {
    const record = this.records()[stackExecutionKey(scope)];
    if (record?.phase !== 'stopped' || !record.receipt?.applications || !record.receipt.authority ||
        record.suspended || record.receipt.operationId !== record.plan.operationId) {
      throw new Error('Resume requires a completed, signed stop for this application allocation');
    }
    return { plan: record.plan, receipt: record.receipt };
  }

  archiveStop(scope: StackExecutionScope) {
    const record = this.records()[stackExecutionKey(scope)];
    if (record?.phase === 'stopped' && !record.suspended && !record.error && record.archiveRollback && record.receipt)
      return { plan: record.plan, receipt: record.receipt, rollback: record.archiveRollback };
    return undefined;
  }

  /** Observe the old launches while their handles still exist. The stop
   * itself checks these exact generations. Missing evidence only defers GC. */
  private priorRelease(plan: StackExecutionPlan | null) {
    if (!plan?.apps.length || plan.phase !== 'running') return undefined;
    try {
      const rows = this.ports.execution.list?.();
      let prior: StopRecord['archiveRollback'];
      for (const { name, generation } of plan.apps) {
        const row = rows?.find(item => item.name === name), release = row?.release;
        if (!generation || row?.generation !== generation || row.status !== 'online' || release?.state !== 'confirmed' ||
            release.basis !== 'verified-launch' || release.launchId !== generation ||
            (release.consumer && !validReleaseConsumer(release.consumer, name))) return undefined;
        const selected = release.consumer ?? release;
        if (prior && (prior.id !== selected.releaseId || prior.manifestSha256 !== selected.manifestSha256)) return undefined;
        prior = { id: selected.releaseId, manifestSha256: selected.manifestSha256 };
      }
      return prior;
    } catch { return undefined; }
  }

  /** Read the old launch closures while the original full stop still owns this exact generation. */
  async inspectStoppedRelease(scope: NodeStackStopRequest, operationId: string,
    inspectInstalled: OrchestratorControl['inspectInstalledStack']): Promise<NodeStackStopInventory> {
    const snapshot = async () => {
      const current = await this.inspect(scope), record = this.records()[stackExecutionKey(scope)];
      const plan = record?.plan, receipt = record?.receipt, stopped = receipt?.applications, execution = current.execution;
      if (!operationId || record?.phase !== 'stopped' || record.suspended || plan?.operationId !== operationId ||
          !plan.execution || receipt?.protocol !== 1 || receipt.outcome !== 'stopped' || !stopped || receipt.operationId !== operationId || stopped.operationId !== operationId ||
          !plan.applications || !scope.applications || plan.keepInfrastructure || receipt.keepInfrastructure || scope.keepInfrastructure ||
          plan.definition !== current.definition || execution?.phase !== 'stopped' || execution.revision !== stopped.revision ||
          stackExecutionKey(plan.execution) !== stackExecutionKey(execution) || stackExecutionKey(stopped) !== stackExecutionKey(execution) ||
          !isDeepStrictEqual(plan.execution.apps, execution.apps) || !isDeepStrictEqual(plan.audience, current.audience) ||
          !isDeepStrictEqual([...stopped.stopped].sort(), execution.apps.map(app => app.name).sort()))
        throw Error('The original full stop and its retained application generations are required');
      return { current, execution, observedAt: receipt.observedAt };
    };
    const before = await snapshot(), installed = await inspectInstalled(before.execution, 'selected-release');
    const names = installed.apps.map(({ name, generation }) => ({ name, generation }));
    const first = installed.apps[0]?.selectedRelease;
    if (!first || typeof first.id !== 'string' || !/^[a-f0-9]{64}$/.test(first.manifestSha256) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(first.id) ||
        installed.phase !== 'stopped' || installed.revision !== before.execution.revision || stackExecutionKey(installed) !== stackExecutionKey(before.execution) ||
        !isDeepStrictEqual(names, before.execution.apps) || new Set(names.map(app => app.name)).size !== names.length ||
        installed.apps.some(app => !isDeepStrictEqual(app.selectedRelease, first) || !/^[a-f0-9]{64}$/.test(app.installed?.artifactSha256)) ||
        !isDeepStrictEqual(before, await snapshot()))
      throw Error('The original owner could not verify a single installed release for every stopped generation');
    return { ...before.current, stoppedRelease: { operationId, observedAt: before.observedAt, release: first.id,
      manifestSha256: first.manifestSha256, apps: installed.apps.map(app => ({ name: app.name, generation: app.generation,
        artifactSha256: app.installed.artifactSha256 })) } };
  }

  async preparePlacementProvision(scope: StackExecutionScope, intent: PlacementProvisionIntent): Promise<(review: PlacementObservation) => Promise<void>> {
    const key = stackExecutionKey(scope);
    const record = this.records()[key];
    const apps = record?.receipt?.applications;
    if (!intent || typeof intent.placementDigest !== 'string' || !/^[a-f0-9]{64}$/.test(intent.placementDigest) || typeof intent.stopOperationId !== 'string' ||
        record?.phase !== 'stopped' || record.suspended || !record.plan.applications || record.plan.keepInfrastructure ||
        !record.plan.execution || !apps || stackExecutionKey(record.plan.execution) !== stackExecutionKey(apps) ||
        record.plan.operationId !== intent.stopOperationId || record.receipt?.outcome !== 'stopped' || record.receipt.operationId !== intent.stopOperationId ||
        apps.operationId !== intent.stopOperationId || record.receipt.keepInfrastructure || stackExecutionKey(record.receipt) !== key ||
        !isDeepStrictEqual(record.plan.audience, this.recipient?.audience) ||
        record.receipt.authority?.nodeId !== record.plan.audience?.nodeId || record.receipt.authority?.clusterId !== record.plan.audience?.clusterId ||
        (record.provisioned && record.provisioned.placementDigest !== intent.placementDigest))
      throw Error('Placement provisioning requires the original completed full stop');
    this.assertMutable(scope);
    const observed = await this.inspect({ ...scope, applications: true, ...(this.recipient && { audience: this.recipient.audience }) });
    if (observed.execution?.phase !== 'stopped' || observed.execution.revision !== apps.revision ||
        stackExecutionKey(observed.execution) !== stackExecutionKey(apps) || observed.definition !== record.plan.definition ||
        !isDeepStrictEqual(record.provisioned, observed.provisioned) ||
        (record.provisioned && provisionedInventory(observed.containers) !== record.provisioned.inventory) ||
        this.records()[key]?.plan.operationId !== intent.stopOperationId)
      throw Error('The provisioned placement no longer matches its stopped execution and physical containers');
    this.assertMutable(scope);
    return async review => {
      if (review.mode === 'created' && observed.containers.length && !record.provisioned)
        throw Error('A new placement creation must start from the confirmed empty inventory');
      if (review.mode === 'resume' && (!record.provisioned || provisionedInventory(review.containers) !== record.provisioned.inventory))
        throw Error('Resuming initialization requires the previously confirmed placement inventory');
      await this.recordProvisioned(scope, intent, review);
    };
  }

  /** The receiver records the physical identities before acknowledging its own provisioning RPC. */
  private async recordProvisioned(scope: StackExecutionScope, intent: PlacementProvisionIntent, review: PlacementObservation): Promise<void> {
    const inventory = provisionedInventory(review.containers);
    const verified = review.mode === 'preserve' ? review.digest && /^[a-f0-9]{64}$/.test(review.digest)
      : review.mode === 'resume' || (review.mode === 'created' && provisionedInventory(review.created) === inventory);
    if (review.protocol !== 1 || !inventory || !verified || !isDeepStrictEqual(review.scope, scope))
      throw Error('Invalid placement provisioning evidence');
    const native = await this.inspect({ ...scope, applications: true, ...(this.recipient && { audience: this.recipient.audience }) });
    if (inventory !== provisionedInventory(native.containers))
      throw Error('The physical container inventory changed during placement provisioning');
    const witness = { placementDigest: intent.placementDigest, stopOperationId: intent.stopOperationId, inventory };
    this.write(scope, record => {
      const receipt = record?.receipt, apps = receipt?.applications;
      if (record?.phase !== 'stopped' || record.suspended || this.active.has(stackExecutionKey(scope)) ||
          !record.plan.applications || record.plan.keepInfrastructure || receipt?.keepInfrastructure || receipt?.outcome !== 'stopped' ||
          record.plan.operationId !== intent.stopOperationId || receipt.operationId !== intent.stopOperationId || apps?.operationId !== intent.stopOperationId ||
          !isDeepStrictEqual(record.plan.audience, native.audience) ||
          native.definition !== record.plan.definition || native.execution?.phase !== 'stopped' ||
          native.execution.revision !== apps.revision || stackExecutionKey(native.execution) !== stackExecutionKey(apps) ||
          (review.mode === 'resume' && !record.provisioned) ||
          (record.provisioned && !isDeepStrictEqual(record.provisioned, witness)))
        throw Error('The completed stop no longer owns this placement provisioning operation');
      return { ...record, provisioned: witness };
    });
  }

  /** A full stop retires only the earlier hold on this receiver's own application allocation. */
  retiredInfrastructureAfter(origin: StackExecutionScope, runtime: StackExecutionScope, heldAt: string): boolean {
    const key = stackExecutionKey(origin);
    const record = this.records()[key];
    if (this.active.has(key) || record?.phase !== 'stopped' || record.suspended) return false;
    const { plan, receipt } = record;
    const apps = receipt?.applications;
    if (!plan.applications || !plan.execution || plan.keepInfrastructure || !apps || !receipt ||
        receipt.protocol !== 1 || receipt.outcome !== 'stopped' || receipt.keepInfrastructure || receipt.keptContainers?.length ||
        receipt.operationId !== plan.operationId || apps.operationId !== plan.operationId ||
        plan.protocol !== 1 || stackExecutionKey(plan) !== key || stackExecutionKey(receipt) !== key ||
        stackExecutionKey(plan.execution) !== stackExecutionKey(runtime) ||
        stackExecutionKey(apps) !== stackExecutionKey(runtime) ||
        !Number.isSafeInteger(apps.revision) || apps.revision < plan.execution.revision ||
        receipt.authority?.nodeId !== plan.audience?.nodeId || receipt.authority?.clusterId !== plan.audience?.clusterId ||
        !(Date.parse(receipt.observedAt) > Date.parse(heldAt)) || Date.parse(receipt.observedAt) > Date.now()) return false;
    if (!Array.isArray(plan.containers) || !Array.isArray(receipt.removedContainers)) return false;
    const planned = new Set(plan.containers.map(container => container.id));
    const removed = new Set(receipt.removedContainers);
    return planned.size === plan.containers.length && removed.size === receipt.removedContainers.length &&
      planned.size === removed.size && receipt.removedContainers.every(id => planned.has(id));
  }
  async prepare(scope: NodeStackStopRequest): Promise<NodeStackStopPlan> {
    if (this.gatewayChanges.has(stackExecutionKey(scope))) throw Error('Gateway change in progress');
    this.preparing++;
    try { return await this.preparePlan(scope); }
    finally { this.preparing--; }
  }
  inspect(scope: NodeStackStopRequest, cached = true): Promise<NodeStackStopInventory> {
    return this.observe(scope, cached, false);
  }
  private async observe(scope: NodeStackStopRequest, cached: boolean, preparing: boolean): Promise<NodeStackStopInventory> {
    const key = stackExecutionKey(scope);
    if (typeof scope.applications !== 'boolean') throw new Error('Application placement must be explicit');
    if (scope.keepInfrastructure !== undefined && typeof scope.keepInfrastructure !== 'boolean') throw new Error('Invalid infrastructure retention mode');
    if (scope.audience?.clusterId !== this.recipient?.audience.clusterId || scope.audience?.nodeId !== this.recipient?.audience.nodeId) {
      throw new Error('Stack stop requires matching controller and recipient cluster enrollment');
    }
    if (this.active.has(key)) throw new Error(`Stack '${key}' is already stopping`);
    const definition = await this.ports.definition(scope, cached);
    // A second stop would advance the exact revision required to release the
    // predecessor's delegation. Recover the first operation via execute().
    if (preparing && definition.installed && definition.installed.plan.phase !== 'running')
      throw Error('Reconcile the existing installed slot stop before preparing another');
    const execution = definition.installed?.plan ??
      (definition.runtime ? await this.ports.execution.inspectStackExecution(definition.runtime) : null);
    const containers = await this.ports.containers(scope);
    if (this.active.has(key)) throw new Error(`Stack '${key}' changed while preparing its stop`);
    const record = this.records()[key];
    return { protocol: 1, project: scope.project, stack: scope.stack,
      applications: scope.applications,
      ...(record?.phase === 'stopped' && record.provisioned && { provisioned: record.provisioned }),
      ...(scope.keepInfrastructure && { keepInfrastructure: true }),
      definition: definition.fingerprint, execution, containers,
      ...(this.recipient && { audience: { ...this.recipient.audience } }) };
  }
  private async preparePlan(scope: NodeStackStopRequest): Promise<NodeStackStopPlan> {
    const inventory = await this.observe(scope, false, true);
    if (this.active.has(stackExecutionKey(scope))) throw new Error('Stack changed while preparing its stop');
    const { provisioned: _previousProvision, ...observation } = inventory;
    const plan = { ...observation, operationId: randomUUID(), expiresAt: Date.now() + 10 * 60_000 };
    return this.write(scope, prior => {
      // Repeated preflights cannot invalidate a still-usable signed challenge.
      if (plan.audience && prior?.phase === 'prepared' && prior.plan.expiresAt > Date.now() &&
          prior.plan.definition === plan.definition && prior.plan.applications === plan.applications &&
          (prior.plan.keepInfrastructure === true) === (plan.keepInfrastructure === true) &&
          prior.plan.audience?.clusterId === plan.audience.clusterId && prior.plan.audience.nodeId === plan.audience.nodeId &&
          stackDefinitionFingerprint([prior.plan.execution, prior.plan.containers]) === stackDefinitionFingerprint([plan.execution, plan.containers])) return prior;
      return { plan, phase: 'prepared', suspended: !!prior && (prior.suspended === true || prior.phase === 'applying' || prior.phase === 'failed') };
    }).plan;
  }
  execute(scope: NodeStackStopExecution): Promise<NodeStackStopReceipt> {
    if (this.gatewayChanges.has(stackExecutionKey(scope))) return Promise.reject(Error('Gateway change in progress'));
    const key = stackExecutionKey(scope);
    if (scope.keepInfrastructure !== undefined && typeof scope.keepInfrastructure !== 'boolean') throw new Error('Invalid infrastructure retention mode');
    const active = this.active.get(key);
    if (active) {
      if (active.id !== scope.operationId || active.signature !== scope.permit?.signature ||
          active.keepInfrastructure !== (scope.keepInfrastructure === true)) throw new Error(`Stack '${key}' already has another stop in progress`);
      return active.promise;
    }
    const promise = this.executeNow(scope).finally(() => this.active.delete(key));
    this.active.set(key, { id: scope.operationId, signature: scope.permit?.signature, keepInfrastructure: scope.keepInfrastructure === true, promise });
    return promise;
  }
  private async executeNow(scope: NodeStackStopExecution): Promise<NodeStackStopReceipt> {
    const key = stackExecutionKey(scope);
    const record = this.records()[key];
    if (!record || record.plan.operationId !== scope.operationId) throw new Error('Stop plan is missing or superseded; prepare again');
    const { plan } = record;
    if ((scope.keepInfrastructure === true) !== (plan.keepInfrastructure === true)) throw new Error('Infrastructure retention mode changed; prepare a new stop');
    if (Boolean(this.recipient) !== Boolean(plan.audience) || Boolean(this.recipient) !== Boolean(scope.permit)) {
      throw new Error('Stack stop authority changed; prepare a new plan for the enrolled node');
    }
    const admit = () => this.recipient?.admit(plan, scope.permit);
    const definition = await this.ports.definition(plan);
    if (definition.fingerprint !== plan.definition ||
        (definition.installed && (!plan.execution || stackExecutionKey(plan.execution) !== stackExecutionKey(definition.installed.plan) ||
          !isDeepStrictEqual(plan.execution.apps, definition.installed.plan.apps) ||
          (record.phase === 'prepared' && !isDeepStrictEqual(plan.execution, definition.installed.plan)))))
      throw new Error('Node allocation changed; prepare a new stop');
    const registration = definition.installed?.registration ?? definition.runtime;
    if (record.phase === 'stopped' && record.receipt) {
      await admit();
      if ((record.receipt.keepInfrastructure === true) !== (plan.keepInfrastructure === true)) throw new Error('Stop receipt infrastructure mode differs from its plan');
      await this.verifyStopped(record.receipt);
      return record.receipt;
    }
    if (record.phase === 'prepared' && Date.now() > plan.expiresAt) throw new Error('Stop plan expired; prepare again');
    await admit();
    this.write(scope, current => {
      if (current?.plan.operationId !== plan.operationId) throw new Error('Stop plan was superseded');
      return { plan, phase: 'applying' };
    });
    try {
      // Never stop the apps before discovering that the reviewed container inventory was replaced.
      const planned = new Set(plan.containers.map(container => container.id));
      const checkInventory = async () => {
        const containers = await this.ports.containers(plan);
        if (containers.some(container => !planned.has(container.id)) ||
            (plan.keepInfrastructure && (containers.length !== planned.size ||
              containers.some(container => !plan.containers.some(expected => expected.id === container.id && expected.name === container.name))))) {
          throw new Error('Container ownership changed during stop; inspect and prepare again');
        }
        return containers;
      };
      await checkInventory();
      await admit();
      if (registration) this.ports.disableResume(registration, plan.keepInfrastructure);
      if (plan.keepInfrastructure) { await this.ports.holdInfrastructure?.(plan); await checkInventory(); }
      const archiveRollback = record.phase === 'prepared' && !plan.audience && this.priorRelease(plan.execution);
      let remember: ((receipt: StackExecutionReceipt) => void) | undefined;
      if (archiveRollback) {
        try { remember = this.ports.captureInstallations?.(plan, archiveRollback); }
        catch { /* Never infer a directory from an incomplete observation. */ }
      }
      const applications = plan.execution
        ? await this.ports.execution.stopStackExecution({ operationId: plan.operationId, plan: plan.execution }) : null;
      // Drain existing reconciliation and remove the desired state before
      // deleting containers. Other stacks keep their monitors and resources.
      await admit();
      if (!plan.keepInfrastructure) await this.ports.retireInfrastructure(plan);
      const current = await checkInventory();
      await admit();
      const outcomes = await Promise.allSettled(plan.keepInfrastructure ? [] : current.map(container => this.ports.removeContainer(container.id)));
      const failures = outcomes.flatMap((outcome, index) => outcome.status === 'rejected'
        ? [`${current[index]!.name}: ${String(outcome.reason)}`] : []);
      const receipt: NodeStackStopReceipt = { protocol: 1, project: scope.project, stack: scope.stack,
        operationId: plan.operationId, outcome: 'stopped', observedAt: new Date().toISOString(), applications,
        removedContainers: plan.keepInfrastructure ? [] : plan.containers.map(container => container.id),
        ...(plan.keepInfrastructure && { keepInfrastructure: true, keptContainers: plan.containers.map(container => container.id) }),
        ...(plan.audience && scope.permit && { authority: { ...plan.audience, epoch: scope.permit.epoch } }) };
      // Docker can lose a removal acknowledgement after the container has disappeared.
      try {
        await this.verifyStopped(receipt);
      } catch (cause) {
        if (!failures.length) throw cause;
        throw new Error(`Container stop incomplete: ${failures.join('; ')}. Final observation: ${String(cause)}`, { cause });
      }
      this.write(scope, currentRecord => {
        if (currentRecord?.plan.operationId !== plan.operationId) throw new Error('Stop authority changed');
        if (!plan.keepInfrastructure && registration) this.ports.forgetInfrastructureHold(registration);
        if (applications && remember) {
          try { remember(applications); } catch { /* No binding means no installation retirement. */ }
        }
        return { plan, phase: 'stopped', receipt, ...(archiveRollback && { archiveRollback }) };
      });
      return receipt;
    } catch (error) {
      this.write(scope, current => {
        if (current?.plan.operationId !== plan.operationId) throw new Error('Stop authority changed', { cause: error });
        return { plan, phase: 'failed', error: String(error) };
      });
      throw error;
    }
  }
  private async verifyStopped(receipt: NodeStackStopReceipt): Promise<void> {
    if (receipt.applications) {
      const state = await this.ports.execution.inspectStackExecution(receipt.applications);
      if (state.revision !== receipt.applications.revision || state.phase !== 'stopped') {
        throw new Error('The application allocation changed after its stop receipt');
      }
    }
    const containers = await this.ports.containers(receipt);
    if (receipt.keepInfrastructure) {
      if (receipt.removedContainers.length || !Array.isArray(receipt.keptContainers) ||
          receipt.keptContainers.length !== new Set(receipt.keptContainers).size ||
          containers.length !== receipt.keptContainers.length || containers.some(container => !receipt.keptContainers!.includes(container.id))) {
        throw new Error('Retained stack infrastructure changed; application stop receipt requires reconciliation');
      }
    } else if (containers.length) throw new Error('Stack containers are still present; stop is not confirmed');
  }
}

export function stackDefinitionFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Identifies an entire scoped inventory, independent of Docker's enumeration order. */
export function provisionedInventory(containers: readonly { id: string; name: string }[]): string | null {
  const ids = new Set<string>(), names = new Set<string>();
  if (!Array.isArray(containers) || !containers.length) return null;
  for (const { id, name } of containers) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof name !== 'string' || !name || ids.has(id) || names.has(name)) return null;
    ids.add(id); names.add(name);
  }
  return stackDefinitionFingerprint([...containers].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, name }) => [id, name]));
}
