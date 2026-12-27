import type { RuntimeStackScope } from './project.js';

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

export type MigrationStatus = {
  operationId: string;
  review: string;
  revision: number;
  events: readonly { kind: 'issued' | 'confirmed' | 'refused' | 'selected' | 'finished'; step: string; evidence: string }[];
};
