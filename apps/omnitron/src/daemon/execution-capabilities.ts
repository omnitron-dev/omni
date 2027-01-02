/** Semantic owner contracts, independent of the private RPC envelope version. */
export type ExecutionCapabilities = Readonly<Record<string, number>>;

// This contract includes durable stack intent, admission fences and confirmed
// process exit. Merely having an RPC with the same name is not sufficient.
// Runtime resolution v2 requires SDK writers to respect migration admission
// and durable source holds; v1 clients must not switch dependencies online.
export const REQUIRED_OWNER_CAPABILITIES: ExecutionCapabilities = Object.freeze({ stackControl: 1 });
// Only overlap needs these contracts. Confirm both retirement and the
// installed return path before admitting even the first passive child.
// Version 2 fences both directions and admits a fresh passive generation
// on a previously delegated slot. A one-way owner cannot promise rollback.
export const STANDBY_OWNER_CAPABILITIES: ExecutionCapabilities = Object.freeze({
  ...REQUIRED_OWNER_CAPABILITIES, installedStandby: 2, installedStackStart: 1, stoppedStackReconciliation: 1,
});
export const OWNER_CAPABILITIES: ExecutionCapabilities = Object.freeze({
  ...STANDBY_OWNER_CAPABILITIES, processPoolResize: 1, applicationTopology: 1, executionScopes: 1,
  applicationRuntimeResolution: 2, sourceRefresh: 1, sourceWatchSuspension: 1, sourceWatchRenewal: 1, rollbackFacts: 1,
  readinessFailureSamples: 1, internalServiceObservation: 1,
});

export function readExecutionCapabilities(value: unknown): ExecutionCapabilities {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid execution capability declaration');
  const entries = Object.entries(value);
  if (entries.length > 64 || entries.some(([key, version]) =>
    !/^[a-zA-Z][a-zA-Z0-9.-]{0,63}$/.test(key) || !Number.isSafeInteger(version) || version < 1)) {
    throw new Error('Invalid execution capability declaration');
  }
  return Object.fromEntries(entries) as ExecutionCapabilities;
}

export function assertExecutionCapabilities(available: unknown, required: ExecutionCapabilities, operation = 'Backend activation'): void {
  const actual = readExecutionCapabilities(available);
  const missing = Object.entries(required).filter(([key, version]) => actual[key] !== version);
  if (missing.length) throw new Error(
    `Execution owner lacks required capabilities: ${missing.map(([key, version]) => `${key}@${version}`).join(', ')}. ` +
    `${operation} is refused before changing runtime state. Prepare an owner transition and rollback; replacing the owner requires an application restart.`,
  );
}
