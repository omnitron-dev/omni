/**
 * Building a release, without a terminal.
 *
 * The work is the same whoever asked for it — the CLI, or the console through
 * the daemon — and it takes fifteen minutes, so it reports where it is rather
 * than going quiet. `commands/release.ts` turns these phases into lines;
 * `services/release.rpc-service.ts` keeps the last one per build and serves it
 * to the console, which is how an operator watching a browser tab sees the
 * same thing an operator watching a terminal does.
 *
 * What a release IS, and why it is built from clean clones of two commits, is
 * in `release/manifest.ts` and `release/layout.ts`.
 */

import { releaseCommand } from '@xec-sh/ops/release';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveProjectStacks } from '../config/project-stacks.js';
import { ProjectRegistry } from '../project/registry.js';
import { assembleManifest, gateOutcomesFromGates, releaseId, type ManifestInput } from './builder.js';
import { planBuildRoot, readFrameworkLayout, readReleaseGraph, resolveCheckouts } from './layout.js';
import { checkGateCoverage, packageGateSelection, prepareReleaseTests, requestedTests, validateTestSelection } from './test-selection.js';
import { assertReleaseId, releasesRoot } from './load.js';
import { releaseTestScope, releaseWorkspaceDirectory } from './workspace-source.js';
import { parsePackageGates, runPackageGates, verifyPackageGates } from './package-gates.js';
import { must, runStep, uncertainBuildStep } from './build-step.js';
import { resolveRegistryFramework } from './registry-framework.js';
import { readRegistryBundle, selectRegistryBundle, type RegistryBundle, type RegistryBundleOptions } from './registry-bundle.js';
import { reproduceVendoredFramework, requireFrameworkCommit, vendoredFrameworkSource } from './vendored-framework.js';
import { checkoutFrameworkSource, projectFrameworkSource, assertFrameworkInput } from './framework-source.js';
import type { FrameworkSource } from '../shared/framework-source.js';
import { OWN_BUILD } from '../shared/build-stamp.js';
import { readBuildChecks } from '../shared/release-reading.js';
import { isGitOid } from '../shared/git-oid.js';
import { importReleaseArtifacts, producerGateRequirements } from './import-artifacts.js';
import { MAX_RELEASE_MANIFEST_BYTES, validateReleaseOrigins } from './origin.js';
import { readReleaseSource } from './source.js';
export { readReleaseSource } from './source.js';
import type { GateOutcome, ReleaseManifest, ReleaseSource } from './manifest.js';

const MINUTE = 60_000;
const acceptedFrameworkReproductions = new Set<string>();
// Supplied only by the operator's isolated issuer. Never source this from a
// build request, a project file or a previous writable build directory.
const issuerReceipt = process.env['OMNITRON_ISSUER_SDK_RECEIPT'];

export interface ReleaseBuildOptions extends RegistryBundleOptions {
  /** The project commit to build; default: the project checkout's HEAD. */
  projectCommit?: string;
  /** Linked checkout revision, registry constraint or full upstream commit to reproduce vendored framework archives. */
  omniCommit?: string;
  /** Override the committed omnitron.framework source without assuming a Git host or branch. */
  frameworkSource?: FrameworkSource;
  /** Keep the clones after a successful build. */
  keepSource?: boolean;
  /** Record every gate as not-run instead of running them — for a look, never for a stack. */
  skipGates?: boolean;
  tests?: 'all' | 'affected' | 'none';
  testBase?: string;
  /** A journaled issuer must be building the workspace reviewed on the controller. */
  testScope?: string;
  /** Producer-only. Bind the portable declarations to the approved recipient before disposing of src/. */
  captureFor?: string;
  /** A store publication can only use artifacts from a complete, passing gate run. */
  forPublication?: boolean;
  /**
   * Build the static bundle this stack's gateway serves, with this stack's
   * `staticEnv`, into the release. A frontend bakes its environment in, so the
   * bundle belongs to a stack; a stack that serves one refuses a release
   * without it.
   */
  forStack?: string;
  /**
   * Extra environment for every step.
   *
   * The gates need what the developer's shell had — sample's want
   * `TEST_DATABASE__PORT` — and a daemon started by launchd has none of it.
   * Daemon RPC requires administrator admission for any nonempty override:
   * tool configuration can execute code even through ordinary environment
   * names. The validation below retains additional loader restrictions; it
   * is not an authorization boundary. Local CLI uses its OS user's authority.
   */
  env?: Record<string, string>;
  /** Stop the build: the running step's process group is ended. */
  signal?: AbortSignal;
}

/** Environment names a build request may set, and those it may never. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const ENV_FORBIDDEN = new Set([
  'PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'SHELL',
  'IFS',
  'BASH_ENV',
  'ENV',
  // Host storage belongs to the controller, never to a per-build request.
  'OMNITRON_RELEASES_DIR',
  'OMNITRON_ISSUER_SDK_RECEIPT',
  'TMP',
  'TEMP',
]);

/**
 * The caller's environment, checked.
 *
 * Refuses rather than dropping: a gate that needed `TEST_DATABASE__PORT` and
 * silently did not get it fails fifteen minutes later with a database error,
 * and the operator has no way to see that the variable never arrived.
 */
export function checkedEnv(env: Record<string, string> | undefined): Record<string, string> {
  if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(env)))) {
    throw new Error('Build environment must be an object of variable names and string values');
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(key)) throw new Error(`'${key}' is not an environment variable name a build takes`);
    if (ENV_FORBIDDEN.has(key)) throw new Error(`A build request may not set ${key} — it changes what the steps themselves load`);
    if (key === 'TMPDIR') {
      throw new Error('A build request may not set TMPDIR — a build keeps its steps\' temporary files itself (makeBuildTempDir)');
    }
    if (typeof value !== 'string') throw new Error(`${key} must be a string, not ${typeof value}`);
    if (value.includes('\0')) throw new Error(`${key} holds a NUL byte`);
    out[key] = value;
  }
  return out;
}

/** Where a build has got to. One sentence, one number, and the time. */
import type { BuildPhase } from '../shared/dto/releases.js';
export type { BuildPhase } from '../shared/dto/releases.js';

export interface BuildOutcome {
  readonly id: string;
  readonly root: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly registryBundleSha256?: string;
  readonly declarationsSha256?: string;
  readonly manifest: ReleaseManifest;
  readonly durationMs: number;
}


/**
 * Every `@omnitron-dev/*` the install linked, and those that resolve outside
 * the omni clone. Zero links is its own refusal: an install that linked
 * nothing has built nothing against omni at all.
 */
function linkedOutside(projectDir: string, omniDir: string, importers: readonly string[]): { checked: number; outside: string[] } {
  let checked = 0;
  const outside: string[] = [];
  for (const importer of new Set(['.', ...importers])) {
    const scope = path.join(projectDir, importer, 'node_modules', '@omnitron-dev');
    if (!fs.existsSync(scope)) continue;
    for (const name of fs.readdirSync(scope)) {
      const link = path.join(scope, name);
      checked += 1;
      let real: string;
      try {
        real = fs.realpathSync(link);
      } catch {
        outside.push(`${path.relative(projectDir, link)} → (dangling)`);
        continue;
      }
      if (!real.startsWith(omniDir + path.sep)) outside.push(`${path.relative(projectDir, link)} → ${real}`);
    }
  }
  return { checked, outside };
}

function distBuiltAt(dir: string): string {
  try {
    return fs.statSync(path.join(dir, 'dist')).mtime.toISOString();
  } catch {
    return 'absent';
  }
}

/** The omnitron doing the packing, by version and the checkout it runs from. */
export async function ownIdentity(): Promise<string> {
  if (OWN_BUILD) {
    const { CLI_VERSION } = await import('../config/defaults.js');
    return `${CLI_VERSION} from omni@${OWN_BUILD.commit}${OWN_BUILD.dirty ? '+dirty' : ''}`;
  }
  const { findWorkspaceRoot, describeTree } = await import('../services/bundle-builder.js');
  const root = findWorkspaceRoot(path.dirname(fileURLToPath(import.meta.url)));
  if (!root) return 'unknown';
  let version = '0.0.0';
  try {
    version = (JSON.parse(fs.readFileSync(path.join(root, 'apps', 'omnitron', 'package.json'), 'utf8')) as { version: string })
      .version;
  } catch {
    // Named by its commit alone, then.
  }
  const tree = await describeTree(root);
  return `${version} from omni@${tree.commit.slice(0, 8) || 'nocommit'}${tree.dirty ? '+dirty' : ''}`;
}

type StaticsRecord = { stack: string; dir: string; files: number; bytes: number };

function countFiles(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = countFiles(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += fs.statSync(full).size;
    }
  }
  return { files, bytes };
}

/**
 * The stack's gateway bundle, built in the clone exactly as a deployment
 * would build it from a tree — `pnpm run build` beside `staticDir`, with the
 * stack's `staticEnv` — and copied into the release. The stacks are resolved
 * as `ProjectService.resolveStacks` resolves them: `omnitron.stacks.json`,
 * then the config's own over it.
 */
async function buildStaticsFor(
  stack: string,
  projectDir: string,
  config: { stacks?: Record<string, unknown>; infrastructure?: unknown },
  releaseRoot: string,
  logFile: string,
  ctx: { env: NodeJS.ProcessEnv; signal?: AbortSignal | undefined; bundle?: RegistryBundle },
): Promise<StaticsRecord | null> {
  const stackConfig = config.stacks?.[stack] as { infrastructure?: unknown } | undefined;
  if (!stackConfig) throw new Error(`There is no stack '${stack}' at this commit`);
  const { mergeInfrastructure } = await import('../infrastructure/merge-config.js');
  const infra = mergeInfrastructure(config as never, stackConfig as never) as
    | {
        gateway?: { staticDir?: string; staticEnv?: Record<string, string> };
        services?: Record<string, { config?: { staticDir?: string; staticEnv?: Record<string, string> } }>;
      }
    | undefined;
  const gateway = infra?.services?.['gateway']?.config ?? infra?.gateway;
  const staticDir = gateway?.staticDir;
  if (!staticDir) return null;
  const abs = path.resolve(projectDir, staticDir);
  await must(
    'static bundle build',
    runStep('pnpm', ['run', 'build'], {
      cwd: path.dirname(abs),
      logFile,
      timeoutMs: 30 * MINUTE,
      env: { ...ctx.env, ...(gateway?.staticEnv ?? {}), ...ctx.bundle?.env },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }),
    logFile,
  );
  if (!fs.existsSync(abs)) throw new Error(`The static bundle build finished and ${abs} does not exist — ${logFile}`);
  const target = path.join(releaseRoot, 'statics');
  fs.cpSync(abs, target, { recursive: true });
  return { stack, dir: staticDir, ...countFiles(target) };
}

/**
 * The PATH a build runs with.
 *
 * A daemon started by launchd inherits the SYSTEM path — six directories,
 * none of them pnpm's. pnpm installs itself into `PNPM_HOME`
 * (`~/Library/pnpm` on macOS, `~/.local/share/pnpm` under XDG), which is on
 * the developer's shell PATH and on nobody else's; corepack's shims sit
 * beside the running node. The daemon runs as the SAME USER, so the tool is
 * on the machine and only the PATH is narrower — measured on this master,
 * where the console's Build button was disabled with «pnpm is not on the
 * daemon's PATH» while `pnpm` worked in every terminal on it.
 *
 * Appended, never prepended: a `pnpm` the operator put on the PATH
 * deliberately still wins over one this function guessed at.
 */
export function buildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = os.homedir();
  const candidates = [
    env['PNPM_HOME'],
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    // corepack's shims live beside the node that is running this.
    path.dirname(process.execPath),
  ].filter((dir): dir is string => Boolean(dir));

  const already = new Set((env['PATH'] ?? '').split(path.delimiter).filter(Boolean));
  const added: string[] = [];
  for (const dir of candidates) {
    if (already.has(dir)) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    already.add(dir);
    added.push(dir);
  }
  if (added.length === 0) return env;
  return { ...env, PATH: [...(env['PATH'] ?? '').split(path.delimiter).filter(Boolean), ...added].join(path.delimiter) };
}

/**
 * The programs a build spawns, found on the PATH it will use.
 *
 * A daemon started by launchd inherits a PATH of four directories, and
 * `pnpm` is in none of them. Without this the build would clone for a minute
 * and then die with `spawn pnpm ENOENT` at step two — true, and no help at
 * all about WHERE it looked. Checked before anything is cloned, named
 * together rather than one per attempt.
 */
export function missingTools(env: NodeJS.ProcessEnv, tools: readonly string[] = ['git', 'pnpm', 'node']): string[] {
  const dirs = (env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  return tools.filter((tool) => {
    if (tool.includes(path.sep)) return !fs.existsSync(tool);
    return !dirs.some((dir) => {
      try {
        fs.accessSync(path.join(dir, tool), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  });
}

/**
 * Build a release, reporting each phase.
 *
 * Throws with the failing step's words and the log that holds the rest.
 *
 * The build root (`src/`: both clones with their `node_modules`, about 2 GB)
 * goes when the build ends however it ends — passed, failed, or stopped —
 * unless `--keep-source`. It used to stay after a throw «because a failed
 * build is evidence»; nothing ever removed it after that, and on 2026-09-25
 * six of them held 12 GB on a disk at 100 % whose fsyncs had reached 29 s.
 * The evidence is the logs, which stay; the clones are two commits anyone
 * can check out again, and `--keep-source` keeps them for the one who wants
 * to look inside.
 */
export async function runReleaseBuild(
  projectName: string,
  options: ReleaseBuildOptions,
  onPhase: (phase: BuildPhase) => void = () => {},
): Promise<BuildOutcome> {
  return withBuildRootGoneOnFailure(options.keepSource, (where) => buildRelease(projectName, options, onPhase, where));
}

/**
 * Run `build`; if it throws once it has named its release root, take that
 * root's `src/` with it — unless the caller keeps it. The logs beside it
 * stay. A build that throws before it has a root has nothing to take.
 *
 * Keep both trees for inspection if Xec cannot confirm a child stopped.
 */
export async function withBuildRootGoneOnFailure<T>(
  keepSource: boolean | undefined,
  build: (where: { root?: string; tmp?: string }) => Promise<T>,
): Promise<T> {
  const where: { root?: string; tmp?: string } = {};
  let uncertain = false;
  try {
    return await build(where);
  } catch (err) {
    uncertain = uncertainBuildStep(err);
    if (!uncertain && where.root && !keepSource) fs.rmSync(path.join(where.root, 'src'), { recursive: true, force: true });
    throw err;
  } finally {
    if (where.tmp && !uncertain) fs.rmSync(where.tmp, { recursive: true, force: true });
  }
}

/**
 * Private scratch space under the operator's OS temporary directory. Respect
 * TMPDIR/TMP/TEMP so large child outputs stay on the selected build disk.
 * Cleanup owns only this unique child; an unavailable root fails the build.
 * The short name leaves room for Unix socket paths on macOS.
 */
export function makeBuildTempDir(root: string = os.tmpdir()): string {
  if (!path.isAbsolute(root) || root.includes('\0')) throw new Error('Build temporary root must be an absolute directory');
  return fs.mkdtempSync(path.join(fs.realpathSync(root), 'ob-'));
}

async function buildRelease(
  projectName: string,
  options: ReleaseBuildOptions,
  onPhase: (phase: BuildPhase) => void,
  where: { root?: string; tmp?: string },
): Promise<BuildOutcome> {
  const started = Date.now();
  const bundleSelection = selectRegistryBundle(options);
  let bundle: RegistryBundle | undefined;
  validateTestSelection(options);
  if (options.captureFor !== undefined && (!options.forStack || options.skipGates || options.captureFor === 'local' ||
      typeof options.captureFor !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(options.captureFor)))
    throw Error('Source capture requires a stack, a remote recipient and required checks');
  if (options.tests === 'affected' && !options.testBase)
    throw Error('Affected tests require a selected stack release or an explicit --test-base SHA');
  const releasesDirectory = releasesRoot();
  if (process.env['OMNITRON_RELEASES_DIR'] === undefined)
    fs.mkdirSync(releasesDirectory, { recursive: true });
  const extra = checkedEnv(options.env);
  const env = buildEnv({ ...process.env, ...extra });
  delete env['OMNITRON_ISSUER_SDK_RECEIPT'];
  // Native install scripts and compilation must use the same Node that fingerprints the closure.
  const bin = path.dirname(process.execPath);
  env['PATH'] = [bin, ...(env['PATH'] ?? '').split(path.delimiter).filter(dir => dir && dir !== bin)].join(path.delimiter);
  const signal = options.signal;
  const git = (args: string[], cwd: string) => releaseCommand(cwd, 'git', args, {
    ...(signal && { signal }), timeoutMs: 120_000, outputLimit: 64 * 1024 * 1024,
    onEvent(event) {
      if (event.type === 'command-complete' && event.outputTruncated)
        throw Error('Incomplete Git output during release selection');
    },
  });
  const ctx = { env, ...(signal ? { signal } : {}) };
  const step = (cmd: string, args: string[], opts: { cwd: string; logFile: string; timeoutMs: number }) =>
    runStep(cmd, args, { ...opts, env, ...(signal ? { signal } : {}) });
  /** Between steps: a build that was stopped must not go on to the next one. */
  const stillWanted = () => {
    if (signal?.aborted) throw new Error('The build was stopped');
  };
  const project = ProjectRegistry.open().get(projectName);
  if (!project) {
    throw new Error(`No project '${projectName}' in the registry — \`omnitron project list\` names them.`);
  }
  const missing = missingTools(env);
  if (missing.length > 0) {
    throw new Error(
      `This omnitron cannot run a build: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on its PATH ` +
        `(${(env['PATH'] ?? '(empty)').split(path.delimiter).slice(0, 8).join(', ')}). A daemon started by launchd has the ` +
        `system PATH, not a shell's — give the daemon the PATH it needs, or build from a terminal.`,
    );
  }

  let id: string | null = null;
  const say = (phase: string, percent: number, more: Pick<BuildPhase, 'gates' | 'testPlan'> = {}) =>
    onPhase({ phase, percent, at: new Date().toISOString(), ...(id ? { releaseId: id } : {}), ...more });
  const announceFramework = (source: FrameworkSource, commit: string) =>
    say(`framework source: ${source.repository}${source.ref ? ' [' + source.ref + ']' : ''} @ ${commit}`, 2);

  say('reading project and framework sources', 2);
  const projectSha = await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${options.projectCommit ?? 'HEAD'}^{commit}`], project.path);
  if (options.projectCommit !== undefined && (options.captureFor || options.testScope || bundleSelection || isGitOid(options.projectCommit)) &&
      projectSha !== options.projectCommit)
    throw Error('The release must use the exact full project commit from the reviewed checkout');
  env['SOURCE_DATE_EPOCH'] = await git(['show', '-s', '--format=%ct', projectSha], project.path);
  const projectPath = fs.realpathSync(project.path);
  const repositoryPath = fs.realpathSync(await git(['rev-parse', '--show-toplevel'], projectPath));
  const projectSource = await readReleaseSource(repositoryPath, projectSha);
  const projectPrefix = path.relative(repositoryPath, projectPath).split(path.sep).join('/');
  const workspace = await releaseWorkspaceDirectory(repositoryPath, projectSha, projectPrefix);
  if (options.testScope !== undefined && options.testScope !== releaseTestScope(projectPrefix, workspace))
    throw Error('The issuer registration points to a different project directory or workspace. Review the build again');
  const workspacePath = path.join(repositoryPath, workspace);
  const lockPath = path.posix.join(workspace, 'pnpm-lock.yaml');
  const graph = readReleaseGraph(await git(['show', `${projectSha}:${lockPath}`], repositoryPath));
  const layout = readFrameworkLayout(graph);
  if (bundleSelection && layout.kind !== 'registry')
    throw Error('--registry-bundle requires a registry lockfile, incompatible with linked or vendored framework packages');
  const workspaceManifest = JSON.parse(await git(['show', `${projectSha}:${path.posix.join(workspace, 'package.json')}`], repositoryPath));
  assertFrameworkInput(workspaceManifest, layout.kind);
  const runnerPath = path.posix.join(workspace, 'scripts/gates.mjs');
  const runnerEntry = await git(['--literal-pathspecs', 'ls-tree', '--full-tree', projectSha, '--', runnerPath], repositoryPath);
  if (runnerEntry && !/^100(?:644|755) blob /.test(runnerEntry)) throw Error('Expected a regular gate runner in Git');
  const hasRunner = !!runnerEntry;
  const gatePolicy = parsePackageGates(workspaceManifest, hasRunner);
  const mode = requestedTests(options);
  const selectTests = mode === 'affected' || mode === 'none' ? await prepareReleaseTests({
    mode, base: options.testBase, head: projectSha, workspace, graph,
    catalog: workspaceManifest.omnitron?.release?.testSelection, git: args => git(args, repositoryPath),
  }) : undefined;
  let selectedSource = projectFrameworkSource(workspaceManifest, options.frameworkSource);
  let checkout: { path: string; sha: string; layout: import('./layout.js').LinkLayout; source?: FrameworkSource } | undefined;
  let pristineProject: string | undefined;
  let registry: Awaited<ReturnType<typeof resolveRegistryFramework>> | undefined;
  let omniSource: ReleaseSource;
  if (layout.kind === 'linked') {
    const { omniPath } = resolveCheckouts(workspacePath, layout.layout);
    if (selectedSource && options.omniCommit !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(options.omniCommit))
      throw Error('An explicit framework repository requires a full --omni-commit, not a revision from another checkout');
    if (!(selectedSource && options.omniCommit !== undefined) && !fs.existsSync(path.join(omniPath, '.git')))
      throw Error('No linked omni checkout at ' + omniPath + '; choose a framework repository and its full commit');
    const sha = selectedSource && options.omniCommit !== undefined ? options.omniCommit
      : await git(['rev-parse', '--verify', `${options.omniCommit ?? 'HEAD'}^{commit}`], omniPath);
    checkout = { path: omniPath, sha, layout: layout.layout, ...(selectedSource && { source: selectedSource }) };
    omniSource = selectedSource ? { repo: selectedSource.repository, commit: sha, ...(selectedSource.ref && { ref: selectedSource.ref }) }
      : await readReleaseSource(omniPath, sha);
  } else if (layout.kind === 'vendored') {
    // Reserve the release ID. The verified source replaces this before a manifest is written.
    const commit = requireFrameworkCommit(options.omniCommit);
    selectedSource = await vendoredFrameworkSource(layout.packages, { projectDir: workspacePath, projectCommit: projectSha,
      frameworkCommit: commit, ...(selectedSource && { frameworkSource: selectedSource }), ...(signal && { signal }) });
    omniSource = { repo: selectedSource.repository, commit, ...(selectedSource.ref && { ref: selectedSource.ref }) };
  } else {
    // Registry configuration belongs to the same committed checkout used by install.
    // Its gitHead determines the release ID, so prepare this one clone before naming it.
    where.tmp = makeBuildTempDir(); env['TMPDIR'] = where.tmp;
    pristineProject = path.join(where.tmp, 'project');
    const preflightLog = path.join(where.tmp, 'registry.log');
    say('preparing the committed project registry configuration', 2);
    await must('project clone', step('git', ['clone', '--quiet', '--shared', '--no-checkout', '--', repositoryPath, pristineProject],
      { cwd: where.tmp, logFile: preflightLog, timeoutMs: 10 * MINUTE }), preflightLog);
    await must('project checkout', step('git', ['checkout', '--quiet', '--detach', projectSha],
      { cwd: pristineProject, logFile: preflightLog, timeoutMs: 10 * MINUTE }), preflightLog);
    const checkoutDir = path.join(pristineProject, workspace);
    if (bundleSelection) {
      say('checking the offline registry bundle against the committed workspace', 2);
      bundle = await readRegistryBundle(bundleSelection, { checkout: checkoutDir, workspace, projectCommit: projectSha,
        packageManager: workspaceManifest.packageManager, packages: layout.packages });
      Object.assign(env, bundle.env);
      await bundle.checkPnpm(env, preflightLog, signal);
    }
    say(`verifying ${layout.packages.length} framework archives against the project lockfile`, 2);
    registry = await resolveRegistryFramework(layout.packages, {
      checkout: checkoutDir, env, scratch: path.join(where.tmp, 'registry'), sourceBase: workspacePath, ...(bundle && { bundle }),
      ...(options.omniCommit !== undefined && { requestedCommit: options.omniCommit }), ...(selectedSource && { frameworkSource: selectedSource }),
      ...(signal && { signal }), sourcePhase: announceFramework,
      run: async (command, args, cwd, toolEnv) => must('framework source verification', runStep(command, args,
        { cwd, env: toolEnv, logFile: preflightLog, timeoutMs: 3 * MINUTE, ...(signal && { signal }) }), preflightLog).then(() => {}),
    });
    omniSource = registry.source;
  }
  if (layout.kind !== 'registry') announceFramework({ repository: omniSource.repo, ...(selectedSource?.ref && { ref: selectedSource.ref }) }, omniSource.commit);
  id = releaseId(projectName, new Date(), projectSha, omniSource.commit);
  assertReleaseId(id);
  let releaseRoot = path.join(releasesDirectory, id);
  // A second build in the same minute must never overwrite another run's
  // logs/manifest, or remove its source directory when cleanup runs.
  try { fs.mkdirSync(releaseRoot, { mode: 0o700 }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    releaseRoot = fs.mkdtempSync(releaseRoot + '-');
    id = path.basename(releaseRoot);
  }
  say('preparing the build root', 3);
  where.root = releaseRoot;
  // Every step from here on — clones, installs, builds, the gates — keeps its
  // temporary files where the build removes them (`makeBuildTempDir`). `env`
  // is this build's own copy (`buildEnv` above), never this process's.
  where.tmp ??= makeBuildTempDir();
  env['TMPDIR'] = where.tmp;
  const logs = path.join(releaseRoot, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  if (fs.existsSync(path.join(where.tmp, 'registry.log'))) fs.copyFileSync(path.join(where.tmp, 'registry.log'), path.join(logs, 'registry.log'));
  const srcRoot = path.join(releaseRoot, 'src');
  const plan = planBuildRoot(srcRoot, workspacePath, checkout?.layout, repositoryPath);
  if ('refusal' in plan) throw new Error(plan.refusal);

  // Read at the START: the identity of the omnitron that packs this, not of
  // whatever this checkout has become by the time the build ends. The first
  // release recorded a commit made while it was running.
  const omnitron = await ownIdentity();

  // 1. Clean clones of the two commits.
  say(checkout ? 'cloning project and framework commits' : 'cloning project commit', 5);
  const cloneLog = path.join(logs, 'clone.log');
  const clones: Array<[string, string, string]> = [];
  if (pristineProject) {
    fs.mkdirSync(path.dirname(plan.repositoryDir), { recursive: true });
    try { fs.renameSync(pristineProject, plan.repositoryDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      fs.cpSync(pristineProject, plan.repositoryDir, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
      if (await git(['rev-parse', 'HEAD'], plan.repositoryDir) !== projectSha || await git(['status', '--porcelain'], plan.repositoryDir))
        throw Error('The committed project clone changed while moving to the release filesystem', { cause: error });
      fs.rmSync(pristineProject, { recursive: true });
    }
  } else clones.push([repositoryPath, projectSha, plan.repositoryDir]);
  if (checkout && plan.omniDir && !checkout.source) clones.push([checkout.path, checkout.sha, plan.omniDir]);
  for (const [from, sha, to] of clones) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    await must('clone', step('git', ['clone', '--quiet', '--shared', '--no-checkout', '--', from, to], { cwd: releaseRoot, logFile: cloneLog, timeoutMs: 10 * MINUTE }), cloneLog);
    await must('checkout', step('git', ['checkout', '--quiet', '--detach', sha], { cwd: to, logFile: cloneLog, timeoutMs: 10 * MINUTE }), cloneLog);
  }
  if (checkout?.source && plan.omniDir) omniSource = await checkoutFrameworkSource(plan.omniDir, {
    source: checkout.source, commit: checkout.sha, sourceBase: workspacePath, env, ...(signal && { signal }),
    run: async (command, args, cwd, toolEnv) => must('framework clone', runStep(command, args,
      { cwd, env: toolEnv, logFile: cloneLog, timeoutMs: 10 * MINUTE, ...(signal && { signal }) }), cloneLog).then(() => {}),
  });

  // 2. omni: install, and build what the project links (with what those depend on).
  const builtPackages: Array<{ name: string; distBuiltAt: string }> = [];
  const omniDir = plan.omniDir;
  if (checkout && omniDir) {
    stillWanted();
    say('installing omni', 12);
    const omniInstallLog = path.join(logs, 'install-omni.log');
    await must('omni install', step('pnpm', ['install', '--frozen-lockfile'], { cwd: omniDir, logFile: omniInstallLog, timeoutMs: 30 * MINUTE }), omniInstallLog);
    const linked = checkout.layout.linkedDirs.map((dir) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(omniDir, dir, 'package.json'), 'utf8')) as { name: string };
      return { dir, name: manifest.name };
    });
    say(`building the ${linked.length} omni packages the project links`, 20);
    const omniBuildLog = path.join(logs, 'build-omni.log');
    await must(
      'omni build',
      step('pnpm', ['-r', ...linked.flatMap((l) => ['--filter', `${l.name}...`]), 'run', 'build'], { cwd: omniDir, logFile: omniBuildLog, timeoutMs: 60 * MINUTE }),
      omniBuildLog,
    );
    builtPackages.push(...linked.map(pkg => ({ name: pkg.name, distBuiltAt: distBuiltAt(path.join(omniDir, pkg.dir)) })));
  }

  if (layout.kind === 'vendored') {
    stillWanted();
    say(`reproducing ${layout.packages.length} framework archives from upstream commit ${omniSource.commit}`, 12);
    const logFile = path.join(logs, 'reproduce-framework.log');
    // A project may set environment variables for its own gates. The upstream
    // build uses only the operator's environment and the build's private temp directory.
    const upstreamEnv = buildEnv({ ...process.env, TMPDIR: where.tmp });
    delete upstreamEnv['OMNITRON_ISSUER_SDK_RECEIPT'];
    upstreamEnv['PATH'] = [bin, ...(upstreamEnv['PATH'] ?? '').split(path.delimiter).filter(dir => dir && dir !== bin)].join(path.delimiter);
    registry = await reproduceVendoredFramework(layout.packages, {
      projectDir: workspacePath, projectCommit: projectSha, frameworkCommit: omniSource.commit,
      frameworkSource: selectedSource!, sourceBase: workspacePath,
      scratch: path.join(srcRoot, 'framework-proof'), env: upstreamEnv, accepted: acceptedFrameworkReproductions,
      ...(issuerReceipt !== undefined && { issuerReceipt }),
      onReuse: manifest => say(manifest ? 'rechecked committed SDK archives against serving manifest ' + manifest
        : 'rechecked committed SDK archives against a reproduction by this builder', 19),
      ...(signal ? { signal } : {}),
      run: async (command, args, cwd, toolEnv) => {
        stillWanted();
        await must('reproduce framework', runStep(command, args, {
          cwd, env: toolEnv, logFile, timeoutMs: command === 'git' ? 10 * MINUTE : 60 * MINUTE, ...(signal ? { signal } : {}),
        }), logFile);
      },
    });
    omniSource = registry.source;
  }

  // 3. The project: install, then prove the links landed on the clone.
  stillWanted();
  say(`installing ${projectName}`, 35);
  const projectInstallLog = path.join(logs, 'install-project.log');
  await must('project install', step('pnpm', bundle?.installArgs ?? ['install', '--frozen-lockfile'],
    { cwd: plan.projectDir, logFile: projectInstallLog, timeoutMs: 30 * MINUTE }), projectInstallLog);
  if (omniDir) {
    const links = linkedOutside(plan.projectDir, omniDir, graph.importers);
    if (links.checked === 0) throw new Error(`The install linked no @omnitron-dev package at all — nothing was built against omni. ${projectInstallLog}`);
    if (links.outside.length > 0) {
      throw new Error(
        `${links.outside.length} of ${links.checked} @omnitron-dev links resolve outside the omni clone, so this build would not be the commit it names:\n  ` +
          links.outside.slice(0, 5).join('\n  '),
      );
    }
    say(`${links.checked} @omnitron-dev links resolve inside the omni clone`, 42);
  } else if (registry && layout.kind !== 'linked') {
    const verified = new Set<string>();
    let coreInstalled = false;
    const root = await fs.promises.realpath(plan.projectDir);
    for (const importer of layout.importers) {
      const scope = path.join(root, importer, 'node_modules', '@omnitron-dev');
      if (!fs.existsSync(scope)) continue;
      for (const name of fs.readdirSync(scope)) {
        const directory = fs.realpathSync(path.join(scope, name));
        if (!directory.startsWith(root + path.sep) || !path.relative(root, directory).split(path.sep).includes('node_modules'))
          throw Error('Framework package resolves outside the frozen installation: ' + directory);
        const identity = name + '\0' + directory;
        if (verified.has(identity)) continue;
        await registry.verifyPackage('@omnitron-dev/' + name, directory);
        verified.add(identity);
        if (name === 'omnitron') coreInstalled = true;
      }
    }
    if (!coreInstalled) throw Error('Declare @omnitron-dev/omnitron in a workspace importer so the frozen installation can be verified');
    say(`${verified.size} installed framework packages match their verified archives`, 42);
  }

  // The project's own workspace packages, before anything compiles against
  // them. Five of sample's declare `dist/index.js` as their entry, and a clean
  // clone has no `dist`: measured on the first release, payments failed to
  // build — `@sample/monero-rpc` unresolved, every callback an implicit `any` —
  // while the developer's tree built it from a `dist` left by some earlier
  // build. The `build` gate would have produced them as a side effect and
  // hidden the missing step; the builder does not lean on a gate's side
  // effects, and `--skip-gates` has none.
  if (fs.existsSync(path.join(plan.projectDir, 'packages'))) {
    say(`building ${projectName}'s workspace packages`, 46);
    const packagesLog = path.join(logs, 'build-project-packages.log');
    await must(
      'project packages build',
      step('pnpm', ['-r', '--filter', './packages/**', 'run', '--if-present', 'build'], {
        cwd: plan.projectDir,
        logFile: packagesLog,
        timeoutMs: 30 * MINUTE,
      }),
      packagesLog,
    );
  }

  // 4. The gates.
  //
  // The machine is read on both sides of them. A gate suite's verdict on a
  // loaded machine is a fact about the machine: measured on this master,
  // three builds of ONE commit gave 21/21, 16/21 and 16/21, with a different
  // five red each time and `connect ETIMEDOUT` to containers that were up.
  // Recording the load turns the next hour in a diff into one glance.
  const configDirectory = path.join(plan.repositoryDir, projectPrefix);
  const { loadEcosystemConfig } = await import('../config/loader.js');
  const ecosystem = await loadEcosystemConfig(configDirectory, 'release');
  const config = { ...ecosystem, stacks: resolveProjectStacks(ecosystem, configDirectory, projectName) };
  const targetStack = options.forStack && config.stacks[options.forStack];
  if (options.forStack && !targetStack)
    throw Error('Cannot resolve required checks for stack ' + options.forStack);
  if (options.captureFor && (!targetStack || targetStack.type !== 'remote' || targetStack.nodes?.length !== 1 ||
      targetStack.nodes[0]?.nodeId !== options.captureFor))
    throw Error('The committed stack must declare exactly the requested remote recipient');
  // A rejected Git graph cannot produce a sealed release. Check it before
  // spending a full gate run, and still rebuild it from Git when packing.
  stillWanted();
  const { ArtifactBuilder } = await import('../project/artifact-builder.js');
  const { releaseBuildEntries } = await import('./artifact-volumes.js');
  const { declaredMigrationPrograms } = await import('./migration-programs.js');
  const apps = releaseBuildEntries(config);
  const localApps = apps.filter(app => !app.releaseFrom);
  const migrationPrograms = declaredMigrationPrograms(config, options.forStack);
  const artifactsLog = path.join(logs, 'artifacts.log');
  const builder = new ArtifactBuilder(plan.projectDir, path.join(releaseRoot, 'artifacts'), {
    info: (msg) => fs.appendFileSync(artifactsLog, `${msg}\n`),
  });
  for (const app of localApps) {
    if (!app.bootstrap) continue;
    stillWanted();
    say(`checking recovery inputs for ${app.name}`, 48);
    try {
      await builder.preflightRecovery(app, projectSha, migrationPrograms.get(app.name));
    } catch (cause) {
      throw Error(`${app.name}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }
  stillWanted();
  const testPlan = selectTests?.((targetStack && targetStack.release?.requiredGates) || []);
  if (testPlan) say(`Tests ${mode}: ${testPlan.selected.length} gates selected, ${testPlan.omitted.length} omitted` +
    (testPlan.base ? ' from ' + testPlan.base : ''), 49, { testPlan });
  const loadAtGateStart = os.loadavg() as [number, number, number];
  verifyPackageGates(plan.projectDir, gatePolicy, hasRunner);
  const declaredGates = gatePolicy?.names;
  const packageGates = declaredGates && testPlan ? packageGateSelection(declaredGates, testPlan) : declaredGates;
  let gates: GateOutcome[];
  if (options.skipGates) {
    gates = [{ name: 'gates', status: 'not-run', detail: 'skipped by --skip-gates' }];
    say('gates skipped — recorded as not-run', 80, { gates });
  } else if (packageGates) {
    say('running the workspace release gates', 50);
    gates = await runPackageGates(packageGates, (name, index, timeoutMs) => {
      verifyPackageGates(plan.projectDir, gatePolicy, hasRunner);
      say(`Gate ${index + 1} of ${packageGates.length}: ${name}`, 50 + Math.floor(30 * index / packageGates.length));
      return step('pnpm', ['run', name], {
        cwd: plan.projectDir, logFile: path.join(logs, 'gate-' + index + '-' + name.replaceAll(':','_') + '.log'), timeoutMs,
      });
    }, signal, gatePolicy?.timeoutMs);
    say(`gates: ${gates.filter(g => g.status === 'passed').length} of ${gates.length} passed`, 80, { gates });
  } else if (!hasRunner) {
    gates = [{ name: 'gates', status: 'not-run', detail: `scripts/gates.mjs does not exist at ${projectSha.slice(0, 8)}` }];
    say('no gates script at this commit — recorded as not-run', 80, { gates });
  } else {
    stillWanted();
    say('running the gates', 50);
    const gatesLog = path.join(logs, 'gates.log');
    const r = await step('node', ['scripts/gates.mjs', '--json', `--logs=${path.join(releaseRoot, 'gate-logs')}`,
      ...(testPlan ? ['--only=' + testPlan.selected.join(',')] : [])], {
      cwd: plan.projectDir,
      logFile: gatesLog,
      timeoutMs: 120 * MINUTE,
    });
    gates = gateOutcomesFromGates(r.stdout, r.code, r.timedOut ? 'timed-out' : signal?.aborted || r.code === null ? 'killed' : undefined);
    if (testPlan) gates = checkGateCoverage(gates, testPlan);
    const passed = gates.filter((g) => g.status === 'passed').length;
    say(`gates: ${passed} of ${gates.length} passed`, 80, { gates });
  }

  const machine = {
    cpus: os.cpus().length,
    loadAtGateStart,
    loadAtGateEnd: os.loadavg() as [number, number, number],
  };
  if (machine.loadAtGateEnd[1] > machine.cpus) {
    say(
      `the machine was loaded while the gates ran: ${machine.loadAtGateStart.map((n) => n.toFixed(1)).join(' / ')} → ` +
        `${machine.loadAtGateEnd.map((n) => n.toFixed(1)).join(' / ')} on ${machine.cpus} cores`,
      82,
      { gates },
    );
  }

  stillWanted();

  const provenance = {
    id,
    project: { ...projectSource, ...(projectPrefix ? { directory: projectPrefix } : {}),
      ...(workspace !== projectPrefix && { workspace }) },
    omni: omniSource, target: await (await import('./target-runtime.js')).targetRuntime(),
    gates, omnitron, packages: builtPackages, machine, builtBy: `${os.userInfo().username}@${os.hostname()}`,
    ...(testPlan ? { testPlan } : mode === 'all' && gates.length
      ? { testPlan: { mode, selected: gates.map(gate => gate.name), omitted: [] } as const } : {}),
  };
  const finish = async (products: Pick<ManifestInput, 'artifacts' | 'artifactFailures' | 'importedArtifacts' | 'imports' | 'statics' | 'migrations'>): Promise<BuildOutcome> => {
    const manifest = assembleManifest({ ...provenance, ...products, builtAt: new Date() });
    validateReleaseOrigins(manifest);
    const manifestPath = path.join(releaseRoot, 'manifest.json');
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(manifestJson) > MAX_RELEASE_MANIFEST_BYTES) throw Error('Release manifest exceeds 8 MiB');
    fs.writeFileSync(manifestPath, manifestJson);
    const manifestSha256 = createHash('sha256').update(manifestJson).digest('hex');
    let declarationsSha256: string | undefined;
    if (options.captureFor && options.forStack && readBuildChecks(manifest).exitCode === 0) {
      stillWanted();
      say('capturing portable declarations for ' + options.captureFor, 99);
      const { captureRemoteSource } = await import('./source-capture.js');
      const captured = await captureRemoteSource(projectName, options.forStack, manifest.id, configDirectory,
        releasesDirectory, { nodeId: options.captureFor, manifestSha256 });
      stillWanted();
      declarationsSha256 = captured.declarationsSha256;
    }
    if (!options.keepSource) fs.rmSync(path.join(releaseRoot, 'src'), { recursive: true, force: true });
    const passed = gates.filter(g => g.status === 'passed').length;
    say(`release ${manifest.id} — ${passed} of ${gates.length} gates passed, ${manifest.artifacts.length} artifact(s)`, 100, { gates });
    return { id: manifest.id, root: releaseRoot, manifestPath, manifest, manifestSha256, ...(declarationsSha256 && { declarationsSha256 }),
      ...(bundle && { registryBundleSha256: bundle.sha256 }),
      durationMs: Date.now() - started };
  };

  const qualificationRequired = options.forPublication || options.captureFor || (options.forStack && config.stacks[options.forStack]?.release?.mode === 'required');
  if (!options.skipGates && qualificationRequired && readBuildChecks({ gates }).exitCode !== 0) {
    say('checks did not pass; saving the diagnostic manifest before packing', 98, { gates });
    return finish({ artifacts: [], artifactFailures: [] });
  }

  // 5. The artifacts, by the same builder a deployment uses.
  say('packing artifacts', 84, { gates });
  let integrityFailure: unknown;
  const imported = await importReleaseArtifacts(apps.filter(app => app.releaseFrom), path.join(releaseRoot, 'artifacts'),
    undefined, producerGateRequirements(config, options.forStack));
  const releaseCheckouts = [plan.repositoryDir, ...(plan.omniDir ? [plan.omniDir] : [])];
  const packed = await builder.buildAll(localApps, {
    releaseCheckouts, projectCommit: projectSha, freshRelease: true, env, migrationPrograms,
    ...(registry && { verifyFrameworkPackage: async (name, directory) => {
      try { await registry.verifyPackage(name, directory); }
      catch (error) { integrityFailure = error; throw error; }
    } }),
  });
  if (integrityFailure) throw integrityFailure;

  // 6. The static bundle, for the stack named — built in the clone.
  let statics: StaticsRecord | null = null;
  if (options.forStack) {
    say(`building the static bundle for ${options.forStack}`, 92, { gates });
    statics = await buildStaticsFor(options.forStack, configDirectory, config, releaseRoot, path.join(logs, 'statics.log'),
      { ...ctx, ...(bundle && { bundle }) });
    say(
      statics
        ? `static bundle: ${statics.files} files, ${(statics.bytes / 1024 / 1024).toFixed(1)} MB`
        : `${options.forStack} serves no static bundle`,
      96,
      { gates },
    );
  }

  // 6b. The project's own scripts, at this commit.
  //
  // An attestation runs the release's probes against a stack that is
  // CARRYING the release, on the node. Taking them from the master's working
  // tree would measure one commit's system with another commit's probes; a
  // release that carries them is self-sufficient, and the copy is a
  // megabyte against sixty.
  const scriptsDir = path.join(plan.projectDir, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    fs.cpSync(scriptsDir, path.join(releaseRoot, 'scripts'), { recursive: true });
  }

  // 7. The manifest — with the migrations the release carries, from the clone
  // of its commit, so admission can refuse one that ran and changed.
  const sources = await releaseArtifactSources(plan.projectDir, projectSha, packed.built);
  return finish({
    ...sources,
    artifactFailures: packed.failed,
    importedArtifacts: imported.artifacts,
    imports: imported.imports,
    ...(statics ? { statics } : {}),
  });
}

/** Attach the committed migration inventory without losing any staged proof. */
export async function releaseArtifactSources(workspace: string, commit: string,
  built: readonly import('../project/artifact-builder.js').ArtifactInfo[]) {
  const { releaseMigrationSources } = await import('./migrations.js');
  const packageDirectories = built.map(artifact => {
    if (artifact.sourceDirectory === undefined) throw Error('Missing checked package directory for ' + artifact.app);
    return artifact.sourceDirectory;
  });
  const programs = built.flatMap((artifact, i) => (artifact.migrationPrograms ?? [])
    .map(program => ({ ...program, directory: packageDirectories[i]! })));
  const { migrations, packages } = await releaseMigrationSources(workspace, commit, packageDirectories, programs);
  return {
    artifacts: built.map((artifact, i) => ({ ...artifact, packageSource: packages.get(packageDirectories[i]!)! })),
    migrations,
  };
}
