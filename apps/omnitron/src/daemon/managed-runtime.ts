import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OMNITRON_HOME } from '../config/defaults.js';
import { readPrivateRecord } from './execution-journal.js';
import type { ServiceScope } from '../shared/dto/runtime-update.js';
import { checkGuardianStopEffects, guardianStopProperties } from './system-guardian-unit.js';
import { checkGuardianStopFence, guardianControlGroup, prepareGuardianFence, verifyStoppedServiceGroup, type GuardianStopFence } from './system-guardian-cgroup.js';
import { readHostBootIdentity, isStableHostBootIdentity, provesDifferentHostBoot } from '@omnitron-dev/common/process-identity';

export interface ManagedRuntime {
  protocol: 1;
  instanceHome: string;
  directory: string;
  scope: ServiceScope;
  cwd: string;
  environment: Record<string, string>;
  owner: { label: string; unit: string; artifact: string };
  backend: { label: string; unit: string; artifact: string };
}

export const managedRuntimeFile = (instanceHome = OMNITRON_HOME) => path.join(instanceHome, 'runtime', 'supervision.json');
export const managedSupervisorSocket = (config: ManagedRuntime) => path.join(config.directory, 'supervisor.sock');

/** The same record schema is used by inactive service plans and active supervision. */
export function assertManagedRuntime(value: unknown, instanceHome = OMNITRON_HOME): asserts value is ManagedRuntime {
  if (typeof instanceHome !== 'string' || !path.isAbsolute(instanceHome)) throw new Error('An absolute instance home is required');
  const config = value as ManagedRuntime;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      config.protocol !== 1 || typeof config.instanceHome !== 'string' || config.instanceHome.includes('\0') || path.resolve(config.instanceHome) !== path.resolve(instanceHome) ||
      typeof config.directory !== 'string' || config.directory.includes('\0') || !path.isAbsolute(config.directory) ||
      typeof config.cwd !== 'string' || config.cwd.includes('\0') || !path.isAbsolute(config.cwd) ||
      !['user', 'system'].includes(config.scope) || !config.environment || typeof config.environment !== 'object' || Array.isArray(config.environment) ||
      config.environment['OMNITRON_HOME'] !== config.instanceHome ||
      Object.entries(config.environment).some(([key, entry]) => !key || key.includes('\0') || key.includes('=') || typeof entry !== 'string' || entry.includes('\0')) ||
      [config.owner, config.backend].some(job => !job || typeof job !== 'object' || Array.isArray(job) ||
        typeof job.artifact !== 'string' || !/^[a-f0-9]{64}$/.test(job.artifact) ||
        typeof job.label !== 'string' || !/^dev\.omnitron\.[a-z0-9.-]+$/.test(job.label) ||
        typeof job.unit !== 'string' || !/^omnitron-[a-z0-9-]+\.service$/.test(job.unit)) ||
      config.owner.label === config.backend.label || config.owner.unit === config.backend.unit ||
      Buffer.byteLength(managedSupervisorSocket(config)) > 100) {
    throw new Error('Invalid independent supervision configuration');
  }
}

/** Only a missing file denotes absence; a malformed existing record never does. */
export async function readManagedRuntimeRecord(file: string, instanceHome = OMNITRON_HOME): Promise<ManagedRuntime | null> {
  if (typeof instanceHome !== 'string' || !path.isAbsolute(instanceHome)) throw new Error('An absolute instance home is required');
  const saved = await fs.lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!saved) return null;
  const config = await readPrivateRecord<unknown>(file);
  assertManagedRuntime(config, instanceHome);
  return config;
}

export async function readManagedRuntime(instanceHome = OMNITRON_HOME): Promise<ManagedRuntime | null> {
  const config = await readManagedRuntimeRecord(managedRuntimeFile(instanceHome), instanceHome);
  if (!config) return null;
  const directory = await fs.lstat(config.directory);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())) throw new Error('Supervision sockets require a private directory owned by the instance user');
  return config;
}

async function native(command: string, args: string[]): Promise<string> {
  return (await promisify(execFile)(command, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 })).stdout;
}

export async function managedJobPid(config: ManagedRuntime, job: 'owner' | 'backend'): Promise<number> {
  const target = config[job];
  let value: string | undefined;
  if (process.platform === 'darwin') {
    const domain = config.scope === 'system' ? 'system' : `gui/${process.getuid!()}`;
    value = (await native('/bin/launchctl', ['print', `${domain}/${target.label}`])).match(/^\s*pid = (\d+)\s*$/m)?.[1];
  } else if (process.platform === 'linux') {
    value = (await native('systemctl', [...(config.scope === 'user' ? ['--user'] : []), 'show', target.unit, '--property=MainPID', '--value'])).trim();
  } else throw new Error('Independent supervision requires launchd or systemd');
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`The ${job} OS service has no live main process`);
  return pid;
}

/** Native supervisor evidence, not a trusted environment flag. */
export async function verifyManagedIsolation(config: ManagedRuntime, ownerPid: number, guardianPid: number, backendPid?: number): Promise<void> {
  const [owner, backend] = await Promise.all([managedJobPid(config, 'owner'), managedJobPid(config, 'backend')]);
  if (owner !== ownerPid || backend !== guardianPid || owner === backend) throw new Error('OS service ownership disagrees with the resident process identities');
  if (process.platform === 'linux') {
    const group = (pid: number) => fs.readFile(`/proc/${pid}/cgroup`, 'utf8');
    const [ownerGroup, guardianGroup, childGroup] = await Promise.all([group(owner), group(backend), backendPid ? group(backendPid) : Promise.resolve(null)]);
    if (ownerGroup === guardianGroup || !ownerGroup.includes(`/${config.owner.unit}`) || !guardianGroup.includes(`/${config.backend.unit}`) ||
        (childGroup !== null && childGroup !== guardianGroup)) throw new Error('Owner and backend must occupy their separate configured systemd cgroups');
  }
  if (backendPid === process.pid && process.ppid !== guardianPid) throw new Error('The backend was not launched by its OS-supervised guardian');
}

export async function managedSystemdProperties(config: Pick<ManagedRuntime, 'scope'>, unit: string, properties: readonly string[]): Promise<Record<string, string>> {
  const output = await native('systemctl', [...(config.scope === 'user' ? ['--user'] : []), 'show', '--all', unit,
    '--property=' + properties.join(',')]);
  return Object.fromEntries(output.trim().split('\n').map(line => {
    const delimiter = line.indexOf('=');
    if (delimiter < 1) throw Error('Systemd returned a malformed unit property');
    return [line.slice(0, delimiter), line.slice(delimiter + 1)];
  }));
}

/** Inspect the OS kill scope only for an operation that will stop the Linux guardian. */
export async function managedGuardianStopFence(
  config: ManagedRuntime, guardianPid: number, backendPid: number, expected?: GuardianStopFence, retired = false,
): Promise<GuardianStopFence> {
  const properties = [...guardianStopProperties, 'Id', 'MainPID', 'ControlGroup', 'Delegate', 'ActiveState'];
  const inspect = async () => {
    const facts = await managedSystemdProperties(config, config.backend.unit, properties);
    checkGuardianStopEffects(facts, true);
    return checkGuardianStopFence(guardianControlGroup(config.backend.unit, guardianPid, facts), guardianPid, backendPid, expected, retired);
  };
  // A saved plan (including --check), drain, retirement and stop must use the current scope immediately.
  return expected || retired ? inspect() : prepareGuardianFence(guardianPid, backendPid, inspect);
}

export async function assertGuardianStopped(config: ManagedRuntime, fence?: GuardianStopFence): Promise<void> {
  const facts = await managedSystemdProperties(config, config.backend.unit, ['Id', 'LoadState', 'ActiveState', 'MainPID', 'ControlGroup']);
  verifyStoppedServiceGroup(config.backend.unit, fence, facts);
}

export async function hostBootIdentity(): Promise<string> {
  return readHostBootIdentity();
}

export class OwnerReconciliationRequiredError extends Error {}

export function assertCleanOwnerBoot(previous: unknown, bootId: string): void {
  if (!isStableHostBootIdentity(bootId)) throw new Error('Cannot verify the current host boot identity');
  if (previous === null) return;
  const receipt = previous as { bootId?: unknown; clean?: unknown; pid?: unknown };
  if (typeof receipt !== 'object' || !receipt || typeof receipt.bootId !== 'string' || !receipt.bootId ||
      typeof receipt.clean !== 'boolean' || !Number.isSafeInteger(receipt.pid) || Number(receipt.pid) < 1) {
    throw new Error('Invalid owner shutdown receipt; reconcile ownership before starting another owner');
  }
  if (!receipt.clean && !provesDifferentHostBoot(receipt.bootId, bootId)) {
    throw new OwnerReconciliationRequiredError('The previous owner did not shut down cleanly and a different host boot is not proven. Reconcile its application processes before starting another owner; no processes were adopted or killed.');
  }
}
