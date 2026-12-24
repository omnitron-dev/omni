/** Only local, fixed diagnostic labels may cross the worker boundary. They never
 * participate in admission, progress, retries or journal reconciliation. */
export const pairObservationStages = [
  'binding', 'controller', 'processes', 'children', 'attestation', 'inventory', 'membership',
  'release-stop', 'working-start', 'console', 'infrastructure', 'preservation', 'control',
  'restart-snapshot', 'restart-binding', 'restart-source', 'projects', 'final-identity', 'receipt',
] as const;
export type PairObservationStage = typeof pairObservationStages[number];

export function observationFailure(stage: PairObservationStage) {
  return 'Unconfirmed system pair observation [' + stage + ']';
}
