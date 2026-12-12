/**
 * omnitron deploy build <app> — Build deployment artifact (tarball)
 *
 * `deploy app` and `rollback` are refused here. Both used to call
 * `restartApp` on a remote daemon — the same call, under two names, each
 * announcing an operation it did not perform. Deployment is
 * `omnitron stack start`; see the notes on each function.
 */
import { createProgress } from './output.js';

import { log } from '@xec-sh/kit';

/**
 * Build a deployment artifact for an app.
 * Uses DependencyAnalyzer to find all workspace deps and ArtifactBuilder to create tarball.
 */
export async function projectBuildCommand(app: string): Promise<void> {
  const { loadEcosystemConfig } = await import('../config/loader.js');
  const { DependencyAnalyzer } = await import('../project/dependency-analyzer.js');
  const { ArtifactBuilder } = await import('../project/artifact-builder.js');

  const config = await loadEcosystemConfig();
  const entry = config.apps.find((a) => a.name === app);
  if (!entry) {
    log.error(`Unknown app: ${app}. Available: ${config.apps.map((a) => a.name).join(', ')}`);
    // It built nothing and exited 0, as the two refusals below did.
    process.exitCode = 1;
    return;
  }

  const cwd = process.cwd();
  const s = createProgress();

  // Step 1: Analyze workspace dependencies
  s.start(`Analyzing workspace dependencies for '${app}'...`);
  const analyzer = new DependencyAnalyzer(cwd);
  const appPath = entry.bootstrap
    ? entry.bootstrap.replace(/\/src\/.*$/, '')
    : entry.script?.replace(/\/src\/.*$/, '') ?? `apps/${app}`;
  const graph = analyzer.analyze(appPath);
  s.stop(`Found ${graph.workspaceDeps.length} workspace dependencies`);

  log.info(`  App: ${graph.app.name} (${graph.app.relativePath})`);
  for (const dep of graph.workspaceDeps) {
    log.info(`  Dep: ${dep.name} (${dep.relativePath})${dep.hasDist ? '' : ' [no dist/]'}`);
  }
  log.info(`  External: ${graph.externalDeps.length} npm packages`);

  // Step 2: Build artifact
  s.start(`Building artifact for '${app}'...`);
  const builder = new ArtifactBuilder(cwd);
  const artifact = await builder.buildApp(entry);
  s.stop(`Artifact built: ${artifact.path}`);

  const sizeMb = (artifact.size / 1024 / 1024).toFixed(2);
  log.info(`  Version: ${artifact.version}`);
  log.info(`  Size: ${sizeMb} MB`);
  log.info(`  Checksum: ${artifact.checksum.slice(0, 16)}...`);
  log.info(`  Built at: ${artifact.builtAt}`);
}

// These retired per-app commands never select an artifact. Show a review for the
// operator's stack, without inventing target identities, recovery inputs or a digest.
function showReleaseReview(release: '<id>' | '<previous-release-id>'): void {
  log.info('Check the running release and preview the proposed stack change.');
  log.info('    omnitron release status <project>');
  log.info(`    omnitron stack check-release <project> <stack> ${release}`);
  log.info(`    omnitron stack start <project> <stack> --release ${release} --dry-run`);
  log.info('Review the target, migration compatibility and recovery release before applying the plan.');
  log.info('After launch, verify all application generations and their health.');
  log.info('    omnitron stack status <project> <stack>');
}

export async function deployCommand(_app: string): Promise<void> {
  log.error('`omnitron deploy app` is not implemented. No release was selected and nothing was deployed.');
  log.info('Build a release if you do not have a qualified release ID.');
  log.info('    omnitron release build <project> --for <stack>');
  showReleaseReview('<id>');
  process.exitCode = 1;
}

export async function rollbackCommand(_app: string): Promise<void> {
  log.error('`omnitron rollback` is not implemented. No release was selected and nothing was done.');
  log.info('Choose a verified release that can read the current data, including writes after migration.');
  log.info('    omnitron release list');
  log.info('    omnitron release show <previous-release-id>');
  showReleaseReview('<previous-release-id>');
  process.exitCode = 1;
}

