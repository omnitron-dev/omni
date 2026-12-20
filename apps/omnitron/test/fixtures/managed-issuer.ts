import { residentApplicationRuntime } from '../../src/daemon/resident-application-runtime.js';
import type { InstalledBundle } from '../../src/services/host-upgrade.js';

/** A serving backend that has already moved ahead of its execution owner. */
export function managedIssuerBundle(backendArtifact = '1'.repeat(64)) {
  const releases = '/home/builder/.omnitron/runtime/releases';
  const ownerArtifact = '2'.repeat(64), owner = { id: 'resident-builder', pid: 121 };
  const target = { platform: 'linux', arch: 'x64', node: 'v24.10.0', abi: '137', executableSha256: '3'.repeat(64), libc: 'glibc' };
  return {
    root: `${releases}/${backendArtifact}/packages/0`, version: '1.0.0', commit: 'e'.repeat(40),
    managed: { platform: target.platform, arch: target.arch, nodeVersion: target.node, backendArtifact, backendPid: 123,
      ownerArtifact, ownerId: owner.id, ownerPid: owner.pid },
    applicationRuntime: residentApplicationRuntime(`${releases}/${ownerArtifact}/packages/0`, `${releases}/${ownerArtifact}/node`,
      'f'.repeat(40), target, owner, 12, 'linux:boot:12345'),
  } satisfies InstalledBundle;
}
