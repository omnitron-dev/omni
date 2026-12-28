/**
 * Environment-neutral debug logger for the shared HTTP-core primitives.
 *
 * titan passes its `ILogger` (structurally compatible — its `debug(message)`
 * overload satisfies this), while netron-browser relies on the `debug` flag and
 * the console fallback. Kept dependency-free so the package works unchanged in
 * both Node and the browser.
 */
export interface HttpCoreLogger {
  debug(obj: object, msg?: string, ...args: any[]): void;
  debug(msg: string, ...args: any[]): void;
  warn(obj: object, msg?: string, ...args: any[]): void;
  warn(msg: string, ...args: any[]): void;
}

// Observers cannot change a committed result or turn a refusal into another
// request. In particular a void callback can still be an async function.
export function observe(callback: () => unknown): void {
  try {
    const result = callback();
    if (result != null) void Promise.resolve(result).catch(() => {});
  } catch {
    // Diagnostics must not change request delivery.
  }
}
