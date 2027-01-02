// Shared receipt format for asynchronous single files and synchronous tree
// workers. Only the I/O implementation changes between the two paths.
import fs, { constants, promises } from 'node:fs';
import { createHash } from 'node:crypto';
import { on, once } from 'node:events';
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const stats = { bigint: true };
const fields = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'];
const unchanged = (before, after) => fields.every(key => before[key] === after[key]);
export const synchronous = {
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

export async function measureEntry(file, initial, signal, io = promises, inventory = undefined) {
  // Stream exactly the original JSON.stringify(rows) in sorted depth-first
  // order without retaining a row and a digest for every file in the tree.
  const tree = createHash('sha256').update('[');
  let separator = '', bytes = 0;
  const append = (text, size, count = 1) => {
    // Allow for two decimal timestamps, separators and a newline per row.
    if (inventory) inventory.indexBytes += Buffer.byteLength(text) + count * 48;
    tree.update(separator + text);
    separator = ',';
    bytes += size;
  };
  // Custom adapters (including archive writers) must observe every read and
  // row in strict order, from one walker. Only pure tree measurements split.
  const parallel = io === synchronous && !isMainThread && workerData?.kind === 'sdk-measure'
    ? (dir, relative, names, child) => splitDirectory(dir, relative, names, child, append, signal)
    : undefined;
  const { visit } = walker(io, signal, (row, before) => {
    if (before) io.onRow?.(row, before);
    append(JSON.stringify(row), row[1] === 'file' ? row[3] : 0);
  }, parallel);
  await visit(file, '', initial);
  signal?.throwIfAborted();
  return { digest: tree.update(']').digest('hex'), bytes, absent: !initial };
}

// Each sequential walker owns one reusable buffer. Child workers use the
// same checks and stream original rows, never a digest of digests.
function walker(io, signal, append, parallel = undefined) {
  let buffer;
  async function child(current, relative, name) {
    signal?.throwIfAborted();
    const file = path.join(current, name);
    // Only a declared root may be absent. An entry that just appeared in
    // readdir must have a matching row, including for an archive writer.
    await visit(file, path.join(relative, name), await io.lstat(file, stats));
  }
  async function visit(current, relative, before) {
    signal?.throwIfAborted();
    if (!before) { await append([relative, 'absent']); return; }
    const mode = Number(before.mode) & 0o7777;
    if (before.isSymbolicLink()) {
      await append([relative, 'link', await io.readlink(current)], before);
      if (!unchanged(before, await io.lstat(current, stats))) throw Error('SDK link changed while measuring: ' + current);
    }
    else if (before.isDirectory()) {
      await append([relative, 'directory', mode], before);
      const names = (await io.readdir(current)).sort();
      // Split the package store itself, not the symlinks around it. Pay
      // thread startup at most once per broad tree.
      let split = false;
      if (parallel && names.length >= 512 && !names.includes('.pnpm')) {
        const dispatch = parallel;
        parallel = undefined;
        split = await dispatch(current, relative, names, child);
      }
      if (!split) for (const name of names) await child(current, relative, name);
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
        await append([relative, 'file', mode, size, digest.digest('hex')], before);
      } finally { await fd.close(); }
    } else throw Error('Unsupported SDK transition entry: ' + current);
  }
  return { visit, child };
}

// Interleave short runs of siblings. One bounded page per helper may wait
// behind an earlier sibling. The parent hashes those pages in original order.
async function splitDirectory(dir, relative, names, child, append, signal) {
  const { shared, extraReaders } = workerData;
  if (!extraReaders) return false;
  let count = 0;
  const readers = [];
  try {
    const run = 8;
    for (let start = 0; start < names.length; start += run * (1 + count)) {
      signal.throwIfAborted();
      // A shorter project can return both helpers while this walk is still
      // in progress. Borrow only at a run boundary, never for the short tail.
      if (!count && names.length - start >= 128) {
        count = Atomics.exchange(extraReaders, 0, 0);
        for (let i = 0; i < count; i++) {
          const worker = new Worker(new URL(import.meta.url), {
            workerData: { kind: 'sdk-measure-run', dir, relative, shared }, execArgv: [],
          });
          readers.push({ worker, pages: on(worker, 'message', { close: ['exit'] }) });
          const offset = start + run * (i + 1);
          worker.postMessage(names.slice(offset, offset + run));
        }
      }
      for (const name of names.slice(start, start + run)) await child(dir, relative, name);
      for (let i = 0; i < count; i++) {
        const offset = start + run * (i + 1);
        if (offset >= names.length) break;
        const { worker, pages } = readers[i];
        for (;;) {
          const next = await pages.next();
          signal.throwIfAborted();
          if (next.done) throw Error('SDK reader exited before completing its run');
          const [page] = next.value;
          if (page.text) append(page.text, page.bytes, page.count);
          if (page.done) {
            // Start this reader's next run without waiting for its slower
            // neighbour. Each reader can still buffer only one ordered page.
            const following = offset + run * (1 + count);
            if (following < names.length) worker.postMessage(names.slice(following, following + run));
            break;
          }
          worker.postMessage(null);
        }
      }
    }
    return true;
  } finally {
    // Even on corruption or cancellation, no child can outlive the caller's
    // lock or keep a descriptor open on files that are about to be removed.
    await Promise.all(readers.map(({ worker }) => worker.terminate()));
    Atomics.add(extraReaders, 0, count);
  }
}

const cancellation = shared => ({
  throwIfAborted() { if (Atomics.load(shared, 0)) throw Error('SDK measurement cancelled'); },
});

if (!isMainThread && workerData?.kind === 'sdk-measure-run') {
  const { dir, relative, shared } = workerData;
  let text = '', bytes = 0, count = 0;
  const send = done => {
    parentPort.postMessage({ done, text, bytes, count });
    count = 0;
    text = '';
    bytes = 0;
  };
  const { child } = walker(synchronous, cancellation(shared), async row => {
    text += (text ? ',' : '') + JSON.stringify(row);
    count++;
    if (row[1] === 'file') bytes += row[3];
    if (text.length >= 128 * 1024) {
      send(false);
      await once(parentPort, 'message');
    }
  });
  for (;;) {
    const [names] = await once(parentPort, 'message');
    for (const name of names) await child(dir, relative, name);
    send(true);
  }
}

if (!isMainThread && workerData?.kind === 'sdk-measure') {
  const { file, shared, before } = workerData;
  const signal = cancellation(shared);
  signal.throwIfAborted();
  const initial = fs.lstatSync(file, stats);
  if (!initial.isDirectory() || !unchanged(before, initial))
    throw Error('SDK directory changed before measurement: ' + file);
  const inventory = workerData.inventory;
  const result = await measureEntry(file, initial, signal, synchronous, inventory);
  parentPort.postMessage(inventory ? { result, indexBytes: inventory.indexBytes } : result);
}
