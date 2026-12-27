import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { assertOperationId, CommandError, ExecutionEngine } from '@xec-sh/core';
import { Client } from 'pg';
import { withClosureLibraryPath } from '../release/closure-library-path.js';
import { frozenMember, verifyFrozenApplication } from '../release/frozen-installation.js';
import { readInstalledReleaseReceipt } from '../release/installed-origin.js';
import { releaseArtifactOrigins } from '../release/origin.js';
import { sha256File } from '../release/portable-archive.js';
import { releaseTreeDigest } from '../release/runtime-provenance.js';
import { readReleaseManifestRecord } from '../release/store.js';
import { assertReleaseTarget, releaseNodeOptions, targetRuntime } from '../release/target-runtime.js';
import { COMPILED_MIGRATION_ENTRY, migrationDatabaseEnvironment, migrationExecutionTimeout } from '../services/migration-target.js';
import {
  commandFor, hash, migrationReviewDigest, schema, validateMigrationLayout,
  type MigrationCommand, type MigrationContext, type MigrationObservation, type MigrationRole,
} from './preserved-migration.js';
import type { PostgresMigrationFence, PostgresFenceSnapshot } from './preserved-postgres-fence.js';
import { postgresIdentifier } from './preserved-postgres-store.js';

/** Installed owner configuration, never a command payload. Bind the three
 * physical roots to the prepared receipts when enrolling the owner. */
export interface PreservedMigrationProfile {
  context: MigrationContext;
  operationId: string;
  app: string;
  database: string;
  schema: string;
  applicationRole: string;
  migratorRole: string;
  ownerPackage: string;
  releasesRoot: string;
  installations: Record<MigrationRole, { root: string; treeSha256: string }>;
  migrationTimeoutMs?: number;
}

export interface PreservedMigrationAuthority {
  fence: PostgresMigrationFence;
  /** The remaining data databases of the same approved layout. */
  peers?: readonly PostgresMigrationFence[];
  /** Resolve the two local credentials afresh. Neither enters a receipt. */
  resolve(): Promise<{ applicationUrl: string; migratorUrl: string }>;
  /** Recheck the exclusive lease, pinned execution owner, prepared trees
   * and project-specific object rights, including application grants after up.
   * Use the administrator, never hold a migrator connection in this callback. */
  assertAccess(role: MigrationRole, action: 'up' | 'verify'): Promise<void>;
  /** Compare the live protected prefix, schema and permanent closed epoch
   * immediately before up. Only the temporary CONNECT admission may differ. */
  assertBefore(command: MigrationCommand, before: MigrationObservation): Promise<void>;
  /** Independent administrative read of both journals and physical objects.
   * Use the same aggregation as the enrolled layout, without invoking a CLI. */
  inspect(): Promise<Pick<MigrationObservation, 'history' | 'physical'>>;
}

async function installation(profile: PreservedMigrationProfile, role: MigrationRole) {
  const { id, manifestSha256 } = profile.context.qualification[role];
  const { root, treeSha256 } = profile.installations[role];
  const { manifest, sha256 } = readReleaseManifestRecord(id, profile.releasesRoot);
  if (!manifest || sha256 !== manifestSha256) throw Error('Preserved migration manifest changed');
  const entry = releaseArtifactOrigins(manifest, manifestSha256).find(item => item.app === profile.app);
  const programs = entry?.artifact.packageSource?.migrationPrograms;
  const program = programs?.[0];
  if (!entry?.artifact.launch || programs?.length !== 1 || program?.mode !== 'script' ||
      program.source !== 'src/database/migrate.ts' || program.release !== COMPILED_MIGRATION_ENTRY)
    throw Error('Expected one admitted compiled PostgreSQL migration CLI');
  const receipt = await readInstalledReleaseReceipt(root);
  const runtime = await targetRuntime();
  assertReleaseTarget(entry.manifest.builtWith.target, runtime);
  assertReleaseTarget(receipt.target, runtime);
  if (receipt.version !== 2 || receipt.ownerPackage !== profile.ownerPackage || receipt.treeSha256 !== treeSha256 ||
      !isDeepStrictEqual(receipt.origin, entry.origin) || receipt.installedFrameworkCommit !== entry.origin.frameworkCommit ||
      !receipt.artifactPayloadUnchanged || !receipt.frameworkContentUnchanged)
    throw Error('Preserved migration installation differs from admission');
  const nodeOptions = releaseNodeOptions(receipt.nodeOptions);
  await verifyFrozenApplication(root, entry.artifact.launch, runtime, nodeOptions);
  const file = await frozenMember(root, COMPILED_MIGRATION_ENTRY);
  if (await sha256File(file) !== program.releaseSha256 || await releaseTreeDigest(root) !== treeSha256)
    throw Error('Preserved migration CLI or dependency tree changed');
  return { root, file, nodeOptions, producer: entry.artifact.app, digest: program.releaseSha256 };
}

async function connection(profile: PreservedMigrationProfile, owner: PreservedMigrationAuthority, producer: string) {
  try {
    const credentials = await owner.resolve();
    const parse = (url: string) => migrationDatabaseEnvironment(producer, url, profile.database, 'script');
    const app = parse(credentials.applicationUrl), db = parse(credentials.migratorUrl);
    const endpoint = JSON.stringify([db.host + ':' + db.port, db.database]);
    if (app.host !== db.host || app.port !== db.port || app.user !== profile.applicationRole ||
        db.user !== profile.migratorRole || !db.password || db.password.includes('\0') ||
        !profile.context.layout.endpoints.includes(endpoint)) throw Error();
    // The same physical role, database and search schema must resolve in the
    // actual login, not just in a parsed URL. Release the single slot before CLI.
    const client = new Client({ host: db.host, port: db.port, database: db.database, user: db.user,
      password: db.password, connectionTimeoutMillis: 5000, statement_timeout: 5000, ssl: false });
    try {
      await client.connect();
      const result = await client.query(`
        select 1 from pg_catalog.pg_roles r where r.rolname=current_user and current_user=session_user
          and current_user::text=$1 and current_database()::text=$2 and current_schema()::text=$3
          and current_schemas(false)::text[]=array[$3::text] and not pg_is_in_recovery()
          and r.rolcanlogin and r.rolconnlimit=1 and not r.rolsuper and not r.rolreplication
          and not r.rolcreatedb and not r.rolcreaterole and not r.rolbypassrls
          and not has_database_privilege($4::name, current_database(), 'CONNECT')`,
      [profile.migratorRole, profile.database, profile.schema, profile.applicationRole]);
      if (result.rowCount !== 1) throw Error();
    } finally { await client.end(); }
    return db.env;
  } catch { throw Error('Preserved migration endpoint or separate login not confirmed'); }
}

/** Read a stable cut of the whole database set under the owner's external
 * lease. The permanent epoch survives CLI windows. The digest also binds
 * the short-lived grants and revocations, even if their epoch is unchanged. */
export async function readPostgresMigrationBarrier(databases: readonly string[], fences: readonly PostgresMigrationFence[]) {
  const names = [...databases].sort();
  const ordered = [...fences].sort((a, b) => a.database < b.database ? -1 : a.database > b.database ? 1 : 0);
  if (!names.length || new Set(names).size !== names.length ||
      !isDeepStrictEqual(ordered.map(f => f.database), names)) throw Error('Incomplete PostgreSQL barrier inventory');
  const collect = async () => {
    const snapshots: PostgresFenceSnapshot[] = [];
    for (const member of ordered) snapshots.push(structuredClone(await member.read()));
    return snapshots;
  };
  const rows = await collect();
  const state = rows[0]!.state;
  if (state === 'migrating' || rows.some(r => r.state !== state || !Number.isSafeInteger(r.inFlight) ||
      r.inFlight < 0 || (state === 'closed' && r.inFlight !== 0)) || !isDeepStrictEqual(rows, await collect()))
    throw Error('PostgreSQL barrier is transitioning, occupied or changed');
  const epochs = names.map((name, i) => [name, rows[i]!.epoch]);
  const idleSessions = rows.reduce((sum, r) => sum + (r.idleSessions ?? 0), 0);
  return {
    state, epoch: rows.length === 1 ? rows[0]!.epoch : hash(['omnitron/database-epoch/v1', epochs]),
    digest: hash(['omnitron/database-barriers/v1', names, rows]),
    inFlight: rows.reduce((sum, r) => sum + r.inFlight, 0), ...(idleSessions && { idleSessions }),
    members: Object.fromEntries(names.map((name, i) => [name, rows[i]!])) as Record<string, PostgresFenceSnapshot>,
  };
}

/** Intended only as host.migrate beneath the durable owner reservation.
 * The CLI has no generic argv, environment, SQL or executable override. */
export function createPreservedMigrationRunner(input: PreservedMigrationProfile, owner: PreservedMigrationAuthority) {
  const profile = structuredClone(input);
  const { context, operationId, installations } = profile;
  assertOperationId(operationId);
  validateMigrationLayout(context);
  const review = migrationReviewDigest(context);
  const timeout = migrationExecutionTimeout(profile.migrationTimeoutMs);
  const roles = ['incumbent', 'candidate', 'recovery'] as const;
  for (const name of [profile.database, profile.schema, profile.applicationRole, profile.migratorRole])
    postgresIdentifier(name);
  if (operationId.toLowerCase() !== operationId || !context.layout.applications.includes(profile.app) ||
      !context.layout.databases.includes(profile.database) || profile.applicationRole === profile.migratorRole ||
      !isAbsolute(profile.ownerPackage) || !isAbsolute(profile.releasesRoot) ||
      roles.some(r => !isAbsolute(installations[r].root) || !/^[a-f0-9]{64}$/.test(installations[r].treeSha256)) ||
      new Set(roles.map(r => installations[r].root)).size !== roles.length)
    throw Error('Missing independent PostgreSQL migrator or reviewed installation');

  const fence = owner.fence;
  if (!fence.matches(profile.database, profile.migratorRole, profile.applicationRole))
    throw Error('The PostgreSQL fence does not cover the approved database and roles');
  const fences = [fence, ...(owner.peers ?? [])];
  const barrier = () => readPostgresMigrationBarrier(context.layout.databases, fences);

  async function admission(window: PostgresFenceSnapshot) {
    const status = await fence.read();
    if (window.state !== 'migrating' || window.inFlight !== 0 || !isDeepStrictEqual(window, status))
      throw Error('Preserved migration window changed or is occupied');
  }

  async function run(role: MigrationRole, window: PostgresFenceSnapshot,
    write?: { command: MigrationCommand; before: MigrationObservation }) {
    const action = write ? 'up' : 'verify';
    await admission(window);
    await owner.assertAccess(role, action);
    const { root, file, nodeOptions, producer, digest } = await installation(profile, role);
    const database = await connection(profile, owner, producer);
    const env = withClosureLibraryPath({ ...database, NODE_OPTIONS: nodeOptions, NODE_PATH: '', TZ: 'UTC', LC_ALL: 'C',
      ...(!write && { PGOPTIONS: '-c default_transaction_read_only=on' }) }, { verifiedRoot: root }, {});
    await owner.assertAccess(role, action);
    if (write) {
      await owner.assertBefore({ ...write.command }, structuredClone(write.before));
      const { history, physical } = await owner.inspect();
      if (history !== write.before.history || physical !== write.before.physical)
        throw Error('PostgreSQL migration precondition changed before execution');
    }
    await admission(window);
    if (await frozenMember(root, COMPILED_MIGRATION_ENTRY) !== file || await sha256File(file) !== digest)
      throw Error('Preserved migration CLI changed before execution');
    const deadline = AbortSignal.timeout(timeout);
    const engine = new ExecutionEngine({ defaultTimeout: 0, adapters: { local: { killSignal: 'SIGKILL' } } });
    try {
      const result = await engine.execute({ command: process.execPath, args: [file, write ? 'up' : '--verify'],
        envMode: 'replace', env: env!, cwd: root, shell: false, adapter: 'local', timeout: 0, signal: deadline,
        nothrow: false, maxBuffer: 1024 * 1024 });
      if (deadline.aborted || !result.ok || result.exitCode !== 0) throw Error();
      return result.exitCode;
    } catch (error) {
      // nothrow would also collapse adapter failures to exit 1.
      if (!deadline.aborted && error instanceof CommandError && !error.signal && !error.aborted &&
          (error.exitCode === 1 || error.exitCode === 2)) return error.exitCode;
    } finally { await engine.dispose(); }
    // Never serialize driver stderr, connection options or the Xec result.
    throw Error('Preserved migration CLI outcome unknown');
  }

  async function position() {
    const { history, physical } = await owner.inspect();
    const index = context.layout.schemas.findIndex(s => s.history === history);
    const row = context.layout.schemas[index];
    if (!row || (row.physical !== physical && !row.repairs?.some(r => r.physical === physical)))
      throw Error('Unrecognized PostgreSQL migration result');
    return { index, complete: row.physical === physical };
  }

  async function verify(role: MigrationRole, window: PostgresFenceSnapshot, index: number) {
    await admission(window);
    const expected = { index, complete: true };
    if (!roles.includes(role) || !isDeepStrictEqual(await position(), expected) || await run(role, window) !== 0 ||
        !isDeepStrictEqual(await position(), expected))
      throw Error('Preserved migration CLI verification failed');
    await admission(window);
  }

  /** No CLI runs and no login is granted during this read. Bind the
   * independent physical/history inspection to a specific installation
   * and stable ACL revision. Only verify() can attest a CLI result. */
  async function inspectInstalled(role: MigrationRole) {
    if (!roles.includes(role)) throw Error('Unknown migration installation');
    const pin = await barrier();
    await owner.assertAccess(role, 'verify');
    const { digest } = await installation(profile, role);
    const measured = await owner.inspect();
    const index = context.layout.schemas.findIndex(item => item.history === measured.history);
    const row = context.layout.schemas[index];
    const complete = !!row && measured.physical === row.physical;
    if (!row || (!complete && !row.repairs?.some(item => item.physical === measured.physical)) ||
        (pin.state === 'open' && (!complete || index !== (role === 'incumbent' ? 0 : context.qualification.addedMigrations.length))))
      throw Error('PostgreSQL observation does not match an admitted installation');
    await owner.assertAccess(role, 'verify');
    if (!isDeepStrictEqual(pin, await barrier())) throw Error('PostgreSQL barrier changed during inspection');
    return { operationId, review, role, app: profile.app, database: profile.database,
      manifestSha256: context.qualification[role].manifestSha256, programSha256: digest,
      state: pin.state, epoch: pin.epoch, barrierDigest: pin.digest, index, complete,
      history: measured.history, physical: measured.physical };
  }

  async function migrate(command: MigrationCommand, before: MigrationObservation): Promise<'confirmed' | 'refused'> {
    command = structuredClone(command);
    before = structuredClone(before);
    const start = schema(context, before);
    const { step, target } = command;
    if (!isDeepStrictEqual(command, commandFor(operationId, review, step, command.previous)) ||
        !/^[a-f0-9]{64}$/.test(command.previous) || before.barrier.state !== 'closed' ||
        !(step === 'migrate' && start === 0 && before.verification === 'passed' ||
          step === 'complete' && before.verification === 'incomplete' && (start === 1 ||
            context.layout.schemas[start]?.repairs?.some(r => r.physical === before.physical))))
      throw Error('PostgreSQL migration command is outside the qualified transition');
    const group = await barrier();
    const closed = group.members[profile.database]!;
    if (group.state !== 'closed' || group.epoch !== before.barrier.epoch)
      throw Error('No matching drained PostgreSQL barrier');
    const window = await fence.beginMigration(closed, hash([command.key, 'begin']));
    const execute = async (): Promise<'confirmed' | 'refused'> => {
      if (step === 'migrate') {
        // Verify both programs on the incumbent prefix. Pending additions
        // are permitted here, but never as evidence of final completion.
        await verify('incumbent', window, 0);
        await verify(target, window, 0);
      }
      const exit = await run(target, window, { command, before });
      await admission(window);
      const after = await position();
      if (after.index < start) throw Error('PostgreSQL migration moved backwards');
      // A definitive partial outcome only authorizes the rehearsed recovery
      // decision in successor(). No --verify failure grants a repair attempt.
      if (!after.complete || after.index !== context.qualification.addedMigrations.length) {
        if (after.index === 0) await verify('incumbent', window, 0);
        return 'refused';
      }
      await verify(target, window, after.index);
      return exit === 0 ? 'confirmed' : 'refused';
    };
    // Revoke CONNECT even if the command failed or its acknowledgement was
    // lost. Do not turn a cleanup failure into an ordinary CLI refusal.
    const result = await execute().then(outcome => ({ outcome }), error => ({ error }));
    let after: PostgresFenceSnapshot;
    try {
      after = await fence.endMigration(window, hash([command.key, 'end']));
      await fence.drain(after, 5000);
    } catch (error) {
      if ('error' in result)
        throw new AggregateError([result.error, error], 'CLI outcome and revocation require reconciliation', { cause: error });
      throw error;
    }
    if ('error' in result) throw result.error;
    const current = await barrier();
    if (current.state !== 'closed' || current.epoch !== group.epoch ||
        current.members[profile.database]!.digest !== after.digest ||
        context.layout.databases.some(name => name !== profile.database &&
          !isDeepStrictEqual(current.members[name], group.members[name])))
      throw Error('PostgreSQL barrier changed outside the migration window');
    return result.outcome;
  }
  return { migrate, inspectInstalled, verify: async (role: MigrationRole) => verify(role, await fence.read(),
    role === 'incumbent' ? 0 : context.qualification.addedMigrations.length) };
}
