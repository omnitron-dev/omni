import type { ContainerState } from '../../infrastructure/types.js';

export interface ContainerVolumeReading {
  engine: string;
  device: string;
  filesystemId: string;
  availableBytes: number;
  totalBytes: number;
  observedAt: string;
  role: 'minio-data' | 'postgres-data' | 'postgres-wal';
  mount: string;
}

export type VolumeUse = Omit<ContainerVolumeReading, 'device' | 'engine' | 'filesystemId'> &
  Pick<ContainerState, 'service' | 'project' | 'stack' | 'containerId' | 'startedAt'> & { container: string };

export type VolumeGroup = Omit<ContainerVolumeReading, 'role' | 'mount'> & {
  capacityVaries?: true;
  uses: VolumeUse[];
};

export interface StorageHostVolume {
  role: 'vm' | 'backing' | 'scratch';
  device: string;
  totalBytes: number;
  availableBytes: number;
  observedAt: string;
}

/** Byte budgets are PEAK growth including indexes, WAL and temporary copies. */
export interface StorageBatch {
  /** Owner incarnation and local storage policy pinned when the scheduler verified the job's destinations. */
  expectedOwner: string;
  /** Require a new observation of the same destinations before releasing submitted work. */
  observedSettlement?: true;
  /** Durable business version pinned before reservation, required for recovery across owners. */
  jobVersion?: string;
  /** Only the journal that permanently withdraws the ready key can reveal the matching proof. */
  withdrawalDigest?: string;
  /** Reserve a receipt slot until the scheduler acknowledges its own durable commit. */
  retainCommit?: true;
  project: string;
  stack: string;
  job: string;
  /** Stable application-side batch identifier. Reconcile its effects before retrying. */
  batch: string;
  /** Reject a delayed request even after a later batch has completed. */
  revision: number;
  snapshot: string;
  volumes: { service: string; role: VolumeUse['role']; bytes: number }[];
  scratchBytes?: number;
}

export interface StorageScope { project: string; stack: string; job: string }
export interface StorageStatusRequest extends StorageScope {
  /** Exact historical key. An ordinary status read never enumerates receipts. */
  commitKey?: StorageJobKey;
  /** Explicitly pin a newer grant when reading an already settled receipt. */
  commitSuccessor?: string;
  /** Ask the owner to distinguish an unguarded ID from an incomplete release receipt. */
  declineId?: string;
  /** Read the debts against exactly this existing observation. Does not refresh it. */
  headroom?: string;
}
export interface StorageTicket extends StorageScope {
  batch: string;
  token: string;
}
export interface StorageReservation extends StorageTicket {
  observedSettlement?: true;
  owner: string;
  expiresAt: string;
  revision: number;
}
/** Version also binds the principal, authorized input, cursor, destinations and peak estimates. */
export interface StorageJobKey extends StorageScope {
  id: string;
  revision: number;
  version: string;
  owner: string;
}
/** Owner settlement for an evidence-bound submission under the original owner. */
export interface StorageCommitReceipt {
  key: StorageJobKey;
  outcome: 'committed';
  settledRevision: number;
  /** The current grant when acknowledging a historical settlement after owner loss. */
  successor?: string;
}
/** A trusted scheduler attests an irreversible application commit and a
 * durable fence against further effects by the previous generation. */
export interface StorageRecovery extends StorageJobKey {
  outcome: 'committed';
  successor: string;
  fenceDigest: string;
  /** Required when the scheduler assigned an exclusive receiver session. */
  permitDigest?: string;
}
/** Persist before requesting the assignment. Raw session identifiers stay at the receiver. */
export interface StorageRecoveryPermit {
  key: StorageJobKey;
  proofSha256: string;
  review: string;
  effectDigest: string;
  sessionDigest: string;
  successor: string;
  snapshotId: string;
  measuredAt: string;
  expiresAt: string;
  permitId: string;
}
export type StorageRecoveryGuardRequest =
  | { action: 'acquire'; permit: StorageRecoveryPermit }
  | { action: 'release'; permit: StorageRecoveryPermit; recovery: StorageRecovery; snapshot: string };
export type StorageRecoveryReceipt = { permit: StorageRecoveryPermit; digest: string } & (
  | { state: 'assigned' }
  | { state: 'settled' | 'released'; recovery: StorageRecovery }
);
export type StorageSettlement = {
  ticket: StorageTicket;
  outcome: 'committed' | 'rolled-back' | 'cancel-unsubmitted';
  snapshot?: string;
  recovery?: StorageRecovery;
} | {
  outcome: 'declined-ready';
  key: StorageJobKey;
  release?: StorageDeclineRelease;
  proof: string;
  snapshot: string;
  ticket?: StorageReservation;
  submitted: boolean;
  recovery?: never;
};
export interface StoragePressure {
  state: 'paused_capacity';
  reason: 'unknown' | 'changed' | 'expired' | 'busy' | 'insufficient';
  resource: string;
  requiredBytes?: number;
  availableBytes?: number;
}
export type StorageDecision =
  | { state: 'reserved' | 'admitted'; reservation: StorageReservation }
  | StoragePressure;

/** Redacted job state. No authorization token or paths leave the operator API. */
export interface StorageActivity extends StorageScope {
  batch: string;
  lastCommitted?: string;
  measuredAt: string;
  pressure?: StoragePressure;
  phase: 'reserved' | 'submitted' | 'reconcile' | 'paused_capacity';
}

/** A durable exclusion for one accounting namespace. Never a storage ticket. */
export interface StorageDeclineGuard {
  id: string;
  owner: string;
  revision: number;
  versionDigest: string;
  /** Independent UUIDv4 saved by the trusted scheduler before acquisition. */
  attemptId: string;
  guardId: string;
  topology: string;
}
export interface StorageDeclineCompletion {
  result: 'declined-unapproved' | 'approval-won';
  /** Digest of the independently retained application decision. */
  receiptDigest: string;
}
/** Independently retained owner acknowledgement. The release time never advances. */
export interface StorageDeclineRelease {
  lastDeclineGuard: StorageDeclineGuard & StorageDeclineCompletion;
  declineAfterMs: number;
}
export type StorageDeclineGuardRequest = { key: StorageJobKey; snapshot: string; attemptId: string } & (
  { action: 'acquire' } |
  ({ action: 'release'; guardId: string; recovery?: { successor: string; fenceDigest: string } } & StorageDeclineCompletion)
);
export interface StorageStatus {
  recoveryPermitDigest?: string;
  /** Owner commit boundary. A new observation for settlement must be strictly later. */
  recoveryAcquiredMs?: number;
  /** Private projection in observation order, one amount per distinct capacity. */
  headroom?: { snapshot: string; checkedAt: string; digest: string; heldBytes: number[] };
  /** Only for a declineId query. This observation floor can advance after release. */
  declineCheck?: { id: string; released: boolean; sampledAfterMs: number };
  declineGuard?: StorageDeclineGuard;
  lastDeclineGuard?: StorageDeclineGuard & StorageDeclineCompletion;
  /** Immutable owner-clock timestamp of lastDeclineGuard. */
  declineAfterMs?: number;
  revision: number;
  lastCommitted?: string;
  outstanding?: StorageReservation;
  submitted: boolean;
  /** Commitment only. Reading an outstanding ticket cannot produce the missing business version. */
  outstandingVersionDigest?: string;
  outstandingRetainCommit?: true;
  commitReceipt?: StorageCommitReceipt;
  outstandingTopology?: string;
  withdrawalDigest?: string;
  recovered?: StorageRecovery;
  declined?: StorageJobKey & { withdrawalDigest: string };
}

export interface StorageSnapshot {
  /** The owner can reserve space for an addressable settlement receipt. */
  commitReceipts?: true;
  /** The owner supports closing an unused revision without issuing a reservation. */
  readyDecline?: true;
  id: string;
  owner: string;
  measuredAt: string;
  expiresAt: string;
  volumes: VolumeGroup[];
  host: StorageHostVolume[];
  gaps: string[];
  /** Measurements never confirm successful writes or bucket authorization. */
  writeVerified: false;
}
