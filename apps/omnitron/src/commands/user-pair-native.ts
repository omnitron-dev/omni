import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readHostBootIdentity, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { OMNITRON_HOME } from '../config/defaults.js';
import { ExecutionJournal } from '../daemon/execution-journal.js';
import { checkGuardianStopEffects, guardianStopProperties } from '../daemon/system-guardian-unit.js';
import { verifyStoppedServiceGroup } from '../daemon/system-guardian-cgroup.js';
import { readUserManager, userSliceGroup, type ColdUserServices } from '../daemon/user-service-recovery.js';
import { readServiceDefinition } from './service-definition.js';
import { readOwnedServiceBytes } from './service-record.js';
import { serviceInventory, systemctl } from './service-registration.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';

export interface UserPairGeneration {
  ownerId: string;
  epoch: number;
  ownerPid: number;
  guardianPid: number;
  backendPid: number;
}

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const fields = ['Id', 'FragmentPath', 'MainPID', 'ControlGroup', 'Slice', 'Job', 'ActiveState', 'SubState',
  'Delegate', 'ExecStart', 'WorkingDirectory', 'Restart', 'SendSIGKILL', ...guardianStopProperties];

function properties(unit: string) {
  const facts: Record<string, string> = Object.create(null);
  const output = systemctl('user', ['show', '--all', unit, '--property=' + fields.join(',')]);
  for (const line of output.trimEnd().split('\n')) {
    const i = line.indexOf('='), key = line.slice(0, i);
    if (i < 1 || !fields.includes(key) || Object.hasOwn(facts, key)) throw Error('Invalid user service properties');
    facts[key] = line.slice(i + 1);
  }
  return facts;
}

function alive(pid: number) {
  const life = readProcessLifetime(pid);
  if (life.state !== 'alive') throw Error('Unknown user service lifetime');
  return life.identity;
}

function directory(file: string, uid: number) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync(file) !== file || stat.uid !== BigInt(uid) || (stat.mode & 0o077n))
    throw Error('Expected a physical private instance directory');
  return [file, String(stat.dev), String(stat.ino)];
}

/** Load the actual registration while both services are running. The two group
 * names survive a stop even if systemd removes the empty directories. */
export async function captureUserPair(generation: UserPairGeneration, resident: string, backend: string) {
  const { ownerId, ownerPid, guardianPid, backendPid } = generation;
  const pids = [ownerPid, guardianPid, backendPid];
  if (process.platform !== 'linux' || !process.getuid?.() || process.getuid() !== process.geteuid?.() ||
      !process.getgid?.() || process.getgid() !== process.getegid?.() ||
      !ownerId || !pids.every(pid => Number.isSafeInteger(pid) && pid > 1) || new Set(pids).size !== 3)
    throw Error('Expected a dedicated Linux user and three distinct live roles');
  const domain = await readUserManager();
  const { uid } = domain;
  const boot = readHostBootIdentity();
  const { owned } = serviceInventory();
  const config = owned?.managed;
  if (!owned || owned.scope !== 'user' || config?.scope !== 'user' || owned.jobs.length !== 2 ||
      config.instanceHome !== OMNITRON_HOME || config.owner.artifact !== resident || config.backend.artifact !== resident ||
      config.owner.unit !== OWNER_SYSTEMD_UNIT || config.backend.unit !== SYSTEMD_UNIT)
    throw Error('Unconfirmed resident user registration');
  const paths = () => [directory(OMNITRON_HOME, uid), directory(config.directory, uid)];
  const roots = paths();
  const executionFile = (name: string) => path.join(config.directory, name);
  const record = await new ExecutionJournal(executionFile('controller.json')).read();
  if (!record || record.owner.pid !== ownerPid || record.owner.id !== ownerId ||
      record.grant.epoch !== generation.epoch || record.grant.controllerId === 'unclaimed')
    throw Error('Different resident execution generation');
  const read = (name: string): unknown => JSON.parse(readOwnedServiceBytes(executionFile(name), uid, 64 * 1024, true).toString('utf8'));
  const lifetimes = pids.map(alive);
  const units = owned.jobs.map(({ name, file, definition, body }, i) => {
    const role = i ? 'backend' : 'owner';
    if (definition?.role !== role || name !== config[role].unit || !body)
      throw Error('Invalid native service role');
    const slice = properties(name)['Slice'] ?? '';
    return { unit: name, file, role, slice, group: path.join(userSliceGroup(domain.root, slice), name),
      expected: hash(body), argv: definition.argv, cwd: definition.workdir };
  });
  const manager = hash(JSON.stringify(['linux-user-manager-v1', boot, domain, roots,
    units.map(s => [s.unit, s.file, s.group])]));
  const observeProcess = (pid: number, group: string, argv: readonly string[]) => {
    const proc = '/proc/' + pid;
    const binary = fs.statSync(argv[0]!, { bigint: true });
    const running = fs.statSync(proc + '/exe', { bigint: true });
    if (!binary.isFile() || binary.ino !== running.ino || binary.dev !== running.dev ||
        fs.statSync(proc).uid !== uid || fs.realpathSync(proc + '/exe') !== argv[0] ||
        fs.readFileSync(proc + '/cmdline', 'utf8') !== argv.join('\0') + '\0' ||
        fs.readFileSync(proc + '/cgroup', 'utf8').trim() !== '0::' + group)
      throw Error('User service process or sealed runtime changed');
  };

  function inspect(state: boolean | 'guardian-stopped', launch?: { approved: ColdUserServices; count: 0 | 1 | 2 }): ColdUserServices {
    const services = units.map(({ unit, group, file, slice, argv, cwd, role, expected }, i) => {
      const stopped = launch ? i >= launch.count : state === true || state === 'guardian-stopped' && i === 1;
      const facts = properties(unit);
      const bytes = readOwnedServiceBytes(file, uid, 128 * 1024);
      const sha256 = hash(bytes);
      const changed = sha256 !== expected;
      // systemd may unload an inactive unit and load the new fragment on
      // the next show. Allow exactly the old loaded image until reload or
      // the canonical new image on disk. userPairUnits checks both hashes.
      const stale = facts['NeedDaemonReload'] === 'yes';
      if (launch && (!changed || launch.approved.binding !== manager || launch.approved.services[i]?.sha256 !== sha256))
        throw Error('Published user unit differs from its approved image');
      checkGuardianStopEffects(facts, !!launch || !stopped || !changed);
      const current = changed && (stopped || launch) && !stale ? readServiceDefinition(bytes.toString('utf8'), 'linux', 'user', unit, '/') : undefined;
      const loaded = current?.argv ?? argv;
      if (facts['Id'] !== unit || facts['Slice'] !== slice || facts['FragmentPath'] !== file ||
          facts['Delegate'] !== 'no' || facts['Job'] !== '' || facts['WorkingDirectory'] !== (current?.workdir ?? cwd) ||
          facts['Restart'] !== (role === 'owner' ? 'no' : 'on-failure') ||
          facts['SendSIGKILL'] !== (role === 'owner' ? 'no' : 'yes') ||
          !facts['ExecStart']?.startsWith('{ path=' + loaded[0] + ' ; argv[]=' + loaded.join(' ') + ' ;') ||
          facts['ExecStart'].includes('} {') || (!stale && facts['NeedDaemonReload'] !== 'no') || (changed && !stopped && !launch))
        throw Error('Loaded user service changed before publication completed');
      if (stopped) {
        if (facts['SubState'] !== 'dead') throw Error('A native user unit is still active');
        verifyStoppedServiceGroup(unit, { group }, facts);
      } else {
        const pid = launch ? Number(facts['MainPID']) : pids[i]!;
        if (!Number.isSafeInteger(pid) || pid <= 1 || (launch && pids.includes(pid)) ||
            facts['MainPID'] !== String(pid) || facts['ActiveState'] !== 'active' ||
            facts['SubState'] !== 'running' || facts['ControlGroup'] !== group) throw Error('Unexpected active user service');
        observeProcess(pid, group, loaded);
      }
      return { unit, group, file, facts, sha256 };
    });
    if (!state && !launch) {
      const release = path.join(OMNITRON_HOME, 'runtime/releases', backend);
      observeProcess(backendPid, units[1]!.group, [path.join(release, 'node'), path.join(release, 'packages/0/dist/daemon/daemon-entry.js')]);
      if (Number(fs.readFileSync('/proc/' + backendPid + '/status', 'utf8').match(/^PPid:\s+(\d+)$/m)?.[1]) !== guardianPid)
        throw Error('The selected backend does not belong to this guardian');
    }
    if ((!launch?.count && (!isDeepStrictEqual(read('controller.json'), record) ||
        !isDeepStrictEqual(read('managed-owner.json'), { bootId: boot, pid: ownerPid, clean: state === true }))) ||
        !isDeepStrictEqual(paths(), roots) || readHostBootIdentity() !== boot || alive(domain.pid) !== domain.lifetime ||
        fs.readFileSync('/proc/' + domain.pid + '/cgroup', 'utf8').trim() !== domain.membership ||
        pids.some((pid, i) => state === true || state === 'guardian-stopped' && i !== 0
          ? readProcessLifetime(pid).state !== 'dead' : alive(pid) !== lifetimes[i]))
      throw Error('Owner shutdown, controller grant, manager or process identity changed');
    return { binding: manager, services };
  }
  return { inspect, config, record, ownerLifetime: lifetimes[0]! };
}
