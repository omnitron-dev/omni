import { defineSqlMigration } from '../../migration/index.js';

// A default 20% threshold can leave tens of millions of expired tuples in
// the hot indexes. A second trigger on inserts covers stalled delete passes.
export const migration = defineSqlMigration(
  '019_retention_vacuum',
  `DO $retention$
DECLARE
  relation regclass;
  option_name text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['metrics_samples'::regclass, 'logs'::regclass, 'sync_ingested'::regclass] LOOP
    -- Respect explicit table policy, including opt-outs and stricter settings.
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c, pg_catalog.pg_options_to_table(c.reloptions) opt
      WHERE c.oid = relation AND opt.option_name LIKE 'autovacuum%'
    ) THEN CONTINUE; END IF;
    FOR option_name IN
      SELECT name FROM pg_catalog.pg_settings
      WHERE name IN ('autovacuum_vacuum_scale_factor', 'autovacuum_vacuum_insert_scale_factor')
        AND setting::numeric > 0.02
    LOOP
      EXECUTE format('ALTER TABLE %s SET (%I = 0.02)', relation, option_name);
    END LOOP;
  END LOOP;
END
$retention$`,
  // Storage policy is compatible with older binaries. Never reset an
  // operator's settings on rollback, including changes after this migration.
  'SELECT 1',
);
export const up = migration.up;
export const down = migration.down!;
