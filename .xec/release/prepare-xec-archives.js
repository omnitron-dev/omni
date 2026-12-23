import { link, lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { artifactIntegrity, releaseCommand } from '@xec-sh/ops/release';
import { controllerSession, projectRegistry as registry } from '../release-registry.js';
import { archiveFilename, readRegular, readXecGraph, readXecReceipt, sha256, verifyPackage } from './xec-archives.js';

const platform = path.resolve(import.meta.dirname, '../..');
const maximum = 64 * 1024 ** 2, totalLimit = 1024 ** 3;
const digest = /^[a-f0-9]{64}$/;
const same = (a, b) => a?.dev === b.dev && a.ino === b.ino;
const statIfPresent = file => lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
});

async function privateDirectory(directory, expected) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      expected && !same(stat, expected) || await realpath(directory) !== directory)
    throw Error('Expected the same physical, private output directory owned by the operator');
  return stat;
}

// One exclusive staging directory per output. link() never replaces a target.
// On failure, remove only inodes created here. Do not adopt interrupted stages.
async function transaction(output, signal, body) {
  const parent = await privateDirectory(output);
  const stage = path.join(output, '.prepare-xec-archives');
  await mkdir(stage, { mode: 0o700 });
  const scratch = await privateDirectory(stage);
  const written = new Map();
  async function stable() {
    await privateDirectory(output, parent);
    await privateDirectory(stage, scratch);
  }
  async function create(name, bytes) {
    signal.throwIfAborted();
    await stable();
    const temp = path.join(stage, name), file = path.join(output, name);
    const handle = await open(temp, 'wx', 0o600);
    try {
      written.set(temp, await handle.stat());
      await handle.writeFile(bytes, { signal });
      await handle.sync();
    } finally { await handle.close(); }
    signal.throwIfAborted();
    await stable();
    const stat = written.get(temp);
    if (!same(await lstat(temp), stat)) throw Error('Archive staging file changed');
    await link(temp, file);
    written.set(file, stat);
    await unlink(temp);
    written.delete(temp);
  }
  try {
    const result = await body(create);
    signal.throwIfAborted();
    await stable();
    written.clear();
    return result;
  } finally {
    await stable();
    for (const [file, stat] of written) if (same(await statIfPresent(file), stat)) await unlink(file);
    await rmdir(stage);
  }
}

// No URL, credentials, hooks or subprocess settings are taken from the project.
async function download(pin, token, request, signal, remaining) {
  const basename = pin.name.split('/').at(-1);
  const url = new URL(pin.name + '/-/' + basename + '-' + pin.version + '.tgz', registry);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const limit = Math.min(remaining, maximum);
  let response;
  try {
    response = await request(url, { signal: timeout, redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'identity' } });
    const size = response.headers.get('content-length');
    if (response.status !== 200 || !response.body || response.redirected || response.url !== url.href ||
        (response.headers.get('content-encoding') ?? 'identity') !== 'identity' ||
        (size !== null && (!/^[1-9]\d*$/.test(size) || Number(size) > limit))) throw Error();
    const chunks = [];
    let received = 0;
    for await (const chunk of response.body) {
      timeout.throwIfAborted();
      received += chunk.byteLength;
      if (received > limit) throw Error();
      chunks.push(chunk);
    }
    if (!received || (size !== null && received !== Number(size))) throw Error();
    return Buffer.concat(chunks, received);
  } catch {
    // The underlying HTTP error, headers and response body may be sensitive.
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    signal.throwIfAborted();
    throw Error('Registry archive unavailable or invalid for ' + pin.name + '@' + pin.version);
  }
}

async function trustedPins(output, digests, signal) {
  if (!Array.isArray(digests) || digests.length > 16 || new Set(digests).size !== digests.length ||
      digests.some(value => typeof value !== 'string' || !digest.test(value))) throw Error('Invalid prior receipt selection');
  const pins = new Map();
  for (const value of digests) {
    const prior = await readXecReceipt(path.join(output, value + '.json'), value, signal, true);
    for (const [id, integrity] of prior.pins) {
      if (pins.has(id) && pins.get(id) !== integrity) throw Error('Conflicting prior archive evidence for ' + id);
      pins.set(id, integrity);
    }
  }
  return pins;
}

export async function prepareXecArchives(values, {
  session = controllerSession, request = fetch, signal: caller = getExecutionSignal(),
} = {}) {
  const { managedRegistry, lockfile, lockSha256, importer, output, reuseSha256 = [] } = values;
  if (managedRegistry !== true || typeof lockSha256 !== 'string' || !digest.test(lockSha256))
    throw Error('Select --managed-registry and supply the reviewed --lock-sha256');
  const timeout = AbortSignal.timeout(30 * 60_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  signal.throwIfAborted();
  const graph = await readXecGraph(values, signal);
  if (graph.lockSha256 !== lockSha256) throw Error('Reviewed lockfile differs');
  if (graph.pins.size > 512) throw Error('Xec graph exceeds 512 archives');
  const archives = [...graph.pins.keys()].sort().map(id => {
    const { name, version, integrity } = graph.pins.get(id);
    return { name, version, integrity };
  });
  const receipt = Buffer.from(JSON.stringify({ registry, lockSha256, importer, archives }) + '\n');
  const receiptSha256 = sha256(receipt), filename = receiptSha256 + '.json';

  return transaction(output, signal, async create => {
    const prior = await trustedPins(output, reuseSha256, signal);
    if (!reuseSha256.includes(receiptSha256) && await statIfPresent(path.join(output, filename)))
      throw Error('Existing archive receipt requires a trusted --reuse-sha256');
    const missing = [];
    let bytes = 0;
    for (const [id, pin] of graph.pins) {
      const file = path.join(output, archiveFilename(pin));
      if (prior.has(id)) {
        if (prior.get(id) !== pin.integrity) throw Error('Prior archive differs from the reviewed lock for ' + id);
        const content = await readRegular(file, 64, signal, true);
        bytes += content.length;
        if (bytes > totalLimit) throw Error('Archive graph exceeds 1 GiB');
        await verifyPackage(content, id, pin, signal);
      } else {
        if (await statIfPresent(file)) throw Error('Existing archive requires a trusted --reuse-sha256 for ' + id);
        missing.push([id, pin]);
      }
    }
    if (missing.length) {
      signal.throwIfAborted();
      let token;
      try {
        token = await session(platform, registry, 'reader', (cwd, command, args, options) =>
          releaseCommand(cwd, command, args, { ...options, signal }));
        if (typeof token !== 'string' || !/^[A-Za-z0-9._-]+$/.test(token)) throw Error();
      } catch {
        signal.throwIfAborted();
        throw Error('Managed registry reader unavailable');
      }
      for (const [id, pin] of missing) {
        signal.throwIfAborted();
        if (bytes >= totalLimit) throw Error('Archive graph exceeds 1 GiB');
        const content = await download(pin, token, request, signal, totalLimit - bytes);
        await verifyPackage(content, id, pin, signal);
        await create(archiveFilename(pin), content);
        bytes += content.length;
      }
    }
    // Never issue a receipt for an input that moved during acquisition.
    for (const [id, pin] of graph.pins) {
      const content = await readRegular(path.join(output, archiveFilename(pin)), 64, signal, true);
      if (artifactIntegrity(content) !== pin.integrity) throw Error('Archive changed during collection for ' + id);
    }
    for (const priorDigest of reuseSha256) {
      const body = await readRegular(path.join(output, priorDigest + '.json'), 4, signal, true);
      if (sha256(body) !== priorDigest) throw Error('Prior receipt changed during collection');
    }
    if (sha256(await readRegular(lockfile, 16, signal)) !== lockSha256) throw Error('Lockfile changed during collection');
    if (!reuseSha256.includes(receiptSha256)) await create(filename, receipt);
    await readXecReceipt(path.join(output, filename), receiptSha256, signal, true);
    return { registry, importer, xecVersion: graph.xecVersion, lockSha256, receiptSha256, packages: archives.length,
      snapshots: graph.snapshots, downloaded: missing.length, reused: archives.length - missing.length, bytes };
  });
}
