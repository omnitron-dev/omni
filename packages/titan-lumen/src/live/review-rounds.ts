import type { Kysely } from '@omnitron-dev/titan-database';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';
import { currentStatus, verifyDecision } from './workflow-policy.js';
import { MAX_DECISIONS, stageRecord, type StageRecord } from './stages.js';

/** Bounded historical reconstruction shared by the workload and queue migrations. */
export async function visitActiveRounds(db: Kysely<LumenAuthoringDatabase>,
  visit: (row: WorkflowRow, record: StageRecord) => Promise<void>) {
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
      await visit(decisions[0]!, stageRecord(decisions[0]!.stage_record)!);
    }
    if (documents.length < 64) return;
    cursor = documents.at(-1)!;
  }
}
