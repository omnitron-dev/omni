import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeActionsZip, maxZip } from './native-zip.js';

const MiB = 1024 ** 2;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const stat = (file) => lstat(file, { bigint: true });
const privateDirectory = (st) => st.isDirectory() && st.uid === BigInt(process.getuid()) && (st.mode & 0o7777n) === 0o700n;

/** The transport has verified GitHub's SHA-256. The caller owns the fresh
 * staging directory and the exact, independently planned npm inventory. */
export async function extractPreparationZip(buffer, directory, files, signal) {
  signal?.throwIfAborted();
  if (!Array.isArray(files) || !files.length || files.length > 128) throw Error('Invalid preparation inventory');
  const limits = new Map();
  const folded = new Set();
  for (const file of files) {
    // Scoped names are encodeURIComponent basenames. Never URL-decode them.
    if (typeof file !== 'string' || file.length > 255 || !/^[A-Za-z0-9_%~-][A-Za-z0-9_.%~-]*$/.test(file) ||
        file.endsWith('.') || folded.has(file.toLowerCase())) throw Error('Invalid or duplicate preparation basename');
    folded.add(file.toLowerCase());
    limits.set(file, file.endsWith('.tgz') ? maxZip : MiB);
  }
  const entries = decodeActionsZip(buffer, limits, maxZip + MiB, signal);
  // A stored entry aliases the caller's buffer. Freeze it before the first await.
  for (const [file, data] of entries) if (data.buffer === buffer.buffer) entries.set(file, Buffer.from(data));

  const origin = await stat(directory);
  const root = await realpath(directory);
  async function checkDirectory() {
    const current = await stat(root);
    if (!privateDirectory(origin) || !privateDirectory(current) || !same(origin, current) ||
        !same(origin, await stat(directory))) throw Error('Expected a private preparation directory');
  }
  await checkDirectory();
  if ((await readdir(root)).length) throw Error('Expected an empty preparation directory');
  const created = new Map();
  try {
    for (const [name, data] of entries) {
      await checkDirectory();
      signal?.throwIfAborted();
      const file = join(root, name);
      const handle = await open(file, 'wx', 0o600);
      try {
        created.set(file, await handle.stat({ bigint: true }));
        await checkDirectory();
        await handle.writeFile(data, { signal });
        const written = await handle.stat({ bigint: true });
        if (written.size !== BigInt(data.length)) throw Error('Incomplete preparation file');
        created.set(file, written);
      } finally {
        await handle.close();
      }
    }
    await checkDirectory();
    if ((await readdir(root)).length !== created.size) throw Error('Unexpected preparation staging entries');
    for (const [file, st] of created) {
      const current = await stat(file);
      if (!same(current, st) || !current.isFile() || current.nlink !== 1n || current.ctimeNs !== st.ctimeNs)
        throw Error('Preparation staging file changed');
    }
    signal?.throwIfAborted();
  } catch (error) {
    // Never remove a replacement, an unrelated entry or the caller's directory.
    for (const [file, st] of created) {
      await checkDirectory();
      const current = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (current && same(current, st)) await unlink(file);
    }
    throw error;
  }
}
