import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureEntry } from '../../apps/omnitron/bin/sdk-measure.js';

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
