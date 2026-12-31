// Shared receipt format for asynchronous single files and synchronous tree
// workers. Only the I/O implementation changes between the two paths.
import fs, { constants, promises } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

const stats = { bigint: true };
const fields = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'];
const unchanged = (before, after) => fields.every(key => before[key] === after[key]);
const synchronous = {
  lstat: fs.lstatSync, readlink: fs.readlinkSync, readdir: fs.readdirSync,
  open(file, flags) {
    const fd = fs.openSync(file, flags);
    return {
      stat: options => fs.fstatSync(fd, options),
      read: (...args) => ({ bytesRead: fs.readSync(fd, ...args) }),
      close: () => fs.closeSync(fd),
    };
  },
};

export async function measureEntry(file, initial, signal, io = promises) {
  // Stream exactly the original JSON.stringify(rows) in sorted depth-first
  // order without retaining a row and a digest for every file in the tree.
  const tree = createHash('sha256').update('[');
  let separator = '', bytes = 0;
  // Traversal is sequential within one measurement, including in a worker.
  // Independent measurements must never read into each other's buffer.
  let buffer;
  const append = row => {
    tree.update(separator + JSON.stringify(row));
    separator = ',';
  };
  async function visit(current, relative, before) {
    signal?.throwIfAborted();
    if (!before) { append([relative, 'absent']); return; }
    const mode = Number(before.mode) & 0o7777;
    if (before.isSymbolicLink()) {
      append([relative, 'link', await io.readlink(current)]);
      if (!unchanged(before, await io.lstat(current, stats))) throw Error('SDK link changed while measuring: ' + current);
    }
    else if (before.isDirectory()) {
      append([relative, 'directory', mode]);
      for (const name of (await io.readdir(current)).sort()) {
        signal?.throwIfAborted();
        const child = path.join(current, name);
        let info;
        try { info = await io.lstat(child, stats); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await visit(child, path.join(relative, name), info);
      }
      if (!unchanged(before, await io.lstat(current, stats))) throw Error('SDK directory changed while measuring: ' + current);
    } else if (before.isFile()) {
      const fd = await io.open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!unchanged(before, await fd.stat(stats))) throw Error('SDK file changed while opening: ' + current);
        const digest = createHash('sha256');
        const size = Number(before.size);
        const capacity = Math.min(size, 1024 * 1024);
        if (capacity > (buffer?.length ?? 0)) {
          // A sequence of larger files should require only logarithmic growth.
          const length = relative ? 2 ** Math.ceil(Math.log2(Math.max(4096, capacity))) : capacity;
          buffer = Buffer.allocUnsafe(length);
        }
        let length = 0;
        while (length < size) {
          signal?.throwIfAborted();
          const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - length), null);
          if (!bytesRead) break;
          digest.update(buffer.subarray(0, bytesRead));
          length += bytesRead;
        }
        if (BigInt(length) !== before.size || !unchanged(before, await fd.stat(stats)) ||
            !unchanged(before, await io.lstat(current, stats)))
          throw Error('SDK file changed while measuring: ' + current);
        append([relative, 'file', mode, size, digest.digest('hex')]);
        bytes += size;
      } finally { await fd.close(); }
    } else throw Error('Unsupported SDK transition entry: ' + current);
  }
  await visit(file, '', initial);
  signal?.throwIfAborted();
  return { digest: tree.update(']').digest('hex'), bytes, absent: !initial };
}

if (!isMainThread && workerData?.kind === 'sdk-measure') {
  const { file, shared, before } = workerData;
  const signal = { throwIfAborted() { if (Atomics.load(shared, 0)) throw Error('SDK measurement cancelled'); } };
  signal.throwIfAborted();
  const initial = fs.lstatSync(file, stats);
  if (!initial.isDirectory() || !unchanged(before, initial))
    throw Error('SDK directory changed before measurement: ' + file);
  parentPort.postMessage(await measureEntry(file, initial, signal, synchronous));
}
