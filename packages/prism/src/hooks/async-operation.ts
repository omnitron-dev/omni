export const defaultRetryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 30000);

/** Only retry the operation. Observers can fail after a server has committed a write. */
export async function runWithRetry<T>(
  run: () => Promise<T>,
  current: () => boolean,
  retry: number | boolean,
  retryDelay: number | ((attempt: number) => number)
): Promise<T> {
  const retries = retry === true ? 3 : retry === false ? 0 : retry;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!current() || !(attempt < retries)) throw error;
      const delay = typeof retryDelay === 'function' ? retryDelay(attempt) : retryDelay;
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      if (!current()) throw error;
    }
  }
}

/** Settle every registered observer in order, then propagate the first error. */
export async function notify(observers: Array<() => void | Promise<void>>) {
  let first: { error: unknown } | undefined;
  for (const observe of observers) {
    try { await observe(); }
    catch (error) { first ??= { error }; }
  }
  if (first) throw first.error;
}
