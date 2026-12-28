/** Install ownership before calling user code, including synchronous factories.
 * Forgetting a key detaches its current waiters without cancelling their result. */
export function joinFlight<T>(
  flights: Map<string, Promise<T>>,
  key: string,
  load: (current: () => boolean) => Promise<T>
): Promise<T> {
  const existing = flights.get(key);
  if (existing) return existing;

  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const current = () => flights.get(key) === pending;
  const pending = promise.finally(() => {
    if (current()) flights.delete(key);
  });
  flights.set(key, pending);
  try {
    resolve(load(current));
  } catch (error) {
    reject(error);
  }
  return pending;
}
