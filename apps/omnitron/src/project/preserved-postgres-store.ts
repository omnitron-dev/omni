import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertOperationId } from '@xec-sh/core';
import type { Pool, PoolClient } from 'pg';
import { stableJson } from '../shared/canonical-json.js';
import {
  beforeStart, canReserve, commandFor, hash, migrationReviewDigest, sameAllocation, schema as verifySchema, successor, validateMigrationLayout,
  type MigrationCommand, type MigrationContext, type MigrationObservation, type MigrationReceipt, type MigrationStep,
} from './preserved-migration.js';

const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const operations = 'preserved_migration_operations';
const manifests = 'preserved_migration_prefixes';
const pages = 'preserved_migration_pages';
const relations = [operations, manifests, pages];
const pageSize = 1024;

export function postgresIdentifier(name: string): string {
  if (typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(name))
    throw Error('Invalid PostgreSQL migration identifier');
  return '"' + name + '"';
}

/** Never change roles or borrow a connection in another transaction. No
 * observation can silently depend on a search path, RLS filter or standby. */
export async function postgresSession<T>(pool: Pool, target: { database: string; role: string; schema: string },
  management: boolean, execute: (client: PoolClient) => Promise<T>): Promise<T> {
  const { database, role, schema } = target;
  if (![database, role].every(name => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 63) ||
      !schema || schema.startsWith('pg_') || schema === 'information_schema' ||
      (management && schema === 'public')) throw Error('Missing or unsafe PostgreSQL migration identity');
  postgresIdentifier(schema);
  const client = await pool.connect();
  let discard = true;
  try {
    if (client.getTransactionStatus() !== 'I') throw Error('Migration pool returned an occupied session');
    await client.query(management ? 'begin read write' : 'begin isolation level repeatable read read only');
    await client.query("set local search_path = pg_catalog; set local row_security = off; set local time zone 'UTC'; " +
      "set local datestyle = 'ISO, YMD'; set local intervalstyle = 'iso_8601'; set local bytea_output = 'hex'; " +
      "set local extra_float_digits = 3; set local synchronous_commit = on; set local lock_timeout = '5s'");
    const check = await client.query(
      'select 1 from pg_namespace n where n.nspname = $1 and current_database()::text = $2 and current_user::text = $3 ' +
      'and session_user = current_user and has_schema_privilege(n.oid, \'USAGE\') and not pg_is_in_recovery() ' +
      "and current_setting('server_encoding') = 'UTF8' and current_setting('client_encoding') = 'UTF8' " +
      (management
        ? "and current_setting('fsync') = 'on' and pg_get_userbyid(n.nspowner) = current_user " +
          "and not exists (select from aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a where a.grantee <> n.nspowner)"
        : "and current_setting('transaction_read_only') = 'on' and current_setting('transaction_isolation') = 'repeatable read'"),
      [schema, database, role]);
    if (check.rowCount !== 1) throw Error('PostgreSQL migration database, role, schema or durability differs');
    const result = await execute(client);
    if (client.getTransactionStatus() !== 'T' || (await client.query('commit')).command !== 'COMMIT')
      throw Error('PostgreSQL migration transaction was not confirmed');
    discard = false;
    return result;
  } catch (error) {
    // Destroy an uncertain session. The next read must use a fresh transaction.
    if (client.getTransactionStatus() === 'T' || client.getTransactionStatus() === 'E')
      await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(discard); }
}

type Entry = {
  command: MigrationCommand;
  precondition: string;
  receipt?: MigrationReceipt;
  /** Only a read-only health check can be measured again after a restart. */
  health?: { before: MigrationObservation; reported: boolean };
};
type Fingerprint = { key: string; value: string };
function encode(id: string, review: string, entries: Entry[]) {
  return stableJson({ entries, digest: hash(['omnitron/postgres-outcome/v1', id, review, entries]) });
}

function validate(context: MigrationContext, command: MigrationCommand) {
  const { operationId, review, step, previous } = command;
  assertOperationId(operationId);
  validateMigrationLayout(context);
  if (operationId !== operationId.toLowerCase() || !sha(previous) || migrationReviewDigest(context) !== review ||
      !isDeepStrictEqual(commandFor(operationId, review, step, previous), command))
    throw Error('PostgreSQL migration command differs from review');
}

/** Recompute each next command from the original evidence. In particular, a
 * new command key cannot replace a previously reserved operation and step. */
function inspect(context: MigrationContext, command: MigrationCommand, body?: string) {
  const { operationId: id, review } = command;
  const entries: Entry[] = body === undefined ? [] : JSON.parse(body).entries;
  if (!Array.isArray(entries) || (body !== undefined && (!entries.length || entries.length > 10 ||
      body !== encode(id, review, entries)))) throw Error('Invalid PostgreSQL migration journal or review');
  let step: ReturnType<typeof successor> | undefined = 'fence', previous = review;
  let prior: MigrationObservation | undefined;
  for (const entry of entries) {
    if (!step || !sha(entry.precondition) || !isDeepStrictEqual(entry.command, commandFor(id, review, step as MigrationStep, previous)))
      throw Error('Unexpected PostgreSQL migration predecessor');
    if (entry.health !== undefined) {
      if (!prior || entry.receipt !== undefined || entry.command.step !== 'check-' + entry.command.target ||
          typeof entry.health.reported !== 'boolean' || hash(entry.health.before) !== entry.precondition)
        throw Error('Invalid PostgreSQL health reservation');
      verifySchema(context, entry.health.before);
      sameAllocation(prior, entry.health.before);
    }
    if (entry.receipt === undefined) {
      step = undefined;
      continue;
    }
    const { receipt } = entry;
    if (hash(receipt.before) !== entry.precondition) throw Error('PostgreSQL migration precondition differs');
    if (prior) sameAllocation(prior, receipt.before);
    else beforeStart(context, receipt.before);
    step = successor(context, entry.command, receipt);
    if (['accepted', 'returned', 'held', 'cancelled'].includes(step)) step = undefined;
    previous = hash(receipt);
    prior = receipt.after;
  }
  return { entries, step, previous, prior };
}

/** Dedicated owner database. The session that reserves an effect commits
 * before the installed driver runs, so a lost result cannot repeat a write.
 * The driver still owns atomic comparison against the live precondition. */
export class PostgresMigrationStore {
  private readonly namespace: string;
  private readonly target: { schema: string; database: string; role: string };

  constructor(private readonly pool: Pool, schema: string, database: string, role: string) {
    this.namespace = postgresIdentifier(schema);
    this.target = { schema, database, role };
  }

  /** One-time provisioning only. Runtime calls never create or repair a store. */
  async install(): Promise<void> {
    await postgresSession(this.pool, this.target, true, async client => {
      for (const name of relations)
        await client.query('create table ' + this.namespace + '.' + name + ' (id text collate "C" primary key, body text not null)');
      await this.check(client);
    });
  }

  private async check(client: PoolClient) {
    const result = await client.query(
      "select c.relname from pg_class c join pg_namespace n on c.relnamespace = n.oid where n.nspname = $1 " +
      "and c.relname = any($2::name[]) and c.relkind = 'r' and c.relpersistence = 'p' and c.relhasindex " +
      'and pg_get_userbyid(c.relowner) = current_user and not c.relrowsecurity and not c.relhasrules ' +
      'and not c.relhastriggers and not c.relhassubclass and not c.relispartition ' +
      "and not exists (select from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where a.grantee <> c.relowner) " +
      'and exists (select from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0] ' +
      "where a.attname = 'id' and i.indrelid = c.oid and i.indnkeyatts = 1 and i.indisprimary and i.indisvalid " +
      'and i.indisready and i.indislive and i.indimmediate)', [this.target.schema, relations]);
    if (result.rowCount !== relations.length) throw Error('Unverified PostgreSQL migration storage');
  }

  private async transaction<T>(execute: (client: PoolClient) => Promise<T>) {
    return postgresSession(this.pool, this.target, true, async client => {
      await this.check(client);
      return execute(client);
    });
  }

  private async read(client: PoolClient, id: string, lock = false) {
    const result = await client.query<{ body: string }>(
      'select body from ' + this.namespace + '.' + operations + ' where id = $1' + (lock ? ' for update' : ''), [id]);
    return result.rows[0]?.body;
  }

  async issue(context: MigrationContext, command: MigrationCommand, before: MigrationObservation,
    effect: () => Promise<MigrationReceipt>): Promise<void> {
    context = structuredClone(context);
    command = structuredClone(command);
    before = structuredClone(before);
    validate(context, command);
    verifySchema(context, before);
    if (!canReserve(before)) throw Error('PostgreSQL migration still has active writers');
    const { operationId: id, review } = command;
    const table = this.namespace + '.' + operations;
    await this.transaction(async client => {
      const body = await this.read(client, id);
      const { entries, step, previous, prior } = inspect(context, command, body);
      if (step !== command.step || previous !== command.previous) throw Error('Migration step already issued or unexpected');
      if (prior) sameAllocation(prior, before);
      else beforeStart(context, before);
      entries.push({ command, precondition: hash(before),
        ...(command.step === 'check-' + command.target && { health: { before, reported: false } }) });
      const pending = encode(id, review, entries);
      const saved = body === undefined
        ? await client.query('insert into ' + table + ' (id, body) values ($1, $2) on conflict (id) do nothing', [id, pending])
        : await client.query('update ' + table + ' set body = $2 where id = $1 and body = $3', [id, pending, body]);
      if (saved.rowCount !== 1) throw Error('PostgreSQL migration step reserved concurrently');
    });
    // An exception on either side of the receipt CAS leaves a durable status.
    const receipt = structuredClone(await effect());
    if (!isDeepStrictEqual(receipt.before, before)) throw Error('Migration driver changed the reserved precondition');
    await this.reconcile(context, command, receipt);
  }

  /** The installed owner authenticates any recovered receipt before calling
   * this API. Completing a reservation never runs or reissues an effect. */
  async reconcile(context: MigrationContext, command: MigrationCommand, receipt: MigrationReceipt): Promise<void> {
    context = structuredClone(context);
    command = structuredClone(command);
    receipt = structuredClone(receipt);
    validate(context, command);
    const { operationId: id, review } = command;
    const table = this.namespace + '.' + operations;
    await this.transaction(async client => {
      const reserved = await this.read(client, id, true);
      const { entries } = inspect(context, command, reserved);
      const entry = entries.find(e => e.command.step === command.step);
      if (!reserved || !entry || !isDeepStrictEqual(entry.command, command) || hash(receipt.before) !== entry.precondition)
        throw Error('No matching PostgreSQL migration reservation');
      if (entry.receipt !== undefined) {
        if (!isDeepStrictEqual(entry.receipt, receipt)) throw Error('Conflicting PostgreSQL migration receipt');
        return;
      }
      if (entry !== entries.at(-1)) throw Error('Unexpected unresolved PostgreSQL migration predecessor');
      delete entry.health;
      entry.receipt = receipt;
      const completed = encode(id, review, entries);
      if (!isDeepStrictEqual(inspect(context, command, completed).entries, entries))
        throw Error('Lossy PostgreSQL migration receipt');
      const saved = await client.query('update ' + table + ' set body = $2 where id = $1 and body = $3', [id, completed, reserved]);
      if (saved.rowCount !== 1) throw Error('PostgreSQL migration reservation changed');
    });
  }

  async status(context: MigrationContext, command: MigrationCommand): Promise<MigrationReceipt | undefined> {
    context = structuredClone(context);
    command = structuredClone(command);
    validate(context, command);
    const body = await this.transaction(client => this.read(client, command.operationId));
    const { entries } = inspect(context, command, body);
    const entry = entries.find(e => e.command.step === command.step);
    if (entry && !isDeepStrictEqual(entry.command, command)) throw Error('PostgreSQL migration request changed');
    return entry?.receipt;
  }

  /** issue is always followed by status in the same apply. Report the first
   * inconclusive window as held before allowing a later status to remeasure.
   * The only transition here is that acknowledgement in the owner journal. */
  async resumeHealth(context: MigrationContext, command: MigrationCommand): Promise<MigrationObservation | undefined> {
    context = structuredClone(context);
    command = structuredClone(command);
    validate(context, command);
    if (command.step !== 'check-' + command.target) throw Error('Expected a read-only health check');
    const { operationId: id, review } = command;
    return this.transaction(async client => {
      const body = await this.read(client, id, true);
      const { entries } = inspect(context, command, body);
      const last = entries.at(-1);
      if (!last?.health) return undefined;
      if (!isDeepStrictEqual(last.command, command)) throw Error('PostgreSQL health request changed');
      if (last.health.reported) return last.health.before;
      last.health.reported = true;
      const saved = await client.query('update ' + this.namespace + '.' + operations +
        ' set body = $2 where id = $1 and body = $3', [id, encode(id, review, entries), body]);
      if (saved.rowCount !== 1) throw Error('PostgreSQL health reservation changed');
      return undefined;
    });
  }

  /** Only hashes of membership keys leave the application snapshot. Merge a
   * sorted prior membership with the current rows; UUIDs need no time order. */
  async measure(pool: Pool, database: string, scope: string, rows: AsyncIterable<Fingerprint>, previous?: string): Promise<string> {
    if (pool === this.pool || database === this.target.database || !sha(scope) || (previous !== undefined && !sha(previous)))
      throw Error('Expected a separate management database and a bound record set');
    return this.transaction(async client => {
      const load = async (table: string, id: string) => {
        const { rows: [row] } = await client.query<{ body: string }>(
          'select body from ' + this.namespace + '.' + table + ' where id = $1', [id]);
        if (!row) throw Error('Missing retained PostgreSQL prefix');
        return row.body;
      };
      const save = async (table: string, id: string, body: string) => {
        const result = await client.query('insert into ' + this.namespace + '.' + table +
          ' (id, body) values ($1, $2) on conflict (id) do nothing', [id, body]);
        if (!result.rowCount && await load(table, id) !== body) throw Error('Conflicting PostgreSQL prefix evidence');
      };
      async function* oldKeys() {
        if (previous === undefined) return;
        const index: { scope: string; blocks: string[] } = JSON.parse(await load(manifests, previous));
        if (index.scope !== scope || !Array.isArray(index.blocks)) throw Error('PostgreSQL prefix declaration changed');
        for (const id of index.blocks) {
          if (!sha(id)) throw Error('Invalid PostgreSQL prefix page');
          const body = await load(pages, id);
          if (hash(body) !== id || body.length > 64 * pageSize || body.length % 64) throw Error('Corrupt PostgreSQL prefix page');
          for (let i = 0; i < body.length; i += 64) yield body.slice(i, i + 64);
        }
      }
      const keys = oldKeys();
      let expected = await keys.next();
      const current = createHash('sha256').update(scope), retained = current.copy();
      const blocks: string[] = [];
      let last = '', page = '';
      async function flush() {
        const id = hash(page);
        await save(pages, id, page);
        blocks.push(id);
        page = '';
      }
      for await (const { key, value } of rows) {
        if (!sha(key) || !sha(value) || key <= last) throw Error('Missing or duplicate protected PostgreSQL key');
        last = key;
        if (!expected.done && expected.value === key) {
          retained.update(key).update(value);
          expected = await keys.next();
        }
        current.update(key).update(value);
        page += key;
        if (page.length === 64 * pageSize) await flush();
      }
      if (!expected.done || (previous !== undefined && retained.digest('hex') !== previous))
        throw Error('Protected PostgreSQL records changed or disappeared');
      if (page) await flush();
      const digest = current.digest('hex');
      await save(manifests, digest, stableJson({ scope, blocks }));
      return digest;
    });
  }
}
