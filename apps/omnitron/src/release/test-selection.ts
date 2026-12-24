import { posix as path } from 'node:path';
import type { BuildRequest } from '../shared/dto/releases.js';
import type { SelectedRelease } from '../shared/dto/project.js';
import type { readReleaseGraph } from './layout.js';
import type { GateOutcome, ReleaseTestPlan } from './manifest.js';
import type { ReleaseDetail } from './store.js';
import { releaseLocation, releaseWorkspaceDirectory } from './workspace-source.js';

type Selection = Pick<BuildRequest, 'tests' | 'testBase' | 'skipGates'>;
type Workspace = Pick<ReturnType<typeof readReleaseGraph>, 'links' | 'localDirectories' | 'importers' | 'workspaceWide'>;
type Git = (args: string[]) => Promise<string>;
const commit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

/** New requests always pin a mode. Old build receipts keep their original semantics. */
export function requestedTests({ tests, skipGates }: Selection) {
  return skipGates ? undefined : tests ?? 'none';
}

export function validateTestSelection({ tests, testBase, skipGates }: Selection): void {
  if (tests !== undefined && tests !== 'all' && tests !== 'affected' && tests !== 'none')
    throw Error('Choose all, affected or none for release tests');
  if (skipGates && tests !== undefined) throw Error('Do not combine diagnostic --skip-gates with --tests');
  if (testBase !== undefined && (tests !== 'affected' || !commit(testBase)))
    throw Error('A test base must be a full lowercase Git SHA with --tests affected');
}

/** The stack selection pins the manifest bytes. Never use the latest build or a branch tip as the baseline. */
export async function selectedTestBase(
  selection: SelectedRelease | undefined,
  read: (id: string) => Pick<ReleaseDetail, 'id' | 'manifestSha256' | 'manifest'> | Promise<Pick<ReleaseDetail, 'id' | 'manifestSha256' | 'manifest'>>,
  projectPath?: string,
): Promise<string> {
  if (selection && /^[a-f0-9]{64}$/.test(selection.manifestSha256)) {
    const detail = await read(selection.id);
    if (detail.id === selection.id && detail.manifestSha256 === selection.manifestSha256 &&
        detail.manifest?.id === selection.id && commit(detail.manifest.project.commit)) {
      const { commit: base, directory = '', workspace = directory } = detail.manifest.project;
      if (projectPath === undefined) {
        if (directory === '' && workspace === '') return base;
        throw Error('A nested release needs its registered project directory to verify the test base. Use --tests all');
      }
      const location = await releaseLocation(projectPath);
      if (location.configuration !== directory)
        throw Error('The selected test base belongs to another project directory. Use --tests all');
      let recordedWorkspace: string;
      try {
        recordedWorkspace = await releaseWorkspaceDirectory(location.root, base, directory);
      } catch (cause) {
        throw Error('Cannot verify the workspace for the selected test base. Check the local Git history or use --tests all', { cause });
      }
      if (recordedWorkspace !== workspace)
        throw Error('The selected test base belongs to another workspace. Use --tests all');
      return base;
    }
  }
  throw Error('No verified selected release for affected tests. Specify --test-base with its full project SHA or use --tests all');
}

type Policy = { always: string[]; tests: Record<string, string[]> };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function readTestCatalog(value: unknown, importers: string[]): Policy {
  if (!record(value) || !Array.isArray(value['always']) || !record(value['tests']) || Object.keys(value).length !== 2)
    throw Error('Declare omnitron.release.testSelection with always and tests in the committed package.json or use --tests all');
  const names = [...value['always'], ...Object.keys(value['tests'])];
  if (!names.length || names.length > 256 || new Set(names).size !== names.length ||
      names.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name)))
    throw Error('Declare 1–256 distinct release gate names in testSelection');
  const workspace = new Set(importers);
  for (const [name, roots] of Object.entries(value['tests'])) {
    if (!Array.isArray(roots) || !roots.length || roots.some(root => typeof root !== 'string' || !workspace.has(root)))
      throw Error('Each optional test must name its pnpm workspace importers: ' + name);
  }
  return value as Policy;
}

/** NUL framing and disabled renames retain both sides of moves and unusual path names. */
async function changes(git: Git, base: string, head: string): Promise<string[]> {
  if (!commit(base) || !commit(head)) throw Error('Affected tests need a full Git SHA for both the base and the release');
  let output: string;
  try {
    await git(['--no-replace-objects', 'merge-base', '--is-ancestor', base, head]);
    output = await git(['--no-replace-objects', 'diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--ignore-submodules=none', base, head, '--']);
  } catch (cause) {
    throw Error(`Cannot verify the test base as an ancestor or compare ${base}..${head}. The builder needs both commits and their connecting history. Deepen a shallow clone or use --tests all`, { cause });
  }
  if (!output) return [];
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length % 2 || fields.some((field, index) => index % 2
    ? field.includes('\uFFFD') || field.split('/').some(part => !part || part === '.' || part === '..')
    : !/^[ADMT]$/.test(field)))
    throw Error('Incomplete Git file list for affected tests. Use --tests all');
  return fields.filter((_, index) => index % 2);
}

async function affectedPackages(
  graph: Workspace, workspace: string, head: string, base: string, git: Git,
): Promise<{ changed: string[]; affected: Set<string> }> {
  const directories = new Set(graph.importers);
  const consumers = new Map<string, Set<string>>();
  for (const { importer, rel } of [...graph.links, ...graph.localDirectories]) {
    const dependency = path.join(importer, rel);
    if (!directories.has(dependency) || path.isAbsolute(rel))
      throw Error('Cannot trace a dependency outside the pnpm workspace. Use --tests all');
    const targets = consumers.get(dependency) ?? new Set();
    targets.add(importer);
    consumers.set(dependency, targets);
  }
  const changed = new Set<string>();
  const prefix = workspace ? workspace + '/' : '';
  for (const file of await changes(git, base, head)) {
    // Global configuration, lockfile, scripts and changes outside this workspace affect every suite.
    let directory = file.startsWith(prefix) && !file.endsWith('.tgz') ? path.dirname(file.slice(prefix.length)) : '.';
    while (directory !== '.' && !directories.has(directory)) directory = path.dirname(directory);
    changed.add(directory);
  }
  // Keep the actual changed packages alongside the global scope indicator.
  if (graph.workspaceWide && changed.size) changed.add('.');
  const affected = new Set(changed);
  // Set iteration visits newly added consumers once, including cycles.
  for (const current of affected) for (const consumer of consumers.get(current) ?? []) affected.add(consumer);
  if (changed.size > 4096) throw Error('Too many changed packages for bounded test evidence. Use --tests all');
  return { changed: [...changed].sort(), affected };
}

/** Resolve history before installing or building. Required stack gates are known once the project loads. */
export async function prepareReleaseTests(input: {
  mode: 'none' | 'affected';
  base?: string | undefined;
  head: string;
  workspace: string;
  graph: Workspace;
  catalog: unknown;
  git: Git;
}): Promise<(required: readonly string[]) => ReleaseTestPlan> {
  const { mode, base } = input;
  const { always, tests } = readTestCatalog(input.catalog, input.graph.importers);
  const names = [...always, ...Object.keys(tests)];
  if (mode === 'affected' && !base) throw Error('Affected tests require a selected stack release or an explicit --test-base SHA');
  const scope = mode === 'affected' && base
    ? await affectedPackages(input.graph, input.workspace, input.head, base, input.git) : undefined;
  return required => {
    const unknown = required.filter(name => !names.includes(name));
    if (unknown.length) throw Error('Required gates are missing from testSelection: ' + unknown.join(', '));
    const selected = names.filter(name => always.includes(name) || required.includes(name) ||
      (scope && (scope.affected.has('.') || tests[name]!.some(root => root === '.' || scope.affected.has(root)))));
    if (!selected.length) throw Error('The release would run no gates. Declare at least one mandatory check or use --tests all');
    return { mode, ...(scope && base && { base, changedPackages: scope.changed }), selected,
      omitted: names.filter(name => !selected.includes(name)) };
  };
}

export function packageGateSelection(names: string[], plan: ReleaseTestPlan): string[] {
  const declared = [...plan.selected, ...plan.omitted];
  if (names.length !== declared.length || names.some(name => !declared.includes(name)))
    throw Error('The package script gates and the testSelection catalog must list the same gates');
  // Build steps in the original script order may produce inputs for later checks.
  return names.filter(name => plan.selected.includes(name));
}

/** Reject silent no-ops, stale names and a runner which ignores --only. Preserve failed checks for diagnostics. */
export function checkGateCoverage(gates: GateOutcome[], plan: ReleaseTestPlan): GateOutcome[] {
  const names = new Set(gates.map(gate => gate.name));
  if (names.size !== gates.length) throw Error('The gate runner returned duplicate check names');
  const missing = plan.selected.filter(name => !names.has(name));
  const extra = gates.filter(gate => !plan.selected.includes(gate.name) && gate.status === 'passed');
  if (extra.length) throw Error('The gate runner reported unselected checks: ' + extra.map(gate => gate.name).join(', '));
  return [...gates, ...missing.map(name => ({ name, status: 'not-run' as const, detail: 'No outcome for this selected gate' }))];
}
