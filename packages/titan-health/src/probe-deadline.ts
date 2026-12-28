/** A timed-out driver request can still hold a connection. Track only
 * abandoned calls, leaving concurrent, on-time reads independent. */
export interface ProbeScope {
  client: object;
  abandoned: WeakMap<object, number>;
}

export const PROBE_PENDING = new Error('A previous health check is still pending');
export const PROBE_CANCELLED = new Error('Health check cancelled');

export function runProbe<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string | Error = 'Health check timed out',
  signal?: AbortSignal,
  scope?: ProbeScope
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutError = () => typeof timeoutMessage === 'string' ? new Error(timeoutMessage) : timeoutMessage;
    if (signal?.aborted) {
      reject(PROBE_CANCELLED);
      return;
    }
    if (scope?.abandoned.has(scope.client)) {
      reject(PROBE_PENDING);
      return;
    }
    let started = false;
    let expired = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', expire);
    };
    const expire = () => {
      if (expired) return;
      expired = true;
      cleanup();
      if (started && scope) {
        const { client, abandoned } = scope;
        abandoned.set(client, (abandoned.get(client) ?? 0) + 1);
      }
      reject(signal?.aborted ? PROBE_CANCELLED : timeoutError());
    };
    const timer = setTimeout(expire, timeoutMs);
    signal?.addEventListener('abort', expire, { once: true });
    // Keep the driver's settlement handler even after the caller has left.
    // Never append waiters to the abandoned promise on later polls.
    const finish = () => {
      if (!expired) cleanup();
      else if (scope) {
        const { client, abandoned } = scope;
        const count = abandoned.get(client) ?? 0;
        if (count <= 1) abandoned.delete(client);
        else abandoned.set(client, count - 1);
      }
    };
    queueMicrotask(() => {
      if (expired) return;
      // Another caller can abort between admission and this dispatch.
      if (scope?.abandoned.has(scope.client)) {
        cleanup();
        reject(PROBE_PENDING);
        return;
      }
      started = true;
      try {
        Promise.resolve(operation()).then(
          result => { finish(); resolve(result); },
          error => { finish(); reject(error); }
        );
      } catch (error) {
        finish();
        reject(error);
      }
    });
  });
}
