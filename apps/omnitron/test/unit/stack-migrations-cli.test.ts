import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { infraMigrateCommand } from '../../src/commands/infra.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
const fixture = vi.hoisted(() => ({ rpc: { listProjects: vi.fn(), reviewStackMigrations: vi.fn(), migrateStack: vi.fn(), getStackMigration: vi.fn() },
  local: vi.fn(), disconnect: vi.fn(), json: vi.fn(() => true) }));
const service = vi.hoisted(() => vi.fn());
vi.mock('../../src/daemon/daemon-client.js', () => ({ LONG_REQUEST_TIMEOUT: 50000, createDaemonClient: () => ({ service, disconnect: fixture.disconnect }) }));
vi.mock('../../src/config/loader.js', () => ({ loadEcosystemConfig: fixture.local }));
vi.mock('../../src/commands/output.js', () => ({ emitJson: fixture.json, isJsonMode: () => true }));
let directory: string, ledger: string;
beforeEach(async () => {
  vi.clearAllMocks();
  service.mockResolvedValue(fixture.rpc);
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'migration-cli-')));
  ledger = path.join(directory, 'ledger.json');
  await fs.writeFile(ledger, JSON.stringify(ledgers));
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(directory, { force: true, recursive: true }); process.exitCode = 0; });
it('delegates registered review, execution and status without loading local application config', async () => {
  fixture.rpc.reviewStackMigrations.mockResolvedValue({ digest: 'a'.repeat(64), stopped: true });
  await infraMigrateCommand('api', { stack: 'example/dev', dryRun: true });
  expect(fixture.rpc.reviewStackMigrations).toHaveBeenCalledWith({ project: 'example', stack: 'dev', app: 'api' });
  const operationId = randomUUID(); fixture.rpc.migrateStack.mockResolvedValue({ id: operationId, state: 'unknown' });
  await infraMigrateCommand('api', { stack: 'example/dev', review: 'a'.repeat(64), requestId: operationId });
  expect(fixture.rpc.migrateStack).toHaveBeenCalledWith({ project: 'example', stack: 'dev', app: 'api', review: 'a'.repeat(64), operationId });
  expect(process.exitCode).toBe(1);
  fixture.rpc.getStackMigration.mockResolvedValue({ id: operationId, state: 'unknown' });
  await infraMigrateCommand(undefined, { stack: 'example/dev', status: operationId });
  expect(fixture.rpc.getStackMigration).toHaveBeenCalledWith({ project: 'example', stack: 'dev', operationId });
  expect(fixture.local).not.toHaveBeenCalled(); expect(fixture.disconnect).toHaveBeenCalledTimes(3);
});
it('resolves a bare stack through one registered checkout, including imported configuration names', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  fixture.rpc.listProjects.mockResolvedValue([{ name: 'removed', path: path.join(directory, 'absent') },
    { name: 'example', configurations: [{ name: 'imported', path: directory, stacks: { dev: 'local-preview' } }] }]);
  await infraMigrateCommand(undefined, { stack: 'dev', dryRun: true });
  expect(fixture.rpc.reviewStackMigrations).toHaveBeenCalledWith({ project: 'example', stack: 'local-preview' });
  fixture.rpc.listProjects.mockResolvedValue([{ name: 'one', path: directory }, { name: 'two', path: directory }]);
  await expect(infraMigrateCommand(undefined, { stack: 'dev', dryRun: true })).rejects.toThrow('No unique'); expect(fixture.local).not.toHaveBeenCalled();
});
it('never falls back on RPC failure or without an explicit reviewed execution', async () => {
  await expect(infraMigrateCommand('api', { stack: 'example/dev' })).rejects.toThrow('--review');
  fixture.rpc.reviewStackMigrations.mockRejectedValue(Error('owner unavailable'));
  await expect(infraMigrateCommand('api', { stack: 'example/dev', dryRun: true })).rejects.toThrow('owner unavailable');
  expect(fixture.local).not.toHaveBeenCalled(); expect(fixture.rpc.migrateStack).not.toHaveBeenCalled();
});

const owner = { app: 'api', service: 'postgres', database: 'main', program: 'dist/config.js' };
const ledgers = [{ ...owner, executed: [{ name: '001-bootstrap', checksum: 'first' }], pending: [{ name: '002-update', checksum: 'second' }] }];
const program = { ...owner, producerRelease: 'producer', producerCommit: '1'.repeat(40),
  programSha256: '2'.repeat(64), sourceHistorySha256: '3'.repeat(64), addedFiles: [{ path: 'migrations/002.ts', sha256: '4'.repeat(64) }] };
const release = { id: 'candidate-B', manifestSha256: 'b'.repeat(64), commit: 'c'.repeat(40), ledgers, programs: [program], gatewayTransition: null,
  selected: { id: 'serving-A', manifestSha256: 'a'.repeat(64), revision: 3 } };
const candidate = { project: 'example', stack: 'local-preview', app: 'api', release: release.id, ledgers };
const review = 'd'.repeat(64);
const target = { mode: 'config', ...owner, sourceSha256: 'e'.repeat(64) };
const physical = { project: 'imported', stack: 'dev' };
const stack = { name: candidate.stack, type: 'local', status: 'stopped', runtimeScope: physical, apps: [] };
const stackClaim = { kind: 'stack-migration', name: 'migrations', ...physical };
const releaseClaim = { kind: 'migration-release', name: release.id, ...physical };
const databaseClaim = { kind: 'database', name: owner.database, ...physical };
const ledgerClaim = (rows: typeof ledgers, app?: string) => ({ ...physical, kind: 'migration-ledger',
  name: createHash('sha256').update(JSON.stringify([app, rows])).digest('hex') });
const claim = ledgerClaim(ledgers, candidate.app);
const operation = (id: string) => ({ protocol: 1, id, kind: 'migration', revision: 3, inputDigest: review,
  state: 'succeeded', resources: [stackClaim, releaseClaim, databaseClaim, claim], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });

it('keeps the selected bindings and exact candidate through CLI and imported stack resolution for both RPCs', async () => {
  const resolveProjectStack = vi.fn().mockResolvedValue(physical);
  const report = { protocol: 1, ...physical, app: 'api', release, stopped: true, digest: review, targets: [target] };
  const operationId = randomUUID(), receipt = { ...operation(operationId), state: 'unknown' };
  const reviewStackMigrations = vi.fn().mockResolvedValue(report), migrateStack = vi.fn().mockResolvedValue(receipt);
  const getStack = vi.fn(() => ({ ...stack, name: physical.stack, config: { type: 'local' } }));
  service.mockResolvedValue(new ProjectRpcService({ resolveProjectStack, reviewStackMigrations, migrateStack,
    getStack, ensureConfig: vi.fn(), withRemoteAppStatuses: (_project: string, info: unknown) => info } as never));
  const options = { stack: 'example/local-preview', release: release.id, ledger };
  await infraMigrateCommand('api', { ...options, dryRun: true });
  expect(reviewStackMigrations).toHaveBeenCalledExactlyOnceWith({ ...candidate, ...physical });
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith({ ...report, project: candidate.project, stack: candidate.stack });
  expect(migrateStack).not.toHaveBeenCalled();
  await infraMigrateCommand('api', { ...options, review, requestId: operationId });
  expect(migrateStack).toHaveBeenCalledExactlyOnceWith({ ...candidate, ...physical, review, operationId });
  const logical = { project: candidate.project, stack: candidate.stack };
  expect(resolveProjectStack.mock.calls).toEqual([[logical, { readOnly: true }], [logical], [logical, { readOnly: true }]]);
  expect(getStack).toHaveBeenCalledExactlyOnceWith(physical.project, physical.stack);
  expect(getStack).toHaveBeenCalledBefore(migrateStack);
  expect(fixture.json).toHaveBeenLastCalledWith(receipt);
  expect(process.exitCode).toBe(1);
  expect(fixture.local).not.toHaveBeenCalled();
});

it('does not dispatch to the selected release on a controller without candidate RPCs', async () => {
  const options = { stack: 'example/dev', release: release.id, ledger };
  await expect(infraMigrateCommand('api', { ...options, dryRun: true })).rejects.toThrow('cannot review');
  await expect(infraMigrateCommand('api', { ...options, review, requestId: randomUUID() })).rejects.toThrow('cannot execute');
  expect(fixture.rpc.reviewStackMigrations).not.toHaveBeenCalled();
  expect(fixture.rpc.migrateStack).not.toHaveBeenCalled();
  expect(fixture.local).not.toHaveBeenCalled();
  expect(fixture.disconnect).toHaveBeenCalledTimes(2);
});

it('rejects wrong, missing or incomplete release evidence before reporting a dry run', async () => {
  const options = { stack: 'example/local-preview', release: candidate.release, ledger, dryRun: true };
  const report = { protocol: 1, ...candidate, release, stopped: true, digest: review, targets: [target] };
  for (const change of [{ release: undefined }, { release: { ...release, id: release.selected.id } },
    { release: { ...release, selected: undefined } }, { release: { ...release, commit: 'short' } },
    { release: { ...release, selected: { ...release.selected, id: release.id } } },
    { release: { ...release, selected: { ...release.selected, manifestSha256: release.manifestSha256 } } },
    { release: { ...release, selected: { ...release.selected, revision: 0 } } }, { stack: 'elsewhere' }, { app: 'other' },
    { project: 'other' }, { digest: null }, { digest: 'short' }, { stopped: false }, { targets: [] },
    { targets: [target, { ...target, app: 'other' }] }, { targets: [{ ...target, sourceSha256: null }] },
    { targets: [{ ...target, app: 'other' }] }, { targets: [{ ...target, service: 'other' }] }, { targets: [{ ...target, program: 'dist/other.js' }] },
    { release: { ...release, ledgers: undefined } }, { release: { ...release, ledgers: [{ ...ledgers[0], pending: [] }] } },
    { release: { ...release, programs: undefined } }, { release: { ...release, programs: [] } },
    ...[{ database: 'other' }, { service: 'foreign' }, { app: 'other' }, { program: 'dist/other.js' }, { programSha256: null }, { sourceHistorySha256: '' },
      { addedFiles: [{ path: 'file', sha256: 'short' }] }, { producerCommit: 'short' }, { producerRelease: '../bad' }]
      .map(delta => ({ release: { ...release, programs: [{ ...program, ...delta }] } }))]) {
    service.mockResolvedValue({ reviewReleaseMigrations: async () => ({ ...report, ...change }) });
    await expect(infraMigrateCommand('api', options)).rejects.toThrow('did not confirm');
  }
  expect(fixture.json).not.toHaveBeenCalled();
  const online = { ...report, stopped: false, digest: null };
  service.mockResolvedValue({ reviewReleaseMigrations: async () => online });
  await infraMigrateCommand('api', options);
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith(online);
});

it('checks the retained gateway and both release identities before publishing a read-only mount review', async () => {
  const options = { stack: 'example/local-preview', release: candidate.release, ledger, dryRun: true };
  const from = { releaseId: release.selected.id, manifestSha256: release.selected.manifestSha256,
    artifactSha256: '3'.repeat(64), sourceSha256: '4'.repeat(64) };
  // Reuse of the exact same web archive is valid under a different manifest.
  const to = { releaseId: release.id, manifestSha256: release.manifestSha256,
    artifactSha256: from.artifactSha256, sourceSha256: '5'.repeat(64) };
  const transition = { binding: 'web', app: 'site', readonly: true, container: 'imported-dev-gateway',
    containerId: '6'.repeat(64), targetSha256: '7'.repeat(64), from, to, activationAuthorized: false };
  const report = (gatewayTransition: unknown) => ({ protocol: 1, ...candidate, release: { ...release, gatewayTransition },
    stopped: true, digest: review, targets: [target] });
  for (const invalid of [undefined, {}, ...[
    { binding: '../web' }, { app: '' }, { container: null }, { containerId: 'abcdef' }, { readonly: false },
    { activationAuthorized: true }, { targetSha256: '/var/www' }, { source: '/private/site' }, { from: to, to: from },
    { from: undefined }, { from: { ...from, manifestSha256: to.manifestSha256 } }, { from: { ...from, artifactSha256: null } },
    { to: { ...to, releaseId: from.releaseId } }, { to: { ...to, sourceSha256: from.sourceSha256 } },
    { to: { ...to, source: '/private/site' } }, { to: { ...to, sourceSha256: 'short' } },
  ].map(delta => ({ ...transition, ...delta }))]) {
    service.mockResolvedValue({ reviewReleaseMigrations: async () => report(invalid) });
    await expect(infraMigrateCommand('api', options)).rejects.toThrow('did not confirm');
  }
  expect(fixture.json).not.toHaveBeenCalled();
  service.mockResolvedValue({ reviewReleaseMigrations: async () => report(transition) });
  await infraMigrateCommand('api', options);
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith(report(transition));
});

it('requires the exact operation, review, release and physical stack claims without reissuing an execution', async () => {
  const requestId = randomUUID().toUpperCase(), receipt = operation(requestId.toLowerCase());
  const options = { stack: 'example/local-preview', release: release.id, ledger, requestId, review };
  const getStack = vi.fn().mockResolvedValue(stack);
  for (const change of [{ kind: 'backup' }, { id: randomUUID() }, { inputDigest: 'f'.repeat(64) }, { state: 'success' }, { updatedAt: '' },
    { resources: [stackClaim, databaseClaim, claim] }, { resources: [releaseClaim, databaseClaim, claim] }, { resources: [...receipt.resources, releaseClaim] },
    { resources: [stackClaim, releaseClaim, claim] }, { resources: [stackClaim, releaseClaim, claim, { ...databaseClaim, name: 'other' }] },
    { resources: [stackClaim, releaseClaim, claim, { ...databaseClaim, stack: 'other' }] },
    { resources: [stackClaim, releaseClaim, databaseClaim] }, { resources: [...receipt.resources, claim] },
    { resources: [stackClaim, releaseClaim, databaseClaim, ledgerClaim(ledgers)] },
    { resources: [stackClaim, releaseClaim, databaseClaim, { ...claim, project: 'foreign' }] },
    { resources: [stackClaim, releaseClaim, databaseClaim, ledgerClaim([{ ...ledgers[0]!, program: 'dist/other.js' }], candidate.app)] },
    { resources: [...receipt.resources, { ...physical, kind: 'preserved-migration', name: 'migrations' }] },
    { resources: [stackClaim, { ...releaseClaim, name: release.selected.id }, databaseClaim, claim] },
    { resources: [stackClaim, { ...releaseClaim, project: candidate.project }, databaseClaim, claim] },
    { resources: receipt.resources.map(resource => ({ ...resource, stack: candidate.stack })) }]) {
    const migrateRelease = vi.fn().mockResolvedValue({ ...receipt, ...change });
    service.mockResolvedValue({ getStack, migrateRelease });
    await expect(infraMigrateCommand('api', options)).rejects.toThrow('Unconfirmed release migration receipt');
    expect(migrateRelease).toHaveBeenCalledExactlyOnceWith({ ...candidate, review, operationId: requestId });
  }
  expect(fixture.json).not.toHaveBeenCalled();
  service.mockResolvedValue({ getStack, migrateRelease: async () => receipt });
  await infraMigrateCommand('api', options);
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith(receipt);
});

it('refuses an unconfirmed stack identity or malformed review and request ID before issuing the operation', async () => {
  const options = { stack: 'example/local-preview', release: release.id, ledger, requestId: randomUUID(), review };
  const migrateRelease = vi.fn(), getStack = vi.fn();
  service.mockResolvedValue({ getStack, migrateRelease });
  await expect(infraMigrateCommand('api', { ...options, review: 'short' })).rejects.toThrow('--review');
  await expect(infraMigrateCommand('api', { ...options, requestId: 'bad' })).rejects.toThrow();
  expect(getStack).not.toHaveBeenCalled();
  for (const change of [{ runtimeScope: undefined }, { type: 'remote' }, { name: 'wrong' }]) {
    getStack.mockResolvedValue({ ...stack, ...change });
    await expect(infraMigrateCommand('api', options)).rejects.toThrow('stack identity');
  }
  expect(migrateRelease).not.toHaveBeenCalled();
});

it('requires an exact release ID and prohibits standalone and status use before connecting', async () => {
  for (const options of [{ release: release.id, ledger, dryRun: true }, { stack: 'example/dev', release: release.id, ledger, status: randomUUID() },
    { stack: 'example/dev', release: release.id, dryRun: true }, { stack: 'example/dev', ledger, dryRun: true },
    { stack: 'example/dev', release: release.id, review, requestId: randomUUID() },
    { stack: 'example/dev', ledger, review, requestId: randomUUID() },
    { stack: 'example/dev', release: '', ledger, dryRun: true }, { stack: 'example/dev', release: '../elsewhere', ledger, dryRun: true }])
    await expect(infraMigrateCommand(undefined, options)).rejects.toThrow('--release');
  expect(service).not.toHaveBeenCalled();
  expect(fixture.local).not.toHaveBeenCalled();
});

it('requires a bounded strict JSON array in a regular file and reads it again before execution', async () => {
  const options = { stack: 'example/local-preview', release: release.id, ledger };
  const json = JSON.stringify(ledgers);
  for (const bytes of ['', '{}', '[]', json.replace('"app":', '"app":"api","\\u0061pp":'), json + 'x',
    Buffer.from([0xff]), json.padEnd(512 * 1024 + 1), JSON.stringify([{ ...ledgers[0], app: 'other' }])]) {
    await fs.writeFile(ledger, bytes);
    await expect(infraMigrateCommand('api', { ...options, dryRun: true })).rejects.toThrow();
  }
  const link = path.join(directory, 'alias.json');
  await fs.symlink(ledger, link);
  await fs.writeFile(ledger, json.padEnd(512 * 1024));
  for (const file of [link, directory])
    await expect(infraMigrateCommand('api', { ...options, ledger: file, dryRun: true })).rejects.toThrow();
  expect(service).not.toHaveBeenCalled();
  const reviewReleaseMigrations = vi.fn().mockResolvedValue({ protocol: 1, ...candidate, release, stopped: true, digest: review, targets: [target] });
  const migrateRelease = vi.fn();
  service.mockResolvedValue({ reviewReleaseMigrations, migrateRelease });
  await infraMigrateCommand('api', { ...options, dryRun: true });
  expect(reviewReleaseMigrations).toHaveBeenCalledExactlyOnceWith(candidate);
  await fs.writeFile(ledger, '{}');
  await expect(infraMigrateCommand('api', { ...options, review, requestId: randomUUID() })).rejects.toThrow();
  expect(service).toHaveBeenCalledOnce();
  expect(migrateRelease).not.toHaveBeenCalled();
});

it.each(['secondary', owner.database])('matches each program, target and ledger in approval order with a second config on %s', async database => {
  const second = { ...owner, database, program: 'dist/extra-config.js' };
  const rows = [...ledgers, { ...ledgers[0], ...second }];
  const programs = [program, { ...program, ...second }];
  const targets = [target, { ...target, ...second }];
  const proof = { ...release, ledgers: rows, programs };
  const report = { protocol: 1, ...candidate, release: proof, stopped: true, digest: review, targets };
  const options = { stack: 'example/local-preview', release: release.id, ledger, dryRun: true };
  await fs.writeFile(ledger, JSON.stringify(rows));
  for (const change of [{ release: { ...proof, ledgers: [...rows].reverse() } },
    { release: { ...proof, programs: [...programs].reverse() } }, { targets: [target, target] },
    { release: { ...proof, programs: [program, program] } },
    { targets: [target, target], release: { ...proof, programs: [program, program] } },
    { targets: [...targets].reverse(), release: { ...proof, programs: [...programs].reverse() } }]) {
    service.mockResolvedValue({ reviewReleaseMigrations: async () => ({ ...report, ...change }) });
    await expect(infraMigrateCommand('api', options)).rejects.toThrow('did not confirm');
  }
  expect(fixture.json).not.toHaveBeenCalled();
  service.mockResolvedValue({ reviewReleaseMigrations: async () => report });
  await infraMigrateCommand('api', options);
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith(report);
});

it('binds two distinct programs for the same database to one database claim and the canonical ordered ledger', async () => {
  const extra = { ...ledgers[0]!, program: 'dist/extra-config.js' };
  const rows = [...ledgers, extra];
  // The operator may order object fields differently from the canonical digest.
  await fs.writeFile(ledger, JSON.stringify(rows.map(({ app, database, service, program, executed, pending }) =>
    ({ pending, executed, program, database, service, app }))));
  const requestId = randomUUID();
  const options = { stack: 'example/local-preview', release: release.id, ledger, review, requestId };
  const receipt = { ...operation(requestId), resources: [stackClaim, releaseClaim, databaseClaim, ledgerClaim(rows)] };
  const migrateRelease = vi.fn().mockResolvedValue(receipt);
  service.mockResolvedValue({ getStack: async () => stack, migrateRelease });
  await infraMigrateCommand(undefined, options);
  expect(migrateRelease).toHaveBeenCalledExactlyOnceWith({ project: candidate.project, stack: candidate.stack,
    release: candidate.release, ledgers: rows, review, operationId: requestId });
  expect(fixture.json).toHaveBeenCalledExactlyOnceWith(receipt);
  await fs.writeFile(ledger, JSON.stringify([...ledgers, { ...ledgers[0], pending: [] }]));
  await expect(infraMigrateCommand(undefined, options)).rejects.toThrow(/ledger/i);
  await expect(infraMigrateCommand(undefined, { stack: options.stack, release: release.id, ledger, dryRun: true })).rejects.toThrow(/ledger/i);
  expect(service).toHaveBeenCalledOnce();
  expect(migrateRelease).toHaveBeenCalledOnce();
});

it('refuses a candidate on the ordinary RPCs and missing or malformed IDs on both candidate RPCs', async () => {
  const resolveProjectStack = vi.fn(), rpc = new ProjectRpcService({ resolveProjectStack } as never);
  const request = { ...candidate, review, operationId: randomUUID() };
  await expect(rpc.reviewStackMigrations(candidate)).rejects.toThrow('reviewReleaseMigrations');
  await expect(rpc.migrateStack(request)).rejects.toThrow('migrateRelease');
  await expect(rpc.getStackMigration(request)).rejects.toThrow('only the stack');
  const ordinary = { project: candidate.project, stack: candidate.stack, ledgers, review, operationId: request.operationId };
  await expect(rpc.reviewStackMigrations(ordinary)).rejects.toThrow('reviewReleaseMigrations');
  await expect(rpc.migrateStack(ordinary)).rejects.toThrow('migrateRelease');
  await expect(rpc.getStackMigration(ordinary)).rejects.toThrow('only the stack');
  for (const data of [{ ...request, ledgers: [] }, { ...request, ledgers: undefined! }, { ...request, ledger }, { ...request, app: 'other' }]) {
    await expect(rpc.reviewReleaseMigrations(data)).rejects.toThrow();
    await expect(rpc.migrateRelease(data)).rejects.toThrow();
  }
  for (const id of [undefined, '', '../A', 'A/B', 'A'.repeat(256)]) {
    const data = { ...request, release: id! };
    await expect(rpc.reviewReleaseMigrations(data)).rejects.toThrow('valid prepared release');
    await expect(rpc.migrateRelease(data)).rejects.toThrow('valid prepared release');
  }
  expect(resolveProjectStack).not.toHaveBeenCalled();
});

it('checks the owner scope and ledger response before restoring the public stack alias', async () => {
  const reviewStackMigrations = vi.fn();
  const rpc = new ProjectRpcService({ resolveProjectStack: async () => physical, reviewStackMigrations } as never);
  for (const change of [{ project: candidate.project }, { stack: candidate.stack }, { app: 'other' }, { release: { ...release, ledgers: [] } }]) {
    reviewStackMigrations.mockResolvedValueOnce({ ...physical, app: candidate.app, release, ...change });
    await expect(rpc.reviewReleaseMigrations(candidate)).rejects.toThrow('did not confirm');
  }
});

it('publishes both release migration operations only to administrators', () => {
  for (const method of ['reviewReleaseMigrations', 'migrateRelease']) {
    expect(Reflect.getMetadata(METADATA_KEYS.METHOD_ANNOTATION, ProjectRpcService.prototype, method)).toBe(true);
    expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, method)).toEqual({ roles: ['admin'] });
  }
});
