import type { AuthenticationClient } from '../auth/client.js';
import { MiddlewareStage, type ClientMiddlewareContext, type IMiddlewareManager } from '../middleware/types.js';

/** The auth client can be supplied solely to the error middleware. Capture
 * its revision before the first await, even in that registration mode. */
export function captureSession(
  ctx: ClientMiddlewareContext,
  auth: AuthenticationClient | undefined,
  pipeline: IMiddlewareManager,
): () => boolean {
  let read: (() => number) | undefined;
  if (auth) {
    read = () => auth.getSessionRevision();
  } else {
    for (const { middleware } of pipeline.getMiddleware(ctx.service, ctx.method, MiddlewareStage.ERROR)) {
      if ('getSessionRevision' in middleware && typeof middleware.getSessionRevision === 'function') {
        read = middleware.getSessionRevision as () => number;
        break;
      }
    }
  }
  if (!read) return () => true;
  const revision = read();
  ctx.metadata.set('auth:revision', revision);
  return () => read() === revision;
}

/** Await an operation without retaining the abort listener after settlement. */
export function abortable<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation();
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      operation().then(
        value => { cleanup(); if (signal.aborted) reject(signal.reason); else resolve(value); },
        error => { cleanup(); reject(signal.aborted ? signal.reason : error); }
      );
    } catch (error) {
      cleanup();
      reject(signal.aborted ? signal.reason : error);
    }
  });
}

function validateTimeout(timeout: number): void {
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2 ** 31 - 1) {
    throw new RangeError('Invocation timeout must be between 0 and 2147483647 milliseconds');
  }
}

/** Own calls from middleware entry until settlement, even before a packet exists. */
export class InvocationGroup {
  private active = new Set<AbortController>();

  cancel(reason: Error): void {
    // Synchronous abort listeners may open a fresh connection.
    const previous = this.active;
    this.active = new Set();
    for (const controller of previous) controller.abort(reason);
  }

  begin(timeout: number, timeoutError: (limit: number) => Error, parent?: AbortSignal) {
    parent?.throwIfAborted();
    validateTimeout(timeout);
    const controller = new AbortController();
    const active = this.active;
    active.add(controller);
    const onAbort = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', onAbort, { once: true });
    const start = performance.now();
    const expire = () => controller.abort(timeoutError(timeout));
    let timer = setTimeout(expire, timeout);
    return {
      signal: controller.signal,
      // A middleware may tighten the total budget. It cannot restart the clock.
      check(limit = timeout) {
        controller.signal.throwIfAborted();
        validateTimeout(limit);
        const elapsed = performance.now() - start;
        if (limit < timeout) {
          clearTimeout(timer);
          timeout = limit;
          timer = setTimeout(expire, Math.max(1, Math.ceil(timeout - elapsed)));
        }
        if (elapsed >= timeout) expire();
        controller.signal.throwIfAborted();
        return timeout;
      },
      dispose() {
        active.delete(controller);
        clearTimeout(timer);
        parent?.removeEventListener('abort', onAbort);
      },
    };
  }
}

export function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
