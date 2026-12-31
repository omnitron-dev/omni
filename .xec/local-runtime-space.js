import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { $ } from '@xec-sh/ops';
import { releaseCommand } from '@xec-sh/ops/release';
import { runtimeReserveBytes } from '../apps/omnitron/src/shared/runtime-space.ts';

const MiB = 1024 ** 2;
// Remaining scratch budget, not a claim on blocks. Other users can write
// between samples. Never count a reclaimed checkout until statfs confirms it.
const remainingMiB = { checkout: 2048, install: 1792, build: 1024, seal: 512, publish: 0 };
const builds = new AsyncLocalStorage();

function operatorReserve() {
  const value = process.env.OMNITRON_DEV_CACHE_RESERVE_MIB;
  if (value === undefined) return 0;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger((Number(value) + remainingMiB.checkout) * MiB))
    throw Error('OMNITRON_DEV_CACHE_RESERVE_MIB must be a positive integer in MiB');
  return Number(value) * MiB;
}

/** Never create a replacement cache on the root disk after an external volume disappears. */
export async function checkCacheVolume(directory) {
  if (process.platform !== 'darwin' || !directory.startsWith('/Volumes/')) return;
  const mount = path.join('/Volumes', directory.split('/')[2]);
  const volume = await fs.lstat(mount).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!volume?.isDirectory() || volume.dev === (await fs.stat('/Volumes')).dev)
    throw Error('Local runtime volume is not mounted at ' + mount);
  return { mount, dev: volume.dev };
}

async function available(directory, minimum) {
  const { bavail, blocks, bsize } = await fs.statfs(directory, { bigint: true });
  const freeBytes = Number(bavail * bsize);
  if (bsize <= 0n || blocks <= 0n || bavail < 0n || bavail > blocks || !Number.isSafeInteger(freeBytes))
    throw Error('Cannot determine available space on ' + directory);
  const capacity = blocks * bsize;
  const reserveBytes = Math.max(minimum, runtimeReserveBytes(Number(capacity)));
  const capacityBytes = capacity > Number.MAX_SAFE_INTEGER ? String(capacity) : Number(capacity);
  return { directory, capacityBytes, freeBytes, reserveBytes };
}

// The image path is not derivable from the volume name. Read the live map
// once per build, keeping the plist in memory and out of diagnostic output.
async function imageBacking(mount) {
  const plist = await releaseCommand('/', '/usr/bin/hdiutil', ['info', '-plist'], { timeoutMs: 10_000 });
  const result = await $.execute({ adapter: 'local', shell: false, command: '/usr/bin/plutil',
    args: ['-convert', 'json', '-o', '-', '-'], stdin: Buffer.from(plist), timeout: 10_000, throwOnNonZeroExit: true });
  const { images } = JSON.parse(result.stdout);
  if (!Array.isArray(images)) throw Error('Cannot identify local disk images');
  const matches = images.filter(image => image['system-entities'].some(entity => entity['mount-point'] === mount));
  if (!matches.length) return;
  const file = matches[0]['image-path'];
  if (matches.length !== 1 || !file || !path.isAbsolute(file))
    throw Error('Cannot identify the backing image of ' + mount);
  return path.dirname(await fs.realpath(file));
}

// Bind both the mount roots and the actual cache and backing directories.
// A nested image can detach while its enclosing /Volumes entry still exists.
function buildVolumes(base) {
  const configured = process.env.OMNITRON_DEV_CACHE_BACKING;
  const minimum = operatorReserve();
  let devices, failure, detection;
  async function inspect() {
    const volume = await checkCacheVolume(base);
    const cache = await fs.lstat(base);
    if (!cache.isDirectory()) throw Error('Invalid local runtime cache directory: ' + base);
    const detected = volume && await (detection ??= imageBacking(volume.mount));
    const backing = configured || detected;
    let physical, info;
    if (backing) {
      physical = await checkCacheVolume(backing);
      info = path.isAbsolute(backing) && await fs.realpath(backing) === backing && await fs.lstat(backing);
      if (!info || !info.isDirectory())
        throw Error('OMNITRON_DEV_CACHE_BACKING must name a physical directory');
      if (detected && backing !== detected && (await fs.stat(detected)).dev !== info.dev)
        throw Error('OMNITRON_DEV_CACHE_BACKING does not match the mounted disk image device');
    }
    const current = { cache: cache.dev, intermediate: volume?.dev, backing: info?.dev, backingMount: physical?.dev };
    if (devices && Object.keys(current).some(role => current[role] !== devices[role]))
      throw Error('Local runtime cache or backing device changed during preparation');
    devices ??= current;
    const intermediate = volume && volume.dev !== info?.dev && volume.dev !== cache.dev ? volume.mount : undefined;
    return { devices, intermediate, backing };
  }
  // A recoverable dependency probe may catch an error. A lost mount must
  // still prevent subsequent commands and receipt writes in this build.
  async function verify() {
    if (failure) throw failure;
    try { return await inspect(); }
    catch (error) { failure = error; throw error; }
  }
  return { base, minimum, verify };
}

/** Keep the same device identities across phases, including cleanup retries. */
export async function withBuildVolumes(base, produce) {
  const volumes = buildVolumes(base);
  await volumes.verify();
  return builds.run(volumes, produce, volumes.verify);
}

function currentVolumes(base) {
  const active = builds.getStore();
  return active?.base === base ? active : buildVolumes(base);
}

export async function localBuildSpace(base, phase = 'checkout') {
  return measure(currentVolumes(base), phase, true);
}

const headroom = volume => volume.freeBytes - volume.reserveBytes;

// Multiple paths can sample the same device at slightly different times.
// Keep the stricter reading and all its roles, without adding any capacities.
function describe(devices, readings) {
  const filesystems = new Map();
  for (const [role, reading] of Object.entries(readings)) {
    if (!reading) continue;
    const dev = String(devices[role]);
    const prior = filesystems.get(dev);
    const { capacityBytes, freeBytes, reserveBytes } =
      prior && headroom(prior) <= headroom(reading) ? prior : reading;
    filesystems.set(dev, { dev, roles: [...(prior?.roles ?? []), role], capacityBytes, freeBytes, reserveBytes });
  }
  return { observedAt: new Date().toISOString(), filesystems: [...filesystems.values()] };
}

/** A sparse image can run out of backing space before its own filesystem fills. */
async function measure({ base, minimum, verify }, phase, report = false) {
  const { devices, intermediate, backing } = await verify();
  const cache = await available(base, minimum);
  const physical = backing && await available(backing, minimum);
  const parent = intermediate && await available(intermediate, minimum);
  await verify();
  // Every volume must fit the same remaining work. Compare usable headroom,
  // since an image and its host may have very different capacities.
  let limit = cache;
  for (const other of [physical, parent]) {
    if (other && headroom(other) < headroom(limit)) limit = other;
  }
  const { freeBytes, reserveBytes } = limit;
  const requiredBytes = reserveBytes + remainingMiB[phase] * MiB;
  return { cacheFreeBytes: cache.freeBytes, ...(backing && { backing, backingFreeBytes: physical.freeBytes }),
    ...(intermediate && { intermediate, intermediateFreeBytes: parent.freeBytes }),
    ...(limit !== cache && { limitedBy: limit.directory }),
    ...(report && describe(devices, { cache, intermediate: parent, backing: physical })),
    freeBytes, reserveBytes, requiredBytes, sufficient: freeBytes >= requiredBytes };
}

export function requireBuildSpace(base, phase, space) {
  if (space.sufficient) return;
  const location = space.limitedBy ?? base;
  const hint = location === space.intermediate
    ? 'Check free space on the intermediate volume containing the nested cache mount.'
    : 'Inspect xec update local-cleanup --status with the same cache.';
  throw Error('Insufficient space for local runtime ' + phase + ' on ' + location + ': ' +
    Math.floor(space.freeBytes / MiB) + ' MiB available, ' + space.requiredBytes / MiB +
    ' MiB required including ' + space.reserveBytes / MiB + ' MiB reserve. ' + hint);
}

/** Cancel only the producer. Keep its workspace lock until Xec has settled the command. */
export async function runBuildPhase(base, phase, signal, command) {
  signal.throwIfAborted();
  const volumes = currentVolumes(base);
  requireBuildSpace(base, phase, await measure(volumes, phase));
  const pressure = new AbortController();
  const execution = AbortSignal.any([signal, pressure.signal]);
  let pending;
  const timer = setInterval(() => {
    if (pending || execution.aborted) return;
    pending = measure(volumes, 'publish').then(space => requireBuildSpace(base, phase, space))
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
    await volumes.verify();
  }
}
