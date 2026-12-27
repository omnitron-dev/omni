import { createHash } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v10:reminder_tasks(corpus128,path1024,recipient256,stage_id128,round,version,remind_at,ready_at,due_at)',
  'pk(corpus,path,recipient);restrict(corpus,path,version)->workflow_events;idx(corpus,ready_at);idx(corpus,recipient)',
  'reminder_deliveries(corpus128,path1024,recipient256,stage_id128,round,workflow_version,workflow_seen,sent_at,id36,document_hash64,position)',
  'pk(corpus,recipient,position);unique(corpus,path,round,stage_id,recipient);unique(corpus,recipient,id)',
  'restrict(corpus,path,workflow_version)->workflow_events;idx(corpus,recipient,document_hash,position)',
].join(';');

/** Leave existing inbox pointers, cursor tokens and read receipts untouched. */
export const lumenReminderMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_010_reminders',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_reminder_tasks')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('recipient', 'varchar(256)', c => c.notNull())
      .addColumn('stage_id', 'varchar(128)', c => c.notNull())
      .addColumn('round', 'integer', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('remind_at', 'bigint', c => c.notNull())
      .addColumn('ready_at', 'bigint', c => c.notNull())
      .addColumn('due_at', 'bigint', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_reminder_tasks_pk', ['corpus', 'path', 'recipient'])
      .addCheckConstraint('lumen_reminder_schedule', sql`ready_at >= remind_at and remind_at < due_at`)
      .addForeignKeyConstraint('lumen_reminder_task_fk', ['corpus', 'path', 'version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_reminder_due').on('lumen_reminder_tasks').columns(['corpus', 'ready_at']).execute();
    await db.schema.createIndex('lumen_reminder_owner').on('lumen_reminder_tasks').columns(['corpus', 'recipient']).execute();
    await db.schema.createTable('lumen_reminder_deliveries')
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
      .addPrimaryKeyConstraint('lumen_reminder_pk', ['corpus', 'recipient', 'position'])
      .addUniqueConstraint('lumen_reminder_once', ['corpus', 'path', 'round', 'stage_id', 'recipient'])
      .addUniqueConstraint('lumen_reminder_token', ['corpus', 'recipient', 'id'])
      .addCheckConstraint('lumen_reminder_seen', sql`workflow_seen in (0,1)`)
      .addForeignKeyConstraint('lumen_reminder_delivery_fk', ['corpus', 'path', 'workflow_version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_reminder_document').on('lumen_reminder_deliveries')
      .columns(['corpus', 'recipient', 'document_hash', 'position']).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_reminder_tasks').select('round').executeTakeFirst() ||
      await db.selectFrom('lumen_reminder_deliveries').select('id').executeTakeFirst())
      throw new Error('Cannot discard pending or delivered review reminders');
    await db.schema.dropTable('lumen_reminder_deliveries').execute();
    await db.schema.dropTable('lumen_reminder_tasks').execute();
  },
};
