import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { hash } from '../../src/project/preserved-migration.js';
import { observePostgresMigration, type PostgresMigrationPrefix } from '../../src/project/preserved-postgres-observation.js';
import { PostgresMigrationStore } from '../../src/project/preserved-postgres-store.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
const journal = `
  create table migrations(name text primary key);
  create table migration_checksums(name text primary key, checksum text not null);
  insert into migrations values ('001_stream');
  insert into migration_checksums values ('001_stream', '${hash('001_stream')}');
  create table ledger(id integer primary key, value text not null);`;
const source = `
  create table stream(id uuid not null, "recordedAt" timestamptz not null, body text not null,
    primary key (id, "recordedAt")) partition by range ("recordedAt");
  create function trim_body() returns trigger language plpgsql as $$begin new.body := trim(new.body); return new; end$$;
  create trigger normalize before insert on stream for each row execute function trim_body();`;
const months = [
  "create table stream_dec partition of stream for values from ('2025-12-01') to ('2026-01-01');",
  "create table stream_jan partition of stream for values from ('2026-01-01') to ('2026-02-01');",
];
const indexes = `
  create index stream_fts on stream using gin(to_tsvector('simple', body));
  create index stream_active on stream("recordedAt") where body <> '';
  create trigger normalize_update before update of body on stream for each row execute function trim_body();`;

describe.skipIf(!bin)('preserved PostgreSQL monthly ranges', () => {
  const pools: Pool[] = [];
  let live: Pool, copy: Pool, store: PostgresMigrationStore;
  beforeAll(async () => {
    const config = await cluster.start();
    function connect(database: string) {
      const pool = new Pool({ ...config, database, max: 1, options: '-c timezone=UTC' });
      pools.push(pool);
      return pool;
    }
    const control = connect('postgres');
    await control.query('create schema management');
    store = new PostgresMigrationStore(control, 'management', 'postgres', config.user);
    await store.install();
    for (const name of ['live', 'copy']) await control.query('create database ' + name);
    live = connect('live');
    copy = connect('copy');
    await live.query(journal + source + months.join('') + indexes);
    await copy.query(journal + source + [...months].reverse().join('') + indexes);
  });
  afterAll(async () => {
    try { await Promise.all(pools.map(pool => pool.end())); }
    finally { await cluster.stop(); }
  });

  function observe(pool: Pool, schema = 'public', previous?: PostgresMigrationPrefix) {
    const ledger = { table: 'ledger', key: ['id'], columns: ['value'] };
    const projection = schema === 'public' ? { table: 'stream', key: ['id', 'recordedAt'], columns: ['body'] } : ledger;
    return observePostgresMigration(pool, {
      database: pool === live ? 'live' : 'copy', role: 'postgres', schema,
      tables: schema === 'public' ? ['ledger', 'stream'] : ['ledger'], ledger, records: { content: projection },
      history: { migrations: 'migrations', checksums: 'migration_checksums',
        expected: [{ name: '001_stream', checksum: hash('001_stream') }] },
    }, store, previous);
  }

  it('is independent of local OIDs and reads the full composite key across all partitions', async () => {
    const first = await observe(live);
    expect(first.invalidIndexes).toEqual([]);
    expect((await observe(copy)).physical).toEqual(first.physical);
    await live.query(`
      insert into stream values ('00000000-0000-0000-0000-000000000001','2025-12-15','first');
      insert into stream values ('00000000-0000-0000-0000-000000000001','2026-01-15','second')`);
    const both = await observe(live);
    expect(both.physical).toBe(first.physical);
    expect(both.records).not.toEqual(first.records);
    await live.query("create table stream_feb partition of stream for values from ('2026-02-01') to ('2026-03-01')");
    const extended = await observe(live, 'public', both);
    expect(extended.physical).not.toEqual(first.physical);
    expect(extended.retained).toEqual(both.prefix);
    await live.query("update stream_dec set body = 'changed'");
    await expect(observe(live, 'public', both)).rejects.toThrow('records changed');
  });

  it('binds the parent, partition key and exact bounds even outside the protected projection', async () => {
    const read = async (parent: string, key: string, start: string, end: string) => {
      await live.query(`create schema topology; set search_path = topology; ${journal}
        create table alpha(a timestamptz not null, b timestamptz not null) partition by range (${key});
        create table beta(a timestamptz not null, b timestamptz not null) partition by range (a);
        create table x partition of alpha for values from ('2025-12-01') to ('2026-01-01');
        create table y partition of beta for values from ('2025-12-01') to ('2026-01-01');
        create table z partition of ${parent} for values from ('${start}') to ('${end}'); reset search_path;`);
      const { physical } = await observe(live, 'topology');
      await live.query('drop schema topology cascade');
      return physical;
    };
    expect(new Set([
      await read('alpha', 'a', '2026-01-01', '2026-02-01'),
      await read('beta', 'a', '2026-01-01', '2026-02-01'),
      await read('alpha', 'b', '2026-01-01', '2026-02-01'),
      await read('alpha', 'a', '2025-11-01', '2025-12-01'),
    ]).size).toBe(4);
  });

  it('includes cloned triggers, index attachments and invalid parent indexes', async () => {
    const initial = await observe(copy);
    await copy.query('alter table stream_dec disable trigger normalize');
    const disabled = await observe(copy);
    expect(disabled.physical).not.toBe(initial.physical);
    await copy.query('alter table stream_dec enable trigger normalize');
    expect((await observe(copy)).physical).toBe(initial.physical);
    await copy.query(`
      create index stream_body on only stream(body);
      create index dec_body on stream_dec(body);
      create index jan_body on stream_jan(body)`);
    const pending = await observe(copy);
    expect(pending.invalidIndexes).toEqual(['stream_body']);
    await copy.query('alter index stream_body attach partition dec_body');
    const partial = await observe(copy);
    expect(partial.invalidIndexes).toEqual(['stream_body']);
    expect(partial.physical).not.toBe(pending.physical);
    await copy.query('alter index stream_body attach partition jan_body');
    const ready = await observe(copy);
    expect(ready.physical).not.toBe(partial.physical);
    expect(ready.invalidIndexes).toEqual([]);
    await copy.query('drop index stream_body');
    expect((await observe(copy)).physical).toBe(initial.physical);
  });

  const root = 'create table root(t timestamptz not null) partition by range (t);';
  const leaf = "create table x partition of root for values from ('2026-01-01') to ('2026-02-01')";
  it.each([
    ['empty root', root],
    ['default', root + 'create table x partition of root default'],
    ['cross-schema child', root + leaf.replace('table x', 'table public.outside_child')],
    ['cross-schema root', root.replace('table root', 'table public.outside_parent') +
      leaf.replace('of root', 'of public.outside_parent')],
    ['non-UTC boundary', root + leaf.replaceAll("-01'", "-01 00:00:00+03'")],
    ['unbounded', root + leaf.replace("('2026-01-01')", '(minvalue)')],
    ['partial month', root + leaf.replace('02-01', '01-15')],
    ['two months', root + leaf.replace('02-01', '03-01')],
    ['nested partitioning', root + leaf + ' partition by range (t)'],
    ['inheritance', 'create table root(id int); create table x() inherits(root)'],
    ['list', "create table root(id int) partition by list (id); create table x partition of root for values in (1)"],
    ['date key', root.replace('timestamptz', 'date') + leaf],
    ['nullable key', root.replace('not null', '') + leaf],
    ['expression key', root.replace('(t)', '(coalesce(t, t))') + leaf],
  ])('refuses unsupported topology %s', async (_name, ddl) => {
    await live.query(`create schema rejected; set search_path = rejected; ${journal} ${ddl}; reset search_path`);
    try { await expect(observe(live, 'rejected')).rejects.toThrow(/partition|inheritance/); }
    finally { await live.query('drop schema rejected cascade; drop table if exists public.outside_parent'); }
  });
});
