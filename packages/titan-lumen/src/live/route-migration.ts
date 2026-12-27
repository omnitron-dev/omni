import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

/** Append-only catalogue. The ordered key serializes concurrent creates
 * across hosts even when the documents used to open the designer differ. */
export const lumenRouteMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_012_review_routes',
  checksum: createHash('sha256').update(
    'lumen-review-routes-v1:corpus128,ordinal,template_id128,definition,created_by256,created_at,request_hash64;' +
    'pk(corpus,ordinal);unique(corpus,template_id)'
  ).digest('hex'),
  async up(db) {
    await db.schema.createTable('lumen_review_routes')
      .addColumn('corpus', 'varchar(128)', c => c.notNull())
      .addColumn('ordinal', 'integer', c => c.notNull())
      .addColumn('template_id', 'varchar(128)', c => c.notNull())
      .addColumn('definition', 'text', c => c.notNull())
      .addColumn('created_by', 'varchar(256)', c => c.notNull())
      .addColumn('created_at', 'bigint', c => c.notNull())
      .addColumn('request_hash', 'varchar(64)', c => c.notNull())
      .addPrimaryKeyConstraint('lumen_review_routes_pk', ['corpus', 'ordinal'])
      .addUniqueConstraint('lumen_review_routes_id', ['corpus', 'template_id']).execute();
  },
  async down(db) {
    if (await db.selectFrom('lumen_review_routes').select('ordinal').executeTakeFirst())
      throw Error('Cannot discard saved review templates');
    await db.schema.dropTable('lumen_review_routes').execute();
  },
};
