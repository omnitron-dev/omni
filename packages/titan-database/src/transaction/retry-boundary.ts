import { AsyncLocalStorage } from 'node:async_hooks';
import { isSerializationError, withTransactionRetry as retry } from '@kysera/infra';
import { Kysely, PostgresAdapter } from 'kysely';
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

// Once the callback has succeeded, an error may also come from a log hook
// or the release of an already committed connection. A code on an arbitrary
// Error is insufficient here. Load the optional pg driver only on failure.
async function postgresAbort(error: unknown): Promise<boolean> {
  try {
    const { DatabaseError } = await import('pg');
    return error instanceof DatabaseError && (error.code === '40001' || error.code === '40P01');
  } catch {
    return false;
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
  let completingPostgres = false;
  let previous: { error: unknown } | undefined;
  const assertReplayable = () => {
    // A hook or a concurrent child may start independent work during backoff
    // or while the next connection is being acquired.
    if (previous && guard.barriers) throw previous.error;
  };
  return storage.run({ guard }, () => retry<TRX, T>({
    transaction() {
      assertReplayable();
      completingPostgres = false;
      const builder = db.transaction();
      return {
        async execute<R>(callback: (trx: TRX) => Promise<R>) {
          try {
            return await builder.execute(callback);
          } catch (error) {
            if (completingPostgres && !guard.barriers && !await postgresAbort(error)) guard.barriers++;
            throw error;
          }
        },
      };
    },
  }, trx => {
    assertReplayable();
    const attempt: RetryScope = { guard, transaction: trx };
    return storage.run(attempt, async () => {
      try {
        const result = await fn(trx);
        completingPostgres = trx instanceof Kysely && trx.getExecutor().adapter instanceof PostgresAdapter;
        return result;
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
