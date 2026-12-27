import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

// An explicit schema contract supplies a stable digest. Runtime DI never applies DDL.
const contract = 'lumen-authoring-v1:documents(corpus:varchar128,path:varchar1024,revision:bigint,content:text,bytes:bigint,hash:varchar64,access:varchar128,updated:varchar32,author:varchar256,origin:varchar16,seed:varchar64);pk(corpus,path);revisions(same-without-origin-seed);pk(corpus,path,revision);fk(corpus,path)->documents(restrict);all-not-null';

export const lumenAuthoringMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_001_durable_authoring',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_documents')
      .addColumn('corpus', 'varchar(128)', column => column.notNull())
      .addColumn('path', 'varchar(1024)', column => column.notNull())
      .addColumn('revision', 'bigint', column => column.notNull())
      .addColumn('content', 'text', column => column.notNull())
      .addColumn('bytes', 'bigint', column => column.notNull())
      .addColumn('hash', 'varchar(64)', column => column.notNull())
      .addColumn('access', 'varchar(128)', column => column.notNull())
      .addColumn('updated', 'varchar(32)', column => column.notNull())
      .addColumn('author', 'varchar(256)', column => column.notNull())
      .addColumn('origin', 'varchar(16)', column => column.notNull())
      .addColumn('seed', 'varchar(64)', column => column.notNull())
      .addPrimaryKeyConstraint('lumen_documents_pk', ['corpus', 'path']).execute();
    await db.schema.createTable('lumen_document_revisions')
      .addColumn('corpus', 'varchar(128)', column => column.notNull())
      .addColumn('path', 'varchar(1024)', column => column.notNull())
      .addColumn('revision', 'bigint', column => column.notNull())
      .addColumn('content', 'text', column => column.notNull())
      .addColumn('bytes', 'bigint', column => column.notNull())
      .addColumn('hash', 'varchar(64)', column => column.notNull())
      .addColumn('access', 'varchar(128)', column => column.notNull())
      .addColumn('updated', 'varchar(32)', column => column.notNull())
      .addColumn('author', 'varchar(256)', column => column.notNull())
      .addPrimaryKeyConstraint('lumen_document_revisions_pk', ['corpus', 'path', 'revision'])
      .addForeignKeyConstraint('lumen_document_revisions_document_fk', ['corpus', 'path'], 'lumen_documents', ['corpus', 'path'], constraint => constraint.onDelete('restrict')).execute();
  },
  async down(db) {
    await db.schema.dropTable('lumen_document_revisions').execute();
    await db.schema.dropTable('lumen_documents').execute();
  },
};

// Old revisions lack an exact edit range. Never infer one by differencing their text.
const ranges = 'lumen-authoring-v2:ranges(corpus:varchar128,path:varchar1024,revision:bigint,author:varchar256,operation_id:varchar128,start_offset:integer,end_offset:integer,request_hash:varchar64);pk(corpus,path,revision);unique(corpus,path,author,operation_id);fk(corpus,path,revision)->revisions(restrict);all-not-null';

export const lumenCollaborationMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_002_collaboration',
  checksum: createHash('sha256').update(ranges).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_document_ranges')
      .addColumn('corpus', 'varchar(128)', column => column.notNull())
      .addColumn('path', 'varchar(1024)', column => column.notNull())
      .addColumn('revision', 'bigint', column => column.notNull())
      .addColumn('author', 'varchar(256)', column => column.notNull())
      .addColumn('operation_id', 'varchar(128)', column => column.notNull())
      .addColumn('start_offset', 'integer', column => column.notNull())
      .addColumn('end_offset', 'integer', column => column.notNull())
      .addColumn('request_hash', 'varchar(64)', column => column.notNull())
      .addPrimaryKeyConstraint('lumen_document_ranges_pk', ['corpus', 'path', 'revision'])
      .addUniqueConstraint('lumen_document_ranges_op', ['corpus', 'path', 'author', 'operation_id'])
      .addForeignKeyConstraint('lumen_document_ranges_revision_fk', ['corpus', 'path', 'revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], constraint => constraint.onDelete('restrict')).execute();
  },
  async down(db) {
    await db.schema.dropTable('lumen_document_ranges').execute();
  },
};

// Restoration shares the exact range ledger, operation namespace and FK.
// Legacy writes and all previous records retain their original digest format.
export const lumenRevisionHistoryMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_003_revision_history',
  checksum: createHash('sha256').update('lumen-authoring-v3:ranges+restored_from:bigint:null').digest('hex'),
  async up(db) {
    await db.schema.alterTable('lumen_document_ranges').addColumn('restored_from', 'bigint').execute();
  },
  async down(db) {
    const used = await db.selectFrom('lumen_document_ranges').select('revision')
      .where('restored_from', 'is not', null).executeTakeFirst();
    if (used) throw new Error('Cannot remove Lumen restoration provenance from committed revisions');
    await db.schema.alterTable('lumen_document_ranges').dropColumn('restored_from').execute();
  },
};

const discussions = [
  'lumen-authoring-v4:documents+discussion_revision:bigint:null',
  'discussions(corpus:varchar128,path:varchar1024,id:int,version:int,author:varchar256,created_at:bigint,updated_at:bigint,body:text,resolved:int,reply_count:int,created_revision:bigint,anchor_revision:bigint,quote:text,start_offset:int?,end_offset:int?)',
  'pk(corpus,path,id);index(corpus,path,resolved,id);fk(created_revision,anchor_revision)->revisions(restrict)',
  'index(corpus,path,start_offset)where start_offset is not null',
  'discussion_actions(corpus:varchar128,path:varchar1024,thread_id:int,version:int,author:varchar256,operation_id:varchar128,request_hash:varchar64,revision:bigint,anchor_revision:bigint,created_at:bigint,reply:text?)',
  'pk(corpus,path,thread_id,version);unique(corpus,path,author,operation_id);fk(thread_id)->discussions(restrict);fk(revision,anchor_revision)->revisions(restrict)',
].join(';');

export const lumenDiscussionMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_004_discussions',
  checksum: createHash('sha256').update(discussions).digest('hex'),
  async up(db) {
    await db.schema.alterTable('lumen_documents').addColumn('discussion_revision', 'bigint').execute();
    await db.schema.createTable('lumen_discussions')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('id', 'integer', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('author', 'varchar(256)', c => c.notNull())
      .addColumn('created_at', 'bigint', c => c.notNull())
      .addColumn('updated_at', 'bigint', c => c.notNull())
      .addColumn('body', 'text', c => c.notNull())
      .addColumn('resolved', 'integer', c => c.notNull())
      .addColumn('reply_count', 'integer', c => c.notNull())
      .addColumn('created_revision', 'bigint', c => c.notNull())
      .addColumn('anchor_revision', 'bigint', c => c.notNull())
      .addColumn('quote', 'text', c => c.notNull())
      .addColumn('start_offset', 'integer')
      .addColumn('end_offset', 'integer')
      .addPrimaryKeyConstraint('lumen_discussions_pk', ['corpus', 'path', 'id'])
      .addForeignKeyConstraint('lumen_discussions_created_fk', ['corpus', 'path', 'created_revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_discussions_anchor_fk', ['corpus', 'path', 'anchor_revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_discussions_status').on('lumen_discussions')
      .columns(['corpus', 'path', 'resolved', 'id']).execute();
    await db.schema.createIndex('lumen_discussions_anchor').on('lumen_discussions')
      .columns(['corpus', 'path', 'start_offset']).where('start_offset', 'is not', null).execute();
    await db.schema.createTable('lumen_discussion_actions')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('thread_id', 'integer', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('author', 'varchar(256)', c => c.notNull())
      .addColumn('operation_id', 'varchar(128)', c => c.notNull())
      .addColumn('request_hash', 'varchar(64)', c => c.notNull())
      .addColumn('revision', 'bigint', c => c.notNull())
      .addColumn('anchor_revision', 'bigint', c => c.notNull())
      .addColumn('created_at', 'bigint', c => c.notNull())
      .addColumn('reply', 'text')
      .addPrimaryKeyConstraint('lumen_discussion_actions_pk', ['corpus', 'path', 'thread_id', 'version'])
      .addUniqueConstraint('lumen_discussion_actions_op', ['corpus', 'path', 'author', 'operation_id'])
      .addForeignKeyConstraint('lumen_discussion_actions_thread_fk', ['corpus', 'path', 'thread_id'],
        'lumen_discussions', ['corpus', 'path', 'id'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_discussion_actions_revision_fk', ['corpus', 'path', 'revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_discussion_actions_anchor_fk', ['corpus', 'path', 'anchor_revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict')).execute();
  },
  async down(db) {
    const used = await db.selectFrom('lumen_discussions').select('id').executeTakeFirst();
    if (used) throw new Error('Cannot remove Lumen discussions with committed messages');
    await db.schema.dropTable('lumen_discussion_actions').execute();
    await db.schema.dropTable('lumen_discussions').execute();
    await db.schema.alterTable('lumen_documents').dropColumn('discussion_revision').execute();
  },
};
