// The dependency tree can live on a different device from the recovery
// cache. Keep the canonical tree receipt, but store its files in order
// in two sequential streams. No package code or external tools.
import fs, { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { measureEntry, synchronous } from './sdk-measure.js';

const block = 1024 * 1024;
const stats = { bigint: true };
const invalid = () => { throw Error('Retained SDK before-image changed'); };

function write(fd, data) {
  for (let offset = 0; offset < data.length;) {
    const n = fs.writeSync(fd, data, offset, data.length - offset);
    if (!n) throw Error('Short SDK image write');
    offset += n;
  }
}

// The measurement reader reuses its buffer immediately. Copy into a bounded
// batch and hash exactly the bytes being persisted, including short reads.
function writer(fd, paged) {
  const pages = [];
  const buffer = Buffer.allocUnsafe(block);
  const digest = createHash('sha256');
  let used = 0, bytes = 0;
  const flush = () => {
    if (!used) return;
    const part = buffer.subarray(0, used);
    if (paged) pages.push(createHash('sha256').update(part).digest('hex'));
    digest.update(part);
    write(fd, part);
    bytes += used;
    used = 0;
  };
  return {
    push(data) {
      for (let offset = 0; offset < data.length;) {
        const n = data.copy(buffer, used, offset);
        offset += n;
        used += n;
        if (used === block) flush();
      }
    },
    finish() {
      flush();
      fs.fsyncSync(fd);
      return { bytes, sha256: digest.digest('hex'), ...(paged && { pages }) };
    },
  };
}

async function pack({ file, destination, expected, report }, signal) {
  const initial = fs.lstatSync(file, stats);
  if (!initial.isDirectory()) invalid();
  fs.mkdirSync(destination, { mode: 0o700 });
  const descriptors = [];
  function create(name) {
    const fd = fs.openSync(path.join(destination, name), 'wx', 0o600);
    descriptors.push(fd);
    return writer(fd, name === 'index');
  }
  try {
    const index = create('index'), data = create('data');
    let files = 0, links = 0, entries = 0, bytes = 0;
    let nextReport = performance.now() + 2000;
    const measured = await measureEntry(file, initial, signal, {
      ...synchronous,
      open(name, flags) {
        const source = synchronous.open(name, flags);
        return { ...source, read(buffer, offset, length, position) {
          const result = source.read(buffer, offset, length, position);
          data.push(buffer.subarray(offset, offset + result.bytesRead));
          return result;
        } };
      },
      onRow(row, info) {
        if (!info) invalid();
        files += Number(row[1] === 'file');
        links += Number(row[1] === 'link');
        entries++;
        if (row[1] === 'file') bytes += row[3];
        if (report && performance.now() >= nextReport) {
          parentPort.postMessage({ progress: { files, links, bytes } });
          nextReport = performance.now() + 2000;
        }
        const line = Buffer.from(JSON.stringify([row, Number(info.atimeMs), Number(info.mtimeMs)]) + '\n');
        if (line.length > block) invalid();
        index.push(line);
      },
    });
    const content = data.finish();
    if (measured.digest !== expected.digest || measured.bytes !== expected.bytes ||
        content.bytes !== expected.bytes || measured.absent) throw Error('SDK tree changed while retaining: ' + file);
    return { format: 1, entries, files, links, data: content, index: index.finish() };
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
  }
}

const identity = info => [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String);

export function imageIdentity(file) {
  return [file, path.join(file, 'index'), path.join(file, 'data')].map(name => identity(fs.lstatSync(name, stats)));
}

function openInput(directory, name, receipt) {
  const file = path.join(directory, name);
  const before = fs.lstatSync(file, stats);
  if (!before.isFile() || before.size !== BigInt(receipt.bytes) || before.nlink !== 1n ||
      (before.mode & 0o077n) !== 0n) invalid();
  const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const check = actual => {
    if (['dev', 'ino', 'size', 'mode', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== actual[key])) invalid();
  };
  try { check(fs.fstatSync(fd, stats)); }
  catch (error) { fs.closeSync(fd); throw error; }
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(block);
  let remaining = receipt.bytes;
  return {
    identity: identity(before),
    close: () => fs.closeSync(fd),
    read(max = block) {
      const length = Math.min(max, block, remaining);
      let n = 0;
      while (n < length) {
        const bytes = fs.readSync(fd, buffer, n, length - n, null);
        if (!bytes) invalid();
        n += bytes;
      }
      remaining -= n;
      const part = buffer.subarray(0, n);
      hash.update(part);
      return part;
    },
    finish() {
      if (remaining || hash.digest('hex') !== receipt.sha256) invalid();
      check(fs.fstatSync(fd, stats));
      check(fs.lstatSync(file, stats));
    },
  };
}

// Only whole authenticated pages may feed the parser. Carry the final
// partial line as bytes so even a multibyte filename may span pages.
function* rows(index, receipt, signal) {
  const line = Buffer.allocUnsafe(block);
  let tail = 0, page = 0;
  for (let left = receipt.bytes; left > 0;) {
    signal.throwIfAborted();
    const bytes = index.read(Math.min(left, block));
    if (createHash('sha256').update(bytes).digest('hex') !== receipt.pages[page++]) invalid();
    left -= bytes.length;
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(10, offset);
      const stop = end < 0 ? bytes.length : end;
      if (tail + stop - offset > block) invalid();
      if (tail || end < 0) tail += bytes.copy(line, tail, offset, stop);
      if (end < 0) break;
      yield JSON.parse(tail ? line.toString('utf8', 0, tail) : bytes.toString('utf8', offset, end));
      tail = 0;
      offset = end + 1;
    }
  }
  if (tail || !page || page !== receipt.pages.length) invalid();
}

// Only enter freshly created directories, never links. Restore directory
// modes after their children.
function restore(index, data, destination, signal) {
  const parents = [];
  const leave = () => {
    const { target, mode, atime, mtime } = parents.pop();
    fs.chmodSync(target, mode);
    fs.utimesSync(target, atime, mtime);
  };
  let first = true;
  for (const [[relative, kind, mode, size, digest], at, mt] of index) {
    signal.throwIfAborted();
    const atime = new Date(at), mtime = new Date(mt);
    if (first) {
      first = false;
      if (relative !== '' || kind !== 'directory') invalid();
    } else {
      if (relative.split(path.sep).some(name => !name || name === '.' || name === '..')) invalid();
      const parent = path.dirname(path.join(destination, relative));
      while (parents.length && parents.at(-1).target !== parent) leave();
      if (!parents.length) invalid();
    }
    const target = path.join(destination, relative);
    if (kind === 'directory') {
      fs.mkdirSync(target, { mode: 0o700 });
      parents.push({ target, mode, atime, mtime });
    } else if (kind === 'link') {
      fs.symlinkSync(mode, target);
      fs.lutimesSync(target, atime, mtime);
    } else {
      if (kind !== 'file' || !Number.isSafeInteger(size) || size < 0) invalid();
      const fd = fs.openSync(target, 'wx', 0o600);
      try {
        const hash = createHash('sha256');
        for (let left = size; left;) {
          signal.throwIfAborted();
          const bytes = data.read(left);
          if (!bytes.length) invalid();
          hash.update(bytes);
          write(fd, bytes);
          left -= bytes.length;
        }
        if (hash.digest('hex') !== digest) invalid();
        fs.fchmodSync(fd, mode);
        fs.futimesSync(fd, atime, mtime);
      } finally { fs.closeSync(fd); }
    }
  }
  while (parents.length) leave();
}

function consume({ file, destination, image, expected }, signal) {
  const dir = fs.lstatSync(file, stats);
  if (image.format !== 1 || !dir.isDirectory() || (dir.mode & 0o077n) ||
      fs.realpathSync(file) !== file || fs.readdirSync(file).length !== 2 ||
      image.data.bytes !== expected.bytes) invalid();
  const index = openInput(file, 'index', image.index);
  try {
    const data = openInput(file, 'data', image.data);
    try {
      if (destination) restore(rows(index, image.index, signal), data, destination, signal);
      else {
        while (index.read().length) signal.throwIfAborted();
        while (data.read().length) signal.throwIfAborted();
      }
      data.finish();
      index.finish();
      const stamp = [identity(dir), index.identity, data.identity];
      if (JSON.stringify(imageIdentity(file)) !== JSON.stringify(stamp)) invalid();
      return stamp;
    } finally { data.close(); }
  } finally { index.close(); }
}

if (!isMainThread && workerData?.kind === 'sdk-image') {
  const signal = { throwIfAborted() {
    if (Atomics.load(workerData.shared, 0)) throw Error('SDK image operation cancelled');
  } };
  signal.throwIfAborted();
  parentPort.postMessage(workerData.image ? consume(workerData, signal) : await pack(workerData, signal));
}
