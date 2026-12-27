import { createHash } from 'node:crypto';
import type { Migration } from '@omnitron-dev/titan-database/migration';
import type { LumenAuthoringDatabase } from './schema.js';

/** Existing decisions retain their original receipt digest and no stage data. */
export const lumenStageMigration: Migration<LumenAuthoringDatabase> = {
  name: 'lumen_009_stages',
  checksum: createHash('sha256').update('lumen-authoring-v9:workflow_events+stage_record:text:null').digest('hex'),
  async up(db) {
    await db.schema.alterTable('lumen_workflow_events').addColumn('stage_record', 'text').execute();
  },
  async down(db) {
    const assigned = await db.selectFrom('lumen_workflow_events').select('version')
      .where('stage_record', 'is not', null).limit(1).executeTakeFirst();
    if (assigned) throw new Error('Cannot discard Lumen reviewer assignments');
    await db.schema.alterTable('lumen_workflow_events').dropColumn('stage_record').execute();
  },
};
