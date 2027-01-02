import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { measureEntry, synchronous } from '../../apps/omnitron/bin/sdk-measure.js';

const digest = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, sizes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'measure-sdk-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stat = await fs.lstat(root, { bigint: true });
  const rows = [['', 'directory', Number(stat.mode) & 0o7777]];
  for (const [i, size] of sizes.entries()) {
    const bytes = Buffer.alloc(size, 10 + i);
    const name = String(i).padStart(3, '0');
    const file = path.join(root, name);
    await fs.writeFile(file, bytes);
    rows.push([name, 'file', (await fs.stat(file)).mode & 0o7777, size, digest(bytes)]);
  }
  const start = await fs.lstat(root, { bigint: true });
  const expected = { digest: digest(JSON.stringify(rows)), bytes: sizes.reduce((a, b) => a + b), absent: false };
  return { root, start, expected };
}

test('a wide package store preserves ordered rows, byte counts and cancellation across readers', async t => {
  const { root } = await fixture(t, [1025]);
  const store = path.join(root, '.pnpm');
  await fs.mkdir(store);
  // The ninth sibling is in a helper's run. Its contents span multiple
  // messages, including a row with non-ASCII characters and quoted text.
  const original = path.join(root, '000');
  for (let i = 0; i < 515; i++) {
    const name = path.join(store, String(i).padStart(3, '0'));
    if (i !== 8) await fs.link(original, name);
    else {
      await fs.mkdir(name);
      await fs.symlink('../missing', path.join(name, 'unresolved'));
      for (let j = 0; j < 512; j++) await fs.link(original, path.join(name, 'a'.repeat(176) + 'é"' + j));
    }
  }
  const payload = path.join(store, '008', 'independent');
  await fs.writeFile(payload, 'first');
  const before = await fs.lstat(root, { bigint: true });
  const rows = [];
  const expected = await measureEntry(root, before, undefined, {
    ...synchronous, onRow(row, info) {
      assert.equal(typeof info.mtimeNs, 'bigint');
      rows.push(row);
    },
  });
  assert.equal(rows.length, 1032);
  assert.equal(expected.digest, digest(JSON.stringify(rows)));
  assert.equal(expected.bytes, 1027 * 1025 + 5);
  const extraReaders = new Int32Array(new SharedArrayBuffer(4));
  extraReaders[0] = 2;
  const measure = async cancel => {
    const shared = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('../../apps/omnitron/bin/sdk-measure.js', import.meta.url), {
      workerData: { kind: 'sdk-measure', file: root, before, shared, extraReaders }, execArgv: [],
    });
    let result, failure, borrowed = false;
    const poll = setInterval(() => {
      if (Atomics.load(extraReaders, 0) !== 0) return;
      borrowed = true;
      if (cancel) Atomics.store(shared, 0, 1);
    }, 1);
    const code = await new Promise(resolve => {
      worker.once('message', value => { result = value; });
      worker.once('error', error => { failure = error; });
      worker.once('exit', resolve);
    });
    clearInterval(poll);
    assert.ok(borrowed);
    assert.equal(Atomics.load(extraReaders, 0), 2);
    if (failure) throw failure;
    assert.equal(code, 0);
    return result;
  };
  await assert.rejects(measure(true), /measurement cancelled/);
  assert.deepEqual(await measure(false), expected);
  const info = await fs.stat(payload);
  await fs.writeFile(payload, 'other');
  await fs.utimes(payload, info.atime, info.mtime);
  const changed = await measure(false);
  assert.equal(changed.bytes, expected.bytes);
  assert.notEqual(changed.digest, expected.digest);
  assert.deepEqual(changed, await measureEntry(root, before, undefined, synchronous));
});

test('a busy store pipelines newly available helpers in order, but does not start any for the short tail', async t => {
  const { root } = await fixture(t, [19]);
  for (let i = 1; i < 512; i++) await fs.link(path.join(root, '000'), path.join(root, String(i).padStart(3, '0')));
  const before = await fs.lstat(root, { bigint: true });
  const expected = await measureEntry(root, before, undefined, synchronous);
  for (const [releaseAfter, cancel] of [[8, false], [8, true], [504, false]]) {
    const extraReaders = new Int32Array(new SharedArrayBuffer(4));
    const shared = new Int32Array(new SharedArrayBuffer(4));
    const opened = new Int32Array(new SharedArrayBuffer(4));
    const pipeline = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./sdk-measure-contention.fixture.js', import.meta.url), {
      workerData: { kind: 'sdk-measure', file: root, before, shared, extraReaders, opened, releaseAfter, pipeline, cancel }, execArgv: [],
    });
    let result;
    const completed = new Promise((resolve, reject) => {
      worker.once('message', value => { result = value; });
      worker.once('error', reject);
      worker.once('exit', code => code ? reject(Error('Measurement failed')) : resolve());
    });
    if (cancel) {
      await assert.rejects(completed, /measurement cancelled/);
      assert.equal(result, undefined);
    } else {
      await completed;
      assert.deepEqual(result, expected);
    }
    assert.equal(Atomics.load(extraReaders, 0), 2);
    assert.equal(Atomics.load(pipeline, 0), releaseAfter === 8 ? 1 : 0);
    if (!cancel) assert.equal(Atomics.load(opened, 0), releaseAfter === 8 ? 8 + (512 - 8) / 3 : 512);
  }
});

test('a listed child cannot become an absent row in the SDK image', async t => {
  const { root, start } = await fixture(t, [1]);
  const rows = [];
  await assert.rejects(measureEntry(root, start, undefined, {
    ...synchronous, readdir: () => ['000', 'missing'], onRow: row => rows.push(row),
  }), { code: 'ENOENT' });
  assert.deepEqual(rows.map(row => row[1]), ['directory', 'file']);
});

test('an SDK walk reuses one bounded buffer without hashing tails or sharing it with another walk', async t => {
  const { root, start, expected } = await fixture(t, [1024 * 1024 + 7, 0, 3, 7, 91, 4097]);
  const measure = async () => {
    const buffers = new Set();
    const io = { ...fs, async open(...args) {
      const fd = await fs.open(...args);
      const read = fd.read.bind(fd);
      fd.read = (buffer, ...rest) => {
        buffers.add(buffer);
        return read(buffer, ...rest);
      };
      return fd;
    } };
    assert.deepEqual(await measureEntry(root, start, undefined, io), expected);
    assert.equal(buffers.size, 1);
    return [...buffers][0];
  };
  const [a, b] = await Promise.all([measure(), measure()]);
  assert.notEqual(a, b);
  assert.ok(a.length <= 1024 * 1024);
});

test('an SDK walk grows its buffer geometrically from an empty file and accounts for short reads', async t => {
  const sizes = [0, 1, 3, 511, 4096, 4097, 4098, 8192, 8193, 8194];
  const { root, start, expected } = await fixture(t, sizes);
  const buffers = new Set();
  let reads = 0;
  const io = { ...fs, async open(...args) {
    const fd = await fs.open(...args);
    const read = fd.read.bind(fd);
    fd.read = (buffer, offset, length, position) => {
      reads++;
      buffers.add(buffer);
      return read(buffer, offset, Math.min(length, 997), position);
    };
    return fd;
  } };
  assert.deepEqual(await measureEntry(root, start, undefined, io), expected);
  assert.ok(reads > sizes.length);
  assert.deepEqual(Array.from(buffers, buffer => buffer.length), [4096, 8192, 16384]);
});

for (const fault of ['early EOF', 'cancellation']) {
  test('an SDK file closes before reporting ' + fault + ' after a partial read', async t => {
    const { root } = await fixture(t, [7]);
    const file = path.join(root, '000');
    const stat = await fs.lstat(file, { bigint: true });
    const controller = new AbortController();
    const reason = Error('stop SDK read');
    let reads = 0, closed = 0;
    const io = { ...fs, async open(...args) {
      const fd = await fs.open(...args);
      const read = fd.read.bind(fd), close = fd.close.bind(fd);
      fd.read = async (buffer, offset, length, position) => {
        assert.equal(buffer.length, 7);
        if (++reads === 2) return { bytesRead: 0 };
        const part = await read(buffer, offset, Math.min(length, 2), position);
        if (fault === 'cancellation') controller.abort(reason);
        return part;
      };
      fd.close = async () => { await close(); closed++; };
      return fd;
    } };
    await assert.rejects(measureEntry(file, stat, controller.signal, io),
      fault === 'cancellation' ? error => error === reason : /SDK file changed while measuring/);
    assert.equal(closed, 1);
    assert.equal(reads, fault === 'cancellation' ? 1 : 2);
  });
}
