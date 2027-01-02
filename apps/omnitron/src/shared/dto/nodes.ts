/**
 * Node DTOs — wire shapes shared with the Omnitron Console.
 *
 * Declared away from the service implementation for the reason set out in
 * `./auth.ts`.
 */
import type { OperationReceipt } from './execution-operations.js';

export interface INode {
  id: string;
  name: string;
  host: string;
  sshPort: number;
  sshUser: string;
  sshAuthMethod: 'password' | 'key';
  /** Filesystem reference only. Inline private keys stay in the node vault. */
  sshPrivateKey?: string;
  hasPrivateKey?: boolean;
  /** Whether an encrypted passphrase is stored in secrets.enc */
  hasPassphrase?: boolean;
  /** Whether an SSH password is stored in secrets.enc */
  hasPassword?: boolean;
  /** Runtime to install/use on remote nodes */
  runtime: 'node' | 'bun';
  /** Omnitron daemon port on this node */
  daemonPort: number;
  /** Tags for filtering/grouping */
  tags: string[];
  /** Whether this is the local machine (cannot be deleted) */
  isLocal: boolean;
  /** When the node was added */
  createdAt: string;
  /** Last modification */
  updatedAt: string;
  /** Per-node offline timeout in ms (null = use global default) */
  offlineTimeout?: number | null;
}

export interface INodeStatus {
  nodeId: string;
  pingReachable: boolean;
  pingLatencyMs: number | null;
  pingError?: string;
  /**
   * Whether an SSH connection was established — `null` when none was tried.
   *
   * The distinction is load-bearing. Two producers fill this in: the
   * health-monitor worker, which opens an SSH session on every round, and the
   * daemon's own fallback check, which does not — it pings and probes the
   * Netron port, because a node running omnitron is reached over Netron and
   * SSH is for provisioning it. The fallback used to write `false` here, and
   * `false` means "SSH was refused" to every reader: the console showed
   * "Waiting for SSH connection" for a node whose SSH works, and never showed
   * `omnitronError`, which held the actual reason.
   */
  sshConnected: boolean | null;
  sshLatencyMs: number | null;
  sshError?: string;
  /**
   * Whether the node's daemon answered — `null` when no path reached it.
   *
   * The same three states as `sshConnected`, for the same reason. The
   * daemon's own check asks over the mesh and then dials the daemon port;
   * when neither gets through, that is not evidence the daemon is down — the
   * port of a hardened node is closed to the master by design — and `false`
   * printed «offline» about a node serving six apps. `omnitronError` says
   * which paths were tried and why each failed.
   */
  omnitronConnected: boolean | null;
  omnitronVersion?: string;
  omnitronPid?: number;
  omnitronUptime?: number;
  omnitronRole?: 'master' | 'slave';
  omnitronError?: string;
  /** OS info from remote node */
  os?: { platform: string; arch: string; hostname: string; release: string };
  checkedAt: string;
}

export interface INodeWithStatus extends INode {
  status: INodeStatus | null;
}

export interface AddNodeInput {
  name: string;
  host: string;
  sshPort?: number;
  sshUser?: string;
  sshAuthMethod?: 'password' | 'key';
  sshPrivateKey?: string;
  /** Passphrase for encrypted SSH key (will be encrypted in secrets.enc) */
  sshPassphrase?: string;
  /** SSH password auth (will be encrypted in secrets.enc) */
  sshPassword?: string;
  runtime?: 'node' | 'bun';
  daemonPort?: number;
  tags?: string[];
  offlineTimeout?: number | null;
}

export interface UpdateNodeInput {
  name?: string;
  host?: string;
  sshPort?: number;
  sshUser?: string;
  sshAuthMethod?: 'password' | 'key';
  sshPrivateKey?: string;
  /** Passphrase for encrypted SSH key (will be encrypted in secrets.enc) */
  sshPassphrase?: string;
  /** SSH password auth (will be encrypted in secrets.enc) */
  sshPassword?: string;
  runtime?: 'node' | 'bun';
  daemonPort?: number;
  tags?: string[];
  offlineTimeout?: number | null;
}

export interface SshKeyInfo {
  name: string;
  path: string;
  type: string;
}

/**
 * How the fleet is checked — the operator-tunable half.
 *
 * Declared here rather than beside the checker for the reason in the header:
 * the console reads and writes this shape over RPC, and a console type that
 * had to import the checker would drag `node:child_process` with it.
 */
export interface NodeCheckConfig {
  /** Whether ICMP ping is attempted at all. */
  pingEnabled: boolean;
  /** Ping timeout, ms. */
  pingTimeout: number;
  /** SSH connect+command timeout, ms. */
  sshTimeout: number;
  /** Remote omnitron probe timeout, ms. */
  omnitronCheckTimeout: number;
  /** Max nodes checked at once. */
  concurrency: number;
}

/**
 * How much history there is, and how the console should slice it.
 *
 * `uptimeIntervalMs` and `retentionDays` are daemon configuration the console
 * needs in order to ask a question that can be answered: it hard-coded a
 * 24-hour bucket and asked for 200 of them against a daemon that keeps 90
 * days, so three of every four segments were "no data" by construction and
 * every poll asked the database for a window that cannot exist.
 */
export interface FleetHistoryConfig {
  /** Width of one uptime-bar segment, ms. */
  uptimeIntervalMs: number;
  /** How long check history is kept, days. */
  retentionDays: number;
}

/**
 * A node's membership of the mesh, as the console shows it.
 *
 * Distinct from `INodeStatus`, which answers "can this master reach it" —
 * SSH, ping, a daemon that answers. A node can pass all of that and
 * replicate nothing, which is what every registered node did until the
 * master started dialling the ones no stack had been deployed onto.
 */
export interface IMeshNodeStatus {
  nodeId: string;
  /** False means the master is not connected to it at all. */
  inMesh: boolean;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  /** `ssh-tunnel` means the node's daemon port is closed to this master. */
  via: 'direct' | 'ssh-tunnel' | null;
  /** False on a live connection means pings work and no data can be pulled. */
  authenticated: boolean;
  /** Optional on older peers; no token or signing material is exposed. */
  credentialExpiresAt?: number | null;
  credentialRefreshedAt?: number | null;
  lastCredentialError?: string | null;
  lastHeartbeat: number | null;
  lastError: string | null;
  /** Absent on older daemons. A transport connection alone does not prove delivery. */
  reconnectAt?: number | null;
  reconnectAttempt?: number;
  cleanupError?: string | null;
  syncStatus?: import('./project.js').ISyncStatus | null;
  syncStatusAt?: number | null;
  lastSyncStatusError?: string | null;
  lastPullError?: string | null;
  lastPullAt?: number | null;
}

/**
 * What a node's own titan-health reports about it.
 *
 * `reachable` is about the QUESTION, not the answer: false means the node was
 * not asked — it is outside the mesh, or the call failed — and carries the
 * reason. A node that could not be asked has reported nothing, and nothing is
 * not a verdict. Rendering it as `unhealthy` is the same mistake as reading an
 * unmeasured SSH layer as a refusal, which this console has made once already.
 */
export interface INodeIndicators {
  nodeId: string;
  /** Whether the node answered at all. */
  reachable: boolean;
  /** Why it did not, when it did not. */
  error: string | null;
  /** The node's overall verdict — `null` when it was not asked. */
  status: string | null;
  /** Indicator name → its result, as titan-health reports it. */
  indicators: Record<string, unknown>;
}

/**
 * One question put to a node's own daemon, over the mesh.
 *
 * The fleet commands dial `host:9700` and ask `OmnitronDaemon` directly. A
 * node whose daemon port is not open to this master — which is the normal
 * state of a hardened server, and the reason the mesh tunnels over SSH —
 * answers nothing, so `fleet status` listed a machine running six apps as
 * `offline  0 apps`, and `fleet health` and `fleet metrics` had nothing to
 * print either.
 *
 * `reachable: false` carries the reason and never a verdict: a node that
 * could not be asked has not reported anything, and rendering silence as
 * `offline` sends an operator to look at the wrong machine.
 */
export interface INodeDaemonAnswer<T> {
  nodeId: string;
  /** Whether the node's daemon answered at all. */
  reachable: boolean;
  /** Why it did not, when it did not. */
  error: string | null;
  /** What it said — `null` when it was not asked or did not answer. */
  answer: T | null;
}

/**
 * Whether a node's data is reaching this master.
 *
 * Reachability and membership are different questions, and so are membership
 * and MOVEMENT. A node can answer every ping, sit in the mesh authenticated,
 * and still have delivered nothing — `pendingItems` climbing while
 * `lastSyncAt` stands still is the whole diagnosis.
 *
 * `reachable: false` means the node was not asked, and carries why. It is not
 * "not replicating".
 */
export interface INodeSyncStatus {
  nodeId: string;
  reachable: boolean;
  error: string | null;
  sync: import('./project.js').ISyncStatus | null;
}

/** A node reports its configured local relay separately from durable fleet replication. */
export type TelemetryRelayObservation =
  | { state: 'active'; stats: ReturnType<import('@omnitron-dev/titan-telemetry-relay').TelemetryRelayService['stats']> }
  | { state: 'not-applicable'; reason: 'worker-uses-durable-replication' };

/** `reachable` describes this read, not the node's general connectivity. */
export interface INodeRelayStats {
  nodeId: string;
  reachable: boolean;
  error: string | null;
  relay: TelemetryRelayObservation | null;
}

/** Latest cluster participation or legacy election observation reported by the selected node. */
export interface INodeClusterState {
  nodeId: string;
  reachable: boolean;
  error: string | null;
  cluster: import('./cluster.js').NodeClusterObservation | null;
}

// =============================================================================
// Fleet rollout — upgrading many nodes from the console
// =============================================================================

/**
 * What a rollout will do to one node, decided BEFORE anything is shipped.
 *
 * The console shows these rows behind a «Plan» button so an operator sees the
 * outcome before the outcome happens: how many will move, how many are
 * already there, who cannot be reached and why. `planUpgrade` in
 * `services/node-upgrade.ts` is the pure function that produces the decision;
 * this is that decision projected onto the wire, with the two fields a table
 * needs added — the node's label and the machine behind it.
 *
 * `host` is `host:sshPort`, the MACHINE, and it is here because two registry
 * entries can name one box. Measured: `sample-test` and `acme-deploy-test`,
 * both `203.0.113.185:22`, listed as two targets — one host would have
 * received the bundle twice, the second install running while the first was
 * still switching `current` underneath it. The plan collapses them and says
 * so in `because`; showing the address is how an operator can see that the
 * collapse was right.
 */
export interface INodeUpgradePlanRow {
  nodeId: string;
  /** What the node is called in the console — `UpgradeCandidate.name`. */
  label: string;
  /** `host:sshPort`. Null when the registry entry has no usable address. */
  host: string | null;
  /** What it runs now; null means it could not be asked. */
  currentVersion: string | null;
  /**
   * What the rollout would install. NULL in a plan asked for without a
   * build: nothing has been compiled, so there is no version to compare
   * against, and a made-up string here would be compared anyway.
   */
  targetVersion: string | null;
  action: 'upgrade' | 'skip' | 'refuse';
  /**
   * Why, in the words the operator should read — «already on 0.2.0+…»,
   * «unreachable: …», «the same machine as 'sample-test'».
   *
   * Empty for an `upgrade` row: there is no reason to give for doing the
   * thing that was asked for.
   */
  because: string;
}

/** The whole plan, as `planUpgrade` decided it. */
export interface INodeUpgradePlan {
  /**
   * The version this rollout would install everywhere, or null when the plan
   * was asked for without building one.
   *
   * A plan without it still says which nodes are local, which refused SSH
   * and which would be attempted — everything except «already on it», which
   * is the one decision that needs something to compare against.
   */
  targetVersion: string | null;
  /**
   * False when no bundle was built, so the console can say that rather than
   * letting an operator read «12 to upgrade» as a comparison that happened.
   */
  compared: boolean;
  rows: INodeUpgradePlanRow[];
  /**
   * Set when the run must not start at all — a daemon with nothing to build
   * from, for instance. Distinct from every row refusing: this is about the
   * rollout, not about the nodes.
   */
  refusal: string | null;
}

/** What a rollout accepted, and what it would not take. */
export interface INodeRolloutStart {
  /** Node ids the daemon has queued. Order is the order they will run in. */
  accepted: string[];
  /**
   * Nodes the daemon declined to queue, each with its reason — already
   * running, unknown to the registry, held by another deployment.
   *
   * Refused rather than silently dropped: a rollout that quietly shrinks is
   * how an operator comes to believe a node was upgraded when it was not.
   */
  refused: Array<{ nodeId: string; because: string }>;
}

export type UpgradePhase =
  /**
   * Accepted by the rollout and waiting for a slot.
   *
   * Without this, a queued node is indistinguishable from a node nobody
   * asked about: both have no progress record, and the console can only
   * show «nothing is happening». On a fleet rolled out at concurrency 2,
   * waiting is the state MOST nodes are in for MOST of the run, so it is
   * the one that has to be nameable.
   */
  | 'queued'
  | 'building'
  | 'transferring'
  | 'activating'
  | 'done'
  | 'failed'
  | 'refused';

export interface NodeUpgradeProgress {
  readonly nodeId: string;
  readonly phase: UpgradePhase;
  /** 0-100, for a bar that means something rather than a spinner. */
  readonly percent: number;
  readonly message: string;
  /** The version being installed, once the build has named one. */
  readonly version: string | null;
  readonly at: string;
  /**
   * Place in the queue, 1-based, while `phase` is `queued`.
   *
   * Absent once the node starts: a number that keeps its old value after the
   * wait is over says something false about the present.
   */
  readonly position?: number;
}
/** One bounded historical metrics inspection/repair; reuse the cursor after success. */
export interface INodeReconciliationRequest {
  nodeId: string;
  restore?: boolean;
  after?: string;
  through?: string;
  epoch?: string;
}

export interface INodeReconciliationResult {
  nodeId: string;
  epoch: string;
  through: string;
  next: string | null;
  examined: number;
  present: number;
  missing: number;
  alreadyReconciled: number;
  reconciled: number;
  unresolvedSourceRows: number;
  restored: boolean;
}

/** Protected bytes observed on the current Linux boot; schema 1 contains no Fleet request or installation result. */
export interface NativeLegacyStageFence {
  state: 'unresolved-legacy-stage';
  bootId: string;
  /** App-specific digest of /etc/machine-id. */
  machineIdSha256: string;
  leaseSha256: string;
  executionSha256: string;
  commandId: string;
  timeoutMs: number;
}

export type FleetPreviewRequest = {
  operation: 'preview';
  inboxId: string;
  manifest: string;
  review: string;
} & ({ project: string; stack: string } | { empty: true });

export interface FleetDeliveryRequest {
  operation: 'review' | 'operator' | 'plan' | 'inspect' | 'inbox-status';
  inboxId: string;
  manifest: string;
  review?: string | undefined;
}

/** Observers read existing native attempts. External acceptance never grants an activation or recovery. */
export interface FleetTransitionRequest {
  operation: 'prepare' | 'apply' | 'recover' | 'observe' | 'observe-prepare' | 'observe-external';
  inboxId: string;
  manifest: string;
  recipientReview: string;
  revision: number;
  review?: string | undefined;
}

export interface FleetTransitionReceipt {
  phase: 'prepared' | 'accepted' | 'aborted' | 'rolled-back';
  review: string;
  hostReview: string;
  nativeReview: string;
  residentReview: string;
  stacks: string[];
  applications: number;
  containers: number;
}

export interface FleetUserPairPreparation {
  commandId: string;
  operation: 'prepare';
}

export interface FleetUserOperatorRequest {
  operation: 'place' | 'inspect-placement';
  commandId: string;
}

export interface FleetUserPairImport {
  commandId: string;
  review: string;
  operation: 'import' | 'inspect';
}

export interface FleetUserPairRequest {
  commandId: string;
  operation: 'execute' | 'observe';
}

export interface FleetUserPairReceipt {
  action: 'apply' | 'restore';
  commandId: string;
  review: string;
  coldReview: string;
  generation: { ownerId: string; epoch: number; ownerPid: number; guardianPid: number; backendPid: number };
}

/** A verified rollback fulfills recover and leaves apply unsuccessful. */
export function fleetTransitionSucceeded(operation: FleetTransitionRequest['operation'], phase: string): boolean {
  return operation === 'observe-external' && phase === 'accepted' ||
    operation === 'observe' && ['accepted', 'aborted', 'rolled-back', 'pending'].includes(phase) ||
    operation === 'observe-prepare' && ['prepared', 'pending'].includes(phase) ||
    operation === 'prepare' && phase === 'prepared' ||
    operation === 'apply' && phase === 'accepted' ||
    operation === 'recover' && phase === 'rolled-back';
}

/** A controller import is selected by ID and digest. Its local file paths stay off Netron. */
export interface FleetReceiverRequest {
  operation: 'review' | 'install' | 'inspect';
  inboxId: string;
  manifest: string;
  review?: string | undefined;
}

export interface FleetReceiverReceipt {
  activationAuthorized: false;
  selected: false;
  phase: 'reviewed' | 'installed';
  inboxId: string;
  receiverArtifact: string;
  previousArtifact?: string;
  review: string;
}

export interface StageFenceRecipient {
  nodeId: string;
  sshFingerprint: string;
  /** Digest of the enrolled host key, host, SSH port, login and daemon port. */
  endpointSha256: string;
}

export interface LegacyStageFenceObservation extends NativeLegacyStageFence, StageFenceRecipient {
  inspectorArtifact: string;
  /** Present only for an observation durably recorded in the controller Fleet journal. */
  record?: { id: string; actorId: string; at: string };
}

export interface StageSelection {
  uid: number; gid: number; homeSha256: string; current: string; revision: number; selectionSha256: string;
}

export interface StageRecoveryRequest { action: 'prepare' | 'finish'; recordId: string; scope: string; observation: NativeLegacyStageFence }
export interface StageRecoveryReceipt {
  recordId: string; scope: string; observation: NativeLegacyStageFence; selection: StageSelection; preparedAt: string;
  decision: { bootId: string; acceptedAt: string; commandOutcome: 'unknown' } | null;
  state: 'prepared' | 'interrupted';
}

export interface RegisteredStageRecoveryReceipt extends StageRecoveryReceipt, StageFenceRecipient {
  inspectorArtifact: string;
  record: NonNullable<LegacyStageFenceObservation['record']>;
}

/** A later confirmed installation cannot tell us how an older dispatch ended. */
export interface KernelReplacement {
  commit: string;
  artifact: string;
  /** Immediate predecessor in the settled native selection when both subsequent slots prove independent installs. */
  interveningArtifact?: string;
  selectionRevision: number;
  backendPid: number;
  ownerPid: number;
  guardianPid: number;
  ownerId: string;
  appsDigest: string;
}

/** A transition of a sealed backend under its existing execution owner. */
export interface KernelRolloutTarget {
  nodeId: string;
  name: string;
  state: 'pending' | 'ready' | 'blocked' | 'current' | 'running' | 'succeeded' | 'failed' | 'rolled-back' | 'uncertain';
  previous: string | null;
  candidate: string | null;
  ownerId: string | null;
  ownerPid: number | null;
  /** Selection observed before handoff. Neither the owner epoch nor a live reading. */
  preflightSelectionRevision?: number;
  /** Reviewed attempts only. Absent on historical plans without cancellation authority. */
  backupOperations?: OperationReceipt[];
  supersession?: KernelReplacement & { observedAt: string; originalReason: string | null };
  reason: string | null;
}

export interface KernelRollout {
  id: string;
  commit: string;
  /** May copy a sealed artifact during preflight. Selection still requires an explicit start. */
  stage?: boolean;
  createdAt: string;
  updatedAt: string;
  state: 'planning' | 'planned' | 'blocked' | 'running' | 'succeeded' | 'failed' | 'uncertain';
  reason: string | null;
  targets: KernelRolloutTarget[];
}
