import { createHash } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';
import { currentStatus, verifyDecision } from './workflow-policy.js';
import { MAX_DECISIONS, stageRecord } from './stages.js';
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
    const heads = db.selectFrom('lumen_documents as d')
      .innerJoin('lumen_workflow_events as w', join => join.onRef('d.corpus', '=', 'w.corpus')
        .onRef('d.path', '=', 'w.path')
        .on(eb => eb('w.version', '=', eb.selectFrom('lumen_workflow_events as last')
          .whereRef('last.corpus', '=', 'd.corpus').whereRef('last.path', '=', 'd.path')
          .select('last.version').orderBy('last.version', 'desc').limit(1))))
      .where('w.stage_record', 'is not', null)
      .where('w.action', 'in', ['submit', 'approve', 'reassign', 'delegate'])
      .select(['d.corpus', 'd.path', 'd.revision', 'd.hash'])
      .orderBy('d.corpus').orderBy('d.path').limit(64);
    let cursor: { corpus: string; path: string } | undefined;
    for (;;) {
      const previous = cursor;
      const documents = await (previous ? heads.where(eb => eb.or([
        eb('d.corpus', '>', previous.corpus),
        eb.and([eb('d.corpus', '=', previous.corpus), eb('d.path', '>', previous.path)]),
      ])) : heads).execute();
      for (const document of documents) {
        const { corpus, path } = document;
        const decisions = await db.selectFrom('lumen_workflow_events').where('corpus', '=', corpus)
          .where('path', '=', path).selectAll().orderBy('version', 'desc').limit(MAX_DECISIONS).execute();
        verifyDecision(decisions, 0);
        if (currentStatus(decisions[0], Number(document.revision), document.hash) !== 'submitted') continue;
        await backfillReviewerLoad(db, corpus, stageRecord(decisions[0]!.stage_record)!.stages);
      }
      if (documents.length < 64) return;
      cursor = documents.at(-1)!;
    }
  },
  async down(db) {
    await db.schema.dropTable('lumen_reviewer_load').execute();
  },
};
