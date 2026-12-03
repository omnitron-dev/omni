import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { managedSystemdProperties, type ManagedRuntime } from '../../src/daemon/managed-runtime.js';
import type { SupervisorTransition } from '../../src/daemon/supervisor-transition.js';
import { readColdUserServices } from '../../src/daemon/user-service-recovery.js';

vi.mock('../../src/daemon/managed-runtime.js', async original => ({
  ...await original<typeof import('../../src/daemon/managed-runtime.js')>(), managedSystemdProperties: vi.fn(),
}));
vi.mock('@omnitron-dev/common/process-identity', async original => ({
  ...await original<typeof import('@omnitron-dev/common/process-identity')>(), readProcessLifetime: vi.fn(),
}));
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const uid = process.getuid!(), manager = 'user@' + uid + '.service';
const root = '/user.slice/user-' + uid + '.slice/' + manager;
const slice = 'app-operations.slice', parent = root + '/app.slice/' + slice;
const boot = '993aaa5c-90bd-4826-a9c9-a802ae668429';
type Facts = Record<string, string>;
let directory: string, config: ManagedRuntime, facts: Record<string, Facts>, plan: Parameters<typeof readColdUserServices>[1];
beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-user-unit-')));
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  config = { protocol: 1, scope: 'user', instanceHome: directory, directory, cwd: directory, environment: { OMNITRON_HOME: directory },
    owner: { unit: 'omnitron-owner.service', artifact: 'a'.repeat(64), label: 'dev.omnitron.owner' },
    backend: { unit: 'omnitron-daemon.service', artifact: 'b'.repeat(64), label: 'dev.omnitron.daemon' } };
  facts = {
    [manager]: { Id: manager, LoadState: 'loaded', ActiveState: 'active', ControlGroup: root, MainPID: '100' },
    [slice]: { Id: slice, LoadState: 'loaded', ActiveState: 'active', ControlGroup: parent },
  };
  const memberships: Record<string, string> = { '/proc/100/cgroup': root + '/init.scope' };
  for (const [role, pid] of [['owner', 101], ['backend', 102]] as const) {
    const { unit, artifact } = config[role];
    const file = path.join(directory, unit), runtime = path.join(directory, 'runtime/releases', artifact);
    await fs.writeFile(file, role, { mode: 0o600 });
    facts[unit] = { Id: unit, LoadState: 'loaded', ActiveState: 'active', MainPID: String(pid), ControlGroup: parent + '/' + unit,
      FragmentPath: file, Slice: slice, Job: '', NeedDaemonReload: 'no', Delegate: 'no', DropInPaths: '',
      ExecStart: '{ path=' + runtime + '/node ; argv[]=' + runtime + '/node ' + runtime + '/packages/0/dist/daemon/managed-entry.js ' + role + ' ; }' };
    memberships['/proc/' + pid + '/cgroup'] = parent + '/' + unit;
  }
  plan = { unit: { file: path.join(directory, config.backend.unit), before: 'old', after: 'backend' },
    linuxStop: { group: parent + '/' + config.backend.unit, directoryId: '', guardianProcess: '', backendProcess: '' },
    recovery: { owner: { pid: 101 }, ownerLifetime: boot + ':101' } as NonNullable<SupervisorTransition['recovery']> };
  const realRead = fs.readFile.bind(fs), realStat = fs.stat.bind(fs);
  vi.spyOn(fs, 'readFile').mockImplementation(((file: string, ...args: []) =>
    file.startsWith('/proc/') ? Promise.resolve('0::' + memberships[file] + '\n') : realRead(file, ...args)) as typeof fs.readFile);
  vi.spyOn(fs, 'stat').mockImplementation(((file: string) => realStat(file === '/proc/100' ? directory : file)) as typeof fs.stat);
  vi.spyOn(fs, 'statfs').mockResolvedValue({ type: 0x63677270 } as Awaited<ReturnType<typeof fs.statfs>>);
  vi.mocked(readProcessLifetime).mockImplementation(pid => ({ state: 'alive', identity: boot + ':' + pid }));
  vi.mocked(managedSystemdProperties).mockImplementation(async (domain, name) => {
    expect(domain.scope).toBe(name === manager ? 'system' : 'user');
    return { ...facts[name] };
  });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

it('binds both loaded user services before the pause and recognizes the same domain after systemd removes their groups', async () => {
  const before = await readColdUserServices(config, plan);
  expect(before?.services.map(s => s.group)).toEqual([parent + '/' + config.owner.unit, plan.linuxStop!.group]);
  for (const role of ['owner', 'backend'] as const) Object.assign(facts[config[role].unit]!, { MainPID: '0', ActiveState: 'inactive', ControlGroup: '' });
  Object.assign(facts[slice]!, { ActiveState: 'inactive', ControlGroup: '' });
  expect((await readColdUserServices(config, plan))?.binding).toBe(before?.binding);
  await fs.writeFile(path.join(directory, config.owner.unit), 'different definition');
  expect((await readColdUserServices(config, plan))?.binding).not.toBe(before?.binding);
});

it.each([
  ['manager', 'ControlGroup', root + '/foreign'],
  ['owner', 'MainPID', '111'], ['owner', 'ControlGroup', '/system.slice/omnitron-owner.service'],
  ['owner', 'FragmentPath', '/other/omnitron-owner.service'], ['owner', 'Delegate', 'yes'],
  ['backend', 'Job', '/pending'], ['backend', 'NeedDaemonReload', 'yes'], ['backend', 'DropInPaths', '/extra.conf'],
  ['slice', 'ControlGroup', '/moved/app.slice'],
])('refuses changed %s %s before the stop', async (role, property, value) => {
  const unit = role === 'manager' ? manager : role === 'slice' ? slice : config[role as 'owner' | 'backend'].unit;
  facts[unit]![property] = value;
  await expect(readColdUserServices(config, plan)).rejects.toThrow();
});

it('refuses unreviewed scope and a service definition writable by another account', async () => {
  const foreign = { ...plan, linuxStop: { ...plan.linuxStop!, group: '/foreign/' + config.backend.unit } };
  await expect(readColdUserServices(config, foreign)).rejects.toThrow('native cgroup changed');
  await fs.chmod(path.join(directory, config.owner.unit), 0o666);
  await expect(readColdUserServices(config, plan)).rejects.toThrow('writable');
});
