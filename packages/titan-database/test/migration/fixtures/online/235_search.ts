import { defineSqlMigration } from '../../../../src/migration/postgres.js';

export const { up, down, checksum } = defineSqlMigration(
  '235_search',
  `create table articles as select pg_backend_pid() as writer,
   to_tsvector('simple', 'A') as title, to_tsvector('simple', 'B') as body,
   to_tsvector('simple', 'C') as summary, to_tsvector('simple', 'D') as tags`,
  'drop table articles',
);
