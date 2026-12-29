import 'reflect-metadata';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ProjectService } from '../../src/services/project.service.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { StackInfrastructureManager } from '../../src/infrastructure/stack-infra-manager.js';
import { captureBootstrapMetadata } from '../../src/project/bootstrap-metadata.js';
import { recoveryState, RecoveryState } from '../../src/daemon/recovery-state.js';
import { OperationJournal, assertOperationJournalCompatibility } from '../../src/execution/operation-journal.js';
import { observeRetiredDockerBackup } from '../../src/execution/retired-docker-backup.js';
import { StackMigrations } from '../../src/project/stack-migrations.js';
import { retainedDatabaseBinding } from '../../src/project/retained-database-backup.js';
import * as provenance from '../../src/release/runtime-provenance.js';
import * as installation from '../../src/release/local-installation.js';
import { bindArtifactVolumes } from '../../src/release/artifact-volumes.js';
import * as releases from '../../src/release/load.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { assertMigrationRuntime } from '../../src/project/release-migration.js';
import { inspectMigrationDependencies } from '../../src/services/migration-execution.js';
import { migrationWorkspaceBindings } from '../../src/services/migration-workspace-bindings.js';
import { normalizeInfraConfig } from '../../src/infrastructure/config-normalizer.js';
import { createDefaultRegistry } from '../../src/infrastructure/presets/index.js';
import { BackupService } from '../../src/services/backup.service.js';
import type { ReleaseMigrationLedger, StackMigrationRequest } from '../../src/shared/dto/project.js';
const { sql, readiness, native, preserved } = vi.hoisted(() => ({ sql: vi.fn(), readiness: vi.fn(), native: vi.fn(), preserved: vi.fn() }));
vi.mock('../../src/services/migration-process.js', () => ({ executeLocalMigration: sql }));
vi.mock('../../src/execution/retired-docker-backup.js', () => ({ observeRetiredDockerBackup: vi.fn() }));
vi.mock('../../src/services/wait-for-postgres.js', () => ({ waitForPostgres: readiness }));
vi.mock('../../src/infrastructure/container-runtime.js', async original => ({
  ...await original<typeof import('../../src/infrastructure/container-runtime.js')>(), getContainerState: native,
}));
vi.mock('../../src/infrastructure/existing-containers.js', async original => ({
  ...await original<typeof import('../../src/infrastructure/existing-containers.js')>(), reviewExistingContainers: preserved,
}));
const cleanups: Array<() => Promise<void>> = [];
const observeRetired = vi.mocked(observeRetiredDockerBackup);
afterEach(() => { observeRetired.mockReset(); });
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup(); sql.mockReset(); readiness.mockReset(); native.mockReset(); preserved.mockReset(); });
const scope = { project: 'example', stack: 'dev' }, handle = 'example/dev/api';
function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'owner-migration-')));
  await fs.writeFile(path.join(root, 'omnitron.config.ts'), 'throw Error("review must not import configuration")');
  const store = new DaemonStateStore(createNullLogger(), path.join(root, 'data/daemon-state.db'));
  cleanups.push(async () => {
    for (const receipt of new OperationJournal(store, new RecoveryState()).pending()) recoveryState.release('execution.operation.' + receipt.id);
    await store.dispose(); await fs.rm(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, 'apps/api'); await fs.mkdir(path.join(cwd, 'src/database'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"name":"@example/api","version":"1.0.0","type":"module"}');
  const bootstrap = path.join(cwd, 'src/bootstrap.ts'), migration = path.join(cwd, 'src/database/config.ts');
  await fs.writeFile(bootstrap, 'throw Error("bootstrap must not run during review")');
  await fs.writeFile(migration, 'throw Error("migration must not run during review")');
  for (const name of ['tsx', '@omnitron-dev/omnitron']) {
    const directory = path.join(cwd, 'node_modules', name); await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    await fs.writeFile(path.join(directory, 'index.js'), 'export const fixture = true;');
  }
  const entries = [{ name: 'api', cwd: 'apps/api', bootstrap: 'src/bootstrap.ts' }];
  const config: any = { apps: entries, stacks: { dev: { type: 'local', apps: 'all',
    infrastructure: { postgres: { databases: { api: { migrate: { app: 'api', config: 'src/database/config.ts', releaseConfig: 'dist/database/config.js' } } } } },
    settings: { appEnv: { api: { PRIVATE_TOKEN: { secret: 'api-key' } } } },
  } } };
  const execution: any = { ...scope, revision: 3, phase: 'stopped', apps: [{ name: handle, generation: 'generation-1' }] };
  const app = { status: 'stopped', pid: undefined };
  const owner: any = { getExecutionCapabilities: () => ({ applicationRuntimeResolution: 2 }), getExecutionOwnerRuntime: async () => ({ root: '/fixture/owner', executable: '/fixture/node', commit: 'a'.repeat(40),
    target: { platform: 'fixture', arch: 'fixture', node: 'v24', abi: '137', executableSha256: 'b'.repeat(64), libc: null },
    execution: { mode: 'resident', protocol: 1, ownerId: 'fixture-owner', pid: 123, epoch: 1 } }),
    inspectStackExecution: vi.fn(async () => structuredClone(execution)), getApp: () => app, getHandle: () => undefined };
  const secrets = { get: vi.fn(async () => 'private-fixture-token') };
  store.upsertProjectSync({ name: 'example', path: root, added_at: '2026-11-18T00:00:00Z', last_seen: '2026-11-18T00:00:00Z' });
  const service = new ProjectService(createNullLogger(), owner, store, { secrets: secrets as never });
  const internals = service as any;
  internals.configRegistry.set('example', { config, loadedAt: 1 });
  internals.bootstrapMetadata.save(captureBootstrapMetadata(bootstrap, bootstrap, { omnitronConfig: { database: true } }));
  const services = normalizeInfraConfig(config.stacks.dev.infrastructure, createDefaultRegistry());
  services['postgres']!.secrets = { user: 'fixture-user', password: 'private-fixture-password' };
  const instance = { getResolvedContainerName: () => 'example-dev-postgres', holdForPreservation: vi.fn(async () => {}) };
  const allocation = { servicePorts: { postgres: { main: 25432 } }, postgresPort: 25432, redisPort: 26379,
    minioPort: 29000, minioConsolePort: 29001, redisDbStart: 0, redisDbEnd: 3, containerPrefix: 'example-dev' };
  const observation = { protocol: 1, mode: 'preserve', digest: 'e'.repeat(64), checks: [],
    containers: [{ name: 'example-dev-postgres', id: 'd'.repeat(64), fingerprint: 'f'.repeat(64) }] };
  internals.infraManager = { getPortAllocation: () => allocation, getNormalizedServices: () => services, getInstance: () => instance,
    inspectPreservedBindings: async () => ({ allocation, definition: { normalizedServices: services,
      containers: [{ name: 'example-dev-postgres', labels: { 'omnitron.service': 'postgres' } }] }, review: observation }) };
  preserved.mockResolvedValue(observation);
  native.mockRejectedValue(new Error('Migration review must inspect the full preserved definition'));
  internals.requireNoColdBatch = vi.fn(async () => {});
  store.kvSetSync('stack:example/dev:last-stop', { id: randomUUID(), phase: 'stopped', keepInfrastructure: true, intentCommitted: true });
  sql.mockResolvedValue({ stdout: '', stderr: '' }); readiness.mockResolvedValue(undefined);
  return { root, cwd, store, service, internals, app, execution, config, migration, secrets, services, allocation, instance, observation };
}
async function request(f: Awaited<ReturnType<typeof fixture>>): Promise<StackMigrationRequest> {
  const review = await f.service.reviewStackMigrations(scope); expect(review.digest).toMatch(/^[a-f0-9]{64}$/);
  return { ...scope, review: review.digest!, operationId: randomUUID() };
}
it('reviews a working tree that keeps reading migration sources beyond the first minute', async () => {
  const f = await fixture();
  const files = new Set<string>();
  for (const name of ['a', 'b', 'c', 'd']) {
    const directory = path.join(f.cwd, 'src', name);
    await fs.mkdir(directory);
    const file = path.join(directory, 'query.sql');
    await fs.writeFile(file, name); files.add(file);
  }
  const original = await f.service.reviewStackMigrations(scope);
  const start = Date.now(), open = fs.open.bind(fs);
  let elapsed = 0;
  const wall = vi.spyOn(Date, 'now').mockImplementation(() => start + elapsed);
  const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const slow = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const fd = await open(...args);
    if (files.has(String(args[0]))) elapsed += 20_000;
    return fd;
  });
  syncBuiltinESMExports();
  try {
    const reviewed = await f.service.reviewStackMigrations(scope);
    expect(elapsed).toBe(80_000);
    expect(reviewed.digest).toBe(original.digest);
    expect(reviewed.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  } finally { slow.mockRestore(); monotonic.mockRestore(); wall.mockRestore(); syncBuiltinESMExports(); }
});

it('reviews owner ports and vault references without imports, DB access or persistent mutation', async () => {
  const f = await fixture(), before = recoveryState.token();
  f.execution.phase = 'running'; f.app.status = 'online';
  const online = await f.service.reviewStackMigrations({ ...scope, app: 'api' });
  expect(online).toMatchObject({ stopped: false, digest: null, targets: [{ app: 'api', database: 'api', mode: 'config' }] });
  expect(JSON.stringify(online)).not.toMatch(/private-fixture|postgres:\/\//);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  expect(recoveryState.token()).toBe(before); expect(f.store.kvGetSync('execution.operation.active')).toBeNull();
  f.execution.phase = 'stopped'; f.app.status = 'stopped';
  const input = await request(f);
  input.operationId = input.operationId.toUpperCase();
  const receipt = await f.service.migrateStack(input);
  expect(receipt.state).toBe('succeeded'); expect(sql).toHaveBeenCalledTimes(2);
  expect(sql.mock.calls[1]?.[1]).toMatchObject({ DATABASE_URL: 'postgres://fixture-user:private-fixture-password@127.0.0.1:25432/api', PRIVATE_TOKEN: 'private-fixture-token' });
  expect(readiness.mock.calls[0]).toEqual(['127.0.0.1', 25432, 'fixture-user', 'private-fixture-password', 180000, 'postgres://fixture-user:private-fixture-password@127.0.0.1:25432/api']);
  expect(await f.service.migrateStack(input)).toEqual(receipt); expect(sql).toHaveBeenCalledTimes(2);
  expect(f.store.kvGetSync<any>('execution.operation.active')?.protocol).toBe(1);
});
it('reads each source package once per inspection and rechecks before each external action', async () => {
  const f = await fixture();
  const digest = vi.spyOn(provenance, 'releaseTreeDigest');
  const sourceReads = () => digest.mock.calls.filter(([root]) => root === f.cwd).length;
  const input = await request(f);
  expect(sourceReads()).toBe(1);
  const observations: number[] = [];
  sql.mockImplementation(async () => { observations.push(sourceReads()); return { stdout: '', stderr: '' }; });
  readiness.mockImplementation(async () => { observations.push(sourceReads()); });
  expect((await f.service.migrateStack(input)).state).toBe('succeeded');
  // Request review, admission before drain, and reinspection under SDK locks precede these actions.
  expect(observations).toEqual([4, 5, 6]);
});
it('admits four package reads at a time and measures shared physical dependencies once per review', async () => {
  const f = await fixture();
  const { plan } = await f.internals.prepareStackMigrations(scope);
  const packages = Array.from({ length: 10 }, (_, i) => 'probe-' + i);
  const dependencies = Object.fromEntries([...packages, 'tsx'].map(name => [name, '1.0.0']));
  await fs.writeFile(path.join(f.cwd, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  for (const name of packages) {
    const root = path.join(f.cwd, 'node_modules', name);
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: { tsx: '1.0.0' } }));
  }
  const release = deferred(), ready = deferred();
  const original = provenance.releaseTreeDigest, calls: string[] = [];
  let active = 0, peak = 0;
  vi.spyOn(provenance, 'releaseTreeDigest').mockImplementation(async (dir, ...options) => {
    calls.push(dir);
    peak = Math.max(peak, ++active);
    if (active === 4) ready.release();
    try { await release.promise; return await original(dir, ...options); }
    finally { active--; }
  });
  const inspect = inspectMigrationDependencies(plan, { root: f.root, source: null, bindings: {} });
  try { await ready.promise; expect(calls).toHaveLength(4); }
  finally { release.release(); }
  expect(await inspect).toMatch(/^[a-f0-9]{64}$/);
  expect(peak).toBe(4);
  expect(new Set(calls).size).toBe(calls.length);
  expect(calls).toContain(path.join(f.cwd, 'node_modules/tsx'));
});

it.each(['untracked', 'program', 'port', 'secret', 'stop', 'pid', 'missing-handle', 'native'] as const)('rejects %s drift before SQL', async change => {
  const f = await fixture(), input = await request(f);
  if (change === 'untracked') await fs.writeFile(path.join(f.cwd, 'src/database/new-migration.ts'), 'export const revision = 2;');
  if (change === 'program') await fs.appendFile(f.migration, '\n// changed');
  if (change === 'port') f.allocation.servicePorts.postgres.main++;
  if (change === 'secret') f.secrets.get.mockResolvedValue('changed-secret');
  if (change === 'stop') f.store.kvSetSync('stack:example/dev:last-stop', { id: randomUUID(), phase: 'stopped', keepInfrastructure: false });
  if (change === 'pid') Object.assign(f.app, { pid: 123 });
  if (change === 'missing-handle') f.internals.orchestrator.getApp = () => undefined;
  if (change === 'native') f.observation.digest = '9'.repeat(64);
  await expect(f.service.migrateStack(input)).rejects.toThrow(/review changed|not fully stopped/);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('reviews the selected sealed migration and its read-only artifact mount after losing the infrastructure instance', async () => {
  const f = await fixture();
  const manager = new StackInfrastructureManager(createNullLogger());
  const retained = f.internals.infraManager;
  f.internals.infraManager = manager;
  const infrastructure = f.config.stacks.dev.infrastructure;
  Object.assign(infrastructure.postgres, { port: 25432, user: 'fixture-user', password: 'fixture-password' });
  infrastructure.services = { gateway: { type: 'daemon', ports: {}, env: {}, docker: { image: 'example.invalid/gateway:fixture' } } };
  infrastructure.artifactVolumes = { web: { service: 'gateway', app: 'web', directory: 'dist/public', target: '/srv/site' } };
  f.config.apps.push({ name: 'web', enabled: false, script: 'never.js' });
  const declared = structuredClone(infrastructure);
  const web = path.join(f.root, 'installed-web');
  await fs.mkdir(path.join(web, 'dist/public'), { recursive: true });
  await fs.mkdir(path.join(f.cwd, 'dist/database'), { recursive: true });
  await fs.writeFile(path.join(f.cwd, 'dist/database/config.js'), 'throw Error("must not execute")');
  const release = { id: 'selected', manifestSha256: 'a'.repeat(64) };
  const sha256 = 'b'.repeat(64), frameworkCommit = 'c'.repeat(40);
  await fs.writeFile(path.join(f.cwd, '.omnitron-release.json'), JSON.stringify({
    version: 1, root: f.cwd, treeSha256: sha256, installedFrameworkCommit: frameworkCommit,
    origin: { releaseId: release.id, manifestSha256: release.manifestSha256, app: 'api', artifactSha256: sha256, artifactBytes: 1, frameworkCommit },
    frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
  }), { mode: 0o600 });
  const selection = f.internals.localSelection(scope.project, scope.stack);
  selection.select(0, release);
  f.internals.releaseStore = async () => f.root;
  vi.spyOn(releases, 'loadRelease').mockResolvedValue({ ...release, root: f.root, files: [], staticsDir: null,
    manifest: { id: release.id, project: { repo: 'https://example.invalid/app.git', commit: 'e'.repeat(40) },
      omni: { repo: 'https://example.invalid/framework.git', commit: frameworkCommit },
      artifacts: ['web', 'api'].map(app => ({ app, version: '1', bytes: 1, sha256 })),
      gates: [], builtWith: { omnitron: 'fixture', packages: [] }, builtAt: '', builtBy: 'fixture' } });
  const payloads = vi.spyOn(installation, 'inspectLocalReleasePayloads').mockResolvedValue(new Map([['web', web]]));
  const installed = vi.spyOn(installation, 'inspectLocalReleaseInstallation').mockResolvedValue([{ ...f.config.apps[0], releaseRoot: f.cwd }]);
  const review = await f.service.reviewStackMigrations(scope);
  expect(review).toMatchObject({ stopped: true, digest: expect.any(String), targets: [{ app: 'api', program: 'dist/database/config.js' }] });
  expect(installed.mock.calls.at(-1)?.[3]).toMatchObject({ prepare: false, requiredFiles: { api: ['dist/database/config.js'] } });
  expect(payloads.mock.calls.every(call => call[2] === false)).toBe(true);
  expect(preserved.mock.calls[0]?.[0]).toContainEqual(expect.objectContaining({
    name: 'example-dev-gateway', volumes: expect.arrayContaining([expect.objectContaining({
      source: path.join(web, 'dist/public'), target: '/srv/site', readonly: true,
    })]),
  }));
  expect(infrastructure).toEqual(declared);
  expect(manager.listInstances()).toEqual([]);
  expect(selection.read()).toEqual({ revision: 1, release });
  selection.select(1, { ...release, manifestSha256: 'd'.repeat(64) });
  await expect(f.service.reviewStackMigrations(scope)).rejects.toThrow('Selected release manifest changed');
  selection.select(2, null);
  for (const owner of [manager, retained]) {
    f.internals.infraManager = owner;
    await expect(f.service.reviewStackMigrations(scope)).rejects.toThrow('selected and verified');
  }
  expect(preserved).toHaveBeenCalledOnce();
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('rejects a candidate when the application owner and migration worker use different Node binaries', async () => {
  await expect(assertMigrationRuntime({ ...await targetRuntime(), executableSha256: 'f'.repeat(64) }))
    .rejects.toThrow(/executableSha256/);
});
function candidateLedger(app: string, program = 'dist/database/config.js'): ReleaseMigrationLedger {
  const row = (name: string) => ({ name, checksum: createHash('sha256').update(app + '/' + program + '/' + name).digest('hex') });
  return { app, service: 'postgres', database: app, program, executed: [row('001_initial')], pending: [row('002_add_index')] };
}
const candidateScope = { ...scope, app: 'api', release: 'candidate', ledgers: [candidateLedger('api')] };
const workerTarget = targetRuntime();
async function candidateFixture(mode: 'single' | 'two-databases' | 'two-programs' = 'single', withGateway = false) {
  const f = await fixture(), manager = new StackInfrastructureManager(createNullLogger());
  const owner = await f.internals.orchestrator.getExecutionOwnerRuntime();
  const target = await workerTarget;
  f.internals.orchestrator.getExecutionOwnerRuntime = async () => ({ ...owner, target });
  f.internals.infraManager = manager;
  const stack = f.config.stacks.dev;
  Object.assign(stack.infrastructure.postgres, { port: 25432, user: 'fixture-user', password: 'fixture-password' });
  if (withGateway) {
    f.config.apps.push({ name: 'site', enabled: false, cwd: 'apps/site' });
    stack.infrastructure.services = { gateway: { type: 'daemon', ports: {}, env: {}, docker: { image: 'example.invalid/gateway:1' } } };
    stack.infrastructure.artifactVolumes = { web: { service: 'gateway', app: 'site', directory: 'dist/public', target: '/var/www' } };
    f.observation.containers.push({ name: 'example-dev-gateway', id: 'a'.repeat(64), fingerprint: 'b'.repeat(64) });
  }
  const apps = mode === 'two-databases' ? ['api', 'audit'] : ['api'];
  const databases = stack.infrastructure.postgres.databases;
  const declarations: Array<{ app: string; config: string; releaseConfig: string }> = [databases.api.migrate];
  if (mode === 'two-databases') {
    databases.audit = { migrate: { ...databases.api.migrate, app: 'audit' } };
    f.config.apps.push({ name: 'audit', cwd: 'apps/audit', bootstrap: 'src/bootstrap.ts' });
  }
  if (mode === 'two-programs') {
    declarations.push({ app: 'api', config: 'src/database/secondary.ts', releaseConfig: 'dist/database/secondary.js' });
    databases.api.migrate = declarations;
    await fs.writeFile(path.join(f.cwd, 'src/database/secondary.ts'), 'throw Error("secondary must not execute")');
  }
  const frameworkCommit = 'c'.repeat(40);
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  async function sealed(id: string, commit: string, migrations: Record<string, string>) {
    const contents = (file: string) => 'throw Error("must not execute ' + id + '/' + file + '")';
    const migrationPrograms = await Promise.all(declarations.map(async ({ config: source, releaseConfig: release }) => ({
      mode: 'config' as const, source, sourceBlob: sha(source).slice(0, 40),
      sourceSha256: sha(await fs.readFile(path.join(f.cwd, source), 'utf8')), release, releaseSha256: sha(contents(release)),
    })));
    const manifest = { id, project: { repo: 'https://example.invalid/app.git', commit },
      omni: { repo: 'https://example.invalid/framework.git', commit: frameworkCommit },
      migrations: Object.fromEntries(apps.flatMap(app => Object.entries(migrations).map(([file, value]) => [`apps/${app}/${file}`, value]))),
      artifacts: apps.map(app => ({ app, version: '1', bytes: 1, sha256: sha('archive-' + id + '-' + app), packageSource: {
        directory: 'apps/' + app, manifestBlob: 'a'.repeat(40), migrations: { ...migrations }, migrationPrograms,
      } })), gates: [], builtWith: { omnitron: 'fixture', packages: [] }, builtAt: '', builtBy: 'fixture' };
    if (withGateway) manifest.artifacts.push({ app: 'site', version: '1', bytes: 1, sha256: sha('site-' + id),
      packageSource: { directory: 'apps/site', manifestBlob: 'b'.repeat(40), migrations: {}, migrationPrograms: [] } });
    const manifestSha256 = sha(JSON.stringify(manifest));
    const payloads = new Map<string, string>();
    const entries = [];
    for (const { app, sha256 } of manifest.artifacts) {
      if (app === 'site') {
        const installed = path.join(f.root, '.installed', manifestSha256, sha256 + '-' + sha('site-binding'));
        await fs.mkdir(path.join(installed, 'dist/public'), { recursive: true });
        payloads.set(app, installed);
        continue;
      }
      const cwd = path.join(f.root, 'installed-' + id, app);
      await fs.cp(f.cwd, cwd, { recursive: true });
      const bootstrap = path.join(cwd, 'src/bootstrap.ts');
      f.internals.bootstrapMetadata.save(captureBootstrapMetadata(bootstrap, bootstrap, { omnitronConfig: { database: true } }));
      for (const { release } of migrationPrograms) {
        const script = path.join(cwd, release);
        await fs.mkdir(path.dirname(script), { recursive: true });
        await fs.writeFile(script, contents(release));
      }
      await fs.writeFile(path.join(cwd, '.omnitron-release.json'), JSON.stringify({
        version: 1, root: cwd, treeSha256: sha256, installedFrameworkCommit: frameworkCommit,
        origin: { releaseId: id, manifestSha256, app, artifactSha256: sha256, artifactBytes: 1, frameworkCommit },
        frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
      }), { mode: 0o600 });
      entries.push({ name: app, cwd, bootstrap, releaseRoot: cwd });
    }
    const cwd = entries[0]!.cwd;
    return { cwd, script: path.join(cwd, migrationPrograms[0]!.release), entries, payloads,
      release: { id, manifestSha256, root: path.join(f.root, id), manifest, files: [], staticsDir: null } };
  }
  const history: Record<string, string> = { 'src/database/migrations/001.ts': sha('first') };
  if (mode === 'two-programs') history['src/secondary/migrations/001.ts'] = sha('independent first');
  const selected = await sealed('selected', 'a'.repeat(40), history);
  const candidate = await sealed(candidateScope.release, 'b'.repeat(40), { ...history, 'src/database/migrations/002.ts': sha('second') });
  const selection = f.internals.localSelection(scope.project, scope.stack);
  selection.select(0, { id: selected.release.id, manifestSha256: selected.release.manifestSha256 });
  const prior = selection.read();
  const lookup = (id: string) => {
    const match = [selected, candidate].find(value => value.release.id === id);
    if (!match) throw Error('Unexpected release ' + id);
    return match;
  };
  f.internals.releaseStore = async () => f.root;
  f.internals.admitRelease = vi.fn(async (_project: string, _stack: string, _definition: unknown, _config: unknown, id: string) => lookup(id).release);
  vi.spyOn(releases, 'loadRelease').mockImplementation(async id => lookup(id).release);
  vi.spyOn(installation, 'inspectLocalReleasePayloads').mockImplementation(async release => lookup(release.id).payloads);
  const installed = vi.spyOn(installation, 'inspectLocalReleaseInstallation').mockImplementation(async (release, _stack, requested) =>
    lookup(release.id).entries.filter(entry => requested.some(item => item.name === entry.name)));
  const definitions = f.internals.preservationDefinitions(scope.project, scope.stack, selected.entries);
  const retained = await bindArtifactVolumes(stack.infrastructure, selected.payloads);
  const definition = await manager.planStackDefinition(scope.project, scope.stack, stack, retained!, definitions, f.root);
  const stopKey = 'stack:example/dev:last-stop', stop = f.store.kvGetSync<{ id: string }>(stopKey)!;
  const binding = retainedDatabaseBinding(scope, stop.id, f.execution.revision, f.internals.registry.get(scope.project), definition, f.observation.containers);
  expect(binding?.names).toEqual(apps);
  f.store.kvSetSync(stopKey, { ...stop, nodes: [], retainedDatabaseSha256: binding!.digest });
  preserved.mockResolvedValue({ ...f.observation, scope });
  return { ...f, manager, selected, candidate, selection, prior, installed };
}
it('checks the prepared candidate migration online without issuing an executable review', async () => {
  const f = await candidateFixture();
  f.execution.phase = 'running'; f.app.status = 'online';
  const before = recoveryState.token();
  const online = await f.service.reviewStackMigrations(candidateScope);
  expect(online).toMatchObject({ stopped: false, digest: null, release: { id: 'candidate', selected: { id: 'selected' }, gatewayTransition: null },
    targets: [{ app: 'api', mode: 'config', program: 'dist/database/config.js' }] });
  expect(f.internals.admitRelease).toHaveBeenCalledWith(scope.project, scope.stack, expect.anything(), f.config, 'candidate', 'check');
  expect(f.installed.mock.calls.every(call => call[3]?.prepare === false)).toBe(true);
  expect(f.selection.read()).toEqual(f.prior);
  expect(recoveryState.token()).toBe(before);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('reviews and runs the prepared candidate migration against the selected release database without switching releases', async () => {
  const f = await candidateFixture();
  const current = await f.service.reviewStackMigrations({ ...scope, app: 'api' });
  const review = await f.service.reviewStackMigrations(candidateScope);
  expect(review).toMatchObject({ stopped: true, release: {
    id: 'candidate', manifestSha256: f.candidate.release.manifestSha256, commit: f.candidate.release.manifest.project.commit,
    selected: { ...f.prior.release, revision: f.prior.revision }, ledgers: candidateScope.ledgers,
  }, targets: [{ app: 'api', mode: 'config', database: 'api', program: 'dist/database/config.js' }] });
  expect(review.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(review.digest).not.toBe(current.digest);
  const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const sourceFiles = [{ path: 'src/database/migrations/001.ts', sha256: sha('first') },
    { path: 'src/database/migrations/002.ts', sha256: sha('second') }];
  expect(review.release?.programs).toEqual([{
    app: 'api', database: 'api', service: 'postgres', program: 'dist/database/config.js', producerRelease: 'candidate',
    producerCommit: f.candidate.release.manifest.project.commit, programSha256: sha(await fs.readFile(f.candidate.script, 'utf8')),
    sourceHistorySha256: sha(JSON.stringify(sourceFiles)), addedFiles: [sourceFiles[1]],
  }]);
  expect(f.installed.mock.calls.some(([release, , , options]) => release.id === 'candidate' &&
    options?.requiredFiles?.['api']?.includes('dist/database/config.js'))).toBe(true);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  const input = { ...candidateScope, review: review.digest!, operationId: randomUUID() };
  await expect(f.service.migrateStack({ ...input, review: current.digest! })).rejects.toThrow(/review changed/);
  expect(sql).not.toHaveBeenCalled();
  const receipt = await f.service.migrateStack(input);
  expect(receipt.state).toBe('succeeded');
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  expect(sql.mock.calls.map(call => call[2])).toEqual([
    { validate: true }, { ledger: candidateScope.ledgers[0], verifyOnly: true }, { ledger: candidateScope.ledgers[0] },
  ]);
  expect(readiness.mock.invocationCallOrder[0]).toBeLessThan(sql.mock.invocationCallOrder[1]!);
  for (const [target, env] of sql.mock.calls) {
    expect(target).toMatchObject({ sealed: true, mode: 'config', cwd: f.candidate.cwd, script: f.candidate.script });
    expect(env.DATABASE_URL).toBe('postgres://fixture-user:fixture-password@127.0.0.1:25432/api');
  }
  expect(f.installed.mock.calls.every(call => call[3]?.prepare === false)).toBe(true);
  expect(f.manager.listInstances()).toEqual([]);
  expect(f.selection.read()).toEqual(f.prior);
});
it('rejects absent and misbound prepared candidate migration ledgers before issuing a review', async () => {
  const f = await candidateFixture();
  const selection = { ...scope, app: 'api', release: candidateScope.release };
  await expect(f.service.reviewStackMigrations(selection)).rejects.toThrow(/ledger/i);
  for (const field of ['app', 'service', 'database', 'program'] as const) {
    const ledger = candidateLedger('api');
    ledger[field] = field === 'program' ? 'dist/database/other.js' : 'other';
    await expect(f.service.reviewStackMigrations({ ...selection, ledgers: [ledger] })).rejects.toThrow(/ledger/i);
  }
  await expect(f.service.reviewStackMigrations({ ...scope, ledgers: candidateScope.ledgers })).rejects.toThrow(/ledger/i);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  expect(f.selection.read()).toEqual(f.prior);
});
it('binds the prepared candidate migration digest to the executed and pending ledger checksums', async () => {
  const f = await candidateFixture();
  const review = await f.service.reviewStackMigrations(candidateScope);
  expect(review.release?.ledgers).toEqual([candidateLedger('api')]);
  for (const phase of ['executed', 'pending'] as const) {
    const changed = structuredClone(candidateScope);
    changed.ledgers[0]![phase][0]!.checksum = 'e'.repeat(64);
    expect((await f.service.reviewStackMigrations(changed)).digest).not.toBe(review.digest);
    const input = { ...changed, review: review.digest!, operationId: randomUUID() };
    await expect(f.service.migrateStack(input)).rejects.toThrow(/review changed/);
    expect(f.service.getStackMigration(input)).toBeNull();
  }
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('reviews a single gateway mount across two config ledgers without selecting, exposing paths or authorizing a switch', async () => {
  const f = await candidateFixture('two-programs', true);
  const secondary = { ...candidateLedger('api', 'dist/database/secondary.js'), pending: [] };
  const request = { ...candidateScope, ledgers: [...candidateScope.ledgers, secondary] };
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const side = ({ release, payloads }: typeof f.selected) => ({
    releaseId: release.id, manifestSha256: release.manifestSha256, artifactSha256: sha('site-' + release.id),
    sourceSha256: sha(path.join(payloads.get('site')!, 'dist/public')),
  });
  const change = { binding: 'web', app: 'site', readonly: true, container: 'example-dev-gateway',
    containerId: 'a'.repeat(64), targetSha256: sha('/var/www'), from: side(f.selected), to: side(f.candidate), activationAuthorized: false };
  f.execution.phase = 'running'; f.app.status = 'online';
  const review = () => f.service.reviewStackMigrations(request);
  const online = await review();
  expect(online).toMatchObject({ digest: null, stopped: false, release: { ledgers: request.ledgers, gatewayTransition: change } });
  expect(JSON.stringify(online)).not.toMatch(/\.installed|\/var\/www|private-fixture|fixture-password/);
  const [database, gateway] = f.observation.containers;
  for (const containers of [[database], [database, gateway, gateway], [database, { ...gateway, id: 'short' }],
    [database, { ...gateway, id: database!.id }]]) {
    preserved.mockResolvedValueOnce({ ...f.observation, containers, scope });
    await expect(review()).rejects.toThrow('gateway container is not uniquely verified');
  }
  f.execution.phase = 'stopped'; f.app.status = 'stopped';
  const stopped = await review();
  expect(stopped.release?.gatewayTransition).toEqual(change);
  expect(stopped.digest).toMatch(/^[a-f0-9]{64}$/);
  // A different physical installation of identical bytes invalidates the approved digest.
  const replacement = f.candidate.payloads.get('site')!.slice(0, -64) + sha('other-binding');
  await fs.mkdir(path.join(replacement, 'dist/public'), { recursive: true });
  f.candidate.payloads.set('site', replacement);
  const replaced = await review();
  expect(replaced.release?.gatewayTransition).toEqual({ ...change, to: side(f.candidate) });
  expect(replaced.digest).not.toEqual(stopped.digest);
  const input = { ...request, review: stopped.digest!, operationId: randomUUID() };
  await expect(f.service.migrateStack(input)).rejects.toThrow(/review changed/);
  expect(f.service.getStackMigration(input)).toBeNull();
  expect(f.selection.read()).toEqual(f.prior);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('keeps two prepared candidate migration ledgers for the same application and database distinct by program', async () => {
  const f = await candidateFixture('two-programs');
  const first = candidateLedger('api'), second = candidateLedger('api', 'dist/database/secondary.js');
  second.pending = [];
  expect(first.executed[0]!.name).toBe(second.executed[0]!.name);
  expect(first.executed[0]!.checksum).not.toBe(second.executed[0]!.checksum);
  await expect(f.service.reviewStackMigrations({ ...candidateScope, ledgers: [first, { ...second, program: first.program }] }))
    .rejects.toThrow(/ledger/i);
  await expect(f.service.reviewStackMigrations({ ...candidateScope, ledgers: [second, first] }))
    .rejects.toThrow(/declaration order/);
  const selection = { ...candidateScope, ledgers: [first, second] };
  const review = await f.service.reviewStackMigrations(selection);
  const programs = [first.program, second.program];
  expect(review.release?.ledgers).toEqual(selection.ledgers);
  expect(review.release?.programs.map(item => item.program)).toEqual(programs);
  expect(review.targets.map(target => target.program)).toEqual(programs);
  expect(f.installed.mock.calls.filter(([release]) => release.id === 'candidate')
    .map(call => call[3]?.requiredFiles?.['api'])).toContainEqual(programs);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  const input = { ...selection, review: review.digest!, operationId: randomUUID() };
  const receipt = await f.service.migrateStack(input);
  expect(receipt.state).toBe('succeeded');
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  expect(sql.mock.calls.map(([target, , options]) => [target.release, options])).toEqual([
    [first.program, { validate: true }], [second.program, { validate: true }],
    [first.program, { verifyOnly: true, ledger: first }], [second.program, { verifyOnly: true, ledger: second }],
    [first.program, { ledger: first }], [second.program, { ledger: second }],
  ]);
  for (const [target] of sql.mock.calls)
    expect(target).toMatchObject({ app: 'api', database: 'api', cwd: f.candidate.cwd, script: path.join(f.candidate.cwd, target.release) });
  expect(f.selection.read()).toEqual(f.prior);
});
it('retains the unknown fence if a later write invalidates an earlier history in the same database', async () => {
  const f = await candidateFixture('two-programs');
  const first = candidateLedger('api'), second = candidateLedger('api', 'dist/database/secondary.js');
  const selection = { ...candidateScope, ledgers: [first, second] };
  const review = await f.service.reviewStackMigrations(selection);
  const input = { ...selection, review: review.digest!, operationId: randomUUID() };
  sql.mockImplementation(async (_target, _env, options) => {
    if (options.verifyOnly && options.ledger.program === first.program && !options.ledger.pending.length)
      throw Error('Earlier history changed');
    return { stdout: '', stderr: '' };
  });
  const receipt = await f.service.migrateStack(input);
  expect(receipt).toMatchObject({ state: 'unknown', code: 'MIGRATION_OUTCOME_UNCONFIRMED' });
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  expect(sql).toHaveBeenCalledTimes(7);
  expect(sql.mock.calls.at(-1)?.[2]).toEqual({ verifyOnly: true,
    ledger: { ...first, executed: [...first.executed, ...first.pending], pending: [] } });
});
it('verifies every prepared candidate migration ledger before any up and stops at a mismatch on the second database', async () => {
  const f = await candidateFixture('two-databases');
  const ledgers = [candidateLedger('api'), candidateLedger('audit')];
  const selection = { ...scope, release: candidateScope.release };
  for (const invalid of [ledgers.slice(0, 1), [...ledgers].reverse()])
    await expect(f.service.reviewStackMigrations({ ...selection, ledgers: invalid })).rejects.toThrow(/declaration order/);
  const review = await f.service.reviewStackMigrations({ ...selection, ledgers });
  expect(review.release?.ledgers).toEqual(ledgers);
  expect(review.targets.map(target => target.database)).toEqual(['api', 'audit']);
  sql.mockImplementation(async (target, _env, options) => {
    if (options?.verifyOnly && target.database === 'audit') throw Error('Unexpected executed checksum');
    return { stdout: '', stderr: '' };
  });
  const input = { ...selection, ledgers, review: review.digest!, operationId: randomUUID() };
  const receipt = await f.service.migrateStack(input);
  expect(receipt).toMatchObject({ state: 'failed', code: 'MIGRATION_PREFLIGHT_FAILED' });
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  expect(sql.mock.calls.map(([target, , options]) => [target.database, options])).toEqual([
    ['api', { validate: true }], ['audit', { validate: true }],
    ['api', { verifyOnly: true, ledger: ledgers[0] }], ['audit', { verifyOnly: true, ledger: ledgers[1] }],
  ]);
  expect(f.selection.read()).toEqual(f.prior);
});
it.each([true, false])('binds migration replay in both entry points to the original release selection (candidate: %s)', async useCandidate => {
  const f = await candidateFixture();
  const ordinary = { ...scope, app: 'api' };
  const original = useCandidate ? candidateScope : ordinary;
  const review = await f.service.reviewStackMigrations(original);
  const identity = { review: review.digest!, operationId: randomUUID() };
  const input = { ...original, ...identity };
  const receipt = await f.service.migrateStack(input);
  expect(receipt.state).toBe('succeeded');
  expect(receipt.resources.filter(resource => resource.kind === 'migration-release')).toEqual(
    useCandidate ? [{ kind: 'migration-release', name: candidateScope.release, ...scope }] : []);
  const restarted = new StackMigrations(f.store);
  const inspect = vi.fn(async () => { throw Error('A replay must not inspect the installation'); });
  f.installed.mockClear();
  f.internals.requireNoColdBatch.mockClear();
  for (const replay of [
    (request: StackMigrationRequest) => f.service.migrateStack(request),
    (request: StackMigrationRequest) => restarted.execute(request, inspect, vi.fn(), vi.fn()),
  ]) {
    const swapped = useCandidate ? ordinary : candidateScope;
    await expect(replay({ ...swapped, ...identity })).rejects.toThrow('another release selection');
    await expect(replay({ ...input, release: 'other' })).rejects.toThrow('another release selection');
    await expect(replay({ ...input, review: '0'.repeat(64) })).rejects.toThrow('another review');
    if (useCandidate) {
      await expect(replay({ ...input, ledgers: [candidateLedger('other')] })).rejects.toThrow('another ledger');
      await expect(replay({ ...input, app: 'other' })).rejects.toThrow('another ledger');
    }
    expect(await replay(input)).toEqual(receipt);
  }
  expect(f.service.getStackMigration({ ...scope, operationId: identity.operationId })).toEqual(receipt);
  expect(inspect).not.toHaveBeenCalled();
  expect(f.installed).not.toHaveBeenCalled();
  expect(f.internals.requireNoColdBatch).not.toHaveBeenCalled();
  expect(sql).toHaveBeenCalledTimes(useCandidate ? 3 : 2);
});
it.each([
  ['unavailable', /Prepared installation unavailable/],
  ['checksum', /exact compiled migration program/],
  ['history', /selected migration history/],
  ['package history', /complete existing sources/],
  ['unsealed', /same verified package/],
  ['script', /same verified package/],
  ['database', /PostgreSQL binding retained at stop/],
] as const)('refuses a prepared candidate migration with invalid %s evidence before SQL', async (fault, reason) => {
  const f = await candidateFixture();
  const selection = structuredClone(candidateScope);
  if (fault === 'unavailable') f.installed.mockImplementation(async release => {
    if (release.id === 'candidate') throw Error('Prepared installation unavailable');
    return f.selected.entries;
  });
  if (fault === 'checksum') await fs.appendFile(f.candidate.script, '\n// unexpected change');
  const file = 'src/database/migrations/001.ts';
  if (fault === 'history') f.candidate.release.manifest.migrations['apps/api/' + file] = 'f'.repeat(64);
  if (fault === 'package history') f.candidate.release.manifest.artifacts[0]!.packageSource.migrations[file] = 'f'.repeat(64);
  if (fault === 'unsealed') f.installed.mockImplementation(async release =>
    release.id === 'candidate' ? [f.config.apps[0]] : f.selected.entries);
  if (fault === 'script') {
    f.config.stacks.dev.infrastructure.postgres.databases.api.migrate = true;
    selection.ledgers = [candidateLedger('api', 'dist/database/migrate.js')];
    await fs.copyFile(f.candidate.script, path.join(f.candidate.cwd, 'dist/database/migrate.js'));
  }
  if (fault === 'database') f.observation.containers[0]!.id = 'e'.repeat(64);
  await expect(f.service.reviewStackMigrations(selection)).rejects.toThrow(reason);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  expect(f.selection.read()).toEqual(f.prior);
});
it('rechecks a prepared candidate migration after readiness and never falls back to the selected release', async () => {
  const f = await candidateFixture();
  const review = await f.service.reviewStackMigrations(candidateScope);
  readiness.mockImplementation(async () => { await fs.appendFile(f.candidate.script, '\n// changed during readiness'); });
  const receipt = await f.service.migrateStack({ ...candidateScope, review: review.digest!, operationId: randomUUID() });
  expect(receipt).toMatchObject({ state: 'failed', code: 'MIGRATION_PREFLIGHT_FAILED' });
  expect(sql).toHaveBeenCalledOnce();
  expect(sql.mock.calls[0]?.[0].script).toBe(f.candidate.script);
  expect(sql.mock.calls[0]?.[2]).toEqual({ validate: true });
  expect(f.selection.read()).toEqual(f.prior);
});
it('migrates after a native owner restart with durable stop and no retained handles or infrastructure owners', async () => {
  const f = await fixture(), logger = createNullLogger();
  const intent = new StateStore(f.store);
  intent.updateStackIntent(scope, () => ({ revision: 3, phase: 'stopped', operationId: randomUUID(), fingerprint: 'f'.repeat(64) }));
  const freshState = new StateStore(f.store); await freshState.init();
  const freshOwner = Object.assign(new OrchestratorService(logger, {} as never, freshState), {
    getExecutionOwnerRuntime: f.internals.orchestrator.getExecutionOwnerRuntime,
  });
  expect(await freshOwner.inspectStackExecution(scope)).toMatchObject({ phase: 'stopped', apps: [] });
  const service = new ProjectService(logger, freshOwner, f.store, { secrets: f.secrets as never });
  const internals = service as any;
  internals.configRegistry.set('example', { config: f.config, loadedAt: 2 });
  Object.assign(f.config.stacks.dev.infrastructure.postgres, { port: 25432, user: 'fixture-user', password: 'private-fixture-password' });
  const manager = internals.infraManager as StackInfrastructureManager;
  const provision = vi.spyOn(manager, 'provisionStack'), adopt = vi.spyOn(manager, 'preserveStack');
  expect(manager.getPortAllocation('example', 'dev')).toBeNull();
  const before = recoveryState.token();
  const review = await service.reviewStackMigrations(scope);
  expect(review).toMatchObject({ stopped: true, digest: expect.any(String) });
  expect(recoveryState.token()).toBe(before);
  expect(manager.listInstances()).toEqual([]);
  expect(preserved.mock.calls[0]?.[0][0]).toMatchObject({ name: 'example-dev-postgres', ports: [{ host: 25432, container: 5432 }] });
  const receipt = await service.migrateStack({ ...scope, review: review.digest!, operationId: randomUUID() });
  expect(receipt.state).toBe('succeeded');
  expect(sql.mock.calls[1]?.[1].DATABASE_URL).toBe('postgres://fixture-user:private-fixture-password@127.0.0.1:25432/api');
  expect(provision).not.toHaveBeenCalled(); expect(adopt).not.toHaveBeenCalled();
  expect(manager.listInstances()).toEqual([]); expect(freshOwner.list()).toEqual([]);
  preserved.mockResolvedValue({ ...f.observation, digest: null });
  await expect(service.reviewStackMigrations(scope)).rejects.toThrow('could not be verified');
  expect(sql).toHaveBeenCalledTimes(2);
});
it.each(['source', 'loader'] as const)('rechecks the %s after readiness and retains a safe failed preflight receipt', async changed => {
  const f = await fixture(), input = await request(f);
  const file = changed === 'source' ? f.migration : path.join(f.cwd, 'node_modules/tsx/index.js');
  readiness.mockImplementation(async () => { await fs.appendFile(file, '\n// changed after readiness'); });
  const receipt = await f.service.migrateStack(input);
  expect(receipt).toMatchObject({ state: 'failed', code: 'MIGRATION_PREFLIGHT_FAILED' });
  expect(sql).toHaveBeenCalledOnce(); expect(sql.mock.calls[0]?.[2]).toEqual({ validate: true });
  expect(() => new StackMigrations(f.store).assertIdle(scope)).not.toThrow();
  expect(await f.service.migrateStack(input)).toEqual(receipt); expect(sql).toHaveBeenCalledOnce();
});
it('holds lifecycle and registration during SQL, then retains uncertainty without replay or downgrade', async () => {
  const f = await fixture(), input = await request(f), entered = deferred(), finish = deferred();
  sql.mockImplementation(async (_target, _env, options) => {
    if (!options?.validate) { entered.release(); await finish.promise; throw Error('lost reply with possibly committed SQL'); }
    return { stdout: '', stderr: '' };
  });
  const pending = f.service.migrateStack(input); await entered.promise;
  await expect(f.service.startStack('example', 'dev')).rejects.toThrow('migrations are in progress');
  await expect(f.service.stopStack('example', 'dev')).rejects.toThrow('migrations are in progress');
  expect(() => f.service.removeProject('example')).toThrow('migrations are in progress');
  expect(() => f.service.updateProject('example', { path: f.root })).toThrow('migrations are in progress');
  await expect(f.service.deleteStack('example', 'dev')).rejects.toThrow('migrations are in progress');
  expect(() => f.service.assertInfrastructureMutable(scope)).toThrow('migrations are in progress');
  expect(f.service.getStackMigration(input)?.state).toBe('running');
  finish.release(); const receipt = await pending;
  expect(receipt).toMatchObject({ state: 'unknown', code: 'MIGRATION_OUTCOME_UNCONFIRMED' });
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  await expect(f.service.migrateStack({ ...input, operationId: randomUUID() })).rejects.toThrow('unconfirmed');
  expect(() => new StackMigrations(f.store).assertIdle(scope)).toThrow('unconfirmed');
  expect(f.store.kvGetSync<any>('execution.operation.active')?.protocol).toBe(3); expect(sql).toHaveBeenCalledTimes(2);
  const retained = await fs.readFile(path.join(f.root, '.omnitron/dev-sdk/pending-selection'), 'utf8');
  expect(JSON.parse(retained)).toMatchObject({ kind: 'migration', id: input.operationId });
  expect(retained).not.toContain('private-fixture');
  const runtime = path.join(f.root, 'runtime'); await fs.mkdir(path.join(runtime, 'execution'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(runtime, 'execution/operation-journal.js'), 'export const BACKUP_REVIEW_PROTOCOL = 2;');
  await expect(assertOperationJournalCompatibility(f.root, runtime)).rejects.toThrow('pending stack migration');
  const backups = Object.assign(Object.create(BackupService.prototype), { operations: new OperationJournal(f.store, new RecoveryState()) }) as BackupService;
  expect(backups.getOperation(input.operationId)).toBeNull();
});
it('rejects an older stop after its awaited cold-batch admission', async () => {
  const f = await fixture(), input = await request(f), waiting = deferred(), continueStop = deferred();
  f.internals.requireNoColdBatch.mockImplementationOnce(async () => { waiting.release(); await continueStop.promise; });
  const stop = f.service.stopStack('example', 'dev'); const refused = expect(stop).rejects.toThrow('migrations are in progress'); await waiting.promise;
  const entered = deferred(), finish = deferred();
  sql.mockImplementation(async (_target, _env, options) => { if (!options?.validate) { entered.release(); await finish.promise; } return { stdout: '', stderr: '' }; });
  const operation = f.service.migrateStack(input); await entered.promise;
  continueStop.release(); await refused; expect(f.store.kvGetSync<any>('stack:example/dev:last-stop')?.phase).toBe('stopped');
  finish.release(); expect((await operation).state).toBe('succeeded');
});
it('refuses admission while an earlier configuration writer is unsettled', async () => {
  const f = await fixture(), input = await request(f), waiting = deferred();
  const writer = recoveryState.run('applyTopologyPlan', async () => { await waiting.promise; });
  await expect(f.service.migrateStack(input)).rejects.toThrow('configuration is changing'); expect(sql).not.toHaveBeenCalled();
  waiting.release(); await writer; expect((await f.service.migrateStack(input)).state).toBe('succeeded');
});
it('claims the actual overridden SQL endpoint alongside its verified native container', async () => {
  const f = await fixture(); f.config.stacks.dev.settings.appEnv.api.DATABASE_URL = 'postgres://u:p@db.example:6432/api';
  const input = await request(f), receipt = await f.service.migrateStack(input);
  expect(receipt.resources).toContainEqual({ kind: 'database-endpoint', name: '["db.example:6432","api"]' });
  expect(receipt.resources).toContainEqual({ kind: 'database-endpoint', name: JSON.stringify(['d'.repeat(64), 'api']) });
  expect(sql.mock.calls[1]?.[1].DATABASE_URL).toBe('postgres://u:p@db.example:6432/api');
});
it('refuses an owner without the SDK migration capability before any database access', async () => {
  const f = await fixture();
  f.internals.orchestrator.getExecutionCapabilities = () => ({ applicationRuntimeResolution: 1 });
  await expect(f.service.reviewStackMigrations(scope)).rejects.toThrow('applicationRuntimeResolution@2');
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
it('fingerprints dependency content and physical binding separately from migration source', async () => {
  const f = await fixture(), input = await request(f);
  await fs.writeFile(path.join(f.cwd, 'node_modules/tsx/index.js'), 'export const fixture = "changed loader";');
  await expect(f.service.migrateStack(input)).rejects.toThrow('review changed'); expect(sql).not.toHaveBeenCalled();
});
it('reads captured host declarations without importing the bootstrap or writing metadata', async () => {
  const f = await fixture();
  f.config.stacks.remote = { ...f.config.stacks.dev, type: 'remote', nodes: [{ host: 'node.example', role: 'app' }] };
  f.internals.loadProjectConfig = async () => f.config;
  const load = vi.spyOn(f.internals, 'loadAppDefinitions');
  const save = vi.spyOn(f.internals.bootstrapMetadata, 'save');
  f.internals.slaveConnector = { addSlave: async () => {}, waitUntilConnected: async () => true,
    invokeOnSlave: async () => ({ checkedAt: 'fixture', probes: [] }) };
  await f.service.inspectStackHost({ project: 'example', stack: 'remote' } as never);
  expect(load).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
});
it.each(['parent-lock', 'dependency-binding'] as const)('rejects changed %s evidence before execution', async change => {
  const f = await fixture(), input = await request(f);
  if (change === 'parent-lock') await fs.writeFile(path.join(f.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  else {
    const dependency = path.join(f.cwd, 'node_modules/tsx'), relocated = path.join(f.root, 'loader');
    await fs.rename(dependency, relocated); await fs.symlink(relocated, dependency);
  }
  await expect(f.service.migrateStack(input)).rejects.toThrow('review changed'); expect(sql).not.toHaveBeenCalled();
});
it.each(['succeeded', 'cancelled'] as const)('finishes %s SDK cleanup only on replay without repeating SQL or relying on current registration paths', async state => {
  const f = await fixture(), input = await request(f);
  let receipt = await f.service.migrateStack(input);
  if (state === 'cancelled') {
    input.operationId = randomUUID();
    const journal = new OperationJournal(f.store, recoveryState);
    const { receipt: prepared } = journal.prepare({ id: input.operationId, kind: 'migration',
      resources: receipt.resources, inputDigest: input.review });
    receipt = journal.transition(input.operationId, prepared.revision, 'cancelled');
  }
  const marker = path.join(f.root, '.omnitron/dev-sdk/pending-selection');
  const retained = JSON.stringify({ kind: 'migration', root: f.root, id: input.operationId,
    review: input.review, journal: f.store.dbPath }) + '\n';
  await fs.writeFile(marker, retained, { mode: 0o600 });
  expect(receipt.resources.some(resource => resource.kind === 'sdk-consumer')).toBe(true);
  expect(f.service.getStackMigration({ ...scope, operationId: input.operationId.toUpperCase() })).toEqual(receipt);
  expect(await fs.readFile(marker, 'utf8')).toBe(retained);
  vi.spyOn(f.internals.registry, 'get').mockReturnValue({ path: path.join(f.root, 'different-registration') });
  expect(await f.service.migrateStack(input)).toEqual(receipt);
  expect(await fs.stat(marker).then(() => true, () => false)).toBe(false);
  expect(sql).toHaveBeenCalledTimes(2);
});
it('uses the canonical ancestor consumer workspace for an imported configuration', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  const configuration = path.join(f.root, 'configurations/local'); await fs.mkdir(configuration, { recursive: true });
  vi.spyOn(f.internals.registry, 'get').mockReturnValue({ name: 'example', path: configuration, registeredAt: '2026-11-18T00:00:00Z' });
  f.config.apps[0].cwd = f.cwd;
  const input = await request(f), receipt = await f.service.migrateStack(input);
  const consumer = receipt.resources.find(resource => resource.kind === 'sdk-consumer');
  expect(JSON.parse(consumer!.name).root).toBe(f.root);
  expect(receipt.state).toBe('succeeded');
});
it('refuses an external source framework without a declared SDK binding', async () => {
  const f = await fixture(), outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unowned-sdk-')));
  cleanups.push(() => fs.rm(outside, { recursive: true, force: true }));
  const target = path.join(f.cwd, 'node_modules/@omnitron-dev/omnitron');
  await fs.rename(target, path.join(outside, 'package')); await fs.symlink(path.join(outside, 'package'), target);
  await expect(f.service.reviewStackMigrations(scope)).rejects.toThrow('no declared SDK workspace owner');
  expect(sql).not.toHaveBeenCalled();
});

it('reviews a nested SDK importer and binds its linked package and transitive contents to the decision', async () => {
  const f = await fixture();
  const { plan } = await f.internals.prepareStackMigrations(scope);
  const source = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nested-sdk-')));
  cleanups.push(() => fs.rm(source, { recursive: true, force: true }));
  const framework = path.join(source, 'framework'), importer = path.join(framework, 'web');
  const selected = path.join(source, 'ui'), name = '@omnitron-dev/prism';
  const appLink = path.join(f.cwd, 'node_modules/@omnitron-dev/omnitron');
  await fs.rename(appLink, framework);
  await fs.symlink(framework, appLink, 'dir');
  const owner = '@omnitron-dev/omnitron', bin = path.join(importer, 'node_modules/.bin');
  const executable = path.join(selected, 'cli.js'), leaf = path.join(selected, 'node_modules/leaf');
  await fs.mkdir(importer, { recursive: true });
  await fs.mkdir(leaf, { recursive: true });
  await fs.writeFile(path.join(importer, 'package.json'), JSON.stringify({ name: 'web', dependencies: { [name]: 'link:../../ui', [owner]: 'link:..' } }));
  await fs.writeFile(path.join(importer, 'pnpm-workspace.yaml'), [
    'nodeLinker: hoisted', 'preferSymlinkedExecutables: true', 'offline: true', 'pmOnFail: ignore',
    'storeDir: ' + path.join(source, 'store'), 'cacheDir: ' + path.join(source, 'cache'), '',
  ].join('\n'));
  await fs.writeFile(path.join(framework, 'package.json'), JSON.stringify({ name: owner, version: '1.0.0', bin: './index.js' }));
  await fs.writeFile(path.join(framework, 'index.js'), '#!/usr/bin/env node\nthrow Error("review must not execute this tool");\n');
  await fs.chmod(path.join(framework, 'index.js'), 0o755);
  await fs.writeFile(path.join(selected, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin: { prism: './cli.js' }, dependencies: { leaf: '1.0.0' } }));
  await fs.writeFile(executable, '#!/usr/bin/env node\nthrow Error("review must not execute this tool");\n', { mode: 0o755 });
  // An inherited 077 umask would leave mode 0700. pnpm may write a shim
  // for such a bin instead of the relative symlink under review.
  await fs.chmod(executable, 0o755);
  await fs.writeFile(path.join(leaf, 'package.json'), '{"name":"leaf","version":"1.0.0"}');
  await fs.writeFile(path.join(leaf, 'index.js'), 'export default 1;');
  await promisify(execFile)('pnpm', ['install', '--offline', '--ignore-scripts'], { cwd: importer, timeout: 10_000 });
  const external = path.join(bin, 'prism'), internal = path.join(bin, 'omnitron');
  for (const [link, target] of [[external, executable], [internal, path.join(framework, 'index.js')],
    [path.join(importer, 'node_modules', name), selected], [path.join(importer, 'node_modules', owner), framework]] as const) {
    expect(await fs.readlink(link)).toBe(path.relative(path.dirname(link), target));
  }
  const sdk = { root: f.root, source, bindings: { [name]: selected, [owner]: framework } };
  const before = await inspectMigrationDependencies(plan, sdk);
  expect(await inspectMigrationDependencies(plan, sdk)).toBe(before);
  await fs.writeFile(path.join(leaf, 'index.js'), 'export default 2;');
  const changedDependency = await inspectMigrationDependencies(plan, sdk);
  expect(changedDependency).not.toBe(before);
  await expect(provenance.releaseTreeDigest(framework, true, true)).rejects.toThrow('packed boundary');
  await expect(inspectMigrationDependencies(plan.map((item: (typeof plan)[number]) => ({ ...item, target: { ...item.target, sealed: true } })), sdk))
    .rejects.toThrow('packed boundary');
  await expect(inspectMigrationDependencies(plan, { ...sdk, bindings: {} })).rejects.toThrow('packed boundary');

  const observed = migrationWorkspaceBindings(sdk, () => {});
  expect(await observed.inspect(external, executable)).toBe(true);
  await fs.appendFile(executable, '// changed executable\n');
  await expect(observed.verify()).rejects.toThrow('changed during verification');
  expect(await inspectMigrationDependencies(plan, sdk)).not.toBe(changedDependency);

  await fs.unlink(internal);
  await fs.symlink(path.relative(bin, path.join(framework, 'package.json')), internal);
  await expect(inspectMigrationDependencies(plan, sdk)).rejects.toThrow('unverified dependency binding');
  await fs.unlink(internal);
  await fs.symlink(path.relative(bin, path.join(framework, 'index.js')), internal);
  await fs.rename(external, path.join(bin, 'unknown'));
  await expect(inspectMigrationDependencies(plan, sdk)).rejects.toThrow('packed boundary');
  await fs.rename(path.join(bin, 'unknown'), external);
  const installed = path.join(importer, 'node_modules', name), replacement = path.join(source, 'other-install');
  await fs.mkdir(replacement);
  await fs.copyFile(path.join(selected, 'package.json'), path.join(replacement, 'package.json'));
  await fs.unlink(installed);
  await fs.symlink(path.relative(path.dirname(installed), replacement), installed, 'dir');
  await expect(inspectMigrationDependencies(plan, sdk)).rejects.toThrow('packed boundary');
  await fs.unlink(installed);
  await fs.symlink(path.relative(path.dirname(installed), selected), installed, 'dir');
  await fs.writeFile(path.join(importer, 'package.json'), '{"name":"web"}');
  await expect(inspectMigrationDependencies(plan, sdk)).rejects.toThrow('packed boundary');
});

function reviewedBackup(journal: OperationJournal, project: string, database: string, endpoint: string) {
  const { receipt } = journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'b'.repeat(64), resources: [
    { kind: 'database', project, stack: 'dev', name: database },
    { kind: 'database-endpoint', name: endpoint },
  ] });
  const running = journal.transition(receipt.id, receipt.revision, 'running');
  const sent = journal.recordExecution(receipt.id, running.revision,
    { type: 'docker-container', operationId: receipt.id, daemonId: 'fixture-daemon' });
  const unknown = journal.transition(receipt.id, sent.revision, 'unknown', { code: 'BACKUP_EXECUTION_UNCONFIRMED' });
  return journal.acknowledgeUnknownBackup(receipt.id, unknown.revision, 'operator', 'Allow another backup');
}

it.each(['logical database', 'SQL endpoint', 'native container'])('refuses reviewed uncertainty on the %s before requesting a stop', async overlap => {
  const f = await fixture();
  const journal = new OperationJournal(f.store, new RecoveryState());
  const prior = reviewedBackup(journal, overlap === 'logical database' ? scope.project : 'other', 'api',
    JSON.stringify([overlap === 'SQL endpoint' ? '127.0.0.1:25432' : overlap === 'native container' ? 'd'.repeat(64) : 'elsewhere', 'api']));
  const before = recoveryState.token();
  const writes = vi.spyOn(f.store, 'kvSetSync');
  for (const phase of ['running', 'stopped']) {
    f.execution.phase = phase;
    f.app.status = phase === 'running' ? 'online' : 'stopped';
    await expect(f.service.reviewStackMigrations({ ...scope, app: 'api' })).rejects.toMatchObject({
      code: 'OPERATION_CONFLICT', message: expect.stringContaining('Unknown backup ' + prior.id),
    });
  }
  expect(journal.reviewed()).toEqual([prior]); expect(journal.pending()).toEqual([]);
  expect(writes).not.toHaveBeenCalled(); expect(recoveryState.token()).toBe(before);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled(); expect(f.instance.holdForPreservation).not.toHaveBeenCalled();
});

it('reviews an unrelated target without acquiring holds, and rejects a matching live claim by ID', async () => {
  const f = await fixture();
  const journal = new OperationJournal(f.store, new RecoveryState());
  const unrelated = reviewedBackup(journal, 'other', 'api', 'other-endpoint');
  const busy = journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'b'.repeat(64),
    resources: [{ kind: 'database', project: scope.project, stack: 'elsewhere', name: 'api' }] }).receipt;
  f.execution.phase = 'running'; f.app.status = 'online';
  const hold = vi.spyOn(recoveryState, 'hold');
  const before = recoveryState.token();
  await expect(f.service.reviewStackMigrations(scope)).resolves.toMatchObject({ stopped: false, digest: null });
  const conflict = journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'c'.repeat(64),
    resources: [{ kind: 'database-endpoint', name: JSON.stringify(['127.0.0.1:25432', 'api']) }] }).receipt;
  await expect(f.service.reviewStackMigrations(scope)).rejects.toMatchObject({
    code: 'OPERATION_CONFLICT', message: 'Resource is held by operation ' + conflict.id,
  });
  expect(hold).not.toHaveBeenCalled(); expect(recoveryState.token()).toBe(before);
  expect(journal.reviewed()).toEqual([unrelated]); expect(journal.pending()).toEqual(expect.arrayContaining([busy, conflict]));
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});

it('a competing claim arriving after dry-run is still checked by final admission', async () => {
  const f = await fixture(), input = await request(f);
  const journal = new OperationJournal(f.store, new RecoveryState());
  const conflict = journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'd'.repeat(64),
    resources: [{ kind: 'database', ...scope, name: 'api' }] }).receipt;
  await expect(f.service.migrateStack(input)).rejects.toMatchObject({
    code: 'OPERATION_CONFLICT', message: 'Resource is held by operation ' + conflict.id,
  });
  expect(journal.pending()).toEqual([conflict]);
  expect(journal.read(input.operationId)).toBeNull();
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});

const selectedApi = { ...scope, app: 'api' };
const ineligible = ['current container', 'short ID', 'different endpoint database', 'known job ID', 'other failure'] as const;
function bindPostgres(f: Awaited<ReturnType<typeof fixture>>, bindHost = '127.0.0.1') {
  const postgres = { name: 'example-dev-postgres', network: 'example-dev_default',
    labels: { 'omnitron.service': 'postgres', 'omnitron.project': scope.project, 'omnitron.stack': scope.stack, 'omnitron.managed': 'true' },
    ports: [{ host: 25432, container: 5432, bindHost }] };
  const containers = [postgres];
  f.internals.infraManager.inspectPreservedBindings = async () => ({
    allocation: f.allocation, definition: { normalizedServices: f.services, containers }, review: f.observation,
  });
  return { postgres, containers };
}
async function retiredBackupFixture(change?: typeof ineligible[number]) {
  const f = await fixture(), journal = new OperationJournal(f.store, new RecoveryState());
  const { postgres, containers } = bindPostgres(f);
  const currentId = f.observation.containers[0]!.id;
  const previousId = change === 'current container' ? currentId : 'c'.repeat(change === 'short ID' ? 12 : 64);
  const endpoint = JSON.stringify([previousId, change === 'different endpoint database' ? 'other' : 'api']);
  const { receipt } = journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'b'.repeat(64), resources: [
    { kind: 'database', ...scope, name: 'api' }, { kind: 'database-endpoint', name: endpoint },
  ] });
  const running = journal.transition(receipt.id, receipt.revision, 'running');
  const daemonId = 'fixture-daemon';
  const intent = journal.recordExecution(receipt.id, running.revision,
    { type: 'docker-container', operationId: receipt.id, daemonId });
  const next = change === 'known job ID'
    ? journal.recordExecution(receipt.id, intent.revision, { ...intent.execution!, id: 'e'.repeat(64) })
    : journal.transition(receipt.id, intent.revision, 'cancelling');
  const unknown = journal.transition(receipt.id, next.revision, 'unknown',
    { code: change === 'other failure' ? 'BACKUP_FAILED' : 'BACKUP_EXECUTION_UNCONFIRMED' });
  const prior = journal.acknowledgeUnknownBackup(receipt.id, unknown.revision, 'operator', 'Creation outcome unknown');
  const reviewedAt = prior.review!.at;
  const createdAt = new Date(Date.parse(reviewedAt) + 1).toISOString();
  const evidence = { createdAt, startedAt: createdAt, network: postgres.network };
  observeRetired.mockResolvedValue(evidence);
  return { ...f, journal, prior, evidence, postgres, containers,
    expected: { daemonId, operationId: prior.id, previousId, currentId, reviewedAt, hostPort: 25432 } };
}

it('binds the retired network to a read-only migration review and retains the original restore fence after SQL', async () => {
  const f = await retiredBackupFixture();
  const before = recoveryState.token(), writes = vi.spyOn(f.store, 'kvSetSync');
  f.execution.phase = 'running'; f.app.status = 'online';
  await expect(f.service.reviewStackMigrations(selectedApi)).resolves.toMatchObject({ stopped: false, digest: null });
  expect(observeRetired).toHaveBeenCalledWith(f.expected);
  f.execution.phase = 'stopped'; f.app.status = 'stopped';
  const review = await f.service.reviewStackMigrations(selectedApi);
  expect(review).toMatchObject({ stopped: true, digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    retiredBackup: { id: f.prior.id, revision: 6, evidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(await f.service.reviewStackMigrations(selectedApi)).toEqual(review);
  expect(writes).not.toHaveBeenCalled(); expect(recoveryState.token()).toBe(before);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  expect(f.instance.holdForPreservation).not.toHaveBeenCalled();
  const request = { ...selectedApi, operationId: randomUUID(), review: review.digest! };
  observeRetired.mockClear();
  const receipt = await f.service.migrateStack(request);
  expect(receipt).toMatchObject({ state: 'succeeded', inputDigest: review.digest });
  expect(observeRetired).toHaveBeenCalledWith(f.expected);
  expect(await f.service.migrateStack(request)).toEqual(receipt);
  expect(sql).toHaveBeenCalledTimes(2); expect(readiness).toHaveBeenCalledOnce();
  const reopened = new OperationJournal(f.store, new RecoveryState());
  expect(reopened.pending()).toEqual([]); expect(reopened.reviewed()).toEqual([f.prior]);
  expect(reopened.read(f.prior.id)).toEqual(f.prior);
  expect(() => reopened.prepare({ id: randomUUID(), kind: 'restore', inputDigest: 'a'.repeat(64),
    resources: receipt.resources.filter(resource => resource.kind === 'database') })).toThrow(f.prior.id);
});

it.each(ineligible)('does not waive a reviewed backup for a %s', async change => {
  const f = await retiredBackupFixture(change);
  await expect(f.service.reviewStackMigrations(selectedApi)).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
  expect(observeRetired).not.toHaveBeenCalled();
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
  expect(f.journal.reviewed()).toEqual([f.prior]);
});

it.each(['implicit app', 'two programs', 'external host', 'different port', 'connection options', 'other bind address',
  'other container port', 'other stack', 'missing network', 'ambiguous PostgreSQL services', 'absent database',
  'duplicate declaration', 'duplicate observation', 'shared ID'] as const)(
  'keeps the backup fence without a single bound local PostgreSQL target (%s)', async change => {
    const f = await retiredBackupFixture();
    const env = f.config.stacks.dev.settings.appEnv.api;
    if (change === 'two programs') {
      const owner = f.config.stacks.dev.infrastructure.postgres.databases.api;
      await fs.writeFile(path.join(f.cwd, 'src/database/second.ts'), 'export default {};');
      owner.migrate = [owner.migrate, { ...owner.migrate, config: 'src/database/second.ts', releaseConfig: 'dist/database/second.js' }];
    }
    if (change === 'external host') env.DATABASE_URL = 'postgres://u:p@db.example:25432/api';
    if (change === 'different port') env.DATABASE_URL = 'postgres://u:p@127.0.0.1:25433/api';
    if (change === 'connection options') env.DATABASE_URL = 'postgres://u:p@127.0.0.1:25432/api?sslmode=require';
    if (change === 'other bind address') f.postgres.ports[0]!.bindHost = '192.0.2.1';
    if (change === 'other container port') f.postgres.ports[0]!.container = 5433;
    if (change === 'other stack') f.postgres.labels['omnitron.stack'] = 'other';
    if (change === 'missing network') f.postgres.network = '';
    if (change === 'ambiguous PostgreSQL services') f.services['secondary'] = f.services['postgres']!;
    if (change === 'absent database') f.services['postgres']!._presetConfig = { databases: {} };
    if (change === 'duplicate declaration') f.containers.push({ ...f.postgres, name: 'another-postgres' });
    const observed = f.observation.containers[0]!;
    if (change === 'duplicate observation') f.observation.containers.push({ ...observed, id: 'a'.repeat(64) });
    if (change === 'shared ID') f.observation.containers.push({ ...observed, name: 'another-postgres' });
    await expect(f.service.reviewStackMigrations(change === 'implicit app' ? scope : selectedApi))
      .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    expect(observeRetired).not.toHaveBeenCalled();
    expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
    expect(f.journal.reviewed()).toEqual([f.prior]);
  });

it('keeps ordinary review digests independent of optional retirement binding metadata', async () => {
  const f = await fixture();
  const before = await f.service.reviewStackMigrations(selectedApi);
  const { postgres } = bindPostgres(f, '0.0.0.0');
  const prepared = await f.internals.prepareStackMigrations(selectedApi);
  expect(prepared.nativeDatabase).toEqual({ id: 'd'.repeat(64), hostPort: 25432, network: postgres.network });
  expect(await f.service.reviewStackMigrations(selectedApi)).toEqual(before);
  expect(observeRetired).not.toHaveBeenCalled();
});

it('refuses a healthy replacement on a different network than the preserved database', async () => {
  const f = await retiredBackupFixture();
  observeRetired.mockResolvedValue({ ...f.evidence, network: 'another_default' });
  await expect(f.service.reviewStackMigrations(selectedApi)).rejects.toThrow();
  expect(observeRetired).toHaveBeenCalledWith(f.expected);
  expect(f.journal.reviewed()).toEqual([f.prior]);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});

it('cannot use the public migration summary as journal authority, including after serialization', async () => {
  const f = await retiredBackupFixture();
  const review = await f.service.reviewStackMigrations(selectedApi);
  expect(review.retiredBackup?.id).toBe(f.prior.id);
  const input = { id: randomUUID(), kind: 'migration', resources: f.prior.resources, inputDigest: review.digest! };
  const copy = JSON.parse(JSON.stringify(review));
  expect(() => f.journal.prepare(input, copy)).toThrow(/isolation changed/);
  expect(() => f.journal.prepare({ ...input, kind: 'restore' }, copy)).toThrow(/isolation changed/);
  expect(f.journal.read(input.id)).toBeNull();
  expect(f.journal.reviewed()).toEqual([f.prior]);
});

it('a new active backup remains exclusive even after the prior network is confirmed retired', async () => {
  const f = await retiredBackupFixture();
  const review = await f.service.reviewStackMigrations(selectedApi);
  const { receipt } = f.journal.prepare({ id: randomUUID(), kind: 'backup', inputDigest: 'e'.repeat(64),
    resources: f.prior.resources.filter(resource => resource.kind === 'database') });
  const input = { ...selectedApi, review: review.digest!, operationId: randomUUID() };
  await expect(f.service.migrateStack(input)).rejects.toThrow('Resource is held by operation ' + receipt.id);
  expect(f.journal.read(input.operationId)).toBeNull();
  expect(f.journal.pending()).toEqual([receipt]);
  expect(f.journal.reviewed()).toEqual([f.prior]);
  expect(sql).not.toHaveBeenCalled();
});

it('changes both digests when only the observed replacement start changes and refuses the earlier review', async () => {
  const f = await retiredBackupFixture();
  const first = await f.service.reviewStackMigrations(selectedApi);
  observeRetired.mockResolvedValue({ ...f.evidence, startedAt: new Date(Date.parse(f.evidence.startedAt) + 1).toISOString() });
  const second = await f.service.reviewStackMigrations(selectedApi);
  expect(second.retiredBackup?.evidenceSha256).not.toBe(first.retiredBackup?.evidenceSha256);
  expect(second.digest).not.toBe(first.digest);
  const request = { ...selectedApi, review: first.digest!, operationId: randomUUID() };
  await expect(f.service.migrateStack(request)).rejects.toThrow(/review changed/);
  expect(f.journal.read(request.operationId)).toBeNull();
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});

it('refuses unconfirmed inventory before recommending a stop and rechecks it after a successful review', async () => {
  const f = await retiredBackupFixture();
  const unconfirmed = new Error('Could not confirm retirement of the Docker backup network namespace');
  observeRetired.mockRejectedValueOnce(unconfirmed);
  f.execution.phase = 'running'; f.app.status = 'online';
  await expect(f.service.reviewStackMigrations(selectedApi)).rejects.toThrow();
  f.execution.phase = 'stopped'; f.app.status = 'stopped';
  const review = await f.service.reviewStackMigrations(selectedApi);
  observeRetired.mockRejectedValue(unconfirmed);
  const request = { ...selectedApi, review: review.digest!, operationId: randomUUID() };
  await expect(f.service.migrateStack(request)).rejects.toThrow();
  expect(f.journal.read(request.operationId)).toBeNull();
  expect(f.journal.reviewed()).toEqual([f.prior]);
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});

it('stops before mutating SQL if the backup label reappears during readiness', async () => {
  const f = await retiredBackupFixture();
  const review = await f.service.reviewStackMigrations(selectedApi);
  readiness.mockImplementationOnce(async () => {
    observeRetired.mockRejectedValue(new Error('Could not confirm retirement of the Docker backup network namespace'));
  });
  const receipt = await f.service.migrateStack({ ...selectedApi, review: review.digest!, operationId: randomUUID() });
  expect(receipt).toMatchObject({ state: 'failed', code: 'MIGRATION_PREFLIGHT_FAILED' });
  expect(readiness).toHaveBeenCalledOnce();
  expect(sql).toHaveBeenCalledOnce(); expect(sql.mock.calls[0]?.[2]).toEqual({ validate: true });
  expect(f.journal.reviewed()).toEqual([f.prior]); expect(f.journal.pending()).toEqual([]);
});

it('does not reuse retirement evidence for another unknown backup admitted at the journal write boundary', async () => {
  const f = await retiredBackupFixture(), review = await f.service.reviewStackMigrations(selectedApi);
  const operationId = randomUUID(), write = f.store.kvUpdateSync.bind(f.store);
  let competing: ReturnType<typeof reviewedBackup> | undefined;
  vi.spyOn(f.store, 'kvUpdateSync').mockImplementation((key, update) => {
    // Commit a second reviewed backup after all asynchronous inspection and
    // immediately before the migration opens its SQLite transaction.
    if (key === 'execution.operation.' + operationId && !competing)
      competing = reviewedBackup(f.journal, scope.project, 'api', JSON.stringify([f.expected.previousId, 'api']));
    return write(key, update);
  });
  await expect(f.service.migrateStack({ ...selectedApi, review: review.digest!, operationId })).rejects.toMatchObject({
    code: 'OPERATION_CONFLICT',
  });
  expect(competing).toBeDefined();
  expect(f.journal.reviewed()).toEqual(expect.arrayContaining([f.prior, competing]));
  expect(f.journal.read(operationId)).toBeNull();
  expect(sql).not.toHaveBeenCalled(); expect(readiness).not.toHaveBeenCalled();
});
