import { STORAGE_EXPANSION, hasReviewedStorageBody, hasStorageRollbackWriter } from './storage-schema-compatibility.js';
import { migration as storageAlert } from './migrations/018_host_storage_alert.js';
import { migration as metricsMigration } from './migrations/015_persistent_metrics.js';
import { migration as clusterMigration } from './migrations/016_cluster_lease.js';
import { migration } from './migrations/014_replication_receipts.js';
import { migration as pipelineAdmission } from './migrations/017_pipeline_admission.js';

/**
 * Reviewed backward-compatible expansions, not an inference from a filename.
 * Destructive or locally reinterpreted migrations require a separate rollout.
 */
export const MASTER_SCHEMA_EXPANSIONS = [{
  name: migration.name,
  checksum: migration.checksum!,
  summary: 'Add a receipt outcome with an unverified default; existing writers and readers remain valid.',
}, {
  name: metricsMigration.name,
  checksum: metricsMigration.checksum!,
  summary: 'Add Titan metric history and indexes; existing tables and receipts are unchanged.',
}, {
  name: clusterMigration.name,
  checksum: clusterMigration.checksum!,
  summary: 'Add PostgreSQL-authoritative coordination leases; existing application tables and owners are unchanged.',
}, {
  name: pipelineAdmission.name,
  checksum: pipelineAdmission.checksum!,
  summary: 'Add nullable pipeline admission JSONB. Existing writers omit it; rollback retains the column and all command, review and recovery receipts.',
}, {
  // The reviewed body only lowers the vacuum thresholds on uncustomized
  // tables. Neither binary relies on the storage parameters for correctness.
  name: '019_retention_vacuum',
  checksum: 'cb5337ed1cba23725665e0d3206edbb77efe466836368bea094fe6effeec6e8a',
  summary: 'Tune PostgreSQL vacuum thresholds for metrics, logs and sync receipts. Existing data, table layouts and explicit operator policy are preserved. The tuning survives binary rollback.',
}];

/** Older coordinators inspect the registry without a rollback identity. They can still plan the
 * original expansions, but only a qualified 017 writer may own alert traffic through 018. */
export async function masterExpansionPolicies(target: string, rollback?: string) {
  if (!rollback || storageAlert.checksum !== STORAGE_EXPANSION.masterChecksum ||
      !await hasStorageRollbackWriter(rollback) || !await hasReviewedStorageBody(target)) return MASTER_SCHEMA_EXPANSIONS;
  return [...MASTER_SCHEMA_EXPANSIONS, { name: storageAlert.name, checksum: storageAlert.checksum,
    summary: 'Add alert provenance, preserve ambiguous historic origins, and seed the storage rule with a qualified rollback writer.' }];
}
