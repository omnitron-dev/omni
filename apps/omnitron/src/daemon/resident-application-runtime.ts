import type { TargetRuntime } from '../release/target-runtime.js';
import type { ApplicationRuntime } from '../services/host-upgrade.js';

/** Both the controller's managed inspection and the local execution client
 * fingerprint JSON bytes. Keep the complete wire layout in one place.
 * The managed command serializes this function, so it must be self-contained. */
export function residentApplicationRuntime(root: string, executable: string, commit: string, target: TargetRuntime,
  owner: { id: string; pid: number }, epoch: number, lifetime: string) {
  if (!lifetime || !target) throw Error('Incomplete native execution owner proof');
  const { platform, arch, node, abi, executableSha256, libc } = target;
  return { root, executable, commit, target: { platform, arch, node, abi, executableSha256, libc },
    execution: { mode: 'resident', protocol: 1, ownerId: owner.id, pid: owner.pid, epoch, lifetime } } satisfies ApplicationRuntime;
}
