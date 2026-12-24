import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { readRestartConfiguration, restartLaunchIntent } from '../project/runtime-restart.js';
import { loadRelease, releasesRoot } from '../release/load.js';
import { inspectStackInstallation, releaseInstallationEntries, resolveStackApps } from '../release/stack-installation.js';
import { assertReleaseTarget, releaseOptionsForEnv } from '../release/target-runtime.js';
import type { RuntimeUpdateOwner, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { attestManagedOwnerRuntime } from './managed-owner-build.js';
import { RuntimeObservationConflict } from './runtime-observation.js';
import { pairProjectBindings } from './system-pair-projects.js';

/** Before issuing a forward boot, prove each selected archive and the complete
 * installation bound to the new physical owner. No project discovery, secret
 * resolution, application evaluation, extraction or receipt repair is allowed. */
export async function verifyForwardReleases(plan: RuntimeUpdatePlan, owner: RuntimeUpdateOwner): Promise<void> {
  let phase = 'retained configuration';
  try {
    const recorded = plan.configuration;
    if (recorded?.basis !== 'retained-next-start' || recorded.sha256 !== plan.systemPair?.restartSha256 ||
        plan.before.backend !== plan.target.artifact || plan.before.backendCommit !== plan.target.commit)
      throw Error();
    const configuration = await readRestartConfiguration(plan.instance, recorded.sha256);
    const projects = new Map(configuration.projects);
    const immutable = pairProjectBindings(plan);
    if (configuration.ownerId !== plan.before.ownerId || configuration.inventoryDigest !== plan.before.processInventory?.digest ||
        projects.size !== configuration.projects.length || configuration.stacks.length !== plan.stacks.length)
      throw Error();
    // Immutable working trees have their own independently reviewed verifier.
    if (immutable.size === plan.stacks.length) return;

    phase = 'execution owner';
    releaseOptionsForEnv(process.env);
    const runtime = await attestManagedOwnerRuntime(plan.instance, { id: owner.ownerId, pid: owner.ownerPid });
    const directory = path.join(plan.instance, 'runtime/releases', plan.target.artifact);
    if (runtime.lifetime !== owner.ownerLifetime || runtime.build.dirty !== false || runtime.build.commit !== plan.target.commit ||
        runtime.packageRoot !== path.join(directory, 'packages/0') || runtime.executable !== path.join(directory, 'node'))
      throw Error();
    phase = 'release store';
    const store = releasesRoot();
    if (await fs.realpath(store) !== store) throw Error();
    for (const [index, stack] of plan.stacks.entries()) {
      if (immutable.has(stackExecutionKey(stack))) continue;
      phase = 'release selection';
      const saved = configuration.stacks[index]!;
      const { selection, definition } = saved;
      const config = projects.get(saved.project)?.config;
      if (!config || definition.type !== 'local' || definition.managedOrigin || !selection ||
          !same(config.stacks?.[saved.stack], definition) || stackExecutionKey(saved) !== stackExecutionKey(stack) ||
          stack.path !== saved.path || !same(stack.selection, { kind: 'release', ...selection }) ||
          !same(stack.savedSelection, stack.selection) || !stack.apps.length || stack.apps.some(app => !same(app.release, selection)))
        throw Error();
      phase = 'release archive';
      const release = await loadRelease(selection.id, store);
      if (release.manifestSha256 !== selection.manifestSha256) throw Error();
      assertReleaseTarget(release.manifest.builtWith.target, runtime.target);
      phase = 'installed payload';
      const apps = resolveStackApps(definition, config);
      if (new Set(apps.map(app => app.name)).size !== apps.length ||
          !same(apps.map(app => app.name).sort(), stack.apps.map(app => app.name).sort())) throw Error();
      const entries = releaseInstallationEntries(saved.path, apps, saved.environment);
      const installed = await inspectStackInstallation(release, saved.stack, definition, config, entries, {
        prepare: false, ownerPid: owner.ownerPid, ownerPackage: runtime.packageRoot, runtime: runtime.target,
      });
      // Each tree has its own location-bound receipt. Normalize only after both
      // the archive closure and the actual installation have been checked.
      phase = 'launch intent';
      if (!same(installed.entries.map(restartLaunchIntent), saved.entries.map(restartLaunchIntent))) throw Error();
    }
    phase = 'final owner and source observation';
    const life = readProcessLifetime(owner.ownerPid);
    if (life.state !== 'alive' || life.identity !== owner.ownerLifetime || store !== releasesRoot() ||
        !same(configuration, await readRestartConfiguration(plan.instance, recorded.sha256))) throw Error();
  } catch {
    // Installer failures can contain private paths, environment or manifests.
    throw new RuntimeObservationConflict('Forward release verification failed at ' + phase);
  }
}
