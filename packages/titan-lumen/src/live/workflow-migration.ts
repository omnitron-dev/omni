import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

const contract = [
  'lumen-authoring-v7:workflow_events(corpus:varchar128,path:varchar1024,version:int,revision:bigint,hash:varchar64,',
  'action:varchar24,author:varchar256,created_at:bigint,operation_id:varchar128,request_hash:varchar64);not-null',
  'nullable(note:text,submitted_by:varchar256,reviewed_by:varchar256)',
  'pk(corpus,path,version);unique(corpus,path,author,operation_id);fk(corpus,path,revision)->revisions(restrict)',
  'index(corpus,action,path,version);revision-index(corpus,path,author,revision)',
  'revision-index(corpus,path,hash,revision);suggestion-index(corpus,path,author,reviewed_revision)',
  'range-index(corpus,path,revision,restored_from)where restored_from is not null',
  'publication_locks(corpus:varchar128 pk);publications(corpus:varchar128,path:varchar1024,version:int,bytes:int)',
  'pk(corpus,path);fk(corpus,path,version)->workflow_events(restrict)',
  'publication_ids(corpus:varchar128,path:varchar1024,kind:varchar16,id_hash:varchar64);pk(corpus,kind,id_hash);index(corpus,path)',
].join(';');

export const lumenWorkflowMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_007_workflow',
  checksum: createHash('sha256').update(contract).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_workflow_events')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('revision', 'bigint', c => c.notNull())
      .addColumn('hash', 'varchar(64)', c => c.notNull())
      .addColumn('action', 'varchar(24)', c => c.notNull())
      .addColumn('author', 'varchar(256)', c => c.notNull())
      .addColumn('created_at', 'bigint', c => c.notNull())
      .addColumn('operation_id', 'varchar(128)', c => c.notNull())
      .addColumn('request_hash', 'varchar(64)', c => c.notNull())
      .addColumn('note', 'text')
      .addColumn('submitted_by', 'varchar(256)')
      .addColumn('reviewed_by', 'varchar(256)')
      .addPrimaryKeyConstraint('lumen_workflow_events_pk', ['corpus', 'path', 'version'])
      .addUniqueConstraint('lumen_workflow_operation', ['corpus', 'path', 'author', 'operation_id'])
      .addForeignKeyConstraint('lumen_workflow_revision', ['corpus', 'path', 'revision'],
        'lumen_document_revisions', ['corpus', 'path', 'revision'], c => c.onDelete('restrict')).execute();
    await db.schema.createIndex('lumen_workflow_publications').on('lumen_workflow_events')
      .columns(['corpus', 'action', 'path', 'version']).execute();
    await db.schema.createIndex('lumen_revision_contributions').on('lumen_document_revisions')
      .columns(['corpus', 'path', 'author', 'revision']).execute();
    await db.schema.createIndex('lumen_revision_content').on('lumen_document_revisions')
      .columns(['corpus', 'path', 'hash', 'revision']).execute();
    await db.schema.createIndex('lumen_suggestion_contributions').on('lumen_suggestions')
      .columns(['corpus', 'path', 'author', 'reviewed_revision']).execute();
    await db.schema.createIndex('lumen_restored_snapshots').on('lumen_document_ranges')
      .columns(['corpus', 'path', 'revision', 'restored_from']).where('restored_from', 'is not', null).execute();
    await db.schema.createTable('lumen_publication_locks')
      .addColumn('corpus', 'varchar(128)', c => c.primaryKey()).execute();
    await db.schema.createTable('lumen_publications')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('version', 'integer', c => c.notNull())
      .addColumn('bytes', 'integer', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_publications_pk', ['corpus', 'path'])
      .addForeignKeyConstraint('lumen_publications_event', ['corpus', 'path', 'version'],
        'lumen_workflow_events', ['corpus', 'path', 'version'], c => c.onDelete('restrict')).execute();
    await db.schema.createTable('lumen_publication_ids')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('path', 'varchar(1024)', c => c.notNull())
      .addColumn('kind', 'varchar(16)', c => c.notNull())
      .addColumn('id_hash', 'varchar(64)', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_publication_ids_pk', ['corpus', 'kind', 'id_hash']).execute();
    await db.schema.createIndex('lumen_published_path').on('lumen_publication_ids').columns(['corpus', 'path']).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_workflow_events').select('version').executeTakeFirst())
      throw new Error('Cannot discard Lumen workflow decisions and publications');
    await db.schema.dropTable('lumen_publication_ids').execute();
    await db.schema.dropTable('lumen_publications').execute();
    await db.schema.dropTable('lumen_publication_locks').execute();
    await db.schema.dropIndex('lumen_restored_snapshots').execute();
    await db.schema.dropIndex('lumen_suggestion_contributions').execute();
    await db.schema.dropIndex('lumen_revision_content').execute();
    await db.schema.dropIndex('lumen_revision_contributions').execute();
    await db.schema.dropTable('lumen_workflow_events').execute();
  },
};
