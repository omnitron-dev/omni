import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';
import { visitActiveRounds } from './review-rounds.js';
import { canReassign } from './stages.js';

/** The queue stores no identities or permissions. A new worker resolves both
 * ends of each transfer against the current host directory. */
export const lumenRebalanceMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_014_review_rebalance',
  checksum: createHash('sha256').update(
    'lumen-rebalance-v1:corpus128,path1024,version,ready_at,lease36;pk(corpus,path);' +
    'restrict(corpus,path,version)->workflow_events;index(corpus,ready_at,path);backfill-open-rounds'
  ).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_review_rebalance')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('ready_at', 'bigint', c => c.notNull())
      .addColumn('lease', 'varchar(36)')
      .addPrimaryKeyConstraint('lumen_review_rebalance_pk', ['corpus', 'path'])
      .addForeignKeyConstraint('lumen_review_rebalance_event', ['corpus', 'path', 'version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_review_rebalance_due').on('lumen_review_rebalance')
      .columns(['corpus', 'ready_at', 'path']).execute();
    await visitActiveRounds(db, async ({ corpus, path, version }, round) => {
      if (canReassign(round, version)) await db.insertInto('lumen_review_rebalance')
        .values({ corpus, path, version, ready_at: 0, lease: null }).execute();
    });
  },
  async down(db) {
    await db.schema.dropTable('lumen_review_rebalance').execute();
  },
};
