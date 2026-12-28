import { AsyncLocalStorage } from 'node:async_hooks';
import { isSerializationError, withTransactionRetry as retry } from '@kysera/infra';
import type { RetryableTransactionSource, TransactionRetryOptions } from '@kysera/infra';

// Share the boundary across copies of the package, as with transactionStorage.
// Each independent retry loop blocks its parent before installing its own scope.
interface RetryScope { guard: { barriers: number }; transaction?: unknown }
const stores = globalThis as unknown as Record<symbol, AsyncLocalStorage<RetryScope> | undefined>;
const storage = stores[Symbol.for('titan:database:transaction-retry/v1')] ??= new AsyncLocalStorage<RetryScope>();

/** Block replay before the first await. Only a confirmed absence of effects
 * can lift this particular barrier. Sibling transactions keep their own. */
export function independentTransaction(): (() => void) | undefined {
  const guard = storage.getStore()?.guard;
  if (!guard) return undefined;
  guard.barriers++;
  let released = false;
  return () => {
    if (!released) guard.barriers--;
    released = true;
  };
}

/** A shared adapter or an enclosing transaction context cannot prove that
 * this work rolls back with the current attempt. */
export function joinedTransaction(trx: unknown): void {
  const scope = storage.getStore();
  if (scope && (!Object.hasOwn(scope, 'transaction') || !Object.is(scope.transaction, trx))) {
    scope.guard.barriers++;
  }
}

/** Delegate classification, timing and retry hooks to Kysera. A separate Titan
 * transaction can already have committed when the enclosing attempt aborts. */
export function withTransactionRetry<TRX, T>(
  db: RetryableTransactionSource<TRX>,
  fn: (trx: TRX) => Promise<T>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  independentTransaction();
  const guard = { barriers: 0 };
  const eligible = options.shouldRetry ?? isSerializationError;
  let previous: { error: unknown } | undefined;
  const assertReplayable = () => {
    // A hook or a concurrent child may start independent work during backoff
    // or while the next connection is being acquired.
    if (previous && guard.barriers) throw previous.error;
  };
  return storage.run({ guard }, () => retry<TRX, T>({
    transaction() {
      assertReplayable();
      return db.transaction();
    },
  }, trx => {
    assertReplayable();
    const attempt: RetryScope = { guard, transaction: trx };
    return storage.run(attempt, async () => {
      try {
        return await fn(trx);
      } finally {
        delete attempt.transaction;
      }
    });
  }, {
    ...options,
    shouldRetry(error) {
      if (guard.barriers) return false;
      if (!eligible(error) || guard.barriers) return false;
      previous = { error };
      return true;
    },
  }));
}
