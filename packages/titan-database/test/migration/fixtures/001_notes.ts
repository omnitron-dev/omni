import { defineSqlMigration } from '../../../src/migration/postgres.js';

export const { up, down, checksum } = defineSqlMigration(
  '001_notes',
  'create table notes as select pg_backend_pid() as writer',
  'drop table notes',
);
