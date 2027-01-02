#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { FileWatcher } from '@xec-sh/loader/watch';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { parseAllDocuments } from 'yaml';
import { getWantedPackageManager } from '@pnpm/config.reader';
import { frameworkPackage } from './pnpmfile-sdk.js';
import { consumerCommit, consumerObjectId, sameConsumerFormat } from './sdk-git.js';
import { sourceRenewalBase, renewalRegistration } from './source-renewal.js';
import { settledMap, sdkTransitionStatus, describeSdkTransition, sdkTransitionSettled, sdkAdoptionTransition, supersedeSdkTransition,
  prepareSdkTransition, openPreparedSdkTransition, checkPreparedSdkTransition, verifyPreparedRegistrySnapshot, beginSdkTransition, finishSdkTransition, recoverSdkTransition,
  saveSdkBuildCheckpoint, fenceSdkLaunch, acknowledgeSdkLaunch, fenceSdkStop, releaseSdkLaunch,
  reviewedSdkStop, trackSdkFailures, verifySdkInstallation, verifyRuntimeRegistryInstallation } from './sdk-transition.js';
import { sdkStatePath as statePath, prepareSdkState as prepareState, exclusively,
  assertSdkAvailable as assertSourceAvailable, clearSdkSelection as clearSourceSelection,
  sdkWorkspaceIdentity, sdkReuseWorkspaceIdentity, withMigrationSdkLocks } from './sdk-operation.js';
export { releaseTerminalMigrationSdk } from './sdk-operation.js';

const help = `omnitron sdk init [--project-dir PATH]
omnitron sdk prepare [SDK_CHECKOUT] [--project-dir PATH] [--check]
omnitron sdk dev [SDK_CHECKOUT] [--project-dir PATH] [--prepared TOKEN | --reuse-only DIGEST] [--stack NAME [--start-stopped --review DIGEST]] [--no-watch]
omnitron sdk registry [--project-dir PATH] [--stack NAME] [--previous CHECKOUT --registry-artifacts DIR [--previous-registry-artifacts DIR] (--prepare CANDIDATE | [--prepared TOKEN] [--start-stopped] (--check | --review DIGEST))]
omnitron sdk vendored [--project-dir PATH] [--stack NAME] [--previous CHECKOUT [--start-stopped] (--check | --review DIGEST)]
omnitron sdk recover [--project-dir PATH] [--stack NAME]
omnitron sdk adopt --stack NAME [--project-dir PATH] (--check | --review DIGEST)
omnitron sdk reconcile --stack NAME [--project-dir PATH] [--check]
omnitron sdk reattest --stack NAME --revision SHA [--project-dir PATH] [--check | --review DIGEST]
omnitron sdk status [--project-dir PATH] [--stack NAME [--explain | --runtime-review DIGEST]]

init installs the pnpm bridge without resolving registry dependencies.
dev selects the local SDK and watches its sources. Start again without a path to
reuse the selection. --no-watch verifies the selected graph and builds it once if stale.
--stack confirms owner refreshes for watched applications in that local source stack.
--start-stopped binds the owner's first online generations to the SDK during a reviewed
working-tree start. Obtain the digest with stack start PROJECT STACK --dry-run --infrastructure preserve.
Applications declaring watch: false are reported separately. Missing required watchers fail.
status verifies the installed SDK build; --stack also verifies application receipts.
status --stack NAME --explain compares local registry metadata only. It cannot confirm a launch.
status --stack NAME --runtime-review DIGEST verifies an existing stop approval only for a runtime handoff.
prepare --check reports whether a one-shot dev selection would reuse, rebuild or rebind the requested SDK.
Pass its reuseDigest with --reuse-only and --no-watch to require that exact verified installation.
Inspection never builds, installs dependencies or restarts applications.
Selection retains a verified before-image in the development cache before building or installing.
prepare retains it while consumers are serving. Pass its complete token to dev to consume it once.
OMNITRON_DEV_CACHE overrides the shared XDG_CACHE_HOME/~/.cache/omnitron/development default.
recover restores the last retained selection's bytes without rebuilding or installing.
adopt reviews the verified current files of a recoverable selection without restoring its
old dependencies. Application consumers must be stopped before --review; the original
uncertain attempt and its rollback evidence remain in history, never marked successful.
reconcile confirms a durably acknowledged start without starting or restoring anything.
--check only observes its evidence, including legacy attempts with an unknown outcome.
reattest confirms a fresh retained stop and preserve start of one local stack under its
accepted owner and unchanged registry SDK. It never starts applications or installs files.
If the preserve launch changed, use --check and approve its exact digest with --review.
For a static checkout change the accepted owner must have retained an explicit
staticCheckoutFiles list on a watch:false application. Use --check then --review.
Affected source consumers must be stopped; uncertain interrupted writes are never overwritten.
Protected selections require project-owned module directories and virtual stores.
External stores remain inspectable, but cannot be changed without an ownership contract.
registry restores the frozen npm distribution. vendored restores the SDK archives
committed with the project and verifies their installed files. Releases always read Git.
For a replacement, --previous identifies a separate checkout of the old distribution.
For each registry side retain the physical Xec release directory (release.json
and tarballs) and supply --registry-artifacts for the target or
--previous-registry-artifacts for the prior install. Inspect with --check, then
use --review on the stopped consumer. A failed frozen install or verification
restores its dependency bindings. Neither checkout's tracked inputs are replaced.
Retain the previous checkout at its reviewed path while the receipt refers to it.
Restoring bindings alone does not authorize starting a different source revision.
--start-stopped binds a single preserve launch to the review. Confirmed health
failure returns the reviewed consumer to stopped with its previous bindings.
An ambiguous start or stop is never retried and never authorizes a file restore.`;

const scope = '@omnitron-dev/';
// Released hook templates eligible for the explicit, idempotent init upgrade.
const previousBridgeHashes = new Set([
  '28220745dd5d0643c4ac64ef75e7c466a9863741bd23473bbbfccee5c5f7858b',
  '5d68d3ac4deb8f9d525b1db2e020dc1610d2ea49f3892232d982db20341c1735',
]);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
async function optionalJson(file) {
  try {
    return await readJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
async function distributionLock(root) {
  try { return await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const lockIdentity = (distribution) => distribution === null ? null : sha256(distribution);
async function assertDistribution(root, identity) {
  if (lockIdentity(await distributionLock(root)) !== identity)
    throw Error('Distribution lock changed while preparing the development profile');
}
function lockDocuments(distribution) {
  if (distribution === null) return [];
  const documents = parseAllDocuments(distribution);
  for (const document of documents)
    if (document.errors.length) throw Error('Invalid pnpm-lock.yaml: ' + document.errors[0].message);
  return documents;
}
const applicationDocument = (distribution) => lockDocuments(distribution).at(-1)?.toJS() ?? null;

async function restoreDistribution(root, original, owned) {
  if (original === owned) return;
  if (await distributionLock(root) !== owned)
    throw Error('Distribution lock changed outside this SDK operation; its newer contents were preserved');
  const file = path.join(root, 'pnpm-lock.yaml');
  if (original === null) await fs.rm(file);
  else await atomic(file, original);
}

async function bootstrapPackageManager(root, original) {
  const application = applicationDocument(original);
  await assertDistribution(root, lockIdentity(original));
  let failure;
  try { await command('pnpm', ['--version'], root, true); }
  catch (error) { failure = error; }
  const generated = await distributionLock(root);
  if (!isDeepStrictEqual(applicationDocument(generated), application))
    throw Error('Application distribution graph changed during package-manager bootstrap; its newer contents were preserved');
  if (failure) {
    await restoreDistribution(root, original, generated);
    throw failure;
  }
  return generated;
}
async function atomic(file, value, durable = false, createOnly = false) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = await fs.open(tmp, 'wx', 0o600);
    try { await fd.writeFile(value); if (durable) await fd.sync(); }
    finally { await fd.close(); }
    if (createOnly) {
      await fs.link(tmp, file);
      await fs.unlink(tmp);
    } else await fs.rename(tmp, file);
    if (durable) {
      const parent = await fs.open(path.dirname(file), 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

const exec = promisify(execFile);

function nodeEnvironment() {
  // pnpm and its lifecycle scripts must use the Node selected for this CLI.
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  return { ...process.env, [pathKey]: path.dirname(process.execPath) + path.delimiter + (process.env[pathKey] ?? '') };
}

function command(program, args, cwd, capture = false, signal, quiet = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env: nodeEnvironment(),
      shell: false,
      signal,
      stdio: capture ? ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'] : 'inherit',
    });
    let result = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      result += chunk;
    });
    // Abort can emit error before close. Recovery must wait until the writer
    // has actually exited before measuring or restoring its output directories.
    let failure;
    child.on('error', error => { failure = error; });
    child.on('close', (code, sig) =>
      failure ? reject(failure) : code === 0 ? resolve(result.trim()) :
        reject(Object.assign(new Error(`${program} ${args[0]} exited with ${sig ?? code}`), { signal: sig }))
    );
  });
}

const inspectionPnpmOptions = ['--config.pmOnFail=ignore', '--config.ignore-pnpmfile=true', '--config.offline=true'];
async function inspectionPnpm(root, signal, { allowAlternate = true, quiet = false } = {}) {
  // Even `pnpm list` can bootstrap package-manager metadata. Use pnpm's
  // externally managed mode only after checking the selected executable against
  // the project's pin. Never download a package manager during SDK inspection.
  const query = program => command(program, [...inspectionPnpmOptions, '--version'], root, true, signal, quiet);
  const version = await query('pnpm');
  const { pm, warnings } = getWantedPackageManager(await readJson(path.join(root, 'package.json')));
  if (!warnings.length && (!pm || pm.name === 'pnpm' && pm.version === version)) return { program: 'pnpm', version };
  // A second running workspace can pin a different pnpm. Only use an
  // operator-supplied executable for inspection, never a workspace shim,
  // package-manager bootstrap, or a version chosen by the inspected project.
  const alternate = process.env.OMNITRON_SDK_INSPECTION_PNPM;
  if (allowAlternate && !warnings.length && pm?.name === 'pnpm' && alternate) {
    if (!path.isAbsolute(alternate)) throw Error('OMNITRON_SDK_INSPECTION_PNPM must be an absolute executable path');
    const program = await fs.realpath(alternate);
    if (inside(root, program)) throw Error('The inspection pnpm must be outside the inspected workspace');
    const installed = await query(program);
    if (installed === pm.version) return { program, version: installed };
  }
  throw Error('Read-only SDK inspection requires the installed pnpm to match an exact project package-manager pin; ' +
    `selected pnpm ${version}, requested ${pm?.name ?? 'unknown'}@${pm?.version ?? 'unknown'}`);
}
async function inspectionPnpmVersion(root, signal) {
  // Recovery and reuse bind the writer's actual pnpm for both workspaces.
  return (await inspectionPnpm(root, signal, { allowAlternate: false })).version;
}
async function inspectionCommands(root, signal, { quiet = false } = {}) {
  const { program } = await inspectionPnpm(root, signal, { quiet });
  return (args, capture = true) => command(program, [...inspectionPnpmOptions, ...args], root, capture, signal, quiet);
}
async function readOnlyPnpm(root, args, signal, capture = true) {
  const run = await inspectionCommands(root, signal);
  return run(args, capture);
}
async function readPnpmSettings(root, keys, signal, reader) {
  // Only simultaneous reads of the same workspace share a pin check.
  const run = reader ?? await inspectionCommands(root, signal);
  return settledMap(keys, 2, async key => JSON.parse(await run(['--config.lockfile=false', 'config', 'get', key, '--json'])));
}

async function inventory(root, reader) {
  const run = reader ?? await inspectionCommands(root);
  const rows = JSON.parse(
    await run(['--config.lockfile=false', '-r', 'list', '--depth', '-1', '--json'])
  );
  const entries = new Map();
  for (const row of rows) {
    const directory = await fs.realpath(row.path);
    if (!inside(root, directory)) throw Error('Workspace package is outside the selected checkout: ' + directory);
    const manifest = await readJson(path.join(directory, 'package.json'));
    if (!manifest.name) continue;
    if (entries.has(manifest.name)) throw Error('Duplicate workspace package: ' + manifest.name);
    entries.set(manifest.name, { directory, manifest });
  }
  return entries;
}
function frameworkDependencies(manifest, development = false) {
  const dependencies = { ...manifest.peerDependencies, ...manifest.dependencies,
    ...manifest.optionalDependencies, ...(development && manifest.devDependencies) };
  return Object.keys(dependencies).filter(name => name.startsWith(scope) &&
    !(manifest.peerDependenciesMeta?.[name]?.optional && !manifest.dependencies?.[name] &&
      !manifest.optionalDependencies?.[name] && !(development && manifest.devDependencies?.[name]))).sort();
}
async function moduleConfiguration(root, reader) {
  const settings = await readPnpmSettings(root, ['nodeLinker', 'virtualStoreDir'], undefined, reader);
  return { nodeLinker: settings[0] ?? 'isolated', virtualStoreDir: path.resolve(root, settings[1] ?? 'node_modules/.pnpm') };
}
async function workspaceSettings(root) {
  const settings = [];
  for (const file of ['pnpm-workspace.yaml', '.npmrc']) settings.push([file,
    await fs.readFile(path.join(root, file), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; })]);
  return settings;
}
async function consumerInputs(root, consumers) {
  const manifests = [...consumers.values()].map(({ directory, manifest }) => [path.relative(root, directory), manifest])
    .sort(([left], [right]) => left.localeCompare(right));
  return { manifests, settings: await workspaceSettings(root) };
}
async function consumerInputDigest(root, consumers, reader) {
  // Effective pnpm configuration can change module placement independently of workspace files.
  const [inputs, installation] = await settledMap([async () => consumerInputs(root, consumers ?? await inventory(root, reader)),
    () => moduleConfiguration(root, reader)], 2, read => read());
  return sha256(JSON.stringify({ ...inputs, installation }));
}

// Inventory and patch discovery run concurrently. Bind the existing lock's
// importers before reading workspace settings so a manifest edit while pnpm
// enumerates packages cannot become the baseline. Only read regular files
// inside this checkout. pnpm still determines actual workspace membership.
async function importerSnapshot(root, importers) {
  return settledMap(Object.keys(importers).filter(key => key !== '.'), 8, async key => {
    const file = path.resolve(root, key, 'package.json');
    if (!inside(root, file)) return null;
    try {
      const actual = await fs.realpath(file);
      if (!inside(root, actual) || !(await fs.stat(actual)).isFile()) return null;
      return [actual, sha256(await fs.readFile(actual))];
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  });
}

// Only simultaneous reads in one workspace can share a pnpm pin. Reopen
// the reader at every validation, installation and launch boundary.
async function inspectWorkspaceInputs(root, signal, read, validation) {
  const snapshot = async () => [
    await fs.readFile(path.join(root, 'package.json'), 'utf8'),
    validation && await importerSnapshot(root, validation.importers),
    await workspaceSettings(root),
    process.env.OMNITRON_SDK_INSPECTION_PNPM,
  ];
  const before = await snapshot();
  const reader = await inspectionCommands(root, signal);
  const result = await read(reader);
  if (!isDeepStrictEqual(before, await snapshot())) {
    const stage = validation ? ` during ${validation.mode} validation` : '';
    throw Error(`SDK inspection inputs changed${stage}; retry with stable inputs`);
  }
  return result;
}
async function distributionInputDigest(root, signal) {
  return inspectWorkspaceInputs(root, signal, reader => consumerInputDigest(root, undefined, reader));
}
async function desiredProfile(root, source, distribution) {
  const packages = await inventory(source), consumers = await inventory(root);
  for (const { directory } of consumers.values()) {
    const modules = path.join(directory, 'node_modules');
    const present = await fs.lstat(modules).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (present && !inside(root, await fs.realpath(modules)))
      throw Error('SDK installation requires project-owned node_modules; preserve the external dependency directory separately before selecting: ' + modules);
  }
  const links = {}, versions = {};
  function select(name) {
    if (Object.hasOwn(links, name)) return;
    const pkg = packages.get(name);
    if (!pkg) throw Error('SDK checkout does not provide ' + name);
    const manifest = frameworkPackage(name, pkg.directory);
    links[name] = pkg.directory;
    versions[name] = manifest.version;
    for (const dependency of frameworkDependencies(manifest)) select(dependency);
  }
  for (const { manifest } of consumers.values()) for (const name of frameworkDependencies(manifest, true)) {
    if (consumers.has(name)) throw Error('A consumer workspace cannot shadow framework SDK package ' + name);
    select(name);
  }
  if (!Object.keys(links).length) throw Error('The project declares no framework SDK dependencies');
  const names = Object.keys(links).sort();
  return { schema: 1, root, source, lockSha256: lockIdentity(distribution), inputSha256: await consumerInputDigest(root, consumers),
    links: Object.fromEntries(names.map(name => [name, links[name]])), versions: Object.fromEntries(names.map(name => [name, versions[name]])) };
}

/** Both the observer and the writer compare the same complete pnpm profile. */
function rebindReason(active, installed, desired) {
  if (JSON.stringify(installed) !== JSON.stringify(active)) return 'The recorded installation differs from the active selection.';
  if (JSON.stringify(active) === JSON.stringify(desired)) return null;
  if (!active) return 'This project has no active development SDK selection.';
  if (active.source !== desired.source) return 'The requested SDK checkout differs from the active checkout.';
  if (active.lockSha256 !== desired.lockSha256) return 'The consumer distribution lock changed.';
  if (!isDeepStrictEqual(active.links, desired.links) || !isDeepStrictEqual(active.versions, desired.versions))
    return 'The selected framework packages, their locations or versions changed.';
  if (active.inputSha256 !== desired.inputSha256)
    return 'The consumer profile input digest changed. It covers complete workspace package manifests, pnpm settings and the effective installation layout.';
  return 'The recorded SDK selection differs from the requested profile.';
}

async function seedLock(root, dir, distribution) {
  if (applicationDocument(distribution) === null) {
    await fs.rm(path.join(dir, 'pnpm-lock.yaml'), { force: true });
    return;
  }
  const documents = lockDocuments(distribution);
  const app = documents.at(-1);
  const importers = app?.get('importers');
  const prefix = path.relative(dir, root).split(path.sep).join('/');
  for (const entry of importers?.items ?? []) entry.key.value = path.posix.normalize(path.posix.join(prefix, entry.key.value));
  await atomic(path.join(dir, 'pnpm-lock.yaml'), documents.map((doc) => doc.toString()).join('---\n'));
}

async function installDevelopment(root, profile, expectedDistribution = profile.lockSha256) {
  const dir = statePath(root);
  const distribution = await distributionLock(root);
  await assertDistribution(root, expectedDistribution);
  await seedLock(root, dir, distribution);
  // The workspace hook selects the same graph for normal pnpm install, run and exec.
  // Keep an interrupted reinstall distinguishable from its last accepted profile.
  await atomic(path.join(dir, 'install.json'), JSON.stringify({ ...profile, installing: true }, null, 2) + '\n');
  // The package-manager boot document was prepared before capturing the
  // baseline. Use ordinary hook discovery, also used by pnpm run/exec, so the
  // installed pnpmfile receipt matches verifyDepsBeforeRun.
  await command('pnpm', ['install', '--force', '--no-frozen-lockfile', '--config.confirm-modules-purge=false'], root);
  await assertDistribution(root, expectedDistribution);
  await verifyLinks(root, profile);
  await atomic(path.join(dir, 'install.json'), JSON.stringify(profile, null, 2) + '\n');
}
async function configuredPatchPaths(directory, reader) {
  const run = reader ?? await inspectionCommands(directory);
  const value = await run(['--config.lockfile=false', 'config', 'get', 'patchedDependencies', '--json']);
  return JSON.parse(value || 'null') ?? {};
}

async function stageDistributionPatches(root, workspace, shadowRoot, sources) {
  const patches = [];
  if (!Object.keys(sources).length) return patches;
  const targets = await configuredPatchPaths(workspace);
  if (!isDeepStrictEqual(Object.keys(sources).sort(), Object.keys(targets).sort()))
    throw Error('The isolated pnpm workspace resolves different project patches');
  for (const [name, file] of Object.entries(sources)) {
    const source = path.resolve(root, file), target = path.resolve(workspace, targets[name]);
    if (!(await fs.stat(source)).isFile()) throw Error('The configured pnpm patch must be a regular file: ' + name);
    const bytes = await fs.readFile(source), digest = sha256(bytes);
    if (inside(shadowRoot, target)) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
    } else if (source !== target && sha256(await fs.readFile(target)) !== digest) {
      throw Error('The isolated pnpm workspace resolves different patch contents: ' + name);
    }
    patches.push({ name, source, digest });
  }
  return patches;
}

// Development consumers can use a subset of the SDK. pnpm owns the frozen
// importer semantics for both distribution channels.
async function validateDistributionLock(root, distribution, consumers, mode, importers) {
  await assertDistribution(root, lockIdentity(distribution));
  const { inputs, sources, packages } = consumers ? { packages: consumers, inputs: await consumerInputs(root, consumers) }
    : await inspectWorkspaceInputs(root, undefined, async reader => {
      const [packages, sources] = await settledMap([
        () => inventory(root, reader), () => configuredPatchPaths(root, reader),
      ], 2, read => read());
      return { packages, sources, inputs: await consumerInputs(root, packages) };
    }, { mode, importers });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'omnitron-sdk-lock-'));
  let patches;
  try {
    // Even a frozen lockfile-only install may reserialize comments. Validate
    // the same workspace manifests in scratch so inspection cannot write the
    // consumer lock. Relative importers and patch locations retain their layout.
    const shadowRoot = path.join(scratch, 'workspace');
    const workspace = path.join(shadowRoot, path.relative(path.parse(root).root, root));
    await fs.mkdir(workspace, { recursive: true });
    await fs.copyFile(path.join(root, 'package.json'), path.join(workspace, 'package.json'));
    for (const [relative, manifest] of inputs.manifests) {
      if (!relative) continue;
      const directory = path.join(workspace, relative);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest));
    }
    for (const [name, contents] of inputs.settings)
      if (contents !== null) await fs.writeFile(path.join(workspace, name), contents);
    // pnpm 12 records a patch hash in the lock and resolves the patch path
    // from configuration. Its frozen check must read the same patch bytes.
    patches = await stageDistributionPatches(root, workspace, shadowRoot, sources ?? await configuredPatchPaths(root));
    await fs.writeFile(path.join(workspace, 'pnpm-lock.yaml'), distribution);
    // pnpm owns effective manifest semantics (overrides, catalogs, patches and
    // relative file references). A dry-run is insufficient: it exits zero even
    // when it reports changes to a frozen lock. Frozen + lockfile-only validates
    // without installing. Trust-lockfile skips a new supply-chain policy lookup,
    // not frozen importer/config checks. SDK inspection separately verifies the
    // installed framework's integrity and receipts.
    // Keep any package-manager cache/state writes outside the consumer.
    await readOnlyPnpm(workspace, ['install', '--frozen-lockfile', '--lockfile-only', '--lockfile-dir', workspace,
      '--offline', '--frozen-store', '--trust-lockfile',
      '--ignore-scripts', '--config.ignoreManifestCheck=false',
      '--config.dryRun=false', '--config.lockfile=true', '--config.cacheDir=' + path.join(scratch, 'cache'),
      '--state-dir', path.join(scratch, 'state')]);
    if (!isDeepStrictEqual(inputs, await consumerInputs(root, await inventory(root))))
      throw Error(`Consumer manifests or pnpm configuration changed during ${mode} validation; retry with stable inputs`);
  } catch (error) {
    throw new Error(`Frozen ${mode} lock validation failed: the lock is stale or cannot be verified. ` +
      `${error.message}. Check the pnpm diagnostic and use a supported pnpm with a current distribution lock. ` +
      'Custom manifest hooks are not executed by SDK validation.', { cause: error });
  } finally {
    try { await assertDistribution(root, lockIdentity(distribution)); }
    finally { await fs.rm(scratch, { recursive: true, force: true }); }
  }
  return { inputs, patches, packages };
}

async function committedSdkFile(root, head, file) {
  return (await exec('git', ['--no-replace-objects', 'show', head + ':./' + file],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

async function distributionChannel(root, graph, runtimeRevision) {
  const manifest = await fs.readFile(path.join(root, 'package.json'), 'utf8');
  const working = JSON.parse(manifest).omnitron?.release?.frameworkInput;
  const head = runtimeRevision ?? await checkoutRevision(root);
  let policy;
  if (runtimeRevision !== undefined) {
    // A runtime handoff reads the installed SDK's historical inputs. A new
    // policy in the live manifest cannot choose a different verification path.
    if (await committedSdkFile(root, head, 'package.json') !== manifest)
      throw Error('The working SDK manifest differs from the reviewed registry installation');
  } else if (typeof head === 'string' && (await exec('git', ['--no-replace-objects', 'ls-tree', head, '--', 'package.json'], { cwd: root })).stdout)
    policy = JSON.parse(await committedSdkFile(root, head, 'package.json')).omnitron?.release?.frameworkInput;
  if (policy !== undefined && policy !== working) throw Error('The working SDK distribution policy differs from the committed project');
  if (working !== undefined && working !== 'registry' && working !== 'vendored') throw Error('Unsupported omnitron.release.frameworkInput');
  const fileKey = Object.keys(graph?.packages ?? {}).find(key => key.startsWith(scope) && key.includes('@file:'));
  return { mode: policy ?? working ?? (typeof head === 'string' && fileKey ? 'vendored' : 'registry'), head, fileKey };
}

async function distributionBaseline(root, distribution, inventoryEntries, required, channel, registryArtifacts, previous = false,
  { archiveScope, runtimeRevision } = {}) {
  if (distribution === null) throw Error('No distribution lock is available. Restore the project lock before selecting its SDK distribution.');
  const graph = applicationDocument(distribution);
  if (!graph) throw Error('The distribution lock contains package-manager metadata only; restore the application lock before selecting its SDK distribution.');
  const { importers = {}, packages = {}, snapshots = {} } = graph;
  const { mode, head, fileKey } = channel ?? await distributionChannel(root, graph, runtimeRevision);
  if (required && required !== mode) throw Error(`This project uses the ${mode} SDK distribution. Use sdk ${mode} to restore it.`);
  if (mode === 'vendored' && (typeof head !== 'string' || !fileKey || await committedSdkFile(root, head, 'pnpm-lock.yaml') !== distribution))
    throw Error('Vendored SDK installation requires a committed file: lockfile matching the working tree');
  const { inputs, patches, packages: consumers } = await validateDistributionLock(root, distribution, inventoryEntries, mode, importers);
  let proof;
  if (mode === 'vendored') {
    if (registryArtifacts !== undefined) throw Error('Vendored SDKs use only committed archives');
    const { inspectVendoredSdk } = await import('../dist/release/vendored-sdk.js');
    proof = await inspectVendoredSdk(root, distribution, head);
  } else if (fileKey) {
    throw Error('Distribution lock must resolve a registry archive for ' + fileKey.split('@file:')[0]);
  } else if (registryArtifacts !== undefined) {
    if (typeof head !== 'string' || await committedSdkFile(root, head, 'pnpm-lock.yaml') !== distribution)
      throw Error('A registry SDK replacement requires the exact committed lock');
    const registry = await import('../dist/release/vendored-sdk.js');
    if (previous && patches.length === 1 && patches[0].name.startsWith('@omnitron-dev/prism@')) {
      await verifyDistributionCheckout(root, head);
      proof = await registry.inspectPreviousRegistrySdk(root, distribution, head, registryArtifacts, patches[0]);
    } else {
      proof = await registry.inspectRegistrySdk(root, distribution, head, registryArtifacts, archiveScope);
    }
  }
  const result = new Map(), sections = ['dependencies', 'devDependencies', 'optionalDependencies'];
  for (const { directory, manifest } of consumers.values()) {
    const key = path.relative(root, directory).split(path.sep).join('/') || '.';
    const importer = importers[key];
    if (!importer) throw Error('Distribution lock has no importer for ' + key);
    for (const name of frameworkDependencies(manifest, true)) {
      const entry = sections.map(section => importer[section]?.[name]).find(Boolean);
      const version = typeof entry?.version === 'string' ? entry.version.split('(')[0] : '';
      const archive = packages[name + '@' + version];
      if (!archive || (mode !== 'vendored' && /^(?:link:|file:|workspace:)/.test(version)) || archive.resolution?.type ||
          !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(archive.resolution?.integrity ?? ''))
        throw Error('Distribution lock must resolve a ' + mode + ' archive for ' + name);
      result.set(key + '\0' + name, { version: mode === 'vendored' ? archive.version : version, locator: version, importer: key, entry, resolution: archive.resolution });
    }
  }
  return { root, mode, imports: result, graph: { importers, packages, snapshots }, proof, distribution, inputs, patches, consumers };
}

async function verifyDistributionInputs(root, baseline, runtimeRevision) {
  await assertDistribution(root, lockIdentity(baseline.distribution));
  if (!isDeepStrictEqual(baseline.inputs, await consumerInputs(root, await inventory(root))))
    throw Error('Consumer manifests or pnpm configuration changed during SDK verification');
  for (const { name, source, digest } of baseline.patches) {
    if (sha256(await fs.readFile(source)) !== digest) throw Error('Project patch changed during SDK verification: ' + name);
  }
  if (baseline.proof) {
    await baseline.proof.verifyWorkingArchives();
    if ((runtimeRevision ?? await checkoutRevision(root)) !== baseline.proof.projectCommit)
      throw Error('The committed vendored SDK baseline changed during verification');
  }
}

async function physicalInstallationDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory) !== directory)
    throw Error('pnpm installation requires a physical directory: ' + directory);
  return directory;
}

async function readInstallationReceipt(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(file) !== file)
    throw Error('pnpm installation requires a physical receipt file: ' + file);
  return fs.readFile(file, 'utf8');
}

async function registryInstallation(root) {
  const modules = await physicalInstallationDirectory(path.join(root, 'node_modules'));
  const { nodeLinker, virtualStoreDir: configured } = await moduleConfiguration(root);
  const documents = lockDocuments(await readInstallationReceipt(path.join(modules, '.modules.yaml')));
  const receipt = documents.length === 1 ? documents[0].toJS() : null;
  if (!['isolated', 'hoisted'].includes(nodeLinker) || receipt?.nodeLinker !== nodeLinker ||
      typeof receipt?.virtualStoreDir !== 'string' ||
      path.resolve(modules, receipt.virtualStoreDir) !== configured)
    throw Error('pnpm installation receipt does not match the configured nodeLinker and virtualStoreDir; run pnpm install for these settings');
  const store = await physicalInstallationDirectory(configured);
  const lock = applicationDocument(await readInstallationReceipt(path.join(store, 'lock.yaml')));
  if (!lock?.importers || !lock?.packages) throw Error('pnpm installed lock receipt is missing its application graph');
  return { nodeLinker, modules, store, lock };
}

// pnpm can hoist a direct dependency to an ancestor of its importer. Check
// the nearest installed copy, within this workspace, just as Node will use it.
async function installedWorkspacePackage(root, importer, name) {
  for (let directory = importer; inside(root, directory); directory = path.dirname(directory)) {
    const candidate = path.join(directory, 'node_modules', name);
    const entry = await fs.lstat(candidate).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (entry) return fs.realpath(candidate);
    if (directory === root) break;
  }
  throw Error('Workspace dependency ' + name + ' is not installed for ' + importer);
}

async function verifyLinks(root, profile, importers, baseline, { runningPeer = false, runtimeRevision } = {}) {
  importers ??= await inventory(root);
  const locked = profile ? null : baseline ?? await distributionBaseline(root, await distributionLock(root), importers);
  const installed = profile ? null : await registryInstallation(root);
  const moduleRoots = new Set();
  if (runningPeer || locked?.proof) {
    if (runningPeer && !inside(root, installed.store))
      throw Error('The virtual store is outside the verified workspace');
    moduleRoots.add(installed.nodeLinker === 'hoisted' ? installed.modules : installed.store);
    const frameworkRows = entries => Object.fromEntries(Object.entries(entries ?? {}).filter(([name]) => name.startsWith(scope)));
    for (const section of ['packages', 'snapshots']) {
      if (!isDeepStrictEqual(frameworkRows(installed.lock[section]), frameworkRows(locked.graph[section])))
        throw Error('pnpm installed framework ' + section + ' differ from the committed ' + locked.mode + ' lock');
    }
  }
  let verified = 0;
  for (const { directory, manifest } of importers.values()) {
    if ((runningPeer || locked?.proof) && installed.nodeLinker === 'hoisted') {
      const modules = path.join(directory, 'node_modules');
      if (await fs.lstat(modules).catch(error => { if (error.code !== 'ENOENT') throw error; }))
        moduleRoots.add(await physicalInstallationDirectory(modules));
    }
    for (const name of frameworkDependencies(manifest, true)) {
      const actual = await installedWorkspacePackage(root, directory, name);
      if (!profile) {
        const identity = await readJson(path.join(actual, 'package.json'));
        const key = path.relative(root, directory).split(path.sep).join('/') || '.';
        const expected = locked.imports.get(key + '\0' + name);
        if (!expected) throw Error('Missing distribution binding for ' + key + ': ' + name);
        const importer = installed.lock.importers[expected.importer];
        const entry = ['dependencies', 'devDependencies', 'optionalDependencies'].map(section => importer?.[section]?.[name]).find(Boolean);
        if (!isDeepStrictEqual(entry, expected.entry) || !isDeepStrictEqual(
          installed.lock.packages[name + '@' + expected.locator]?.resolution, expected.resolution
        )) throw Error('pnpm installed lock receipt does not match the distribution lock for ' + name);
        // Isolated pnpm stores may live on a separate volume. Their configured
        // physical identity and installed lock must agree with pnpm's receipt.
        // Hoisted packages remain in this workspace's real modules directories.
        let contained = inside(installed.store, actual);
        if (installed.nodeLinker === 'hoisted') {
          contained = inside(installed.modules, actual);
          if (!contained) {
            const localModules = path.join(directory, 'node_modules');
            if (inside(localModules, actual)) {
              await physicalInstallationDirectory(localModules);
              contained = true;
            }
          }
        }
        if (
          identity.name !== name ||
          identity.version !== expected.version || !contained
        )
          throw Error((locked.mode === 'vendored' ? 'Vendored' : 'Registry') + ' installation does not match the distribution lock for ' + name);
      } else if (actual !== profile.links[name])
        throw Error(`${manifest.name} resolves ${name} from ${actual}, expected ${profile.links[name]}`);
      verified++;
    }
  }
  if (profile) for (const [name, directory] of Object.entries(profile.links)) {
    if (!inside(profile.source, directory) || await fs.realpath(directory) !== directory)
      throw Error('Invalid Omnitron SDK package location for ' + name);
    const manifest = frameworkPackage(name, directory, profile.versions?.[name]);
    for (const dependency of frameworkDependencies(manifest)) {
      const actual = await installedWorkspacePackage(profile.source, directory, dependency);
      if (actual !== profile.links[dependency])
        throw Error(`${name} resolves ${dependency} from ${actual}, expected ${profile.links[dependency]}`);
    }
  }
  if (locked?.proof) await locked.proof.verifyInstallation([...importers.values()], [...moduleRoots], locked.graph, root);
  else if (runningPeer) {
    const { isolatedFrameworkPackages } = await import('../dist/release/vendored-sdk.js');
    const packages = await isolatedFrameworkPackages(root, [...importers.values()], [...moduleRoots], locked.graph);
    for (const { metadata: { name, version } } of packages) {
      const entry = locked.graph.packages[name + '@' + version];
      if (entry?.resolution?.type || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(entry?.resolution?.integrity ?? ''))
        throw Error('Running framework dependency lacks a locked registry archive: ' + name);
    }
  }
  if (locked) await verifyDistributionInputs(locked.root, locked, runtimeRevision);
  return verified;
}

const buildArguments = (names) => ['exec', 'turbo', 'run', 'build', ...[...names].sort().map(name => '--filter=' + name + '...')];

async function buildPlan(source, names, signal) {
  // Ask the same graph/cache engine that performs the build. Do not substitute
  // a second file scanner or let pnpm repair dependencies during inspection.
  // A dry plan only consumes task hashes and declarations. Even a read-only
  // Turbo cache creates its directory, so point it at the existing checkout.
  const plan = JSON.parse(await readOnlyPnpm(source,
    ['--config.verifyDepsBeforeRun=false', ...buildArguments(names), '--dry=json', '--cache=local:r', '--cache-dir=.'], signal));
  if (typeof plan.turboVersion !== 'string' || !Array.isArray(plan.tasks))
    throw Error('Turbo did not report a verifiable SDK build graph');
  return plan;
}

function planInputs(plan, names) {
  return Object.fromEntries([...names].sort().map(name => {
    const tasks = plan.tasks.filter(task => task.taskId === name + '#build');
    if (tasks.length !== 1 || typeof tasks[0].hash !== 'string' || !/^[a-f0-9]+$/.test(tasks[0].hash))
      throw Error('Turbo did not report a concrete build input hash for ' + name);
    if (typeof tasks[0].command !== 'string' || !tasks[0].command || tasks[0].command === '<NONEXISTENT>')
      throw Error('Turbo did not report a build command for ' + name);
    return [name, { turbo: plan.turboVersion, node: process.version, platform: process.platform,
      arch: process.arch, hash: tasks[0].hash }];
  }));
}

async function buildInputs(source, names, signal) {
  return planInputs(await buildPlan(source, names, signal), names);
}

async function watchGraph(profile, signal) {
  const { source } = profile;
  const plan = await buildPlan(source, Object.keys(profile.links), signal);
  const roots = new Map([[source, false]]);
  const declared = [];
  const files = Object.keys(plan.globalCacheInputs?.files ?? {}).map(file => path.resolve(source, file));
  const ignored = [];
  function add(directory, recursive) {
    if (!inside(source, directory)) throw Error('SDK watching requires build inputs inside its checkout: ' + directory);
    roots.set(directory, recursive || roots.get(directory) || false);
  }
  function patternRoot(pattern, base, global = false) {
    if (typeof pattern !== 'string') throw Error('Turbo reported an invalid SDK input pattern');
    if (pattern.startsWith('!') || pattern === '$TURBO_DEFAULT$') return;
    const expanded = pattern.replaceAll('$TURBO_ROOT$', source);
    const wildcard = expanded.search(/[*?[\]{}()]/);
    const prefix = wildcard === -1 ? expanded : expanded.slice(0, wildcard);
    const slash = prefix.lastIndexOf('/');
    const directory = path.resolve(base, prefix.slice(0, slash + 1) || '.');
    const remaining = expanded.slice(slash + 1);
    const recursive = wildcard !== -1 && (remaining.includes('/') || remaining.includes('**'));
    // An unbounded global pattern can include caches and build outputs. Refuse
    // that watch scope instead of silently excluding declared build inputs.
    if (global && directory === source && recursive)
      throw Error('SDK watching requires a bounded directory for global input pattern: ' + pattern);
    add(directory, recursive);
    declared.push([directory, recursive]);
  }
  const configuration = await readJson(path.join(source, 'turbo.json'));
  for (const pattern of configuration.globalDependencies ?? []) patternRoot(pattern, source, true);
  for (const task of plan.tasks) {
    if (typeof task.directory !== 'string') throw Error('Turbo did not report an SDK task directory');
    const directory = path.resolve(source, task.directory);
    add(directory, true);
    ignored.push(...['node_modules', '.git', '.turbo', '.pnpm-store'].map(name => path.join(directory, name) + path.sep));
    for (const pattern of task.resolvedTaskDefinition?.inputs ?? []) patternRoot(pattern, directory);
    files.push(...Object.keys(task.inputs ?? {}).map(file => path.resolve(directory, file)));
    for (const output of task.outputs ?? []) {
      const prefix = output.split(/[*?[\]{}()]/, 1)[0];
      if (prefix.endsWith('/') && !output.startsWith('!')) ignored.push(path.resolve(directory, prefix) + path.sep);
    }
  }
  for (const file of files) {
    if (!inside(source, file)) throw Error('SDK watching requires build inputs inside its checkout: ' + file);
  }
  // A missing static glob directory cannot be observed nonrecursively by Xec.
  // Require it explicitly; new files and subdirectories inside existing roots
  // are then discovered by polling without native notification support.
  for (const directory of roots.keys()) {
    if (await fs.realpath(directory).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }) !== directory) throw Error('SDK watch input directory must exist and be physical: ' + directory);
  }
  ignored.push(...['node_modules', '.git', '.turbo', '.pnpm-store'].map(name => path.join(source, name) + path.sep));
  if (await fs.lstat(path.join(source, '.git')).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) {
    const entries = await command('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], source, true, signal);
    ignored.push(...entries.split('\0').filter(file => file.endsWith('/')).map(file => path.resolve(source, file) + path.sep));
  }
  // Turbo may explicitly include a gitignored file or output. Such declared
  // inputs take precedence over polling exclusions.
  const ignore = [...new Set(ignored)].filter(pattern => !files.some(file => inside(pattern, file)) &&
    !declared.some(([directory, recursive]) => inside(pattern, directory) || recursive && inside(directory, pattern))).sort();
  const directories = [...roots].filter(([directory]) => ![...roots].some(([parent, recursive]) =>
    parent !== directory && recursive && inside(parent, directory))).sort(([left], [right]) => left.localeCompare(right));
  return { inputs: planInputs(plan, Object.keys(profile.links)), directories, ignore };
}

async function verifyInputs(profile, inputs, signal) {
  const current = await buildInputs(profile.source, Object.keys(inputs), signal);
  const changed = Object.keys(inputs).filter(name => !isDeepStrictEqual(inputs[name], current[name]));
  if (changed.length)
    throw Error('SDK build inputs changed for ' + changed.join(', ') + '; run sdk dev to rebuild before confirming readiness');
}

async function currentSourceInstallation(source, signal, options = []) {
  try {
    // A parent pnpm script exports a recursion guard; this probe owns the
    // check, but never repairs dependencies before retaining their before-image.
    await exec('pnpm', [...options, '--reporter=ndjson', 'exec', process.execPath, '--version'], {
      cwd: source, env: { ...nodeEnvironment(), pnpm_config_verify_deps_before_run: 'error' }, signal,
    });
    return true;
  } catch (error) {
    if (error.code === 1 && error.stderr?.split('\n').some(line => {
      try {
        const event = JSON.parse(line);
        return event.name === 'pnpm' && event.code === 'ERR_PNPM_VERIFY_DEPS_BEFORE_RUN';
      } catch { return false; }
    })) return false;
    throw error;
  }
}

// A comparison with hooks disabled cannot attest the result of an arbitrary
// source hook. The writer still uses the source's full pnpm configuration.
async function sourceHasPnpmHooks(source, signal) {
  for (const name of ['.pnpmfile.mjs', '.pnpmfile.cjs', '.pnpmfile.js']) {
    if (await fs.lstat(path.join(source, name)).catch(error => {
      if (error.code === 'ENOENT') return null; throw error;
    })) return true;
  }
  const configured = await readPnpmSettings(source, ['pnpmfile', 'globalPnpmfile', 'configDependencies'], signal);
  return configured.some(value => value && (typeof value !== 'object' || Object.keys(value).length > 0));
}

async function build(profile, names, signal, locked = false) {
  if (!names.length) throw Error('No development SDK packages selected for building');
  const source = profile.source;
  const dir = await prepareState(source);
  const execute = async () => {
    if (!locked) {
      await assertSourceAvailable(source);
      await assertSourceAvailable(profile.root);
      await requireSdkMutationAuthority();
    }
    // pnpm's implicit pre-script install only warns on failure. Ask pnpm to
    // check its installation first, then require a successful frozen repair.
    if (!await currentSourceInstallation(source, signal)) {
      await command('pnpm', ['install', '--frozen-lockfile'], source, false, signal);
    }
    const inputs = await buildInputs(source, names, signal);
    // Keep pnpm's effective configuration identical for the dry graph and the
    // actual run, including any configuration variables declared as task inputs.
    await readOnlyPnpm(source, ['--config.verifyDepsBeforeRun=false', ...buildArguments(names)], signal, false);
    const hashes = {};
    for (const name of names) hashes[name] = await buildDigest(profile.links[name]);
    await verifyInputs(profile, inputs, signal);
    return { inputs, hashes };
  };
  return locked ? execute() : exclusively(dir, execute, signal);
}

async function profileStatus(root) {
  const active = await optionalJson(path.join(statePath(root), 'active.json'));
  if (active && (active.schema !== 1 || active.root !== root || typeof active.source !== 'string'))
    throw Error('Invalid local SDK selection');
  return active;
}

class InterruptedSdkSelection extends Error {}

async function assertSelectedProfile(root, active) {
  const selected = await optionalJson(path.join(statePath(root), 'install.json'));
  if (JSON.stringify(selected) !== JSON.stringify(active))
    throw new InterruptedSdkSelection('An SDK switch was interrupted. Run sdk dev to complete it, or restore the frozen distribution with sdk registry or sdk vendored.');
}

/** Read real inputs without importing an application, installing, building or
 * creating SDK state. Holds/SQLite files are operational and never change this
 * evidence, so the owner can re-inspect while holding its own migration. */
export async function inspectMigrationSdk(projectDirectory) {
  const root = await fs.realpath(projectDirectory);
  const profile = await profileStatus(root);
  if (!isDeepStrictEqual(profile, await optionalJson(path.join(statePath(root), 'install.json'))))
    throw Error('An SDK selection is interrupted; resolve it before reviewing migrations');
  const source = profile ? await fs.realpath(profile.source) : null;
  if (source && (source !== profile.source || inside(root, source) || inside(source, root)))
    throw Error('Migration SDK bindings require separate physical project and source workspaces');
  const workspaces = await Promise.all([root, ...(source ? [source] : [])].map(sdkWorkspaceIdentity));
  const inputs = [];
  for (const directory of workspaces.map(item => item.root)) {
    // Development profiles use the same canonical importer discovery as SDK
    // selection. Registry imports are verified by the owner's installed graph.
    const consumers = profile ? await inventory(directory) : new Map();
    const files = {};
    for (const file of ['package.json', 'pnpm-lock.yaml', '.pnpmfile.mjs', '.omnitron/dev-sdk/active.json',
      '.omnitron/dev-sdk/install.json', '.omnitron/dev-sdk/built.json']) {
      const bytes = await fs.readFile(path.join(directory, file)).catch(error => {
        if (error.code === 'ENOENT') return null; throw error;
      });
      files[file] = bytes === null ? null : sha256(bytes);
    }
    inputs.push({ root: directory, files, inputs: await consumerInputs(directory, consumers) });
  }
  if (profile && !isDeepStrictEqual(profile, await desiredProfile(root, source, await distributionLock(root))))
    throw Error('Development SDK inputs differ from the selected profile; resolve the selection before migrations');
  return { root, source, workspaces, bindings: profile?.links ?? {}, inputsSha256: sha256(JSON.stringify({ profile, inputs })) };
}

export async function withMigrationSdk(projectDirectory, reference, body) {
  const inspected = await inspectMigrationSdk(projectDirectory);
  return withMigrationSdkLocks(inspected.workspaces, reference, async hold => {
    const current = await profileStatus(inspected.root);
    if ((current?.source ?? null) !== inspected.source)
      throw Error('SDK source selection changed before migration admission');
    return body(hold);
  });
}

async function requireApplicationRuntime(client, capabilities = {}) {
  const { assertExecutionCapabilities } = await import('@omnitron-dev/omnitron/operations');
  const status = await client.status();
  assertExecutionCapabilities(status.execution?.ownerCapabilities,
    { applicationRuntimeResolution: 2, ...capabilities }, 'Development SDK activation');
  if (status.execution.connection?.status !== 'connected')
    throw Error('Development SDK activation requires a current execution owner observation; restore the owner connection first');
  const runtime = status.execution.ownerRuntime;
  if (!runtime || ['node', 'abi', 'platform', 'arch'].some((key) => typeof runtime[key] !== 'string' || !runtime[key]))
    throw Error('Execution owner did not report its Node runtime. Prepare an owner transition before switching the development SDK');
  if (runtime.abi !== process.versions.modules || runtime.platform !== process.platform || runtime.arch !== process.arch)
    throw Error(`Development SDK Node ${process.version} (ABI ${process.versions.modules}, ${process.platform}/${process.arch}) ` +
      `is incompatible with owner Node ${runtime.node} (ABI ${runtime.abi}, ${runtime.platform}/${runtime.arch}). ` +
      'Run omnitron sdk with the owner-compatible Node before installing or building native dependencies');
  await (await client.service('OmnitronProject')).assertSdkMutable();
}

async function hasSdkOwnerSocket() {
  // An explicit endpoint requires an owner observation even if its socket is
  // currently missing. Never interpret a disconnected chosen owner as standalone.
  if (process.env.OMNITRON_SOCKET !== undefined) return true;
  const socket = path.join(process.env.OMNITRON_HOME ?? path.join(os.homedir(), '.omnitron'), 'daemon.sock');
  return !!await fs.lstat(socket).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
}
async function requireSdkMutationAuthority() {
  if (!await hasSdkOwnerSocket()) return;
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await import('@omnitron-dev/omnitron/operations');
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try { await requireApplicationRuntime(client); } finally { await client.disconnect(); }
}

async function localStack(root, stack, capabilities) {
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await import('@omnitron-dev/omnitron/operations');
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const projects = await client.service('OmnitronProject');
    const candidates = [];
    for (const p of await projects.listProjects())
      if ((await fs.realpath(p.path).catch(() => null)) === root) candidates.push(p);
    if (candidates.length !== 1) throw Error('Expected exactly one registered project for ' + root);
    const project = candidates[0];
    const state = await projects.getStack({ project: project.name, stack });
    if (state.type !== 'local' || state.selectedRelease || state.config.watch === false)
      throw Error('SDK refresh requires an unpinned local development stack with watching enabled');
    await requireApplicationRuntime(client, { sourceRefresh: 1, ...capabilities });
    return { client, state, project: project.name, configurations: project.configurations };
  } catch (error) {
    await client.disconnect();
    throw error;
  }
}

async function requireStopped(root, stack) {
  if (!stack && !await hasSdkOwnerSocket()) return;
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await import('@omnitron-dev/omnitron/operations');
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service('OmnitronProject');
    let found = false;
    let sourceStack = false;
    for (const project of await service.listProjects()) {
      if ((await fs.realpath(project.path).catch(() => null)) !== root) continue;
      for (const active of await service.listStacks({ project: project.name })) {
        if (active.type !== 'local' || active.selectedRelease) continue;
        sourceStack = true;
        if (active.name === stack) found = true;
        if (active.apps.some((app) => !['stopped', 'offline', 'not-started'].includes(app.status)))
          throw Error(`Stop ${project.name}/${active.name} before switching its working-tree dependencies`);
      }
    }
    if (stack && !found) throw Error('No local source stack named ' + stack + ' is registered for this checkout');
    if (sourceStack) await requireApplicationRuntime(client);
  } finally {
    await client.disconnect();
  }
}

// A configuration below the project may inherit its frozen installation.
// Never infer that from the absence of an active development profile alone.
async function verifyInheritedConfiguration(base, directory) {
  if (!inside(base, directory)) throw Error('Running configuration is outside its workspace');
  for (; directory !== base; directory = path.dirname(directory)) {
    for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.pnpmfile.mjs',
      '.pnpmfile.cjs', '.pnpmfile.js', 'node_modules', '.omnitron/dev-sdk']) {
      const entry = await fs.lstat(path.join(directory, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (entry) throw Error('Running configuration has a separate dependency binding at ' + directory);
    }
  }
}

async function verifyDistributionConsumer(base, configurations, running) {
  for (const stack of running) {
    const scope = stack.runtimeScope?.project;
    const matches = configurations.filter(item => item.runtimeProject === scope);
    if (!scope || matches.length !== 1) throw Error('Missing or ambiguous running configuration');
    await verifyInheritedConfiguration(base, await fs.realpath(matches[0].path));
  }
  const revision = await checkoutRevision(base);
  const distribution = await distributionLock(base);
  if (typeof revision !== 'string' || !distribution ||
      await committedSdkFile(base, revision, 'pnpm-lock.yaml') !== distribution)
    throw Error('A running consumer must use its committed SDK lock');
  const sdk = await inspectSdkBindings(base, undefined, { runningPeer: true });
  if (!['vendored', 'registry'].includes(sdk.mode) || !sdk.verifiedImports)
    throw Error('No verified project SDK archives');
  if (await checkoutRevision(base) !== revision || await distributionLock(base) !== distribution)
    throw Error('The running consumer revision or lock changed during verification');
}

async function verifyRunningConsumers(root, source, preview = false, retired) {
  const protectedDirectories = retired ? [root, source, retired] : [root, source];
  const overlaps = directory => protectedDirectories.some(target => inside(target, directory) || inside(directory, target));
  const { createDaemonClient, LONG_REQUEST_TIMEOUT } = await import('@omnitron-dev/omnitron/operations');
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    await requireApplicationRuntime(client);
    const service = await client.service('OmnitronProject');
    for (const project of await service.listProjects()) {
      const running = (await service.listStacks({ project: project.name })).filter(item => item.type === 'local' &&
        !item.selectedRelease && item.apps.some(app => !['stopped', 'offline', 'not-started'].includes(app.status)));
      if (!running.length) continue;
      const base = await fs.realpath(project.path);
      if (preview && base === root) continue;
      const configurations = project.configurations ?? [];
      const directories = new Set([project.path, ...configurations.map(item => item.path)]);
      let needsProof = false;
      for (const directory of directories) {
        const physical = await fs.realpath(directory);
        const selected = await profileStatus(physical);
        if (overlaps(physical) || selected && (overlaps(await fs.realpath(selected.source)) || Object.values(selected.links).some(overlaps)))
          throw Error(`Stop ${project.name}/${running.map(item => item.name).join(', ')} before changing shared SDK outputs`);
        if (selected) await verifyLinks(physical, selected);
        else needsProof = true;
      }
      if (needsProof) {
        try { await verifyDistributionConsumer(base, configurations, running); }
        catch (error) {
          throw Error('Cannot prove SDK isolation for running project ' + project.name + ': ' + error.message, { cause: error });
        }
      }
    }
  } finally { await client.disconnect(); }
}

async function requireSourceStopped(root, source, stack, retired) {
  await requireStopped(root, stack);
  if (stack || await hasSdkOwnerSocket()) await verifyRunningConsumers(root, source, false, retired);
}

async function recordedStores(directory) {
  const stores = [];
  // The development hook moves lockfileDir and its installed graph to the
  // selection directory while importer links remain at the workspace root.
  for (const modules of [path.join(directory, 'node_modules'), path.join(statePath(directory), 'node_modules')]) {
    const receipt = await readInstallationReceipt(path.join(modules, '.modules.yaml')).catch(error => {
      if (error.code === 'ENOENT') return null; throw error;
    });
    if (receipt === null) continue;
    const store = lockDocuments(receipt).at(-1)?.toJS()?.virtualStoreDir;
    if (typeof store !== 'string') throw Error('Installed SDK dependency store has no location receipt');
    const installed = path.resolve(modules, store);
    if (!inside(directory, installed)) throw Error('SDK recovery requires a project-owned installed virtual store: ' + installed);
    stores.push({ modules, installed, digest: sha256(receipt) });
  }
  return stores;
}

async function selectionInventory(root, source, names, signal, archiveChange) {
  const paths = [], guards = [];
  let inputs;
  for (const directory of archiveChange ? [root] : [root, source]) {
    const packages = await inventory(directory);
    const installation = await moduleConfiguration(directory);
    if (!inside(directory, installation.virtualStoreDir)) throw Error('SDK recovery requires a project-owned virtual store: ' + installation.virtualStoreDir);
    paths.push(path.join(directory, 'node_modules'), installation.virtualStoreDir);
    if (!archiveChange) paths.push(path.join(directory, 'pnpm-lock.yaml'));
    paths.push(path.join(statePath(directory), 'node_modules'));
    for (const { installed } of await recordedStores(directory)) paths.push(installed);
    guards.push(...['package.json', 'pnpm-workspace.yaml', '.npmrc', '.pnpmfile.mjs'].map(file => path.join(directory, file)));
    for (const pkg of packages.values()) {
      paths.push(path.join(pkg.directory, 'node_modules'));
      guards.push(path.join(pkg.directory, 'package.json'));
    }
  }
  for (const modules of paths.filter(file => path.basename(file) === 'node_modules')) {
    const present = await fs.lstat(modules).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (present && (present.isSymbolicLink() || !present.isDirectory() || await fs.realpath(modules) !== modules))
      throw Error('SDK recovery requires physical project-owned dependency directories: ' + modules);
  }
  if (names) {
    const plan = await buildPlan(source, names, signal);
    inputs = planInputs(plan, names);
    for (const task of plan.tasks) {
      const directory = path.resolve(source, task.directory ?? '.');
      if (!inside(source, directory)) throw Error('SDK task is outside its source checkout');
      for (const output of task.outputs ?? []) {
        if (output.startsWith('!')) continue;
        const first = output.split('/')[0];
        if (!first || first === '.' || first === '..' || /[*?[\]{}()]/.test(first))
          throw Error('SDK transition requires bounded task output directories: ' + output);
        paths.push(path.join(directory, first));
      }
      for (const file of Object.keys(task.inputs ?? {})) guards.push(path.resolve(directory, file));
    }
    for (const file of Object.keys(plan.globalCacheInputs?.files ?? {})) guards.push(path.resolve(source, file));
  }
  const previous = await profileStatus(root);
  if (previous && previous.source !== source) {
    guards.push(path.join(previous.source, 'node_modules'));
    for (const directory of Object.values(previous.links))
      guards.push(path.join(directory, 'package.json'), path.join(directory, 'dist'), path.join(directory, 'node_modules'));
  }
  // Restore physical outputs/bindings before exposing the previous selection.
  const stateFiles = ['pnpm-lock.yaml', 'built.json', 'install.json', 'active.json'].map(file => path.join(statePath(root), file));
  paths.push(...stateFiles);
  // Source repair is frozen: unlike the consumer's admitted manager document,
  // a source-lock edit is never owned by this selection or erased by recovery.
  const sourceLock = path.join(source, 'pnpm-lock.yaml');
  if (archiveChange) {
    // Both Git inputs are evidence. Only the consumer's installation is
    // writable. Never adopt the proof checkout or either lock as output.
    guards.push(...archiveChange.guards);
  }
  return { paths, inputs, guards: [...new Set([...guards, sourceLock])].filter(file =>
    file === sourceLock || !paths.some(output => inside(output, file))) };
}

async function checkoutRevision(directory, signal) {
  for (let base = directory; ; base = path.dirname(base)) {
    const gitDir = path.join(base, '.git');
    const marker = await fs.lstat(gitDir).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (marker) {
      const args = ['--git-dir=' + gitDir, '--work-tree=' + base];
      try { return (await exec('git', [...args, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { signal })).stdout.trim(); }
      catch (error) {
        if (error.code !== 1) throw error;
        const branch = (await exec('git', [...args, 'symbolic-ref', 'HEAD'], { signal })).stdout.trim();
        if (!(await exec('git', [...args, 'for-each-ref', '--format=%(refname)', branch], { signal })).stdout.trim())
          return { unborn: branch };
        throw error;
      }
    }
    if (path.dirname(base) === base) return null;
  }
}
const revisions = (root, source, signal) => Promise.all([checkoutRevision(root, signal), checkoutRevision(source, signal)]);
async function preparationInputs(root, source, profile, signal, stack) {
  const inventory = await selectionInventory(root, source, profile && Object.keys(profile.links), signal);
  if (!profile) return { root, source, ...inventory };
  await assertDistribution(root, profile.lockSha256);
  const commits = await revisions(root, source, signal);
  const pnpm = await Promise.all([root, source].map(directory => inspectionPnpmVersion(directory, signal)));
  const stopped = await acceptedDistributionStop(root, stack, signal);
  const intent = sha256(JSON.stringify({ operation: 'dev', profile, inputs: inventory.inputs, abi: process.versions.modules, commits, pnpm,
    stopped, paths: [...new Set(inventory.paths)].sort(), guards: [...new Set(inventory.guards)].sort() }));
  return { root, source, ...inventory, intent, stopped, projectRevision: commits[0], sourceRevision: commits[1] };
}
const preparationToken = selection => selection.journal.id + '.' + selection.journal.proof;
const defaultSource = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
async function sdkSource(root, candidate) {
  const source = await fs.realpath(candidate ?? defaultSource());
  if (inside(root, source) || inside(source, root)) throw Error('Select separate project and SDK workspaces');
  return source;
}
async function requireBridge(root) {
  const template = await fs.readFile(new URL('./pnpmfile-sdk.js', import.meta.url), 'utf8');
  if ((await fs.readFile(path.join(root, '.pnpmfile.mjs'), 'utf8').catch(() => null)) !== template)
    throw Error('Run omnitron sdk init to install or upgrade the project bridge, then commit the hook');
}
export async function prepareDevelopmentSdk(projectDirectory, checkout) {
  const root = await fs.realpath(projectDirectory);
  await requireBridge(root);
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    return await exclusively(await prepareState(root), async () => {
      await assertSourceAvailable(root);
      const source = await sdkSource(root, checkout ?? (await profileStatus(root))?.source ??
        (await optionalJson(path.join(statePath(root), 'install.json')))?.source);
      return exclusively(await prepareState(source), async () => {
        await assertSourceAvailable(source);
        const profile = await desiredProfile(root, source, await distributionLock(root));
        const evidence = await preparationInputs(root, source, profile, controller.signal);
        const selection = await prepareSdkTransition({ ...evidence, detached: true, signal: controller.signal, progress: snapshotProgress() });
        return { root, source, projectRevision: evidence.projectRevision, sourceRevision: evidence.sourceRevision,
          token: preparationToken(selection), paths: selection.proof.entries.length,
          bytes: selection.proof.entries.reduce((sum, entry) => sum + entry.before.bytes, 0) };
      }, controller.signal);
    }, controller.signal);
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

async function cleanDistributionCheckout(directory, signal) {
  const { stdout } = await exec('git', ['--no-replace-objects', '--no-optional-locks', 'status',
    '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'], { cwd: directory, signal });
  return !stdout;
}

function checkoutLabel(stack) {
  return [stack.project, stack.stack].every(name => typeof name === 'string' && /^[\w-][\w.-]{0,127}$/.test(name))
    ? ' for ' + stack.project + '/' + stack.stack : '';
}

function scopedSdkError(stack, reason) {
  return Error(reason + checkoutLabel(stack) + '. Watch status cannot renew a scoped SDK approval. Inspect xec update local-sync --status and review the stack launch manually.');
}

async function verifyDistributionCheckout(directory, revision, signal, { target, previous } = {}) {
  const clean = await cleanDistributionCheckout(directory, signal);
  if (!clean || await checkoutRevision(directory, signal) !== revision) {
    const reason = 'Expected clean vendored checkouts including lifecycle scripts at their reviewed revisions';
    if (target) throw Error(reason + '. SDK ' + (previous ? 'rollback checkout (--previous)' : 'consumer') + checkoutLabel(target) +
      (clean ? ' is at a different revision.' : ' has uncommitted changes.'));
    throw Error(reason);
  }
}

// A release snapshot binds the next source tree (the verification checkout
// may have another commit id), not a prospective stop or an unissued start.
// At application time the exact commits, new stop and this token are all
// covered by the normal distribution review.
async function registryPreparation(root, candidate, plan, after) {
  const { stack, start } = plan;
  const direct = start && !plan.snapshot;
  const transition = await sdkTransitionStatus(root, false, direct);
  const record = stack ? await startAttempt(root, stack) : undefined;
  const serving = transition?.launch ? { id: transition.id, launch: transition.launch } : undefined;
  if (serving && plan.before.rollbackPatch)
    throw Error('A patched predecessor cannot replace an existing SDK launch receipt');
  if (direct && !serving) return;
  let stopped, owner, retired;
  if (serving) {
    if (record?.attempt?.state !== 'confirmed' || !isDistributionAttempt(record.attempt))
      throw Error('A confirmed previous SDK launch is required for registry preparation');
    const launch = acknowledgedLaunch(root, stack, record.scope, record.attempt);
    assertDistributionReceipt(root, transition, record.attempt, launch);
    const legacy = !direct && (await describeSdkTransition(root)).previous.identity === 'device-changed-without-uuid';
    if (legacy) {
      if (record.attempt.mode !== 'registry' || !plan.before.release || !plan.after.release ||
          candidate !== root && (inside(candidate, transition.source) || inside(transition.source, candidate)))
        throw Error('A legacy registry snapshot requires independent verified distributions');
      await verifyDistributionCheckout(transition.source, record.attempt.previousRevision);
      if (candidate !== root && await distributionInputDigest(root) !== record.attempt.distribution.inputs)
        throw Error('The consumer SDK configuration differs from its confirmed launch');
    }
    if (direct || legacy) {
      requireIndependentPrevious(transition.source, plan.before.directory);
      // Never open a writer in a retired checkout. Its device identity may no
      // longer be provable. Leave unresolved source holds for their owner.
      const identity = await sdkReuseWorkspaceIdentity(transition.source);
      if (legacy) retired = identity;
      const hold = await fs.lstat(path.join(statePath(transition.source), 'pending-selection')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (hold) throw Error('Resolve the previous SDK checkout hold before replacing its launch');
    }
    const expected = record.attempt.distribution;
    if (expected.lock !== plan.before.lock || expected.framework !== plan.before.framework ||
        expected.imports !== plan.before.imports || !isDeepStrictEqual(expected.release, plan.before.release))
      throw Error('The retained SDK does not match the last confirmed distribution');
    if (start) {
      if (start.stop === launch.stop) throw Error('A new confirmed owner stop is required for registry selection');
      stopped = { id: transition.id, stack, stop: start.stop, scope: launch.scope,
        generations: record.attempt.generations, attemptsSha256: record.sha256 };
    }
  }
  if (stack) {
    const { client, state, project } = await localStack(root, stack, distributionLaunchCapabilities);
    try {
      if (state.name !== stack || state.config?.managedOrigin || !state.runtimeScope?.project ||
          !state.runtimeScope.stack || !state.apps.length || (start
            ? !state.stopOperation?.keepInfrastructure || stoppedLaunch(state, stack).stop !== start.stop
            : state.status !== 'running' || state.notUp?.length || state.apps.some(app => app.status !== 'online')))
        throw Error('Expected the current local working-tree consumers and preserved infrastructure');
      // Controller upgrades and watch restarts may replace a generation after
      // the last SDK launch. Bind the *current* set to the new stop separately.
      const applications = state.apps.map(app => [app.handleKey, [app.name, app.generation]])
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const members = new Map(applications);
      if (members.size !== applications.length ||
          applications.some(([key, [name, generation]]) => !key || !name || typeof generation !== 'string' || !generation) ||
          start && (!isDeepStrictEqual(start.applications, applications) || start.target.project !== project ||
            !isDeepStrictEqual(start.scope, state.runtimeScope) || start.attemptsSha256 !== record.sha256) ||
          serving && (serving.launch.target.project !== project || !isDeepStrictEqual(serving.launch.scope, state.runtimeScope) ||
            serving.launch.applications.length !== members.size ||
            serving.launch.applications.some(([key, [name]]) => members.get(key)?.[0] !== name)))
        throw Error('The registered SDK consumer scope, membership or generations changed');
      owner = { project, scope: state.runtimeScope, applications, attempts: record.sha256 };
    } finally { await client.disconnect(); }
  }
  if (direct) return { serving, stopped, retired: transition.source, predecessor: transition.receiptSha256 };
  const tree = await registryTree(candidate, plan.after.revision);
  const { framework, imports, pnpm, lock, release } = plan.after;
  const installation = await moduleConfiguration(candidate);
  const relative = path.relative(candidate, installation.virtualStoreDir);
  if (!inside(candidate, installation.virtualStoreDir)) throw Error('Expected a project-owned registry virtual store');
  const intent = sha256(JSON.stringify({ operation: 'registry-snapshot', root, stack, owner, ...(retired && { retired }), before: plan.before,
    installed: plan.installed, abi: plan.abi, framework, imports, pnpm, lock, release, tree, next: await consumerInputs(candidate, after.consumers),
    installation: { ...installation, virtualStoreDir: relative } }));
  return { intent, stopped, serving, ...(retired && { retired: retired.root }) };
}

function requireIndependentPrevious(retired, source) {
  if (inside(retired, source) || inside(source, retired))
    throw Error('Use an independent checkout of the currently installed registry distribution');
}

async function registryInventory(root, change, signal) {
  const { source, preparation } = change;
  const inventory = await selectionInventory(root, source, undefined, signal, change);
  // A direct replacement already has the next committed manifests and
  // final stop. Seal all guards and the review in the first snapshot.
  if (preparation.stopped && !change.plan.snapshot)
    return { root, source, ...inventory, stopped: preparation.stopped, serving: preparation.serving, intent: change.digest };
  // Retained inputs and both immutable archive sets stay fixed. The live
  // manifests are replaced with the reviewed tree before the one-shot claim.
  const guards = inventory.guards.filter(file => !inside(root, file));
  return { root, source, paths: inventory.paths, guards, ...preparation,
    binding: { review: change.digest, guards: inventory.guards } };
}

// Keep preparation JSON on stdout consumable by other tools. Never expose
// a project path, a package name or the one-use token in progress messages.
function snapshotProgress(log = console.error) {
  const retentionStarted = performance.now();
  let phaseStarted = retentionStarted, previousPhase = 'discovery';
  return ({ phase, paths, bytes, copiedFiles, copiedLinks, copiedBytes }) => {
    const now = performance.now();
    const elapsed = ((now - retentionStarted) / 1000).toFixed(1);
    const duration = ((now - phaseStarted) / 1000).toFixed(1);
    const size = bytes === undefined ? '' : `, ${(bytes / 1024 ** 2).toFixed(1)} MiB`;
    const copied = copiedBytes === undefined ? '' :
      `, copied ${copiedFiles} files, ${copiedLinks} links, ${(copiedBytes / 1024 ** 2).toFixed(1)} MiB`;
    if (phase === 'retain' && phase === previousPhase) {
      log(`SDK recovery snapshot: retain (${paths} paths${size}${copied}, ${duration}s retaining, ${elapsed}s total)`);
      return;
    }
    log(`SDK recovery snapshot: ${phase} (${paths} paths${size}${copied}, ${previousPhase} took ${duration}s, ${elapsed}s total)`);
    phaseStarted = now;
    previousPhase = phase;
  };
}

async function prepareRegistry(root, values, signal) {
  const progress = snapshotProgress();
  const source = await sdkSource(root, values.previous);
  const current = await sdkTransitionStatus(root);
  if (current?.launch && (await describeSdkTransition(root)).previous.identity === 'device-changed-without-uuid')
    requireIndependentPrevious(current.source, source);
  return exclusively(await prepareState(source), async () => {
    await assertSourceAvailable(source);
    const change = await distributionChange(root, values, 'registry');
    if (source !== change.source) throw Error('The retained SDK checkout changed');
    const evidence = await registryInventory(root, change, signal);
    const selection = await prepareSdkTransition({ ...evidence, detached: true, signal, progress, validate: change.admit });
    return { root, source, token: preparationToken(selection), paths: selection.proof.entries.length,
      bytes: selection.proof.entries.reduce((sum, entry) => sum + entry.before.bytes, 0) };
  }, signal);
}

/** Verify the old bindings in the *consumer*, using the old checkout only
 * for manifests, lock and committed archive bytes. An intact reference
 * checkout alone proves nothing about what the consumer is running. */
async function distributionChange(root, values, channel) {
  const { previous, stack, 'start-stopped': start } = values;
  const source = await sdkSource(root, previous);
  const candidate = values.prepare ? await sdkSource(root, values.prepare) : root;
  if (inside(source, candidate) || inside(candidate, source)) throw Error('Keep the next and retained SDK checkouts separate');
  async function side(directory, mode, artifacts, previous = false) {
    const guards = [];
    const consumers = await inventory(directory);
    const baseline = await distributionBaseline(directory, await distributionLock(directory), consumers, mode, undefined, artifacts, previous);
    if (!baseline.proof?.archives.length || !baseline.imports.size)
      throw Error('A verified, nonempty SDK distribution is required');
    if (artifacts && [root, source, candidate].some(base => inside(base, artifacts) || inside(artifacts, base)))
      throw Error('Keep release artifacts outside both SDK checkouts');
    const paths = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.pnpmfile.mjs',
      ...[...consumers.values()].map(pkg => path.join(pkg.directory, 'package.json')),
      ...(artifacts ? [] : baseline.proof.archives), ...baseline.patches.map(patch => patch.source)]
      .map(file => path.resolve(directory, file));
    if (paths.some(file => !inside(directory, file))) throw Error('Vendored inputs must be inside their own checkout');
    if (directory !== candidate || candidate === root) guards.push(...paths);
    if (artifacts) guards.push(...baseline.proof.archives);
    const revision = baseline.proof.projectCommit;
    const verify = async () => {
      // A package lifecycle can load code outside its manifest directory.
      // Bind the whole source revision, including untracked script additions.
      await verifyDistributionCheckout(directory, revision);
      await verifyDistributionInputs(directory, baseline);
    };
    const identity = { directory, revision, framework: baseline.proof.frameworkCommit,
      ...(artifacts && { release: baseline.proof.release }),
      ...(baseline.proof.rollbackPatch && { rollbackPatch: baseline.proof.rollbackPatch }),
      lock: lockIdentity(baseline.distribution), inputs: await consumerInputDigest(directory, consumers),
      pnpm: await inspectionPnpmVersion(directory), imports: baseline.imports.size };
    return { baseline, identity, verify, consumers, guards };
  }
  const oldRelease = values['previous-registry-artifacts'];
  // Never treat modified files as a new release. Only the first, scoped
  // registry switch can retain a separately proved local rollback image.
  const initial = Boolean(channel === 'registry' && oldRelease && stack &&
    (values.prepare || (values.prepared && start)));
  // Both frozen inspections are read-only and use distinct scratch roots.
  // Drain both before releasing either lock, keeping guard and error order.
  const [before, after] = await settledMap([
    () => side(source, oldRelease ? 'registry' : 'vendored', oldRelease, initial),
    () => side(candidate, channel, values['registry-artifacts']),
  ], 2, read => read());
  const guards = [...before.guards, ...after.guards];
  if (before.identity.rollbackPatch) {
    const pkg = '@omnitron-dev/prism@';
    const prior = before.identity.rollbackPatch.selector.slice(pkg.length);
    const next = Object.keys(after.baseline.graph.packages).find(name => name.startsWith(pkg))?.slice(pkg.length);
    if (!next || !/^\d+\.\d+\.\d+$/.test(next) || next === prior ||
        before.identity.framework === after.identity.framework ||
        after.baseline.patches.some(patch => patch.name.startsWith(scope))) {
      throw Error('A patched predecessor requires a different unmodified registry release');
    }
  }
  if (!sameConsumerFormat(before.identity.revision, after.identity.revision))
    throw Error('Previous and candidate SDK checkouts must use the same Git object format');
  if (before.identity.lock === after.identity.lock) throw Error('Expected distinct vendored distribution locks');
  const oldConsumers = new Map();
  if (before.consumers.size !== after.consumers.size) throw Error('The vendored workspace set changed');
  for (const [name, pkg] of before.consumers) {
    const current = after.consumers.get(name);
    const relative = path.relative(source, pkg.directory);
    if (!current || path.relative(candidate, current.directory) !== relative)
      throw Error('The vendored workspace moved or changed identity: ' + name);
    oldConsumers.set(name, { ...pkg, directory: path.resolve(root, relative) });
  }
  const installation = async () => {
    const { store, modules } = await registryInstallation(root);
    if (!inside(root, store)) throw Error('Expected a consumer-owned vendored store');
    return { store, receipt: sha256(await readInstallationReceipt(path.join(modules, '.modules.yaml'))),
      lock: sha256(await readInstallationReceipt(path.join(store, 'lock.yaml'))) };
  };
  const plan = { protocol: 1, operation: channel, stack: stack ?? null, before: before.identity,
    after: after.identity, installed: await installation(), abi: process.versions.modules };
  if (start) plan.start = await distributionLaunchPlan(root, stack);
  if (values.prepared) plan.snapshot = sha256(values.prepared);
  const verifyInputs = async () => {
    await settledMap([before, after], 2, async side => {
      await side.verify();
      if (await consumerInputDigest(side.identity.directory, side.consumers) !== side.identity.inputs)
        throw Error('The effective vendored configuration changed');
    });
  };
  const verifyBefore = async () => {
    await verifyInputs();
    if (values.prepare) {
      await verifyDistributionCheckout(root, before.identity.revision);
      const patch = before.identity.rollbackPatch;
      if (patch) {
        const file = path.join(root, patch.file);
        if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile() || sha256(await fs.readFile(file)) !== patch.digest)
          throw Error('The serving project differs from the retained registry patch');
      }
      if (lockIdentity(await distributionLock(root)) !== before.identity.lock ||
          !isDeepStrictEqual(await consumerInputs(root, await inventory(root)), await consumerInputs(source, before.consumers)))
        throw Error('The serving project differs from the retained SDK inputs');
    }
    if (!isDeepStrictEqual(plan.installed, await installation())) throw Error('The previous installed lock or store changed');
    await verifyLinks(root, null, oldConsumers, before.baseline);
  };
  const snapshot = () => registryPreparation(root, candidate, plan, after);
  await verifyBefore();
  // Keep a confirmed registry launch fenced until its independent rollback
  // image is complete, even when the snapshot is made after the owner stop.
  const direct = channel === 'registry' && oldRelease && plan.start;
  const preparation = values.prepare || values.prepared || direct ? await snapshot() : undefined;
  if (preparation?.predecessor) plan.predecessor = preparation.predecessor;
  const digest = sha256(JSON.stringify(plan));
  if (values.prepare && preparation.serving && !preparation.retired)
    await verifySdkInstallation(root, preparation.serving.id);
  const admit = async () => {
    await verifyBefore();
    if (preparation && !isDeepStrictEqual(await snapshot(), preparation))
      throw Error('SDK preparation inputs or consumer generations changed during admission');
    if (!values.prepared) await confirm();
  };
  const confirm = async () => {
    if (values.prepared) {
      await requireSourceStopped(root, source, stack, preparation?.retired);
      await verifyInputs();
    }
    if (start && !isDeepStrictEqual(await distributionLaunchPlan(root, stack), plan.start))
      throw Error('Vendored stop, start review or launch evidence changed during snapshot');
  };
  return { source, plan, digest, guards, verifyBefore, verifyInputs, admit, confirm, after, preparation };
}

/** For the project input writer, under its existing SDK lock. Recompute the
 * prepared intent against the still-committed old lock, the reviewed candidate
 * and the new stop. Neither consume the token nor authorize a launch. */
export async function verifyPreparedRegistryInputs(projectDirectory, { stack, previous, candidate, previousArtifacts, registryArtifacts, token }) {
  if (!stack || ![previous, candidate, previousArtifacts, registryArtifacts].every(isProjectPath) || !token)
    throw Error('Expected a stack, independent registry checkouts, both archive directories and a preparation token');
  const root = await fs.realpath(projectDirectory);
  const verify = async () => {
    await assertSourceAvailable(root);
    await assertSourceAvailable(previous);
    if (await profileStatus(root) || await optionalJson(path.join(statePath(root), 'install.json')))
      throw Error('Cannot review registry inputs over a development selection');
  };
  await verify();
  const change = await distributionChange(root, { stack, previous, prepare: candidate, prepared: token,
    'start-stopped': true, 'previous-registry-artifacts': previousArtifacts, 'registry-artifacts': registryArtifacts }, 'registry');
  if (!change.preparation?.retired || change.source !== previous || change.plan.after.directory !== candidate)
    throw Error('Expected the physical checkouts for an independent legacy registry replacement');
  const evidence = await registryInventory(root, change);
  await verifyPreparedRegistrySnapshot(evidence, token);
  await change.admit();
  await change.confirm();
  await verify();
  await checkPreparedSdkTransition(evidence, token);
  return { root, stack, stop: change.plan.start.stop, transition: change.preparation.serving.id,
    currentLock: change.plan.before.lock, nextLock: change.plan.after.lock };
}

// A prepared replacement can spend minutes reading the old tree before
// pnpm starts. Only fixed phase names and elapsed times belong on stderr.
function distributionProgress() {
  const start = performance.now();
  let phase, since;
  const report = () => {
    const now = performance.now();
    console.error(`SDK transition: ${phase} (${((now - since) / 1000).toFixed(1)}s in phase, ${((now - start) / 1000).toFixed(1)}s total)`);
  };
  const timer = setInterval(report, 15_000).unref();
  return {
    enter(name) {
      phase = name;
      since = performance.now();
      report();
    },
    close() { clearInterval(timer); },
  };
}

async function changeSelection(root, source, stack, profile, signal, operation, prepared, archiveChange, progressReport) {
  progressReport?.enter('check owner and collect inputs');
  const sourceState = await prepareState(source);
  const retired = archiveChange?.preparation?.retired;
  return exclusively(sourceState, async () => {
    await assertSourceAvailable(root);
    await assertSourceAvailable(source);
    await requireSourceStopped(root, source, stack, retired);
    const progress = snapshotProgress(console.log);
    const evidence = archiveChange?.preparation ? await registryInventory(root, archiveChange, signal) : archiveChange
      ? { root, source, ...await selectionInventory(root, source, undefined, signal, archiveChange), intent: archiveChange.digest }
      : await preparationInputs(root, source, profile, signal, stack);
    const selection = prepared === undefined ? await prepareSdkTransition({ ...evidence, detached: true, signal,
      progress,
    }) : await openPreparedSdkTransition(evidence, prepared, signal);
    let ownedDistribution = await distributionLock(root);
    progressReport?.enter('verify retained and installed files');
    await beginSdkTransition(selection, { signal, stopped: evidence.stopped, confirm: archiveChange?.confirm,
      admit: async () => {
        if (profile) {
          console.log('SDK recovery preparation: ' + preparationToken(selection));
          signal?.throwIfAborted();
          // A new glob input or effective pnpm setting can appear during the
          // full byte scans without changing any file in the earlier inventory.
          const current = await desiredProfile(root, source, await distributionLock(root));
          if ((await preparationInputs(root, source, current, signal, stack)).intent !== evidence.intent)
            throw Error('SDK preparation inputs changed before selection');
        }
        await requireSourceStopped(root, source, stack, retired);
        if (!archiveChange && evidence.stopped && !isDeepStrictEqual(await acceptedDistributionStop(root, stack, signal), evidence.stopped))
          throw Error('The accepted SDK stop changed during preparation');
        await archiveChange?.admit();
      },
      fence: () => atomic(path.join(sourceState, 'pending-selection'), JSON.stringify({ root, id: selection.journal.id }) + '\n', true),
      unfence: () => clearSourceSelection(root, source, selection.journal.id),
    });
    let installed = false;
    try {
      const result = await operation(value => { ownedDistribution = value; });
      progressReport?.enter('verify and record installed outputs');
      await assertDistribution(root, lockIdentity(ownedDistribution));
      await archiveChange?.verifyInputs();
      await finishSdkTransition(selection, true);
      installed = true;
      if (archiveChange?.plan.start) {
        progressReport?.enter('start and confirm applications');
        await startDistributionConsumer(root, archiveChange, selection.journal.id, signal);
      }
      await clearSourceSelection(root, source, selection.journal.id);
      return result;
    } catch (error) {
      // A launch can create new files. Never remeasure and adopt those as
      // installer output. The frozen receipt is the only recovery authority.
      if (installed && !(error instanceof ConfirmedConsumerFailure))
        throw new Error('SDK installation committed. Launch or finalization is unconfirmed; do not repeat the start. ' + error.message, { cause: error });
      if (signal?.aborted || error?.signal) throw new Error('SDK writer was interrupted; its outputs are unconfirmed and were not overwritten. Run sdk status.', { cause: error });
      try {
        progressReport?.enter('check and restore previous installation');
        // An unexpected lock edit belongs to another writer, even when it was
        // made during a failing package-manager lifecycle script.
        await assertDistribution(root, lockIdentity(ownedDistribution));
        await archiveChange?.verifyInputs();
        if (!installed) await finishSdkTransition(selection, false);
        await requireSourceStopped(root, source, stack);
        await recoverSdkTransition(root);
        await archiveChange?.verifyBefore();
        await clearSourceSelection(root, source, selection.journal.id);
      } catch (recovery) {
        throw new AggregateError([error, recovery], `SDK selection failed: ${error.message}. Recovery is unconfirmed: ${recovery.message}`);
      }
      throw new Error(`SDK selection failed: ${error.message}. Previous SDK bytes and dependency bindings were restored; readiness still requires sdk status.`, { cause: error });
    }
  }, signal);
}

function dependsOn(manifest, changed, packages, seen = new Set()) {
  for (const name of Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  })) {
    if (changed.has(name)) return true;
    if (seen.has(name)) continue;
    seen.add(name);
    const pkg = packages.get(name);
    if (pkg && dependsOn(pkg.manifest, changed, packages, seen)) return true;
  }
  return false;
}
function applicationBuildIdentity(manifest, hashes, packages) {
  // A local tool can execute a package declared as a development dependency.
  // SDK package traversal still follows its normal runtime dependency graph.
  const application = { ...manifest, dependencies: { ...manifest.devDependencies, ...manifest.dependencies } };
  const dependencies = Object.entries(hashes)
    .filter(([name]) => dependsOn(application, new Set([name]), packages))
    .sort(([left], [right]) => left.localeCompare(right));
  return dependencies.length ? sha256(JSON.stringify(dependencies)) : null;
}

// The stack configuration owns permanent opt-outs. Temporary suspensions have
// their own owner receipt tied to an exact source binding.
async function declaredWatchOptOuts(root, state, configurations) {
  const scope = state.runtimeScope;
  const sources = configurations?.filter(source => source.runtimeProject === scope?.project) ?? [];
  if (sources.length !== 1) throw Error('Cannot verify the watch policy of the registered stack configuration');
  const directory = await fs.realpath(sources[0].path);
  if (!inside(root, directory)) throw Error('Registered watch configuration is outside the selected development checkout');
  const { loadEcosystemConfig } = await import('@omnitron-dev/omnitron/config');
  const config = await loadEcosystemConfig(directory);
  return new Set(config.apps.filter(app => app.enabled !== false && app.watch === false)
    .map(app => scope.project + '/' + scope.stack + '/' + app.name));
}

async function observedSuspension(client, app) {
  const observation = await client.inspectSourceWatch({ name: app.handleKey });
  const receipt = observation.receipt;
  return observation.name === app.handleKey && observation.online === true && observation.registration === null &&
    observation.sameBinding === true && receipt?.phase === 'suspended' && typeof receipt.id === 'string' && receipt.id.length > 0 &&
    receipt.source?.name === app.handleKey && receipt.source.generation === app.generation ? receipt : null;
}

async function refresh(root, stack, checkpoint, packages, save, signal, launch) {
  const { client, state, project, configurations } = await localStack(root, stack);
  try {
    const report = message => { if (save) console.log(message); };
    const scopeName = project + '/' + stack;
    if (launch) assertLaunchedStack(state, launch);
    const previous = checkpoint.applications[scopeName];
    const applied = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
    checkpoint.applications[scopeName] = applied;
    const inactive = new Set(['stopped', 'offline', 'not-started']);
    // Reject known unavailable applications before refreshing any sibling.
    for (const app of state.apps) {
      if (inactive.has(app.status)) continue;
      if (app.status !== 'online')
        throw Error(`SDK refresh was not applied to ${scopeName}/${app.name}: application is ${app.status}`);
      if (typeof app.handleKey !== 'string' || !app.handleKey)
        throw Error(`SDK refresh was not applied to ${scopeName}/${app.name}: application has no owned handle`);
    }
    const membership = apps => JSON.stringify(apps.map(app => [app.name, app.handleKey, app.status])
      .sort(([left], [right]) => String(left).localeCompare(String(right))));
    const admittedMembership = membership(state.apps);
    const confirmedSources = new Map();
    const activeNames = new Set(state.apps.filter(app => !inactive.has(app.status)).map(app => app.handleKey));
    for (const name of Object.keys(applied)) if (!activeNames.has(name)) delete applied[name];
    await save?.();
    const watched = await client.getWatchStatus();
    if (activeNames.size && !watched.enabled)
      throw Error('SDK refresh was not applied: ' + (watched.reason ?? 'application watching is unavailable'));
    const unbound = [...activeNames].filter(name => !watched.apps.some(source => source.name === name));
    const optOuts = unbound.length ? await declaredWatchOptOuts(root, state, configurations) : new Set();
    const excluded = new Map();
    const suspended = new Map();
    for (const name of unbound) {
      const app = state.apps.find(item => item.handleKey === name);
      if (!app.generation) throw Error('Execution owner did not identify the running generation for ' + name);
      if (!optOuts.has(name)) {
        const receipt = !save && !launch ? await observedSuspension(client, app) : null;
        if (!receipt) throw Error(`SDK refresh was not applied to ${name}: the application has no active watcher. Check its watch policy and owner diagnostics`);
        suspended.set(name, receipt);
        continue;
      }
      excluded.set(name, app.generation);
      delete applied[name];
    }
    if (activeNames.size > excluded.size + suspended.size && !watched.watching)
      throw Error('SDK refresh was not applied: application watching is unavailable');
    if (excluded.size) await save?.();
    const confirmed = [], stopped = [], unaffected = [];
    for (const app of state.apps) {
      signal?.throwIfAborted();
      if (inactive.has(app.status)) {
        report(`Inactive ${scopeName}/${app.name}: no SDK application receipt`);
        stopped.push(app.handleKey || scopeName + '/' + app.name);
        continue;
      }
      if (excluded.has(app.handleKey)) {
        report(`Application declares watch: false for ${app.handleKey}; no owner refresh receipt`);
        continue;
      }
      const held = suspended.get(app.handleKey);
      const info = held?.source ?? watched.apps.find((entry) => entry.name === app.handleKey);
      if (typeof info.generation !== 'string' || !info.generation || !Number.isSafeInteger(info.definitionRevision) || info.definitionRevision < 0)
        throw Error(`Execution owner did not report a source binding for ${app.handleKey}`);
      const directory = await fs.realpath(info.directory).catch(() => null);
      if (!directory || !inside(root, directory)) throw Error(`Watched source for ${app.handleKey} is outside the selected project or unavailable`);
      const pkg = [...packages.values()]
        .filter((p) => inside(p.directory, directory))
        .sort((a, b) => b.directory.length - a.directory.length)[0];
      if (!pkg) throw Error(`No workspace package owns the watched source of ${app.handleKey}`);
      const buildIdentity = applicationBuildIdentity(pkg.manifest, checkpoint.hashes, packages);
      const receipt = applied[app.handleKey];
      const matchesBuild = receipt?.generation === info.generation && receipt.definitionRevision === info.definitionRevision &&
        receipt.directory === directory && receipt.buildIdentity === buildIdentity;
      if (held) {
        if (buildIdentity && !matchesBuild) throw Error('No current SDK refresh receipt for suspended application ' + app.handleKey);
        continue;
      }
      if (!buildIdentity) {
        delete applied[app.handleKey];
        await save?.();
        confirmedSources.set(app.handleKey, info);
        unaffected.push(app.handleKey);
        report(`Unaffected ${app.handleKey}: no dependency on the selected SDK`);
        continue;
      }
      const current = await client.service('OmnitronProject').then((s) => s.getStack({ project, stack }));
      const latestWatch = await client.getWatchStatus();
      if (
        !latestWatch.enabled ||
        !latestWatch.watching ||
        !latestWatch.apps.some((w) => w.name === app.handleKey && w.directory === info.directory &&
          w.generation === info.generation && w.definitionRevision === info.definitionRevision)
      )
        throw Error(`Watch policy or source binding changed before refreshing ${app.handleKey}; SDK readiness is not confirmed`);
      if (
        current.selectedRelease ||
        current.type !== 'local' ||
        current.config.watch === false ||
        !current.apps.some((a) => a.handleKey === app.handleKey && a.status === 'online' && a.generation === info.generation)
      )
        throw Error(`Stack changed before refreshing ${app.handleKey}; SDK readiness is not confirmed`);
      if (launch) {
        if (launch.generations.get(app.handleKey) !== info.generation)
          throw Error('Source watcher generation differs from the start reply for ' + app.handleKey);
        applied[app.handleKey] = { generation: info.generation, definitionRevision: info.definitionRevision,
          directory, buildIdentity };
        confirmedSources.set(app.handleKey, info);
        confirmed.push(app.handleKey);
        continue;
      }
      if (matchesBuild) {
        confirmedSources.set(app.handleKey, info);
        confirmed.push(app.handleKey);
        continue;
      }
      if (!save) throw Error('No current SDK refresh receipt for ' + app.handleKey);
      const refreshed = await client.restartAfterChange({ name: app.handleKey,
        generation: info.generation, definitionRevision: info.definitionRevision });
      const source = refreshed?.source;
      if (refreshed?.process?.name !== app.handleKey || refreshed.process.status !== 'online' ||
          typeof refreshed.process.generation !== 'string' || !refreshed.process.generation ||
          refreshed.process.generation === info.generation || source?.name !== app.handleKey ||
          source.generation !== refreshed.process.generation || source.directory !== info.directory ||
          !Number.isSafeInteger(source.definitionRevision) || source.definitionRevision < 0)
        throw Error(`Execution owner did not confirm a new online generation for ${app.handleKey}`);
      applied[app.handleKey] = { generation: source.generation, definitionRevision: source.definitionRevision,
        directory, buildIdentity };
      // Persist each exact owner acknowledgement so a later application's
      // failure does not cause successful applications to restart again.
      await save();
      confirmedSources.set(app.handleKey, source);
      confirmed.push(app.handleKey);
      report('Refreshed ' + app.handleKey);
    }
    signal?.throwIfAborted();
    await requireApplicationRuntime(client, { sourceRefresh: 1 });
    const finalState = await client.service('OmnitronProject').then(service => service.getStack({ project, stack }));
    const finalWatch = await client.getWatchStatus();
    if (launch) assertLaunchedStack(finalState, launch);
    if (finalState.selectedRelease || finalState.type !== 'local' || finalState.config.watch === false ||
        membership(finalState.apps) !== admittedMembership || finalWatch.enabled !== watched.enabled)
      throw Error(`Stack changed while confirming ${scopeName}; SDK readiness is not confirmed`);
    if (excluded.size) {
      const projects = await client.service('OmnitronProject').then(service => service.listProjects());
      const registration = projects.find(item => item.name === project);
      const finalOptOuts = await declaredWatchOptOuts(root, finalState, registration?.configurations);
      for (const [name, generation] of excluded) {
        if (!finalOptOuts.has(name) || finalWatch.apps.some(app => app.name === name) ||
            !finalState.apps.some(app => app.handleKey === name && app.generation === generation))
          throw Error(`Watch policy or generation changed while confirming ${name}; SDK readiness is not confirmed`);
      }
    }
    for (const [name, held] of suspended) {
      const app = finalState.apps.find(item => item.handleKey === name);
      if (finalWatch.apps.some(source => source.name === name) || !app || !isDeepStrictEqual(await observedSuspension(client, app), held))
        throw Error('Source suspension changed while confirming ' + name + '; SDK readiness is not confirmed');
    }
    for (const [name, source] of confirmedSources) {
      if (!finalWatch.enabled || !finalWatch.watching ||
          !finalState.apps.some(app => app.handleKey === name && app.status === 'online' && app.generation === source.generation) ||
          !finalWatch.apps.some(app => app.name === name && app.directory === source.directory &&
            app.generation === source.generation && app.definitionRevision === source.definitionRevision))
        throw Error(`Source binding changed while confirming ${name}; SDK readiness is not confirmed`);
    }
    await save?.();
    report(`Development SDK refresh confirmed for ${scopeName}: ${confirmed.length} applications, ${stopped.length} inactive, ${excluded.size} opted out of owner refresh`);
    return { stack: scopeName, confirmed, inactive: stopped, optedOut: [...excluded.keys()], unaffected,
      ...(suspended.size ? { suspended: [...suspended.keys()] } : {}) };
  } finally {
    await client.disconnect();
  }
}

async function buildDigest(directory) {
  const root = path.join(directory, 'dist'),
    hash = createHash('sha256');
  async function visit(relative) {
    const current = path.join(root, relative);
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw Error('SDK build output must be a physical directory: ' + current);
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(relative, e.name);
      if (e.isDirectory()) await visit(file);
      // Declarations and static assets are build inputs too. A type-only SDK
      // change must invalidate a consumer's cached compiler result.
      else if (e.isFile()) {
        hash
          .update(file)
          .update('\0')
          .update(
            createHash('sha256')
              .update(await fs.readFile(path.join(root, file)))
              .digest()
          );
      } else throw Error('Unsupported SDK build output entry (expected a regular file or directory): ' + path.join(root, file));
    }
  }
  await visit('');
  return hash.digest('hex');
}

function stoppedLaunch(state, stack) {
  const stop = state.stopOperation;
  if (state.name !== stack || state.type !== 'local' || state.selectedRelease || state.config?.managedOrigin ||
      state.config?.watch === false || state.status !== 'stopped' || !state.apps.length ||
      !state.apps.every(app => ['stopped', 'offline', 'not-started'].includes(app.status)))
    throw Error('A reviewed SDK start requires a fully stopped local working-tree stack: ' + stack);
  if (!stop?.id || stop.phase !== 'stopped' || !stop.intentCommitted || stop.supersededAt)
    throw Error('Missing a current completed stack stop for ' + stack + '; inspect stack status');
  const applications = new Map(state.apps.map(app => [app.handleKey, [app.name, app.generation ?? null]])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  if (applications.size !== state.apps.length || [...applications.keys()].some(name => typeof name !== 'string' || !name) ||
      !state.runtimeScope?.project || !state.runtimeScope.stack)
    throw Error('Owner did not identify every application of the stopped stack');
  return { stack, scope: state.runtimeScope, stop: stop.id, applications };
}

function assertLaunchedStack(state, launch) {
  if (state.name !== launch.stack || state.type !== 'local' || state.config?.managedOrigin || state.selectedRelease ||
      state.config?.watch === false || state.infrastructureMode !== 'preserve' || state.status !== 'running' ||
      state.notUp?.length || !isDeepStrictEqual(state.runtimeScope, launch.scope) ||
      state.stopOperation?.id !== launch.stop || !state.stopOperation.supersededAt ||
      state.apps.length !== launch.applications.size || new Set(state.apps.map(app => app.handleKey)).size !== state.apps.length)
    throw Error('Owner did not confirm the reviewed working-tree start of ' + launch.stack);
  for (const app of state.apps) {
    const stopped = launch.applications.get(app.handleKey);
    if (!stopped || stopped[0] !== app.name || app.status !== 'online' || typeof app.generation !== 'string' ||
        !app.generation || app.generation === stopped[1] || (launch.generations && launch.generations.get(app.handleKey) !== app.generation))
      throw Error('Owner did not confirm the new generation for ' + app.handleKey);
  }
}

const previewLaunch = Symbol('preview preserved launch');
function preservationReason(targets) {
  // Older owners expose a common refusal code and a fixed sentence, not
  // typed probe evidence. Only classify it for display, never for retry.
  const local = Array.isArray(targets) && targets.length === 1 && targets[0]?.node === 'local'
    ? targets[0].infrastructure : undefined;
  if (local?.protocol === 1 && local.mode === 'preserve' && local.digest === null && Array.isArray(local.checks)) {
    const failed = local.checks.filter(check => check?.state !== 'pass');
    if (failed.length && failed.every(check => check?.state === 'blocked' && check.code === 'infrastructure.preservation-blocked'))
      return failed.every(check => check.message === 'Cannot preserve: latest native probe failed.')
        ? 'native-probe-failed' : 'infrastructure.preservation-blocked';
  }
  return 'infrastructure-review-required';
}

async function verifyLaunchReview(service, target, digest) {
  const failure = (code, message) => {
    const names = [target.project, target.stack].every(name => typeof name === 'string' && /^\w[\w.-]{0,127}$/.test(name));
    const scope = names ? target.project + '/' + target.stack : 'this stack';
    const args = names ? target.project + ' ' + target.stack : 'PROJECT STACK';
    return Object.assign(Error('[' + code + '] ' + message + ' for ' + scope +
      '. Inspect stack start ' + args + ' --dry-run --working-tree --infrastructure preserve.'), { code });
  };
  let current;
  try { current = await service.reviewStackStart(target); }
  catch { throw failure('infrastructure-review-unavailable', 'No confirmed working-tree review'); }
  if (current?.protocol !== 1 || current.project !== target.project || current.stack !== target.stack ||
      current.infrastructure !== 'preserve' || !isDeepStrictEqual(current.selection, { workingTree: true }))
    throw failure('infrastructure-review-invalid', 'Unconfirmed working-tree selection');
  if (current.digest === null)
    throw failure(preservationReason(current.targets), 'Infrastructure preservation not ready');
  if (typeof current.digest !== 'string' || !/^[a-f0-9]{64}$/.test(current.digest))
    throw failure('infrastructure-review-invalid', 'Invalid working-tree review digest');
  if (digest !== previewLaunch && current.digest !== digest)
    throw failure('infrastructure-review-changed', 'The reviewed working-tree launch or infrastructure changed');
  return current.digest;
}

async function reviewedSdkLaunch(root, stack, digest, capabilities) {
  const { client, state, project } = await localStack(root, stack, capabilities);
  try {
    const launch = stoppedLaunch(state, stack);
    const target = { project, stack, workingTree: true, infrastructure: 'preserve' };
    const reviewed = await verifyLaunchReview(await client.service('OmnitronProject'), target, digest);
    return { target, launch, digest: reviewed };
  } finally {
    await client.disconnect();
  }
}

class ConfirmedConsumerFailure extends Error {}
const distributionLaunchCapabilities = { readinessFailureSamples: 1 };

async function distributionLaunchPlan(root, stack) {
  if (!await hasSdkOwnerSocket()) throw Error('A reviewed SDK start requires the current execution owner');
  const { launch, digest, target } = await reviewedSdkLaunch(root, stack, previewLaunch, distributionLaunchCapabilities);
  const record = await startAttempt(root, stack);
  if (record.scope && record.scope !== target.project + '/' + stack ||
      (typeof record.attempt === 'string' ? record.attempt : record.attempt?.stop) === launch.stop)
    throw Error('The reviewed stopped consumer changed or already received a start request');
  return { target, digest, stop: launch.stop, scope: launch.scope, applications: [...launch.applications],
    attemptsSha256: record.sha256, keepInfrastructure: true, healthTimeoutMs: 90_000 };
}

async function confirmedOwnerStop(root, transition, stack) {
  const { launch } = transition;
  if (!launch) return;
  if (!stack || stack !== launch.target.stack || !await hasSdkOwnerSocket())
    throw Error('A new confirmed owner stop is required for --stack ' + launch.target.stack);
  await requireSourceStopped(root, transition.source, stack);
  const { client, state, project } = await localStack(root, stack);
  try {
    const stopped = stoppedLaunch(state, stack);
    if (project !== launch.target.project || !state.stopOperation.keepInfrastructure)
      throw Error('Expected the registered project and an application-only stop');
    return stopped;
  } finally { await client.disconnect(); }
}

async function releaseAfterOwnerStop(root, transition, stack) {
  const stopped = await confirmedOwnerStop(root, transition, stack);
  await releaseSdkLaunch(root, transition.id, transition.launch, stopped);
}

// Keep the last committed selection intact through prepare, failed admission
// and cancellation. Only the new transition can atomically replace its fence.
async function acceptedDistributionStop(root, stack, signal) {
  const transition = await sdkTransitionStatus(root);
  if (!transition?.launch) return;
  stack ??= transition.launch.target.stack;
  const record = await startAttempt(root, stack);
  if (record.attempt?.state !== 'confirmed' || !isDistributionAttempt(record.attempt))
    throw Error('Development requires a confirmed vendored SDK launch and a new owner stop');
  const launch = acknowledgedLaunch(root, stack, record.scope, record.attempt);
  assertDistributionReceipt(root, transition, record.attempt, launch);
  await verifySdkInstallation(root, transition.id, signal);
  const stopped = await confirmedOwnerStop(root, transition, stack);
  if (stopped.stop === launch.stop || !isDeepStrictEqual(stopped.scope, launch.scope) ||
      stopped.applications.size !== launch.generations.size ||
      [...stopped.applications].some(([key, [name, generation]]) =>
        launch.applications.get(key)?.[0] !== name || launch.generations.get(key) !== generation) ||
      (await startAttempt(root, stack)).sha256 !== record.sha256)
    throw Error('The owner stop does not identify the confirmed SDK generations');
  return { id: transition.id, stack, stop: stopped.stop, scope: launch.scope,
    generations: record.attempt.generations, attemptsSha256: record.sha256 };
}

const isDistributionAttempt = attempt => attempt?.mode === 'vendored' || attempt?.mode === 'registry';

function assertDistributionReceipt(root, transition, attempt, launch) {
  // The independent transition proof holds the digest, not just the mutable
  // response journal. Never select a different archive path on reconciliation.
  if (attempt.mode === 'registry' || attempt.plan) {
    const { plan } = attempt;
    if (!plan || sha256(JSON.stringify(plan)) !== attempt.review || plan.operation !== attempt.mode ||
        plan.before.directory !== transition?.source || plan.before.revision !== attempt.previousRevision ||
        !sameConsumerFormat(plan.before.revision, plan.after?.revision) ||
        !isDeepStrictEqual(plan.after, attempt.distribution) || !isDeepStrictEqual(plan.start.target, attempt.target) ||
        plan.start.stop !== launch.stop || plan.start.digest !== attempt.digest ||
        attempt.mode === 'registry' && !plan.after.release?.directory)
      throw Error('Distribution launch differs from the reviewed SDK replacement');
  }
  const fence = transition?.launch;
  if (fence?.stopIntent) throw Error('The SDK stop was requested. A previous launch acknowledgement cannot confirm it.');
  if (transition?.phase !== 'committed' || transition.id !== attempt.transition || transition.source !== attempt.profile.source ||
      !isDistributionAttempt(attempt) || transition.review !== attempt.review || !/^[a-f0-9]{64}$/.test(attempt.review ?? '') ||
      !fence || fence.stop !== launch.stop || fence.digest !== attempt.digest ||
      !fence.generations || !isDeepStrictEqual(fence.generations, attempt.generations) ||
      !isDeepStrictEqual(fence.target, attempt.target) || !isDeepStrictEqual(fence.scope, launch.scope) ||
      !isDeepStrictEqual(new Map(fence.applications), launch.applications) || attempt.distribution?.directory !== root)
    throw Error('The vendored start no longer names the installed SDK transition');
}

// The SDK receipt remains bound to the original generations. A later local
// update can attest their successors for status only, never for a mutation.
function reviewedStack(stacks, target) {
  const matches = stacks.filter(s => s.project === target.project && s.stack === target.stack);
  return matches.length === 1 ? matches[0] : null;
}

// Only an independently accepted scoped review may supersede the launch
// digest. The distribution attempt and its installation fence never change.
function registryLaunchDigest(attempt, binding) {
  const pin = binding?.scopedReview;
  if (pin === undefined) return attempt.digest;
  if (pin && binding.stop !== attempt.stop && pin.startReview !== attempt.digest &&
      [pin.digest, pin.startReview].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
    return pin.startReview;
  return null;
}

function runtimeChain(attempt, receipt, history, binding) {
  const { target, generations } = attempt;
  const digest = registryLaunchDigest(attempt, binding);
  const initial = new Map(generations), chain = [], owners = new Set();
  if (!digest || receipt?.phase !== 'accepted' || !initial.size || initial.size !== generations.length) return null;
  let current = receipt;
  for (;;) {
    const { plan, acceptance, phase } = current;
    const rollback = phase === 'rolled-back';
    if (current.protocol !== 1 || plan.protocol !== 1 || plan.stackAdmissionProtocol !== 1 ||
        plan.instance !== receipt.plan.instance || sha256(JSON.stringify(plan)) !== current.digest ||
        !Number.isFinite(Date.parse(current.updatedAt)) ||
        (rollback ? current.restoreAttempted !== true : phase !== 'accepted' || current.restoreAttempted) ||
        !acceptance.ownerId || !plan.before.ownerId || owners.has(acceptance.ownerId) ||
        acceptance.ownerId === plan.before.ownerId || !Array.isArray(plan.watches) ||
        !isDeepStrictEqual(acceptance.watches, plan.watches)) return null;
    owners.add(acceptance.ownerId);
    const { before, target: build } = plan;
    const roles = ['owner', 'backend', 'guardian'];
    if (roles.some(role => !acceptance[role] || acceptance[role] !== (rollback ? before[role] : build.artifact)) ||
        acceptance.console?.artifact !== (rollback ? before.console : build.artifact) ||
        acceptance.console?.commit !== (rollback ? before.consoleCommit : build.commit)) return null;
    const prior = reviewedStack(plan.stacks, target), after = reviewedStack(acceptance.stacks, target);
    if (!prior || !after || prior.status !== 'running' || prior.enabled !== true ||
        prior.infrastructureMode !== 'preserve' || prior.infrastructureReview !== prior.startReview ||
        sourceRenewalBase(prior.sourceRenewals, prior.runtimeScope, prior.startReview, { stop: binding?.stop ?? attempt.stop }) !== digest ||
        !isDeepStrictEqual(prior.runtimeScope, attempt.launch.scope) ||
        !isDeepStrictEqual(prior.selection, { kind: 'working-tree' }) || prior.savedSelection?.kind !== 'unreported' ||
        !isDeepStrictEqual(after.selection, prior.selection) ||
        [prior.apps, after.apps].some(apps => apps.length !== initial.size ||
          new Set(apps.map(app => app.handleKey)).size !== initial.size ||
          apps.some(app => !initial.has(app.handleKey) || !app.generation || app.health !== 'healthy' || app.release !== null)) ||
        prior.apps.some(app => app.status !== 'online' ||
          app.handleKey !== prior.runtimeScope.project + '/' + prior.runtimeScope.stack + '/' + app.name)) return null;
    const previous = new Map(prior.apps.map(app => [app.handleKey, app.generation]));
    if (after.apps.some(app => previous.get(app.handleKey) === app.generation)) return null;
    const next = chain.at(-1);
    if (next) {
      const successor = next.plan.before;
      if (Date.parse(current.updatedAt) >= Date.parse(next.updatedAt) ||
          roles.some(role => acceptance[role] !== successor[role]) || acceptance.console.artifact !== successor.console ||
          acceptance.console.commit !== successor.consoleCommit ||
          !isDeepStrictEqual(new Map(after.apps.map(a => [a.handleKey, a.generation])),
            new Map(reviewedStack(next.plan.stacks, target).apps.map(a => [a.handleKey, a.generation])))) return null;
    }
    // A reviewed cold restart can establish a new read-only baseline. Its
    // project snapshot must be present in both the plan and target acceptance.
    // Never splice an unobserved stop into the original installation history.
    if (prior.registrySdk || after.registrySdk || binding) {
      if (!binding || rollback || current !== receipt || !prior.registrySdk ||
          after.apps.some(app => initial.get(app.handleKey) === app.generation) ||
          !isDeepStrictEqual(prior.registrySdk, binding) || !isDeepStrictEqual(after.registrySdk, binding) ||
          new Set([...previous.values(), ...after.apps.map(a => a.generation)]).size !== 2 * initial.size ||
          prior.preservationRenewal || !plan.configuration?.sha256) return null;
      return [current];
    }
    chain.push(current);
    if (prior.apps.every(a => initial.get(a.handleKey) === a.generation)) return chain;
    const links = history.filter(r => r.acceptance?.ownerId === before.ownerId);
    if (links.length !== 1) return null;
    current = links[0];
  }
}

function matchesServingOwner(attempt, receipt, status, live, startReview, recovery = 'ready') {
  return live.health?.status === 'healthy' && matchesRunningOwner(attempt, receipt, status, live, startReview, recovery);
}

function matchesRunningOwner(attempt, receipt, status, live, startReview, recovery = 'ready') {
  return runningOwnerMismatch(attempt, receipt, status, live, startReview, recovery) === null;
}

// Use the same decision for admission and diagnostics. Return fixed reasons
// only, never the observed identifiers, paths or contents of a receipt.
function runningOwnerMismatch(attempt, receipt, status, live, startReview, recovery = 'ready') {
  if (attempt.protocol !== 1 || attempt.mode !== 'registry' || attempt.state !== 'confirmed' ||
      attempt.target?.workingTree !== true || attempt.target.infrastructure !== 'preserve' || attempt.stopIntent)
    return 'unconfirmed preserve launch';
  const execution = status?.execution;
  if (execution?.mode !== 'resident' || execution.phase !== 'active') return 'inactive owner';
  if (execution.connection?.status !== 'connected') return 'owner disconnected';
  if (execution.supervision?.type !== 'independent') return 'independent supervision unavailable';
  if (execution.recovery?.status !== recovery) return 'unexpected recovery state';
  if (!execution.owner?.id || execution.owner.id !== receipt.acceptance.ownerId) return 'owner identity mismatch';
  if (!Number.isSafeInteger(execution.epoch) || execution.epoch < 1) return 'invalid owner epoch';
  if (!Number.isFinite(execution.observedAgeMs) || execution.observedAgeMs < 0) return 'invalid owner observation age';
  if (execution.observedAgeMs > 5000) return 'stale owner observation';
  const startup = execution.consoleStartup;
  if (startup?.state !== 'ready' || startup.required !== true) return 'console not ready';
  if (startup.review?.direction !== 'target' || startup.review.digest !== receipt.digest) return 'console review mismatch';
  if (typeof startReview !== 'string' || !/^[a-f0-9]{64}$/.test(startReview) ||
      live.infrastructureReview !== startReview) return 'preserve review mismatch';
  const matchesBuild = build => build?.commit === receipt.plan.target.commit && build?.dirty === false;
  if (!matchesBuild(status.build)) return 'controller build mismatch';
  if (!matchesBuild(execution.ownerBuild)) return 'owner build mismatch';
  if (!matchesBuild(execution.supervision.guardianBuild)) return 'guardian build mismatch';
  return null;
}

function matchesServingGenerations(attempt, live, status, binding, generations) {
  return live.apps.every(app => app.health === 'healthy') &&
    matchesRunningGenerations(attempt, live, status, binding, generations);
}

function matchesRunningGenerations(attempt, live, status, binding, generations) {
  const { launch } = attempt;
  assertLaunchedStack(live, { ...launch, stop: binding?.stop ?? launch.stop, applications: new Map(launch.applications), generations });
  const prefix = launch.scope.project + '/' + launch.scope.stack + '/';
  const processes = status.apps.filter(a => a.name.startsWith(prefix));
  const byName = new Map(processes.map(a => [a.name, a]));
  return processes.length === generations.size && byName.size === generations.size && live.apps.every(app => {
    const process = byName.get(app.handleKey);
    return process?.status === 'online' &&
      [app, process].every(row => row.release == null || row.release.state === 'unreported') &&
      (app.pid === null || Number.isSafeInteger(app.pid) && app.pid > 0) &&
      process.pid === app.pid && process.generation === app.generation;
  });
}

function servingSourceReview(attempt, receipt, live, binding, registration) {
  const prior = reviewedStack(receipt.plan.stacks, attempt.target);
  return sourceRenewalBase(live.sourceRenewals, attempt.launch.scope, live.infrastructureReview, {
    stop: binding?.stop ?? attempt.stop, ownerId: receipt.acceptance.ownerId, apps: live.apps,
    registration: registration?.renewal, accepted: prior?.sourceRenewals });
}

export function acceptsRuntimeLaunch({ attempt, receipt, history, status, live, binding, registration }) {
  try {
    const { target } = attempt;
    if (!runtimeChain(attempt, receipt, history, binding) ||
        servingSourceReview(attempt, receipt, live, binding, registration) !== registryLaunchDigest(attempt, binding) ||
        !matchesServingOwner(attempt, receipt, status, live, live.infrastructureReview)) return false;
    const accepted = reviewedStack(receipt.acceptance.stacks, target);
    const generations = new Map(accepted.apps.map(a => [a.handleKey, a.generation]));
    if (binding) {
      const directory = reviewedStack(receipt.plan.stacks, target)?.path;
      if (!matchesRegistryAnchor(attempt, binding, retainedStopId(live.stopOperation)) ||
          !registryConfigurationPath(binding.registeredPath, binding.root, directory) ||
          (registration ? registration.registeredPath !== binding.registeredPath || registration.directory !== directory
            : directory !== binding.registeredPath)) return false;
    }
    return matchesServingGenerations(attempt, live, status, binding, generations);
  } catch { return false; }
}

// A new stop and preserve start can establish a *stack-local* baseline under
// the last accepted owner. Nothing here edits either of the two source
// receipts or gives the replacement SDK writer a new admission path.
function sameRegistryInstallation(base, binding) {
  const { scopedReview: _pin, ...installed } = base;
  return isDeepStrictEqual(binding, { ...installed, revision: binding.revision, tree: binding.tree, stop: binding.stop });
}

// Identity can be observed during a failed probe. Only a healthy stack
// can bind an installation and produce a review.
function registryStackIdentity({ attempt, receipt, status, live, view, registration, startReview = attempt.digest }, checkout = false) {
  const { target } = attempt;
  const prior = reviewedStack(receipt.plan.stacks, target), accepted = reviewedStack(receipt.acceptance.stacks, target);
  const base = prior?.registrySdk, stop = live.stopOperation;
  const stopId = retainedStopId(stop);
  if (!stopId || !base || !runtimeChain(attempt, receipt, [], base) || !matchesRunningOwner(attempt, receipt, status, live, startReview) ||
      !matchesRegistryAnchor(attempt, base, base.stop) ||
      registration.registeredPath !== base.registeredPath || registration.directory !== prior.path ||
      !registryConfigurationPath(base.registeredPath, base.root, prior.path))
    throw Error('A matching registry SDK and its accepted local owner are required for stack reattestation');
  if (checkout && stop.id !== base.stop)
    throw Error('Checkout-only review requires the accepted SDK launch. Use a fresh keep-infrastructure stop and preserve start.');
  if ((!checkout && (stop.id === base.stop || stop.id === attempt.stop || !(Date.parse(stop.startedAt) > Date.parse(receipt.updatedAt)))) ||
      stop.deploymentReview || stop.returnedFrom ||
      !Array.isArray(stop.nodes) || stop.nodes.length || !live.infrastructure?.ready ||
      live.infrastructure.preservationIssues?.length || live.deploymentOperation || live.launchConfirmation ||
      !(Date.parse(live.startedAt) >= Date.parse(stop.completedAt)) ||
      !(Date.parse(live.health?.observedAt) >= Math.max(Date.parse(live.startedAt), Date.parse(stop.supersededAt))))
    throw Error('Expected a new application-only stop and a healthy preserve start after the accepted local update');

  const previous = new Set([...prior.apps, ...accepted.apps].map(a => a.generation).concat(attempt.generations.map(row => row[1])));
  const generations = new Map((checkout ? accepted : live).apps.map(app => [app.handleKey, app.generation]));
  if (new Set(generations.values()).size !== live.apps.length || (!checkout && live.apps.some(app => previous.has(app.generation))) ||
      !matchesRunningGenerations(attempt, live, status, { stop: stopId }, generations))
    throw Error(checkout ? 'Checkout-only review requires all accepted generations' : 'A fresh generation for every member of the reviewed stack is required');
  const watches = scopedWatches(view, generations, receipt, attempt.launch.scope);
  if (!watches || watches.some(w => !Number.isSafeInteger(w.definitionRevision) || w.definitionRevision < 0))
    throw Error('The registered watches differ from the accepted stack or current generations');
  const { execution } = status;
  const { roles, processes } = stackProcessInventory(status, live, generations);
  const sourceReview = sourceRenewalBase(live.sourceRenewals, attempt.launch.scope, startReview,
    { stop: stopId, ownerId: execution.owner.id, epoch: execution.epoch, apps: live.apps, registration: registration.renewal,
      ...(checkout && { accepted: prior.sourceRenewals }) });
  // The accepted handoff can pin a separately approved preserve launch.
  // Both readers reopen that approval against the original, unchanged base.
  if (checkout && sourceReview !== registryLaunchDigest(attempt, base))
    throw Error('Checkout-only review requires the accepted preserve launch. Use a fresh keep-infrastructure stop and preserve start.');
  return { ownerId: execution.owner.id, epoch: execution.epoch, roles, startReview: sourceReview,
    ...(checkout && { servingReview: startReview, renewals: sha256(JSON.stringify(live.sourceRenewals ?? [])) }),
    stopSha256: sha256(JSON.stringify(stop)), startedAt: live.startedAt, processes,
    watches: watches.map(({ name, directory, generation, definitionRevision }) => ({ name, directory, generation, definitionRevision })) };
}

export function registryStackReview(sample) {
  return stackReview(sample);
}

function stackReview(sample, checkout) {
  const { attempt, receipt, live, binding } = sample;
  const { target } = attempt;
  const { ownerId, epoch, roles, startReview, ...inventory } = registryStackIdentity(sample, !!checkout);
  const base = reviewedStack(receipt.plan.stacks, target).registrySdk;
  if (live.health?.status !== 'healthy' || !live.apps.every(app => app.health === 'healthy') ||
      !matchesRegistryAnchor(attempt, binding, retainedStopId(live.stopOperation)) || !sameRegistryInstallation(base, binding))
    throw Error('A matching registry SDK and its healthy local owner are required for stack reattestation');
  // Preserve field order: the serialized plan is also the on-disk receipt key.
  const plan = { protocol: 1, project: target.project, stack: target.stack, runtimeScope: live.runtimeScope,
    instance: receipt.plan.instance, accepted: receipt.digest, receiptSha256: sha256(JSON.stringify(receipt)),
    ownerId, epoch, roles, startReview, registrySdk: binding, ...inventory, ...(checkout && { checkout }) };
  return { plan, digest: sha256(JSON.stringify(plan)) };
}

async function registryCheckoutReview(sample) {
  requireMeasuredStack(sample.live);
  registryStackIdentity(sample, true);
  const prior = reviewedStack(sample.receipt.plan.stacks, sample.attempt.target);
  if (!matchesRegistryAnchor(sample.attempt, sample.binding, prior.registrySdk.stop) ||
      !sameRegistryInstallation(prior.registrySdk, sample.binding))
    throw Error('Checkout-only review requires the unchanged SDK installation');
  const { staticCheckoutProof } = await import('../dist/project/sdk-checkout.js');
  return stackReview(sample, await staticCheckoutProof(sample.receipt.plan, prior, sample.binding));
}

// Cache only within one health wait, bracketed by Git and owner checks.
// A later --review or status always measures the checkout independently.
export function registryCheckoutProbe() {
  let measured;
  return async sample => {
    if (!measured) measured = await registryCheckoutReview(sample);
    else {
      requireMeasuredStack(sample.live);
      if (!isDeepStrictEqual(measured, stackReview(sample, measured.plan.checkout)))
        throw Error('The reviewed checkout or its serving owner changed');
    }
    return measured;
  };
}

function stackProcessInventory(status, live, generations) {
  const compare = (a, b) => a.name.localeCompare(b.name);
  const { execution } = status;
  const roles = { owner: execution.owner.pid, guardian: execution.supervision.guardianPid, backend: status.pid };
  const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
  if (!Object.values(roles).every(validPid) || new Set(Object.values(roles)).size !== 3)
    throw Error('Incomplete runtime identities during stack SDK review');
  const processes = status.apps.filter(a => generations.has(a.name)).map(app => {
    const { name, generation, pid, instances, restarts } = app;
    const entry = live.apps.find(item => item.handleKey === name);
    const children = (app.processes ?? []).map(child => ({
      name: child.name, type: child.type, pid: child.pid, status: child.status, restarts: child.restarts,
      instances: child.instances, declaredInstances: child.declaredInstances,
    })).sort(compare);
    if (!Number.isSafeInteger(instances) || instances < 1 || instances !== entry.instances ||
        !Number.isSafeInteger(restarts) || restarts < 0 || restarts !== entry.restarts ||
        new Set(children.map(child => child.name)).size !== children.length ||
        children.some(child => !child.name || !validPid(child.pid) || child.status !== 'online' ||
          !Number.isSafeInteger(child.instances) || child.instances < 1 || child.instances !== child.declaredInstances ||
          child.restarts !== null && (!Number.isSafeInteger(child.restarts) || child.restarts < 0)))
      throw Error('Incomplete or changing process inventory for ' + name);
    return { name, generation, pid, instances, restarts, children };
  }).sort(compare);
  return { roles, processes };
}

// Infrastructure sweeps can briefly report pending while the stack
// stays unchanged. Re-read only the status, never the dependency scan or
// any start operation. A different process invalidates the observation.
async function readyRegistryOwner(client, attempt, receipt, live, startReview, { duringReview = false } = {}) {
  const generationsMatch = duringReview ? matchesRunningGenerations : matchesServingGenerations;
  const deadline = performance.now() + 60_000;
  let previous;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    let timer;
    const status = await Promise.race([client.status(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Registry SDK owner observation timed out')), remaining);
    })]).finally(() => clearTimeout(timer));
    const pending = status.execution?.recovery?.status === 'pending';
    if (pending || previous) {
      const generations = new Map(live.apps.map(a => [a.handleKey, a.generation]));
      const stop = retainedStopId(live.stopOperation);
      const reason = runningOwnerMismatch(attempt, receipt, status, live, startReview, pending ? 'pending' : 'ready');
      if (reason) throw Error('The registry owner changed while waiting for readiness: ' + reason);
      if (!stop || (!duringReview && live.health?.status !== 'healthy') ||
          !generationsMatch(attempt, live, status, { stop }, generations))
        throw Error('The registry owner or application generations changed while waiting for readiness');
      const current = { epoch: status.execution.epoch, ...stackProcessInventory(status, live, generations) };
      if (previous && !isDeepStrictEqual(previous, current))
        throw Error('Registry SDK process inventory changed while waiting for readiness');
      previous = current;
    }
    if (!pending) return status;
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, deadline - performance.now()))));
  }
  throw Error('Registry SDK owner readiness remained pending');
}

// Stack health prioritizes an unhealthy member over an unknown one. Only
// wait out a failed measurement when every local member was actually seen.
function requireMeasuredStack(live) {
  const rows = live.health?.apps;
  const known = new Set(['healthy', 'degraded', 'unhealthy']);
  const statuses = new Map(Array.isArray(rows) ? rows.map(row => [row.name, row.status]) : []);
  if (!Array.isArray(rows) || !rows.length || statuses.size !== rows.length || rows.length !== live.apps.length ||
      rows.some(row => row.node !== 'local' || !known.has(row.status)) ||
      live.apps.some(app => app.health !== statuses.get(app.name)) ||
      live.health.status !== (rows.some(row => row.status === 'unhealthy') ? 'unhealthy' :
        rows.some(row => row.status === 'degraded') ? 'degraded' : 'healthy'))
    throw Error('Stack health is incomplete or stale during registry SDK verification');
}

function scopedWatches(view, generations, receipt, scope) {
  const prefix = scope.project + '/' + scope.stack + '/';
  if (view.apps.some(w => w.name.startsWith(prefix) && !generations.has(w.name))) return null;
  const watches = view.apps.filter(w => generations.has(w.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (watches.length && (!view.enabled || !view.watching) || new Set(watches.map(w => w.name)).size !== watches.length ||
      watches.some(w => !path.isAbsolute(w.directory) || w.generation !== generations.get(w.name)) ||
      !isDeepStrictEqual(watches.map(({ name, directory }) => ({ name, directory })),
        receipt.acceptance.watches.filter(w => generations.has(w.name)))) return null;
  return watches;
}

function stackReviewEvidence({ plan, digest }) {
  return { kind: 'stack-reattest', ownerId: plan.ownerId, epoch: plan.epoch, registrySdk: plan.registrySdk,
    review: digest, updates: [plan.accepted] };
}

function scopedReviewFile(root, instance, target, stop) {
  const key = sha256(JSON.stringify([instance, target.project, target.stack, stop]));
  return path.join(statePath(root), 'registry-review-' + key + '.json');
}

async function readStackReview(file) {
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(file) !== file ||
      typeof process.getuid === 'function' && (stat.uid !== process.getuid() || stat.mode & 0o077))
    throw Error('Untrusted registry review file');
  const review = await readJson(file);
  if (review?.plan?.protocol !== 1 || review.digest !== sha256(JSON.stringify(review.plan)))
    throw Error('The stack stop already has different or untrusted registry evidence');
  return review;
}

// One durable review per stack and stop. A subsequent health check cannot
// silently rebind the same stop to a different Git tip or worker generation.
async function stackReviewReceipt(root, review, publish) {
  const { plan } = review;
  // Checkout attestations never replace a stop review or authorize a launch.
  const file = plan.checkout ? path.join(statePath(root), 'registry-checkout-' + review.digest + '.json')
    : scopedReviewFile(root, plan.instance, plan, plan.registrySdk.stop);
  const stored = await readStackReview(file);
  if (!stored) {
    if (!publish) return false;
    // The SDK operation locks on both physical workspaces serialize writers.
    await atomic(file, JSON.stringify(review) + '\n', true, true);
    return stackReviewReceipt(root, review, false);
  }
  if (!isDeepStrictEqual(stored, review))
    throw Error('The stack stop already has different or untrusted registry evidence');
  return true;
}

// Reopen the stop-specific approval and the owner acceptance it was made
// against. A matching public Docker inventory alone says nothing about the
// bootstrap bytes, environment and declarations covered by the start digest.
async function approvedStackReview(root, instance, attempt, binding, configuration, startReview) {
  const { target } = attempt;
  const review = await readStackReview(scopedReviewFile(root, instance, target, binding.stop));
  const plan = review?.plan;
  if (!plan || plan.instance !== instance || plan.project !== target.project || plan.stack !== target.stack ||
      !isDeepStrictEqual(plan.runtimeScope, attempt.launch.scope) || !isDeepStrictEqual(plan.registrySdk, binding) ||
      plan.startReview !== startReview || !plan.ownerId || !/^[a-f0-9]{64}$/.test(plan.accepted ?? '') ||
      binding.stop === attempt.stop || !Array.isArray(plan.processes) || !plan.processes.length)
    throw Error('Changed preserve launch requires an exact accepted sdk reattest review for this stack and stop');
  const { readRuntimeUpdateReceipt } = await import('../dist/daemon/runtime-update.js');
  const origin = await readRuntimeUpdateReceipt(path.join(instance, 'runtime/local-updates'), plan.accepted);
  const prior = origin && reviewedStack(origin.plan.stacks, target);
  const base = prior?.registrySdk;
  if (!base || origin.plan.instance !== instance || prior.path !== configuration ||
      origin.acceptance?.ownerId !== plan.ownerId || plan.receiptSha256 !== sha256(JSON.stringify(origin)) ||
      !runtimeChain(attempt, origin, [], base) || !matchesRegistryAnchor(attempt, base, base.stop) ||
      base.stop === binding.stop || !sameRegistryInstallation(base, binding))
    throw Error('The scoped SDK approval no longer matches its accepted local owner');
  return review;
}

// A later stop gets a new approval. It cannot obscure a missing or replaced
// receipt at the current owner's last accepted handoff.
async function verifyAcceptedStackReview(root, attempt, receipt, prior) {
  if (!prior.registrySdk.scopedReview) return;
  const { scopedReview, ...anchor } = prior.registrySdk;
  const startReview = sourceRenewalBase(prior.sourceRenewals, prior.runtimeScope, prior.startReview, { stop: anchor.stop });
  const { digest } = await approvedStackReview(root, receipt.plan.instance, attempt, anchor, prior.path, startReview);
  if (!isDeepStrictEqual(scopedReview, { startReview, digest }))
    throw Error('The accepted owner has different scoped SDK evidence');
}

// A cold update may retain earlier decisions by a different owner only as
// an exact prefix already sealed by the previous accepted local plan.
async function reviewedSourceLaunch(target, owner, stop) {
  if (target.sourceRenewals === undefined) return target.startReview;
  if (!owner?.ownerId || !isProjectPath(owner.instance) || !stop)
    throw Error('A source renewal requires a confirmed local owner and stop');
  const { readRuntimeUpdateReceipt } = await import('../dist/daemon/runtime-update.js');
  const current = await readRuntimeUpdateReceipt(path.join(owner.instance, 'runtime/local-updates'));
  const prior = current && reviewedStack(current.plan.stacks, target);
  let accepted;
  if (prior?.sourceRenewals && prior.registrySdk?.stop === stop && current.plan.instance === owner.instance &&
      prior.path === target.path && isDeepStrictEqual(prior.runtimeScope, target.runtimeScope)) {
    if (current.phase === 'accepted' && current.acceptance?.ownerId === owner.ownerId ||
        current.plan.before.ownerId === owner.ownerId && isDeepStrictEqual(prior, target))
      accepted = prior.sourceRenewals;
  }
  return sourceRenewalBase(target.sourceRenewals, target.runtimeScope, target.startReview,
    { stop, ownerId: owner.ownerId, apps: target.apps, accepted });
}

// Only a runtime review can observe a development rebuild. The native
// controller verifies stable watches against the live generations and fences
// that process inventory through admission and shutdown. SDK transitions and
// checkout attestations never inherit this permission.
function runtimeMembersMatch(target, members, expected, watches) {
  const byName = new Map(members.map(app => [app.name, app]));
  const generations = new Set(members.map(app => app.generation));
  if (byName.size !== members.length || byName.size !== target.apps.length ||
      new Set(target.apps.map(app => app.generation)).size !== members.length) return false;
  const prefix = target.runtimeScope.project + '/' + target.runtimeScope.stack + '/';
  const projection = rows => rows.filter(w => w.name.startsWith(prefix))
    .map(({ name, directory }) => ({ name, directory })).sort((a, b) => a.name.localeCompare(b.name));
  const prior = Array.isArray(expected) ? projection(expected) : [];
  const verified = Array.isArray(watches) && isDeepStrictEqual(projection(watches), prior);
  if (Array.isArray(expected) && Array.isArray(watches) && !verified) return false;
  const watched = new Set(prior.map(w => w.name));
  return target.apps.every(app => {
    const old = byName.get(app.handleKey);
    if (!app.generation || !old?.generation) return false;
    if (old.generation === app.generation) return !Object.hasOwn(old, 'pid') || old.pid === app.pid;
    return verified && !generations.has(app.generation) && watched.has(app.handleKey);
  });
}

// Only a verified source rebuild may replace a process record. Compare every
// other field (including the receipt, roles, epoch, stop and watch definitions)
// against the independent approval before accepting that new generation.
async function matchesRuntimeApproval(saved, current, { live, view }, client) {
  if (isDeepStrictEqual(saved, current)) return true;
  const { watches, processes, ...prior } = saved;
  const { watches: observed, processes: members, ...now } = current;
  if (!isDeepStrictEqual(prior, now) || !Array.isArray(watches) || !Array.isArray(processes) ||
      processes.length !== members.length || watches.length !== observed.length) return false;
  const changed = new Set();
  for (const [i, process] of processes.entries()) {
    const next = members[i];
    if (process.name !== next.name || process.instances !== next.instances) return false;
    if (process.generation !== next.generation) changed.add(process.name);
    else if (!isDeepStrictEqual(process, next)) return false;
  }
  if (!changed.size || !watches.every((watch, i) =>
    isDeepStrictEqual(changed.has(watch.name) ? { ...watch, generation: observed[i].generation } : watch, observed[i])))
    return false;
  const { readRuntimeWatches } = await import('../dist/daemon/runtime-update-host.js');
  const names = new Set(observed.map(w => w.name));
  const verified = await readRuntimeWatches([live], {
    getWatchStatus: async () => ({ ...view, apps: view.apps.filter(w => names.has(w.name)) }),
    inspectSourceWatch: args => client.inspectSourceWatch(args),
  }, true);
  return runtimeMembersMatch(live, processes, watches, verified);
}

// Subsequent owners must have taken over this same proof through a complete local update.
async function scopedRuntimeReview(root, owner, attempt, binding, target, startReview) {
  if (typeof owner?.ownerId !== 'string' || !owner.ownerId || !isProjectPath(owner.instance))
    throw Error('A changed registry launch requires the reviewed local owner and instance');
  const { instance, ownerId } = owner;
  const { plan, digest } = await approvedStackReview(root, instance, attempt, binding, target.path, startReview);
  const scopedReview = { startReview, digest };
  const proof = { ...binding, scopedReview };
  if (ownerId === plan.ownerId) {
    if (!runtimeMembersMatch(target, plan.processes, plan.watches, owner.watches))
      throw scopedSdkError(target, 'The scoped SDK owner or serving generations changed after review');
    return scopedReview;
  }

  const { readRuntimeUpdateReceipt } = await import('../dist/daemon/runtime-update.js');
  const current = await readRuntimeUpdateReceipt(path.join(instance, 'runtime/local-updates'));
  const prior = current && reviewedStack(current.plan.stacks, target);
  if (prior && current.plan.instance === instance && prior.path === target.path &&
      sourceRenewalBase(prior.sourceRenewals, prior.runtimeScope, prior.startReview, { stop: binding.stop }) === startReview &&
      isDeepStrictEqual(prior.registrySdk, proof)) {
    // During admission, shutdown, restoration and acceptance the durable
    // plan, rather than a live pre-stop process, supplies the prior scope.
    if (current.plan.before.ownerId === ownerId && (target.registrySdk || ['draining', 'aborted'].includes(current.phase)) &&
        isDeepStrictEqual(prior, { ...target, registrySdk: proof }))
      return scopedReview;
    if (current.acceptance?.ownerId === ownerId && runtimeChain(attempt, current, [], proof)) {
      const accepted = reviewedStack(current.acceptance.stacks, target);
      const members = accepted.apps.map(app => ({ name: app.handleKey, generation: app.generation }));
      if (runtimeMembersMatch(target, members, current.acceptance.watches, owner.watches))
        return scopedReview;
    }
  }
  throw scopedSdkError(target, 'The scoped SDK owner or serving generations changed without an accepted local handoff');
}

async function runtimeLaunchEvidence(root, attempt, live, client, previous, installed, observeRegistration, startReview, checkout) {
  const { readRuntimeUpdateReceipt } = await import('../dist/daemon/runtime-update.js');
  const home = path.resolve(process.env.OMNITRON_HOME ?? path.join(os.homedir(), '.omnitron'));
  const directory = path.join(home, 'runtime/local-updates');
  const receipt = await readRuntimeUpdateReceipt(directory);
  if (receipt?.phase !== 'accepted' || receipt.plan.instance !== home) return null;
  const planned = reviewedStack(receipt.plan.stacks, attempt.target);
  const registration = planned?.registrySdk ? await observeRegistration() : undefined;
  const binding = registration
    ? await registryAnchor(registration.registeredPath, root, attempt, installed, retainedStopId(live.stopOperation)) : undefined;
  if (!binding && installed.projectCommit !== attempt.distribution.revision) return null;
  const history = [];
  if (previous) {
    for (const digest of previous.updates.slice(0, -1)) {
      const prior = await readRuntimeUpdateReceipt(directory, digest);
      if (!prior) return null;
      history.push(prior);
    }
  } else if (!binding && !runtimeChain(attempt, receipt, history)) {
    for (const file of await fs.readdir(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file) || file === receipt.digest + '.json') continue;
      const prior = await readRuntimeUpdateReceipt(directory, file.slice(0, -5));
      if (prior?.acceptance) history.push(prior);
    }
  }
  const status = binding ? await readyRegistryOwner(client, attempt, receipt, live, startReview) : await client.status();
  if (binding && (binding.stop !== planned.registrySdk.stop || binding.revision !== planned.registrySdk.revision)) {
    await verifyAcceptedStackReview(root, attempt, receipt, planned);
    const sample = { attempt, receipt, status, live, binding, registration, startReview, view: await client.getWatchStatus() };
    const review = binding.stop === planned.registrySdk.stop ? await checkout(sample) : registryStackReview(sample);
    if (!await stackReviewReceipt(root, review, false)) {
      if (review.plan.checkout) throw Error('The static checkout needs sdk reattest --check and approval with --review');
      return null;
    }
    if (!isDeepStrictEqual(receipt, await readRuntimeUpdateReceipt(directory))) return null;
    return stackReviewEvidence(review);
  }
  const sourceReview = servingSourceReview(attempt, receipt, live, binding, registration);
  if (binding && sourceReview !== attempt.digest) {
    // After a cold start the new owner and generations are proved by the
    // accepted plan. Reopen the exact independent approval carried into it.
    const scoped = await approvedStackReview(root, home, attempt, binding, planned.path, sourceReview);
    binding.scopedReview = { startReview: sourceReview, digest: scoped.digest };
  }
  if (!acceptsRuntimeLaunch({ attempt, receipt, history, status, live, binding, registration })) return null;
  const chain = runtimeChain(attempt, receipt, history, binding);
  // A protocol-1 registry anchor is a single, independently checked baseline.
  // Older unanchored chains must still prove the original checkout directly.
  if (!binding) for (const link of chain) {
    if (await fs.realpath(reviewedStack(link.plan.stacks, attempt.target).path) !== root) return null;
  }
  const view = await client.getWatchStatus();
  const generations = new Map(live.apps.map(a => [a.handleKey, a.generation]));
  if (!scopedWatches(view, generations, receipt, attempt.launch.scope) ||
      !isDeepStrictEqual(receipt, await readRuntimeUpdateReceipt(directory))) return null;
  return { kind: 'local-sync', ownerId: receipt.acceptance.ownerId, epoch: status.execution.epoch,
    ...(binding && { registrySdk: binding }),
    chainSha256: sha256(JSON.stringify(chain)),
    updates: chain.map(r => r.digest).reverse() };
}

async function verifyDistributionFiles(root, attempt, launch, signal, allowReviewedRevision, verifyInstallation = verifySdkInstallation,
  archiveScope, runtimeRevision) {
  const expected = attempt.distribution;
  const transition = await sdkTransitionStatus(root);
  assertDistributionReceipt(root, transition, attempt, launch);
  // Only the read-only registry handoff can carry a historical consumer
  // revision. SDK selection, mutation and explicit reattestation still bind HEAD.
  if (runtimeRevision !== undefined && (attempt.mode !== 'registry' || !expected.release?.directory ||
      verifyInstallation !== verifyRuntimeRegistryInstallation || !sameConsumerFormat(expected.revision, runtimeRevision)))
    throw Error('A runtime revision requires a reviewed registry SDK installation');
  const installed = await inspectSdkBindings(root, undefined, { registryArtifacts: expected.release?.directory, archiveScope, runtimeRevision });
  if (installed.mode !== attempt.mode || !isDeepStrictEqual(installed.release, expected.release) ||
      (!allowReviewedRevision && installed.projectCommit !== expected.revision) ||
      installed.frameworkCommit !== expected.framework || installed.verifiedImports !== expected.imports ||
      lockIdentity(await distributionLock(root)) !== expected.lock || await distributionInputDigest(root, signal) !== expected.inputs)
    throw Error('Vendored distribution differs from the acknowledged start');
  await verifyInstallation(root, transition.id, signal);
  const target = attempt.mode === 'registry' ? attempt.target : undefined;
  if (runtimeRevision === undefined) await verifyDistributionCheckout(root, installed.projectCommit, undefined, { target });
  await verifyDistributionCheckout(transition.source, attempt.previousRevision, undefined, { target, previous: true });
  return installed;
}

export function retainedStopId(stop) {
  if (stop?.phase !== 'stopped' || stop.intentCommitted !== true || stop.keepInfrastructure !== true ||
      stop.error !== undefined || ![stop.startedAt, stop.completedAt, stop.supersededAt].every(value =>
        typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value)) return undefined;
  return stop.startedAt <= stop.completedAt && stop.completedAt <= stop.supersededAt &&
    Date.parse(stop.supersededAt) <= Date.now() ? stop.id : undefined;
}

function isProjectPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
}

// Only the registered checkout boundary can be a link. The catalogue may
// spell the configuration relative to the link or to its physical target.
function registryConfigurationPath(registeredPath, root, directory) {
  if (![registeredPath, root, directory].every(isProjectPath)) return null;
  if (inside(registeredPath, directory)) return path.join(root, path.relative(registeredPath, directory));
  return inside(root, directory) ? directory : null;
}

async function verifyRegistryConfiguration(registeredPath, root, directory) {
  const expected = registryConfigurationPath(registeredPath, root, directory);
  if (!expected || await fs.realpath(registeredPath) !== root || await fs.realpath(directory) !== expected)
    throw Error('Registry SDK project registration or configuration changed');
  await verifyInheritedConfiguration(root, expected);
}

function matchesRegistryAnchor(attempt, anchor, stop) {
  return anchor.protocol === 1 && isProjectPath(anchor.registeredPath) && isProjectPath(anchor.root) &&
    anchor.root === attempt.profile.root && anchor.transition === attempt.transition && anchor.review === attempt.review &&
    anchor.lock === attempt.distribution.lock && anchor.framework === attempt.distribution.framework &&
    anchor.inputs === attempt.distribution.inputs && anchor.imports === attempt.distribution.imports &&
    anchor.release === attempt.distribution.release.sha256 && anchor.imports > 0 &&
    [anchor.review, anchor.lock, anchor.inputs, anchor.release, anchor.attemptSha256].every(h => /^[a-f0-9]{64}$/.test(h)) &&
    typeof anchor.framework === 'string' && /^[a-f0-9]{40}$/.test(anchor.framework) &&
    sameConsumerFormat(attempt.distribution.revision, anchor.revision, anchor.tree) &&
    anchor.attemptSha256 === sha256(JSON.stringify(attempt)) &&
    anchor.stop === stop && typeof stop === 'string' && stop.length > 0;
}

async function registryTree(root, revision) {
  const { tree } = await consumerCommit(revision, async args =>
    (await exec('git', ['--no-replace-objects', ...args], { cwd: root })).stdout);
  return tree;
}

async function registryAnchor(registeredPath, root, attempt, installed, stop, runtimeRevision) {
  const revision = installed.projectCommit;
  const anchor = { protocol: 1, registeredPath, root, revision, tree: await registryTree(root, revision), stop,
    transition: attempt.transition, review: attempt.review, attemptSha256: sha256(JSON.stringify(attempt)),
    lock: attempt.distribution.lock, inputs: attempt.distribution.inputs, release: installed.release?.sha256,
    framework: installed.frameworkCommit, imports: installed.verifiedImports };
  if (!matchesRegistryAnchor(attempt, anchor, stop)) throw Error('Registry SDK or retained stop is not eligible for local review');
  if (runtimeRevision === undefined) await verifyDistributionCheckout(root, revision, undefined, { target: attempt.target });
  else if (revision !== runtimeRevision) throw Error('Registry SDK inspection changed the selected installation');
  return anchor;
}

// The SDK launch or the exact stop approval supplies the revision. The
// consumer's working tree cannot supply or advance that approval.
async function runtimeRegistrySource(registeredPath, root, attempt, stack, stop, owner) {
  const startReview = await reviewedSourceLaunch(stack, owner, stop);
  if (startReview === attempt.digest) return { startReview, revision: attempt.distribution.revision };
  if (!owner?.ownerId || !isProjectPath(owner.instance) || !stop)
    throw Error('A changed registry launch requires the reviewed local owner and instance');
  const saved = await readStackReview(scopedReviewFile(root, owner.instance, attempt.target, stop));
  const pin = saved?.plan?.registrySdk;
  if (!pin || pin.registeredPath !== registeredPath || pin.root !== root || !matchesRegistryAnchor(attempt, pin, stop))
    throw scopedSdkError(stack, 'Changed preserve launch requires an exact accepted sdk reattest review for this stack and stop');
  return { startReview, revision: pin.revision, pin };
}

/** Recheck the selected installation without issuing a consumer transition. */
export async function inspectRuntimeRegistrySdk(registeredPath, target, stop, signal, owner) {
  // Registration can point at a linked checkout. Resolve only that boundary.
  // Receipts and SDK state below it still require symlink-free paths.
  signal?.throwIfAborted();
  if (!isProjectPath(registeredPath)) throw Error('Expected an absolute registered project path');
  const root = await fs.realpath(registeredPath);
  if (target.registrySdk && (target.registrySdk.registeredPath !== registeredPath || target.registrySdk.root !== root))
    throw Error('Registered project changed during SDK review');
  const proof = await inspectRegistryCheckout(registeredPath, root, target, stop, signal, owner);
  if (proof) await verifyRegistryConfiguration(registeredPath, root, target.path);
  signal?.throwIfAborted();
  if (await fs.realpath(registeredPath) !== root) throw Error('Registered project changed during SDK review');
  return proof;
}

// Reject stale consumers before starting *any* of the full SDK walks. Nothing
// from this gate is reused as positive evidence, even in the same preparation.
export async function preflightRuntimeRegistrySdks(reads, owner, reviewed, signal) {
  for (const { registeredPath, stack, stop } of reads) {
    signal?.throwIfAborted();
    if (!isProjectPath(registeredPath)) throw Error('Expected an absolute registered project path');
    const root = await fs.realpath(registeredPath);
    const active = await registryInspectionLaunch(registeredPath, root, stack);
    const pin = reviewed && reviewedStack(reviewed, stack)?.registrySdk;
    if (!active) {
      if (pin) throw Error('Registry SDK evidence changed during local review');
      continue;
    }
    const { attempt } = active.record;
    const source = await runtimeRegistrySource(registeredPath, root, attempt, stack, stop, owner);
    if (pin && (pin.registeredPath !== registeredPath || pin.root !== root || !matchesRegistryAnchor(attempt, pin, stop) ||
        pin.revision !== source.revision || pin.tree !== await registryTree(root, source.revision)))
      throw Error('Registry SDK evidence changed during local review');
    await verifyDistributionCheckout(attempt.profile.source, attempt.previousRevision, signal, { target: stack, previous: true });
  }
}

async function registryInspectionLaunch(registeredPath, root, target) {
  // A released launch leaves the historical attempt on disk. Only a current
  // selection with a live launch can make that attempt authoritative.
  const selection = await sdkTransitionStatus(root);
  if (selection && !sdkTransitionSettled(selection.phase)) throw Error('SDK transition is unfinished');
  if (!selection?.launch || selection.launch.target.stack !== target.stack) {
    // Do not drop a previously visible configuration-local transition when
    // the public project points to a different checkout.
    if (target.path !== registeredPath) {
      const directory = await fs.realpath(target.path);
      const local = directory !== root && await sdkTransitionStatus(directory);
      if (local && (!sdkTransitionSettled(local.phase) || local.launch?.target.stack === target.stack))
        throw Error('SDK transition belongs to a different registered project');
    }
    return undefined;
  }
  await verifyRegistryConfiguration(registeredPath, root, target.path);
  if (selection.phase !== 'committed' || await profileStatus(root))
    throw Error('Active SDK selection conflicts with the launch receipt');
  const record = await startAttempt(root, target.stack);
  const { attempt, scope } = record;
  if (!isDistributionAttempt(attempt) || attempt.transition !== selection.id)
    throw Error('Active SDK launch has no matching distribution attempt');
  const launch = acknowledgedLaunch(root, target.stack, scope, attempt);
  assertDistributionReceipt(root, selection, attempt, launch);
  if (attempt.mode !== 'registry') return undefined;
  const applications = new Map(target.apps.map(app => [app.handleKey, app.name]));
  if (attempt.state !== 'confirmed' || target.project !== attempt.target.project ||
      !isDeepStrictEqual(target.runtimeScope, launch.scope) ||
      typeof target.startReview !== 'string' || !/^[a-f0-9]{64}$/.test(target.startReview) || target.infrastructureReview !== target.startReview ||
      target.selection?.kind !== 'working-tree' || target.savedSelection?.kind !== 'unreported' ||
      target.infrastructureMode !== 'preserve' || target.preservationRenewal ||
      applications.size !== target.apps.length || applications.size !== launch.applications.size ||
      [...launch.applications].some(([key, [name]]) => applications.get(key) !== name) ||
      await fs.realpath(root) !== root) throw Error('Registry SDK launch does not match the reviewed stack');
  await assertSourceAvailable(attempt.profile.source);
  return { record, launch };
}

async function inspectRegistryCheckout(registeredPath, root, target, stop, signal, owner) {
  const active = await registryInspectionLaunch(registeredPath, root, target);
  if (!active) return undefined;
  const { record, launch } = active;
  const { attempt } = record;
  const source = await runtimeRegistrySource(registeredPath, root, attempt, target, stop, owner);
  const installed = await verifyDistributionFiles(root, attempt, launch, signal, true, verifyRuntimeRegistryInstallation,
    owner?.archiveScope, source.revision);
  const anchor = await registryAnchor(registeredPath, root, attempt, installed, stop, source.revision);
  if (source.pin)
    anchor.scopedReview = await scopedRuntimeReview(root, owner, attempt, anchor, target, source.startReview);
  if (target.registrySdk && !isDeepStrictEqual(target.registrySdk, anchor))
    throw Error('Registry SDK evidence changed during local review');
  assertDistributionReceipt(root, await sdkTransitionStatus(root), attempt, launch);
  if ((await startAttempt(root, target.stack)).sha256 !== record.sha256) throw Error('Registry SDK evidence changed during local review');
  return anchor;
}

async function registryRegistration(root, service, project, current, scope, requireEnabled = false) {
  const { configurationPath } = await import('../dist/project/local-stack-inventory.js');
  const registrations = (await service.listProjects()).filter(entry => entry.name === project);
  if (registrations.length !== 1) throw Error('Registry SDK project registration changed');
  if (requireEnabled && !registrations[0].enabledStacks?.includes(current.name))
    throw Error('Registry SDK stack is no longer enabled');
  const registeredPath = registrations[0].path;
  const directory = configurationPath(registrations[0], current, scope);
  await verifyRegistryConfiguration(registeredPath, root, directory);
  return { registeredPath, directory, ...(current.sourceRenewals && {
    renewal: renewalRegistration(directory, registrations[0].registeredAt) }) };
}

async function verifyDistributionAcceptance(root, attempt, launch, service, signal, confirmHealth, statusClient) {
  const { waitForStackHealth } = await import('../dist/commands/stack-readiness.js');
  const { project, stack } = attempt.target;
  const installed = await verifyDistributionFiles(root, attempt, launch, signal, Boolean(statusClient));
  const startReview = await verifyLaunchReview(service, attempt.target, statusClient ? previewLaunch : attempt.digest);
  let evidence, registration, original = false;
  const checkout = registryCheckoutProbe();
  const current = confirmHealth ? await confirmHealth() : await waitForStackHealth(async () => {
    signal?.throwIfAborted();
    const info = await service.getStack({ project, stack });
    if (statusClient && info.infrastructureReview !== startReview)
      throw Error('The observed preserve launch differs from the reviewed SDK start');
    if (statusClient && (installed.projectCommit !== attempt.distribution.revision ||
        info.apps.some(a => launch.generations.get(a.handleKey) !== a.generation))) {
      const proof = await runtimeLaunchEvidence(root, attempt, info, statusClient, evidence, installed, async () => {
        registration ??= await registryRegistration(root, service, project, info, launch.scope, true);
        return registration;
      }, startReview, checkout);
      if (original || !proof || evidence && !isDeepStrictEqual(evidence, proof))
        throw Error('The accepted local update does not prove the current SDK generations');
      evidence = proof;
    } else {
      if (evidence || startReview !== attempt.digest) throw Error('The serving generation or start changed during SDK inspection');
      assertLaunchedStack(info, launch);
      original = true;
    }
    return info;
  }, 90_000, () => {});
  if (evidence?.registrySdk) {
    if (startReview !== attempt.digest || evidence.kind === 'stack-reattest')
      await verifyLaunchReview(service, attempt.target, startReview);
    await verifyDistributionCheckout(root, installed.projectCommit, undefined, { target: attempt.target });
    if (!isDeepStrictEqual(registration, await registryRegistration(root, service, project, current, launch.scope, true)))
      throw Error('Registry SDK project registration changed');
  }
  assertDistributionReceipt(root, await sdkTransitionStatus(root), attempt, launch);
  return { current, installed, evidence };
}

// File selection has its own durable receipt. Only an acknowledged launch
// followed by an acknowledged, generation-bound stop may roll that receipt back.
async function startDistributionConsumer(root, change, transition, signal) {
  const { stack, start } = change.plan;
  const { waitForStackHealth } = await import('../dist/commands/stack-readiness.js');
  const { client, state, project } = await localStack(root, stack, distributionLaunchCapabilities);
  const scope = project + '/' + stack;
  try {
    const service = await client.service('OmnitronProject');
    const read = () => service.getStack({ project, stack });
    const launch = stoppedLaunch(state, stack);
    const record = await startAttempt(root, stack);
    if (start.attemptsSha256 !== record.sha256 || start.target.project !== project ||
        start.stop !== launch.stop || !isDeepStrictEqual(start.scope, launch.scope) ||
        !isDeepStrictEqual(new Map(start.applications), launch.applications) || record.scope && record.scope !== scope ||
        (typeof record.attempt === 'string' ? record.attempt : record.attempt?.stop) === launch.stop)
      throw Error('The reviewed stopped consumer changed or already received a start request');

    const attempt = { protocol: 1, mode: change.plan.operation, plan: change.plan, stop: launch.stop, transition, review: change.digest,
      profile: { root, source: change.source }, distribution: change.plan.after, previousRevision: change.plan.before.revision,
      state: 'requested', target: start.target, digest: start.digest, launch: { ...launch, applications: start.applications } };
    let previous = record.attempts, previousDigest = record.sha256;
    const save = async () => {
      if ((await startAttempt(root, stack)).sha256 !== previousDigest) throw Error('SDK start evidence changed');
      previous = { ...previous, [scope]: JSON.parse(JSON.stringify(attempt)) };
      const bytes = JSON.stringify(previous) + '\n';
      await atomic(record.file, bytes, true);
      previousDigest = sha256(bytes);
    };
    await verifySdkInstallation(root, transition, signal);
    await change.verifyInputs();
    // The install may have changed between its first verification and the
    // ownership scan. Compare against the committed archives again.
    await verifyLinks(root, null, await inventory(root), change.after.baseline);
    await verifyLaunchReview(service, start.target, start.digest);
    if (!isDeepStrictEqual(stoppedLaunch(await read(), stack), launch)) throw Error('Stopped consumer changed before launch');
    signal.throwIfAborted();
    await save();
    await fenceSdkLaunch(root, transition, start, change.digest);
    signal.throwIfAborted();
    const launchedAt = Date.now();
    const started = await service.startStack({ ...start.target, review: start.digest });
    assertLaunchedStack(started, launch);
    launch.generations = new Map(started.apps.map(app => [app.handleKey, app.generation]));
    attempt.generations = [...launch.generations];
    attempt.state = 'acknowledged';
    await acknowledgeSdkLaunch(root, transition, change.digest, attempt.generations);
    await save();
    const observed = async () => {
      signal.throwIfAborted();
      const current = await read();
      assertLaunchedStack(current, launch);
      return current;
    };
    const first = Date.parse(started.health?.observedAt);
    const stopFailed = async (error, last, failedTwice) => {
      await verifySdkInstallation(root, transition, signal);
      await change.verifyInputs();
      await verifyLinks(root, null, await inventory(root), change.after.baseline);
      const target = { project, stack, keepInfrastructure: true };
      const review = await service.reviewStackStop(target);
      const stopIntent = reviewedSdkStop(target, review, launch);
      const fresh = await observed();
      if (!(Date.parse(fresh.health.observedAt) > Date.parse(last.health.observedAt)) || !failedTwice(fresh)) throw error;
      signal.throwIfAborted();
      attempt.state = 'stop-requested';
      attempt.stopIntent = stopIntent;
      await fenceSdkStop(root, transition, change.digest, stopIntent);
      await save();
      signal.throwIfAborted();
      const stopped = await service.stopStack({ ...target, review: review.digest });
      const next = stoppedLaunch(stopped, stack);
      if (!stopped.stopOperation.keepInfrastructure || next.stop === launch.stop ||
          !isDeepStrictEqual(next.scope, launch.scope) || !isDeepStrictEqual(stoppedLaunch(await read(), stack), next))
        throw Error('The owner did not confirm a new application-only stop');
      attempt.state = 'stopped';
      attempt.recoveryStop = next.stop;
      await save();
      const receipt = await sdkTransitionStatus(root);
      await releaseSdkLaunch(root, transition, receipt.launch, next);
      throw new ConfirmedConsumerFailure('The launched consumer failed health and was stopped with infrastructure preserved', { cause: error });
    };
    const confirmHealth = async () => {
      const failedTwice = trackSdkFailures(launch.generations, launchedAt);
      let last, pending = false, closed = false;
      try {
        return await waitForStackHealth(async () => {
          // A deadline can win the race against the RPC. A rejected or
          // outstanding read leaves the outcome unknown, even after failures.
          pending = true;
          const info = await observed();
          if (closed) throw Error('SDK readiness observation already closed');
          failedTwice(info);
          last = info;
          pending = false;
          return info;
        }, start.healthTimeoutMs, () => {});
      } catch (error) {
        if (pending || last?.health?.status !== 'unhealthy' || !(Date.parse(last.health.observedAt) > first)) throw error;
        return stopFailed(error, last, failedTwice);
      } finally { closed = true; }
    };
    await confirmHealth();
    await verifyDistributionAcceptance(root, attempt, launch, service, signal, confirmHealth);
    signal.throwIfAborted();
    attempt.state = 'confirmed';
    await save();
  } finally {
    await client.disconnect();
  }
}

async function verifySelectedProfile(profile) {
  const state = statePath(profile.root);
  if (!isDeepStrictEqual(await profileStatus(profile.root), profile) ||
      !isDeepStrictEqual(await optionalJson(path.join(state, 'install.json')), profile) ||
      !isDeepStrictEqual(await desiredProfile(profile.root, profile.source, await distributionLock(profile.root)), profile))
    throw Error('SDK selection or package graph changed during verification');
  await verifyLinks(profile.root, profile);
}

async function startStoppedStack(profile, stack, review, checkpoint, packages, persist, signal, beforeStart) {
  const { client, state, project } = await localStack(profile.root, stack);
  const scope = project + '/' + stack;
  let requested = false;
  try {
    const service = await client.service('OmnitronProject');
    const { target, launch, digest } = review;
    if (target.project !== project || !isDeepStrictEqual(stoppedLaunch(state, stack), launch))
      throw Error('The stopped stack changed during SDK preparation for ' + scope);
    const stateDir = statePath(profile.root);
    const attemptFile = path.join(stateDir, 'start-attempts.json');
    const attempts = (await optionalJson(attemptFile)) ?? {};
    if ((typeof attempts[scope] === 'string' ? attempts[scope] : attempts[scope]?.stop) === launch.stop)
      throw Error('This stop already had a start request. Inspect stack status and existing SDK receipts for ' + scope);
    await verifySelectedProfile(profile);
    await verifyOutputs(profile, checkpoint.hashes);
    await verifyLaunchReview(service, target, digest);
    if (!isDeepStrictEqual(stoppedLaunch(await service.getStack({ project, stack }), stack), launch))
      throw Error('The stopped stack changed before starting ' + scope);
    if (beforeStart) await beforeStart();
    else {
      await verifyInputs(profile, checkpoint.inputs, signal);
      await verifyOutputs(profile, checkpoint.hashes);
    }
    signal?.throwIfAborted();
    // One request per durable stop, even after a crashed CLI or lost RPC reply.
    const attempt = { protocol: 1, state: 'requested', stop: launch.stop, profile, target, digest,
      build: { inputs: checkpoint.inputs, hashes: checkpoint.hashes },
      launch: { ...launch, applications: [...launch.applications] } };
    const saveAttempt = async () => atomic(attemptFile, JSON.stringify({ ...attempts, [scope]: attempt }) + '\n', true);
    await saveAttempt();
    requested = true;
    const started = await service.startStack({ ...target, review: digest });
    assertLaunchedStack(started, launch);
    for (const app of started.apps)
      if (review.priorReceipts?.[app.handleKey]?.generation === app.generation)
        throw Error('Owner returned the previously recorded generation for ' + app.handleKey);
    launch.generations = new Map(started.apps.map(app => [app.handleKey, app.generation]));
    attempt.state = 'acknowledged';
    attempt.generations = [...launch.generations];
    await saveAttempt();
    const result = await confirmStartedStack(profile, stack, checkpoint, packages, launch, persist, signal);
    attempt.state = 'confirmed'; await saveAttempt();
    console.log(`Development SDK start confirmed for ${scope}: ${result.confirmed.length} watched applications, ${result.optedOut.length} opted out of owner refresh`);
  } catch (error) {
    if (!requested) throw error;
    let observed;
    try {
      const info = await client.service('OmnitronProject').then(service => service.getStack({ project, stack }));
      observed = info.status + ' (' + info.apps.map(app => app.name + ': ' + app.status).join(', ') + ')';
    } catch { observed = 'unavailable'; }
    throw new Error(`Reviewed start was sent once to ${scope}. Current stack: ${observed}. SDK readiness is unconfirmed: ${error.message}. Inspect sdk reconcile --stack ${stack} --check; do not repeat the start.`, { cause: error });
  } finally {
    await client.disconnect();
  }
}

// A stored successful start reply is evidence of its exact generations. Merely
// observing online processes after a lost reply cannot establish that identity.
async function confirmStartedStack(profile, stack, checkpoint, packages, launch, persist, signal) {
  const result = await refresh(profile.root, stack, checkpoint, packages, undefined, signal, launch);
  await verifySelectedProfile(profile);
  const { client, project } = await localStack(profile.root, stack);
  try {
    const confirm = async () => {
      const service = await client.service('OmnitronProject');
      assertLaunchedStack(await service.getStack({ project, stack }), launch);
      const observed = await client.getWatchStatus();
      for (const name of result.confirmed) {
        const receipt = checkpoint.applications[project + '/' + stack][name];
        if (!observed.enabled || !observed.watching || !observed.apps.some(app => app.name === name &&
            app.generation === receipt.generation && app.definitionRevision === receipt.definitionRevision))
          throw Error('Source binding changed before recording ' + name);
      }
    };
    if (persist) await persist(confirm); else await confirm();
    return result;
  } finally { await client.disconnect(); }
}

async function verifyOutputs(profile, hashes) {
  for (const [name, digest] of Object.entries(hashes)) {
    if (await buildDigest(profile.links[name]) !== digest)
      throw Error(`SDK output changed while confirming ${name}; application readiness was not recorded. Run sdk dev again`);
  }
}

async function checkpointSdkBuild(profile, built, stack, signal, packages, review, locked = false, beforeStart) {
  const checkpoint = path.join(statePath(profile.root), 'built.json');
  const prior = await optionalJson(checkpoint);
  const hashes = prior?.source === profile.source ? prior.hashes : {};
  const next = Object.fromEntries(Object.entries(hashes).filter(([name]) => Object.hasOwn(profile.links, name)));
  const inputs = Object.fromEntries(Object.entries(prior?.schema === 3 && prior.source === profile.source ? prior.inputs ?? {} : {})
    .filter(([name]) => Object.hasOwn(profile.links, name)));
  const changed = new Set();
  for (const [name, digest] of Object.entries(built.hashes)) {
    next[name] = digest;
    inputs[name] = built.inputs[name];
    if (hashes[name] !== next[name]) changed.add(name);
  }
  signal?.throwIfAborted();
  const nextCheckpoint = { schema: 3, source: profile.source, hashes: next, inputs,
    applications: prior?.schema === 3 && prior.source === profile.source && prior.applications &&
      typeof prior.applications === 'object' && !Array.isArray(prior.applications) ? prior.applications : {} };
  if (review) {
    const scope = review.target.project + '/' + stack;
    review.priorReceipts = nextCheckpoint.applications[scope];
    delete nextCheckpoint.applications[scope];
  }
  const sourceState = beforeStart ? statePath(profile.source) : await prepareState(profile.source);
  const persist = async (confirmLaunch) => {
    if (!locked) {
      await assertSourceAvailable(profile.source);
      await assertSourceAvailable(profile.root);
      await requireSdkMutationAuthority();
    }
    await verifyOutputs(profile, next);
    await verifyInputs(profile, inputs, signal);
    if (confirmLaunch) {
      await confirmLaunch();
      await verifyInputs(profile, inputs, signal);
    }
    await verifyOutputs(profile, next);
    signal?.throwIfAborted();
    await saveSdkBuildCheckpoint(profile.root, nextCheckpoint);
  };
  const save = () => locked ? persist() : exclusively(sourceState, persist, signal);
  // A completed build is a separate fact from any application's loaded modules.
  // Build-only use and another stack's receipt cannot certify this stack.
  // Strict reuse already has this verified build. Its first write belongs to
  // the guarded start request; new application receipts follow the acknowledgement.
  if (!beforeStart) await save();
  if (stack) {
    packages ??= new Map([...(await inventory(profile.source)), ...(await inventory(profile.root))]);
    if (review) {
      // A cold launch must consume one stable build, including during daemon RPC.
      // persist() already runs under this writer lock and never reacquires it.
      const launch = () => startStoppedStack(profile, stack, review, nextCheckpoint, packages, persist, signal, beforeStart);
      if (locked) await launch();
      else await exclusively(sourceState, launch, signal);
    } else await refresh(profile.root, stack, nextCheckpoint, packages, save, signal);
  } else {
    console.log(changed.size ? 'Development SDK build ready: ' + [...changed].join(', ') : 'Development SDK build is current');
  }
}

export async function watchSdk(profile, stack, signal) {
  if (stack) {
    const { client } = await localStack(profile.root, stack);
    await client.disconnect();
  }
  const verified = {};
  let pending = true, closed = false;
  let handles = [], watching = '';
  let timer, running, onAbort, rejectWatching;
  function observe(graph) {
    const configuration = JSON.stringify([graph.directories, graph.ignore]);
    if (configuration === watching) return;
    const next = [];
    let failure;
    for (const recursive of [false, true]) {
      const directories = graph.directories.filter(([, deep]) => deep === recursive).map(([directory]) => directory);
      if (!directories.length) continue;
      const handle = new FileWatcher(directories, { poll: true, pollInterval: 1000, debounce: 150,
        extensions: [], ignore: graph.ignore, recursive, persistent: true });
      handle.on('change', schedule);
      handle.once('error', error => { failure = error; rejectWatching(error); });
      next.push(handle);
    }
    for (const handle of next) {
      handle.start();
      if (failure) {
        for (const candidate of next) candidate.close();
        throw failure;
      }
    }
    for (const handle of handles) handle.close();
    handles = next;
    watching = configuration;
    // Recheck after changing observers so an edit between Turbo's plan and a
    // new polling baseline cannot disappear inside that setup window.
    pending = true;
  }
  async function rebuild() {
    pending = false;
    const graph = await watchGraph(profile, signal);
    observe(graph);
    const names = Object.keys(graph.inputs).filter(name => !isDeepStrictEqual(verified[name], graph.inputs[name]));
    if (!names.length) return false;
    const built = await build(profile, names, signal);
    await verifyLinks(profile.root, profile);
    await checkpointSdkBuild(profile, built, stack, signal);
    Object.assign(verified, built.inputs);
    return true;
  }
  const flush = async () => {
    if (closed || running || signal.aborted || !pending) return;
    running = rebuild();
    let replay = true;
    try {
      if (await running && !signal.aborted) console.log('Development SDK rebuild complete');
    } catch (error) {
      if (!signal.aborted) {
        replay = pending;
        pending = true;
        console.error('SDK build or refresh failed:', error.message);
      }
    } finally {
      running = undefined;
      if (!closed && !signal.aborted && pending && replay) queueMicrotask(flush);
    }
  };
  function schedule() {
    if (closed || signal.aborted) return;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(flush, 150);
  }
  try {
    await prepareState(profile.source);
    const graph = await watchGraph(profile, signal);
    if (!signal.aborted) await new Promise((resolve, reject) => {
      rejectWatching = reject;
      onAbort = resolve;
      signal.addEventListener('abort', onAbort, { once: true });
      observe(graph);
      console.log('Watching SDK build inputs at ' + profile.source + ' (polling every 1000 ms)');
      void flush();
    });
  } finally {
    closed = true;
    clearTimeout(timer);
    for (const handle of handles) handle.close();
    if (onAbort) signal.removeEventListener('abort', onAbort);
    await running?.catch(() => {});
    console.log('Development SDK watcher stopped');
  }
}

function completeBuildCheckpoint(profile, checkpoint) {
  return checkpoint?.schema === 3 && checkpoint.source === profile.source && checkpoint.hashes && checkpoint.inputs &&
    isDeepStrictEqual(Object.keys(checkpoint.hashes).sort(), Object.keys(profile.links).sort()) &&
    isDeepStrictEqual(Object.keys(checkpoint.inputs).sort(), Object.keys(profile.links).sort()) &&
    checkpoint.applications && typeof checkpoint.applications === 'object' && !Array.isArray(checkpoint.applications);
}

/** Writers repeat this verification with both workspace locks held. */
async function reusableBuild(profile, signal, inspection = false) {
  const file = path.join(statePath(profile.root), 'built.json');
  const checkpoint = await optionalJson(file);
  if (!completeBuildCheckpoint(profile, checkpoint))
    return { action: 'rebuild', reason: 'The selected packages have no complete build checkpoint.' };
  if (inspection && await sourceHasPnpmHooks(profile.source, signal))
    return { action: 'unconfirmed', reason: 'A source pnpm hook or configuration dependency requires verification during selection.' };
  if (!await currentSourceInstallation(profile.source, signal, inspection ? inspectionPnpmOptions : []))
    return { action: 'rebuild', reason: 'pnpm reports that the SDK checkout needs a frozen dependency installation.' };
  const inputs = await buildInputs(profile.source, Object.keys(profile.links), signal);
  const changed = Object.keys(checkpoint.inputs).filter(name => !isDeepStrictEqual(inputs[name], checkpoint.inputs[name]));
  if (changed.length) return { action: 'rebuild', reason: 'SDK build inputs changed for ' + changed.join(', ') + '.' };
  for (const [name, directory] of Object.entries(profile.links)) {
    let digest;
    try { digest = await buildDigest(directory); }
    catch (error) {
      if (error.code === 'ENOENT') return { action: 'rebuild', reason: 'SDK build output is missing for ' + name + '.' };
      throw error;
    }
    if (digest !== checkpoint.hashes[name]) return { action: 'rebuild', reason: 'SDK build output changed for ' + name + '.' };
  }
  await verifyInputs(profile, checkpoint.inputs, signal);
  if (!isDeepStrictEqual(await optionalJson(file), checkpoint)) throw Error('SDK checkpoint changed while verifying reuse');
  signal?.throwIfAborted();
  return { action: 'reuse', reason: 'The installed SDK, build inputs and outputs match the selected profile.',
    build: { inputs: checkpoint.inputs, hashes: checkpoint.hashes } };
}

async function reuseIdentity(profile, build, signal) {
  const installations = await Promise.all([profile.root, profile.source].map(async directory => {
    const workspace = await sdkReuseWorkspaceIdentity(directory), stores = await recordedStores(directory);
    const modules = [path.join(directory, 'node_modules'), path.join(statePath(directory), 'node_modules')];
    const locations = new Set([...modules, ...stores.map(({ installed }) => installed)]);
    const directories = await Promise.all([...locations].map(async entry => {
      const physical = await physicalInstallationDirectory(entry).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      const stat = physical && await fs.stat(physical, { bigint: true });
      return [path.relative(directory, entry), stat && { device: String(stat.dev), inode: String(stat.ino) }];
    }));
    const files = [path.join(directory, 'pnpm-lock.yaml'), path.join(statePath(directory), 'pnpm-lock.yaml'),
      ...modules.map(entry => path.join(entry, '.pnpm-workspace-state-v1.json')),
      ...stores.map(({ installed }) => path.join(installed, 'lock.yaml'))];
    const locks = await Promise.all(files.map(async file => {
      const value = await readInstallationReceipt(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      return [path.relative(directory, file), lockIdentity(value)];
    }));
    return { workspace, pnpm: await inspectionPnpmVersion(directory, signal), revision: await checkoutRevision(directory, signal),
      directories, stores, locks };
  }));
  return sha256(JSON.stringify({ operation: 'sdk-reuse', protocol: 1, profile, build, installations, abi: process.versions.modules }));
}

async function checkDevelopmentSelection(projectDirectory, checkout, signal) {
  const root = await fs.realpath(projectDirectory);
  await requireBridge(root);
  await assertSourceAvailable(root);
  const transition = await sdkTransitionStatus(root);
  if (transition && !sdkTransitionSettled(transition.phase)) throw Error('SDK transition is unfinished; run sdk recover before another selection');
  const active = await profileStatus(root);
  const installFile = path.join(statePath(root), 'install.json'), installed = await optionalJson(installFile);
  const source = await sdkSource(root, checkout ?? active?.source ?? installed?.source);
  await assertSourceAvailable(source);
  const desired = await desiredProfile(root, source, await distributionLock(root));
  const rebind = rebindReason(active, installed, desired);
  let result = { action: 'rebind', reason: rebind };
  if (!rebind) {
    await verifyLinks(root, desired);
    result = await reusableBuild(desired, signal, true);
  }
  const reuseDigest = result.action === 'reuse' ? await reuseIdentity(desired, result.build, signal) : null;
  await assertDistribution(root, desired.lockSha256);
  if (reuseDigest) await verifySelectedProfile(desired);
  if (!isDeepStrictEqual(active, await profileStatus(root)) || !isDeepStrictEqual(installed, await optionalJson(installFile)))
    throw Error('The SDK selection changed during inspection; repeat sdk prepare --check');
  await assertSourceAvailable(root);
  await assertSourceAvailable(source);
  signal?.throwIfAborted();
  return { profile: desired, build: result.build, report: { root, source, action: result.action,
    snapshotRequired: result.action === 'unconfirmed' ? null : result.action !== 'reuse',
    reason: result.reason, ...(reuseDigest && { reuseDigest }) } };
}

export async function inspectDevelopmentSdkSelection(projectDirectory, checkout) {
  const { report } = await checkDevelopmentSelection(projectDirectory, checkout);
  if (report.snapshotRequired && await hasSdkOwnerSocket()) await verifyRunningConsumers(report.root, report.source, true);
  return report;
}

// The consumer lock is already held. A strict selection only opens existing
// coordination state and has no path to installation, rebuilding or retention.
async function reuseReviewedSelection(root, source, digest, stack, launchReview, signal) {
  await sdkReuseWorkspaceIdentity(source);
  return exclusively(statePath(source), async () => {
    const qualify = async () => {
      const checked = await checkDevelopmentSelection(root, source, signal);
      if (checked.report.action !== 'reuse') throw Error('SDK reuse-only refused: ' + checked.report.reason);
      if (checked.report.reuseDigest !== digest)
        throw Error('SDK reuse-only refused: the verified checkout, installation or build differs from the reviewed digest.');
      signal.throwIfAborted();
      return checked;
    };
    const { profile, build: built } = await qualify();
    if (launchReview) {
      await requireSourceStopped(root, source, stack);
      const launch = await reviewedSdkLaunch(root, stack, launchReview);
      await checkpointSdkBuild(profile, built, stack, signal, undefined, launch, true, qualify);
    } else if (stack) {
      const { client } = await localStack(root, stack);
      await client.disconnect();
    }
    console.log('Reused the reviewed development SDK build');
  }, signal, true);
}

async function inspectBuild(active, stack) {
  const file = path.join(statePath(active.root), 'built.json');
  const checkpoint = await optionalJson(file);
  if (!completeBuildCheckpoint(active, checkpoint))
    throw Error('No source-verified build checkpoint for the selected development SDK; run sdk dev');
  async function verifyOutput() {
    for (const [name, directory] of Object.entries(active.links))
      if (await buildDigest(directory) !== checkpoint.hashes[name]) throw Error('SDK build output changed for ' + name);
  }
  await verifyInputs(active, checkpoint.inputs);
  await verifyOutput();
  let refreshStatus;
  if (stack) {
    const packages = new Map([...(await inventory(active.source)), ...(await inventory(active.root))]);
    // Inspection never saves a receipt or asks the owner to restart. The same
    // comparison used by refresh determines whether an existing receipt counts.
    refreshStatus = await refresh(active.root, stack, structuredClone(checkpoint), packages);
  }
  await verifyInputs(active, checkpoint.inputs);
  await verifyOutput();
  if (!isDeepStrictEqual(await optionalJson(file), checkpoint) || !isDeepStrictEqual(await profileStatus(active.root), active))
    throw Error('The SDK checkpoint or selection changed during inspection; repeat sdk status');
  return { build: { status: 'current', packages: Object.keys(checkpoint.inputs).sort() },
    ...(stack && { refresh: refreshStatus }) };
}

export async function inspectSdk(projectDirectory = process.cwd(), stack) {
  return inspectSdkBindings(projectDirectory, stack);
}

// A metadata observation, deliberately separate from inspectSdk. Never infer a
// serving owner's acceptance, a rollback, or a new launch from these readings.
export async function explainSdkStatus(projectDirectory, stack) {
  if (typeof stack !== 'string' || !stack || stack.trim() !== stack || stack.includes('/'))
    throw Error('Use sdk status --stack NAME --explain');
  let root, previous, expected;
  try {
    root = await fs.realpath(projectDirectory);
    await assertSourceAvailable(root);
    const { attempt, scope } = await startAttempt(root, stack);
    const active = await profileStatus(root);
    if (attempt?.mode !== 'registry' || attempt.state !== 'confirmed' || active)
      throw Error('No confirmed registry launch');
    await assertSelectedProfile(root, active);
    const receipt = await describeSdkTransition(root);
    assertDistributionReceipt(root, receipt.transition, attempt, acknowledgedLaunch(root, stack, scope, attempt));
    previous = receipt.previous;
    expected = attempt.distribution;
    if (!consumerObjectId(expected.revision) ||
        !Number.isSafeInteger(expected.imports) || expected.imports < 1)
      throw Error('Incomplete registry baseline');
  } catch (error) {
    if (error instanceof InterruptedSdkSelection) throw error;
    throw Error('Cannot read a confirmed registry launch for this stack. Check the workspace, SDK transition and launch receipt.');
  }

  const head = await checkoutRevision(root).catch(() => null);
  const revision = consumerObjectId(head) ? head : null;
  const readTree = commit => registryTree(root, commit).catch(() => null);
  const tree = revision && await readTree(revision);
  const checkout = { revision, tree, recordedRevision: expected.revision,
    recordedTree: revision === expected.revision ? tree : await readTree(expected.revision),
    clean: await cleanDistributionCheckout(root).catch(() => null) };
  const lock = await distributionLock(root).then(text => lockIdentity(text) === expected.lock ? 'match' : 'changed',
    () => 'unavailable');
  const workspace = { lock, inputs: 'unavailable' };
  const sdk = { version: null, imports: null, resolved: null, recordedImports: expected.imports };
  // Share one pinned, offline pnpm reader only within this diagnostic.
  const reader = await inspectionCommands(root, undefined, { quiet: true }).catch(() => null);
  const consumers = reader && await inventory(root, reader).catch(() => null);
  if (consumers) {
    workspace.inputs = await consumerInputDigest(root, consumers, reader).then(
      digest => digest === expected.inputs ? 'match' : 'changed', () => 'unavailable');
    const manifests = new Map(), versions = new Set();
    sdk.imports = sdk.resolved = 0;
    for (const { directory, manifest } of consumers.values()) for (const name of frameworkDependencies(manifest, true)) {
      sdk.imports++;
      if (!/^@omnitron-dev\/[a-z0-9][a-z0-9._-]*$/i.test(name)) continue;
      const location = await installedWorkspacePackage(root, directory, name).catch(() => null);
      if (!location) continue;
      if (!manifests.has(location)) manifests.set(location, await readJson(path.join(location, 'package.json')).catch(() => null));
      const pkg = manifests.get(location);
      if (pkg?.name !== name || typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) continue;
      versions.add(pkg.version);
      sdk.resolved++;
    }
    if (versions.size === 1 && sdk.resolved === sdk.imports) sdk.version = versions.values().next().value;
  }
  return { kind: 'sdk-diagnostic', admission: 'not-checked', checkout, workspace, sdk, previous };
}

async function inspectSdkBindings(projectDirectory, stack, options) {
  const root = await fs.realpath(projectDirectory);
  await assertSourceAvailable(root);
  const transition = await sdkTransitionStatus(root);
  if (transition && !sdkTransitionSettled(transition.phase))
    throw Error(`SDK transition ${transition.id} is ${transition.phase}; readiness is unconfirmed. Run sdk recover.`);
  const active = await profileStatus(root);
  if (active) await assertSourceAvailable(active.source);
  const distribution = await distributionLock(root);
  await assertSelectedProfile(root, active);
  if (!active) {
    if (stack) {
      const record = await startAttempt(root, stack);
      if (!isDistributionAttempt(record.attempt) || record.attempt.state !== 'confirmed')
        throw Error('No confirmed vendored SDK launch for this stack. Inspect sdk reconcile --stack ' + stack + ' --check.');
      // Reuse the read-only reconciliation path. Checking the installation
      // alone cannot prove which generations are serving these bytes.
      const { installed, refresh } = await observeAcknowledgedLaunch(root, stack, record, false, true);
      return { ...installed, refresh };
    }
    const required = options?.runtimeRevision === undefined ? undefined : 'registry';
    const baseline = await distributionBaseline(root, distribution, undefined, required, undefined, options?.registryArtifacts, false, options);
    return { mode: baseline.mode, ...(baseline.proof?.release && { release: baseline.proof.release }), verifiedImports: await verifyLinks(root, null, baseline.consumers, baseline, options),
      ...(baseline.proof && { projectCommit: baseline.proof.projectCommit, frameworkCommit: baseline.proof.frameworkCommit }),
      ...(transition && { transition }) };
  }
  const consumers = await inventory(root);
  const [verifiedImports, digest] = await Promise.all([
    verifyLinks(root, active, consumers),
    typeof active.inputSha256 === 'string' ? consumerInputDigest(root, consumers) : null,
  ]);
  return {
    mode: 'development', source: active.source, verifiedImports,
    consumerProfileChanged: digest === null ? null : digest !== active.inputSha256,
    distributionLock: distribution === null ? 'absent' : applicationDocument(distribution) === null ? 'manager-only' : 'present',
    distributionLockChanged: lockIdentity(distribution) !== active.lockSha256,
    ...(transition && { transition }),
    ...await inspectBuild(active, stack),
  };
}

async function startAttempt(root, stack) {
  const file = path.join(statePath(root), 'start-attempts.json');
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(file) !== file ||
      typeof process.getuid === 'function' && (stat.uid !== process.getuid() || stat.mode & 0o077)))
    throw Error('SDK start attempts must be an owned, private regular file');
  const raw = stat ? await fs.readFile(file, 'utf8') : null;
  const attempts = raw === null ? {} : JSON.parse(raw);
  const matches = Object.entries(attempts).filter(([scope]) => scope.endsWith('/' + stack));
  if (matches.length > 1) throw Error('Several SDK start scopes match this stack; inspect its registered project');
  return { file, attempts, sha256: raw === null ? null : sha256(raw), scope: matches[0]?.[0], attempt: matches[0]?.[1] };
}

function acknowledgedLaunch(root, stack, scope, attempt) {
  if (attempt?.stopIntent || attempt?.state === 'stop-requested')
    throw Error('The SDK stop was requested. Confirmation and replay are blocked until a new owner stop is proven.');
  if (typeof attempt === 'string')
    throw Error('Legacy SDK attempt retains only its stop ID, without an acknowledged launch proof. Observe the owner; do not repeat the start or fabricate SDK receipts. Recovery requires a reviewed stop of its consumers.');
  if (attempt?.protocol !== 1 || !['acknowledged', 'confirmed'].includes(attempt.state) || !attempt.generations)
    throw Error('The SDK start has no durably acknowledged reply. Its outcome remains unconfirmed; observe the owner before reviewed recovery. No start will be replayed.');
  if (attempt.profile?.root !== root || !path.isAbsolute(attempt.profile?.source ?? '') ||
      attempt.target?.project + '/' + attempt.target?.stack !== scope || attempt.target.stack !== stack ||
      attempt.target.workingTree !== true || attempt.target.infrastructure !== 'preserve' ||
      !/^[a-f0-9]{64}$/.test(attempt.digest ?? '') || attempt.launch?.stack !== stack ||
      !attempt.launch?.scope?.project || !attempt.launch.scope.stack ||
      attempt.launch?.stop !== attempt.stop || typeof attempt.stop !== 'string' || !attempt.stop ||
      !Array.isArray(attempt.launch?.applications) || !attempt.launch.applications.length ||
      attempt.launch.applications.some(row => !Array.isArray(row) || row.length !== 2 ||
        typeof row[0] !== 'string' || !Array.isArray(row[1]) || row[1].length !== 2 || typeof row[1][0] !== 'string') ||
      !Array.isArray(attempt.generations) || attempt.generations.length !== attempt.launch.applications.length ||
      attempt.generations.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
        typeof row[1] !== 'string' || !row[1])) throw Error('Invalid SDK acknowledged launch evidence');
  const launch = { ...attempt.launch, applications: new Map(attempt.launch.applications), generations: new Map(attempt.generations) };
  if (launch.applications.size !== attempt.launch.applications.length || launch.generations.size !== launch.applications.size ||
      [...launch.generations.keys()].some(name => !launch.applications.has(name)))
    throw Error('SDK acknowledged launch membership differs');
  return launch;
}

async function observeAcknowledgedLaunch(root, stack, record, persist, statusOnly = false) {
  const { attempt, scope } = record;
  const launch = acknowledgedLaunch(root, stack, scope, attempt), profile = attempt.profile;
  const transition = await sdkTransitionStatus(root);
  if (transition && !sdkTransitionSettled(transition.phase))
    throw Error('SDK file selection is unfinished; observing processes cannot commit or restore its bytes');
  if (transition?.launch || isDistributionAttempt(attempt)) assertDistributionReceipt(root, transition, attempt, launch);
  await assertSourceAvailable(root); await assertSourceAvailable(profile.source);
  if (isDistributionAttempt(attempt)) {
    const { client, project } = await localStack(root, stack);
    try {
      if (project !== attempt.target.project) throw Error('Vendored project registration changed');
      const service = await client.service('OmnitronProject');
      const statusClient = statusOnly && !persist && attempt.mode === 'registry' && attempt.state === 'confirmed' ? client : undefined;
      const { current, installed, evidence } = await verifyDistributionAcceptance(root, attempt, launch, service, undefined, undefined, statusClient);
      if ((await startAttempt(root, stack)).sha256 !== record.sha256) throw Error('The launch record changed');
      if (persist) await atomic(record.file, JSON.stringify({ ...record.attempts, [scope]: { ...attempt, state: 'confirmed' } }) + '\n', true);
      return { installed, refresh: { stack: scope, confirmed: current.apps.map(app => app.name), inactive: [], unaffected: [], optedOut: [],
        ...(evidence && { evidence }) } };
    } finally { await client.disconnect(); }
  }
  await verifySelectedProfile(profile);
  const file = path.join(statePath(root), 'built.json'), checkpoint = await optionalJson(file);
  if (!completeBuildCheckpoint(profile, checkpoint) || !isDeepStrictEqual(attempt.build, {
    inputs: checkpoint.inputs, hashes: checkpoint.hashes,
  })) throw Error('SDK build differs from the acknowledged start');
  const verify = async () => {
    await verifySelectedProfile(profile);
    await verifyInputs(profile, checkpoint.inputs); await verifyOutputs(profile, checkpoint.hashes);
    const { client } = await localStack(root, stack);
    try { await verifyLaunchReview(await client.service('OmnitronProject'), attempt.target, attempt.digest); }
    finally { await client.disconnect(); }
    if (!isDeepStrictEqual(await optionalJson(record.file), record.attempts)) throw Error('SDK launch evidence changed during reconciliation');
  };
  await verify();
  const next = structuredClone(checkpoint), packages = new Map([...(await inventory(profile.source)), ...(await inventory(root))]);
  const result = await confirmStartedStack(profile, stack, next, packages, launch, async confirm => {
    await verify(); await confirm(); await verify();
    if (!isDeepStrictEqual(await optionalJson(file), checkpoint)) throw Error('SDK checkpoint changed during reconciliation');
    if (persist) {
      await saveSdkBuildCheckpoint(root, next);
      await atomic(record.file, JSON.stringify({ ...record.attempts, [scope]: { ...attempt, state: 'confirmed' } }) + '\n', true);
    }
  });
  return { refresh: result };
}

/** Read-only observation is also available for legacy/unknown outcomes. It
 * never upgrades a missing start reply into an application receipt. */
export async function inspectSdkLaunch(projectDirectory, stack) {
  const root = await fs.realpath(projectDirectory), record = await startAttempt(root, stack);
  const { attempt, scope } = record;
  const result = { stack: scope ?? stack, stop: typeof attempt === 'string' ? attempt : attempt?.stop ?? null,
    state: attempt ? 'unconfirmed' : 'absent', reconcilable: false,
    transition: await sdkTransitionStatus(root) };
  let client;
  try {
    const connection = await localStack(root, stack); client = connection.client;
    result.observation = { status: connection.state.status,
      apps: connection.state.apps.map(app => ({ name: app.name, status: app.status, generation: app.generation })) };
    if (scope && scope !== connection.project + '/' + stack) throw Error('Registered SDK project differs from the recorded start');
  } catch (error) { result.observation = { status: 'unavailable', reason: error.message }; }
  finally { await client?.disconnect(); }
  if (!attempt) { result.reason = 'No SDK start attempt is recorded for this stack'; return result; }
  try {
    await observeAcknowledgedLaunch(root, stack, record, false);
    result.reconcilable = true;
    if (attempt.state === 'confirmed') result.state = 'confirmed';
    else result.reason = 'The acknowledged generations are serving the unchanged SDK; explicit reconciliation can record their receipts';
  } catch (error) { result.reason = error.message; }
  return result;
}

export async function reconcileSdkLaunch(projectDirectory, stack) {
  const root = await fs.realpath(projectDirectory);
  return exclusively(await prepareState(root), async () => {
    const record = await startAttempt(root, stack);
    acknowledgedLaunch(root, stack, record.scope, record.attempt);
    return exclusively(await prepareState(record.attempt.profile.source), async () => {
      await requireSdkMutationAuthority();
      const { refresh } = await observeAcknowledgedLaunch(root, stack, record, true);
      return { state: 'confirmed', stop: record.attempt.stop, ...refresh };
    });
  });
}

/** Certify one observed, working-tree consumer under the current local installation. */
export async function reattestRegistrySdk(projectDirectory, stack, revision, { check = false, review } = {}) {
  if (typeof stack !== 'string' || !stack || stack.includes('/') || stack.trim() !== stack ||
      !consumerObjectId(revision) || typeof check !== 'boolean' ||
      review !== undefined && (check || typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review)))
    throw Error('Use sdk reattest --stack NAME --revision SHA [--check | --review DIGEST]');
  return reviewRegistryStack(projectDirectory, stack, { revision, check, review });
}

// The installed CLI checks a changed stop independently of the candidate.
// This operation cannot create a receipt or attest the current checkout.
export async function inspectRuntimeApproval(projectDirectory, stack, digest) {
  if (typeof stack !== 'string' || !stack || stack.includes('/') || stack.trim() !== stack ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    throw Error('Use sdk status --stack NAME --runtime-review DIGEST');
  return reviewRegistryStack(projectDirectory, stack, { check: true, runtimeDigest: digest });
}

async function reviewRegistryStack(projectDirectory, stack, { revision, check, review, runtimeDigest }) {
  const root = await fs.realpath(projectDirectory);
  const workspace = await sdkReuseWorkspaceIdentity(root);
  return exclusively(statePath(root), async () => {
    const record = await startAttempt(root, stack), { attempt } = record;
    const launch = acknowledgedLaunch(root, stack, record.scope, attempt);
    if (attempt.mode !== 'registry' || attempt.state !== 'confirmed' || !attempt.plan || await profileStatus(root))
      throw Error('Stack reattestation requires a confirmed registry SDK launch');
    assertDistributionReceipt(root, await sdkTransitionStatus(root), attempt, launch);
    const source = await sdkReuseWorkspaceIdentity(attempt.profile.source);
    return exclusively(statePath(source.root), async () => {
      const { readRuntimeUpdateReceipt } = await import('../dist/daemon/runtime-update.js');
      const { waitForStackHealth } = await import('../dist/commands/stack-readiness.js');
      const home = path.resolve(process.env.OMNITRON_HOME ?? path.join(os.homedir(), '.omnitron'));
      const directory = path.join(home, 'runtime/local-updates');
      const receipt = await readRuntimeUpdateReceipt(directory);
      const prior = receipt?.phase === 'accepted' && receipt.plan.instance === home &&
        reviewedStack(receipt.plan.stacks, attempt.target);
      const base = prior?.registrySdk;
      if (!base || !runtimeChain(attempt, receipt, [], base) || !matchesRegistryAnchor(attempt, base, base.stop))
        throw Error('The installed registry SDK needs a current accepted local update for this stack');
      const verifyIdentity = async () => {
        await assertSourceAvailable(root);
        await assertSourceAvailable(source.root);
        if (!isDeepStrictEqual(await sdkReuseWorkspaceIdentity(root), workspace) ||
            !isDeepStrictEqual(await sdkReuseWorkspaceIdentity(source.root), source) ||
            !isDeepStrictEqual(receipt, await readRuntimeUpdateReceipt(directory)) ||
            (await startAttempt(root, stack)).sha256 !== record.sha256)
          throw Error('The workspace, SDK launch or accepted local update changed during stack review');
        assertDistributionReceipt(root, await sdkTransitionStatus(root), attempt, launch);
        if (!runtimeDigest) await verifyDistributionCheckout(root, revision);
        await verifyAcceptedStackReview(root, attempt, receipt, prior);
      };
      await verifyIdentity();
      const { client, project } = await localStack(root, stack);
      try {
        if (project !== attempt.target.project) throw Error('Registry project differs from the recorded SDK launch');
        const service = await client.service('OmnitronProject');
        const startReview = await verifyLaunchReview(service, attempt.target, previewLaunch);
        let pinned;
        let lastFailure = -Infinity;
        const observe = async () => {
          const live = await service.getStack({ project, stack });
          requireMeasuredStack(live);
          const registration = await registryRegistration(root, service, project, live, launch.scope, true);
          const status = await readyRegistryOwner(client, attempt, receipt, live, startReview, { duringReview: true });
          const reason = runningOwnerMismatch(attempt, receipt, status, live, startReview);
          if (reason) throw Error('The accepted local owner is not ready for stack reattestation: ' + reason);
          const sample = { attempt, receipt, live, registration, status, startReview, view: await client.getWatchStatus() };
          const identity = registryStackIdentity(sample, !runtimeDigest && retainedStopId(live.stopOperation) === base.stop && revision !== base.revision);
          if (pinned && !isDeepStrictEqual(pinned, identity))
            throw Error('Stack ownership, membership or watches changed during registry SDK verification');
          pinned ??= identity;
          const at = Date.parse(live.health.observedAt);
          if (live.health.status === 'unhealthy' || live.health.status === 'degraded')
            lastFailure = Math.max(lastFailure, at);
          else if (at <= lastFailure)
            throw Error('Stack health is incomplete or stale during registry SDK verification');
          return sample;
        };
        // A probe may go red on either side of the scan. Wait only on
        // explicit health failures under the pinned owner. The CLI never
        // issues a second start, rescans the SDK, or writes on timeout.
        const settled = async (requirePair = false) => {
          let sample;
          if (!requirePair) {
            sample = await observe();
            if (sample.live.health.status === 'healthy') return sample;
          }
          await waitForStackHealth(async () => {
            sample = await observe();
            return sample.live;
          }, 90_000, () => {});
          return sample;
        };
        const before = await settled(), stop = retainedStopId(before.live.stopOperation);
        const checkout = !runtimeDigest && stop === base.stop && revision !== base.revision;
        if (!stop || (!checkout && (stop === base.stop || stop === attempt.stop)))
          throw Error('A fresh keep-infrastructure stop and preserve start are required');
        let saved;
        if (runtimeDigest) {
          saved = await readStackReview(scopedReviewFile(root, home, attempt.target, stop));
          const pin = saved?.plan?.registrySdk;
          if (saved?.digest !== runtimeDigest || !pin || !matchesRegistryAnchor(attempt, pin, stop) ||
              saved.plan.checkout || saved.plan.accepted !== receipt.digest)
            throw Error('Missing or changed runtime stop approval');
          revision = pin.revision;
        }
        // Exactly one full measurement, bracketed by owner and registration checks.
        // Only explicit scoped review may attest an unchanged serving
        // installation independently of a legacy recovery volume.
        const installed = await verifyDistributionFiles(root, attempt, launch, undefined, true,
          check || review !== undefined ? verifyRuntimeRegistryInstallation : verifySdkInstallation,
          undefined, saved?.plan.registrySdk.revision);
        if (installed.projectCommit !== revision) throw Error('Unexpected project revision during registry SDK review');
        const binding = await registryAnchor(before.registration.registeredPath, root, attempt, installed, stop,
          saved?.plan.registrySdk.revision);
        const expected = checkout ? await registryCheckoutReview({ ...before, binding }) : registryStackReview({ ...before, binding });
        if (review !== undefined && review !== expected.digest) throw Error('The reviewed registry stack has changed');
        const stable = await settled(true);
        if (!isDeepStrictEqual(expected, stackReview({ ...stable, binding }, expected.plan.checkout)))
          throw Error('Stack ownership, membership or watches changed during registry SDK verification');
        await verifyLaunchReview(service, attempt.target, startReview);
        await requireApplicationRuntime(client, { sourceRefresh: 1 });
        if (!isDeepStrictEqual(expected, stackReview({ ...await settled(), binding }, expected.plan.checkout)))
          throw Error('The observed stack changed before registry SDK confirmation');
        await verifyIdentity();
        if (saved) {
          if (!await stackReviewReceipt(root, saved, false) || !await matchesRuntimeApproval(saved.plan, expected.plan, stable, client))
            throw Error('The runtime stop approval no longer matches the serving stack');
          return { ...installed, refresh: { stack: record.scope, confirmed: stable.live.apps.map(app => app.name).sort(),
            inactive: [], unaffected: [], optedOut: [], evidence: { ...stackReviewEvidence(saved), kind: 'runtime-reattest' } } };
        }
        const changedLaunch = checkout || startReview !== attempt.digest || startReview !== prior.startReview;
        const exists = await stackReviewReceipt(root, expected, !check && (!changedLaunch || review !== undefined));
        if (!check && !exists && changedLaunch)
          throw Error((checkout ? 'The checkout changed.' : 'The preserve launch changed.') +
            ' Use sdk reattest --check and approve the exact digest with --review');
        if (!check && !exists) throw Error('The scoped registry receipt was not retained');
        return { state: check ? 'reviewed' : 'accepted', digest: expected.digest, revision, stack: record.scope,
          confirmed: stable.live.apps.map(app => app.name).sort(), evidence: stackReviewEvidence(expected) };
      } finally { await client.disconnect(); }
    }, undefined, true);
  }, undefined, true);
}

/** Qualify present files independently of an earlier, no longer restorable SDK. */
export async function inspectSdkAdoption(projectDirectory, stack) {
  if (typeof stack !== 'string' || !stack.trim()) throw Error('Current SDK admission requires an explicit stack');
  const root = await fs.realpath(projectDirectory);
  const previous = await sdkAdoptionTransition(root), source = previous.transition.source;
  await assertSourceAvailable(root);
  await assertSourceAvailable(source, { root, id: previous.transition.id });
  const workspaces = await Promise.all([root, source].map(sdkWorkspaceIdentity));
  const profile = await profileStatus(root);
  if (!profile || profile.source !== source) throw Error('Current SDK selection does not match the recoverable operation');
  await verifySelectedProfile(profile);
  const checked = await reusableBuild(profile);
  if (checked.action !== 'reuse') throw Error('Current SDK inputs and outputs have no complete, unchanged build proof; adoption cannot rebuild or repair them');
  const checkpoint = await fs.readFile(path.join(statePath(root), 'built.json'), 'utf8');
  await verifySelectedProfile(profile);
  const final = await sdkAdoptionTransition(root);
  if (!isDeepStrictEqual(previous, final) || !isDeepStrictEqual(workspaces, await Promise.all([root, source].map(sdkWorkspaceIdentity))))
    throw Error('SDK ownership or launch evidence changed during current-state inspection');
  const plan = { protocol: 1, root, source, stack, workspaces, transition: previous.transition,
    startAttemptsSha256: previous.startAttemptsSha256, profileSha256: sha256(JSON.stringify(profile)),
    checkpointSha256: sha256(checkpoint), buildSha256: sha256(JSON.stringify(checked.build)) };
  return { digest: sha256(JSON.stringify(plan)), plan, launch: 'unconfirmed' };
}

export async function adoptSdk(projectDirectory, stack, review) {
  if (!/^[a-f0-9]{64}$/.test(review)) throw Error('Current SDK admission requires the exact reviewed digest');
  const root = await fs.realpath(projectDirectory);
  return exclusively(await prepareState(root), async () => {
    const previous = await sdkAdoptionTransition(root), source = previous.transition.source;
    return exclusively(await prepareState(source), async () => {
      await assertSourceAvailable(root);
      await assertSourceAvailable(source, { root, id: previous.transition.id });
      await requireSourceStopped(root, source, stack);
      await requireSdkMutationAuthority();
      const qualified = await inspectSdkAdoption(root, stack);
      if (qualified.digest !== review) throw Error('Current SDK state changed; inspect its new admission before proceeding');
      const revalidate = async () => {
        if ((await inspectSdkAdoption(root, stack)).digest !== review) throw Error('Current SDK state changed during admission');
        await requireSourceStopped(root, source, stack);
        await requireSdkMutationAuthority();
      };
      await requireSourceStopped(root, source, stack);
      await requireSdkMutationAuthority();
      const admission = await supersedeSdkTransition(root, qualified.plan, review, revalidate);
      await clearSourceSelection(root, source, previous.transition.id);
      return { state: 'current-files-adopted', digest: review, source, stack, launch: 'unconfirmed', history: admission.history };
    });
  });
}

export async function sdkCommand(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'project-dir': { type: 'string' },
      stack: { type: 'string' },
      'start-stopped': { type: 'boolean' },
      review: { type: 'string' },
      revision: { type: 'string' },
      previous: { type: 'string' },
      'registry-artifacts': { type: 'string' },
      'previous-registry-artifacts': { type: 'string' },
      prepare: { type: 'string' },
      prepared: { type: 'string' },
      'reuse-only': { type: 'string' },
      'no-watch': { type: 'boolean' },
      json: { type: 'boolean' },
      explain: { type: 'boolean' },
      'runtime-review': { type: 'string' },
      check: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [action, sourceArg] = positionals;
  if (values.help || !action) {
    console.log(help);
    return;
  }
  if (values['runtime-review'] !== undefined) {
    if (action !== 'status' || positionals.length !== 1 ||
        Object.keys(values).some(key => !['project-dir', 'stack', 'runtime-review', 'json'].includes(key))) throw Error(help);
    console.log(JSON.stringify(await inspectRuntimeApproval(values['project-dir'] ?? process.cwd(),
      values.stack, values['runtime-review']), null, 2));
    return;
  }
  if (values.explain) {
    if (action !== 'status' || positionals.length !== 1 ||
        Object.keys(values).some(key => !['project-dir', 'stack', 'explain', 'json'].includes(key))) throw Error(help);
    console.log(JSON.stringify(await explainSdkStatus(values['project-dir'] ?? process.cwd(), values.stack), null, 2));
    return;
  }
  if (action === 'reattest') {
    if (positionals.length !== 1 || Object.keys(values).some(k => !['project-dir', 'stack', 'revision', 'check', 'review', 'json'].includes(k)))
      throw Error(help);
    console.log(JSON.stringify(await reattestRegistrySdk(values['project-dir'] ?? process.cwd(), values.stack,
      values.revision, { check: values.check, review: values.review }), null, 2));
    return;
  }
  if (values.revision !== undefined) throw Error('Use --revision only with sdk reattest');
  if (!['init', 'dev', 'prepare', 'status', 'registry', 'vendored', 'recover', 'reconcile', 'adopt'].includes(action) ||
      positionals.length > (['dev', 'prepare'].includes(action) ? 2 : 1) ||
      action === 'prepare' && (values.stack || values['no-watch']))
    throw Error(help);
  const reuseOnly = values['reuse-only'];
  const replacing = values.previous !== undefined;
  const registryTarget = replacing && action === 'registry';
  const preparing = values.prepare !== undefined;
  if (preparing && (!registryTarget || !values.prepare || values.check || values.review !== undefined ||
      values.prepared !== undefined || values['start-stopped']) ||
      values.prepared !== undefined && (!values.prepared || action !== 'dev' &&
        (!registryTarget || Boolean(values.stack) !== Boolean(values['start-stopped']))))
    throw Error('Use sdk registry --previous CHECKOUT --prepare CANDIDATE or --prepared TOKEN with --check or --review. Use --start-stopped with --stack when claiming.');
  if (registryTarget !== (values['registry-artifacts'] !== undefined) ||
      ['registry-artifacts', 'previous-registry-artifacts'].some(key => values[key] !== undefined && (!replacing || !path.isAbsolute(values[key]))))
    throw Error('Use sdk registry --previous CHECKOUT --registry-artifacts ABSOLUTE_DIR and retain each registry release');
  if (replacing && (!['vendored', 'registry'].includes(action) || !values.previous || values['no-watch'] || values['start-stopped'] && !values.stack ||
      !preparing && Boolean(values.check) === (values.review !== undefined) ||
      values.review !== undefined && !/^[a-f0-9]{64}$/.test(values.review)))
    throw Error('Use sdk vendored --previous CHECKOUT (--check | --review DIGEST)');
  if (reuseOnly !== undefined && (action !== 'dev' || !values['no-watch'] || values.prepared !== undefined ||
      !/^[a-f0-9]{64}$/.test(reuseOnly)))
    throw Error('Use sdk dev --no-watch --reuse-only DIGEST with the reuseDigest from sdk prepare --check. Choose either --prepared or --reuse-only.');
  if (values.check && !replacing && !['prepare', 'reconcile', 'adopt'].includes(action) || ['reconcile', 'adopt'].includes(action) && !values.stack)
    throw Error('Use sdk prepare [SDK_CHECKOUT] [--check], sdk reconcile --stack NAME [--check] or sdk adopt --stack NAME (--check | --review DIGEST)');
  if (action === 'adopt' && (values['start-stopped'] || !!values.check === (values.review !== undefined) ||
      values.review !== undefined && !/^[a-f0-9]{64}$/.test(values.review)))
    throw Error('Use sdk adopt --stack NAME (--check | --review DIGEST)');
  if (!replacing && (values['start-stopped'] || values.review !== undefined) &&
      action !== 'adopt' && (action !== 'dev' || !values.stack || !values['start-stopped'] || !/^[a-f0-9]{64}$/.test(values.review ?? '')))
    throw Error('Use sdk dev --stack NAME --start-stopped --review DIGEST with the exact preservation review');
  const root = await fs.realpath(values['project-dir'] ?? process.cwd()),
    dir = statePath(root);
  if (action === 'prepare') {
    console.log(JSON.stringify(await (values.check ? inspectDevelopmentSdkSelection : prepareDevelopmentSdk)(root, sourceArg), null, 2));
    return;
  }
  if (action === 'adopt') {
    console.log(JSON.stringify(await (values.check ? inspectSdkAdoption(root, values.stack) : adoptSdk(root, values.stack, values.review)), null, 2));
    return;
  }
  if (action === 'reconcile') {
    console.log(JSON.stringify(await (values.check ? inspectSdkLaunch : reconcileSdkLaunch)(root, values.stack), null, 2));
    return;
  }
  if (action === 'init') {
    const bridge = path.join(root, '.pnpmfile.mjs');
    const template = await fs.readFile(new URL('./pnpmfile-sdk.js', import.meta.url), 'utf8');
    await exclusively(await prepareState(root), async () => {
      await assertSourceAvailable(root);
      if ((await sdkTransitionStatus(root))?.launch)
        throw Error('A new confirmed owner stop is required before changing the SDK hook');
      await requireSdkMutationAuthority();
      for (const existing of ['.pnpmfile.cjs', '.pnpmfile.js']) {
        if (await fs.stat(path.join(root, existing)).then(() => true, error => {
          if (error.code === 'ENOENT') return false; throw error;
        })) throw Error('An existing pnpm hook owns ' + existing + ' in ' + root);
      }
      try { await fs.writeFile(bridge, template, { flag: 'wx' }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const current = await fs.readFile(bridge, 'utf8');
        if (previousBridgeHashes.has(sha256(current))) await atomic(bridge, template);
        else if (current !== template)
          throw Error('An existing pnpm hook owns ' + bridge +
            '. Preserve that hook and integrate the SDK selection before enabling development.');
      }
    });
    console.log('Commit the pnpm hook. Use omnitron sdk dev to select a checkout or pnpm install --frozen-lockfile to install the project distribution.');
    console.log('Include .omnitron/dev-sdk/*.json in build cache inputs (Turbo: globalDependencies).');
    return;
  }
  const distribution = await distributionLock(root);
  if (action === 'status') {
    console.log(JSON.stringify(await inspectSdk(root, values.stack), null, 2));
    return;
  }
  if (action === 'dev') await requireBridge(root);
  if (replacing && (preparing || values.check)) {
    // Catch incompatible peer bindings before creating snapshot state or
    // stopping the target. The writer independently checks all consumers
    // under both locks, including the target, through final admission.
    const owner = await hasSdkOwnerSocket();
    if (values.stack && !owner) throw Error('A scoped SDK replacement requires the current execution owner');
    if (owner) await verifyRunningConsumers(root, await sdkSource(root, values.previous), !values['start-stopped']);
  }
  if (replacing && values.check) {
    const transition = await sdkTransitionStatus(root);
    if (transition && !sdkTransitionSettled(transition.phase) || await profileStatus(root) ||
        await optionalJson(path.join(dir, 'install.json')))
      throw Error('Resolve the existing SDK selection before reviewing a vendored replacement');
    const change = await distributionChange(root, values, action);
    const { digest, plan } = change;
    if (values.prepared) await checkPreparedSdkTransition(await registryInventory(root, change), values.prepared);
    console.log(JSON.stringify({ digest, plan }, null, 2));
    return;
  }
  if (reuseOnly !== undefined) await sdkReuseWorkspaceIdentity(root);
  else await prepareState(root);
  await exclusively(dir, async () => {
    await assertSourceAvailable(root);
    const transition = await sdkTransitionStatus(root);
    if (action === 'recover') {
      if (!transition) throw Error('No retained SDK transition is available');
      if (transition.phase === 'superseded') throw Error('The previous SDK attempt remains in history and cannot be restored after current-state admission');
      await sdkTransitionStatus(root, true);
      await exclusively(await prepareState(transition.source), async () => {
        await assertSourceAvailable(transition.source, { root, id: transition.id });
        if (transition.launch) await releaseAfterOwnerStop(root, transition, values.stack);
        else await requireSourceStopped(root, transition.source, values.stack);
        await recoverSdkTransition(root);
        await clearSourceSelection(root, transition.source, transition.id);
      });
      console.log('Previous SDK bytes and dependency bindings restored. This does not certify source or application readiness; run sdk status.');
      return;
    }
    if (transition && !sdkTransitionSettled(transition.phase))
      throw Error('SDK transition is unfinished; run sdk recover before another selection');
    const previous = await profileStatus(root);
    const selection = path.join(dir, 'active.json');
    const selected = await optionalJson(path.join(dir, 'install.json'));
    const interrupted = JSON.stringify(selected) !== JSON.stringify(previous);
    let change;
    if (preparing) {
      if (previous || interrupted) throw Error('Cannot prepare a registry replacement over a development selection');
      const controller = new AbortController(), stop = () => controller.abort();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      try { console.log(JSON.stringify(await prepareRegistry(root, values, controller.signal), null, 2)); }
      finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      return;
    }
    const toDevelopment = action === 'dev' && reuseOnly === undefined && !previous && !interrupted;
    if (transition?.launch && ((!replacing && !toDevelopment) || values.stack !== transition.launch.target.stack || !await hasSdkOwnerSocket()))
      throw Error('A new confirmed owner stop is required before changing SDK dependencies');
    if (replacing) {
      if (previous || interrupted) throw Error('A vendored replacement cannot change a development selection');
      await requireStopped(root, values.stack);
      change = await distributionChange(root, values, action);
      if (change.digest !== values.review) throw Error('The reviewed vendored selection changed; run --check again');
    }
    // A crash after committing the consumer receipt can precede releasing the
    // source fence. Clear that exact terminal fence before replacing history.
    if (transition && reuseOnly === undefined && !(transition.launch && (toDevelopment || change?.preparation))) {
      const sourceState = statePath(transition.source);
      if (await fs.realpath(sourceState) !== sourceState) throw Error('SDK source operation directory changed');
      await exclusively(sourceState, async () => {
        if (transition.launch) await releaseAfterOwnerStop(root, transition, values.stack);
        await clearSourceSelection(root, transition.source, transition.id);
      });
    }
    if (change) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const progress = distributionProgress();
      try {
        await changeSelection(root, change.source, values.stack, undefined, controller.signal, async () => {
          progress.enter('install frozen dependencies offline');
          await command('pnpm', ['install', '--offline', '--frozen-lockfile', '--config.confirm-modules-purge=false'],
            root, false, controller.signal);
          progress.enter('verify package bindings');
          await verifyLinks(root, null, await inventory(root), change.after.baseline);
        }, values.prepared, change, progress);
      } finally {
        progress.close();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      return;
    }
    if (action === 'registry' || action === 'vendored') {
      if (previous || interrupted) await requireStopped(root, values.stack);
      const consumers = await inventory(root);
      const baseline = await distributionBaseline(root, distribution, consumers, action);
      if (!previous && !interrupted) {
        await verifyLinks(root, null, consumers, baseline);
        return;
      }
      await changeSelection(root, previous?.source ?? selected?.source, values.stack, undefined, undefined, async () => {
        await verifyDistributionInputs(root, baseline);
        await fs.rm(path.join(dir, 'install.json'), { force: true });
        await command('pnpm', ['install', '--force', '--frozen-lockfile', '--config.confirm-modules-purge=false'], root);
        await verifyLinks(root, null, await inventory(root), baseline);
        await fs.rm(selection, { force: true });
      });
      return;
    }
    const source = await sdkSource(root, sourceArg ?? previous?.source ?? selected?.source);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      if (reuseOnly !== undefined)
        return await reuseReviewedSelection(root, source, reuseOnly, values.stack, values.review, controller.signal);
      let desired = await desiredProfile(root, source, distribution);
      const launch = values['start-stopped'] ? await reviewedSdkLaunch(root, values.stack, values.review) : undefined;
      let built;
      if (rebindReason(previous, selected, desired)) {
        let baseline;
        if (!previous && !interrupted) {
          const channel = await distributionChannel(root, applicationDocument(distribution));
          if (channel.mode === 'vendored') {
            const consumers = await inventory(root);
            baseline = await distributionBaseline(root, distribution, consumers, 'vendored', channel);
            const receipt = await fs.lstat(path.join(root, 'node_modules/.modules.yaml')).catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
            if (receipt) await verifyLinks(root, null, consumers, baseline);
          }
        }
        await changeSelection(root, source, values.stack, desired, controller.signal, async ownDistribution => {
          if (baseline) await verifyDistributionInputs(root, baseline);
          built = await build(desired, Object.keys(desired.links), controller.signal, true);
          if (!isDeepStrictEqual(await desiredProfile(root, source, distribution), desired))
            throw Error('Consumer or SDK inputs changed while building; run sdk dev again');
          const prepared = await bootstrapPackageManager(root, distribution);
          ownDistribution(prepared);
          desired = { ...desired, lockSha256: lockIdentity(prepared) };
          await installDevelopment(root, desired);
          await checkpointSdkBuild(desired, built, undefined, controller.signal, undefined, undefined, true);
          await atomic(selection, JSON.stringify(desired, null, 2) + '\n');
          if (prepared !== distribution)
            console.log('Accepted pnpm package-manager metadata in the distribution lock; the application dependency graph is unchanged.');
        }, values.prepared);
      } else {
        await verifyLinks(root, desired);
        if (values['no-watch'] || launch || values.prepared !== undefined) {
          if (values.stack && !launch) {
            const { client } = await localStack(root, values.stack);
            await client.disconnect();
          }
          const reused = await exclusively(await prepareState(source), async () => {
            await assertSourceAvailable(root);
            await assertSourceAvailable(source);
            if (launch) await requireSourceStopped(root, source, values.stack);
            await verifySelectedProfile(desired);
            const current = await reusableBuild(desired, controller.signal);
            if (current.action !== 'reuse') return false;
            await verifySelectedProfile(desired);
            console.log('Reusing verified development SDK build; no snapshot or rebuild is required');
            return true;
          }, controller.signal);
          // A stale build can overwrite shared outputs. changeSelection requires
          // stopped consumers and retains the before-image before any rebuild.
          if (reused && values.prepared !== undefined) throw Error('SDK build is already current. No selection requires a preparation. Run sdk dev without --prepared.');
          if (!reused) await changeSelection(root, source, values.stack, desired, controller.signal, async () => {
            built = await build(desired, Object.keys(desired.links), controller.signal, true);
            if (!isDeepStrictEqual(await desiredProfile(root, source, distribution), desired))
              throw Error('Consumer or SDK inputs changed while building; run sdk dev again');
            await verifyLinks(root, desired);
            await checkpointSdkBuild(desired, built, launch ? undefined : values.stack, controller.signal, undefined, undefined, true);
          }, values.prepared);
        }
      }
      // Commit the verified files before crossing the process-start boundary.
      // A lost start reply can never authorize restoring those files underneath
      // partially running applications, even if they still appear stopped.
      if (launch) await exclusively(await prepareState(source), async () => {
        await assertSourceAvailable(root); await assertSourceAvailable(source);
        await requireSourceStopped(root, source, values.stack);
        await verifySelectedProfile(desired);
        const current = await reusableBuild(desired, controller.signal);
        if (current.action !== 'reuse') throw Error('SDK build changed before reviewed start; no start was sent');
        await checkpointSdkBuild(desired, current.build, values.stack, controller.signal, undefined, launch, true);
      }, controller.signal);
      if (!values['no-watch']) await watchSdk(desired, values.stack, controller.signal);
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }, undefined, reuseOnly !== undefined);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  sdkCommand(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
