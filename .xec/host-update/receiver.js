import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { inspectRuntimeArtifact, readRuntimeManifest, runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { checkedTree, readInput, sha256, withTreeVerifier } from './tree-verifier.js';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const json = bytes => JSON.parse(bytes.toString('utf8'));
const stamp = async (directory, signal) => json(await readInput(path.join(directory, 'packages/0/dist/BUILD.json'), 16384, signal));

export function checkCatalogEntry(bytes, catalogReview, receiverArtifact) {
  if (!digest(catalogReview) || sha256(bytes) !== catalogReview)
    throw Error('Controller catalog review changed');
  const entry = json(bytes);
  if (!commit(entry.commit) || entry.platform !== 'linux' || !['x64', 'arm64'].includes(entry.arch) ||
      typeof entry.nodeVersion !== 'string' || !/^v\d+\.\d+\.\d+$/.test(entry.nodeVersion) ||
      !digest(entry.artifact) || entry.artifact !== receiverArtifact || !digest(entry.archive) ||
      !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > 2 * 1024 ** 3 ||
      !bytes.equals(Buffer.from(JSON.stringify({ commit: entry.commit, platform: entry.platform, arch: entry.arch,
        nodeVersion: entry.nodeVersion, artifact: entry.artifact, archive: entry.archive, bytes: entry.bytes }) + '\n')))
    throw Error('Unexpected controller kernel catalog variant');
  return entry;
}

async function checkSource(root, entry, signal) {
  signal?.throwIfAborted();
  const manifest = await readRuntimeManifest(root);
  const build = await stamp(root, signal);
  if (manifest.platform !== entry.platform || manifest.arch !== entry.arch || manifest.nodeVersion !== entry.nodeVersion ||
      manifest.sha256 !== entry.artifact || !Number.isSafeInteger(manifest.packages) || manifest.packages < 1 ||
      build.commit !== entry.commit || build.dirty !== false || await runtimeArtifactDigest(root) !== entry.artifact)
    throw Error('Receiver tree differs from the sealed controller build');
  return sha256(await readInput(path.join(root, 'RUNTIME.json'), 16384, signal));
}

// The manifest is excluded from runtime protocol 1. Bind its original bytes
// separately and include it in the independent Xec walk, along with directories.
export async function describeReceiver(root, entry, describe, signal) {
  const manifestSha256 = await checkSource(root, entry, signal);
  const tree = checkedTree(await describe(root, signal));
  if (await checkSource(root, entry, signal) !== manifestSha256)
    throw Error('Receiver manifest changed during inventory');
  return { manifestSha256, tree };
}

// Only the disposable, newly extracted controller copy is projected to the
// documented installation modes. Never chmod an installed or received tree.
// Preserve execute bits exactly, including the owner-only runtime Node.
export async function projectCatalogModes(root, signal) {
  const visit = async (file, depth) => {
    signal?.throwIfAborted();
    if (depth > 128) throw Error('Catalog tree exceeds the verifier depth limit');
    const stat = await fs.lstat(file);
    if (depth && stat.isSymbolicLink()) return;
    if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1) ||
        stat.uid !== process.getuid() || stat.mode & 0o7022)
      throw Error('Unsafe extracted catalog entry');
    const mode = stat.isDirectory() ? 0o755 : (stat.mode & 0o711) | 0o444;
    if ((stat.mode & 0o777) !== mode) {
      const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await fd.stat();
        if (before.dev !== stat.dev || before.ino !== stat.ino || before.nlink !== stat.nlink ||
            before.ctimeMs !== stat.ctimeMs) throw Error('Catalog copy changed');
        await fd.chmod(mode);
      } finally { await fd.close(); }
    }
    if (stat.isDirectory())
      for (const name of await fs.readdir(file)) await visit(path.join(file, name), depth + 1);
  };
  await visit(root, 0);
}

// Both the rehearsal and the controller use this exact wire format. Fleet
// permits only the reader identity to change after CI recorded its proof.
function inventory(readerArtifact, catalogReview, entry, verifier, { manifestSha256, tree }) {
  if (!digest(readerArtifact) || readerArtifact === entry.artifact || !digest(manifestSha256))
    throw Error('Invalid receiver inventory reader or manifest');
  return { schema: 1, kind: 'receiver-inventory', activationAuthorized: false,
    readerArtifact, catalogReview, entry, verifier, manifestSha256, tree: checkedTree(tree) };
}

export function checkReceiverInventory(ci, entry, catalogReview, verifier) {
  const descriptor = inventory(ci.readerArtifact, catalogReview, entry, verifier, ci);
  if (!isDeepStrictEqual(ci, descriptor))
    throw Error('Receiver inventory differs from the selected catalog or qualified Linux verifier');
  return descriptor;
}

export async function prepareQualifiedReceiver(home, values) {
  const { operatorDirectory, operatorReview, qualification, qualificationSha256 } = values;
  if (![operatorDirectory, qualification].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
      !digest(operatorReview) || !digest(qualificationSha256))
    throw Error('Supply the receiver operator directory, CI qualification and both review digests');
  return prepare(home, values, 'delivery');
}

// Only the CI producer may generate a tree. No CLI option selects this path.
export const buildReceiverInventory = (home, values) => prepare(home, values, 'build');

async function prepare(home, values, purpose) {
  const { readerArtifact, receiverArtifact, catalogEntry, output } = values;
  const signal = getExecutionSignal();
  if (!digest(readerArtifact) || !digest(receiverArtifact) || readerArtifact === receiverArtifact ||
      !path.isAbsolute(home) || await fs.realpath(home) !== home ||
      !path.isAbsolute(output) || path.resolve(output) !== output || await fs.realpath(path.dirname(output)) !== path.dirname(output))
    throw Error('Use a separate trusted local reader and physical controller paths');
  if (output === home || output.startsWith(home + path.sep))
    throw Error('Use an output directory outside the live controller');

  // CI reads the pinned SDK in place. Delivery can only use an installed reader.
  const reader = purpose === 'build' ? values.sdk : path.join(home, 'runtime/releases', readerArtifact);
  if (await fs.realpath(reader) !== reader) throw Error('Expected a physical controller reader');
  const inspected = await inspectRuntimeArtifact(reader, readerArtifact);
  const build = await stamp(reader, signal);
  if (build.dirty !== false || !commit(build.commit) || inspected.manifest.nodeVersion !== process.version)
    throw Error('Expected a clean native controller SDK for this Node version');
  // Import only the separately verified local SDK. Never run the Linux candidate.
  const local = name => import(pathToFileURL(path.join(reader, 'packages/0/dist', name)).href);
  const { resolveKernelBuild, importKernelBuild } = await local('services/kernel-catalog.js');
  let catalogReview = values.catalogReview;
  if (purpose === 'build') {
    const imported = await importKernelBuild(values.source, home);
    if (imported.artifact !== receiverArtifact || imported.commit !== values.revision)
      throw Error('Unexpected receiver catalog import');
    catalogReview = sha256(JSON.stringify(imported) + '\n');
  }
  const catalog = await readInput(catalogEntry, 4096, signal);
  const entry = checkCatalogEntry(catalog, catalogReview, receiverArtifact);
  const slot = [entry.commit, entry.platform, entry.arch, entry.nodeVersion].join('-');
  if (catalogEntry !== path.join(home, 'kernel-catalog', slot, 'build.json'))
    throw Error('Catalog receipt is outside the selected controller slot');

  async function resolve() {
    signal?.throwIfAborted();
    const found = await resolveKernelBuild(entry.commit, entry, home);
    if (!isDeepStrictEqual(found.entry, entry) || found.archive !== path.join(path.dirname(catalogEntry), 'runtime.tgz') ||
        !catalog.equals(await readInput(catalogEntry, 4096, signal))) throw Error('Controller catalog changed');
    return found.archive;
  }

  return withTreeVerifier(values.linuxFs, entry.arch, async ({ work, describe, verifier, binary }) => {
    let descriptor;
    if (purpose === 'build') {
      const { sha256File } = await local('release/portable-archive.js');
      const { extractFrozenArchive } = await local('release/frozen-installation.js');
      const archive = path.join(work, 'runtime.tgz');
      await fs.copyFile(await resolve(), archive, fs.constants.COPYFILE_EXCL);
      if (await sha256File(archive) !== entry.archive || (await fs.stat(archive)).size !== entry.bytes)
        throw Error('Private snapshot differs from the reviewed catalog');
      const root = path.join(work, 'runtime');
      await fs.mkdir(root, { mode: 0o700 });
      await extractFrozenArchive(archive, root);
      await projectCatalogModes(root, signal);
      descriptor = inventory(readerArtifact, catalogReview, entry, verifier, await describeReceiver(root, entry, describe, signal));
    } else {
      const { receiverCatalogReview } = await local('services/fleet-receiver-inputs.js');
      if (typeof receiverCatalogReview !== 'function') throw Error('The installed SDK cannot verify CI receiver qualifications');
      const proof = receiverCatalogReview(values.operatorDirectory, values.operatorReview, values.qualification, values.qualificationSha256);
      descriptor = checkReceiverInventory(proof, entry, catalogReview, verifier);
      descriptor.readerArtifact = readerArtifact;
    }
    // resolveKernelBuild checks the hash of the compressed archive.
    await resolve();
    await inspected.assertUnchanged();
    const bytes = Buffer.from(JSON.stringify(descriptor));
    signal?.throwIfAborted();
    await fs.mkdir(output, { mode: 0o700 });
    try {
      const write = (name, data) => fs.writeFile(path.join(output, name), data, { flag: 'wx', mode: 0o600, flush: true, signal });
      await write('verify-tree', binary);
      await write('receiver.json', bytes);
      return { descriptor, review: sha256(bytes), output };
    } catch (error) {
      await fs.rm(output, { recursive: true, force: true });
      throw error;
    }
  }, signal);
}
