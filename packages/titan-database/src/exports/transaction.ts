/**
 * Transaction System Exports
 *
 * @module @omnitron-dev/titan/module/database/transaction
 */

export {
  AutoTransactional,
  runInTransaction,
  runWithTransaction,
  getTransactionContext,
  getCurrentTransaction,
  isInTransactionContext,
  getExecutor,
} from '../transaction/transaction.context.js';
export type { RunInTransactionOptions, TransactionContextData } from '../transaction/transaction.context.js';
export { withPostgresClientTransaction, type PostgresClientTransactionOptions } from '../transaction/postgres-client.js';
