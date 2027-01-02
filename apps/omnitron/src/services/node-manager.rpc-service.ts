/**
 * NodeManager RPC Service — Netron endpoints for node management
 *
 * Only available on master omnitron. Slave cannot manage nodes.
 *
 * The health-monitor worker is an OPTIMISATION, not a dependency. Every
 * endpoint that prefers it degrades to the daemon's own checks when the call
 * fails. The guards used to test `this.healthWorkerProxy` for null — which is
 * only ever true before the worker is wired and after the daemon begins
 * shutting down — so a worker that CRASHED left a proxy that looked present
 * and answered every call with
 * `TitanError: Service with id HealthMonitor@1.0.0 not found`. The console's
 * Refresh and Check buttons returned that error verbatim, and the fleet view
 * went on rendering a status frozen at the worker's last report as though it
 * were current.
 *
 * A crash is now the daemon's to notice: the worker's `onExit` drops the
 * proxy and schedules a respawn, which wires a new one. What a failed CALL
 * costs is that call, and no more — see `callWorker`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import { ADMIN_ROLES, VIEWER_ROLES, OPERATOR_ROLES, CONTROL_PLANE_READ_ROLES } from '../shared/roles.js';
import { Errors } from '@omnitron-dev/titan/errors';
import type {
  NodeManagerService,
  AddNodeInput,
  UpdateNodeInput,
  INodeWithStatus,
  INodeStatus,
  SshKeyInfo,
} from './node-manager.service.js';
import { describeError } from '../shared/describe-error.js';
import { daemonReadFailure } from '../shared/daemon-read-failure.js';
import { daemonPrincipal } from './daemon-principal.js';
import { isSshHostFingerprint } from './node-host-key.js';
import type { KernelRolloutService } from './kernel-rollout.service.js';
import { fleetTransitionSucceeded, type FleetDeliveryRequest, type FleetReceiverRequest, type FleetReceiverReceipt,
  type FleetTransitionRequest, type FleetTransitionReceipt, type KernelRollout } from '../shared/dto/nodes.js';
import type { FleetStaticAssetRequest, FleetStaticAssetReceipt } from '../shared/dto/static-assets.js';
import type { AuthService } from './auth.service.js';
import type { NodeCheckConfig } from './remote-ops.service.js';
import type { FleetHistoryConfig, IMeshNodeStatus, INodeIndicators, INodeSyncStatus, INodeRelayStats, INodeClusterState, INodeDaemonAnswer,
  INodeUpgradePlan, INodeRolloutStart } from '../shared/dto/nodes.js';
import type { CapacitySnapshot, DiskSnapshot, SystemSnapshot } from '../shared/dto/system-info.js';
import type { HostInspection } from '../shared/dto/host-inspection.js';
import type { DaemonStatusDto, AggregatedHealthDto, AggregatedMetricsDto } from '../config/types.js';
import type { ISyncStatus } from '../shared/dto/project.js';
import type { SyncService } from './sync.service.js';
import { checkTicket, type DrillSource } from './alert-drill.js';
import type { AlertDrillStart, AlertDrillTicket, AlertDrillEvidence } from '../shared/dto/alerts.js';
import type { ReconciliationPage } from './replication-reconciliation.js';
import type { INodeReconciliationRequest, INodeReconciliationResult } from '../shared/dto/nodes.js';
import type { INodeHealthSummary } from '../workers/types.js';
import type { NodeHealthRepository, HealthCheckRow, UptimeBucket } from './node-health.repository.js';

/** Interface for the health worker proxy methods we call */
interface IHealthWorkerProxy {
  triggerCheck(nodeId?: string): Promise<INodeHealthSummary[]>;
  getStatusSummaries(): Promise<INodeHealthSummary[]>;
}

import type { IOmnitronNodesService } from '../shared/dto/services.js';

/**
 * Caps on what one call may ask the database for.
 *
 * `limit` and `bucketCount` arrived from the caller and went straight into
 * the query. A page size is not a suggestion the client makes — it is the
 * cost of the request, and the server is the only side that knows what it can
 * afford. The console asks for 200 buckets; these numbers are above what any
 * caller in the tree needs and below what would hurt.
 */
const MAX_HISTORY_LIMIT = 500;
const MAX_UPTIME_BUCKETS = 400;

/** Clamp an untrusted count to `[1, max]`, falling back for NaN/absent. */
function boundedCount(value: number | undefined, fallback: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

@Service({ name: 'OmnitronNodes' })
export class NodeManagerRpcService implements IOmnitronNodesService {
  private healthWorkerProxy: IHealthWorkerProxy | null = null;
  private healthRepo: NodeHealthRepository | null = null;

  private remoteDeployer: import('./remote-deployer.service.js').RemoteDeployer | null = null;

  private kernelRollouts?: KernelRolloutService;

  private upgrades: import('./node-upgrade.service.js').NodeUpgradeService | null = null;

  private slaveConnector: import('../cluster/slave-connector.js').SlaveConnector | null = null;

  private titanHealth: { check(): Promise<{ status: string; indicators: Record<string, unknown> }> } | null = null;

  private syncService: (Pick<SyncService, 'getStatus'> & Partial<Pick<SyncService, 'verifyAlertDrill' | 'reconcileMetrics' | 'getReconciliationSummaries' | 'getHistoryCoverage'>>) | null = null;

  private telemetryRelay: { getRelayStats(): Promise<NonNullable<INodeRelayStats['relay']>> } | null = null;

  private clusterReader: Pick<import('../cluster/cluster.rpc-service.js').ClusterRpcService, 'getClusterState'> | null = null;

  private localDaemon: Pick<import('../daemon/daemon.rpc-service.js').DaemonRpcService, 'status' | 'getHealth' | 'getMetrics'> | null = null;

  constructor(
    private readonly nodeManager: NodeManagerService,
    /** The audit trail, when this daemon has one — see `ProjectRpcService`. */
    private readonly audit?: import('./audit.service.js').AuditService | undefined,
    private readonly hostSnapshot?: () => Promise<SystemSnapshot>,
    private readonly auth?: Pick<AuthService, 'validateSession'>,
    private readonly hostDisks?: () => Promise<DiskSnapshot>,
  ) {}

  /** Set the health worker proxy after the worker is spawned */
  setHealthWorkerProxy(proxy: IHealthWorkerProxy | null): void {
    this.healthWorkerProxy = proxy;
  }

  /** Whether fleet checks are currently being served by the worker. */
  hasHealthWorker(): boolean {
    return this.healthWorkerProxy !== null;
  }

  /** Set the PG repository for direct history reads */
  setHealthRepository(repo: NodeHealthRepository | null): void {
    this.healthRepo = repo;
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  listNodes(): INodeWithStatus[] {
    return this.nodeManager.listNodes();
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  getNode(data: { id: string }): INodeWithStatus | null {
    return this.nodeManager.getNode(data.id);
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async addNode(data: AddNodeInput): ReturnType<NodeManagerService['addNode']> {
    const node = await this.nodeManager.addNode(data);
    // Identifiers, not the input: `data` carries `sshPassword` on this path.
    await this.audit?.record({
      action: 'node.add',
      resourceType: 'node',
      resourceId: node.id,
      details: { name: node.name, host: node.host, daemonPort: node.daemonPort, sshAuthMethod: node.sshAuthMethod },
    });
    return node;
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async updateNode(data: { id: string } & UpdateNodeInput): ReturnType<NodeManagerService['updateNode']> {
    const { id, ...input } = data;
    const node = await this.nodeManager.updateNode(id, input);
    // WHICH fields were touched, never their values — `sshPassword` and
    // `sshPassphrase` arrive through here.
    await this.audit?.record({
      action: 'node.update',
      resourceType: 'node',
      resourceId: id,
      details: { name: node.name, fields: Object.keys(input).sort().join(',') },
    });
    return node;
  }

  /**
   * Remove a node, and everything keyed to it.
   *
   * The check history goes too. It is keyed by an id that will never be
   * issued again, nothing can read it back, and the retention sweep only
   * looks at age — so a fleet that churns nodes accumulates rows no query
   * will ever name. Deletion that stops at the registry row is deletion of
   * the part you can see.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async removeNode(data: { id: string }): Promise<void> {
    const before = this.nodeManager.getNode(data.id);
    await this.nodeManager.removeNode(data.id);
    await this.audit?.record({
      action: 'node.remove',
      resourceType: 'node',
      resourceId: data.id,
      details: { name: before?.name ?? null, host: before?.host ?? null },
    });
    if (!this.healthRepo) return;
    try {
      await this.healthRepo.deleteHistory(data.id);
    } catch (err) {
      // The node IS gone; failing the call now would invite a retry that
      // cannot succeed. Say so instead.
      this.nodeManager.reportProblem('deleteHistory', err as Error);
    }
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async checkNodeStatus(data: { id: string }): Promise<INodeStatus> {
    this.assertRegistered(data.id);
    // Delegate to worker if available — returns fresh result directly
    const summaries = await this.callWorker((w) => w.triggerCheck(data.id), 'triggerCheck');
    const summary = summaries?.find((s) => s.nodeId === data.id);
    if (summary?.lastCheck) {
      const status = summaryToNodeStatus(summary);
      this.nodeManager.updateStatusCacheFromWorker([summary]);
      return status;
    }
    return this.nodeManager.checkNodeStatus(data.id);
  }

  /**
   * Check every node, returning each one's STATUS.
   *
   * Two methods run the same round. This one answers `INodeStatus[]` — the
   * three reachability layers with their errors — and `triggerNodeCheck({})`
   * answers `INodeHealthSummary[]`, which adds `consecutiveFailures` and
   * `lastSeenOnline` and drops the per-layer detail. Neither is redundant and
   * neither had a production caller: the console now uses both, one for the
   * diagnosis panel and one for "has it been down since Tuesday or did it
   * blink once".
   *
   * Which to call is decided by which of those two answers you need, and
   * saying so here is cheaper than the next reader discovering the difference
   * after choosing the wrong one.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async checkAllNodes(): Promise<INodeStatus[]> {
    const summaries = await this.callWorker((w) => w.triggerCheck(), 'triggerCheck');
    if (summaries) {
      this.nodeManager.updateStatusCacheFromWorker(summaries);
      // The FILTERED list decides, not the raw one. A worker that answered
      // with summaries none of which carries a `lastCheck` — one that has
      // been spawned but not yet told which nodes exist, say — passed the
      // `length > 0` test and then returned an empty array, and an empty
      // array on the page whose subject is the fleet reads as "you have no
      // nodes". Whatever empties it, the daemon can still answer.
      const checked = this.registeredOnly(summaries).filter((s) => s.lastCheck).map(summaryToNodeStatus);
      if (checked.length > 0) return checked;
    }
    return this.nodeManager.checkAllNodes();
  }

  /** Read check history from PG directly (not via worker) */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getCheckHistory(data: { nodeId: string; limit?: number }): Promise<HealthCheckRow[]> {
    if (!this.healthRepo) return [];
    return this.healthRepo.getHistory(data.nodeId, boundedCount(data.limit, 50, MAX_HISTORY_LIMIT));
  }

  /**
   * Uptime bar data from PG — aggregated into fixed-interval buckets.
   * Each bucket has ping/omnitron uptime as 0.0–1.0 percentage.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getUptimeBar(data: { nodeId: string; bucketCount?: number; intervalMs?: number }): Promise<UptimeBucket[]> {
    if (!this.healthRepo) return [];
    return this.healthRepo.getUptimeBar(
      data.nodeId,
      boundedCount(data.bucketCount, 60, MAX_UPTIME_BUCKETS),
      data.intervalMs ?? 300_000,
    );
  }

  /**
   * Every node's aggregated health.
   *
   * From the daemon's own summaries when the worker cannot answer, like
   * every other endpoint here. It answered `[]` — measured 2026-09-23: 3
   * entries, then 0 the moment one unrelated call detached the worker — and
   * an empty list on the page whose subject is the fleet reads as «no
   * nodes», while the daemon held a summary for each of them.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeHealthSummaries(): Promise<INodeHealthSummary[]> {
    return this.registeredOnly(
      (await this.callWorker((w) => w.getStatusSummaries(), 'getStatusSummaries')) ??
        this.nodeManager.getHealthSummaries(),
    );
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async triggerNodeCheck(data: { nodeId?: string }): Promise<INodeHealthSummary[]> {
    if (data.nodeId) this.assertRegistered(data.nodeId);
    const fromWorker = await this.callWorker((w) => w.triggerCheck(data.nodeId), 'triggerCheck');
    const summaries = fromWorker ? this.registeredOnly(fromWorker) : null;
    if (summaries && summaries.length > 0) {
      this.nodeManager.updateStatusCacheFromWorker(summaries);
      return summaries;
    }
    // No worker: run the checks here so the caller gets an answer rather than
    // an empty array that reads as "the fleet is empty".
    if (data.nodeId) {
      await this.nodeManager.checkNodeStatus(data.nodeId);
    } else {
      await this.nodeManager.checkAllNodes();
    }
    return this.nodeManager.getHealthSummaries(data.nodeId);
  }

  /** The caller can name a Fleet registration and release pins, never a host, key or physical source. */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async publishStaticAssets(data: FleetStaticAssetRequest): Promise<FleetStaticAssetReceipt> {
    const { assetRequest, publishFleetAssets } = await import('./fleet-static-assets.js');
    const request = assetRequest(data);
    let receipt: FleetStaticAssetReceipt | undefined;
    try {
      receipt = await publishFleetAssets(request, id => this.nodeManager.nodeToDeployTarget(id), this.deployer());
      return receipt;
    } finally {
      await this.audit?.record({
        action: 'node.assets.publish', resourceType: 'node', resourceId: request.nodeId,
        outcome: receipt ? 'ok' : 'failed',
        details: {
          owner: request.owner,
          sources: request.sources.map(({ files: _files, ...pins }) => pins),
          confirmed: !!receipt,
          ...(receipt && { manifestSha256: receipt.manifestSha256, files: receipt.files, added: receipt.added, reused: receipt.reused }),
        },
      });
    }
  }

  /**
   * Install a bundle on a node, beside what it is running.
   *
   * On the daemon rather than in the CLI because the node's credentials are
   * in the daemon's vault. `nodeToDeployTarget` resolves them here and they
   * go no further; the caller passes an id and gets back whether it worked.
   *
   * OPERATOR, not VIEWER: this writes several hundred megabytes to a remote
   * machine.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async installBundleOnNode(data: { nodeId: string; archivePath: string; version: string }): Promise<boolean> {
    let installed = false;
    let failure: unknown;
    try {
      const target = await this.nodeManager.nodeToDeployTarget(data.nodeId);
      installed = await this.deployer().underLease(target, `fleet upgrade: install ${data.version}`, () =>
        this.deployer().installBundle(target, data.archivePath, data.version),
      );
      return installed;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.audit?.record({
        action: 'node.bundle.install',
        resourceType: 'node',
        resourceId: data.nodeId,
        outcome: installed ? 'ok' : 'failed',
        error: failure,
        details: { version: data.version, installed },
      });
    }
  }

  /**
   * Make an installed version current, and restart the node into it.
   *
   * Separate from the install for the reason the versioned layout exists:
   * this is the only step that changes what the node serves.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async activateBundleOnNode(data: { nodeId: string; version: string; keepVersions?: number }): Promise<boolean> {
    let activated = false;
    let failure: unknown;
    try {
      const target = await this.nodeManager.nodeToDeployTarget(data.nodeId);
      activated = await this.deployer().underLease(target, `fleet upgrade: activate ${data.version}`, () =>
        this.deployer().activateBundleHeld(target, data.version, '/opt/omnitron', data.keepVersions ?? 3),
      );
      return activated;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // Record the unconfirmed outcome even if a gateway rejected the final check.
      await this.audit?.record({
        action: 'node.bundle.activate',
        resourceType: 'node',
        resourceId: data.nodeId,
        outcome: activated ? 'ok' : 'failed',
        error: failure,
        details: { version: data.version, activated, keepVersions: data.keepVersions ?? 3 },
      });
    }
  }

  /** Recovery reaches the node by SSH even when its daemon cannot answer. */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async recoverBundleOnNode(data: { nodeId: string; receiptId: string }): Promise<boolean> {
    const node = this.nodeManager.getNode(data.nodeId);
    if (!node || node.isLocal) throw new Error('Recovery requires a registered remote node');
    const target = await this.nodeManager.nodeToDeployTarget(data.nodeId);
    let recovered = false;
    try {
      recovered = await this.deployer().recoverBundleUpgrade(target, data.receiptId);
      return recovered;
    } finally {
      await this.audit?.record({
        action: 'node.bundle.recover', resourceType: 'node', resourceId: data.nodeId,
        details: { receiptId: data.receiptId, recovered },
      });
    }
  }

  /**
   * Upgrade a node's omnitron to the one this daemon is built from.
   *
   * `fleet upgrade` does the same thing from a terminal, and the console
   * could not do it at all: the two methods above take an archive path on
   * THIS filesystem, and only the CLI knew how to produce one. The service
   * behind this builds it, then calls exactly those two.
   *
   * Started and polled, not awaited: a build is minutes, and an RPC that
   * takes minutes is one that times out somewhere in the middle.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async upgradeNode(data: { nodeId: string }): Promise<{ started: boolean; reason?: string }> {
    if (!this.upgrades) {
      return { started: false, reason: 'Node upgrades are not configured on this daemon.' };
    }
    const outcome = await this.upgrades.start(data.nodeId);
    await this.audit?.record({
      action: outcome.started ? 'node.upgrade.start' : 'node.upgrade.refused',
      resourceType: 'node',
      resourceId: data.nodeId,
      ...(outcome.reason ? { details: { reason: outcome.reason } } : {}),
    });
    return outcome;
  }

  /** Where each node's upgrade got to. Newest state per node. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getUpgradeProgress(): Promise<import('./node-upgrade.service.js').NodeUpgradeProgress[]> {
    return this.upgrades?.listProgress() ?? [];
  }

  // ---------------------------------------------------------------------------
  // Fleet rollout — declared before it is built, so the console can be written
  // against the real contract instead of an untyped `invoke`. Each refuses
  // out loud: a stub that answered with an empty plan would be read as «this
  // fleet needs no upgrades», which is the worst available lie here.
  // ---------------------------------------------------------------------------

  /**
   * What a rollout would do to each node, before anything ships.
   *
   * A read, not an action — `CONTROL_PLANE_READ_ROLES` rather than
   * `OPERATOR_ROLES` — so an operator without deploy rights can still see
   * what the fleet is running and what it would take to move it.
   */
  @Public({ auth: { roles: CONTROL_PLANE_READ_ROLES } })
  async planUpgrade(data?: { nodeIds?: string[]; build?: boolean }): Promise<INodeUpgradePlan> {
    if (!this.upgrades) {
      return {
        targetVersion: null,
        compared: false,
        rows: [],
        refusal: 'Node upgrades are not configured on this daemon.',
      };
    }

    const plan = await this.upgrades.plan(data?.nodeIds, { build: data?.build === true });
    return {
      targetVersion: plan.compared ? plan.targetVersion : null,
      compared: plan.compared,
      refusal: plan.refusal ?? null,
      rows: plan.steps.map((step) => ({
        nodeId: step.node.nodeId,
        label: step.node.name,
        // `null`, not `''`: an entry with no usable address is a different
        // thing from one whose machine could not be reached, and an empty
        // string in a column of addresses reads as the former being the
        // latter.
        host: step.node.address ?? null,
        currentVersion: step.node.currentVersion,
        targetVersion: plan.compared ? plan.targetVersion : null,
        action: step.decision.action,
        // An `upgrade` row has no reason to give: it is doing what was
        // asked. `skip` and `refuse` carry theirs verbatim — they are
        // written for an operator to read, and shortening them here would
        // undo that.
        // An `upgrade` row normally owes no explanation — it is doing what
        // was asked. But in an unbuilt plan it owes one: without a target
        // version nothing was compared, so «upgrade» means «not ruled out»
        // rather than «out of date», and twelve such rows must not read as
        // twelve nodes needing work.
        because:
          step.decision.action !== 'upgrade'
            ? step.decision.because
            : plan.compared
              ? ''
              : 'not compared — no bundle has been built',
      })),
    };
  }

  /** Queue a rollout across several nodes. Returns once queued, not once done. */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async upgradeNodes(data: { nodeIds: string[]; concurrency?: number }): Promise<INodeRolloutStart> {
    // An empty selection is refused before anything else: answering it with
    // `{ accepted: [], refused: [] }` would read as «queued nothing, nothing wrong».
    if (!Array.isArray(data?.nodeIds) || data.nodeIds.length === 0) {
      throw Errors.badRequest('A rollout needs at least one node');
    }
    if (!this.upgrades) {
      return {
        accepted: [],
        refused: data.nodeIds.map((nodeId) => ({ nodeId, because: 'Node upgrades are not configured on this daemon.' })),
      };
    }
    const outcome = this.upgrades.rollout(data.nodeIds, data.concurrency ?? 1);
    await this.audit?.record({
      action: 'node.rollout',
      resourceType: 'node',
      resourceId: null,
      details: {
        accepted: outcome.accepted.join(',') || '(none)',
        refused: outcome.refused.map((r) => r.nodeId).join(',') || '(none)',
        concurrency: data.concurrency ?? 1,
      },
    });
    return outcome;
  }

  /** Drop a node from a running rollout, if it has not started installing. */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async cancelUpgrade(data: { nodeId: string }): Promise<{ stopped: boolean; because: string }> {
    if (!this.upgrades) return { stopped: false, because: 'Node upgrades are not configured on this daemon.' };
    const outcome = this.upgrades.cancel(data.nodeId);
    if (outcome.stopped) {
      await this.audit?.record({ action: 'node.upgrade.cancel', resourceType: 'node', resourceId: data.nodeId });
    }
    return outcome;
  }

  /** Wired by the daemon at startup, on a master. */
  setKernelRolloutService(service: KernelRolloutService): void {
    this.kernelRollouts = service;
  }

  private kernel(): KernelRolloutService {
    if (!this.kernelRollouts) throw new Error('Managed kernel rollout service is unavailable');
    return this.kernelRollouts;
  }

  private async revalidateKernelPrincipal() {
    if (!this.auth) throw new Error('Kernel rollout requires session verification');
    return daemonPrincipal(this.auth, 'admin');
  }

  private async authorizeKernel(action: string, id: string) {
    await this.revalidateKernelPrincipal();
    if (!this.audit) throw new Error('Kernel rollout requires a durable audit trail');
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid kernel rollout ID');
    await this.audit.record({ action: 'node.kernel.' + action, resourceType: 'kernel-rollout', resourceId: id }, true);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async listKernelBuilds(): Promise<import('../shared/dto/kernel-catalog.js').KernelCatalogEntry[]> {
    await this.revalidateKernelPrincipal();
    const { listKernelBuilds } = await import('./kernel-catalog.js');
    return listKernelBuilds();
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async getInitialNodeInstall(data: { nodeId: string }) {
    const recipient = await this.getSystemDeliveryRecipient(data);
    return this.kernel().initial.status(recipient);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async extendInitialReceiver(data: import('../shared/dto/initial-node.js').InitialReceiverRequest) {
    const { extendInitialReceiver, initialReceiverRequest } = await import('./initial-receiver.js');
    const q = initialReceiverRequest.parse(data);
    const { confirm, resolve } = await this.systemDeliveryAuthority('system-receiver');
    const queue = await this.platformUpdates();
    return extendInitialReceiver(q, this.kernel().initial, {
      confirm, resolve,
      authorizeReceiver: (site, plan) => queue.authorizeReceiver(site, plan),
      audit: async phase => {
        await this.audit!.record({ action: 'node.initial-receiver.' + q.operation, resourceType: 'system-receiver',
          resourceId: q.requestId, outcome: phase === 'unconfirmed' ? 'failed' : 'ok',
          details: { phase, nodeId: q.nodeId, previousArtifact: q.previousArtifact, receiverArtifact: q.receiverArtifact,
            previousCommit: q.previousCommit, targetCommit: q.targetCommit } }, true);
      },
    }, this.deployer());
  }

  private async platformUpdates() {
    const { OMNITRON_HOME } = await import('../config/defaults.js');
    const { platformJournal } = await import('./platform-update.js');
    const { readPrivateRecord: read, writePrivateRecord: write } = await import('../daemon/execution-journal.js');
    return platformJournal(OMNITRON_HOME, { read, write });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async getPlatformUpdate(data: { nodeId: string }) {
    const target = await this.getSystemDeliveryRecipient(data);
    return (await this.platformUpdates()).get(target);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async startPlatformUpdate(data: { nodeId: string; id: string; review: string }) {
    const authority = await this.systemDeliveryAuthority('system-transition');
    const target = await authority.confirm(data.nodeId);
    return (await this.platformUpdates()).start(target, data, async () => {
      await this.audit!.record({ action: 'node.platform.request', resourceType: 'system-transition',
        resourceId: target.nodeId, details: { id: data.id, review: data.review } }, true);
      const current = await authority.confirm(target.nodeId);
      if (current.endpointSha256 !== target.endpointSha256 || current.sshFingerprint !== target.sshFingerprint)
        throw Error('Platform update registration changed');
    });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async installInitialNode(data: { nodeId: string; id: string }) {
    if (!data || typeof data.id !== 'string' || typeof data.nodeId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.id) ||
        Object.keys(data).length !== 2) throw Error('Select one registered node and a new installation ID');
    const { nodeId, id } = data;
    const authority = await this.systemDeliveryAuthority('system-receiver');
    const { OWN_BUILD } = await import('../shared/build-stamp.js');
    if (!OWN_BUILD || OWN_BUILD.dirty) throw Error('A clean controller release is required for installation');
    const { installNode } = await import('./initial-node-install.js');
    const target = await authority.confirm(nodeId);
    const deployer = this.deployer();
    return this.kernel().initial.start(target, id, OWN_BUILD.commit,
      (report, transfer) => installNode({ id, commit: OWN_BUILD.commit, target }, authority, deployer, report, transfer),
      async ({ phase, commit, artifact }) => {
        await this.audit!.record({ action: 'node.initial.' + phase, resourceType: 'system-receiver', resourceId: nodeId,
          outcome: phase === 'blocked' ? 'failed' : 'ok', details: { id, phase, commit, artifact } }, true);
      });
  }

  private async systemDeliveryAuthority(resourceType: 'system-delivery' | 'system-receiver' | 'system-transition' | 'user-pair') {
    const principal = await this.revalidateKernelPrincipal();
    const audit = this.audit, actor = principal.context.userId;
    if (!audit || !actor) throw Error('System delivery requires an audited administrator');
    let pin: ReturnType<NodeManagerService['meshIdentity']> | undefined;
    const confirm = async (nodeId: string) => {
      const active = await this.revalidateKernelPrincipal();
      if (active.context.userId !== actor || active.sessionId !== principal.sessionId)
        throw Error('Administrator changed during system delivery');
      const before = this.nodeManager.meshIdentity(nodeId);
      pin ??= before;
      const bound = await this.getSystemDeliveryRecipient({ nodeId });
      if (!pin || pin !== before || this.nodeManager.meshIdentity(nodeId) !== pin)
        throw Error('Registration changed during system delivery');
      return bound;
    };
    return {
      confirm,
      resolve: (id: string) => this.nodeManager.nodeToDeployTarget(id),
      retention: (target: import('./remote-deployer.service.js').DeployTarget, review: import('../shared/runtime-retention.js').RetentionReview) =>
        this.kernel().retention(target, review),
      reportRetention: async (review: import('../shared/runtime-retention.js').RuntimeRetention, phase: 'requested' | 'retired' | 'unconfirmed') => {
        await audit.record({ action: 'node.runtime.retention', resourceType, resourceId: review.review,
          outcome: phase === 'unconfirmed' ? 'failed' : 'ok', details: { phase, scope: review.scope, review: review.review,
            artifact: review.before.previous, rollback: review.after.previous, current: review.after.candidate } }, true);
      },
      audit: (q: FleetDeliveryRequest | FleetReceiverRequest | FleetTransitionRequest | import('../shared/dto/nodes.js').FleetPreviewRequest
        | import('../shared/dto/receiver-completion.js').ReceiverCompletionRequest
        | import('../shared/dto/user-enrollment.js').UserEnrollmentRequest
        | import('../shared/dto/nodes.js').FleetUserOperatorRequest
        | import('../shared/system-preview.js').SealRequest | import('../shared/system-preview.js').RevalidateRequest
        | import('../shared/dto/nodes.js').FleetUserPairPreparation
        | import('../shared/dto/nodes.js').FleetUserPairRequest | import('../shared/dto/nodes.js').FleetUserPairImport,
        phase: string, observation?: import('./fleet-receiver.js').ReceiverVacancyObservation) => {
        if ('inspectorManifest' in q) return audit.record({
          action: 'node.system-receiver.completion.' + q.operation, resourceType, resourceId: q.inboxId,
          outcome: phase === 'unconfirmed' ? 'failed' : 'ok',
          details: { phase, manifest: q.manifest, review: q.review, inspector: q.inspector, completion: q.completion ?? null },
        }, true);
        if ('observerArtifact' in q) {
          return audit.record({
            action: 'node.' + resourceType + '.enrollment', resourceType, resourceId: q.recipient.nodeId,
            outcome: phase === 'unconfirmed' ? 'failed' : 'ok',
            details: { phase, review: q.receiver.review },
          }, true);
        }
        if ('renewalInbox' in q) return audit.record({
          action: 'node.system-transition.revalidate.' + q.operation, resourceType, resourceId: q.inboxId,
          outcome: phase === 'unconfirmed' ? 'failed' : 'ok',
          details: { phase, manifest: q.manifest, hostReview: q.hostReview, revision: q.revision,
            operatorInbox: q.operatorInbox, sealReview: q.sealReview, renewalInbox: q.renewalInbox,
            renewalManifest: q.renewalManifest, renewalRecipient: q.renewalRecipient, revalidationReview: q.revalidationReview ?? null },
        }, true);
        if ('operatorInbox' in q) return audit.record({
          action: 'node.system-transition.seal.' + q.operation, resourceType, resourceId: q.inboxId,
          outcome: phase === 'unconfirmed' ? 'failed' : 'ok',
          details: { phase, manifest: q.manifest, hostReview: q.hostReview, revision: q.revision,
            operatorInbox: q.operatorInbox, sealReview: q.sealReview ?? null },
        }, true);
        const failed = phase === 'unconfirmed' || phase === 'prior-upload-unconfirmed' ||
          ('recipientReview' in q && phase !== 'requested' && !fleetTransitionSucceeded(q.operation, phase));
        return audit.record({
          action: 'node.' + resourceType + '.' + q.operation, resourceType, resourceId: 'commandId' in q ? q.commandId : q.inboxId,
          outcome: failed ? 'failed' : 'ok',
          details: 'commandId' in q ? { phase, ...('review' in q && { review: q.review }) } : { manifest: q.manifest, review: q.review, phase,
            ...('empty' in q && { empty: q.empty }),
            ...(resourceType === 'system-receiver' && q.operation === 'inspect' && phase === 'unconfirmed' && observation && { observation }),
            ...('recipientReview' in q && { recipientReview: q.recipientReview, revision: q.revision }) },
        }, true);
      },
    };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async deliverSystemInputs(data: FleetDeliveryRequest) {
    const authority = await this.systemDeliveryAuthority('system-delivery');
    const { deliveryRequest } = await import('./fleet-delivery-inputs.js');
    const request = deliveryRequest.parse(data);
    const { deliverToRegisteredHost } = await import('./fleet-delivery.js');
    return deliverToRegisteredHost(request, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async deliverSystemReceiver(data: FleetReceiverRequest): Promise<FleetReceiverReceipt> {
    const authority = await this.systemDeliveryAuthority('system-receiver');
    const { receiverRequest } = await import('./fleet-receiver-inputs.js');
    const request = receiverRequest.parse(data);
    const { deliverReceiver } = await import('./fleet-receiver.js');
    return deliverReceiver(request, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async completeSystemReceiver(data: import('../shared/dto/receiver-completion.js').ReceiverCompletionRequest) {
    const authority = await this.systemDeliveryAuthority('system-receiver');
    const { receiverCompletionRequest } = await import('../shared/dto/receiver-completion.js');
    const { completeFleetReceiver } = await import('./fleet-receiver.js');
    return completeFleetReceiver(receiverCompletionRequest.parse(data), authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async previewSystemPair(data: import('../shared/dto/nodes.js').FleetPreviewRequest) {
    const authority = await this.systemDeliveryAuthority('system-transition');
    const { previewRegisteredPair } = await import('./fleet-system-preview.js');
    return previewRegisteredPair(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async sealSystemPreparation(data: import('../shared/system-preview.js').SealRequest) {
    const authority = await this.systemDeliveryAuthority('system-transition');
    const { runFleetSeal } = await import('./fleet-system-seal.js');
    return runFleetSeal(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async revalidateSystemPreparation(data: import('../shared/system-preview.js').RevalidateRequest) {
    const authority = await this.systemDeliveryAuthority('system-transition');
    const { runFleetRevalidation } = await import('./fleet-system-seal.js');
    return runFleetRevalidation(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async transitionSystemPair(data: FleetTransitionRequest): Promise<FleetTransitionReceipt | { phase: 'pending' }> {
    const authority = await this.systemDeliveryAuthority('system-transition');
    const { transitionRequest, runFleetTransition } = await import('./fleet-system-transition.js');
    return runFleetTransition(transitionRequest.parse(data), authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async prepareUserPair(data: import('../shared/dto/nodes.js').FleetUserPairPreparation) {
    const authority = await this.systemDeliveryAuthority('user-pair');
    const { prepareUserPair } = await import('./user-pair-import.js');
    return prepareUserPair(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectUserEnrollment(data: import('../shared/dto/user-enrollment.js').UserEnrollmentRequest) {
    const authority = await this.systemDeliveryAuthority('user-pair');
    const { inspectUserEnrollment } = await import('./fleet-user-enrollment.js');
    return inspectUserEnrollment(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async placeUserOperator(data: import('../shared/dto/nodes.js').FleetUserOperatorRequest) {
    const authority = await this.systemDeliveryAuthority('user-pair');
    const { placeUserOperator } = await import('./fleet-user-operator.js');
    return placeUserOperator(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async importUserPair(data: import('../shared/dto/nodes.js').FleetUserPairImport) {
    const authority = await this.systemDeliveryAuthority('user-pair');
    const { importUserPair } = await import('./user-pair-import.js');
    return importUserPair(data, authority, this.deployer());
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async transitionUserPair(data: import('../shared/dto/nodes.js').FleetUserPairRequest) {
    const authority = await this.systemDeliveryAuthority('user-pair');
    const { approvedUserPair } = await import('./user-pair-import.js');
    const { runFleetUserTransition } = await import('./fleet-user-transition.js');
    return runFleetUserTransition(data, { ...authority, approved: async request => approvedUserPair(request.commandId) }, this.deployer());
  }

  /** Read only the controller's approved administrative registration. No remote inspection or staging. */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async getSystemDeliveryRecipient(data: { nodeId: string }) {
    const principal = await this.revalidateKernelPrincipal();
    const actor = principal.context.userId, nodeId = data?.nodeId;
    if (typeof nodeId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nodeId) ||
        Object.keys(data).length !== 1) throw Error('Select a registered delivery node by ID');
    const { stageFenceRecipient } = await import('./legacy-stage-fence.js');
    const { assertControlledDaemonPort } = await import('./host-upgrade.js');
    const read = async () => {
      const target = await this.nodeManager.nodeToDeployTarget(nodeId, { registrationOnly: true });
      assertControlledDaemonPort(target.daemonPort);
      if (target.registrationId !== nodeId || target.username !== 'root' || !isSshHostFingerprint(target.expectedHostFingerprint) ||
          Reflect.ownKeys(target).some(key => typeof key !== 'string' ||
            !['registrationId', 'host', 'sshPort', 'username', 'daemonPort', 'expectedHostFingerprint'].includes(key)))
        throw Error('System delivery requires a registered administrative SSH endpoint');
      return stageFenceRecipient(target);
    };
    const pin = this.nodeManager.meshIdentity(nodeId);
    const before = await read();
    const current = await this.revalidateKernelPrincipal();
    if (!actor || current.context.userId !== actor || current.sessionId !== principal.sessionId)
      throw Error('Administrator changed during system delivery review');
    const after = await read();
    if (this.nodeManager.meshIdentity(nodeId) !== pin || before.nodeId !== after.nodeId ||
        before.sshFingerprint !== after.sshFingerprint || before.endpointSha256 !== after.endpointSha256)
      throw Error('Registered recipient changed during system delivery review');
    return after;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectLegacyStageFence(data: { nodeId: string; inspectorArtifact: string; recordId?: string }) {
    const principal = await this.revalidateKernelPrincipal();
    const actorId = principal.context.userId!;
    const target = await this.nodeManager.nodeToDeployTarget(data.nodeId);
    const { stageFenceRecipient } = await import('./legacy-stage-fence.js');
    if (target.registrationId !== data.nodeId) throw Error('Registered recipient changed before machine fence inspection');
    const scope = { ...stageFenceRecipient(target), inspectorArtifact: data.inspectorArtifact };
    const retained = data.recordId === undefined ? null : this.kernel().stageFenceEvidence(data.recordId, actorId, scope);
    const observation = retained ?? await this.deployer().inspectLegacyStageFence(target, data.inspectorArtifact);
    await this.revalidateKernelPrincipal();
    const current = stageFenceRecipient(await this.nodeManager.nodeToDeployTarget(data.nodeId));
    if (current.nodeId !== scope.nodeId || current.endpointSha256 !== scope.endpointSha256 ||
        observation.nodeId !== scope.nodeId || observation.sshFingerprint !== scope.sshFingerprint ||
        observation.endpointSha256 !== scope.endpointSha256 || observation.inspectorArtifact !== data.inspectorArtifact)
      throw Error('Registered recipient changed during machine fence inspection');
    if (data.recordId === undefined || retained) return observation;
    return this.kernel().stageFenceEvidence(data.recordId, actorId, scope, observation)!;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async recoverLegacyStageFence(data: { action: 'prepare' | 'finish'; nodeId: string; recordId: string; inspectorArtifact: string }) {
    if (!['prepare','finish'].includes(data.action)) throw Error('Invalid cold stage recovery action');
    await this.authorizeKernel('stage-fence.' + data.action, data.recordId);
    const principal = await this.revalidateKernelPrincipal(), actor = principal.context.userId!;
    const pin = this.nodeManager.meshIdentity(data.nodeId);
    const target = await this.nodeManager.nodeToDeployTarget(data.nodeId);
    const { readNativeFence, stageFenceRecipient } = await import('./legacy-stage-fence.js');
    const recipient = stageFenceRecipient(target);
    if (recipient.nodeId !== data.nodeId || this.nodeManager.meshIdentity(data.nodeId) !== pin) throw Error('Registered stage recipient changed');
    const observed = this.kernel().stageFenceEvidence(data.recordId, actor, { ...recipient, inspectorArtifact: data.inspectorArtifact });
    if (!observed?.record) throw Error('A recorded observation by this administrator is required before preparing the recipient');
    const scope = createHash('sha256').update(JSON.stringify([pin, recipient, data.inspectorArtifact, observed.record])).digest('hex');
    const revalidate = async () => {
      if ((await this.revalidateKernelPrincipal()).context.userId !== actor || this.nodeManager.meshIdentity(data.nodeId) !== pin)
        throw Error('Administrator or registered stage recipient changed');
    };
    const report = await this.deployer().recoverLegacyStageFence(target, data.inspectorArtifact, {
      action: data.action, recordId: data.recordId, scope, observation: readNativeFence(observed),
    }, revalidate);
    await revalidate();
    return { ...report, ...recipient, inspectorArtifact: data.inspectorArtifact, record: observed.record };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async planKernelRollout(data: { commit: string; nodeIds?: string[]; requestId?: string; stage?: boolean }): Promise<KernelRollout> {
    const id = data.requestId ?? randomUUID();
    await this.authorizeKernel(data.stage === true ? 'plan.stage' : 'plan', id);
    return this.kernel().plan(data.commit, data.nodeIds, id, data.stage, async () => { await this.revalidateKernelPrincipal(); });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async startKernelRollout(data: { id: string }): Promise<KernelRollout> {
    await this.authorizeKernel('start', data.id);
    return this.kernel().start(data.id, async () => { await this.revalidateKernelPrincipal(); });
  }

  @Public({ auth: { roles: CONTROL_PLANE_READ_ROLES } })
  async getKernelRollout(data?: { id?: string }): Promise<KernelRollout | null> {
    return this.kernel().get(data?.id);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reconcileKernelRollout(data: { id: string }): Promise<KernelRollout> {
    await this.authorizeKernel('reconcile', data.id);
    return this.kernel().reconcile(data.id);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reconcileSupersededKernelRollout(data: { id: string; commit: string }): Promise<KernelRollout> {
    await this.authorizeKernel('reconcile.superseded', data.id);
    const actor = (await this.revalidateKernelPrincipal()).context.userId;
    return this.kernel().reconcileSuperseded(data.id, data.commit, async () => {
      if ((await this.revalidateKernelPrincipal()).context.userId !== actor)
        throw Error('The reviewing administrator changed during reconciliation');
    });
  }

  setUpgradeService(service: import('./node-upgrade.service.js').NodeUpgradeService | null): void {
    this.upgrades = service;
  }

  /**
   * The deployer, made once and kept.
   *
   * Lazily, because a daemon that never upgrades a node should not pay for an
   * execution engine at boot — and because `RemoteDeployer` is only reachable
   * from these two methods, so there is nothing else to construct it for.
   */
  private deployer(): import('./remote-deployer.service.js').RemoteDeployer {
    if (!this.remoteDeployer) {
      throw new Error('Remote deployment is not configured on this daemon.');
    }
    return this.remoteDeployer;
  }

  /** Wired by the daemon at startup, on a master. */
  setRemoteDeployer(deployer: import('./remote-deployer.service.js').RemoteDeployer | null): void {
    this.remoteDeployer = deployer;
  }

  /**
   * The daemon's mesh connector, so the console can be told what it sees —
   * and so the daemon's own node check asks the daemon over it.
   *
   * Handed on to the node manager here rather than by a second line in the
   * daemon: this is the one place the daemon gives the connector to the node
   * services, and the check path that needs it is the one this service falls
   * back to (`checkNodeStatus` without a worker), as is the daemon's own
   * fallback loop.
   */
  setSlaveConnector(connector: import('../cluster/slave-connector.js').SlaveConnector | null): void {
    this.slaveConnector = connector;
    this.nodeManager.setSlaveConnector(connector);
  }

  /**
   * This daemon's own titan-health, for the local node's indicators.
   *
   * A remote node is asked over the mesh; the local one cannot be, because a
   * daemon has no mesh connection to itself.
   */
  setTitanHealth(service: { check(): Promise<{ status: string; indicators: Record<string, unknown> }> } | null): void {
    this.titanHealth = service;
  }

  /** Use the same daemon readers locally as the mesh exposes remotely. */
  setLocalDaemon(service: typeof this.localDaemon): void {
    this.localDaemon = service;
  }

  /** This daemon's own replication state, for the local node. */
  setSyncService(service: NonNullable<NodeManagerRpcService['syncService']> | null): void {
    this.syncService = service;
  }

  /** This daemon's own telemetry relay, for the local node. */
  setTelemetryRelay(relay: NonNullable<NodeManagerRpcService['telemetryRelay']> | null): void {
    this.telemetryRelay = relay;
  }

  /** This daemon's own election state, for the local node. */
  setClusterReader(reader: NonNullable<NodeManagerRpcService['clusterReader']>): void {
    this.clusterReader = reader;
  }

/**
   * Ask a service ON the node, wherever the node is.
   *
   * The console's own clients are bound to the daemon it is connected to, so
   * every question about a node used to be answerable only about the local
   * one. `SlaveConnector.invokeOnSlave` has always been able to reach any
   * service on any node over the mesh and had exactly one caller; this is the
   * seam the node readers share, so adding the next one is a method name
   * rather than another copy of the plumbing.
   *
   * `ok: false` carries the REASON and never a verdict. A node outside the
   * mesh has not answered; saying "unhealthy" or "not replicating" about
   * silence sends an operator to repair the wrong thing.
   */
  private async askNode<T>(
    nodeId: string,
    service: string,
    method: string,
    args: unknown[],
    local: (() => Promise<T>) | null,
  ): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    const node = this.nodeManager.getNode(nodeId);
    if (!node) return { ok: false, error: 'No such node' };
    const reason = (error: unknown) => service === 'OmnitronDaemon' && method === 'getHealth'
      ? daemonReadFailure(error) : (error as Error | null)?.message ?? 'RPC failed';

    if (node.isLocal) {
      if (!local) return { ok: false, error: `${service} is not wired on this daemon` };
      try {
        return { ok: true, value: await local() };
      } catch (err) {
        return { ok: false, error: reason(err) };
      }
    }

    if (!this.slaveConnector) return { ok: false, error: 'This daemon has no mesh connector' };
    try {
      const value = (await this.slaveConnector.invokeOnSlave(node.host, node.daemonPort, service, method, args, { expectedNodeId: nodeId })) as T;
      return { ok: true, value };
    } catch (err) {
      return { ok: false, error: reason(err) };
    }
  }

  /**
   * What the node's OWN titan-health says about it.
   *
   * Every omnitron daemon runs `TitanHealthModule` and answers `Health@1.0.0`,
   * with titan's built-in indicators — memory, event loop, disk, database,
   * redis — plus the two this daemon registers: docker and the apps it
   * supervises. The remote nodes have had all of it since they were
   * provisioned, and nothing ever asked them: the console's `health` client is
   * bound to `daemonClient.daemon`, so it only ever spoke to the daemon it was
   * connected to.
   *
   * There is no new mechanism here. `SlaveConnector.invokeOnSlave` already
   * calls any service on any node over the mesh — it had exactly one caller,
   * `OmnitronInfra.provisionStack` — and `Health@1.0.0` is already answering
   * on the other side.
   *
   * `reachable: false` with a reason is NOT `unhealthy`. A node that cannot be
   * asked has not reported anything, and rendering silence as a verdict is the
   * same mistake as reading an unmeasured SSH layer as a refusal.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeIndicators(data: { nodeId: string }): Promise<INodeIndicators> {
    const r = await this.askNode<{ status: string; indicators: Record<string, unknown> }>(
      data.nodeId,
      'Health@1.0.0',
      'check',
      [],
      this.titanHealth ? () => this.titanHealth!.check() : null,
    );
    return r.ok
      ? { nodeId: data.nodeId, reachable: true, error: null, status: r.value?.status ?? null, indicators: r.value?.indicators ?? {} }
      : { nodeId: data.nodeId, reachable: false, error: r.error, status: null, indicators: {} };
  }

  /** An authenticated Linux peer can measure / even before it understands a section selector. */
  private async readLinuxRoot(nodeId: string): Promise<CapacitySnapshot> {
    const target = this.nodeManager.peerReviewTarget(nodeId);
    if (!this.slaveConnector) throw Error('This daemon has no mesh connector');
    const read = this.slaveConnector.pinnedService(target.host, target.port, nodeId, target.managementIdentity, 'OmnitronInfra');
    // inspectHostServices also measures file size. Never pass a directory or a caller-provided path.
    // A separate /etc or /usr must not be mistaken for the root volume.
    const anchor = '/etc/os-release';
    const timestamp = Date.now();
    const result = await read('inspectHostServices', { services: {}, paths: [anchor] }) as HostInspection;
    const row = result?.paths?.[0];
    if (this.nodeManager.meshIdentity(nodeId) !== target.pin || !Array.isArray(result?.paths) ||
        result.paths.length !== 1 || row?.path !== anchor || row.exists !== true || row.disk?.mount !== '/')
      throw Error('Cannot confirm the registered Linux root filesystem');
    return { timestamp, unanswered: {}, disks: [{ mount: '/', size: row.disk.sizeBytes, available: row.disk.availBytes }] };
  }

  /** Internal flow reader. Older peers answer the same section request with the complete inventory. */
  async readNodeDisks(nodeId: string, scope: 'root' | 'mounts'): Promise<CapacitySnapshot> {
    const node = this.nodeManager.getNode(nodeId);
    // The health cache can be empty after a controller restart or a missed host probe.
    // Never use an expensive inventory to discover the OS during a root poll.
    const platform = node?.status?.os?.platform?.toLowerCase();
    if (scope === 'root' && node && !node.isLocal && (!platform || platform === 'linux'))
      return this.readLinuxRoot(nodeId);
    const answer = await this.askNode<DiskSnapshot>(nodeId, 'OmnitronSystemInfo', 'getSnapshot',
      [{ fresh: true, section: 'disks' }], this.hostDisks ?? null);
    if (!answer.ok) throw Error(`Disk observation for ${nodeId}: ${answer.error}`);
    const { timestamp, disks, unanswered } = answer.value ?? {};
    if (!Number.isSafeInteger(timestamp) || !Array.isArray(disks) || !unanswered || typeof unanswered !== 'object')
      throw Error(`Invalid disk observation from ${nodeId}`);
    return { timestamp, disks, unanswered };
  }

  /** Fixed read-only mesh operation. A failed remote read must retain its target. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeSystemSnapshot(data: { nodeId: string }): Promise<SystemSnapshot> {
    const result = await this.askNode<SystemSnapshot>(data.nodeId, 'OmnitronSystemInfo', 'getSnapshot', [{ fresh: true }], this.hostSnapshot ?? null);
    if (!result.ok) {
      const hint = /missing required role/i.test(result.error)
        ? ' The selected node refused the mesh credential. Verify that its backend permits control-plane reads of OmnitronSystemInfo.getSnapshot.'
        : '';
      throw new Error(`System snapshot for ${data.nodeId}: ${result.error}.${hint}`);
    }
    if (!result.value?.daemon || !Number.isFinite(result.value.timestamp)) throw new Error(`Invalid system snapshot from ${data.nodeId}`);
    return result.value;
  }

  /**
   * What the node's own daemon reports, asked over the mesh.
   *
   * `fleet status`, `fleet health` and `fleet metrics` each dial
   * `host:9700` and ask `OmnitronDaemon` from the CLI. A node whose daemon
   * port is not open to this master answers nothing — which is the normal
   * state of a hardened server and the whole reason the mesh tunnels over
   * SSH. Measured on the test node while it was running six apps with every
   * port listening:
   *
   *     SERVER     HOST                 STATUS   APPS
   *     sample-test  203.0.113.185:9700   offline  0
   *
   * Three methods rather than one relay taking a service name: a viewer may
   * ask a node what it is running, and may not use this master as a proxy for
   * arbitrary calls into it.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeDaemonStatus(data: { nodeId: string }): Promise<INodeDaemonAnswer<DaemonStatusDto>> {
    return this.daemonAnswer<DaemonStatusDto>(data.nodeId, 'status', []);
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeDaemonHealth(data: { nodeId: string }): Promise<INodeDaemonAnswer<AggregatedHealthDto>> {
    return this.daemonAnswer<AggregatedHealthDto>(data.nodeId, 'getHealth', [{}]);
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeDaemonMetrics(data: { nodeId: string }): Promise<INodeDaemonAnswer<AggregatedMetricsDto>> {
    return this.daemonAnswer<AggregatedMetricsDto>(data.nodeId, 'getMetrics', [{}]);
  }

  /** One of the three questions above, put through `askNode`. */
  private async daemonAnswer<T>(
    nodeId: string,
    method: 'status' | 'getHealth' | 'getMetrics',
    args: unknown[],
  ): Promise<INodeDaemonAnswer<T>> {
    const daemon = this.localDaemon;
    const local = daemon ? async () => {
      const answer = method === 'status' ? await daemon.status()
        : method === 'getHealth' ? await daemon.getHealth({})
          : await daemon.getMetrics({});
      return answer as T;
    } : null;
    const r = await this.askNode<T>(nodeId, 'OmnitronDaemon', method, args, local);
    if (!r.ok) return { nodeId, reachable: false, error: r.error, answer: null };
    if (r.value == null) return { nodeId, reachable: false, error: 'INVALID_RESPONSE', answer: null };
    return { nodeId, reachable: true, error: null, answer: r.value };
  }

  /**
   * Whether the node's data is actually MOVING.
   *
   * Every other reading on the node page answers "can we reach it". A node can
   * be green on all of them and replicate nothing — and for every registered
   * node that no stack had been deployed onto, that is exactly what happened:
   * 47,407 entries buffered on one, none delivered, over eleven hours, while
   * the page showed it healthy.
   *
   * `OmnitronSync.getSyncStatus` has answered this since it was written; its
   * own docblock says "for webapp monitoring" and the console has never known
   * the service exists. `pendingItems` climbing with `lastSyncAt` standing
   * still is the whole diagnosis, and it was one call away the entire time.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeSyncStatus(data: { nodeId: string }): Promise<INodeSyncStatus> {
    const startedAt = Date.now();
    const r = await this.askNode<ISyncStatus>(
      data.nodeId,
      'OmnitronSync',
      'getSyncStatus',
      [],
      this.syncService ? () => this.syncService!.getStatus() : null,
    );
    if (!r.ok) return { nodeId: data.nodeId, reachable: false, error: r.error, sync: null };
    const sync = { ...r.value };
    delete sync.deliveryWindow;
    const measured = this.slaveConnector?.deliveryForNode?.(data.nodeId, sync, startedAt);
    if (measured) sync.deliveryWindow = measured;
    await this.addReplicationCoverage(new Map([[data.nodeId, sync]]));
    return { nodeId: data.nodeId, reachable: true, error: null, sync };
  }

  /** Enrich copies of the current observations only. Never cache delivery evidence between polls. */
  private async addReplicationCoverage(observations: Map<string, ISyncStatus>): Promise<void> {
    const service = this.syncService;
    if (!observations.size) return;
    const tracked = [...observations.keys()].filter(id => observations.get(id)?.evidence);
    const report = (ids: Iterable<string>, error: unknown) => {
      const message = describeError(error) || 'Replication history unavailable';
      for (const id of ids) {
        const sync = observations.get(id)!;
        sync.reconciliationError = [sync.reconciliationError, message].filter(Boolean).join('; ');
      }
    };

    if (tracked.length) {
      try {
        for (const row of await service?.getReconciliationSummaries?.(tracked) ?? []) {
          const sync = observations.get(row.nodeId);
          if (sync?.evidence && sync.evidence.epoch === row.epoch) {
            sync.evidence = { ...sync.evidence, reconciliation: { ...row, scope: 'master' } };
          }
        }
      } catch (error) { report(tracked, error); }
    }

    // Earlier sources can have coverage even when a node has no current epoch.
    for (const sync of observations.values()) sync.history = [];
    try {
      const rows = await service?.getHistoryCoverage?.([...observations.keys()]) ?? [];
      for (const row of rows) observations.get(row.nodeId)?.history?.push(row);
    } catch (error) { report(observations.keys(), error); }
  }

  /** Read relay configuration and measurements; fleet receipts are reported by Sync. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeRelayStats(data: { nodeId: string }): Promise<INodeRelayStats> {
    const r = await this.askNode<NonNullable<INodeRelayStats['relay']>>(
      data.nodeId,
      'OmnitronTelemetry',
      'getRelayStats',
      [],
      this.telemetryRelay ? () => this.telemetryRelay!.getRelayStats() : null,
    );
    if (r.ok && r.value?.state !== 'active' && r.value?.state !== 'not-applicable') {
      return { nodeId: data.nodeId, reachable: true, error: 'The node returned an unsupported relay observation; update its backend to report relay configuration.', relay: null };
    }
    return r.ok
      ? { nodeId: data.nodeId, reachable: true, error: null, relay: r.value ?? null }
      : { nodeId: data.nodeId, reachable: false, error: r.error, relay: null };
  }


  /** Read the same participation report locally and over the mesh. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getNodeClusterState(data: { nodeId: string }): Promise<INodeClusterState> {
    const reader = this.clusterReader;
    const r = await this.askNode<INodeClusterState['cluster']>(
      data.nodeId, 'OmnitronCluster', 'getClusterState', [], reader ? () => reader.getClusterState() : null,
    );
    return r.ok
      ? { nodeId: data.nodeId, reachable: true, error: null, cluster: r.value ?? null }
      : { nodeId: data.nodeId, reachable: false, error: r.error, cluster: null };
  }


  /**
   * Whether each node is replicating, and how it is being reached.
   *
   * The node page could say a node was up — SSH answers, the daemon answers
   * a ping — while nothing it collected ever arrived. Reachability and
   * membership are different questions, and only the second one is about
   * whether the data on the master is the whole of what the fleet knows.
   *
   * Three states are worth distinguishing, and the console renders all
   * three: not in the mesh at all; connected but UNAUTHENTICATED, which
   * answers pings and can replicate nothing; and connected over an SSH
   * tunnel, which works but says the node's daemon port is closed to this
   * master and is worth knowing before someone debugs the latency.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getMeshStatus(): Promise<IMeshNodeStatus[]> {
    const connections = this.slaveConnector?.getConnections() ?? [];
    const byAddress = new Map(connections.map((c) => [`${c.host}:${c.port}`, c]));
    const nodes = this.nodeManager.listNodes();
    const observations = new Map<string, ISyncStatus>();
    for (const node of nodes) {
      const sync = byAddress.get(`${node.host}:${node.daemonPort}`)?.syncStatus;
      if (sync) observations.set(node.id, { ...sync });
    }
    await this.addReplicationCoverage(observations);

    return nodes.map((node) => {
      const conn = byAddress.get(`${node.host}:${node.daemonPort}`);
      const syncStatus = observations.get(node.id) ?? null;
      return {
        nodeId: node.id,
        inMesh: Boolean(conn),
        status: conn?.status ?? 'disconnected',
        via: conn?.via ?? null,
        authenticated: conn?.authenticated ?? false,
        lastHeartbeat: conn?.lastHeartbeat ?? null,
        lastError: conn?.lastError ?? null,
        reconnectAt: conn?.reconnectAt ?? null,
        reconnectAttempt: conn?.reconnectAttempt ?? 0,
        cleanupError: conn?.cleanupError ?? null,
        syncStatus,
        syncStatusAt: conn?.syncStatusAt ?? null,
        lastSyncStatusError: conn?.lastSyncStatusError ?? null,
        credentialExpiresAt: conn?.credentialExpiresAt ?? null,
        credentialRefreshedAt: conn?.credentialRefreshedAt ?? null,
        lastCredentialError: conn?.lastCredentialError ?? null,
        lastPullError: conn?.lastPullError ?? null,
        lastPullAt: conn?.lastPullAt ?? null,
      };
    });
  }

  /** Inspection is the default; restore and source acknowledgement require an administrator. */
  @Public({ auth: { roles: ['admin'] } })
  async reconcileNodeMetrics(data: INodeReconciliationRequest): Promise<INodeReconciliationResult> {
    if (!this.syncService?.reconcileMetrics) throw new Error('Persistent replication reconciliation is unavailable');
    if (data.restore !== undefined && typeof data.restore !== 'boolean') throw new Error('restore must be boolean');
    const read = await this.askNode<ReconciliationPage>(data.nodeId, 'OmnitronSync', 'readUnverifiedMetrics',
      [{ after: data.after, through: data.through, epoch: data.epoch }], null);
    if (!read.ok) {
      // Older nodes can still prove that no unverified history remains. Any
      // actual repair needs the bounded protocol or a reviewed maintenance worker.
      const status = await this.getNodeSyncStatus({ nodeId: data.nodeId });
      const evidence = status.sync?.evidence;
      if (status.reachable && evidence?.unverifiedRows === 0 && (!data.epoch || data.epoch === evidence.epoch)) {
        return { nodeId: data.nodeId, epoch: evidence.epoch, through: evidence.producedThrough, next: null,
          examined: 0, present: 0, missing: 0, alreadyReconciled: 0, reconciled: 0, unresolvedSourceRows: 0, restored: data.restore === true };
      }
      throw new Error(`Cannot inspect retained node metrics: ${read.error}. Update the node protocol or use a reviewed maintenance worker; evidence was not changed.`);
    }
    const page = read.value;
    if (page.nodeId !== data.nodeId) throw new Error('Reconciliation node identity does not match the registry');
    const result = await this.syncService.reconcileMetrics(page, data.restore === true);
    let reconciled = 0;
    if (data.restore && result.proofs.length) {
      const ack = await this.askNode<{ reconciled: number }>(data.nodeId, 'OmnitronSync', 'acknowledgeReconciliation', [{ proofs: result.proofs }], null);
      if (!ack.ok) throw new Error(`Database repair committed; source acknowledgement failed. Retry the same cursor: ${ack.error}`);
      reconciled = ack.value.reconciled;
      await this.audit?.record({ action: 'node.replication.reconcile', resourceType: 'node', resourceId: data.nodeId,
        details: { epoch: page.epoch, examined: page.entries.length, present: result.present, restored: result.missing, reconciled } });
    }
    return { nodeId: data.nodeId, epoch: page.epoch, through: page.through, next: page.next,
      examined: page.entries.length, present: result.present, missing: result.missing, alreadyReconciled: result.alreadyReconciled,
      reconciled, unresolvedSourceRows: Math.max(0, page.unverifiedRows - reconciled), restored: data.restore === true };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async startAlertDrill(data: { nodeId: string; reconnect: boolean }): Promise<AlertDrillStart> {
    if (!this.auth || !this.localDaemon || !this.slaveConnector || !this.syncService?.verifyAlertDrill)
      throw Error('An authenticated mesh controller is required');
    await daemonPrincipal(this.auth, 'admin');
    const node = this.nodeManager.getNode(data?.nodeId);
    if (!node || node.isLocal || node.id !== data.nodeId || typeof data.reconnect !== 'boolean')
      throw Error('Select one registered remote node');
    const local = this.localDaemon;
    await this.audit?.record({ action: 'node.alert-drill.requested', resourceType: 'node', resourceId: node.id,
      details: { reconnect: data.reconnect } });
    const result = await this.slaveConnector.alertDrill(node.host, node.daemonPort, node.id, data.reconnect, () => local.status());
    await this.audit?.record({ action: 'node.alert-drill.issued', resourceType: 'node', resourceId: node.id,
      details: { eventId: result.ticket.eventId, reconnect: result.reconnect } });
    return result;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectAlertDrill(data: { nodeId: string; ticket: AlertDrillTicket }): Promise<AlertDrillEvidence> {
    if (!this.auth || !this.syncService?.verifyAlertDrill) throw Error('An authenticated mesh controller is required');
    await daemonPrincipal(this.auth, 'admin');
    checkTicket(data?.ticket);
    const source = await this.askNode<DrillSource>(data.nodeId, 'OmnitronSync', 'inspectAlertDrill', [data.ticket], null);
    if (!source.ok) throw Error(source.error);
    return this.syncService.verifyAlertDrill(data.nodeId, data.ticket, source.value);
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  listSshKeys(): SshKeyInfo[] {
    return this.nodeManager.listSshKeys();
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  getCheckConfig(): NodeCheckConfig {
    return this.nodeManager.getCheckConfig();
  }

  /** How much history exists, and how wide one uptime-bar segment is. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  getHistoryConfig(): FleetHistoryConfig {
    return this.nodeManager.getHistoryConfig();
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  setCheckConfig(data: Partial<NodeCheckConfig>): NodeCheckConfig {
    this.nodeManager.setCheckConfig(data);
    return this.nodeManager.getCheckConfig();
  }

  // ===========================================================================
  // Private
  // ===========================================================================

  /**
   * Call the health worker, or report that this call could not be served by it.
   *
   * `null` means "no answer from the worker for THIS call" — no proxy, or a
   * call that threw. Either way the caller takes the in-process path.
   *
   * The proxy is kept. It used to be dropped on ANY error, and nothing but a
   * respawn ever wired it again — so one call the worker refused, from a
   * worker that was alive and checking, detached it for the life of the
   * process. Measured 2026-09-23: `omnitron node check ab10cd01` (the id
   * `node list` prints) reached the worker as an unknown id, the worker threw
   * `Node not found`, `getNodeHealthSummaries` fell from 3 entries to 0, and
   * every later check went through the daemon's own path. The same happened
   * on 2026-09-22 from one `RPC request timed out after 5000ms` on a loaded
   * host. A process that has actually gone is the daemon's to notice, and it
   * does: the worker's `onExit` clears this proxy (daemon.ts,
   * startHealthMonitorWorker) and a respawn wires the next one.
   */
  private async callWorker<T>(
    fn: (worker: IHealthWorkerProxy) => Promise<T>,
    method: string,
  ): Promise<T | null> {
    const worker = this.healthWorkerProxy;
    if (!worker) return null;
    try {
      return await fn(worker);
    } catch (err) {
      this.nodeManager.reportWorkerUnavailable(method, err as Error);
      return null;
    }
  }

  /**
   * Refuse an id the registry does not hold, before anything is asked about it.
   *
   * Checked here, not left to the worker: the worker throws for an id it
   * does not know, and a throw from the worker is what used to detach it
   * (see `callWorker`). An unknown id is the caller's mistake and is answered
   * as one, in the registry's words.
   */
  private assertRegistered(id: string): void {
    if (!this.nodeManager.getNode(id)) throw Errors.notFound('Node', id);
  }

  /**
   * The worker's answers about nodes the registry still holds.
   *
   * The worker is told of a removal by an IPC call that can fail, and its
   * answers are its own memory: measured 2026-09-23, a node removed at
   * 07:28:00Z came back from `checkAllNodes` 82 minutes later as `online`,
   * and the CLI printed it as a bare id with two green dots. A status with no
   * node behind it is not a status of anything.
   */
  private registeredOnly<T extends { nodeId: string }>(items: T[]): T[] {
    return items.filter((item) => Boolean(this.nodeManager.getNode(item.nodeId)));
  }
}

// =============================================================================
// Helpers
// =============================================================================

/** Convert a worker health summary to the frontend-facing INodeStatus */
function summaryToNodeStatus(summary: INodeHealthSummary): INodeStatus {
  const check = summary.lastCheck!;
  const status: INodeStatus = {
    nodeId: summary.nodeId,
    pingReachable: check.pingReachable,
    pingLatencyMs: check.pingLatencyMs,
    sshConnected: check.sshConnected,
    sshLatencyMs: check.sshLatencyMs,
    omnitronConnected: check.omnitronConnected,
    checkedAt: check.checkedAt,
  };
  if (check.omnitronVersion) status.omnitronVersion = check.omnitronVersion;
  if (check.omnitronPid) status.omnitronPid = check.omnitronPid;
  if (check.omnitronUptime) status.omnitronUptime = check.omnitronUptime;
  if (check.omnitronRole === 'master' || check.omnitronRole === 'slave') status.omnitronRole = check.omnitronRole;
  if (check.os) status.os = check.os;
  if (check.pingError) status.pingError = check.pingError;
  if (check.sshError) status.sshError = check.sshError;
  if (check.omnitronError) status.omnitronError = check.omnitronError;
  return status;
}
