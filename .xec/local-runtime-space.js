import fs from 'node:fs/promises';
import path from 'node:path';

const MiB = 1024 ** 2;
// Remaining scratch budget, not a claim on blocks. Other users can write
// between samples. Never count a reclaimed checkout until statfs confirms it.
const remainingMiB = { checkout: 2048, install: 1792, build: 1024, seal: 512, publish: 0 };
const reserveBytes = 1024 * MiB;

/** Never create a replacement cache on the root disk after an external volume disappears. */
export async function checkCacheVolume(directory) {
  if (process.platform !== 'darwin' || !directory.startsWith('/Volumes/')) return;
  const mount = path.join('/Volumes', directory.split('/')[2]);
  const volume = await fs.lstat(mount).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!volume?.isDirectory() || volume.dev === (await fs.stat('/Volumes')).dev)
    throw Error('Local runtime volume is not mounted at ' + mount);
}

async function available(directory) {
  const { bavail, blocks, bsize } = await fs.statfs(directory, { bigint: true });
  const bytes = Number(bavail * bsize);
  if (bsize <= 0n || bavail < 0n || bavail > blocks || !Number.isSafeInteger(bytes))
    throw Error('Cannot determine available space on ' + directory);
  return bytes;
}

/** A sparse disk image can run out of backing space before its own filesystem fills. */
export async function localBuildSpace(base, phase = 'checkout') {
  await checkCacheVolume(base);
  const cacheFreeBytes = await available(base);
  const backing = process.env.OMNITRON_DEV_CACHE_BACKING;
  let backingFreeBytes;
  if (backing) {
    if (!path.isAbsolute(backing) || await fs.realpath(backing) !== backing || !(await fs.lstat(backing)).isDirectory())
      throw Error('OMNITRON_DEV_CACHE_BACKING must name a physical directory');
    await checkCacheVolume(backing);
    backingFreeBytes = await available(backing);
  }
  const freeBytes = Math.min(cacheFreeBytes, backingFreeBytes ?? cacheFreeBytes);
  const requiredBytes = reserveBytes + remainingMiB[phase] * MiB;
  return { cacheFreeBytes, ...(backing && { backing, backingFreeBytes }), freeBytes,
    reserveBytes, requiredBytes, sufficient: freeBytes >= requiredBytes };
}

export function requireBuildSpace(base, phase, space) {
  if (space.sufficient) return;
  const location = space.backingFreeBytes < space.cacheFreeBytes ? space.backing : base;
  throw Error('Insufficient space for local runtime ' + phase + ' on ' + location + ': ' +
    Math.floor(space.freeBytes / MiB) + ' MiB available, ' + space.requiredBytes / MiB +
    ' MiB required including ' + space.reserveBytes / MiB +
    ' MiB reserve. Inspect xec update local-cleanup --status with the same cache.');
}

/** Cancel only the producer. Keep its workspace lock until Xec has settled the command. */
export async function runBuildPhase(base, phase, signal, command) {
  signal.throwIfAborted();
  requireBuildSpace(base, phase, await localBuildSpace(base, phase));
  const pressure = new AbortController();
  const execution = AbortSignal.any([signal, pressure.signal]);
  let pending;
  const timer = setInterval(() => {
    if (pending || execution.aborted) return;
    pending = localBuildSpace(base, 'publish').then(space => requireBuildSpace(base, phase, space))
      .catch(error => pressure.abort(error))
      .finally(() => { pending = undefined; });
  }, 2000);
  try {
    execution.throwIfAborted();
    return await command(execution);
  } finally {
    clearInterval(timer);
    await pending;
    execution.throwIfAborted();
  }
}
