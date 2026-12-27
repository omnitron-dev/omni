import { createHash } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v11:escalation_fences(corpus128 PK,generation36)',
  'escalation_tasks(corpus128,path1024,stage_id128,round,version,escalate_at,ready_at,due_at)',
  'pk(corpus,path);restrict(corpus,path,version)->workflow_events;idx(corpus,ready_at)',
  'escalation_deliveries(corpus128,path1024,recipient256,stage_id128,round,workflow_version,workflow_seen,sent_at,id36,document_hash64,position)',
  'pk(corpus,recipient,position);unique(corpus,path,round,stage_id,recipient);unique(corpus,recipient,id)',
  'restrict(corpus,path,workflow_version)->workflow_events;idx(corpus,recipient,document_hash,position)',
].join(';');

/** Keep the 010 schedule and its durable read receipts independent. */
export const lumenEscalationMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_011_escalations',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_escalation_fences')
      .addColumn('corpus', 'varchar(128)', c => c.primaryKey())
      .addColumn('generation', 'varchar(36)', c => c.notNull()).execute();
    await db.schema.createTable('lumen_escalation_tasks')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('stage_id', 'varchar(128)', c => c.notNull())
      .addColumn('round', 'integer', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('escalate_at', 'bigint', c => c.notNull())
      .addColumn('ready_at', 'bigint', c => c.notNull())
      .addColumn('due_at', 'bigint', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_escalation_tasks_pk', ['corpus', 'path'])
      .addCheckConstraint('lumen_escalation_schedule', sql`ready_at >= escalate_at and escalate_at >= due_at`)
      .addForeignKeyConstraint('lumen_escalation_task_fk', ['corpus', 'path', 'version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_escalation_due').on('lumen_escalation_tasks').columns(['corpus', 'ready_at']).execute();
    await db.schema.createTable('lumen_escalation_deliveries')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('recipient', 'varchar(256)', c => c.notNull())
      .addColumn('stage_id', 'varchar(128)', c => c.notNull())
      .addColumn('round', 'integer', c => c.notNull())
      .addColumn('workflow_version', 'integer', c => c.notNull())
      .addColumn('workflow_seen', 'integer', c => c.notNull())
      .addColumn('sent_at', 'bigint', c => c.notNull())
      .addColumn('id', 'varchar(36)', c => c.notNull())
      .addColumn('document_hash', 'varchar(64)', c => c.notNull())
      .addColumn('position', 'bigint', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_escalation_pk', ['corpus', 'recipient', 'position'])
      .addUniqueConstraint('lumen_escalation_once', ['corpus', 'path', 'round', 'stage_id', 'recipient'])
      .addUniqueConstraint('lumen_escalation_token', ['corpus', 'recipient', 'id'])
      .addCheckConstraint('lumen_escalation_seen', sql`workflow_seen in (0,1)`)
      .addForeignKeyConstraint('lumen_escalation_delivery_fk', ['corpus', 'path', 'workflow_version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_escalation_document').on('lumen_escalation_deliveries')
      .columns(['corpus', 'recipient', 'document_hash', 'position']).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_escalation_tasks').select('round').executeTakeFirst() ||
      await db.selectFrom('lumen_escalation_deliveries').select('id').executeTakeFirst())
      throw new Error('Cannot discard pending or delivered review escalations');
    await db.schema.dropTable('lumen_escalation_deliveries').execute();
    await db.schema.dropTable('lumen_escalation_tasks').execute();
    await db.schema.dropTable('lumen_escalation_fences').execute();
  },
};
