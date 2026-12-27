import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { hash, type MigrationObservation } from './preserved-migration.js';
import { postgresIdentifier as quote, postgresSession, type PostgresMigrationStore } from './preserved-postgres-store.js';

export interface PostgresProjection {
  table: string;
  /** Complete, non-null, non-partial unique key. No chronological ordering is assumed. */
  key: readonly string[];
  /** Immutable values protected across the transition. The key is always included. */
  columns: readonly string[];
}

/** Local owner configuration only. The control protocol never supplies SQL,
 * connection options, table names or a replacement record selection. */
export interface PostgresMigrationDeclaration {
  database: string;
  role: string;
  schema: string;
  history: {
    migrations: string;
    checksums: string;
    expected: readonly { name: string; checksum: string }[];
  };
  tables: readonly string[];
  records: Readonly<Record<string, PostgresProjection>>;
  ledger: PostgresProjection;
}

export type PostgresMigrationPrefix = Pick<MigrationObservation, 'records' | 'ledger'>;
export interface PostgresMigrationObservation extends PostgresMigrationPrefix {
  history: string;
  applied: string[];
  physical: string;
  invalidIndexes: string[];
  prefix: PostgresMigrationPrefix;
  retained?: PostgresMigrationPrefix;
}

/** Trusted installed readers may issue parameterized, single-statement SELECTs
 * on the measured snapshot. They cannot borrow or release the pooled session. */
export interface PostgresSnapshotReader {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]): Promise<QueryResult<R>>;
}
export type PostgresMigrationInspector<T> = (reader: PostgresSnapshotReader, applied: readonly string[]) => Promise<T>;

async function snapshotIdentity(client: PoolClient) {
  if (client.getTransactionStatus() !== 'T') throw Error('Expected an active PostgreSQL migration snapshot');
  const { rows } = await client.query(`
    select pg_backend_pid() as pid, virtualtransaction, pg_current_snapshot()::text as snapshot,
           current_database() as database, current_user as role
    from pg_catalog.pg_locks where pid = pg_backend_pid() and locktype = 'virtualxid'
      and mode = 'ExclusiveLock' and granted and current_user = session_user
      and current_setting('search_path') = 'pg_catalog'
      and current_setting('row_security') = 'off'
      and current_setting('transaction_read_only') = 'on'
      and current_setting('transaction_isolation') = 'repeatable read'`);
  if (rows.length !== 1) throw Error('Unverified PostgreSQL migration snapshot');
  return rows[0];
}

async function inspectSnapshot<T>(client: PoolClient, applied: readonly string[], inspect: PostgresMigrationInspector<T>) {
  const before = await snapshotIdentity(client);
  let active = true, busy = false, failed = false;
  const reader: PostgresSnapshotReader = {
    async query<R extends QueryResultRow>(text: string, values: readonly unknown[] = []) {
      if (!active || busy || failed || typeof text !== 'string' || !/^\s*(select|with)\b/i.test(text)) {
        failed = true;
        throw Error('Expected a single PostgreSQL snapshot read');
      }
      busy = true;
      try {
        // Force Parse/Bind even without parameters. PostgreSQL then rejects
        // multiple statements before it can execute any transaction control.
        const config = { text, values: [...values], queryMode: 'extended' };
        const result = await client.query<R>(config);
        if (result.command !== 'SELECT') throw Error('Expected a PostgreSQL SELECT result');
        return result;
      } catch (error) {
        failed = true;
        throw error;
      } finally { busy = false; }
    },
  };
  try {
    const extra = await inspect(Object.freeze(reader), Object.freeze([...applied]));
    active = false;
    if (busy || failed || !isDeepStrictEqual(before, await snapshotIdentity(client)))
      throw Error('PostgreSQL migration snapshot changed during inspection');
    return extra;
  } finally { active = false; }
}

function identifiers(values: readonly string[]) {
  if (!Array.isArray(values) || !values.length || new Set(values).size !== values.length)
    throw Error('Expected distinct PostgreSQL migration identifiers');
  for (const name of values) quote(name);
}

function validate(declaration: PostgresMigrationDeclaration, previous?: PostgresMigrationPrefix) {
  const { schema, tables, history: { migrations, checksums, expected }, records, ledger } = declaration;
  quote(schema);
  identifiers([migrations, checksums]);
  identifiers(tables);
  if (!Array.isArray(expected) || expected.length === 0 || new Set(expected.map(m => m.name)).size !== expected.length ||
      expected.some(m => !m.name || typeof m.name !== 'string' || !/^[0-9a-f]{64}$/.test(m.checksum)))
    throw Error('Incomplete PostgreSQL migration checksum registry');
  const names = Object.keys(records).sort();
  if (!names.length || names.some(name => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) ||
      (previous !== undefined && (!isDeepStrictEqual(Object.keys(previous.records).sort(), names) ||
       ![previous.ledger, ...Object.values(previous.records)].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin)))))
    throw Error('Missing protected PostgreSQL record set or prefix');
  for (const projection of [...Object.values(records), ledger]) {
    if (!tables.includes(projection.table) || projection.table === migrations || projection.table === checksums)
      throw Error('Undeclared protected PostgreSQL relation');
    identifiers(projection.key);
    identifiers(projection.columns);
  }
}

async function historyOf(client: PoolClient, declaration: PostgresMigrationDeclaration) {
  const { schema, history: { migrations, checksums, expected } } = declaration;
  const table = quote(schema) + '.';
  const { rows } = await client.query<{ name: string; checksum: string; recorded: string }>(
    'select m.name, c.name as recorded, c.checksum from ' + table + quote(migrations) + ' m full join ' +
    table + quote(checksums) + ' c on m.name = c.name');
  const names = new Map(rows.map(row => [row.name, row]));
  const prefix = expected.slice(0, rows.length);
  if (names.size !== rows.length || prefix.length !== rows.length ||
      prefix.some(({ name, checksum }) => names.get(name)?.recorded !== name || names.get(name)?.checksum !== checksum))
    throw Error('PostgreSQL migration history is not an exact checksummed prefix');
  return { applied: prefix.map(row => row.name), history: hash(prefix) };
}

// postgresSession fixes ISO date output and UTC. Require a finite, exact
// calendar month; neither the child name nor a row sample proves its bounds.
function monthlyBounds(definition: string) {
  const match = /^FOR VALUES FROM \('(\d{4})-(0[1-9]|1[0-2])-01 00:00:00\+00'\) TO \('(\d{4})-(0[1-9]|1[0-2])-01 00:00:00\+00'\)$/.exec(definition);
  return !!match && Number(match[3]) * 12 + Number(match[4]) === Number(match[1]) * 12 + Number(match[2]) + 1;
}

/** Only one level of local monthly ranges is admitted. Follow catalog links
 * in both directions so neither a foreign parent nor a partition outside
 * the measured schema can disappear from the inventory. */
async function partitionTopology(client: PoolClient, schema: string, parents: string[], leaves: string[]) {
  const edges = `
    from pg_inherits h join pg_class p on p.oid = h.inhparent join pg_class c on c.oid = h.inhrelid
    join pg_namespace pn on pn.oid = p.relnamespace join pg_namespace cn on cn.oid = c.relnamespace`;
  const { rows: ranges } = await client.query<{
    parent: string; child: string; key: string; bounds: string; valid: boolean;
  }>(`
    select p.relname as parent, c.relname as child, pg_get_partkeydef(p.oid) as key,
           pg_get_expr(c.relpartbound, c.oid) as bounds,
           pn.nspname = $1 and cn.nspname = $1 and not h.inhdetachpending and h.inhseqno = 1
           and p.relkind = 'p' and not p.relispartition and c.relkind = 'r' and c.relispartition
           and pt.partstrat = 'r' and pt.partnatts = 1 and pt.partexprs is null and pt.partdefid = 0
           and a.attnotnull and not a.attisdropped and a.atttypid = 'timestamptz'::regtype
           and op.opcdefault and op.opcnamespace = 'pg_catalog'::regnamespace as valid
    ${edges}
    left join pg_partitioned_table pt on pt.partrelid = p.oid
    left join pg_attribute a on a.attrelid = p.oid and a.attnum = pt.partattrs[0]
    left join pg_opclass op on op.oid = pt.partclass[0]
    where (pn.nspname = $1 or cn.nspname = $1) and p.relkind <> 'I'
    order by p.relname collate "C", c.relname collate "C"`, [schema]);
  const roots = new Set(ranges.map(row => row.parent)), children = new Set(ranges.map(row => row.child));
  if (roots.size !== parents.length || parents.some(p => !roots.has(p)) || ranges.length !== leaves.length ||
      children.size !== leaves.length || leaves.some(c => !children.has(c)) ||
      ranges.some(row => !row.valid || !row.key || !monthlyBounds(row.bounds)))
    throw Error('Unsupported PostgreSQL partition topology or monthly bounds');

  // A same-named local index or trigger is not proof of attachment. Include
  // the parent links as well as the definitions and status of every object.
  // An unfinished ON ONLY index can legitimately lack attachments and is
  // separately reported in invalidIndexes.
  const { rows: indexes } = await client.query(`
    select p.relname as parent, c.relname as child, pi.relname as parent_index, ci.relname as child_index,
           (ci.oid is null and not i.indisvalid) or
           (ci.relkind = 'i' and ci.relispartition and not link.inhdetachpending) as valid
    ${edges}
    join pg_index i on i.indrelid = p.oid join pg_class pi on pi.oid = i.indexrelid
    left join (pg_inherits link join pg_index local_idx on local_idx.indexrelid = link.inhrelid
               join pg_class ci on ci.oid = local_idx.indexrelid)
      on link.inhparent = pi.oid and local_idx.indrelid = c.oid
    where pn.nspname = $1 and p.relkind = 'p'
    order by p.relname collate "C", c.relname collate "C", pi.relname collate "C", ci.relname collate "C"`, [schema]);
  const { rows: triggers } = await client.query(`
    select p.relname as parent, c.relname as child, t.tgname as parent_trigger, clone.tgname as child_trigger,
           clone.tgname = t.tgname and clone.tgfoid = t.tgfoid and not clone.tgisinternal as valid
    ${edges}
    join pg_trigger t on t.tgrelid = p.oid and not t.tgisinternal and (t.tgtype & 1) = 1
    left join pg_trigger clone on clone.tgrelid = c.oid and clone.tgparentid = t.oid
    where pn.nspname = $1 and p.relkind = 'p'
    order by p.relname collate "C", c.relname collate "C", t.tgname collate "C"`, [schema]);
  if (indexes.some(i => !i['valid']) || triggers.some(t => !t['valid']))
    throw Error('Unverified PostgreSQL partition index or trigger attachment');
  return { ranges, indexes, triggers };
}

/** Use stable catalog names and deparsed definitions, never local OIDs,
 * estimates, current sequence values or table contents. */
async function physicalSchema(client: PoolClient, schema: string, names: string[]) {
  const source = ' from pg_class c join pg_namespace n on n.oid = c.relnamespace ';
  const filter = ' where n.nspname = $1 and c.relname = any($2::name[]) ';
  const query = async (sql: string) => (await client.query(sql, [schema, names])).rows;
  const tables = await query(`
    select c.relname, c.relkind, c.relpersistence, c.relreplident, c.relrowsecurity, c.relforcerowsecurity,
           c.relispartition, c.reloptions, am.amname,
           exists (select from pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid) as inherited
    ${source} left join pg_am am on am.oid = c.relam ${filter} order by c.relname collate "C"`);
  if (tables.length !== names.length || tables.some(t => t['relpersistence'] !== 'p' ||
      (t['relkind'] === 'p' ? t['relispartition'] : t['relkind'] !== 'r' || t['inherited'] !== t['relispartition'])))
    throw Error('Unsupported PostgreSQL table persistence or inheritance');
  const parents = tables.filter(t => t['relkind'] === 'p').map(t => t['relname']);
  const leaves = tables.filter(t => t['relispartition']).map(t => t['relname']);
  const partitions = parents.length || leaves.length ? await partitionTopology(client, schema, parents, leaves) : undefined;
  const columns = await query(`
    select c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull,
           a.attidentity, a.attgenerated, a.attndims, a.attstorage, a.attcompression,
           a.attcollation::regcollation::text as collation, pg_get_expr(d.adbin, d.adrelid) as expression,
           (select array_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = a.atttypid) as labels
    ${source} join pg_attribute a on a.attrelid = c.oid
    left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    ${filter} and a.attnum > 0 and not a.attisdropped order by c.relname collate "C", a.attnum`);
  const constraints = await query(`
    select c.relname, k.conname, k.contype, k.convalidated, k.condeferrable, k.condeferred,
           pg_get_constraintdef(k.oid) as definition
    ${source} join pg_constraint k on k.conrelid = c.oid
    ${filter} order by c.relname collate "C", k.conname collate "C"`);
  const triggers = await query(`
    select c.relname, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) as definition,
           pg_get_functiondef(t.tgfoid) as implementation
    ${source} join pg_trigger t on t.tgrelid = c.oid
    ${filter} and not t.tgisinternal order by c.relname collate "C", t.tgname collate "C"`);
  const policies = await query(`
    select c.relname, p.polname, p.polcmd, p.polpermissive,
           array(select case when r = 0 then 'PUBLIC' else pg_get_userbyid(r)::text end from unnest(p.polroles) r order by 1) as roles,
           pg_get_expr(p.polqual, p.polrelid) as using_expression, pg_get_expr(p.polwithcheck, p.polrelid) as check_expression
    ${source} join pg_policy p on p.polrelid = c.oid
    ${filter} order by c.relname collate "C", p.polname collate "C"`);
  const indexes = await query(`
    select c.relname, idx.relname as name, pg_get_indexdef(i.indexrelid) as definition,
           i.indisvalid, i.indisready, i.indislive, i.indisunique, i.indisprimary, i.indimmediate,
           i.indisreplident, i.indisclustered, i.indnullsnotdistinct, idx.reloptions
    ${source} join pg_index i on i.indrelid = c.oid join pg_class idx on idx.oid = i.indexrelid
    ${filter} order by c.relname collate "C", idx.relname collate "C"`);
  const invalidIndexes: string[] = indexes.filter(i => !i['indisvalid'] || !i['indisready'] || !i['indislive']).map(i => i['name']);
  const objects = async (sql: string) => (await client.query(sql, [schema])).rows;
  const sequences = await objects(`
    select c.relname, s.seqtypid::regtype::text as type, s.seqstart, s.seqincrement, s.seqmax, s.seqmin,
           s.seqcache, s.seqcycle, c.relpersistence, d.refobjid::regclass::text as owner_table, d.refobjsubid as owner_column
    ${source} join pg_sequence s on s.seqrelid = c.oid
    left join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a','i')
    where n.nspname = $1 order by c.relname collate "C"`);
  const views = await objects(`
    select c.relname, c.reloptions, pg_get_viewdef(c.oid) as definition
    ${source} where n.nspname = $1 and c.relkind = 'v' order by c.relname collate "C"`);
  const routines = await objects(`
    select p.proname, pg_get_functiondef(p.oid) as definition
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = $1 and p.prokind in ('f','p','w')
    order by p.proname collate "C", pg_get_function_identity_arguments(p.oid) collate "C"`);
  const types = await objects(`
    select t.typname, t.typtype, t.typnotnull, t.typdefault, format_type(t.typbasetype, t.typtypmod) as base,
           array(select e.enumlabel from pg_enum e where e.enumtypid = t.oid order by e.enumsortorder) as labels,
           array(select pg_get_constraintdef(k.oid) from pg_constraint k where k.contypid = t.oid
                 order by k.conname collate "C") as constraints,
           array(select array[a.attname::text, format_type(a.atttypid, a.atttypmod)] from pg_attribute a
                 where a.attrelid = t.typrelid and a.attnum > 0 and not a.attisdropped order by a.attnum) as fields
    from pg_type t join pg_namespace n on n.oid = t.typnamespace left join pg_class c on c.oid = t.typrelid
    where n.nspname = $1 and (t.typtype in ('d','e') or c.relkind = 'c') order by t.typname collate "C"`);
  return { physical: hash({ schema, tables, columns, constraints, triggers, policies, indexes, sequences, views, routines, types,
    ...(partitions && { partitions }) }),
    invalidIndexes };
}

/** Project only declared values inside PostgreSQL. Row text preserves NULL,
 * large integers, bytea and timestamp precision without JavaScript coercion. */
async function* fingerprints(client: PoolClient, schema: string, { table, key, columns }: PostgresProjection) {
  const unique = await client.query(`
    select 1 from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = $1 and c.relname = $2 and i.indisunique and i.indisvalid and i.indisready and i.indislive
      and i.indimmediate and i.indpred is null and i.indexprs is null and i.indnkeyatts = cardinality($3::text[])
      and array(select a.attname::text from unnest(i.indkey) with ordinality k(num, pos)
                join pg_attribute a on a.attrelid = c.oid and a.attnum = k.num
                where k.pos <= i.indnkeyatts and a.attnotnull order by k.pos) = $3::text[] limit 1`, [schema, table, key]);
  if (unique.rowCount !== 1) throw Error('A protected PostgreSQL projection requires an exact non-null unique key');
  const fingerprint = (fields: readonly string[]) =>
    "encode(sha256(convert_to(row(" + fields.map(quote).join(',') + ")::text, 'UTF8')), 'hex')";
  const source = quote(schema) + '.' + quote(table);
  await client.query('declare preserved_projection no scroll cursor for select ' + fingerprint(key) +
    ' collate "C" as key, ' + fingerprint(columns) + ' as value from ' + source + ' order by 1');
  for (;;) {
    const { rows } = await client.query<{ key: string; value: string }>('fetch forward 1024 from preserved_projection');
    yield* rows;
    if (rows.length < 1024) break;
  }
  await client.query('close preserved_projection');
}

/** An application read-only snapshot and a distinct private management store.
 * Only digests cross either boundary. Retention is reported only after every
 * old key and its original protected values have been measured again. */
export function observePostgresMigration<T>(pool: Pool, declaration: PostgresMigrationDeclaration,
  store: PostgresMigrationStore, previous: PostgresMigrationPrefix | undefined,
  inspect: PostgresMigrationInspector<T>): Promise<PostgresMigrationObservation & { extra: T }>;
export function observePostgresMigration(pool: Pool, declaration: PostgresMigrationDeclaration,
  store: PostgresMigrationStore, previous?: PostgresMigrationPrefix): Promise<PostgresMigrationObservation>;
export async function observePostgresMigration<T>(pool: Pool, declaration: PostgresMigrationDeclaration,
  store: PostgresMigrationStore, previous?: PostgresMigrationPrefix,
  inspect?: PostgresMigrationInspector<T>): Promise<PostgresMigrationObservation & { extra?: T }> {
  declaration = structuredClone(declaration);
  previous = structuredClone(previous);
  if (inspect !== undefined && typeof inspect !== 'function') throw Error('Invalid PostgreSQL snapshot inspector');
  validate(declaration, previous);
  const { database, schema, role } = declaration;
  return postgresSession(pool, declaration, false, async client => {
    const inventory = await client.query<{ name: string }>(`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r', 'p', 'f', 'm') order by c.relname collate "C"`, [schema]);
    const source = inventory.rows.map(row => row.name);
    if ([...declaration.tables, declaration.history.migrations, declaration.history.checksums].some(t => !source.includes(t)))
      throw Error('Required PostgreSQL table missing from schema');
    // Each local relation is explicitly inventoried. Do not follow unverified links outside this schema.
    await client.query('lock table ' + source.map(t => 'only ' + quote(schema) + '.' + quote(t)).join(', ') + ' in access share mode');
    const physical = await physicalSchema(client, schema, source);
    const history = await historyOf(client, declaration);
    const measure = (name: string | null, projection: PostgresProjection, pin?: string) =>
      store.measure(pool, database, hash(['omnitron/postgres-prefix/v1', database, role, schema, name, projection]),
        fingerprints(client, schema, projection), pin);
    const records: Record<string, string> = {};
    for (const [name, projection] of Object.entries(declaration.records))
      records[name] = await measure(name, projection, previous?.records[name]);
    const ledger = await measure(null, declaration.ledger, previous?.ledger);
    const prefix = { records, ledger };
    return { ...history, ...physical, ...prefix, prefix,
      ...(inspect && { extra: await inspectSnapshot(client, history.applied, inspect) }),
      ...(previous && { retained: { records: previous.records, ledger: previous.ledger } }) };
  });
}
