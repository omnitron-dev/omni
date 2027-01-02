import path from 'node:path';
import { isGitOid } from '../shared/git-oid.js';
import type { BuildRequest } from '../shared/dto/releases.js';
import { readReleaseGraph } from './layout.js';
import { validateProducerGates } from './origin.js';
import type { ReleaseTestPlan } from './manifest.js';
import { parsePackageGates } from './package-gates.js';
import { packageGateSelection, prepareReleaseTests, readTestCatalog, validateTestSelection } from './test-selection.js';
import { readLocalGit, releaseLocation, releaseWorkspaceDirectory } from './workspace-source.js';

type PreviewOptions = Pick<BuildRequest, 'tests' | 'testBase' | 'projectCommit' | 'forStack'>;

/** A local estimate, never admission evidence. The real build resolves the executable ecosystem again. */
export interface ReleaseTestPreview {
  /** Exact selection used for an implicit comparison. Never exposes controller paths. */
  baseRelease?: import('../shared/dto/project.js').SelectedRelease;
  projectCommit: string;
  shallow: boolean;
  workspace: string;
  testPlan: ReleaseTestPlan;
  /** Required evidence on imported bytes. Preview never claims that evidence is present. */
  requiredProducerGates?: string[];
  /** Only the static stack declaration can be read without executing application code. */
  stackPolicy: 'unscoped' | 'declared' | 'deferred';
}

export async function previewReleaseTests(projectPath: string, options: PreviewOptions = {}): Promise<ReleaseTestPreview> {
  validateTestSelection(options);
  if (options.projectCommit !== undefined && !isGitOid(options.projectCommit))
    throw Error('Preview requires a full project SHA or omit --project-commit for HEAD');
  const { root, configuration } = await releaseLocation(projectPath);
  const git = (args: string[]) => readLocalGit(root, args);
  const projectCommit = options.projectCommit ?? await git(['rev-parse', '--verify', 'HEAD^{commit}']);
  const workspace = await releaseWorkspaceDirectory(root, projectCommit, configuration);
  const packageFile = path.posix.join(workspace, 'package.json');
  const stackFile = path.posix.join(configuration, 'omnitron.stacks.json');
  const runner = path.posix.join(workspace, 'scripts/gates.mjs');
  const files = await git(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', projectCommit, '--', packageFile, stackFile, runner]);
  const available = new Set<string>();
  for (const entry of files.split('\0').filter(Boolean)) {
    const blob = /^100(?:644|755) blob ([^\t]+)\t/.exec(entry)?.[1];
    if (!isGitOid(blob) || blob.length !== projectCommit.length) throw Error('Preview expects regular files in Git');
    available.add(entry.slice(entry.indexOf('\t') + 1));
  }
  const blob = (name: string) => git(['cat-file', 'blob', projectCommit + ':' + name]);
  const graph = readReleaseGraph(await blob(path.posix.join(workspace, 'pnpm-lock.yaml')));
  const manifest = JSON.parse(await blob(packageFile));
  const scripts = parsePackageGates(manifest, available.has(runner))?.names;
  if (!scripts && !available.has(runner)) throw Error('No release gate definition at ' + projectCommit);
  const catalog = manifest.omnitron?.release?.testSelection;
  const shallow = await git(['rev-parse', '--is-shallow-repository']) === 'true';
  let stackPolicy: ReleaseTestPreview['stackPolicy'] = options.forStack ? 'deferred' : 'unscoped';
  let required: string[] = [];
  let requiredProducerGates: string[] | undefined;
  if (options.forStack && available.has(stackFile)) {
    const stacks = JSON.parse(await blob(stackFile));
    if (Object.hasOwn(stacks, options.forStack)) {
      stackPolicy = 'declared';
      const gates = stacks[options.forStack]?.release?.requiredGates ?? [];
      if (!Array.isArray(gates) || gates.some(gate => typeof gate !== 'string')) throw Error('Invalid requiredGates in ' + stackFile);
      required = gates;
      requiredProducerGates = stacks[options.forStack]?.release?.requiredProducerGates;
      if (requiredProducerGates !== undefined) validateProducerGates(requiredProducerGates);
    }
  }
  const mode = options.tests ?? 'none';
  let testPlan: ReleaseTestPlan;
  if (mode === 'all') {
    // An executable gate runner has no reliable inventory until its author declares one.
    let selected = scripts;
    if (!selected) {
      if (catalog === undefined)
        throw Error('To preview a gate script, declare omnitron.release.testSelection in package.json. A full build can still run without a preview');
      const policy = readTestCatalog(catalog, graph.importers);
      selected = [...policy.always, ...Object.keys(policy.tests)];
    }
    const unknown = required.filter(name => !selected.includes(name));
    if (unknown.length) throw Error('Required gates are missing from the preview: ' + unknown.join(', '));
    testPlan = { mode, selected, omitted: [] };
  } else {
    const select = await prepareReleaseTests({ mode, base: options.testBase, head: projectCommit, workspace, graph, catalog, git });
    testPlan = select(required);
    if (scripts) testPlan = { ...testPlan, selected: packageGateSelection(scripts, testPlan) };
  }
  return { projectCommit, shallow, workspace, stackPolicy, testPlan, ...(requiredProducerGates && { requiredProducerGates }) };
}
