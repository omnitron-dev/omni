import { Errors } from '@omnitron-dev/titan/errors';

import { DEFAULT_SCHEDULER_CONFIG } from './scheduler.constants.js';
import type { ISchedulerConfig } from './scheduler.interfaces.js';

type Outcome = 'done' | 'timeout' | 'capacity' | 'cancelled' | { error: unknown };

/**
 * Waiting for an observer and owning its outstanding promise have different lifetimes.
 * Expiry revokes the wait only. A listener can ignore cancellation indefinitely.
 */
export class ObserverBudget {
  readonly timeout: number;
  private readonly limit: number;
  private active = 0;

  constructor(config?: ISchedulerConfig) {
    this.timeout = config?.observerTimeout ?? DEFAULT_SCHEDULER_CONFIG.observerTimeout!;
    this.limit = config?.maxPendingObservers ?? DEFAULT_SCHEDULER_CONFIG.maxPendingObservers!;
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 2_147_483_647) {
      throw Errors.badRequest('observerTimeout must be an integer between 1 and 2147483647 ms');
    }
    if (!Number.isSafeInteger(this.limit) || this.limit < 1) {
      throw Errors.badRequest('maxPendingObservers must be a positive safe integer');
    }
  }

  get pending(): number {
    return this.active;
  }

  invoke(
    callback: () => void | Promise<void>,
    deadline: number,
    signal?: AbortSignal
  ): Outcome | Promise<Outcome> {
    if (signal?.aborted) return 'cancelled';
    if (this.active >= this.limit) return 'capacity';
    if (performance.now() >= deadline) return 'timeout';

    // Reserve before invoking user code, including a re-entrant trigger.
    ++this.active;
    let result: void | Promise<void>;
    try {
      result = callback();
      if (!result || typeof result.then !== 'function') {
        --this.active;
        return 'done';
      }
    } catch (error) {
      --this.active;
      return { error };
    }

    // Detach the wait on abort/deadline. A late rejection still has a handler.
    return new Promise<Outcome>(resolve => {
      let finish: ((outcome: Outcome) => void) | undefined = outcome => {
        finish = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(outcome);
      };
      const abort = () => finish?.('cancelled');
      const ms = Math.ceil(deadline - performance.now());
      const timer = setTimeout(() => finish?.('timeout'), Math.max(1, ms));
      signal?.addEventListener('abort', abort, { once: true });
      // The callback itself may have cancelled its execution before returning.
      if (signal?.aborted) abort();
      else if (ms <= 0) finish('timeout');
      const settle = (outcome: Outcome) => {
        --this.active;
        finish?.(outcome);
      };
      void Promise.resolve(result).then(() => settle('done'), error => settle({ error }));
    });
  }
}
