import { defineSqlMigration } from '../../../../src/migration/postgres.js';

export const { up, down, checksum } = defineSqlMigration(
  '236_feedback',
  `create table feedback as select 'articles_tags'::regclass as last_index,
   1 / allowed as marker from test_gate`,
  'drop table feedback',
);
