import { createHash, randomUUID } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import { sha256 } from './channels.js';
import type { InboxRow, LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v8:inbox_heads(corpus:varchar128,recipient:varchar256,position:bigint);pk(corpus,recipient)',
  'inbox(corpus:varchar128,recipient:varchar256,position:bigint,id:varchar36,path:varchar1024,document_hash:varchar64)',
  'notification_id:int? xor workflow_version:int?+workflow_seen:int?;pk(corpus,recipient,position);unique(corpus,recipient,id)',
  'unique+restrict(corpus,path,recipient,notification_id)->notifications',
  'unique(corpus,path,workflow_version,recipient);restrict(corpus,path,workflow_version)->workflow_events',
  'index(corpus,recipient,document_hash,position);backfill(006)by(created_at,path,id)',
].join(';');

export const lumenInboxMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_008_inbox',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_inbox_heads')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('recipient', 'varchar(256)', c => c.notNull())
      .addColumn('position', 'bigint', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_inbox_heads_pk', ['corpus', 'recipient']).execute();
    await db.schema.createTable('lumen_inbox')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('recipient', 'varchar(256)', c => c.notNull())
      .addColumn('position', 'bigint', c => c.notNull())
      .addColumn('id', 'varchar(36)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('document_hash', 'varchar(64)', c => c.notNull())
      .addColumn('notification_id', 'integer')
      .addColumn('workflow_version', 'integer')
      .addColumn('workflow_seen', 'integer')
      .addPrimaryKeyConstraint('lumen_inbox_pk', ['corpus', 'recipient', 'position'])
      .addUniqueConstraint('lumen_inbox_token', ['corpus', 'recipient', 'id'])
      .addUniqueConstraint('lumen_inbox_notification', ['corpus', 'path', 'recipient', 'notification_id'])
      .addUniqueConstraint('lumen_inbox_workflow', ['corpus', 'path', 'workflow_version', 'recipient'])
      .addCheckConstraint('lumen_inbox_type', sql`
        (notification_id is not null and workflow_version is null and workflow_seen is null)
        or (notification_id is null and workflow_version is not null and workflow_seen is not null and workflow_seen in (0,1))`)
      .addForeignKeyConstraint('lumen_inbox_notification_fk', ['corpus', 'path', 'recipient', 'notification_id'],
        'lumen_notifications', ['corpus', 'path', 'recipient', 'id'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_inbox_workflow_fk', ['corpus', 'path', 'workflow_version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_inbox_document').on('lumen_inbox')
      .columns(['corpus', 'recipient', 'document_hash', 'position']).execute();

    // Existing messages keep their exact read state and body in 006. Scan a
    // fixed number at a time, with a deterministic tie-break for old clocks.
    const ordered = db.selectFrom('lumen_notifications as n')
      .innerJoin('lumen_discussion_actions as a', join => join
        .onRef('a.corpus', '=', 'n.corpus').onRef('a.path', '=', 'n.path')
        .onRef('a.thread_id', '=', 'n.thread_id').onRef('a.version', '=', 'n.version'))
      .select(['n.corpus', 'n.recipient', 'n.path', 'n.id', 'a.created_at'])
      .orderBy('n.corpus').orderBy('n.recipient').orderBy('a.created_at').orderBy('n.path').orderBy('n.id').limit(64);
    let page = ordered, previous: InboxRow | undefined;
    while (true) {
      const rows = await page.execute();
      if (!rows.length) break;
      const pointers: InboxRow[] = [];
      for (const { corpus, recipient, path, id } of rows) {
        const position: number = previous && previous.corpus === corpus && previous.recipient === recipient
          ? previous.position + 1 : 1;
        previous = { corpus, recipient, position, path, id: randomUUID(), document_hash: sha256(path),
          notification_id: id, workflow_version: null, workflow_seen: null };
        pointers.push(previous);
      }
      await db.insertInto('lumen_inbox').values(pointers).execute();
      if (rows.length < 64) break;
      const last = rows.at(-1)!;
      page = ordered.where(sql<boolean>`(n.corpus,n.recipient,a.created_at,n.path,n.id) >
        (${last.corpus},${last.recipient},${last.created_at},${last.path},${last.id})`);
    }
    await db.insertInto('lumen_inbox_heads').columns(['corpus', 'recipient', 'position'])
      .expression(db.selectFrom('lumen_inbox').select(eb =>
        ['corpus', 'recipient', eb.fn.max('position').as('position')]).groupBy(['corpus', 'recipient'])).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_inbox').select('id').where('workflow_version', 'is not', null).executeTakeFirst())
      throw new Error('Cannot discard private workflow notifications');
    await db.schema.dropTable('lumen_inbox').execute();
    await db.schema.dropTable('lumen_inbox_heads').execute();
  },
};
