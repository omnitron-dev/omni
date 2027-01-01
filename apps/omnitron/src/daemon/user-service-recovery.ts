import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareProcessLifetimes, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { managedSystemdProperties, type ManagedRuntime } from './managed-runtime.js';
import { readManagedOwnerServiceFile } from './managed-owner-build.js';
import { verifyStoppedServiceGroup } from './system-guardian-cgroup.js';
import type { SupervisorTransition } from './supervisor-transition.js';

type Properties = Record<string, string>;
type Service = { unit: string; group: string; file: string; sha256: string; facts: Properties };
export interface ColdUserServices { binding: string; services: Service[] }

const serviceProperties = ['Id', 'LoadState', 'ActiveState', 'MainPID', 'ControlGroup', 'Slice',
  'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'Delegate', 'Job', 'ExecStart'];

/** Slice names encode their parent slices. The root slice denotes the manager itself. */
export function userSliceGroup(root: string, slice: string): string {
  if (slice === '-.slice') return root;
  if (!/^(?:[a-zA-Z0-9_:.]|\\x[0-9a-fA-F]{2})+(?:-(?:[a-zA-Z0-9_:.]|\\x[0-9a-fA-F]{2})+)*\.slice$/.test(slice))
    throw Error('Cannot identify the registered user service slice');
  const parts = slice.slice(0, -6).split('-');
  return path.join(root, ...parts.map((_, i) => parts.slice(0, i + 1).join('-') + '.slice'));
}

/** Resolve the account manager through the system manager and the kernel, never a user-supplied group. */
export async function readUserManager() {
  if (process.platform !== 'linux') throw Error('Expected a native Linux user manager');
  const uid = process.getuid!();
  const managerUnit = 'user@' + uid + '.service';
  const manager = await managedSystemdProperties({ scope: 'system' }, managerUnit, ['Id', 'LoadState', 'ActiveState', 'MainPID', 'ControlGroup']);
  const root = manager['ControlGroup'];
  const pid = Number(manager['MainPID']);
  if (uid !== process.geteuid!() || manager['Id'] !== managerUnit ||
      manager['LoadState'] !== 'loaded' || manager['ActiveState'] !== 'active' || !Number.isSafeInteger(pid) || pid <= 0 ||
      !root || !path.isAbsolute(root) || path.normalize(root) !== root || path.basename(root) !== managerUnit)
    throw Error('Cannot identify the systemd user manager for this recovery');
  const lifetime = readProcessLifetime(pid);
  const managerProcess = '/proc/' + pid;
  const membership = (await fs.readFile(managerProcess + '/cgroup', 'utf8')).trim();
  if (lifetime.state !== 'alive' || (await fs.stat(managerProcess)).uid !== uid ||
      !(membership === '0::' + root || membership.startsWith('0::' + root + '/')) ||
      (await fs.statfs('/sys/fs/cgroup')).type !== 0x63677270)
    throw Error('Cannot bind the user manager to this account and unified cgroup hierarchy');

  return { uid, root, pid, lifetime: lifetime.identity, membership };
}

/** systemd removes an empty unit cgroup. Its expected name must be established independently of MainPID. */
export async function readColdUserServices(config: ManagedRuntime, plan: Pick<SupervisorTransition, 'linuxStop' | 'unit' | 'recovery'>): Promise<ColdUserServices | undefined> {
  if (process.platform !== 'linux' || config.scope !== 'user') return undefined;
  if (!plan.linuxStop) throw Error('Cannot identify the systemd user manager for this recovery');
  const { uid, root, lifetime } = await readUserManager();
  const services = await Promise.all((['owner', 'backend'] as const).map(async role => {
    const { unit, artifact } = config[role];
    const facts = await managedSystemdProperties(config, unit, serviceProperties);
    const slice = facts['Slice'] ?? '';
    const parentGroup = userSliceGroup(root, slice);
    const group = path.join(parentGroup, unit);
    const file = path.join(path.dirname(plan.unit.file), unit);
    const mainPid = Number(facts['MainPID']);
    const runtime = path.join(config.instanceHome, 'runtime/releases', artifact);
    const executable = path.join(runtime, 'node');
    const argv = [executable, path.join(runtime, 'packages/0/dist/daemon/managed-entry.js'), role].join(' ');
    if (facts['Id'] !== unit || facts['LoadState'] !== 'loaded' || facts['Job'] !== '' ||
        facts['NeedDaemonReload'] !== 'no' || facts['Delegate'] !== 'no' || facts['DropInPaths'] !== '' ||
        facts['FragmentPath'] !== file || !facts['ExecStart']?.includes('path=' + executable + ' ; argv[]=' + argv + ' ;') ||
        !/^(?:0|[1-9]\d*)$/.test(facts['MainPID'] ?? '') || !Number.isSafeInteger(mainPid) ||
        !(mainPid ? facts['ActiveState'] === 'active' && facts['ControlGroup'] === group :
          facts['ActiveState'] === 'inactive' && (facts['ControlGroup'] === '' || facts['ControlGroup'] === group)) ||
        (role === 'backend' && (file !== plan.unit.file || group !== plan.linuxStop!.group)))
      throw Error('The registered user service or its native cgroup changed: ' + unit);
    const sliceFacts = await managedSystemdProperties(config, slice, ['Id', 'ControlGroup', 'LoadState', 'ActiveState']);
    if (sliceFacts['Id'] !== slice || sliceFacts['LoadState'] !== 'loaded' ||
        !(sliceFacts['ControlGroup'] === parentGroup || (!mainPid && sliceFacts['ActiveState'] === 'inactive' && sliceFacts['ControlGroup'] === '')))
      throw Error('The user service slice does not match the manager cgroup: ' + slice);
    if (mainPid && (await fs.readFile('/proc/' + mainPid + '/cgroup', 'utf8')).trim() !== '0::' + group)
      throw Error('The service process is outside its registered user cgroup: ' + unit);
    if (mainPid && role === 'owner') {
      const owner = readProcessLifetime(mainPid);
      if (mainPid !== plan.recovery?.owner.pid || owner.state !== 'alive' ||
          compareProcessLifetimes(plan.recovery.ownerLifetime, owner.identity) !== 'same')
        throw Error('The live owner differs from the reviewed process');
    }
    const stat = await readManagedOwnerServiceFile(file, 'user');
    const directory = await fs.stat(path.dirname(file));
    if (stat.size > 128 * 1024 || directory.uid !== uid || (directory.mode & 0o022))
      throw Error('Untrusted managed user service definition: ' + unit);
    const contents = await fs.readFile(file);
    if (role === 'backend' && !contents.equals(Buffer.from(plan.unit.after)))
      throw Error('The guardian definition differs from its reviewed transition');
    return { unit, group, file, sha256: createHash('sha256').update(contents).digest('hex'), facts };
  }));
  const binding = createHash('sha256').update(JSON.stringify([uid, root, lifetime,
    services.map(({ unit, group, file, sha256 }) => [unit, group, file, sha256])])).digest('hex');
  return { binding, services };
}

export function verifyColdUserServicesStopped(scope: ColdUserServices): void {
  for (const { unit, group, facts } of scope.services) verifyStoppedServiceGroup(unit, { group }, facts);
}
