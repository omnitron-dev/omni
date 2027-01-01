import { createHash } from 'node:crypto';
import fs from 'node:fs';
import paths from 'node:path';
import promises from 'node:fs/promises';
import { expect, vi } from 'vitest';
import type { ManagedRuntime } from '../../src/daemon/managed-runtime.js';

/** Real installer-rendered files and private receipts. Only kernel,
 * manager, Fleet lease and process inventory observations are simulated. */
export async function userManager(home: string, pathsByRole: { owner: string; backend: string },
  backend: string, snapshots: unknown[]) {
  const registration = await import('../../src/commands/service-registration.js');
  const identity = await import('@omnitron-dev/common/process-identity');
  const { readServiceDefinition } = await import('../../src/commands/service-definition.js');
  const { guardianStopProperties } = await import('../../src/daemon/system-guardian-unit.js');
  const manager = await import('../../src/daemon/user-service-recovery.js');
  const cgroup = await import('../../src/daemon/system-guardian-cgroup.js');
  const compilers = await import('../../src/daemon/system-pair-compiler.js');
  const recovery = await import('../../src/daemon/owner-reconciliation.js');
  const uid = process.getuid!(), root = '/user.slice/user-' + uid + '.slice/user@' + uid + '.service';
  const boot = '993aaa5c-90bd-4826-a9c9-a802ae668429';
  const group = (unit: string) => root + '/app.slice/' + unit;
  const retired = new Set<number>();
  const scenario = { stopped: false, guardianStopped: false, manager: 1, activePid: 0, job: '', busy: false, socket: false,
    fenced: false, foreign: false, substate: '', reloadOnRead: false, ownerPid: 0, guardianPid: 0, backendPid: 0 };
  const serving = () => JSON.parse(fs.readFileSync(paths.join(home, 'runtime/supervision.json'), 'utf8')) as ManagedRuntime;
  function jobs() {
    const managed = serving();
    return (['owner', 'backend'] as const).map(role => {
      const { unit: name } = managed[role];
      const file = pathsByRole[role];
      const body = fs.readFileSync(file, 'utf8');
      return { name, file, body, scope: 'user' as const, definition: readServiceDefinition(body, 'linux', 'user', name, '/') };
    });
  }
  let loaded = jobs();
  const execution = serving().directory;
  const write = (name: string, value: unknown) => fs.writeFileSync(paths.join(execution, name), JSON.stringify(value), { mode: 0o600 });
  await promises.mkdir(execution, { recursive: true, mode: 0o700 });
  function owner(clean: boolean) {
    write('managed-owner.json', { pid: scenario.ownerPid, bootId: boot, clean });
  }
  function start(pid: number, epoch = 1) {
    loaded = jobs();
    const current = { ownerId: 'id-' + pid, epoch, ownerPid: pid, guardianPid: pid + 1, backendPid: pid + 2 };
    Object.assign(scenario, current, { stopped: false, guardianStopped: false });
    const record = { protocol: 1, owner: { id: current.ownerId, pid, startedAt: new Date(0).toISOString() },
      grant: { ownerId: current.ownerId, controllerId: 'worker', epoch } };
    write('controller.json', record);
    owner(false);
    snapshots.push({ protocol: 1, revision: 1, devMode: false, watchEnabled: false, watchedApps: [],
      apps: [], workers: [], status: { phase: 'active', pending: null, inFlight: 0, owner: record.owner, controller: record.grant } });
    return current;
  }
  function stopGuardian() {
    scenario.guardianStopped = true;
    retired.add(scenario.guardianPid);
    retired.add(scenario.backendPid);
  }
  function stop() {
    stopGuardian();
    retired.add(scenario.ownerPid);
    scenario.stopped = true;
    owner(true);
  }
  function startOwner(pid: number, epoch: number) {
    scenario.ownerPid = pid;
    scenario.stopped = false;
    owner(false);
    const id = 'id-' + pid;
    const record = { protocol: 1, owner: { id, pid, startedAt: new Date(0).toISOString() },
      grant: { ownerId: id, controllerId: 'unclaimed', epoch } };
    write('controller.json', record);
    write('owner.sock', {});
    const inventory = { apps: [], workers: [] };
    const snapshot = { protocol: 1, ownerBuild: { dirty: false, commit: serving().owner.artifact.slice(0, 40) },
      devMode: false, watchEnabled: false, watchedApps: [], ...inventory,
      inventoryDigest: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
      status: { phase: 'active', pending: null, inFlight: 0, owner: record.owner, controller: record.grant } };
    snapshots.push({ ...snapshot, revision: 1 }, { ...snapshot, revision: 2 });
  }

  vi.spyOn(registration, 'serviceInventory').mockImplementation(() => ({ owned: { scope: 'user', managed: serving(), jobs: jobs() }, foreign: [] }));
  vi.spyOn(manager, 'readUserManager').mockImplementation(async () => ({ uid, root, pid: 100, lifetime: boot + ':1', membership: '0::' + root + '/init.scope' }));
  vi.spyOn(registration, 'systemctl').mockImplementation((scope, args) => {
    expect(scope).toBe('user');
    expect(args.slice(0, 2)).toEqual(['show', '--all']);
    const item = (scenario.reloadOnRead ? jobs() : loaded).find(job => job.name === args[2])!;
    const owner = item.definition.role === 'owner';
    const inactive = scenario.stopped || !owner && scenario.guardianStopped;
    const stale = fs.readFileSync(item.file, 'utf8') !== item.body;
    const { argv, workdir } = item.definition;
    const facts = { ...Object.fromEntries(guardianStopProperties.map(key => [key, ''])),
      Id: item.name, FragmentPath: item.file, Slice: 'app.slice', NeedDaemonReload: stale ? 'yes' : 'no',
      LoadState: 'loaded', ActiveState: inactive ? 'inactive' : 'active', Job: scenario.job,
      SubState: scenario.substate || (inactive ? 'dead' : 'running'), ControlGroup: inactive ? '' : group(item.name),
      MainPID: inactive ? 0 : owner ? scenario.ownerPid : scenario.guardianPid,
      Delegate: 'no', KillMode: 'control-group', WorkingDirectory: workdir, SendSIGKILL: owner ? 'no' : 'yes',
      Restart: owner ? 'no' : 'on-failure', ExecStart: '{ path=' + argv[0] + ' ; argv[]=' + argv.join(' ') + ' ; }' };
    return Object.entries(facts).map(([key, value]) => key + '=' + value).join('\n');
  });
  vi.spyOn(identity, 'readProcessLifetime').mockImplementation(pid =>
    pid === 100 ? { state: 'alive', identity: boot + ':' + scenario.manager } :
      (scenario.stopped || retired.has(pid)) && pid !== scenario.activePid ? { state: 'dead' } : { state: 'alive', identity: boot + ':' + pid });
  vi.spyOn(identity, 'readHostBootIdentity').mockReturnValue(boot);
  vi.spyOn(compilers, 'observePairCompilers').mockResolvedValue(undefined);
  vi.spyOn(cgroup, 'guardianGroupIdentity').mockImplementation((path, pids) => {
    if (scenario.busy) throw Error('unexpected child');
    return JSON.stringify([path, pids]);
  });
  vi.spyOn(cgroup, 'verifyStoppedServiceGroup').mockImplementation((unit, fence, facts) => {
    expect(fence?.group).toBe(group(unit));
    if (scenario.foreign || facts['MainPID'] !== '0') throw Error('occupied group');
  });
  vi.spyOn(recovery, 'withOwnerBootFence').mockImplementation(async (_config, action) => {
    expect(scenario.fenced).toBe(false);
    scenario.fenced = true;
    try { return await action(); } finally { scenario.fenced = false; }
  });
  const binary = paths.join(home, 'runtime/releases', backend);
  function args(pid: number) {
    if (pid === scenario.backendPid) return [binary + '/node', binary + '/packages/0/dist/daemon/daemon-entry.js'];
    return loaded[pid === scenario.ownerPid ? 0 : 1]!.definition.argv;
  }
  const read = fs.readFileSync.bind(fs), stat = fs.statSync.bind(fs), real = fs.realpathSync.bind(fs);
  const asyncRead = promises.readFile.bind(promises);
  vi.spyOn(promises, 'readFile').mockImplementation(((file: string, ...params: []) => file === '/proc/net/unix'
    ? Promise.resolve(scenario.socket ? 'socket ' + execution + '/owner.sock' : '') : asyncRead(file, ...params)) as typeof promises.readFile);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...params: []) => {
    const match = String(file).match(/^\/proc\/(\d+)\/(.+)$/);
    if (!match) return read(file, ...params);
    const pid = Number(match[1]);
    if (pid === 100) return '0::' + root + '/init.scope';
    if (match[2] === 'cmdline') return args(pid).join('\0') + '\0';
    if (match[2] === 'status') return 'PPid: ' + scenario.guardianPid;
    if (match[2] === 'cgroup') return '0::' + group(loaded[pid === scenario.ownerPid ? 0 : 1]!.name);
    throw Error('unexpected proc query');
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, 'statSync').mockImplementation(((file: string, ...params: []) =>
    String(file).startsWith('/proc/') || String(file).endsWith('/node') ?
      stat(pathsByRole.owner, ...params) : stat(file, ...params)) as typeof fs.statSync);
  vi.spyOn(fs, 'realpathSync').mockImplementation(((file: string, ...params: []) => {
    const match = String(file).match(/^\/proc\/(\d+)\/exe$/);
    return match ? args(Number(match[1]))[0] : real(file, ...params);
  }) as typeof fs.realpathSync);
  return { scenario, start, stop, owner, write, boot, stopGuardian, startOwner, reload() { loaded = jobs(); } };
}
