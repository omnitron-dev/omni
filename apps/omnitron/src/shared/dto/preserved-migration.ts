import type { RuntimeStackScope } from './project.js';

type Pin = Readonly<{ id: string; manifestSha256: string; prepared: string }>;

/** Serializable evidence only. The controller issues the in-process qualification. */
export interface MigrationQualificationPins {
  readonly project: string;
  readonly stack: string;
  readonly nodeId: string;
  readonly sshFingerprint: string;
  readonly selection: string;
  readonly revision: number;
  readonly generations: Readonly<Record<string, string>>;
  readonly incumbent: Pin;
  readonly candidate: Pin;
  readonly recovery: Pin;
  readonly addedMigrations: readonly string[];
  readonly recordSets: readonly string[];
  readonly replayRecordSet: string;
  readonly runId: string;
  readonly probeCommit: string;
  readonly proofDigest: string;
  readonly inputDigest: string;
  readonly approvalSha256?: string;
}

export interface PreservedMigrationRequest extends RuntimeStackScope {
  release: string;
  recoveryRelease: string;
  probeCommit: string;
  /** Optional exact, separately approved handler delta. No host paths on the wire. */
  approval?: string;
  approvalSha256?: string;
}
export interface PlanPreservedMigration extends PreservedMigrationRequest { qaNodeId: string }
export interface ReviewPreservedMigration extends PreservedMigrationRequest { runId: string }
export interface ApplyPreservedMigration extends ReviewPreservedMigration { operationId: string; review: string }
export interface PreservedMigrationStatus extends RuntimeStackScope { operationId: string }

/** Public pins for independent comparison. No local qualification capability,
 * handler source, enrollment authority or owner access is transferred. */
export interface MigrationEnrollment {
  kind: 'preserved-migration-enrollment';
  deploymentAuthorized: false;
  owner: string;
  qualification: MigrationQualificationPins;
  /** SHA-256 of the canonical qualification alone. Not an apply review. */
  digest: string;
}

export interface MigrationPreview extends ReviewPreservedMigration {
  digest: string;
  incumbent: string;
  inventory: string;
  infrastructure: string;
  nodeId: string;
  proofDigest: string;
  addedMigrations: readonly string[];
  replayRecordSet: string;
  applications: string[];
  writers: string[];
  restoreProof: string;
  selection: string;
  revision: number;
  generations: Readonly<Record<string, string>>;
  manifests: Record<'incumbent' | 'candidate' | 'recovery', string>;
  launches: Record<'incumbent' | 'candidate' | 'recovery', string>;
  owner: string;
  dataIdentity: string;
  databases: string[];
  endpointsDigest: string;
  recordSets: readonly string[];
  schemas: { history: string; physical: string; applied: string[]; repairs: { physical: string; rehearsal: string }[] }[];
}

export type MigrationResult = {
  operationId: string; review: string;
  state: 'accepted' | 'returned' | 'cancelled' | 'held';
  step:
    | 'fence' | 'migrate' | 'complete' | 'open-incumbent' | 'open-candidate'
    | 'check-candidate' | 'refence' | 'open-recovery' | 'check-recovery' | 'check-incumbent';
  release?: string;
};

export type MigrationStatus = {
  operationId: string;
  review: string;
  revision: number;
  events: readonly { kind: 'issued' | 'confirmed' | 'refused' | 'selected' | 'finished'; step: string; evidence: string }[];
};
