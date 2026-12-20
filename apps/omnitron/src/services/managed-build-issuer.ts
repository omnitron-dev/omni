import { createHash } from 'node:crypto';
import { posix as path } from 'node:path';
import type { Command } from '@xec-sh/core';
import { deploymentBuildArgs } from './deployment-build-pipeline.js';
import { assertControlledDaemonPort, assertResidentApplicationRuntime, type InstalledBundle } from './host-upgrade.js';
import { managedApplicationCommand } from './managed-rollout.js';

const artifact = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** The Git revision being built is independent of both the serving CLI and the resident owner.
 * Only the Fleet inspector supplies paths. The durable admission retains just the digest. */
export function managedBuildIssuer(bundle: InstalledBundle, daemonPort: number) {
  assertControlledDaemonPort(daemonPort);
  const { managed, applicationRuntime: owner } = bundle;
  assertResidentApplicationRuntime(owner);
  const execution = owner.execution!;
  if (managed?.platform !== 'linux' || !artifact(managed.backendArtifact) || !artifact(managed.ownerArtifact) ||
      !/^[a-f0-9]{40}$/.test(bundle.commit) || !Number.isSafeInteger(managed.backendPid) || managed.backendPid < 1 ||
      managed.ownerId !== execution.ownerId || managed.ownerPid !== execution.pid || !execution.lifetime)
    throw Error('Build issuer requires an authenticated managed Linux backend and resident owner');

  const suffix = '/runtime/releases/' + managed.backendArtifact + '/packages/0';
  if (!bundle.root.endsWith(suffix)) throw Error('Build issuer root differs from its backend artifact');
  const home = bundle.root.slice(0, -suffix.length);
  const release = path.join(home, 'runtime/releases', managed.backendArtifact);
  const resident = path.join(home, 'runtime/releases', managed.ownerArtifact);
  const account = managed.applicationAccount;
  if (!path.isAbsolute(home) || home === '/' || /\p{Cc}/u.test(home) || bundle.root !== path.join(release, 'packages/0') ||
      owner.root !== path.join(resident, 'packages/0') || owner.executable !== path.join(resident, 'node') ||
      (account !== undefined && (account.instanceHome !== home ||
        ![account.uid, account.gid].every(id => Number.isSafeInteger(id) && id > 0))))
    throw Error('Build issuer runtime does not match the enrolled instance');

  const digest = createHash('sha256').update(JSON.stringify([
    'managed-build-issuer@1', daemonPort, home, account?.uid, account?.gid,
    managed.backendArtifact, managed.backendPid, bundle.commit, managed.ownerArtifact, owner.commit,
    execution.ownerId, execution.pid, execution.epoch, execution.lifetime,
  ])).digest('hex');
  const command = (input: Parameters<typeof deploymentBuildArgs>[0]): Pick<Command, 'command' | 'args' | 'env' | 'shell'> => {
    const args = [path.join(bundle.root, 'dist/cli/omnitron.js'), ...deploymentBuildArgs(input)];
    // Reuse Fleet's account guard for a delegated instance. Never run a service-owned CLI as the SSH administrator.
    if (account) return { command: managedApplicationCommand(account, { artifact: managed.backendArtifact, args }), shell: false };
    return { command: path.join(release, 'node'), args, shell: false, env: {
      OMNITRON_HOME: home, OMNITRON_SOCKET: path.join(home, 'daemon.sock'), NODE_OPTIONS: '', NODE_PATH: '',
    } };
  };
  return { digest, artifact: managed.backendArtifact, command };
}
