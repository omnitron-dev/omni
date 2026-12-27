import { createHash } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';
import { visitActiveRounds } from './review-rounds.js';
import { backfillReviewerLoad } from './reviewer-load.js';

/** Run transactionally while every workflow writer is quiescent. Rebuild
 * solely from authoritative rounds, including seats with no inbox delivery. */
export const lumenReviewerLoadMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_013_reviewer_load',
  checksum: createHash('sha256').update(
    'lumen-reviewer-load-v1:corpus128,reviewer256,outstanding,active;pk(corpus,reviewer);' +
    'check(outstanding>=active>=0);backfill-current-and-future-seats'
  ).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_reviewer_load')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('reviewer', 'varchar(256)', c => c.notNull())
      .addColumn('outstanding', 'integer', c => c.notNull())
      .addColumn('active', 'integer', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_reviewer_load_pk', ['corpus', 'reviewer'])
      .addCheckConstraint('lumen_reviewer_load_bounds', sql`outstanding >= active and active >= 0`).execute();
    await visitActiveRounds(db, ({ corpus }, { stages }) => backfillReviewerLoad(db, corpus, stages));
  },
  async down(db) {
    await db.schema.dropTable('lumen_reviewer_load').execute();
  },
};
