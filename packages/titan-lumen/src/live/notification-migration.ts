import { createHash } from 'node:crypto';
import { sql } from '@omnitron-dev/titan-database';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v6:discussions+mentions:text:null;discussion_actions+mentions:text:null',
  'notifications(corpus:varchar128,path:varchar1024,recipient:varchar256,id:int,thread_id:int,version:int,kind:varchar16,seen:int);not-null',
  'pk(corpus,path,recipient,id);unique(corpus,path,thread_id,version,recipient)',
  'index(corpus,path,recipient,seen,id);fk(corpus,path,thread_id,version)->actions(restrict)',
  'actions-index(corpus,path,thread_id,author) where reply is not null',
].join(';');

export const lumenNotificationMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_006_notifications',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.alterTable('lumen_discussions').addColumn('mentions', 'text').execute();
    await db.schema.alterTable('lumen_discussion_actions').addColumn('mentions', 'text').execute();
    await db.schema.createTable('lumen_notifications')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('recipient', 'varchar(256)', c => c.notNull())
      .addColumn('id', 'integer', c => c.notNull())
      .addColumn('thread_id', 'integer', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('kind', 'varchar(16)', c => c.notNull())
      .addColumn('seen', 'integer', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_notifications_pk', ['corpus', 'path', 'recipient', 'id'])
      .addUniqueConstraint('lumen_notifications_delivery', ['corpus', 'path', 'thread_id', 'version', 'recipient'])
      .addForeignKeyConstraint('lumen_notifications_action_fk', ['corpus', 'path', 'thread_id', 'version'],
        'lumen_discussion_actions', ['corpus', 'path', 'thread_id', 'version'], c => c.onDelete('restrict'))
      .execute();
    await db.schema.createIndex('lumen_notifications_seen').on('lumen_notifications')
      .columns(['corpus', 'path', 'recipient', 'seen', 'id']).execute();
    await db.schema.createIndex('lumen_discussion_participants').on('lumen_discussion_actions')
      .columns(['corpus', 'path', 'thread_id', 'author']).where(sql<boolean>`reply is not null`).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_notifications').select('id').executeTakeFirst())
      throw new Error('Cannot discard private Lumen notifications');
    await db.schema.dropIndex('lumen_discussion_participants').execute();
    await db.schema.dropTable('lumen_notifications').execute();
    await db.schema.alterTable('lumen_discussion_actions').dropColumn('mentions').execute();
    await db.schema.alterTable('lumen_discussions').dropColumn('mentions').execute();
  },
};
