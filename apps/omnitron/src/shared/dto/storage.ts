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

export interface StorageStatus {
  revision: number;
  lastCommitted?: string;
  outstanding?: StorageReservation;
  submitted: boolean;
}

export interface StorageSnapshot {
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
