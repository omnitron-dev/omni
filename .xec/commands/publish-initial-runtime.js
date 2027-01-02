import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { readRuntimeManifest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { parseBuildStamp } from '../../apps/omnitron/src/shared/build-stamp.ts';
import { buildReceiverInventory, checkCatalogEntry, checkReceiverInventory } from '../host-update/receiver.js';
import { readInput, sha256 } from '../host-update/tree-verifier.js';
import pin from '../host-update/linux-fs.json' with { type: 'json' };

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const variant = { platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0' };
const catalogFile = (home, commit) => path.join(home, 'kernel-catalog',
  [commit, variant.platform, variant.arch, variant.nodeVersion].join('-'), 'build.json');
const verifier = { name: '@xec-sh/linux-fs', version: pin.version, source: pin.source, integrity: pin.integrity,
  runId: pin.runId, attempt: pin.attempt, platform: variant.platform, arch: variant.arch, sha256: pin.sha256['verify-tree-x64'] };

async function directory(dir, privateOnly = false) {
  if (!dir || !path.isAbsolute(dir) || await fs.realpath(dir) !== dir)
    throw Error('Use physical absolute directories for publication');
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o7022) ||
      (privateOnly && (st.mode & 0o7777) !== 0o700)) throw Error('Untrusted publication directory');
}

async function syncDirectory(dir) {
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function checkVerifier(linuxFs, signal) {
  const packed = await readInput(linuxFs, pin.bytes, signal);
  if (pin.version !== '0.13.10' || packed.length !== pin.bytes ||
      'sha512-' + createHash('sha512').update(packed).digest('base64') !== pin.integrity)
    throw Error('Expected the pinned @xec-sh/linux-fs 0.13.10 archive');
}

// The receiver inventory builder already uses an independently sealed, native
// SDK to importKernelBuild, resolve the archive, extract a private snapshot,
// project its modes and run describeReceiver with the pinned Xec verifier.
export async function publishInitialRuntime(home, revision, { source, readerArtifact, artifact, linuxFs }) {
  const signal = getExecutionSignal();
  signal?.throwIfAborted();
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
      !digest(artifact) || !digest(readerArtifact) || readerArtifact === artifact)
    throw Error('Expected the exact release commit, artifact and an independent native reader');
  await directory(home);
  await directory(source);
  if (source === home || source.startsWith(home + path.sep) || home.startsWith(source + path.sep))
    throw Error('Keep the sealed Linux candidate outside the controller');
  const manifest = await readRuntimeManifest(source);
  const stamp = parseBuildStamp(JSON.parse(await readInput(path.join(source, 'packages/0/dist/BUILD.json'), 16384, signal)));
  if (!Number.isSafeInteger(manifest.packages) || manifest.packages < 1 ||
      !isDeepStrictEqual(manifest, { protocol: 1, sha256: artifact, ...variant, packages: manifest.packages }) ||
      !stamp || stamp.dirty || stamp.commit !== revision) throw Error('Expected the sealed Linux x64 v24.10.0 release at the requested revision');
  for (const file of ['node', 'packages/0/dist/cli/omnitron.js']) {
    const stat = await fs.lstat(path.join(source, file));
    if (!stat.isFile() || !stat.size || (file === 'node' && !(stat.mode & 0o100)))
      throw Error('Incomplete Linux runtime');
  }
  // Refuse a bad verifier before importing anything into the immutable catalog.
  await checkVerifier(linuxFs, signal);

  const work = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'initial-publish-'));
  try {
    const output = path.join(work, 'verified');
    const result = await buildReceiverInventory(home, {
      source, revision, receiverArtifact: artifact, readerArtifact, linuxFs, output,
      sdk: path.join(home, 'runtime/releases', readerArtifact), catalogEntry: catalogFile(home, revision),
    });
    return await publishInitialInputs(home, revision, artifact, readerArtifact, output, result.review, signal);
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

// Preserve the independent reader's identity in the installed proof.
export async function publishInitialInputs(home, revision, artifact, readerArtifact, proof, review, signal) {
  signal?.throwIfAborted();
  await directory(home);
  await directory(proof, true);
  const bytes = await readInput(path.join(proof, 'receiver.json'), 16384, signal);
  const binary = await readInput(path.join(proof, 'verify-tree'), 1024 ** 2, signal);
  const original = JSON.parse(bytes);
  if (!/^[a-f0-9]{40}$/.test(revision) || !digest(artifact) || !digest(readerArtifact) ||
      !bytes.equals(Buffer.from(JSON.stringify(original))) || sha256(bytes) !== review ||
      original.readerArtifact !== readerArtifact || sha256(binary) !== verifier.sha256)
    throw Error('Initial inventory differs from the verified inputs');
  const file = catalogFile(home, revision);
  const catalog = await readInput(file, 4096, signal);
  const entry = checkCatalogEntry(catalog, sha256(catalog), artifact);
  if (entry.commit !== revision || Object.keys(variant).some(key => entry[key] !== variant[key]))
    throw Error('Different initial installation build');
  const descriptor = checkReceiverInventory(original, entry, sha256(catalog), verifier);
  const inventory = Buffer.from(JSON.stringify(descriptor));
  const files = [['verify-tree', binary], ['inventory.json', inventory]];
  const parent = path.join(home, 'initial-node-catalog');
  const target = path.join(parent, entry.artifact);
  await fs.mkdir(parent, { mode: 0o700, recursive: true });
  await directory(parent, true);
  async function verify(dir) {
    await directory(dir, true);
    if (!isDeepStrictEqual((await fs.readdir(dir)).sort(), ['inventory.json', 'verify-tree']))
      throw Error('Unexpected initial catalog contents');
    for (const [name, content] of files) {
      const file = path.join(dir, name);
      const st = await fs.lstat(file);
      if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600 ||
          !(await readInput(file, content.length, signal)).equals(content))
        throw Error('A different initial distribution occupies this slot');
    }
    if (!catalog.equals(await readInput(file, 4096, signal))) throw Error('Kernel catalog changed');
  }

  const staging = await fs.mkdtemp(path.join(parent, '.publish-'));
  let published = false;
  try {
    for (const [name, content] of files)
      await fs.writeFile(path.join(staging, name), content, { mode: 0o600, flag: 'wx', flush: true, signal });
    await syncDirectory(staging);
    await verify(staging);
    const existing = await fs.lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    signal?.throwIfAborted();
    if (!existing) {
      try { await fs.rename(staging, target); published = true; }
      catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    }
    await verify(target);
    await syncDirectory(parent);
    return { published, entry, inventorySha256: sha256(inventory), activationAuthorized: false };
  } finally {
    if (!published) await fs.rm(staging, { recursive: true, force: true });
  }
}

async function publication(commit, values, progress) {
  const home = process.env.OMNITRON_HOME;
  if (values.previous !== undefined || values.work !== undefined) {
    if (!values.previous || !values.work || values.source !== undefined || values.artifact !== undefined)
      throw Error('Use --previous and --work together, without a local distribution');
    await directory(home);
    await directory(values.work, true);
    if (values.work === home || values.work.startsWith(home + path.sep) || home.startsWith(values.work + path.sep))
      throw Error('Keep the CI workspace separate from the controller');
    await checkVerifier(values.linuxFs, getExecutionSignal());
    const { qualifyInitial } = await import('../host-update/initial-distribution.js');
    const { previous, work, readerArtifact } = values;
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const localRuntime = path.join(home, 'runtime/releases', readerArtifact);
    const result = await qualifyInitial({ commit, previous, work, readerArtifact, localRuntime, root,
      signal: getExecutionSignal() });
    progress('Linux handoff and published release verified');
    return publishInitialRuntime(home, commit, { ...values, ...result });
  }
  if (!values.source || !values.artifact)
    throw Error('Specify --previous and --work for CI or --source and --artifact for a sealed runtime');
  return publishInitialRuntime(home, commit, values);
}

export function command(program, options = {}) {
  program.command('publish-initial-runtime <commit>')
    .description('Publish a sealed Linux x64 v24.10.0 distribution to the local controller for first installation')
    .allowExcessArguments(false)
    .option('--previous <commit>', 'Qualify against this exact predecessor using the native Linux CI workflow')
    .option('--work <directory>', 'Private directory for resuming this qualification and retaining the verified runtime')
    .option('--source <directory>', 'Existing sealed Linux runtime outside OMNITRON_HOME')
    .option('--artifact <digest>', 'Expected protocol-1 target SHA-256 for an existing runtime')
    .requiredOption('--reader-artifact <digest>', 'Trusted installed native controller runtime SHA-256')
    .requiredOption('--linux-fs <archive>', 'Pinned @xec-sh/linux-fs 0.13.10 release package')
    .action(async (commit, values) => {
      const result = await publication(commit, values, options.progress ?? console.error);
      (options.progress ?? console.log)(JSON.stringify(result, null, 2));
    });
}
