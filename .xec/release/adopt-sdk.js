import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { verifiedSdkArchives } from './build.js';
import { gitFor } from './stack.js';
import { assertRecoveryCheckout, recoverySnapshotDigest, snapshotRecoverySource } from './recovery-source.js';
import { authenticatedRegistryCommand, controllerSession, projectRegistry } from '../release-registry.js';

const yaml = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inventory = 'vendor/framework-manifest.json';
const workspace = 'pnpm-workspace.yaml';
const lock = 'pnpm-lock.yaml';
const hooks = ['.pnpmfile.mjs', '.pnpmfile.cjs', '.pnpmfile.js'];

function lockDocuments(bytes) {
  const documents = yaml.parseAllDocuments(bytes.toString());
  assert.ok(documents.length && documents.every(document => !document.errors.length), 'Invalid pnpm lock');
  return documents.map(document => document.toJS());
}

// A registry reader must never share a process with consumer hooks. Only
// restore a hook pinned by the previous distribution lock, after that reader
// has closed. pnpm itself records the checksum and validates the frozen lock.
async function verifyDistributionLock(readInput, directory, files, initial) {
  const tracked = hooks.filter(file => files.includes(file));
  const checksum = lockDocuments(initial).at(-1).pnpmfileChecksum;
  assert.equal(tracked.length, checksum === undefined ? 0 : 1, 'Expected a single pinned distribution hook or none');
  const install = mode => releaseCommand(directory, 'pnpm', ['install', '--lockfile-only', '--ignore-scripts',
    '--offline', mode], { signal: getExecutionSignal(), timeoutMs: 240000 });
  if (tracked.length) {
    const file = tracked[0];
    const content = await readInput(file);
    assert.equal('sha256-' + createHash('sha256').update(content).digest('base64'), checksum,
      'Distribution hook differs from the committed lock');
    const expected = lockDocuments(await regular(directory, lock));
    expected.at(-1).pnpmfileChecksum = checksum;
    await fs.writeFile(path.join(directory, file), content, { flag: 'wx' });
    await install('--no-frozen-lockfile');
    assert.deepEqual(lockDocuments(await regular(directory, lock)), expected, 'Distribution hook changed the resolved dependencies');
  }
  const resolved = await regular(directory, lock);
  await install('--frozen-lockfile');
  assert.equal(hash(await regular(directory, lock)), hash(resolved), 'Frozen install modified the lock');
  return resolved;
}

function index(entries) {
  assert.ok(Array.isArray(entries) && entries.length, 'Missing SDK package list');
  const packages = new Map();
  for (const row of entries) {
    assert.match(row.name, /^@omnitron-dev\/[a-z0-9-]+$/);
    assert.match(row.version, /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/);
    assert.match(row.sha256, /^[0-9a-f]{64}$/);
    assert.equal(row.filename, row.name.slice(1).replace('/', '-') + '-' + row.version + '-' + row.sha256.slice(0, 12) + '.tgz');
    assert.ok(!packages.has(row.name), 'Duplicate SDK dependency');
    packages.set(row.name, row);
  }
  return packages;
}

/** Preserve the consumer's package set. An SDK adding a mandatory peer
 * needs an explicit dependency decision, never a registry fallback. */
export function selectPackages(current, next) {
  const source = index(next);
  const chosen = index(current);
  return [...chosen.keys()].map(name => {
    const entry = source.get(name);
    assert.ok(entry, 'Missing SDK dependency ' + name);
    for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dependency of Object.keys(entry[group] ?? {})) {
        if (dependency.startsWith('@omnitron-dev/')) assert.ok(chosen.has(dependency), 'New SDK dependency ' + dependency);
      }
    }
    return entry;
  });
}

async function regular(root, file) {
  const target = path.join(root, file);
  assert.ok((await fs.lstat(target)).isFile() && await fs.realpath(target) === target, 'Invalid SDK input ' + file);
  return fs.readFile(target);
}

// Prepare and validate all outputs first. Never replace a local edit. The
// original bytes remain available until the final file is committed.
async function publish(root, changes) {
  const done = [];
  const replace = async (file, bytes, expected) => {
    const destination = path.join(root, file);
    if (!expected) return fs.writeFile(destination, bytes, { flag: 'wx', mode: 0o644 });
    const temporary = destination + '.' + randomUUID();
    try {
      if (bytes) await fs.writeFile(temporary, bytes, { flag: 'wx', mode: (await fs.stat(destination)).mode & 0o777 });
      assert.deepEqual(hash(await regular(root, file)), hash(expected), 'Consumer changed during SDK update: ' + file);
      if (bytes) await fs.rename(temporary, destination);
      else await fs.unlink(destination);
    } finally { await fs.rm(temporary, { force: true }); }
  };
  try {
    for (const change of changes) {
      getExecutionSignal()?.throwIfAborted();
      await replace(...change);
      done.push(change);
    }
  } catch (cause) {
    const failures = [];
    for (const [file, next, prior] of done.reverse()) {
      try { await replace(file, prior, next); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError([cause, ...failures], 'Inspect concurrent edits during SDK restoration');
    throw cause;
  }
}

export async function resolveSdkLock(directory, { offline, managedRegistry },
  { session = controllerSession, run = releaseCommand } = {}) {
  if (offline && managedRegistry) throw Error('Choose either offline resolution or the managed registry');
  const options = { signal: getExecutionSignal(), timeoutMs: 240000 };
  if (managedRegistry) {
    const root = path.resolve(import.meta.dirname, '../..');
    run = authenticatedRegistryCommand(await session(root, projectRegistry, 'reader'), run);
    options.env = { PNPM_CONFIG_REGISTRY: projectRegistry, NPM_CONFIG_REGISTRY: projectRegistry };
  }
  await run(directory, 'pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--ignore-pnpmfile',
    '--no-frozen-lockfile', ...(offline ? ['--offline'] : [])], options);
}

function verifyLockArchives(bytes, entries) {
  const packages = lockDocuments(bytes).at(-1)?.packages;
  for (const entry of entries) {
    const file = 'file:vendor/' + entry.filename;
    const record = packages?.[entry.name + '@' + file];
    assert.ok(record?.version === entry.version && record.resolution?.tarball === file &&
      record.resolution.integrity === entry.integrity, 'Missing SDK lock integrity: ' + entry.name);
  }
}

// status can omit files marked assume-unchanged. Bind each input to its Git
// object before using those bytes for resolution or running a distribution hook.
export async function reviewedReader(root, git, base, paths) {
  const listing = await git('--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', base, '--', ...paths);
  const blobs = new Map();
  for (const line of listing.split('\0')) {
    const tab = line.indexOf('\t');
    if (line.startsWith('100644 blob ')) blobs.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[2]);
  }
  return async file => {
    assert.ok(blobs.has(file), 'Return input must be a committed regular file: ' + file);
    const bytes = await regular(root, file);
    const oid = createHash(base.length === 40 ? 'sha1' : 'sha256').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    assert.equal(oid, blobs.get(file), 'Return input differs from the reviewed commit: ' + file);
    return bytes;
  };
}

// The issuer still verifies both complete Git trees after building.
export async function recoveryInputs(current, selected, revision, files) {
  const { equivalentRecoveryMetadata } = await import('../../apps/omnitron/src/shared/recovery-consumer-inputs.ts');
  const previous = current[0].sourceRevision;
  assert.match(previous, /^[a-f0-9]{40}$/);
  const archive = row => ({ ...row, file: 'vendor/' + row.filename });
  const swaps = current.map((entry, i) => ({ from: archive(entry), to: archive(selected[i]) }));
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  for (const [file, [before, after]] of files) {
    assert.ok(equivalentRecoveryMetadata(file, decode(before), decode(after), swaps, previous, revision),
      'Return build would change consumer inputs: ' + file);
  }
  return { previousSdk: previous, previousLock: hash(files.get(lock)[0]), changedArchives: swaps.filter(pair => pair.from.sha256 !== pair.to.sha256).length };
}

export async function adoptSdk({ project, qualification, scratch, revision, manifest, dryRun, offline, managedRegistry,
  recoveryFrom, recoverySnapshot }) {
  if (recoveryFrom !== undefined) assertRecoveryCheckout();
  if (recoverySnapshot !== undefined) {
    assert.match(recoverySnapshot, /^[a-f0-9]{64}$/);
    assert.ok(recoveryFrom && !dryRun, 'Choose a reviewed --recovery-from snapshot separately from --dry-run');
  }
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.match(manifest, /^[a-f0-9]{64}$/);
  const root = await fs.realpath(project), input = await fs.realpath(qualification);
  const git = gitFor({ repository: root });
  assert.equal(await git('rev-parse', '--show-toplevel'), root);
  const base = await git('rev-parse', '--verify', 'HEAD');
  if (recoveryFrom !== undefined) assert.equal(recoveryFrom, base, 'The return build must start at the reviewed consumer commit');
  const clean = async () => {
    assert.equal(await git('--no-optional-locks', 'status', '--porcelain'), '', 'Consumer working tree must be clean');
    assert.equal(await git('rev-parse', 'HEAD'), base, 'Consumer revision changed');
  };
  await clean();
  const proof = JSON.parse(await regular(input, 'QUALIFICATION.json'));
  assert.equal(proof.revision, revision);
  assert.equal(proof.independentBuilds, 2);
  assert.equal(proof.sdk.manifestSha256, manifest);
  const incoming = await regular(input, 'sdk/framework-manifest.json');
  assert.equal(hash(incoming), manifest);
  const records = JSON.parse(incoming);
  index(records);
  await verifiedSdkArchives(input, revision, proof.sdk);
  const sums = records.map(entry => Buffer.from(entry.integrity.slice(7), 'base64').toString('hex') +
    '  ' + entry.filename + '\n').join('');
  assert.equal((await regular(input, 'sdk/SHA512SUMS')).toString(), sums, 'SDK checksum list differs');
  const files = (await git('ls-files', '-z', '--', 'package.json', '*/package.json', workspace, lock, 'patches/', ...hooks)).split('\0').filter(Boolean);
  assert.ok(files.includes(lock) && files.includes(workspace) && files.includes('package.json'));
  const readInput = recoveryFrom
    ? await reviewedReader(root, git, base, [...files, 'vendor'])
    : file => regular(root, file);
  const original = await readInput(inventory);
  const current = JSON.parse(original);
  const selected = selectPackages(current, records);
  const directory = await fs.realpath(scratch);
  assert.ok(directory !== root && !directory.startsWith(root + path.sep), 'Use scratch outside the consumer');
  const temp = await fs.mkdtemp(path.join(directory, 'adopt-sdk-'));
  try {
    const changes = [], removed = [];
    const metadata = new Map();
    const write = async (file, bytes) => {
      const dest = path.join(temp, file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, bytes, { flag: 'wx' });
    };
    for (const [i, entry] of selected.entries()) {
      const before = current[i], file = 'vendor/' + entry.filename;
      const prior = await readInput('vendor/' + before.filename);
      assert.equal(hash(prior), before.sha256);
      if (recoveryFrom) assert.equal('sha512-' + createHash('sha512').update(prior).digest('base64'), before.integrity,
        'Original SDK archive integrity differs: ' + before.name);
      const content = await regular(input, 'sdk/' + entry.filename);
      assert.equal(hash(content), entry.sha256);
      await write(file, content);
      if (before.filename !== entry.filename) {
        if (recoveryFrom) assert.ok(!await fs.lstat(path.join(root, file)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        }), 'Return archive destination already exists: ' + file);
        changes.push([file, content]);
        removed.push(['vendor/' + before.filename, undefined, prior]);
      }
    }
    const pinned = Buffer.from(JSON.stringify(selected, null, 2) + '\n');
    metadata.set(inventory, [original, pinned]);
    if (!pinned.equals(original)) changes.push([inventory, pinned, original]);
    for (const file of files) {
      if (hooks.includes(file)) continue;
      const initial = await readInput(file);
      let content = initial;
      if (file === workspace || path.basename(file) === 'package.json') {
        let text = initial.toString();
        for (const [i, entry] of selected.entries()) text = text.replaceAll('vendor/' + current[i].filename, 'vendor/' + entry.filename);
        if (file === workspace) {
          const { overrides } = yaml.parse(text);
          for (const entry of selected) assert.equal(overrides[entry.name], 'file:vendor/' + entry.filename);
        } else JSON.parse(text);
        content = Buffer.from(text);
        if (!content.equals(initial)) {
          metadata.set(file, [initial, content]);
          changes.push([file, content, initial]);
        }
      }
      await write(file, content);
    }
    // Use pnpm's own resolver with the distribution inputs only. No linked
    // development profile, workspace scripts, app builds or node_modules.
    const initial = await readInput(lock);
    if (recoveryFrom) verifyLockArchives(initial, current);
    await resolveSdkLock(temp, { offline, managedRegistry });
    const resolved = await verifyDistributionLock(readInput, temp, files, initial);
    verifyLockArchives(resolved, selected);
    for (const [file] of removed) assert.ok(!resolved.includes(file), 'Superseded SDK archive remains in the lock');
    if (!resolved.equals(initial)) changes.push([lock, resolved, initial]);
    changes.push(...removed);
    const result = { base, revision, manifest, packages: selected.length, lock: hash(resolved),
      files: changes.map(([file]) => file), applied: !dryRun && !recoverySnapshot };
    if (recoveryFrom) {
      metadata.set(lock, [initial, resolved]);
      result.recovery = await recoveryInputs(current, selected, revision, metadata);
      result.recovery.snapshotDigest = recoverySnapshotDigest(result, changes);
      if (recoverySnapshot) assert.equal(recoverySnapshot, result.recovery.snapshotDigest, 'Return snapshot differs from the review');
    }
    if (dryRun) { await clean(); return result; }
    const guard = path.join(await git('rev-parse', '--absolute-git-dir'), 'sdk-publication');
    await fs.mkdir(guard, { mode: 0o700, recursive: true });
    assert.equal(await fs.realpath(guard), guard);
    await withKernelFileLock(path.join(guard, 'adopt.lock'), async () => {
      await clean();
      if (recoverySnapshot) result.snapshot = await snapshotRecoverySource(root, directory, result, changes, clean);
      else await publish(root, changes);
    });
    return result;
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
