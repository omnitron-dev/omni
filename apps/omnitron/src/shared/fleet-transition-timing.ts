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

// Only an explicit transport code allows consulting a durable reply after a
// failed CLI invocation. An error message alone does not classify a refusal.
export function transitionTransportCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const { code } = error;
  return code === 408 || code === 'REQUEST_TIMEOUT' || code === 'ETIMEDOUT' ||
    code === 'EPIPE' || code === 'ECONNRESET' ? code : undefined;
}
