import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import { readRuntimeManifest, runtimeArtifactDigest, verifyRuntimeArtifact } from '../apps/omnitron/src/shared/runtime-artifact.ts';
import { syncDirectory, workspaceOperationMs } from './local-runtime-cleanup.js';
import { readInput } from './host-update/tree-verifier.js';
import { saveEvidence } from './evidence.js';

// The offline reader first validates every archive entry and then materializes
// the tree. Give each pass the local workspace budget. No fleet RPC runs here.
const readerTimeoutMs = 2 * workspaceOperationMs;

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = file => fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
async function checkArchive(file, proof, signal) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(proof.bytes)) throw Error('Native archive checksum differs');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal, flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) digest.update(chunk);
  const after = await fs.lstat(file, { bigint: true });
  if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs || digest.digest('hex') !== proof.archive)
    throw Error('Native archive checksum differs');
}

function checkProof(proof, context, evidence, expected) {
  if (proof?.schema !== 1 || proof.commit !== context.commit || proof.previous !== context.previous ||
      proof.node !== 'v' + context.node || proof.runId !== evidence.id || proof.attempt !== evidence.attempt ||
      proof.platform !== 'linux' || !['x64', 'arm64'].includes(proof.arch) || !hash(proof.archive) || !hash(proof.runtime) ||
      !Number.isSafeInteger(proof.bytes) || proof.bytes < 1 || proof.bytes > 2 * 1024 ** 3 ||
      Object.keys(proof).length !== 11 || (expected && !isDeepStrictEqual(expected, proof)))
    throw Error('Native artifact does not belong to the qualified transition');
  return proof;
}

async function verify(root, context, evidence, expected) {
  const file = path.join(root, 'NATIVE.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384) throw Error('Invalid native receipt');
  const proof = checkProof(await json(file), context, evidence, expected);
  await checkArchive(path.join(root, 'runtime.tgz'), proof, context.signal);
  return proof;
}

async function privateEntry(file, directory = false) {
  const stat = await fs.lstat(file);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== (directory ? 0o700 : 0o600) ||
      await fs.realpath(file) !== file) throw Error('Expected a private physical native entry');
}

async function catalogSource({ home, receipt }, context, evidence) {
  if (path.basename(receipt) !== 'NATIVE.json') throw Error('Expected a reviewed NATIVE.json');
  const proof = checkProof(JSON.parse(await readInput(receipt, 16_384, context.signal)), context, evidence);
  const { commit, platform, arch, node: nodeVersion, runtime: artifact, archive, bytes } = proof;
  const expected = { commit, platform, arch, nodeVersion, artifact, archive, bytes };
  const root = path.join(home, 'kernel-catalog');
  const slot = path.join(root, [commit, platform, arch, nodeVersion].join('-'));
  const entry = path.join(slot, 'build.json'), file = path.join(slot, 'runtime.tgz');
  const checkSlot = async () => {
    await privateEntry(root, true);
    await privateEntry(slot, true);
    await privateEntry(entry);
    await privateEntry(file);
    if (!isDeepStrictEqual((await fs.readdir(slot)).sort(), ['build.json', 'runtime.tgz']) ||
        !(await readInput(entry, 4096, context.signal)).equals(Buffer.from(JSON.stringify(expected) + '\n')))
      throw Error('Controller catalog differs from the reviewed native receipt');
  };
  await checkSlot();
  await checkArchive(file, proof, context.signal);
  return { file, proof, receipt, checkSlot };
}

// A single path lock spans transfer and publication. Never hold an installed
// reader across network I/O. Only a completely checked pair survives a retry.
async function receivedSource(cache, { context, evidence, download, repository }) {
  const binding = { repository, workflowCommit: evidence.workflowCommit, baseline: context.previousQualification ?? null };
  const file = path.join(cache, 'runtime.tgz');
  if (await exists(cache)) {
    await privateEntry(cache, true);
    for (const name of ['NATIVE.json', 'runtime.tgz', 'received.json']) await privateEntry(path.join(cache, name));
    const saved = JSON.parse(await readInput(path.join(cache, 'received.json'), 16_384, context.signal));
    if (!isDeepStrictEqual(saved?.binding, binding) || !saved.proof || (await fs.readdir(cache)).length !== 3)
      throw Error('Cached native handoff differs from the selected qualification');
    return { file, proof: await verify(cache, context, evidence, saved.proof) };
  }
  const temp = await fs.mkdtemp(path.join(path.dirname(cache), '.native-receive-'));
  try {
    await download(temp);
    context.signal?.throwIfAborted();
    if (!isDeepStrictEqual((await fs.readdir(temp)).sort(), ['NATIVE.json', 'runtime.tgz']))
      throw Error('Unexpected native download inventory');
    const proof = await verify(temp, context, evidence);
    for (const name of ['NATIVE.json', 'runtime.tgz']) {
      const handle = await fs.open(path.join(temp, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { await handle.chmod(0o600); await handle.sync(); } finally { await handle.close(); }
    }
    await saveEvidence(path.join(temp, 'received.json'), { binding, proof });
    await fs.rename(temp, cache);
    await syncDirectory(path.dirname(cache));
    return { file, proof };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function retainNativeHandoff(options) {
  const { directory, readerCommit, context, evidence, withReader, catalog } = options;
  context.signal?.throwIfAborted();
  if (![context.commit, context.previous, evidence.workflowCommit, readerCommit].every(v => /^[a-f0-9]{40}$/.test(v)) ||
      evidence.commit !== context.commit || context.commit === context.previous || !/^\d+\.\d+\.\d+$/.test(context.node) ||
      ![evidence.id, evidence.attempt].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('Invalid native handoff identity');
  const source = catalog && await catalogSource(catalog, context, evidence);
  if (await exists(directory))
    return retainNativeRuntime({ directory, context, evidence, observeOnly: true, expected: source?.proof });
  const cache = directory + '.archive';
  const { file, proof, receipt = path.join(cache, 'NATIVE.json') } = source ?? await receivedSource(cache, options);
  context.signal?.throwIfAborted();
  const runtime = await withReader(local => retainNativeRuntime({
    directory, readerCommit, context, evidence, localRuntime: local?.directory, readerArtifact: local?.artifact,
    expected: proof, download: async destination => {
      const bytes = await readInput(receipt, 16_384, context.signal);
      checkProof(JSON.parse(bytes), context, evidence, proof);
      if (source) await source.checkSlot();
      else await privateEntry(file);
      await fs.copyFile(file, path.join(destination, 'runtime.tgz'), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      await fs.writeFile(path.join(destination, 'NATIVE.json'), bytes, { flag: 'wx', mode: 0o600 });
    },
  }));
  // Publication now retains the same verified archive. A failed extraction
  // or a busy reader leaves the independent copy available for the next call.
  if (!source) {
    for (const name of ['runtime.tgz', 'NATIVE.json', 'received.json']) await fs.unlink(path.join(cache, name));
    await fs.rmdir(cache);
  }
  return runtime;
}

/** Decode with the already qualified local SDK; never execute code from the download. */
export async function retainNativeRuntime({ directory, localRuntime, readerCommit, readerArtifact, evidence, context, download, observeOnly, expected, checkoutReader = false }) {
  async function verifyExtracted(root, proof) {
    const runtime = path.join(root, 'runtime');
    const manifest = await readRuntimeManifest(runtime);
    const stamp = await json(path.join(runtime, 'packages/0/dist/BUILD.json'));
    if (manifest.sha256 !== proof.runtime || manifest.nodeVersion !== proof.node ||
        manifest.platform !== proof.platform || manifest.arch !== proof.arch ||
        stamp.commit !== proof.commit || stamp.dirty !== false)
      throw Error('Native runtime manifest or build stamp differs from its sealed proof');
    const actual = await runtimeArtifactDigest(runtime);
    if (actual !== proof.runtime) throw Error('Native runtime tree digest differs: expected ' + proof.runtime + ', got ' + actual);
    return runtime;
  }
  try {
    const proof = await verify(directory, context, evidence, expected);
    return await verifyExtracted(directory, proof);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // An existing incomplete result is never overwritten or accepted as evidence.
    if (await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) throw error;
  }
  if (observeOnly) throw Error('The qualified native runtime has not been retained: ' + context.node);
  if (!localRuntime) throw Error('No verified native archive reader is available. Prepare the requested local revision first.');
  const reader = await verifyRuntimeArtifact(localRuntime, readerArtifact);
  if (readerCommit) {
    const stamp = await json(path.join(localRuntime, 'packages/0/dist/BUILD.json'));
    if (reader.platform !== process.platform || reader.arch !== process.arch || reader.nodeVersion !== process.version ||
        stamp.commit !== readerCommit || stamp.dirty !== false)
      throw Error('Archive reader differs from the requested clean local build');
  }
  const temporary = await fs.mkdtemp(path.join(path.dirname(directory), '.native-'));
  try {
    context.signal?.throwIfAborted();
    await download(temporary);
    context.signal?.throwIfAborted();
    const proof = await verify(temporary, context, evidence, expected);
    const runtime = path.join(temporary, 'runtime');
    await fs.mkdir(runtime, { mode: 0o700 });
    if (checkoutReader) {
      // The transition harness is restoring the independent SDK itself.
      // Neither the candidate nor the downloaded releases can supply code.
      const { tsImport } = await import('tsx/esm/api');
      const { extractFrozenArchive } = await tsImport('../apps/omnitron/src/release/frozen-installation.ts', import.meta.url);
      context.signal?.throwIfAborted();
      await extractFrozenArchive(path.join(temporary, 'runtime.tgz'), runtime);
      context.signal?.throwIfAborted();
    } else {
      // Older sealed readers let open(2) mask file execute bits. Scope the mask
      // to this extraction, retaining the operator's read/write restrictions.
      const readerUrl = pathToFileURL(path.join(localRuntime, 'packages/0/dist/release/frozen-installation.js')).href;
      const worker = `process.umask(process.umask() & 0o666);
const [reader, archive, root] = process.argv.slice(1);
await (await import(reader)).extractFrozenArchive(archive, root);`;
      await releaseCommand(temporary, process.execPath,
        ['--input-type=module', '-e', worker, readerUrl, path.join(temporary, 'runtime.tgz'), runtime],
        { envMode: 'replace', env: {}, signal: context.signal, timeoutMs: readerTimeoutMs });
    }
    await verifyExtracted(temporary, proof);
    context.signal?.throwIfAborted();
    await fs.rename(temporary, directory);
    return path.join(directory, 'runtime');
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
