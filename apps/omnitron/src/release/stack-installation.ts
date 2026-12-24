import { resolveAppPath } from '../config/app-path.js';
import type { IEcosystemAppEntry, IEcosystemConfig, IStackConfig } from '../config/types.js';
import { mergeInfrastructure } from '../infrastructure/merge-config.js';
import type { StackEnv } from '../project/stack-env.js';
import type { PreparedArtifactVolume } from '../shared/dto/project.js';
import { artifactVolumeBindings, artifactVolumeEntries, bindArtifactVolumes } from './artifact-volumes.js';
import type { LoadedRelease } from './load.js';

export function resolveStackApps(stack: IStackConfig, ecosystem: IEcosystemConfig) {
  const enabled = ecosystem.apps.filter(entry => entry.enabled !== false);
  if (!stack.apps || stack.apps === 'all') return enabled;
  return enabled.filter(entry => Array.isArray(stack.apps) ? stack.apps.includes(entry.name) : true);
}

/** Resolve the configured sources, including releaseFrom, before replacing them
 * with owner-specific installed launch paths. Never infer them from a launch. */
export function releaseInstallationEntries(root: string, configured: readonly IEcosystemAppEntry[], env: StackEnv) {
  return configured.map(entry => ({
    ...entry, env: { ...entry.env, ...env[entry.name] },
    ...(!entry.releaseFrom || entry.cwd !== undefined ? { cwd: resolveAppPath(root, entry) } : {}),
    ...(entry.bootstrap && { bootstrap: resolveAppPath(root, entry, entry.bootstrap) }),
  }));
}

type InstallationOptions = NonNullable<Parameters<typeof import('./local-installation.js').inspectLocalReleaseInstallation>[3]>;

/** Ordinary local launch and offline restart admission verify the same sealed
 * executables and mounted payloads. Only an explicit preparation may write. */
export async function inspectStackInstallation(release: LoadedRelease, stack: string, definition: IStackConfig,
  config: IEcosystemConfig, entries: readonly IEcosystemAppEntry[], options: InstallationOptions) {
  const { inspectLocalReleaseInstallation, inspectLocalReleasePayloads } = await import('./local-installation.js');
  const infrastructure = mergeInfrastructure(config, definition);
  const payloads = artifactVolumeEntries(infrastructure, config.apps);
  const roots = await inspectLocalReleasePayloads(release, payloads, options.prepare);
  const resolved = await bindArtifactVolumes(infrastructure, roots);
  const installed = await inspectLocalReleaseInstallation(release, stack, entries, options);
  const preparedArtifactVolumes: PreparedArtifactVolume[] = artifactVolumeBindings(infrastructure).map(([binding, value]) => {
    const service = resolved?.services?.[value.service];
    const mount = service && !('preset' in service) ? service.docker?.volumes?.[binding] : undefined;
    const artifact = release.manifest.artifacts.find(item => item.app === value.app);
    if (!mount || typeof mount === 'string' || mount.readonly !== true || !artifact) throw Error('Verified artifact volume result is unavailable');
    return { binding, ...value, source: mount.source, target: mount.target, readonly: true,
      releaseId: release.id, manifestSha256: release.manifestSha256, artifactSha256: artifact.sha256 };
  });
  return { entries: installed, infrastructure: resolved, preparedArtifactVolumes };
}
