// A failed forward observation can be followed by an automatic return.
// Give the lease enough time for both before its watchdog stops the command.
const minute = 60_000;
const observation = 15 * minute;
const operator = 2 * observation + 5 * minute;
const inspection = 5 * minute;
const rpc = operator + 2 * inspection + 5 * minute;

export const fleetTransitionTiming = Object.freeze({
  observation, operator, inspection, rpc, client: rpc + minute,
});

// One transfer can retry once on a known failure before promotion. These
// are caller wait budgets only, never an extension of the machine lease,
// an execution fence or the period in which an operation may be issued.
export const uploadAttempts = 2;
// Even without a transfer the receiver can verify both retained trees,
// their native protocols and the original archive under the same lease.
// The RPC must leave time for local validation inside the Xec deadline.
export const receiverInspectionTiming = Object.freeze({ rpc: 28 * minute, client: 30 * minute });
export function uploadDeadlineMs(bytes: number): number {
  return 60_000 + Math.ceil(bytes / (32 * 1024)) * 1000;
}

export function archiveTiming(kind: 'receiver' | 'operator' | 'placement', bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 2 * 1024 ** 3)
    throw Error('Expected a verified native archive size');
  // Keep the original non-transfer budgets for admission, verification
  // and extraction. Leave time for CLI work outside the daemon request.
  const base = kind === 'receiver' ? 30 * minute : kind === 'operator' ? 28 * minute : fleetTransitionTiming.client;
  const requestTimeout = base + uploadAttempts * uploadDeadlineMs(bytes);
  return { rpc: requestTimeout, client: requestTimeout + 2 * minute };
}

// Only an explicit transport code allows consulting a durable reply after a
// failed CLI invocation. An error message alone does not classify a refusal.
export function transitionTransportCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const { code } = error;
  return code === 408 || code === 'REQUEST_TIMEOUT' || code === 'ETIMEDOUT' ||
    code === 'EPIPE' || code === 'ECONNRESET' ? code : undefined;
}
