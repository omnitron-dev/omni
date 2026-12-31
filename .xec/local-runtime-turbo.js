import fs from 'node:fs/promises';
import path from 'node:path';
import { localBuildSpace } from './local-runtime-space.js';

const day = 24 * 60 * 60 * 1000;
// Eviction can free blocks on the cache filesystem only. Never count a
// larger operator reserve twice, or chase pressure on a separate device.
const needsEviction = space => !space.limitedBy && space.cacheFreeBytes < space.requiredBytes + 1024 ** 3;
const identity = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
const owned = info => (!process.getuid || info.uid === BigInt(process.getuid())) && !(info.mode & 0o022n);
const inspect = file => fs.lstat(file, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

async function group(root, key, device, cutoff) {
  const files = [key + '.tar.zst', key + '-meta.json', key + '-manifest.json'].map(file => path.join(root, file));
  const stats = await Promise.all(files.map(inspect));
  if (stats.some(info => !info?.isFile() || info.dev !== device || !owned(info) || info.nlink !== 1n ||
      info.mtimeMs > cutoff || info.size <= 0n)) return;
  if (stats[1].size > 4096n || stats[2].size > 8n * 1024n ** 2n) return;
  return { files, stamp: stats.map(identity).join(','), modified: Number(stats[0].mtimeMs) };
}

async function matches(entry, key, revision) {
  const [archive, meta, manifest] = entry.files;
  const read = async file => JSON.parse(await fs.readFile(file, 'utf8')) ?? {};
  try {
    const { hash, duration, sha, dirty_hash: dirty } = await read(meta);
    if (hash !== key || !Number.isSafeInteger(duration) || duration < 0 || dirty !== null ||
        typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || sha === revision) return false;
    const { version, files } = await read(manifest);
    if (version !== 1 || !files || typeof files !== 'object' || Array.isArray(files)) return false;
    const handle = await fs.open(archive, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
      return bytesRead === 4 && buffer.readUInt32LE() === 0xfd2fb528;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'EACCES', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}

// Called under .runtime-build.lock before starting any producer. Limit the
// sweep to this builder's default cache. A cache miss only requires rebuilding.
export async function reclaimTurboSpace(base, revision, signal, progress) {
  if (process.env.TURBO_CACHE_DIR) return;
  if (!needsEviction(await localBuildSpace(base))) return;
  const root = path.join(base, 'turbo');
  const directory = await inspect(root);
  if (!directory?.isDirectory() || !owned(directory) || await fs.realpath(root) !== root ||
      (await inspect(base)).dev !== directory.dev) return;
  const cutoff = BigInt(Date.now() - day);
  const candidate = key => group(root, key, directory.dev, cutoff);
  const entries = [];
  for (const file of await fs.readdir(root)) {
    signal.throwIfAborted();
    const key = /^([0-9a-f]{16})\.tar\.zst$/.exec(file)?.[1];
    if (!key) continue;
    const entry = await candidate(key);
    if (entry) entries.push({ key, ...entry });
  }
  let removed = 0;
  for (const entry of entries.sort((a, b) => a.modified - b.modified)) {
    signal.throwIfAborted();
    if (!await matches(entry, entry.key, revision)) continue;
    const now = await inspect(root);
    if (!now?.isDirectory() || now.dev !== directory.dev || now.ino !== directory.ino || !owned(now)) break;
    if ((await candidate(entry.key))?.stamp !== entry.stamp) continue;
    signal.throwIfAborted();
    // Remove the payload first. An interrupted eviction cannot produce a hit.
    for (const file of entry.files) await fs.unlink(file);
    removed++;
    if (!needsEviction(await localBuildSpace(base))) break;
  }
  if (removed) progress('Reclaimed ' + removed + ' old Turbo cache entries in ' + root);
}
