import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { hash } from './preserved-migration.js';
import { postgresIdentifier, postgresSession } from './preserved-postgres-store.js';

type State = 'open' | 'closed' | 'migrating';
type Action = 'initialize' | 'close' | 'open' | 'beginMigration' | 'endMigration';

export interface PostgresFenceDatabase {
  readonly database: string;
  readonly migrator: string;
  readonly writers: readonly string[];
}

export interface PostgresFenceOptions extends PostgresFenceDatabase {
  /** An explicitly provisioned data database and a private administrative
   * schema separate from both application objects and the management DB. */
  readonly schema: string;
  readonly admin: string;
  /** Complete, immutable inventory of a dedicated cluster, including this
   * database. Use the same inventory and admin on every participant. */
  readonly cluster?: readonly PostgresFenceDatabase[];
  /** Check an independently held, uninterrupted exclusive lease before
   * authorizing this state. Throw if the owner, admission or key is unknown.
   * The host must cover API/electors, privileged sessions, role/ACL changes,
   * connection attempts already in authentication, and all credentials.
   * Only the exact reviewed CLI may use the migrator during its window.
   * Retain the lease through uncertain outcomes and subsequent readback. */
  readonly assertAuthority: (state: State, key: string) => Promise<void>;
}

export interface PostgresFenceSnapshot {
  readonly state: State;
  readonly key: string;
  /** Closed epoch stays constant across a migration or verification window. */
  readonly epoch: string;
  /** Revision and digest change on every transition, even within one epoch. */
  readonly revision: number;
  readonly digest: string;
  /** All remaining client sessions, including idle sessions. A closed ACL
   * with inFlight > 0 cannot be used as a writer checkpoint. */
  readonly inFlight: number;
  /** Subset of inFlight observed idle outside any transaction in the open
   * state. Omitted when zero or when admission has already been revoked. */
  readonly idleSessions?: number;
}

type Head = Omit<PostgresFenceSnapshot, 'inFlight' | 'idleSessions'>;
const tableName = 'preserved_writer_fence';
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const transitions = {
  initialize: [undefined, 'open'],
  close: ['open', 'closed'],
  open: ['closed', 'open'],
  beginMigration: ['closed', 'migrating'],
  endMigration: ['migrating', 'closed'],
} as const;

function advance(binding: string, head: Head | undefined, action: Action, key: string): Head {
  if (!Object.hasOwn(transitions, action) || !sha(key) || transitions[action][0] !== head?.state)
    throw Error('Invalid PostgreSQL fence transition');
  const state = transitions[action][1];
  const revision = (head?.revision ?? 0) + 1;
  const digest = hash(['omnitron/postgres-fence/v1', binding, head?.digest ?? null, revision, action, key]);
  const epoch = action === 'beginMigration' || action === 'endMigration' ? head!.epoch : digest;
  return { state, key, epoch, revision, digest };
}

function sameHead(expected: Head, actual: Head) {
  if (!expected || expected.state !== actual.state || expected.key !== actual.key ||
      expected.epoch !== actual.epoch || expected.revision !== actual.revision || expected.digest !== actual.digest)
    throw Error('PostgreSQL fence changed since review');
}

function sameRoles(actual: readonly string[], expected: readonly string[]) {
  return actual.length === expected.length && actual.every((value, i) => value === expected[i]);
}

function clusterProfile(options: PostgresFenceOptions, max: number) {
  const { cluster, database, migrator, writers, admin } = options;
  if (cluster === undefined) return undefined;
  if (!Array.isArray(cluster) || cluster.length < 2 || cluster.length > 256 || max !== 1)
    throw Error('Expected a dedicated single-connection administrator pool per database');
  const databases = new Set(['postgres', 'template0', 'template1']);
  const roles = new Set([admin]);
  const inventory = cluster.map((member: PostgresFenceDatabase) => {
    postgresIdentifier(member.database);
    if (databases.has(member.database) || !Array.isArray(member.writers) ||
        !member.writers.length || member.writers.length > 256)
      throw Error('Invalid PostgreSQL cluster database inventory');
    databases.add(member.database);
    for (const role of [member.migrator, ...member.writers]) {
      postgresIdentifier(role);
      if (roles.has(role)) throw Error('Separate PostgreSQL cluster logins required');
      roles.add(role);
    }
    return { database: member.database, migrator: member.migrator, writers: [...member.writers].sort() };
  }).sort((a, b) => a.database < b.database ? -1 : 1);
  const own = inventory.find(member => member.database === database);
  if (!own || own.migrator !== migrator || !sameRoles(own.writers, [...writers].sort()))
    throw Error('Local PostgreSQL fence differs from cluster inventory');
  return inventory;
}

/** Explicit opt-in for a dedicated, trusted PostgreSQL cluster. The supplied
 * pool is exclusively for one administrator on the data database. Its
 * credentials must never be shared with a writer or the CLI. No SET ROLE,
 * client termination, implicit provisioning or ACL repair occurs here.
 *
 * CONNECT is checked only at login. A database ACL alone cannot exclude a
 * concurrent privileged login, a previously authenticated backend which is
 * not yet observable, or an independently running scheduler. The mandatory
 * external authority is part of the fence, not a substitute for readback.
 *
 * Provision before enrollment: one login superuser owning this database
 * and the private schema, unprivileged writer logins, and a distinct
 * unprivileged migrator with CONNECTION LIMIT 1. No other cluster logins,
 * memberships for these roles, two-phase commit or replication. Revoke all
 * database rights from PUBLIC, retain the owner's CREATE/TEMPORARY/CONNECT
 * and grant only CONNECT to writers. Privileges on application objects
 * and isolation of administrative credentials remain the host's duty.
 * This profile never converts roles in an existing deployment.
 *
 * With cluster set, use one dedicated max=1 pool per database, the same
 * trusted administrator and disjoint application/migration logins. Keep
 * management in another cluster. Revoke PUBLIC on postgres and template1.
 * Each participant must confirm its own journal and drain before the first
 * migration. Peer ACLs establish exclusion, never proof of another epoch.
 * Serialize CLI windows, including --verify, across the entire inventory. */
export class PostgresMigrationFence {
  private readonly table: string;
  private readonly target: { database: string; schema: string; role: string };
  private readonly writers: string[];
  private readonly migrator: string;
  private readonly cluster: readonly PostgresFenceDatabase[] | undefined;
  private readonly authority: PostgresFenceOptions['assertAuthority'];

  constructor(private readonly pool: Pool, options: PostgresFenceOptions) {
    const { database, schema, admin, writers, migrator, assertAuthority } = options;
    if (!Array.isArray(writers) || !writers.length || writers.length > 256 || typeof assertAuthority !== 'function' ||
        new Set([admin, migrator, ...writers]).size !== writers.length + 2 ||
        schema === 'public' || schema.startsWith('pg_') || schema === 'information_schema')
      throw Error('Separate PostgreSQL fence roles, authority and private schema are required');
    for (const name of [database, admin, migrator, ...writers]) postgresIdentifier(name);
    this.table = postgresIdentifier(schema) + '.' + tableName;
    this.target = { database, schema, role: admin };
    this.writers = [...writers].sort();
    this.migrator = migrator;
    this.cluster = clusterProfile(options, pool.options.max);
    this.authority = assertAuthority;
  }

  get database(): string { return this.target.database; }

  matches(database: string, migrator: string, writer: string): boolean {
    return this.database === database && this.migrator === migrator && this.writers.includes(writer);
  }

  /** One-time initialization only. An existing journal is never replaced. */
  initialize(key: string) { return this.transition('initialize', key); }

  close(expected: PostgresFenceSnapshot, key: string) { return this.transition('close', key, expected); }

  /** This is also the only supported CLI access window for --verify.
   * Bound the process externally and close its admission even on failure. */
  beginMigration(expected: PostgresFenceSnapshot, key: string) {
    return this.transition('beginMigration', key, expected);
  }

  endMigration(expected: PostgresFenceSnapshot, key: string) {
    return this.transition('endMigration', key, expected);
  }

  open(expected: PostgresFenceSnapshot, key: string) { return this.transition('open', key, expected); }

  /** After a lost acknowledgement inspect this record by key. Never infer
   * success from ACLs alone, or reissue a command to discover its outcome. */
  async read(): Promise<PostgresFenceSnapshot> {
    return postgresSession(this.pool, this.target, true, async client => {
      const { head, previous } = await this.history(client);
      if (!head) throw Error('Missing PostgreSQL fence journal');
      await this.authority(head.state, head.key);
      await this.acl(client, head.state);
      const { inFlight, idle } = await this.sessions(client, head.state === 'closed' ? previous : head.state);
      return { ...head, inFlight, ...(head.state === 'open' && idle ? { idleSessions: idle } : {}) };
    });
  }

  /** Wait only for sessions admitted before the revocation. A timeout or
   * any uncertain read leaves the journal and CONNECT revocation intact. */
  async drain(expected: PostgresFenceSnapshot, timeoutMs: number): Promise<PostgresFenceSnapshot> {
    if (expected.state !== 'closed' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000)
      throw Error('Invalid PostgreSQL fence drain');
    const pin = { ...expected };
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const status = await this.read();
      sameHead(pin, status);
      if (!status.inFlight) return status;
      const left = deadline - performance.now();
      if (left <= 0) throw Error('PostgreSQL fence held while sessions drain');
      await sleep(Math.min(100, left));
    }
  }

  private async transition(action: Action, key: string, expected?: PostgresFenceSnapshot) {
    const pin = expected && { ...expected };
    if (!sha(key) || (action === 'initialize') !== !pin) throw Error('Missing PostgreSQL fence key or prior state');
    const state = transitions[action][1];
    await this.authority(state, key);
    const committed = await postgresSession(this.pool, this.target, true, async client => {
      if (action === 'initialize') {
        await client.query('create table ' + this.table + ' (revision integer primary key, ' +
          'key text collate "C" not null unique, action text not null, digest text not null)');
      }
      const { head, binding, keys, previous } = await this.history(client);
      if (pin && head) sameHead(pin, head);
      if (!!pin !== !!head || keys.has(key)) throw Error('Missing history or reused PostgreSQL fence key');
      const next = advance(binding, head, action, key);
      await this.acl(client, head?.state ?? 'open');
      const { inFlight } = await this.sessions(client, head?.state === 'closed' ? previous : head?.state ?? 'open');
      if (head?.state === 'closed' && (inFlight || pin?.inFlight !== 0))
        throw Error('PostgreSQL fence must drain before granting access');
      if (action !== 'initialize') {
        const grant = state !== 'closed';
        const roles = action === 'open' || action === 'close' ? this.writers : [this.migrator];
        const sql = (grant ? 'grant' : 'revoke') + ' connect on database ' + postgresIdentifier(this.target.database) +
          (grant ? ' to ' : ' from ') + roles.map(postgresIdentifier).join(', ');
        await client.query(sql);
      }
      const stored = await client.query('insert into ' + this.table + ' (revision, key, action, digest) values ($1,$2,$3,$4)',
        [next.revision, key, action, next.digest]);
      if (stored.rowCount !== 1) throw Error('PostgreSQL fence was not recorded');
      await this.acl(client, state);
      await this.authority(state, key);
      return next;
    });
    // A fresh transaction observes the committed ACL, journal and sessions.
    const actual = await this.read();
    sameHead(committed, actual);
    return actual;
  }

  private async history(client: PoolClient) {
    // Advisory locks and application tables live in one database. The
    // shared catalog lock serializes decisions across all participants
    // and conflicts with concurrent GRANT/REVOKE until this transaction ends.
    if (this.cluster) await client.query('lock table pg_catalog.pg_database in share row exclusive mode');
    await client.query('lock table only ' + this.table + ' in exclusive mode');
    const { role, schema } = this.target;
    const profiles = this.cluster ?? [{ migrator: this.migrator, writers: this.writers }];
    const roles = [role, ...profiles.flatMap(member => [member.migrator, ...member.writers])];
    const identity = await client.query(`
      select (pg_control_system()).system_identifier::text as cluster, d.oid::text as database,
             c.oid::text as journal, n.oid::text as namespace
      from pg_database d, pg_class c join pg_namespace n on n.oid=c.relnamespace
      where d.datname=current_database() and not d.datistemplate and d.datallowconn
        and d.datdba=(select oid from pg_roles where rolname=current_user)
        and n.nspname=$1 and c.relname=$2 and c.relkind='r' and c.relpersistence='p'
        and c.relowner=d.datdba and not c.relrowsecurity and not c.relhasrules
        and not c.relhastriggers and not c.relhassubclass and not c.relispartition
        and not exists (select from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                        where a.grantee<>c.relowner)
        and not exists (select from pg_attribute a where a.attrelid=c.oid and a.attacl is not null)
        and current_setting('transaction_isolation')='read committed'
        and current_setting('full_page_writes')='on' and current_setting('track_activities')='on'
        and current_setting('max_prepared_transactions')='0'
        and not exists (select from pg_prepared_xacts)
        and not exists (select from pg_replication_slots)
        and not exists (select from pg_stat_replication)
        and not exists (select from pg_stat_wal_receiver)
        and not exists (select from pg_subscription)
        and not exists (select from pg_publication)`, [schema, tableName]);
    if (identity.rowCount !== 1) throw Error('Unverified PostgreSQL fence storage, durability or replication');
    const users = await client.query<{ name: string; id: string; admitted: boolean }>(`
      select r.rolname::text as name, r.oid::text as id,
        r.rolcanlogin and r.rolname=any($1::name[])
        and case when r.rolname=current_user then r.rolsuper
          else not (r.rolsuper or r.rolreplication or r.rolcreatedb or r.rolcreaterole or r.rolbypassrls) end
        and (r.rolname<>all($2::name[]) or r.rolconnlimit=1)
        and not exists (select from pg_auth_members m where r.oid in (m.member,m.roleid)) as admitted
      from pg_roles r where r.rolcanlogin or r.rolsuper or r.rolreplication
      order by r.rolname::text collate "C"`, [roles, profiles.map(member => member.migrator)]);
    if (users.rowCount !== roles.length || !users.rows.every(user => user.admitted === true))
      throw Error('Unverified PostgreSQL fence role or membership');
    const bound: unknown[] = [identity.rows[0], this.target, this.writers, this.migrator, users.rows];
    if (this.cluster) {
      const names = ['postgres', 'template0', 'template1', ...this.cluster.map(member => member.database)];
      const databases = await client.query(`
        select d.datname::text as name, d.oid::text as id,
               d.datdba=(select oid from pg_roles where rolname=current_user)
               and d.datallowconn=(d.datname<>'template0') and d.datistemplate=(d.datname in ('template0','template1'))
               and (d.datallowconn or (pg_stat_get_db_numbackends(d.oid)=0
                    and not exists (select from pg_stat_activity s where s.datid=d.oid)))
               and d.datname=any($1::name[]) as approved
        from pg_database d order by d.datname::text collate "C"`, [names]);
      if (databases.rowCount !== names.length || databases.rows.some(row => row.approved !== true))
        throw Error('Unverified PostgreSQL cluster database inventory');
      bound.push(this.cluster, databases.rows);
    }
    const binding = hash(bound);
    const rows = await client.query<{ revision: number; key: string; action: Action; digest: string }>(
      'select revision, key, action, digest from only ' + this.table + ' order by revision');
    let head: Head | undefined;
    let previous: State | undefined;
    const keys = new Set<string>();
    for (const item of rows.rows) {
      previous = head?.state;
      head = advance(binding, head, item.action, item.key);
      if (keys.has(item.key) || item.revision !== head.revision || item.digest !== head.digest)
        throw Error('PostgreSQL fence journal differs from the enrolled identities');
      keys.add(item.key);
    }
    return { head, binding, keys, previous };
  }

  private async acl(client: PoolClient, state: State) {
    const permitted = state === 'open' ? this.writers : state === 'migrating' ? [this.migrator] : [];
    const grants = await client.query<{ role: string; privilege: string }>(`
      select pg_get_userbyid(a.grantee)::text as role, a.privilege_type as privilege
      from pg_database d, lateral aclexplode(d.datacl) a
      where d.datname=current_database() and a.grantor=d.datdba and not a.is_grantable
        and not exists (select from aclexplode(d.datacl) x
                        where x.grantor<>d.datdba or x.grantee=0 or x.is_grantable)`);
    const expected = new Set(['CREATE', 'TEMPORARY', 'CONNECT'].map(right => this.target.role + '/' + right));
    for (const role of permitted) expected.add(role + '/CONNECT');
    for (const row of grants.rows) {
      if (!expected.delete(row.role + '/' + row.privilege)) throw Error('Unapproved PostgreSQL database ACL');
    }
    if (expected.size) throw Error('Missing or unverifiable PostgreSQL database ACL');
    const effective = await client.query(`
      select 1 from pg_roles r where rolcanlogin and
        has_database_privilege(r.oid, current_database(), 'CONNECT')
          is distinct from (r.rolname=any($1::name[]))`, [[this.target.role, ...permitted]]);
    if (effective.rowCount !== 0) throw Error('Effective PostgreSQL admission differs from the reviewed ACL');
    if (this.cluster) await this.peers(client, this.cluster, state === 'migrating');
  }

  private async peers(client: PoolClient, cluster: readonly PostgresFenceDatabase[], exclusive: boolean) {
    await client.query('select pg_stat_clear_snapshot()');
    const peers = await client.query<{
      database: string; safe: boolean; permitted: string[]; effective: string[]; sessions: string[]; total: number;
    }>(`
      select d.datname::text as database,
        not exists (select from aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
          where a.grantee=0 or a.grantor<>d.datdba or a.is_grantable
                or (a.grantee<>d.datdba and a.privilege_type<>'CONNECT'))
        and (select count(*) from aclexplode(d.datacl) a where a.grantee=d.datdba)=3 as safe,
        array(select pg_get_userbyid(a.grantee)::text from aclexplode(d.datacl) a
              where a.grantee<>d.datdba order by pg_get_userbyid(a.grantee)::text collate "C") as permitted,
        array(select r.rolname::text from pg_roles r where r.rolcanlogin and r.oid<>d.datdba
              and has_database_privilege(r.oid, d.oid, 'CONNECT') order by r.rolname::text collate "C") as effective,
        array(select case when backend_type='client backend' then usename::text end
              from pg_stat_activity where datid=d.oid) as sessions,
        pg_stat_get_db_numbackends(d.oid) as total
      from pg_database d where d.datname<>current_database() and d.datallowconn`);
    if (peers.rowCount !== cluster.length + 1) throw Error('Missing PostgreSQL cluster participant');
    for (const row of peers.rows) {
      const peer = cluster.find(member => member.database === row.database);
      const allowed = peer && !exclusive && row.permitted.length ? peer.writers : [];
      if (!row.safe || !sameRoles(row.permitted, allowed) || !sameRoles(row.effective, allowed))
        throw Error('Unapproved PostgreSQL peer database ACL');
      const admins = row.sessions.filter(role => role === this.target.role).length;
      if (row.sessions.length !== row.total || admins > (peer ? 1 : 0) ||
          row.sessions.some(role => role !== this.target.role && !allowed.includes(role)))
        throw Error('Unexpected PostgreSQL peer session');
    }
  }

  private async sessions(client: PoolClient, admitted: State | undefined) {
    await client.query('select pg_stat_clear_snapshot()');
    const sessions = await client.query<{ role: string; kind: string; total: number; own: boolean; idle: boolean }>(`
      select usename::text as role, backend_type as kind, pg_stat_get_db_numbackends(datid) as total,
             pid=pg_backend_pid() as own, state='idle' and xact_start is null as idle
      from pg_stat_activity where datname=current_database()`);
    const others = sessions.rows.filter(row => !row.own);
    // Check the total independently of usernames. Include our own row so
    // even a result with no other clients must agree with the backend count.
    if (others.length + 1 !== sessions.rows.length || sessions.rows.some(row => row.total !== sessions.rows.length))
      throw Error('Inconsistent PostgreSQL session count');
    const allowed = admitted === 'open' ? this.writers : admitted === 'migrating' ? [this.migrator] : [];
    if (others.some(({ role, kind }) => kind !== 'client backend' || !allowed.includes(role)) ||
        (admitted === 'migrating' && others.length > 1))
      throw Error('Unexpected PostgreSQL session during migration admission');
    return { inFlight: others.length, idle: others.filter(row => row.idle === true).length };
  }
}
