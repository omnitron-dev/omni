import { releaseCommand } from '@xec-sh/ops/release';
import { authenticatedRegistryCommand, controllerSession, projectRegistry } from '../release-registry.js';
import { releaseDependencyBuildArgs, releaseInstallArgs } from '../release/build.js';

/** The reader session ends before pnpm runs any dependency lifecycle scripts. */
export async function installWorkspace(root, values, { session = controllerSession, run = releaseCommand } = {}) {
  if (!values.managedRegistry) throw Error('Select --managed-registry to use the controller reader');
  const options = { timeoutMs: 30 * 60_000, env: { PNPM_CONFIG_REGISTRY: projectRegistry, NPM_CONFIG_REGISTRY: projectRegistry } };
  const install = authenticatedRegistryCommand(await session(root, projectRegistry, 'reader'), run);
  const args = values.lockfileOnly
    ? ['install', '--ignore-scripts', '--lockfile-only', '--no-frozen-lockfile']
    : releaseInstallArgs;
  await install(root, 'pnpm', args, options);
  if (!values.lockfileOnly) await run(root, 'pnpm', releaseDependencyBuildArgs, options);
}

export function command(program) {
  program.command('workspace-install')
    .description('Install the locked workspace with the controller reader, then build approved dependencies')
    .requiredOption('--managed-registry', 'Use the private registry reader on this controller')
    .option('--lockfile-only', 'Resolve edited manifests without installing or building packages')
    .allowExcessArguments(false)
    .action(values => installWorkspace(process.cwd(), values));
}
