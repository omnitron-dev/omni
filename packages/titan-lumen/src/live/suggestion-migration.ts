import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v5:documents+suggestion_revision:bigint:null',
  'suggestions(corpus:varchar128,path:varchar1024,id:int,author:varchar256,created_at:bigint,created_revision:bigint,status:varchar16,original_offset:int,start_offset:int?,end_offset:int?,quote:text,patch:text,reviewer:varchar256?,reviewed_at:bigint?,reviewed_revision:bigint?)',
  'pk(corpus,path,id);index(corpus,path,status,id);index(corpus,path,start_offset)where start_offset is not null;fk(created_revision,reviewed_revision)->revisions(restrict)',
  'suggestion_actions(corpus:varchar128,path:varchar1024,author:varchar256,operation_id:varchar128,suggestion_id:int,request_hash:varchar64,revision:bigint)',
  'pk(corpus,path,author,operation_id);fk(suggestion_id)->suggestions(restrict);fk(revision)->revisions(restrict)',
].join(';');

/** Optional authoring extension. No changes to prior range receipts or their digests. */
export const lumenSuggestionMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_005_suggestions',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.alterTable('lumen_documents').addColumn('suggestion_revision', 'bigint').execute();
    await db.schema.createTable('lumen_suggestions')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('id', 'integer', c => c.notNull())
      .addColumn('author', 'varchar(256)', c => c.notNull())
      .addColumn('created_at', 'bigint', c => c.notNull())
      .addColumn('created_revision', 'bigint', c => c.notNull())
      .addColumn('status', 'varchar(16)', c => c.notNull())
      .addColumn('original_offset', 'integer', c => c.notNull())
      .addColumn('start_offset', 'integer')
      .addColumn('end_offset', 'integer')
      .addColumn('quote', 'text', c => c.notNull())
      .addColumn('patch', 'text', c => c.notNull())
      .addColumn('reviewer', 'varchar(256)')
      .addColumn('reviewed_at', 'bigint')
      .addColumn('reviewed_revision', 'bigint')
      .addPrimaryKeyConstraint('lumen_suggestions_pk', ['corpus', 'path', 'id'])
      .addForeignKeyConstraint('lumen_suggestions_source_fk', ['corpus', 'path', 'created_revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_suggestions_review_fk', ['corpus', 'path', 'reviewed_revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_suggestions_status').on('lumen_suggestions')
      .columns(['corpus', 'path', 'status', 'id']).execute();
    await db.schema.createIndex('lumen_suggestions_anchor').on('lumen_suggestions')
      .columns(['corpus', 'path', 'start_offset']).where('start_offset', 'is not', null).execute();
    await db.schema.createTable('lumen_suggestion_actions')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('author', 'varchar(256)', c => c.notNull())
      .addColumn('operation_id', 'varchar(128)', c => c.notNull())
      .addColumn('suggestion_id', 'integer', c => c.notNull())
      .addColumn('request_hash', 'varchar(64)', c => c.notNull())
      .addColumn('revision', 'bigint', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_suggestion_actions_pk', ['corpus', 'path', 'author', 'operation_id'])
      .addForeignKeyConstraint('lumen_suggestion_actions_target_fk', ['corpus', 'path', 'suggestion_id'],
        'lumen_suggestions', ['corpus', 'path', 'id'], c => c.onDelete('restrict'))
      .addForeignKeyConstraint('lumen_suggestion_actions_revision_fk', ['corpus', 'path', 'revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict')).execute();
  },
  async down(db) {
    const used = await db.selectFrom('lumen_suggestions').select('id').executeTakeFirst();
    if (used) throw new Error('Cannot remove Lumen review history with submitted suggestions');
    await db.schema.dropTable('lumen_suggestion_actions').execute();
    await db.schema.dropTable('lumen_suggestions').execute();
    await db.schema.alterTable('lumen_documents').dropColumn('suggestion_revision').execute();
  },
};
