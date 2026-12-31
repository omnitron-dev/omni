/** Exercise the actual deployment boundary. A present file or DATABASE_URL is
 * not migration authority; a declared missing program is not permission to skip. */
import { expect, it, vi } from 'vitest';
import { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import type { MigrationRequest } from '../../src/services/migration-target.js';

const target = { host: '127.0.0.2', daemonPort: 9700, username: 'fixture' };
const apps = ['api', 'worker'];
const legacy = (app = 'api'): MigrationRequest => ({ service: 'postgres', database: app, app, mode: 'script', source: 'src/database/migrate.ts', release: 'dist/database/migrate.js' });
const config: MigrationRequest = { ...legacy(), mode: 'config', release: 'dist/migrations.js' };
const wave = [{ ...target, host: '127.0.0.3', apps: ['worker'] }, { ...target, apps: ['api'] }];
function fixture(options: { missing?: string; failure?: string; sealed?: boolean; drift?: boolean;
  acknowledgement?: 'validation' | 'absent' | 'stale' | 'early'; failedInstall?: string } = {}) {
  const mutations: string[] = [], preparations: string[] = [], deadlines: number[] = [];
  const service = Object.create(RemoteDeployer.prototype) as any;
  const origin = { releaseId: 'fixture', manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), artifactBytes: 100,
    app: 'api', frameworkCommit: 'c'.repeat(40) };
  let checks = 0;
  Object.assign(service, {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, emitProgress: vi.fn(),
    inspectInstalledBundle: async () => ({ applicationRuntime: { root: '/verified/framework', executable: '/verified/node', commit: 'c'.repeat(40), execution: { mode: 'resident', protocol: 1, ownerId: 'fixture', pid: 42, epoch: 1 } } }),
    deployToNode: vi.fn(async (recipient: typeof target, artifact: { app: string; version: string }) => ({ app: artifact.app, version: artifact.version,
      status: options.failedInstall === artifact.app ? 'failed' : 'success', node: recipient.host + ':9700', unchanged: false,
      ...(options.sealed ? { migrationNode: '/verified/node' } : {}) })),
    sshExec: async (_target: unknown, command: string, timeout: number, stdin: string) => {
      if (command.includes('.omnitron-release.json')) return options.drift && ++checks > 1 ? 'stale' : 'verified';
      if (command.startsWith('test -f')) { preparations.push(command); return options.missing && command.includes(options.missing) ? 'no' : 'yes'; }
      if (command.includes('validated:true')) {
        preparations.push('config validated');
        return options.acknowledgement === 'validation' ? '' : command.match(/validated [a-f0-9-]{36}/)?.[0];
      }
      mutations.push(command);
      deadlines.push(timeout);
      expect(command).not.toContain('private-password');
      expect(JSON.parse(stdin).DATABASE_URL).toContain('private-password');
      if (options.failure && command.includes(options.failure)) throw Error('schema refused');
      if (command.includes('executeMigrationOperation')) {
        const confirmation = command.match(/verified ([a-f0-9-]{36})/)?.[0];
        if (options.acknowledgement === 'absent') return '';
        if (options.acknowledgement === 'stale') return 'verified ' + '0'.repeat(36);
        if (options.acknowledgement === 'early') return confirmation + '\nwork unfinished';
        return confirmation;
      }
      return 'applied';
    },
    registerNodeApps: vi.fn(async () => ({ changed: true })), openGatewayPath: async () => {},
    appsOnline: async () => new Set(apps), signalRemoteDaemon: vi.fn(async () => ({ ok: true, detail: '' })),
    verifyHealth: async () => ({ online: true, detail: '' }),
  });
  const run = (migrations: readonly MigrationRequest[] = [], env?: Record<string, Record<string, string>>,
    targets: (typeof target & { apps?: string[] })[] = [target]) => service.deployToStack(targets,
    apps.map(app => ({ app, version: '1', ...(options.sealed && app === 'api' ? { release: origin } : {}) })), 'project', {
      apps: apps.map(name => ({ name, script: 'dist/main.js' })), stack: 'test', migrations,
      appEnv: env ?? Object.fromEntries(apps.map(app => [app, { DATABASE_URL: `postgres://u:private-password@localhost/${app}` }])),
    });
  return { run, service, preparations, mutations, deadlines };
}

it('does not discover migration files from DATABASE_URL when no owner opted in', async () => {
  const f = fixture();
  expect((await f.run()).every((result: any) => result.status === 'success')).toBe(true);
  expect(f.preparations).toEqual([]); expect(f.mutations).toEqual([]);
});
it('runs only the declared legacy owner and retains full node activation ordering', async () => {
  const f = fixture();
  expect((await f.run([legacy()])).every((result: any) => result.status === 'success')).toBe(true);
  expect(f.mutations).toHaveLength(1); expect(f.mutations[0]).toContain('/api/');
  expect(f.deadlines).toEqual([3_600_000]);
  expect(f.service.registerNodeApps).toHaveBeenCalledOnce();
});
it('prepares every declared member before running any and refuses a missing one', async () => {
  const f = fixture({ missing: '/worker/' });
  expect((await f.run([legacy(), legacy('worker')])).every((result: any) => result.status === 'failed')).toBe(true);
  expect(f.preparations).toHaveLength(2); expect(f.mutations).toEqual([]);
  expect(f.service.registerNodeApps).not.toHaveBeenCalled(); expect(f.service.signalRemoteDaemon).not.toHaveBeenCalled();
});
it('refuses wrong database and missing owners before transferring any artifact', async () => {
  const f = fixture();
  await expect(f.run([legacy()], { api: { DATABASE_URL: 'postgres://u:p@localhost/wrong' } })).rejects.toThrow('targeting api');
  await expect(f.run([legacy('missing')])).rejects.toThrow('no unique application');
  expect(f.service.deployToNode).not.toHaveBeenCalled(); expect(f.mutations).toEqual([]);
});
it('stops after a failed migration and never activates the partially prepared node', async () => {
  const f = fixture({ failure: '/api/' });
  const results = await f.run([{ ...legacy(), migrationTimeoutMs: 2_400_000 }, legacy('worker')]);
  expect(results.every((result: any) => result.status === 'failed' && result.error.includes('postgres/api migration ledger'))).toBe(true);
  expect(f.deadlines).toEqual([2_400_000]);
  expect(f.mutations).toHaveLength(1); expect(f.service.registerNodeApps).not.toHaveBeenCalled();
});
it('requires release authority for explicit configs before transfer', async () => {
  const f = fixture();
  await expect(f.run([{ ...legacy(), mode: 'config', release: 'dist/migrations.js' }])).rejects.toThrow('verified release artifact');
  expect(f.service.deployToNode).not.toHaveBeenCalled();
});
it('rechecks sealed origin immediately before executing a config and refuses drift', async () => {
  const f = fixture({ sealed: true, drift: true });
  expect((await f.run([{ ...legacy(), mode: 'config', release: 'dist/migrations.js' }])).every((result: any) => result.status === 'failed')).toBe(true);
  expect(f.mutations).toEqual([]); expect(f.service.registerNodeApps).not.toHaveBeenCalled();
});
it('uses the public operation for a verified config and never runs an unrequested worker', async () => {
  const f = fixture({ sealed: true });
  expect((await f.run([{ ...legacy(), mode: 'config', release: 'dist/migrations.js' }])).every((result: any) => result.status === 'success')).toBe(true);
  expect(f.mutations).toHaveLength(1); expect(f.mutations[0]).toContain('executeMigrationOperation');
});

it.each(['install', 'validation', 'migration', 'absent', 'stale', 'early'] as const)(
  'keeps every remote reader out of service after an unconfirmed schema (%s)', async failure => {
    const f = fixture({ sealed: true, ...(failure === 'install' ? { failedInstall: 'api' } :
      failure === 'migration' ? { failure: '/api/' } : { acknowledgement: failure }) });
    const results = await f.run([config], undefined, wave);
    expect(f.service.registerNodeApps).not.toHaveBeenCalled();
    expect(f.service.signalRemoteDaemon).not.toHaveBeenCalled();
    expect(results).toHaveLength(2);
    expect(results.find((r: any) => r.app === 'worker')).toMatchObject({ status: 'failed', error: expect.stringMatching(/migration/i) });
    expect(f.mutations).toHaveLength(failure === 'install' || failure === 'validation' ? 0 : 1);
  });

it('requires one confirmed owner before either node admits readers, regardless of input order', async () => {
  const f = fixture({ sealed: true });
  const results = await f.run([config], undefined, wave);
  expect(f.mutations).toHaveLength(1);
  expect(results.find((r: any) => r.app === 'api')).toMatchObject({ status: 'success', migrationsVerified: true });
  expect(f.service.registerNodeApps.mock.calls.map(([node]: [typeof target]) => node.host)).toEqual(['127.0.0.2', '127.0.0.3']);
});

it('does not submit a second registration after losing the owner acknowledgement', async () => {
  const f = fixture({ sealed: true });
  f.service.registerNodeApps.mockRejectedValueOnce(Error('registration unavailable'));
  const results = await f.run([config], undefined, wave);
  expect(f.mutations).toHaveLength(1);
  expect(f.service.registerNodeApps).toHaveBeenCalledOnce();
  expect(f.service.signalRemoteDaemon).not.toHaveBeenCalled();
  expect(results.every((r: any) => r.status === 'failed')).toBe(true);
});

it('retains partial independent delivery when no shared migration is declared', async () => {
  const f = fixture({ failedInstall: 'api' });
  const results = await f.run([], undefined, [...wave].reverse());
  expect(f.mutations).toHaveLength(0);
  expect(results.find((r: any) => r.app === 'worker')).toMatchObject({ status: 'success' });
  expect(f.service.registerNodeApps).toHaveBeenCalledOnce();
});
