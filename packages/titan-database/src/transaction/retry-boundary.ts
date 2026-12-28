import { AsyncLocalStorage } from 'node:async_hooks';
import { detectDialect } from '@kysera/core';
import { isSerializationError, withTransactionRetry as retry } from '@kysera/infra';
import { PostgresAdapter, type Transaction } from 'kysely';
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

// Inspect only failed finalization. A consumer can supply its own copy of
// Kysely. Its Transaction and PostgresAdapter have distinct constructors.
function completingPostgres(trx: unknown): boolean {
  if (!trx || typeof trx !== 'object') return false;
  try {
    const tx = trx as Transaction<unknown>;
    if (tx.isTransaction !== true || typeof tx.getExecutor !== 'function') return false;
    const { adapter } = tx.getExecutor();
    if (adapter instanceof PostgresAdapter || adapter?.constructor?.name === 'PostgresAdapter') return true;
    // Only probe plausible PostgreSQL adapters. Kysera defaults to postgres
    // on an unknown dialect. Standard SQLite, MySQL and MSSQL fail this pair.
    return adapter?.supportsTransactionalDdl === true && adapter.supportsReturning === true &&
      detectDialect(tx) === 'postgres';
  } catch {
    // An unreadable transaction cannot authorize replay or mask the failure.
    return true;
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
  let completed: TRX | undefined;
  let previous: { error: unknown } | undefined;
  const assertReplayable = () => {
    // A hook or a concurrent child may start independent work during backoff
    // or while the next connection is being acquired.
    if (previous && guard.barriers) throw previous.error;
  };
  return storage.run({ guard }, () => retry<TRX, T>({
    transaction() {
      assertReplayable();
      const builder = db.transaction();
      return {
        async execute<R>(callback: (trx: TRX) => Promise<R>) {
          try {
            return await builder.execute(callback);
          } catch (error) {
            if (completingPostgres(completed) && !await postgresAbort(error)) guard.barriers++;
            throw error;
          } finally {
            completed = undefined;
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
        completed = trx;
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
