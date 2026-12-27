import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import {
  commandFor, hash, migrationReviewDigest, type MigrationObservation, type MigrationRole,
} from '../../src/project/preserved-migration.js';
import {
  createPreservedMigrationRunner, readPostgresMigrationBarrier, type PreservedMigrationAuthority, type PreservedMigrationProfile,
} from '../../src/project/preserved-migration-runner.js';
import type { PostgresFenceSnapshot } from '../../src/project/preserved-postgres-fence.js';
import { writeInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { releaseArtifactOrigins } from '../../src/release/origin.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';

const login = vi.hoisted(() => ({ count: 0, allowed: true }));
vi.mock('pg', async original => ({
  ...await original<typeof import('pg')>(),
  Client: class {
    async connect() { if (++login.count !== 1) throw Error('Migrator slot in use'); }
    async query() { return { rowCount: Number(login.allowed) }; }
    async end() { login.count--; }
  },
}));

const runtime = vi.hoisted(() => ({ platform: process.platform, arch: process.arch, node: process.version,
  abi: process.versions.modules, libc: null, executableSha256: '9'.repeat(64) }));
vi.mock('../../src/release/target-runtime.js', async original => ({
  ...await original<typeof import('../../src/release/target-runtime.js')>(), targetRuntime: async () => runtime,
}));

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  login.allowed = true;
  for (const root of cleanup.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

// An actual frozen CLI in a child process. Never connect to a network or
// inherit application, infrastructure or supervisor credentials.
const script = `import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
const mode = process.argv[2];
assert.equal(process.argv.length, 3);
assert.ok(['up', '--verify'].includes(mode));
assert.equal(process.env.WORKER__DATABASE__USER, 'migrator');
assert.equal(process.env.WORKER__DATABASE__PASSWORD, 'isolated');
assert.equal(process.env.WORKER__DATABASE__DATABASE, 'demo');
assert.equal(process.env.DATABASE_URL, 'postgres://migrator:isolated@localhost/demo');
assert.equal(process.env.PGOPTIONS, mode === 'up' ? undefined : '-c default_transaction_read_only=on');
assert.equal(process.env.PGPASSWORD, undefined);
assert.equal(process.env.SUPERVISOR_TOKEN, undefined);
assert.equal(process.env.NODE_PATH, '');
appendFileSync('../actions', basename(process.cwd()) + ' ' + mode + '\\n');
if (existsSync('../kill-' + mode)) process.kill(process.pid, 'SIGTERM');
if (existsSync('../refuse-' + mode)) { console.error('isolated private diagnostic'); process.exitCode = 2; }
`;

async function fixture(partial = false) {
  const { input } = qualificationFixture();
  const admitted = await qualifyPreservedMigration(input);
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'migration-runner-')));
  cleanup.push(dir);
  const role: MigrationRole = partial ? 'recovery' : 'candidate';
  const root = join(dir, role), id = admitted[role].id, release = join(dir, id);
  const source = 'src/database/migrate.ts', entry = 'dist/database/migrate.js';
  await fs.mkdir(release);
  await fs.mkdir(join(root, 'dist/database'), { mode: 0o700, recursive: true });
  await fs.writeFile(join(root, 'package.json'), '{"type":"module"}');
  await fs.writeFile(join(root, 'dist/main.js'), 'throw Error("Application must not start")');
  await fs.writeFile(join(root, entry), script);
  const closure = JSON.stringify({ protocol: 1, runtime, nodeOptions: '', payloadSha256: await releaseTreeDigest(root, true) });
  await fs.writeFile(join(root, '.omnitron-closure.json'), closure);
  const manifest: ReleaseManifest = { id, project: { repo: 'project', commit: '1'.repeat(40) },
    omni: { repo: 'platform', commit: '2'.repeat(40) }, builtAt: '', builtBy: 'tester', gates: [],
    builtWith: { omnitron: 'fixture', packages: [], target: runtime },
    artifacts: [{ app: 'worker', version: '1', bytes: 1, sha256: hash('artifact'),
      launch: { file: 'dist/main.js', mode: 'script', closureSha256: digest(closure) },
      packageSource: { directory: '.', manifestBlob: '3'.repeat(40), migrations: {},
        migrationPrograms: [{ mode: 'script', release: entry, source, sourceBlob: '4'.repeat(40),
          sourceSha256: hash(source), releaseSha256: digest(script) }] } }] };
  const manifestSha256 = digest(JSON.stringify(manifest));
  await fs.writeFile(join(release, 'manifest.json'), JSON.stringify(manifest));
  const prior = join(dir, 'incumbent'), old = { ...manifest, id: admitted.incumbent.id };
  await fs.mkdir(join(dir, old.id));
  await fs.writeFile(join(dir, old.id, 'manifest.json'), JSON.stringify(old));
  await fs.cp(root, prior, { recursive: true });
  const install = async (artifact: ReleaseManifest, directory: string) => {
    const { origin } = releaseArtifactOrigins(artifact, digest(JSON.stringify(artifact)))[0]!;
    const treeSha256 = await releaseTreeDigest(directory);
    await writeInstalledReleaseReceipt(directory, { version: 2, origin, root: directory, treeSha256, target: runtime,
      nodeOptions: '', ownerPackage: dir, installedFrameworkCommit: origin.frameworkCommit, artifactPayloadUnchanged: true,
      frameworkContentUnchanged: true });
    return { root: directory, treeSha256 };
  };
  const incumbent = await install(old, prior), { treeSha256 } = await install(manifest, root);
  const qualification = { ...admitted, incumbent: { ...admitted.incumbent, manifestSha256: digest(JSON.stringify(old)) },
    [role]: { ...admitted[role], manifestSha256 } };
  const layout = {
    owner: hash('owner'), inventory: hash('inventory'), infrastructure: hash('infrastructure'),
    dataIdentity: hash('data'), databases: ['demo'], endpoints: ['["localhost:5432","demo"]'],
    writers: ['api'], applications: ['worker'], restoreProof: hash('restore'),
    launches: { incumbent: hash('A'), candidate: hash('B'), recovery: hash('C') },
    schemas: [0, 1, 2].map(i => ({ applied: qualification.addedMigrations.slice(0, i),
      history: hash('history-' + i), physical: hash('physical-' + i) })),
  };
  const context = { qualification, layout }, operationId = randomUUID();
  const profile: PreservedMigrationProfile = { context, operationId, app: 'worker', ownerPackage: dir, releasesRoot: dir,
    schema: 'public', database: 'demo', applicationRole: 'application', migratorRole: 'migrator',
    installations: { incumbent,
      candidate: { root: join(dir, 'candidate'), treeSha256 }, recovery: { root: join(dir, 'recovery'), treeSha256 } } };
  const review = migrationReviewDigest(context);
  const command = commandFor(operationId, review, partial ? 'complete' : 'migrate', hash('previous'));
  const epoch = hash('epoch'), position = layout.schemas[Number(partial)]!;
  const before: MigrationObservation = {
    owner: layout.owner, inventory: layout.inventory, infrastructure: layout.infrastructure, dataIdentity: layout.dataIdentity,
    history: position.history, physical: position.physical, verification: partial ? 'incomplete' : 'passed',
    barrier: { state: 'closed', writers: layout.writers, inFlight: 0, epoch }, serving: null,
    records: { items: hash('items'), receipts: hash('receipts') }, ledger: hash('ledger'),
  };
  let status: PostgresFenceSnapshot = { state: 'closed', key: hash('before'), epoch, inFlight: 0, revision: 2, digest: hash('closed') };
  const read = async () => ({ ...status });
  const transition = (state: 'closed' | 'migrating') => vi.fn(async (pin: PostgresFenceSnapshot, key: string) => {
    expect(status).toEqual(pin);
    status = { ...pin, state, key, revision: pin.revision + 1, digest: hash(key) };
    return read();
  });
  const fence = { read, database: 'demo', matches: (db: string, role: string, writer: string) =>
    db === 'demo' && role === 'migrator' && writer === 'application',
  beginMigration: transition('migrating'), endMigration: transition('closed'), drain: vi.fn(read) };
  const credentials = { applicationUrl: 'postgres://application:private@localhost/demo',
    migratorUrl: 'postgres://migrator:isolated@localhost/demo' };
  const actions = () => fs.readFile(join(dir, 'actions'), 'utf8').catch(() => '');
  const authority = { fence: fence as unknown as PreservedMigrationAuthority['fence'],
    resolve: async () => credentials, assertAccess: vi.fn(async () => { expect(login.count).toBe(0); }),
    inspect: vi.fn(async () => (await actions()).includes(' up\n') ? layout.schemas[2]! : position),
    assertBefore: vi.fn(async () => { expect(status.state).toBe('migrating'); }) };
  const runner = createPreservedMigrationRunner(profile, authority);
  return { dir, root, profile, command, before, actions, credentials, authority, runner, fence,
    setState: (state: PostgresFenceSnapshot['state']) => { status = { ...status, state }; } };
}

it('measures open and closed states without a CLI invocation or a temporary login', async () => {
  const f = await fixture();
  const observed = await f.runner.inspectInstalled('incumbent');
  expect(observed).toMatchObject({ state: 'closed', index: 0, epoch: f.before.barrier.epoch,
    physical: f.before.physical, history: f.before.history, complete: true });
  expect(observed).not.toHaveProperty('exitCode');
  f.setState('open');
  await expect(f.runner.inspectInstalled('candidate')).rejects.toThrow('observation');
  await expect(f.runner.inspectInstalled('incumbent')).resolves.toMatchObject({ state: 'open' });
  f.setState('migrating');
  await expect(f.runner.inspectInstalled('incumbent')).rejects.toThrow('barrier');
  expect(f.fence.beginMigration).not.toHaveBeenCalled();
  expect(await f.actions()).toBe('');
});

it('rejects an inconsistent role binding, physical drift and a changed gate during an independent read', async () => {
  const f = await fixture();
  expect(() => createPreservedMigrationRunner({ ...f.profile, applicationRole: 'stranger' }, f.authority))
    .toThrow('roles');
  f.authority.inspect.mockResolvedValueOnce({ ...f.profile.context.layout.schemas[0]!, physical: hash('unknown') });
  await expect(f.runner.inspectInstalled('incumbent')).rejects.toThrow('observation');
  f.authority.inspect.mockImplementationOnce(async () => {
    f.setState('open');
    return f.profile.context.layout.schemas[0]!;
  });
  await expect(f.runner.inspectInstalled('incumbent')).rejects.toThrow('barrier changed');
  expect(await f.actions()).toBe('');
});

it('binds a multi-database migration to all epochs and rejects missing, mixed or drifting peers', async () => {
  const f = await fixture();
  const context = f.profile.context;
  const dbs = context.layout.databases = ['demo', 'other'];
  context.layout.endpoints.push('["localhost:5432","other"]');
  const local = f.authority.fence;
  const peer = { database: 'other', read: vi.fn(async () => ({ ...await f.fence.read(), epoch: hash('other') })) };
  const other = peer as unknown as typeof local;
  const snapshot = () => readPostgresMigrationBarrier(dbs, [other, local]);
  const group = await snapshot();
  expect(group).toEqual(await readPostgresMigrationBarrier([...dbs].reverse(), [local, other]));
  await expect(readPostgresMigrationBarrier(dbs, [local])).rejects.toThrow('inventory');
  await expect(readPostgresMigrationBarrier(dbs, [local, local])).rejects.toThrow('inventory');
  peer.read.mockResolvedValueOnce({ ...await peer.read(), state: 'open' });
  await expect(snapshot()).rejects.toThrow('barrier');
  peer.read.mockResolvedValueOnce({ ...await peer.read(), digest: hash('changed') });
  await expect(snapshot()).rejects.toThrow('barrier');
  const runner = createPreservedMigrationRunner(f.profile, { ...f.authority, peers: [other] });
  const command = commandFor(f.profile.operationId, migrationReviewDigest(context), 'migrate', f.command.previous);
  await expect(runner.migrate(command, f.before)).rejects.toThrow('drained');
  expect(f.fence.beginMigration).not.toHaveBeenCalled();
  peer.read.mockResolvedValue(await peer.read());
  f.before.barrier.epoch = group.epoch;
  await expect(runner.migrate(command, f.before)).resolves.toBe('confirmed');
  expect(f.fence.beginMigration).toHaveBeenCalledOnce();
});

it('uses one fenced window, strict verification and an isolated child-only migrator environment', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://application:private@localhost/demo');
  vi.stubEnv('WORKER__DATABASE__USER', 'application');
  vi.stubEnv('PGPASSWORD', 'admin');
  vi.stubEnv('SUPERVISOR_TOKEN', 'private');
  const f = await fixture();
  await expect(f.runner.verify('candidate')).rejects.toThrow('window');
  expect(await f.runner.migrate(f.command, f.before)).toBe('confirmed');
  expect(await f.actions()).toBe('incumbent --verify\ncandidate --verify\ncandidate up\ncandidate --verify\n');
  expect(f.authority.assertBefore).toHaveBeenCalledWith(f.command, f.before);
  expect(f.fence.beginMigration).toHaveBeenCalledOnce();
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
  expect(f.fence.drain).toHaveBeenCalledOnce();
  expect(process.env['WORKER__DATABASE__USER']).toBe('application');
  expect(process.env['DATABASE_URL']).toBe(f.credentials.applicationUrl);
});

it('runs only the recovery CLI on a qualified partial and requires its final verification', async () => {
  const f = await fixture(true);
  await fs.writeFile(join(f.dir, 'refuse---verify'), '');
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow(/^Preserved migration CLI verification failed$/);
  expect(await f.actions()).toBe('recovery up\nrecovery --verify\n');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});

it('does not mutate when preflight fails or leak driver stderr', async () => {
  const f = await fixture();
  await fs.writeFile(join(f.dir, 'refuse---verify'), '');
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow(/^Preserved migration CLI verification failed$/);
  expect(await f.actions()).toBe('incumbent --verify\n');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});

it('rejects a changed operation, database, role, destination or native access before up', async () => {
  const f = await fixture();
  await expect(f.runner.migrate({ ...f.command, operationId: randomUUID() }, f.before)).rejects.toThrow('qualified transition');
  expect(f.fence.beginMigration).not.toHaveBeenCalled();
  for (const url of [f.credentials.applicationUrl, 'postgres://migrator:private@localhost/other',
    'postgres://migrator:private@other/demo', 'postgres://migrator:private@localhost/demo?user=admin']) {
    f.credentials.migratorUrl = url;
    await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('login not confirmed');
  }
  f.credentials.migratorUrl = 'postgres://migrator:isolated@localhost/demo';
  login.allowed = false;
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('login not confirmed');
  expect(await f.actions()).toBe('');
  expect(login.count).toBe(0);
});

it('rechecks the immutable candidate tree before the first write', async () => {
  const f = await fixture();
  f.authority.assertAccess.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
    await fs.appendFile(join(f.root, 'dist/main.js'), ' ');
  });
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('Frozen release files differ');
  expect(await f.actions()).toBe('incumbent --verify\n');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});

it('never accepts a zero exit with incomplete history and never reissues up', async () => {
  const f = await fixture();
  const layout = f.profile.context.layout;
  f.authority.inspect.mockImplementation(async () => layout.schemas[(await f.actions()).includes(' up\n') ? 1 : 0]!);
  expect(await f.runner.migrate(f.command, f.before)).toBe('refused');
  expect(await f.actions()).toBe('incumbent --verify\ncandidate --verify\ncandidate up\n');
});

it('rejects a stale repair prefix before granting its one write', async () => {
  const f = await fixture(true);
  f.authority.inspect.mockResolvedValue(f.profile.context.layout.schemas[2]!);
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('precondition changed');
  expect(await f.actions()).toBe('');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});

it('rejects a replaced program between the owner precondition and execution', async () => {
  const f = await fixture(true);
  f.authority.assertBefore.mockImplementationOnce(async () => {
    await fs.appendFile(join(f.root, 'dist/database/migrate.js'), ' ');
  });
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('CLI changed');
  expect(await f.actions()).toBe('');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});

it('reports a definitive refusal after checking a committed final state', async () => {
  const f = await fixture();
  await fs.writeFile(join(f.dir, 'refuse-up'), '');
  expect(await f.runner.migrate(f.command, f.before)).toBe('refused');
  expect(await f.actions()).toBe('incumbent --verify\ncandidate --verify\ncandidate up\ncandidate --verify\n');
});

it('retains both errors when an ambiguous process exit coincides with a lost revocation acknowledgement', async () => {
  const f = await fixture();
  await fs.writeFile(join(f.dir, 'kill-up'), '');
  f.fence.endMigration.mockRejectedValueOnce(Error('No acknowledgement'));
  await expect(f.runner.migrate(f.command, f.before)).rejects.toMatchObject({
    errors: [expect.objectContaining({ message: 'Preserved migration CLI outcome unknown' }),
      expect.objectContaining({ message: 'No acknowledgement' })],
  });
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
  expect(f.fence.drain).not.toHaveBeenCalled();
});

it('holds an uncertain process exit even when the journal appears complete', async () => {
  const f = await fixture();
  await fs.writeFile(join(f.dir, 'kill-up'), '');
  await expect(f.runner.migrate(f.command, f.before)).rejects.toThrow('outcome unknown');
  expect(await f.actions()).toBe('incumbent --verify\ncandidate --verify\ncandidate up\n');
  expect(f.fence.endMigration).toHaveBeenCalledOnce();
});
