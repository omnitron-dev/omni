import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getExecutionSignal } from '@xec-sh/core';
import * as releaseOps from '@xec-sh/ops/release';
import { releaseCommand } from '@xec-sh/ops/release';
import { findPackageJSON } from 'node:module';
import { devNull } from 'node:os';
import semver from 'semver';
import policy from '../release-policy.mjs';
import { transferEnvironment } from './registry-transfer.js';
import { saveEvidence } from '../evidence.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
export const releaseInstallArgs = ['install', '--frozen-lockfile', '--ignore-scripts', '--prod=false'];
// Xec defers install scripts. Both producers must materialize allowed native
// dependencies before freezing, without restoring another builder's side effects.
export const releaseDependencyBuildArgs = ['--recursive', '--include-workspace-root', 'rebuild', '--pending'];
const recipe = { version: 2, install: releaseInstallArgs, dependencies: releaseDependencyBuildArgs, build: ['run', 'build'],
  turboForce: true, turboCache: 'local:w', remoteCache: false, sideEffectsCache: false };

const inheritedEnvironment = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'COMSPEC',
  'SystemRoot', 'windir', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PNPM_HOME', 'COREPACK_HOME',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'NPM_CONFIG_CACHE', 'npm_config_cache', 'PNPM_CONFIG_STORE_DIR',
  'PNPM_CONFIG_NETWORK_CONCURRENCY', 'PNPM_CONFIG_FETCH_RETRIES', 'PNPM_CONFIG_FETCH_RETRY_FACTOR',
  'PNPM_CONFIG_FETCH_RETRY_MINTIMEOUT', 'PNPM_CONFIG_FETCH_RETRY_MAXTIMEOUT',
  'NPM_CONFIG_USERCONFIG', 'npm_config_userconfig', 'NPM_CONFIG_REGISTRY', 'npm_config_registry',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CI', 'FORCE_COLOR', 'NO_COLOR', 'TERM',
  'NODE_OPTIONS', 'CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'LDFLAGS', 'SDKROOT', 'MACOSX_DEPLOYMENT_TARGET',
]);

/** Do not inherit daemon authority, arbitrary script variables or ambient Turbo caches. */
export function releaseEnvironment(input = process.env) {
  const selected = Object.fromEntries(Object.entries(input).filter(([name, value]) => value !== undefined &&
    (inheritedEnvironment.has(name) || name.startsWith('VITE_'))).sort(([a], [b]) => a.localeCompare(b, 'en')));
  if (selected.NODE_OPTIONS?.trim() && !selected.NODE_OPTIONS.trim().split(/\s+/).every(option =>
    /^--(?:max-old-space-size|max-semi-space-size|stack-trace-limit)=\d+$/.test(option) ||
    ['--enable-source-maps', '--no-warnings'].includes(option)))
    throw Error('Release NODE_OPTIONS may set resource/diagnostic limits, not external code or loaders');
  return selected;
}

export function assertReleaseProducerApi(ops = releaseOps) {
  if (ops.RELEASE_PRODUCER_PROTOCOL !== 1 || typeof ops.packReleaseArtifacts !== 'function')
    throw Error('Release preparation requires the published @xec-sh/ops 0.13 producer API; update the pinned dependency first');
}

/** The preparation and independent build must use the same uncached producer contract. */
export async function releaseBuildContext(root, revision, run = releaseCommand) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const packageManager = (await json(path.join(root, 'package.json'))).packageManager;
  assert.equal(packageManager, 'pnpm@' + await run(root, 'pnpm', ['--version']), 'Release package manager differs');
  const epoch = await run(root, 'git', ['show', '-s', '--format=%ct', revision]);
  assert.match(epoch, /^\d+$/);
  const lock = await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  // Re-evaluate the exact reviewed lock in each clean producer. Never forward a caller's exclusions.
  const transfer = process.env.GITHUB_ACTIONS === 'true' ? transferEnvironment(lock) : {};
  const env = { ...releaseEnvironment(), ...transfer, TZ: 'UTC', SOURCE_DATE_EPOCH: epoch,
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', NPM_CONFIG_GLOBALCONFIG: devNull,
    PNPM_CONFIG_SIDE_EFFECTS_CACHE: 'false', PNPM_CONFIG_SIDE_EFFECTS_CACHE_READONLY: 'false',
    TURBO_TELEMETRY_DISABLED: '1', TURBO_FORCE: 'true', TURBO_CACHE: recipe.turboCache, TURBO_CONCURRENCY: '3' };
  const configuration = {};
  for (const [name, file] of Object.entries({
    npmrc: env.NPM_CONFIG_USERCONFIG ?? env.npm_config_userconfig ?? (env.HOME && path.join(env.HOME, '.npmrc')),
    certificate: env.NODE_EXTRA_CA_CERTS,
  })) if (file) configuration[name] = await fs.readFile(file).then(hash, error => {
    if (error.code !== 'ENOENT') throw error;
    return hash('absent');
  });
  const identity = { schema: 2, revision, node: process.version, platform: process.platform, arch: process.arch,
    packageManager, epoch, policy, recipe, lockfile: hash(lock),
    environment: hash(JSON.stringify(env)), configuration };
  return { identity, env };
}

/** Bind the actual installed release driver closure, not just callback source text. */
export async function releaseProducerInputs(root, context) {
  const inputs = { build: hash(JSON.stringify(context.identity)) }, seen = new Set();
  async function dependency(importer, name) {
    const file = findPackageJSON(name, pathToFileURL(importer));
    assert.ok(file, `Release driver package is unavailable: ${name}`);
    const directory = await fs.realpath(path.dirname(file));
    if (seen.has(directory)) return;
    seen.add(directory);
    const digest = createHash('sha256');
    async function visit(relative) {
      const target = path.join(directory, relative), stat = await fs.lstat(target);
      if (stat.isDirectory()) for (const child of (await fs.readdir(target)).sort()) await visit(path.join(relative, child));
      else {
        assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Release driver input must be a regular file');
        digest.update(relative + '\0').update(await fs.readFile(target)).update('\0');
      }
    }
    await visit('package.json');
    await visit('dist');
    const metadata = await json(file);
    assert.equal(metadata.name, name, 'Resolved release driver package identity differs');
    for (const entry of Object.values(typeof metadata.bin === 'string' ? { bin: metadata.bin } : metadata.bin ?? {})) await visit(entry);
    inputs[name + '@' + metadata.version + ':' + hash(directory).slice(0, 16)] = digest.digest('hex');
    for (const child of Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies }).sort())
      if (child.startsWith('@xec-sh/')) await dependency(file, child);
  }
  for (const name of ['@xec-sh/cli', '@xec-sh/ops']) await dependency(path.join(root, 'package.json'), name);
  return inputs;
}

export function preparationBuildDirectory(root, revision) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  return path.join(root, '.release-artifacts/qualification', revision, 'preparation');
}

/** One owner hook attaches provenance and normalizes bytes before Xec seals them. */
export async function prepareReleaseArchive({ workspace, file }, revision) {
  const { normalizePackedWorkspace } = await import(pathToFileURL(
    path.join(workspace, 'apps/omnitron/dist/release/portable-archive.js')).href);
  await normalizePackedWorkspace(file, revision);
}

/** Validate the exact SHA-512-pinned archive, including nested dependencies.
 * Keep a single package in memory. No workspace files can satisfy missing sources. */
export async function checkArchiveSourceMaps(artifact, signal) {
  signal = getExecutionSignal(signal);
  signal?.throwIfAborted();
  // The isolated build recipe also imports this module before packing.
  const { readRegular, inspectPackageMembers } = await import('./xec-archives.js');
  const { validatePackageSourceMaps } = await import('./source-maps.js');
  const label = artifact.name + '@' + artifact.version;
  const bytes = await readRegular(artifact.file, 64, signal);
  if (releaseOps.artifactIntegrity(bytes) !== artifact.integrity) throw Error('Release archive changed: ' + label);
  const files = new Map();
  await inspectPackageMembers(bytes, label, file => ({
    retain: true, finish(_hash, content) { files.set(file, content); },
  }), signal);
  if (!files.has('package.json')) throw Error('Missing package manifest in ' + label);
  return { sha256: hash(bytes), sourceMaps: validatePackageSourceMaps(files, label) };
}

/** A retained batch can bypass the packing and consumer phases on this host. */
export async function checkPreparedSourceMaps(prepared) {
  for (const artifact of prepared.artifacts) await checkArchiveSourceMaps(artifact);
}

/** Inspect and retain the exact packed bytes; never call a packer from this verifier. */
export async function inspectReleaseSdk(artifacts, output, context, inspectFrameworkArchive, onInventory = async () => {}) {
  await fs.mkdir(output, { mode: 0o700 });
  const records = [], inventory = [];
  let files = 0;
  for (const artifact of [...artifacts].sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const { sha256 } = await checkArchiveSourceMaps(artifact);
    const inspected = await inspectFrameworkArchive(artifact, createReadStream(artifact.file), undefined, context.identity.revision);
    files += inspected.files.size;
    assert.ok(files <= 200_000, 'SDK diagnostic inventory exceeds 200000 files');
    const filename = `${artifact.name.slice(1).replace('/', '-')}-${artifact.version}-${sha256.slice(0, 12)}.tgz`;
    await fs.copyFile(artifact.file, path.join(output, filename), fs.constants.COPYFILE_EXCL);
    const metadata = inspected.metadata;
    records.push({ name: artifact.name, version: artifact.version, filename, sha256, integrity: artifact.integrity,
      sourceRevision: context.identity.revision, sourceDirty: false, dependencies: metadata.dependencies ?? {},
      optionalDependencies: metadata.optionalDependencies ?? {}, peerDependencies: metadata.peerDependencies ?? {} });
    inventory.push({ ...records.at(-1), files: Object.fromEntries([...inspected.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) });
    await onInventory(inventory);
  }
  const manifest = JSON.stringify(records, null, 2) + '\n';
  await fs.writeFile(path.join(output, 'framework-manifest.json'), manifest, { flag: 'wx' });
  return { sdk: { packages: records.length, files, manifestSha256: hash(manifest) }, inventory };
}

/** Independent build 2 uses exactly the same Xec producer and owner archive hook. */
export async function packReleaseSdk(cwd, output, context, onInventory) {
  assertReleaseProducerApi();
  const temporary = await fs.mkdtemp(path.join(path.dirname(output), '.sdk-pack-'));
  try {
    const packages = await releaseOps.discoverReleasePackages(cwd);
    const artifacts = await releaseOps.packReleaseArtifacts(cwd, temporary, packages, {
      run: (directory, executable, args, options) => releaseCommand(directory, executable, args, { ...options, envMode: 'replace', env: context.env }),
      prepareArchive: archive => prepareReleaseArchive(archive, context.identity.revision),
    });
    const { inspectFrameworkArchive } = await import(pathToFileURL(path.join(cwd, 'apps/omnitron/dist/release/registry-framework.js')).href);
    return await inspectReleaseSdk(artifacts, output, context, inspectFrameworkArchive, onInventory);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

/** Freeze outputs from a completed clean build, without compiling a second time. */
export async function measureReleaseRuntime(cwd, runtime, context) {
  const revision = context.identity.revision;
  assert.equal(await releaseCommand(cwd, 'git', ['rev-parse', 'HEAD']), revision);
  assert.equal(await releaseCommand(cwd, 'git', ['status', '--porcelain']), '', 'The build changed its source export');
  await releaseCommand(cwd, process.execPath, ['apps/omnitron/scripts/freeze-backend.mjs', 'apps/omnitron', runtime],
    { envMode: 'replace', env: context.env, timeoutMs: 30 * 60_000 });
  const stamp = await json(path.join(runtime, 'packages/0/dist/BUILD.json'));
  assert.equal(stamp.commit, revision);
  assert.equal(stamp.dirty, false, 'The build observed an uncommitted input');
  const manifest = await json(path.join(runtime, 'RUNTIME.json'));
  const ui = await json(path.join(runtime, 'packages/0/webapp/dist/console-version.json'));
  return { sha256: manifest.sha256, packages: manifest.packages, console: ui.version };
}

export async function measureReleaseBuild(cwd, runtime, sdkDirectory, context, onInventory) {
  const result = await measureReleaseRuntime(cwd, runtime, context);
  const { sdk, inventory } = await packReleaseSdk(cwd, sdkDirectory, context, onInventory);
  assert.equal(await releaseCommand(cwd, 'git', ['status', '--porcelain']), '', 'Packing changed its source export');
  return { result: { ...result, sdk }, inventory };
}

/** Bind paths to the verified SDK inventory once for both preparation and consumption. */
export async function verifiedSdkArchives(directory, revision, expected) {
  const sdk = path.join(directory, 'sdk');
  const manifest = path.join(sdk, 'framework-manifest.json');
  assert.ok((await fs.lstat(sdk)).isDirectory() && (await fs.lstat(manifest)).isFile(), 'Invalid SDK inventory path');
  const bytes = await fs.readFile(manifest);
  assert.equal(hash(bytes), expected.manifestSha256, 'SDK inventory changed');
  const records = JSON.parse(bytes);
  assert.ok(Array.isArray(records) && records.length > 0, 'Empty SDK inventory');
  assert.equal(records.length, expected.packages);
  assert.equal(new Set(records.map(record => record.name)).size, records.length, 'Duplicate SDK package');
  assert.equal(new Set(records.map(record => record.filename)).size, records.length, 'Duplicate SDK archive path');
  const artifacts = [];
  for (const entry of records) {
    assert.equal(path.basename(entry.filename), entry.filename, 'Invalid SDK archive path');
    assert.equal(entry.sourceRevision, revision);
    assert.equal(entry.sourceDirty, false);
    const file = path.join(sdk, entry.filename);
    assert.ok((await fs.lstat(file)).isFile(), 'SDK archive must be a regular file');
    const contents = await fs.readFile(file);
    assert.equal(hash(contents), entry.sha256, 'SDK archive changed');
    assert.equal('sha512-' + createHash('sha512').update(contents).digest('base64'), entry.integrity, 'SDK archive changed');
    artifacts.push({ name: entry.name, version: entry.version, integrity: entry.integrity, file });
  }
  return artifacts;
}

/** Verify retained bytes with source-owned code before accepting the first build. */
export async function verifyPreparationBuild(directory, expectedIdentity) {
  const proof = await json(path.join(directory, 'PREPARATION.json'));
  assert.deepEqual(proof.identity, expectedIdentity, 'Preparation source, producer or build policy differs');
  assert.equal(proof.kind, 'clean-package-preparation');
  assert.equal(proof.consumerVerified, true, 'Preparation consumer acceptance is incomplete');
  const { sdk: _sdk, ...runtimeResult } = proof.result;
  assert.deepEqual(await verifyPreparationRuntime(directory, expectedIdentity), runtimeResult, 'Accepted preparation differs from its producer');
  await verifiedSdkArchives(directory, expectedIdentity.revision, proof.result.sdk);
  const inventoryBytes = await fs.readFile(path.join(directory, 'sdk-inventory.json'));
  assert.equal(hash(inventoryBytes), proof.inventorySha256, 'Preparation SDK file inventory changed');
  return { result: proof.result, inventory: JSON.parse(inventoryBytes) };
}

/** Publish only a verified build producer; this does not claim consumer acceptance. */
export async function publishPreparationRuntime(temporary, directory, identity) {
  const measured = await verifyPreparationRuntime(temporary, identity);
  const existing = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (existing) assert.deepEqual(await verifyPreparationRuntime(directory, identity), measured, 'Retained producer runtime differs');
  else await fs.rename(temporary, directory);
  return directory;
}

/** Retain only the independent producer runtime. This is not consumer acceptance. */
export async function retainPreparationRuntime(root, workspace, context) {
  assert.notEqual(await fs.realpath(root), await fs.realpath(workspace), 'Preparation requires an independent source export');
  const directory = preparationBuildDirectory(root, context.identity.revision);
  await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(path.dirname(directory), '.preparation-'));
  try {
    const result = await measureReleaseRuntime(workspace, path.join(temporary, 'runtime'), context);
    await fs.writeFile(path.join(temporary, 'BUILD.json'), JSON.stringify({ identity: context.identity, result }) + '\n', { flag: 'wx' });
    await publishPreparationRuntime(temporary, directory, context.identity);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  return directory;
}

export async function verifyPreparationRuntime(directory, identity) {
  const record = await json(path.join(directory, 'BUILD.json'));
  assert.deepEqual(record.identity, identity, 'Preparation source, producer or build policy differs');
  const { verifyRuntimeArtifact } = await import('../../apps/omnitron/src/shared/runtime-artifact.ts');
  const runtime = path.join(directory, 'runtime');
  const manifest = await verifyRuntimeArtifact(runtime, record.result.sha256);
  assert.equal(manifest.nodeVersion, identity.node);
  assert.equal(manifest.platform, identity.platform);
  assert.equal(manifest.arch, identity.arch);
  assert.equal(manifest.packages, record.result.packages);
  const stamp = await json(path.join(runtime, 'packages/0/dist/BUILD.json'));
  assert.equal(stamp.commit, identity.revision);
  assert.equal(stamp.dirty, false);
  assert.equal(stamp.timeBasis, 'source');
  assert.equal((await json(path.join(runtime, 'packages/0/webapp/dist/console-version.json'))).version, record.result.console);
  return record.result;
}

const acceptedInventory = artifacts => artifacts.map(({ name, version, integrity }) => ({ name, version, integrity }));

/** Xec's accepted record exists only after consumer verification and cleanup. */
async function publicationReceipts(root, prepared, identity) {
  const directory = path.join(root, '.release-artifacts', prepared.version, prepared.commit);
  const records = {};
  for (const name of ['producer', 'release']) {
    const file = path.join(directory, name + '.json');
    assert.ok((await fs.lstat(file)).isFile(), 'Canonical release receipt must be a regular file');
    const bytes = await fs.readFile(file);
    records[name] = { value: JSON.parse(bytes), sha256: hash(bytes) };
  }
  const expected = { schema: 1, commit: prepared.commit, version: prepared.version,
    artifacts: prepared.artifacts.map(artifact => ({ ...artifact, file: path.basename(artifact.file) })) };
  assert.deepEqual(records.release.value, expected, 'Canonical accepted archive inventory differs');
  const producer = records.producer.value;
  const { stage: _stage, identity: _identity, ...producerBatch } = producer;
  assert.deepEqual(producerBatch, expected, 'Canonical producer archive inventory differs');
  assert.equal(producer.stage, 'producer');
  assert.equal(producer.identity?.protocol, 1, 'Canonical producer protocol differs');
  assert.equal(producer.identity.policy, hash(JSON.stringify(identity.policy)), 'Accepted producer policy differs');
  assert.equal(producer.identity.inputs?.build, hash(JSON.stringify(identity)), 'Accepted producer build identity differs');
  assert.equal(producer.identity.runtime?.platform, identity.platform);
  assert.equal(producer.identity.runtime?.arch, identity.arch);
  assert.equal('v' + producer.identity.runtime?.versions?.node, identity.node);
  return Object.fromEntries(Object.entries(records).map(([name, record]) => [name, record.sha256]));
}

// Historical producers declared the build inputs as a literal array. Read
// only those declarations from the tagged Git object. No imports, evaluation
// or scripts from the old checkout are allowed to select the publication policy.
async function recoveryPolicy(root, commit, run) {
  const blob = file => run(root, 'git', ['--no-replace-objects', 'show', commit + ':' + file]);
  const file = '.xec/release-policy.mjs';
  const source = await blob(file);
  if (source === (await fs.readFile(new URL('../release-policy.mjs', import.meta.url), 'utf8')).trim()) return policy;
  const { ts } = await import('../../scripts/lib/package-imports.mjs');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const literal = value => assert.ok(value, 'Expected literal build dependencies in the tagged policy');
  literal(!tree.parseDiagnostics.length);
  literal(tree.statements.every(s => ts.isImportDeclaration(s) || ts.isVariableStatement(s) ||
    ts.isFunctionDeclaration(s) || (ts.isExportAssignment(s) && s.expression.text === 'policy')));
  const definitions = tree.statements.filter(ts.isVariableStatement)
    .filter(stmt => stmt.declarationList.flags & ts.NodeFlags.Const)
    .flatMap(stmt => [...stmt.declarationList.declarations]).filter(decl => decl.name.text === 'policy');
  literal(definitions.length === 1 && definitions[0].initializer && ts.isObjectLiteralExpression(definitions[0].initializer));
  const properties = definitions[0].initializer.properties;
  literal(properties.every(p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)));
  const fields = properties.filter(p => p.name.text === 'buildDependencies');
  literal(fields.length === 1 && ts.isArrayLiteralExpression(fields[0].initializer));
  const dependencies = fields[0].initializer.elements.map(entry => {
    literal(ts.isObjectLiteralExpression(entry));
    const slot = {};
    for (const p of entry.properties) {
      literal(ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) &&
        ['workspace', 'section', 'name', 'range'].includes(p.name.text) && !Object.hasOwn(slot, p.name.text) &&
        ts.isStringLiteral(p.initializer));
      slot[p.name.text] = p.initializer.text;
    }
    return slot;
  });
  literal(dependencies.length > 0);
  const manifests = new Map();
  for (const { workspace, section = 'dependencies', name, range } of dependencies) {
    literal(policy.buildDependencies.some(d => d.name === name && d.workspace === workspace &&
      (d.section ?? 'dependencies') === section) && range && semver.validRange(range));
    if (!manifests.has(workspace)) manifests.set(workspace, JSON.parse(await blob(path.posix.join(workspace, 'package.json'))));
    const spec = manifests.get(workspace)[section]?.[name];
    literal(spec && semver.validRange(spec) && semver.subset(spec, range));
  }
  return { ...policy, buildDependencies: dependencies };
}

/** Reobserve accepted npm bytes; runtime transition authority belongs to qualification. */
export async function verifyPublicationPreparation(root, version, run = releaseCommand, { githubOnly = false } = {}) {
  const prepared = await releaseOps.loadPreparedRelease(root, version, run);
  const receipt = path.join(preparationBuildDirectory(root, prepared.commit), 'PREPARATION.json');
  // A publishing host receives only the archives and the portable producer
  // receipt. Runtime qualification still requires the original build tree.
  const portable = path.join(root, '.release-artifacts', version, prepared.commit, 'PREPARATION.json');
  const local = await fs.readFile(receipt).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const bytes = await fs.readFile(portable).catch(error => {
    if (error.code === 'ENOENT' && local) return local;
    throw error;
  });
  if (local) assert.ok(local.equals(bytes), 'Portable preparation differs from the local acceptance');
  const proof = JSON.parse(bytes);
  const identity = proof.identity;
  assert.equal(proof.kind, 'clean-package-preparation');
  assert.equal(proof.consumerVerified, true, 'Preparation consumer acceptance is incomplete');
  assert.equal(identity?.schema, 2, 'Accepted producer identity is missing');
  assert.equal(identity.revision, prepared.commit, 'Accepted producer source differs');
  const expected = githubOnly === true ? await recoveryPolicy(root, prepared.commit, run) : policy;
  assert.deepEqual(identity.policy, expected, 'Accepted publication policy differs');
  assert.deepEqual(identity.recipe, recipe, 'Accepted producer recipe differs');
  assert.equal(identity.packageManager, (await json(path.join(root, 'package.json'))).packageManager, 'Accepted package manager differs');
  assert.equal(identity.lockfile, hash(await fs.readFile(path.join(root, 'pnpm-lock.yaml'))), 'Accepted dependency lockfile differs');
  assert.equal(identity.epoch, await run(root, 'git', ['show', '-s', '--format=%ct', prepared.commit]), 'Accepted source epoch differs');
  assert.deepEqual(proof.acceptedArtifacts, acceptedInventory(prepared.artifacts), 'Accepted preparation archive batch differs');
  assert.deepEqual(proof.publicationReceipts, await publicationReceipts(root, prepared, identity), 'Canonical publication receipts changed');
  await checkPreparedSourceMaps(prepared);
  // No runtime tree or derived SDK copies are published. Their independent
  // verification remains in verifyPreparationBuild/verifyReleaseQualification.
  return { prepared, publication: { kind: 'accepted-npm-archives', commit: prepared.commit,
    version, receipt: local ? receipt : portable, producerNode: identity.node, artifacts: prepared.artifacts.length } };
}

/** Called only after Xec has accepted the exact batch and confirmed all cleanup. */
export async function finalizePreparationBuild(root, version, context) {
  const prepared = await releaseOps.loadPreparedRelease(root, version);
  assert.equal(prepared.commit, context.identity.revision, 'Accepted producer source differs');
  const directory = preparationBuildDirectory(root, context.identity.revision);
  const acceptedArtifacts = acceptedInventory(prepared.artifacts);
  const receipts = await publicationReceipts(root, prepared, context.identity);
  if (await fs.stat(path.join(directory, 'PREPARATION.json')).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) {
    const existing = await json(path.join(directory, 'PREPARATION.json'));
    assert.deepEqual(existing.acceptedArtifacts, acceptedArtifacts, 'Accepted preparation archive batch differs');
    assert.deepEqual(existing.publicationReceipts, receipts, 'Canonical publication receipts changed');
    await checkPreparedSourceMaps(prepared);
    return verifyPreparationBuild(directory, context.identity);
  }
  const result = await verifyPreparationRuntime(directory, context.identity);
  const temporary = await fs.mkdtemp(path.join(directory, '.acceptance-'));
  let record, inventory;
  try {
    // Verified runtime identity precedes loading its canonical archive inspector.
    const { inspectFrameworkArchive } = await import(pathToFileURL(path.join(directory, 'runtime/packages/0/dist/release/registry-framework.js')).href);
    const measured = await inspectReleaseSdk(prepared.artifacts, path.join(temporary, 'sdk'), context, inspectFrameworkArchive);
    inventory = measured.inventory;
    const inventoryBytes = JSON.stringify(inventory) + '\n';
    await fs.writeFile(path.join(temporary, 'sdk-inventory.json'), inventoryBytes, { flag: 'wx' });
    record = { kind: 'clean-package-preparation', identity: context.identity, consumerVerified: true, acceptedArtifacts, publicationReceipts: receipts,
      result: { ...result, sdk: measured.sdk }, inventorySha256: hash(inventoryBytes) };
    // Retried finalization can discard only these uncommitted, derived copies.
    for (const name of ['sdk', 'sdk-inventory.json']) {
      await fs.rm(path.join(directory, name), { recursive: true, force: true });
      await fs.rename(path.join(temporary, name), path.join(directory, name));
    }
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  await saveEvidence(path.join(directory, 'PREPARATION.json'), record);
  return { result: record.result, inventory };
}
