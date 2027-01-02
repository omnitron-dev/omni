/** Repository policy. Xec supplies execution; Omnitron supplies the release recipe. */
import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { registry } from './release/registry-reader.js';

// Align the runtime and the release driver on the shared managed registry contract.
const xecRange = '^0.13.11';
const policy = {
  repository: 'omnitron-dev/omni',
  branch: 'main',
  // Publication targets and the required observations for remote activation.
  // Every listed source has to agree. No fallback to a branch or dist-tag.
  publication: { registry, require: ['registry', 'github'] },
  buildDependencies: [
    ...['core', 'ssh', 'kit', 'loader', 'ops'].map(pkg =>
      ({ workspace: 'apps/omnitron', name: '@xec-sh/' + pkg, range: xecRange })),
    ...['cli', 'kit', 'ops'].map(pkg =>
      ({ workspace: '.', section: 'devDependencies', name: '@xec-sh/' + pkg, range: xecRange })),
  ],
  preparation: {
    consumerTimeoutMs: 60 * 60_000,
    recipeTimeoutMs: 120 * 60_000,
  },
  qualification: {
    provider: 'github',
    workflow: 'ci.yml',
    nativeWorkflow: 'qualify-managed-handoff.yml',
    nodes: ['22.23.4', '24.10.0'],
    jobs: ['Typecheck', 'Full workspace tests', 'Workspace lint', 'Reproduce the full backend and Console', 'Standing checks'],
    // A failed prerequisite prevents the aggregate workspace job from succeeding.
    workspacePrerequisites: ['Workspace tests (packages)', 'Workspace tests (application-1)',
      'Workspace tests (application-2)', 'Workspace tests (application-3)', 'Console browser tests'],
    pollMs: 15_000,
    timeoutMs: 60 * 60_000,
  },
};

export default policy;

/** Refuse incompatible build inputs before version changes or expensive work. */
export async function assertBuildDependencies(root) {
  const inputs = [], manifests = new Map();
  for (const { workspace, name, range, section = 'dependencies' } of policy.buildDependencies) {
    const manifestPath = path.join(root, workspace, 'package.json');
    if (!manifests.has(manifestPath)) manifests.set(manifestPath, JSON.parse(await readFile(manifestPath, 'utf8')));
    const manifest = manifests.get(manifestPath);
    const declared = manifest[section]?.[name];
    if (!semver.validRange(declared) || !semver.subset(declared, range)) {
      throw new Error(`${workspace} requires ${name} ${range} for this source; declared ${declared ?? '(missing)'}. ` +
        'Publish the required Xec contract, then update the dependency and frozen lockfile before preparing Omnitron.');
    }
    // Resolve from the declaring workspace even when the package (e.g. loader)
    // does not export its manifest as a public subpath.
    const installedPath = findPackageJSON(name, pathToFileURL(manifestPath));
    if (!installedPath) throw Error(workspace + ' cannot resolve ' + name);
    const installed = JSON.parse(await readFile(installedPath, 'utf8'));
    if (installed.name !== name || !semver.satisfies(installed.version, range) || !semver.satisfies(installed.version, declared)) {
      throw new Error(`${workspace} resolves ${name}@${installed.version}, but this source requires ${range} ` +
        `and declares ${declared}. Install the reviewed frozen lockfile before building.`);
    }
    inputs.push({ workspace, name, declared, installed: installed.version });
  }
  return inputs;
}
