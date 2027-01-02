import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import timers from 'node:timers/promises';
import { ExecutionEngine } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from './github-qualification.mjs';
import { decodeNativeZip } from './native-zip.js';
import { extractPreparationZip } from './preparation-zip.js';
import { receiveArtifactZip, receiveNative } from './native-transfer.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const block = 1024 ** 2;
const repo = 'example/platform';
const context = { commit: 'a'.repeat(40), previous: 'b'.repeat(40), node: '24.10.0' };
const evidence = { id: 42, attempt: 2, commit: context.commit, workflowCommit: context.commit };
const policy = { repository: repo, branch: 'main', qualification: { timeoutMs: 20_000 } };

// Write the ZIP independently of the decoder, with realistic streamed members.
// Accommodate both ordinary descriptors and the ZIP64 form produced by Actions.
function archive({
  members,
  utf8 = true,
  size = 1024,
  method = 8,
  stream = true,
  zip64 = false,
  signature = true,
  reverse = false,
  proof = {},
  name = 'runtime.tgz',
  trailing = false,
} = {}) {
  const raw = Buffer.alloc(size, 0xff);
  for (let at = 0; at < size; at += block) raw.writeUInt32LE(at, at);
  const body = gzipSync(raw, { level: 0 });
  const meta = Buffer.from(
    JSON.stringify(
      {
        schema: 1,
        commit: context.commit,
        previous: context.previous,
        runId: evidence.id,
        attempt: evidence.attempt,
        node: 'v' + context.node,
        runtime: 'c'.repeat(64),
        platform: 'linux',
        arch: 'x64',
        archive: sha(body),
        bytes: body.length,
        ...proof,
      },
      null,
      2
    ) + '\n'
  );
  const u16 = (x) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(x);
    return b;
  };
  const u32 = (x) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(x);
    return b;
  };
  const u64 = (x) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(x));
    return b;
  };
  const length = (x) => u32(zip64 ? 0xffffffff : x);
  const extra = (...values) =>
    zip64 ? Buffer.concat([u16(1), u16(values.length * 8), ...values.map(u64)]) : Buffer.alloc(0);
  const entries = members ? [...members] : [
    [name, body],
    ['NATIVE.json', meta],
  ];
  const local = [],
    central = [];
  let offset = 0;
  for (const [member, bytes] of reverse ? entries.reverse() : entries) {
    const filename = Buffer.from(member);
    const packed = method ? deflateRawSync(bytes) : bytes;
    const payload = trailing ? Buffer.concat([packed, Buffer.from([1])]) : packed;
    const crc = crc32(bytes);
    const shared = Buffer.concat([u16(zip64 ? 45 : 20), u16((utf8 ? 0x800 : 0) | (stream ? 8 : 0)), u16(method), u32(0x58210000)]);
    const fields = extra(bytes.length, payload.length);
    const extended = extra(bytes.length, payload.length, offset);
    const record = Buffer.concat([
      u32(0x04034b50),
      shared,
      u32(stream ? 0 : crc),
      length(stream ? 0 : payload.length),
      length(stream ? 0 : bytes.length),
      u16(filename.length),
      u16(fields.length),
      filename,
      fields,
      payload,
    ]);
    const word = zip64 ? u64 : u32;
    const descriptor = stream
      ? Buffer.concat([...(signature ? [u32(0x08074b50)] : []), u32(crc), word(payload.length), word(bytes.length)])
      : Buffer.alloc(0);
    local.push(record, descriptor);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(0x032d),
        shared,
        u32(crc),
        length(payload.length),
        length(bytes.length),
        u16(filename.length),
        u16(extended.length),
        u16(0),
        u16(0),
        u16(0),
        u32(0o100644 * 65536),
        length(offset),
        filename,
        extended,
      ])
    );
    offset += record.length + descriptor.length;
  }
  const directory = Buffer.concat(central.reverse());
  const end = zip64
    ? Buffer.concat([
        u32(0x06064b50),
        u64(44),
        u16(45),
        u16(45),
        u32(0),
        u32(0),
        u64(entries.length),
        u64(entries.length),
        u64(directory.length),
        u64(offset),
        u32(0x07064b50),
        u32(0),
        u64(offset + directory.length),
        u32(1),
      ])
    : Buffer.alloc(0);
  const count = u16(zip64 ? 0xffff : entries.length);
  const zip = Buffer.concat([
    ...local,
    directory,
    end,
    u32(0x06054b50),
    u32(0),
    count,
    count,
    length(directory.length),
    length(offset),
    u16(0),
  ]);
  return { body, meta, zip, offset };
}

async function zipStage(t) {
  const root = await mkdtemp(join(tmpdir(), 'npm-preparation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'stage');
  await mkdir(stage, { mode: 0o700 });
  return { root, stage };
}

const batch = ['release.json', 'producer.json', 'PREPARATION.json', 'NOTES.md',
  ...Array.from({ length: 35 }, (_, i) => encodeURIComponent('@example/package-' + i) + '.tgz')];
const members = batch.map((name, i) => [name, Buffer.from([i, 0, 255, 1])]);

for (const options of [{ method: 0, stream: false, utf8: false }, { method: 0, signature: false },
  { method: 8, reverse: true }, { method: 8, zip64: true }]) {
  test('preparation ZIP retains all 39 exact basenames and bytes ' + JSON.stringify(options), async (t) => {
    const { stage } = await zipStage(t);
    const { zip } = archive({ ...options, members });
    const saving = extractPreparationZip(zip, stage, [...batch].sort());
    zip.fill(0);
    await saving;
    assert.deepEqual((await readdir(stage)).sort(), [...batch].sort());
    for (const [name, data] of members) {
      const file = join(stage, name);
      assert.deepEqual(await readFile(file), data);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
    }
  });
}

test('preparation ZIP rejects aliases, path traversal, extra entries and corruption before writing', async (t) => {
  const { stage } = await zipStage(t);
  const reject = async (input, expected = batch) => {
    await assert.rejects(extractPreparationZip(input, stage, expected));
    assert.deepEqual(await readdir(stage), []);
  };
  for (const name of ['../escape', '/absolute', 'nested/file', 'a\\b', 'dir/', '.hidden', 'file\0', 'release.json', 'RELEASE.json']) {
    const changed = [...members.slice(0, -1), [name, Buffer.from('x')]];
    const { zip } = archive({ members: changed });
    await reject(zip);
    await reject(zip, changed.map(([key]) => key));
  }
  await reject(archive({ members: members.slice(1) }).zip);
  await reject(archive({ members: [...members, ['extra', Buffer.from('x')]] }).zip);
  await reject(archive({ members, trailing: true }).zip);
  const { zip, offset } = archive({ members, method: 0 });
  for (const [at, value] of [[offset + 41, 0xa1], [offset + 38, 0x10], [offset + 8, 9],
    [offset - 1, 1], [30, 0], [offset - 17, 0]]) {
    const damaged = Buffer.from(zip);
    damaged[at] = value;
    await reject(damaged);
  }
  await reject(archive({ members: [['release.json', Buffer.alloc(block + 1)]] }).zip, ['release.json']);
  const pair = members.slice(4, 6);
  const big = archive({ members: pair });
  for (const start of [big.offset, big.offset + 46 + pair[1][0].length]) big.zip.writeUInt32LE(81 * block, start + 24);
  await assert.rejects(extractPreparationZip(big.zip, stage, pair.map(([name]) => name)), /member lengths/);
  assert.deepEqual(await readdir(stage), []);
});

test('preparation ZIP requires a private, empty, real stage and removes partial files on abort', async (t) => {
  const { root, stage } = await zipStage(t);
  const { zip } = archive({ members });
  await symlink(stage, join(root, 'link'));
  await assert.rejects(extractPreparationZip(zip, join(root, 'link'), batch), /private/);
  await chmod(stage, 0o755);
  await assert.rejects(extractPreparationZip(zip, stage, batch), /private/);
  await chmod(stage, 0o700);
  const abort = new AbortController();
  t.mock.method(abort.signal, 'throwIfAborted', () => {
    if (existsSync(join(stage, batch[0]))) abort.abort(Error('cancelled after first file'));
    AbortSignal.prototype.throwIfAborted.call(abort.signal);
  });
  await assert.rejects(extractPreparationZip(zip, stage, batch, abort.signal), /cancelled after first file/);
  assert.deepEqual(await readdir(stage), []);
  await writeFile(join(root, 'existing'), 'keep');
  await symlink(join(root, 'existing'), join(stage, batch[0]));
  await assert.rejects(extractPreparationZip(zip, stage, batch), /empty/);
  assert.equal(await readFile(join(root, 'existing'), 'utf8'), 'keep');
  assert.deepEqual(await readdir(stage), [batch[0]]);
});

const identify = (zip) => ({ size_in_bytes: zip.length, digest: 'sha256:' + sha(zip) });
const decode = (zip) =>
  decodeNativeZip(zip, { ...identify(zip), ...context, runId: evidence.id, attempt: evidence.attempt });

for (const options of [
  { method: 0, stream: false },
  { method: 8, reverse: true },
  { method: 8, signature: false },
  { method: 8, zip64: true },
  { method: 0, zip64: true, signature: false },
]) {
  test('native ZIP verifies both binary members ' + JSON.stringify(options), () => {
    const { body, meta, zip } = archive(options);
    const recovered = decode(zip);
    assert.ok(recovered.body.equals(body));
    assert.ok(recovered.meta.equals(meta));
    assert.deepEqual(recovered.proof, JSON.parse(meta));
  });
}

test('ZIP integrity includes inner proofs, names, CRC, modes, descriptor, length and every compressed byte', () => {
  for (const proof of [
    { runId: 6 },
    { attempt: 3 },
    { node: 'v22.23.4' },
    { previous: context.commit },
    { commit: context.previous },
    { archive: '0'.repeat(64) },
    { bytes: 1 },
    { platform: 'darwin' },
    { extra: true },
  ]) {
    assert.throws(() => decode(archive({ proof }).zip), /mismatched proof/);
  }
  for (const name of ['../body.tgz', 'NATIVE.json']) {
    assert.throws(() => decode(archive({ name }).zip), /duplicate name/);
  }
  assert.throws(() => decode(archive({ trailing: true }).zip), /trailing DEFLATE/);
  const { zip, offset } = archive({ method: 0 });
  for (const [where, reason] of [
    [30, /local header/],
    [45, /member integrity/],
    [offset - 1, /descriptor/],
    [offset + 41, /file flags/],
    [zip.length - 1, /ZIP end/],
  ]) {
    const changed = Buffer.from(zip);
    changed[where] ^= where === offset + 41 ? 0x20 : 1;
    assert.throws(() => decode(changed), reason);
  }
});

async function fixture(t, sample = archive()) {
  const root = await mkdtemp(join(tmpdir(), 'native-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'stage');
  await mkdir(directory);
  const artifact = {
    id: 71,
    expired: false,
    name: 'native-' + context.commit + '-' + context.node + '-' + evidence.attempt,
    workflow_run: { id: evidence.id, head_sha: context.commit, run_attempt: evidence.attempt },
    ...identify(sample.zip),
  };
  const selected = t.mock.fn(async () => {
    assert.deepEqual(await readdir(directory), []);
    return structuredClone(artifact);
  });
  const events = [];
  const input = {
    root,
    directory,
    repo,
    artifact,
    context: { ...context },
    evidence: { ...evidence },
    timeoutMs: policy.qualification.timeoutMs,
    select: selected,
    progress: (message) => events.push(message),
  };
  const verify = async () => {
    assert.deepEqual((await readdir(directory)).sort(), ['NATIVE.json', 'runtime.tgz']);
    for (const [name, expected] of [
      ['NATIVE.json', sample.meta],
      ['runtime.tgz', sample.body],
    ]) {
      const path = join(directory, name);
      assert.ok((await readFile(path)).equals(expected));
      if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
  };
  return { input, events, selected, verify, ...sample };
}

function rangeOf(args) {
  const match = /^Range: bytes=(\d+)-(\d+)$/.exec(args.at(-2));
  assert.ok(match);
  assert.deepEqual(args, [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    '-i',
    '-H',
    'Accept-Encoding: identity',
    ...(args.includes('Cache-Control: no-cache') ? ['-H', 'Cache-Control: no-cache'] : []),
    '-H',
    match[0],
    'repos/' + repo + '/actions/artifacts/71/zip',
  ]);
  return [Number(match[1]), Number(match[2])];
}
function reply(bytes, from = 0, to = bytes.length - 1, change = (text) => text) {
  const headers =
    'HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ' +
    from +
    '-' +
    to +
    '/' +
    bytes.length +
    '\r\nContent-Encoding: identity\r\nContent-Length: ' +
    (to - from + 1) +
    '\r\n\r\n';
  return Buffer.concat([Buffer.from(change(headers), 'latin1'), bytes.subarray(from, to + 1)]);
}

async function preparation(t, size = 1024) {
  const sample = await fixture(t, archive({ name: 'sample-package.tgz', method: 0, size }));
  const { input } = sample;
  input.context = { commit: context.commit };
  input.evidence = { id: evidence.id, run_attempt: evidence.attempt, head_sha: context.commit };
  input.artifact.name = 'npm-1.0.0-' + context.commit + '-' + evidence.attempt;
  return sample;
}

test('preparation recovers the last range and returns exact ZIP bytes without writing or extracting', async (t) => {
  const { input, selected, zip } = await preparation(t, 7 * block);
  delete input.artifact.workflow_run.run_attempt;
  const calls = [];
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
    const [from, to] = rangeOf(args);
    calls.push(from / block);
    if (to === zip.length - 1 && calls.length === 8) {
      stdout.write(reply(zip, from, to).subarray(0, -1));
      return { exitCode: 1 };
    }
    await new Promise((resolve) => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  const result = await receiveArtifactZip(input);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7, 7]);
  assert.equal(selected.mock.callCount(), 1);
  assert.ok(Buffer.isBuffer(result) && result.equals(zip));
  assert.deepEqual(await readdir(input.directory), []);
});

test('preparation requires a pinned attempt, published source and exact ZIP digest before re-selection', async (t) => {
  const { input, selected, zip } = await preparation(t);
  const bytes = Buffer.from(zip);
  bytes[bytes.length - 1] ^= 1;
  const read = t.mock.fn(async () => reply(bytes));
  for (const change of [
    { evidence: { ...input.evidence, run_attempt: undefined } },
    { evidence: { ...input.evidence, run_attempt: evidence.attempt + 1 } },
    { evidence: { ...input.evidence, head_sha: context.previous } },
    { evidence: { ...input.evidence, workflowCommit: context.previous } },
    { artifact: { ...input.artifact, digest: undefined } },
    { artifact: { ...input.artifact, digest: sha(zip) } },
    { artifact: { ...input.artifact, size_in_bytes: 161 * block } },
  ]) {
    await assert.rejects(receiveArtifactZip({ ...input, ...change }, read), /invalid identity/);
  }
  assert.equal(read.mock.callCount(), 0);
  await assert.rejects(receiveArtifactZip(input, read), /archive digest/);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('preparation refuses changed selection or late cancellation before handing off the ZIP', async (t) => {
  const { input, zip } = await preparation(t);
  const read = async () => reply(zip);
  const select = async () => ({ ...input.artifact, id: input.artifact.id + 1 });
  await assert.rejects(receiveArtifactZip({ ...input, select }, read), /selection changed/);
  const stop = new AbortController();
  input.context.signal = stop.signal;
  input.select = async () => {
    stop.abort(new Error('cancelled after transfer'));
    return input.artifact;
  };
  await assert.rejects(receiveArtifactZip(input, read), /cancelled after transfer/);
  assert.deepEqual(await readdir(input.directory), []);
});

test('six independent binary reads finish out of order, ordered bytes and exact receipts reach the stage', async (t) => {
  const { input, events, selected, verify, zip } = await fixture(t, archive({ size: 8 * block, method: 0 }));
  const gate = Promise.withResolvers();
  let open = 0,
    high = 0;
  const ranges = [],
    finished = [];
  const get = async (cwd, args, signal, max) => {
    assert.equal(cwd, input.root);
    const [from, to] = rangeOf(args);
    assert.equal(max, to - from + 1 + 65536);
    assert.equal(signal.aborted, false);
    ranges.push([from, to]);
    high = Math.max(high, ++open);
    await Promise.resolve();
    if (from === 0) await gate.promise;
    if (to === zip.length - 1) gate.resolve();
    finished.push(from);
    open--;
    return reply(zip, from, to);
  };
  await receiveNative(input, get);
  assert.equal(high, 6);
  assert.equal(open, 0);
  assert.equal(finished.at(-1), 0);
  assert.deepEqual(
    ranges,
    Array.from({ length: Math.ceil(zip.length / block) }, (_, i) => [
      i * block,
      Math.min(zip.length, (i + 1) * block) - 1,
    ])
  );
  assert.equal(selected.mock.callCount(), 1);
  assert.equal(events.at(-1), 'Received ' + zip.length + '/' + zip.length + ' native bytes');
  await verify();
});

test('transient range failures yield to fresh reads, reduce concurrency and retry only missing slices', async (t) => {
  const { input, zip, verify, selected, events } = await fixture(t, archive({ size: 10 * block, method: 0 }));
  const calls = [],
    active = [0, 0, 0],
    peak = [0, 0, 0];
  const count = Math.ceil(zip.length / block);
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout, timeout }) => {
    const [from, to] = rangeOf(args);
    const index = from / block;
    const attempt = calls.filter((entry) => entry.index === index).length;
    calls.push({ index, timeout });
    peak[attempt] = Math.max(peak[attempt], ++active[attempt]);
    await new Promise((resolve) => setImmediate(resolve));
    active[attempt]--;
    if (attempt === 0 && index < 4) {
      stdout.write(Buffer.from('truncated transfer'));
      return { exitCode: 1 };
    }
    if (index === 0 && attempt === 1) throw new Error('private transport detail');
    await new Promise((resolve) => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  await receiveNative(input);
  assert.deepEqual(peak, [6, 2, 1]);
  assert.deepEqual(
    calls.map(({ index }) => index),
    [...Array.from({ length: count }, (_, i) => i), 0, 1, 2, 3, 0]
  );
  assert.ok(calls.every(({ timeout }) => timeout === 300000));
  assert.ok(events.every((event) => !event.includes('private')));
  assert.equal(events.at(-1), 'Received ' + zip.length + '/' + zip.length + ' native bytes');
  assert.equal(selected.mock.callCount(), 1);
  await verify();
});

for (const outcome of ['complete', 'truncated']) {
  test('one missing range near completion is split once and verified: ' + outcome, async (t) => {
    const { input, zip, selected, verify, events } = await fixture(t, archive({ size: 10 * block, method: 0 }));
    const calls = [];
    const missed = 4 * block;
    t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
      const [from, to] = rangeOf(args);
      calls.push([from, to]);
      if (from === missed && to === missed + block - 1) return { exitCode: 1 };
      const last = from === missed + block / 2;
      const data = reply(zip, from, to);
      await new Promise((resolve) => stdout.end(last && outcome === 'truncated' ? data.subarray(0, -1) : data, resolve));
      return { exitCode: 0 };
    });
    if (outcome === 'complete') {
      await receiveNative(input);
      await verify();
      assert.equal(selected.mock.callCount(), 1);
      assert.equal(events.at(-1), 'Received ' + zip.length + '/' + zip.length + ' native bytes');
    } else {
      await assert.rejects(receiveNative(input), /length mismatch/);
      assert.deepEqual(await readdir(input.directory), []);
      assert.equal(selected.mock.callCount(), 0);
    }
    const count = Math.ceil(zip.length / block);
    assert.equal(calls.length, count + 4);
    assert.deepEqual(calls.slice(count), [
      [missed, missed + block - 1],
      [missed, missed + block - 1],
      [missed, missed + block / 2 - 1],
      [missed + block / 2, missed + block - 1],
    ]);
  });
}

for (const outcome of ['recovered', 'unavailable', 'drift', 'malformed', 'digest', 'cancelled', 'late drift', 'backoff']) {
  test('a failed native half reads only its unconfirmed suffix: ' + outcome, async (t) => {
    const { input, zip, selected, verify, events } = await fixture(t, archive({ size: block + 3333, method: 0 }));
    const stop = new AbortController();
    input.context.signal = stop.signal;
    const from = block, end = zip.length - 1;
    const half = from + Math.floor((end - from + 1) / 2);
    const ranges = [], pauses = [];
    t.mock.method(timers, 'setTimeout', async (delay, _, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      pauses.push(delay);
      if (outcome === 'backoff' && delay === 8000) stop.abort(Error('cancelled before split'));
    });
    input.select = async (signal) => {
      assert.ok(signal instanceof AbortSignal);
      const result = await selected();
      if (outcome === 'drift' || outcome === 'late drift' && selected.mock.callCount() === 2)
        result.workflow_run.run_attempt++;
      if (outcome === 'cancelled') stop.abort(Error('cancelled before repair'));
      return result;
    };
    let next = half;
    t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout, maxBuffer }) => {
      const [start, last] = rangeOf(args);
      assert.equal(maxBuffer, last - start + 1 + 65536);
      if (args.includes('Cache-Control: no-cache')) {
        ranges.push([start, last]);
        assert.equal(selected.mock.callCount(), 1);
        assert.equal(start, next);
        assert.ok(last <= end && last - start < block / 4);
        if (ranges.length === 1 || outcome === 'unavailable') return { exitCode: 1 };
        const bytes = reply(zip, start, last);
        if (outcome === 'digest') bytes[bytes.length - 1] ^= 1;
        await new Promise(resolve => stdout.end(outcome === 'malformed' ? bytes.subarray(0, -1) : bytes, resolve));
        next = last + 1;
      } else {
        if (last === end) return { exitCode: 1 };
        await new Promise(resolve => stdout.end(reply(zip, start, last), resolve));
      }
      return { exitCode: 0 };
    });
    if (outcome === 'recovered') {
      await receiveNative(input);
      assert.equal(next, zip.length);
      assert.equal(ranges.length, 6);
      assert.equal(selected.mock.callCount(), 2);
      assert.deepEqual(pauses, [1000, 2000, 4000, 8000]);
      assert.equal(events.at(-1), 'Received ' + zip.length + '/' + zip.length + ' native bytes');
      await verify();
    } else {
      const reason = { unavailable: /GET failed/, drift: /selection changed/, malformed: /length mismatch/,
        digest: /archive digest/, cancelled: /cancelled before repair/, 'late drift': /selection changed/,
        backoff: /cancelled before split/ };
      await assert.rejects(receiveNative(input), reason[outcome]);
      assert.equal(ranges.length, { unavailable: 2, drift: 0, malformed: 2, digest: 6, cancelled: 0, 'late drift': 6, backoff: 1 }[outcome]);
      assert.equal(selected.mock.callCount(), outcome === 'late drift' ? 2 : 1);
      assert.deepEqual(await readdir(input.directory), []);
    }
  });
}

test('a failed npm half cannot trigger native recovery or another selection', async (t) => {
  const { input, zip, selected } = await preparation(t, block + 3333);
  const calls = [];
  t.mock.method(timers, 'setTimeout', async () => {});
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
    const [from, to] = rangeOf(args);
    calls.push(from);
    if (from === block) return { exitCode: 1 };
    await new Promise(resolve => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  await assert.rejects(receiveArtifactZip(input), /GET failed/);
  assert.deepEqual(calls, [0, block, block, block, block]);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

for (const length of [1, 3]) {
  test('odd final preparation range never overlaps or replays the prefix: ' + length + ' B', async (t) => {
    const { input, selected } = await preparation(t);
    const start = 8 * block, end = start + length - 1;
    const stored = size => archive({ method: 0, members: [['sample.tgz', Buffer.alloc(size)]] }).zip;
    const zip = stored(start + length - stored(0).length);
    Object.assign(input.artifact, identify(zip));
    const calls = [];
    t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
      const [from, to] = rangeOf(args);
      calls.push([from, to]);
      if (from === start && to === end) return { exitCode: 1 };
      await new Promise(resolve => stdout.end(reply(zip, from, to), resolve));
      return { exitCode: 0 };
    });
    if (length === 1) await assert.rejects(receiveArtifactZip(input), /GET failed/);
    else assert.ok((await receiveArtifactZip(input)).equals(zip));
    assert.deepEqual(calls, [
      ...Array.from({ length: 8 }, (_, i) => [i * block, (i + 1) * block - 1]),
      [start, end], [start, end], [start, end],
      ...(length === 3 ? [[start, start], [start + 1, end]] : []),
    ]);
    assert.equal(selected.mock.callCount(), length === 3 ? 1 : 0);
    assert.deepEqual(await readdir(input.directory), []);
  });
}

test('exhaustion of one deferred range never selects or stages the incomplete archive', async (t) => {
  const { input, selected, zip } = await fixture(t, archive({ size: block, method: 0 }));
  const calls = [];
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
    const [from, to] = rangeOf(args);
    calls.push(from);
    if (!from) return { exitCode: 1 };
    await new Promise((resolve) => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  await assert.rejects(receiveNative(input), /^Error: GET failed$/);
  assert.deepEqual(calls, [0, block, 0, 0]);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('an outage stops at one window and the original deadline interrupts deferred reads', async (t) => {
  const { input, selected } = await fixture(t, archive({ size: 8 * block, method: 0 }));
  input.timeoutMs = 100;
  const execute = t.mock.method(ExecutionEngine.prototype, 'execute', async () => ({ exitCode: 1 }));
  await assert.rejects(receiveNative(input), { name: 'TimeoutError' });
  assert.equal(execute.mock.callCount(), 6);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('recovery after a full failed window resumes untouched ranges without a new transfer', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ size: 7 * block, method: 0 }));
  const calls = [];
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
    const [from, to] = rangeOf(args);
    calls.push(from / block);
    if (calls.length <= 6) throw new Error('offline');
    await new Promise((resolve) => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  await receiveNative(input);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5, 6, 7]);
  await verify();
});

test('five interruptions cannot serialize the rest of a large archive behind one worker', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ size: 14 * block, method: 0 }));
  const calls = [];
  t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout }) => {
    const [from, to] = rangeOf(args);
    const index = from / block;
    const first = !calls.includes(index);
    calls.push(index);
    if (first && index < 5) return { exitCode: 1 };
    await new Promise((resolve) => stdout.end(reply(zip, from, to), resolve));
    return { exitCode: 0 };
  });
  await receiveNative(input);
  assert.deepEqual(calls.slice(0, 11), [0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4]);
  assert.deepEqual(calls.slice(11), Array.from({ length: Math.ceil(zip.length / block) - 6 }, (_, i) => i + 6));
  await verify();
});

test('an oversized transfer or an unrelated GET error is never deferred', async (t) => {
  const { input, selected } = await fixture(t);
  const read = t.mock.fn(async () => {
    throw new Error('GET failed');
  });
  await assert.rejects(receiveNative(input, read), /GET failed/);
  assert.equal(read.mock.callCount(), 1);
  const execute = t.mock.method(ExecutionEngine.prototype, 'execute', async ({ stdout, maxBuffer }) => {
    stdout.write(Buffer.alloc(maxBuffer + 1));
    throw new Error('closed');
  });
  await assert.rejects(receiveNative(input), /response too large/);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

for (const mode of ['cancel', 'failure']) {
  test(
    'range ' + mode + ' drains every outstanding read before rejection and starts no additional requests',
    async (t) => {
      const { input, selected } = await fixture(t, archive({ size: 7 * block, method: 0 }));
      const stop = new AbortController();
      input.context.signal = stop.signal;
      const failed = new Error('original read failure');
      const all = Promise.withResolvers(),
        release = Promise.withResolvers(),
        aborted = Promise.withResolvers();
      let calls = 0,
        drained = 0,
        settled = false,
        rejected = 0;
      const job = receiveNative(input, async (_, args, signal) => {
        const [from] = rangeOf(args);
        if (++calls === 6) all.resolve();
        if (!from && mode === 'failure') {
          await all.promise;
          throw failed;
        }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        if (++rejected === (mode === 'cancel' ? 6 : 5)) aborted.resolve();
        await release.promise;
        drained++;
        throw new Error('secondary error');
      }).finally(() => {
        settled = true;
      });
      await all.promise;
      if (mode === 'cancel') stop.abort(failed);
      await aborted.promise;
      assert.equal(settled, false);
      release.resolve();
      await assert.rejects(job, (e) => e === failed);
      assert.equal(drained, rejected);
      assert.equal(calls, 6);
      assert.equal(selected.mock.callCount(), 0);
      assert.deepEqual(await readdir(input.directory), []);
    }
  );
}

test('malformed 206 responses stop before re-selection or staging, with no repeat', async (t) => {
  const { input, zip, selected } = await fixture(t);
  for (const [mutate, reason] of [
    [(s) => s.replace('206', '200'), /expected partial/],
    [(s) => s.replace('bytes 0-', 'bytes 1-'), /range mismatch/],
    [(s) => s.replace('/' + zip.length, '/1'), /range mismatch/],
    [(s) => s.replace('Content-Encoding', 'content-RANGE: invalid\r\nContent-Encoding'), /duplicate/],
    [(s) => s.replace('Content-Length', 'Content-Length: 1\r\nContent-Length'), /duplicate/],
    [(s) => s.replace('identity', 'gzip'), /unexpected encoding/],
    [(s) => s.replace('identity', 'identity\r\nContent-Type: multipart/byteranges'), /unexpected encoding/],
    [(s) => s.replace('Content-Length: ', 'Content-Length: 0'), /length mismatch/],
    [(s) => s.replace('Content-Length:', 'Content-Length '), /response syntax/],
    [() => 'x'.repeat(65536) + '\n\n', /missing response boundary/],
  ]) {
    const read = t.mock.fn(async () => reply(zip, 0, zip.length - 1, mutate));
    await assert.rejects(receiveNative(input, read), reason);
    assert.equal(read.mock.callCount(), 1);
  }
  await assert.rejects(
    receiveNative(input, async () => reply(zip).subarray(0, -1)),
    /length mismatch/
  );
  await assert.rejects(
    receiveNative(input, async () => reply(Buffer.alloc(zip.length))),
    /archive digest/
  );
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('valid archive cannot be staged after its run, expiry, digest or artifact identity changes', async (t) => {
  const { input, zip } = await fixture(t);
  for (const change of [
    { id: 7 },
    { name: 'another' },
    { size_in_bytes: zip.length + 1 },
    { expired: true },
    { digest: 'sha256:' + '0'.repeat(64) },
    { workflow_run: { ...input.artifact.workflow_run, head_sha: context.previous } },
    { workflow_run: { ...input.artifact.workflow_run, id: 7 } },
    { workflow_run: { ...input.artifact.workflow_run, run_attempt: 3 } },
    { workflow_run: { ...input.artifact.workflow_run, run_attempt: undefined } },
  ]) {
    const select = async () => ({ ...input.artifact, ...change });
    await assert.rejects(
      receiveNative({ ...input, select }, async () => reply(zip)),
      /selection changed/
    );
    assert.deepEqual(await readdir(input.directory), []);
  }
});

test('a second listing cannot mutate the original selection in place', async (t) => {
  const { input, zip } = await fixture(t);
  input.select = async () => {
    input.artifact.name = 'other';
    return input.artifact;
  };
  await assert.rejects(
    receiveNative(input, async () => reply(zip)),
    /selection changed/
  );
  assert.deepEqual(await readdir(input.directory), []);
});

test('an incomplete native listing cannot establish a unique match', async (t) => {
  const { input } = await fixture(t);
  const run = t.mock.fn(async () => JSON.stringify({ artifacts: [input.artifact], total_count: 2 }));
  const driver = githubQualification({ root: input.root, policy, run });
  await assert.rejects(driver.downloadNative(input.context, input.evidence, input.directory), /ambiguous/);
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(await readdir(input.directory), []);
});

test('native transfer preserves the distinction between the workflow and published runtime commits', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ method: 8, zip64: true }));
  const runner = 'd'.repeat(40);
  input.evidence.workflowCommit = runner;
  input.artifact.workflow_run.head_sha = runner;
  delete input.artifact.workflow_run.run_attempt;
  const headers = (text) => text.replaceAll('\r\n', '\n').replace('HTTP/1.1', 'HTTP/2');
  await receiveNative(input, async () => reply(zip, 0, zip.length - 1, headers));
  await verify();
});

test('invalid initial evidence and cancellation prevent even the first request', async (t) => {
  const { input, selected } = await fixture(t);
  const read = t.mock.fn(() => assert.fail('unexpected read'));
  for (const change of [
    { id: 0 },
    { expired: true },
    { size_in_bytes: 0 },
    { size_in_bytes: 161 * block },
    { digest: 'not-a-digest' },
    { workflow_run: { ...input.artifact.workflow_run, run_attempt: 1 } },
  ]) {
    await assert.rejects(
      receiveNative({ ...input, artifact: { ...input.artifact, ...change } }, read),
      /invalid identity/
    );
  }
  input.context.signal = AbortSignal.abort(new Error('user cancelled'));
  await assert.rejects(receiveNative(input, read), /user cancelled/);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('final evidence failure or late cancellation leaves the staging directory untouched', async (t) => {
  const { input, zip } = await fixture(t);
  const read = async () => reply(zip);
  const unavailable = async () => {
    throw Error('recheck failed');
  };
  await assert.rejects(receiveNative({ ...input, select: unavailable }, read), /recheck failed/);
  const stop = new AbortController();
  input.context.signal = stop.signal;
  const select = async () => {
    stop.abort(new Error('cancelled after transfer'));
    return structuredClone(input.artifact);
  };
  await assert.rejects(receiveNative({ ...input, select }, read), /cancelled after transfer/);
  assert.deepEqual(await readdir(input.directory), []);
});

test('a changed receipt inside a freshly hashed archive never reaches the stage', async (t) => {
  const { input, zip, selected } = await fixture(t, archive({ proof: { attempt: evidence.attempt + 1 } }));
  await assert.rejects(
    receiveNative(input, async () => reply(zip)),
    /mismatched proof/
  );
  assert.equal(selected.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.directory), []);
});

test('staging never overwrites an existing native receipt or archive', async (t) => {
  for (const filename of ['NATIVE.json', 'runtime.tgz']) {
    const { input, zip } = await fixture(t);
    const reserved = join(input.directory, filename);
    await writeFile(reserved, 'first writer');
    input.select = async () => structuredClone(input.artifact);
    await assert.rejects(
      receiveNative(input, async () => reply(zip)),
      { code: 'EEXIST' }
    );
    assert.equal(await readFile(reserved, 'utf8'), 'first writer');
  }
});

async function nativeFile(t, sample = archive({ method: 0 })) {
  const { input, selected, verify, zip } = await fixture(t, sample);
  const parent = await realpath(input.root);
  const file = join(parent, 'native.zip');
  await writeFile(file, zip, { mode: 0o600, flag: 'wx' });
  input.context.nativeArchive = file;
  // A refusal must never be satisfied by falling back to a network failure.
  const get = t.mock.method(ExecutionEngine.prototype, 'execute', async ({ stdout }) => {
    await new Promise(resolve => stdout.end('unexpected GET', resolve));
    return { exitCode: 0 };
  });
  t.after(() => assert.equal(get.mock.callCount(), 0));
  return { input, selected, verify, zip, file, parent };
}

test('local native archive verifies the private file, reselects before staging and never downloads', async (t) => {
  const { input, selected, verify, file, zip } = await nativeFile(t);
  const before = await stat(file);
  assert.equal(before.uid, process.getuid());
  assert.equal(before.mode & 0o7777, 0o600);
  assert.equal(before.nlink, 1);
  await receiveNative({ ...input, fullGet: true });
  assert.equal(selected.mock.callCount(), 1);
  await verify();
  assert.ok((await readFile(file)).equals(zip));
});

for (const failure of ['relative', 'owner', 'readable', 'executable', 'hardlink', 'symlink', 'parent link',
  'size', 'digest', 'corrupt ZIP', 'wrong proof']) {
  test('local native archive refuses ' + failure + ' without selection or staging', async (t) => {
    const sample = failure === 'wrong proof' ? archive({ proof: { attempt: evidence.attempt + 1 } }) : undefined;
    const { input, selected, file, parent, zip } = await nativeFile(t, sample);
    const alias = join(parent, 'alias');
    if (failure === 'relative') input.context.nativeArchive = relative(process.cwd(), file);
    if (failure === 'owner') {
      const uid = process.getuid();
      t.mock.method(process, 'getuid', () => uid + 1);
    }
    if (failure === 'readable') await chmod(file, 0o640);
    if (failure === 'executable') await chmod(file, 0o700);
    if (failure === 'hardlink') await link(file, alias);
    if (failure === 'symlink') {
      await symlink(file, alias);
      input.context.nativeArchive = alias;
    }
    if (failure === 'parent link') {
      await symlink(parent, alias, 'dir');
      input.context.nativeArchive = join(alias, 'native.zip');
    }
    if (failure === 'size') input.artifact.size_in_bytes++;
    if (failure === 'digest') input.artifact.digest = 'sha256:' + '0'.repeat(64);
    if (failure === 'corrupt ZIP') {
      zip[45] ^= 1; // The outer pin matches; the stored member no longer does.
      await writeFile(file, zip);
      Object.assign(input.artifact, identify(zip));
    }
    await assert.rejects(receiveNative(input));
    assert.equal(selected.mock.callCount(), 0);
    assert.deepEqual(await readdir(input.directory), []);
  });
}

for (const reason of ['changed selection', 'cancelled']) {
  test('local native archive cannot publish after final recheck: ' + reason, async (t) => {
    const { input, selected } = await nativeFile(t);
    const abort = new AbortController();
    input.context.signal = abort.signal;
    input.select = async () => {
      const current = await selected();
      if (reason === 'cancelled') abort.abort();
      else current.id++;
      return current;
    };
    await assert.rejects(receiveNative(input));
    assert.equal(selected.mock.callCount(), 1);
    assert.deepEqual(await readdir(input.directory), []);
  });
}

test('caller-selected GitHub transport still owns the entire download of a large native artifact', async (t) => {
  const { input } = await fixture(t);
  const calls = [];
  const driver = githubQualification({
    root: input.root,
    policy,
    nativeFullGet: true,
    run: async (cwd, command, args) => {
      assert.equal(cwd, input.root);
      assert.equal(command, 'gh');
      calls.push(args);
      if (args[0] === 'api') return JSON.stringify({ artifacts: [{ ...input.artifact, size_in_bytes: 10 * block }] });
      return '';
    },
  });
  await driver.downloadNative(input.context, input.evidence, input.directory);
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['api', 'run']
  );
  assert.deepEqual(calls[1], [
    'run',
    'download',
    '42',
    '--repo',
    repo,
    '--name',
    input.artifact.name,
    '--dir',
    input.directory,
  ]);
});

function offlineGitHub(t, root, fail, noResponse = false) {
  const local = fileURLToPath(new URL('./native-transfer.fixture.js', import.meta.url));
  const { PATH, GH_HOST } = process.env;
  const calls = [];
  // No resolution of a real gh executable, even if the engine stops using the
  // intercepted entry point. Every transport call is an offline Node process.
  process.env.PATH = root;
  process.env.GH_HOST = 'github.com';
  t.after(() => {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    if (GH_HOST === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = GH_HOST;
  });
  const execute = ExecutionEngine.prototype.execute;
  t.mock.method(ExecutionEngine.prototype, 'execute', function (options) {
    assert.equal(options.command, 'gh');
    assert.equal(options.shell, false);
    assert.equal(options.cwd, root);
    calls.push(options.args);
    if (fail && options.args.includes('-i') && fail(...rangeOf(options.args))) return Promise.resolve({ exitCode: 1 });
    return execute.call(this, {
      ...options,
      command: process.execPath,
      args: [local, ...options.args],
      envMode: 'replace',
      env: { ...options.env, FIXTURE_VISIT: String(calls.filter((args) => args[1] === options.args[1]).length),
        FIXTURE_NO_RESPONSE: noResponse ? '1' : '0' },
    });
  });
  return calls;
}

for (const drift of ['none', 'artifact', 'attempt']) {
  test('public npm preparation through Xec verifies ranges, selection and final run, drift: ' + drift, async (t) => {
    const { root, stage } = await zipStage(t);
    const files = [...members.slice(0, -1), [batch.at(-1), Buffer.alloc(8 * block, 0xab)]];
    const { zip } = archive({ method: 0, members: files });
    const version = '1.0.0';
    const { commit } = context;
    const name = 'npm-' + version + '-' + commit + '-2';
    const artifact = { id: 71, name, expired: false, workflow_run: { id: 42, head_sha: commit }, ...identify(zip) };
    await writeFile(join(root, 'sample.zip'), zip);
    await writeFile(join(root, 'npm.json'), JSON.stringify({ artifact, drift, files: batch }));
    const calls = offlineGitHub(t, root);
    const provider = githubQualification({ root, policy, run: releaseCommand, nativeFullGet: true });
    const request = { version, commit, preparation: evidence, preparationFiles: batch };
    const download = provider.downloadPreparation(request, '42', stage);
    if (drift === 'artifact') await assert.rejects(download, /selection changed/);
    else if (drift === 'attempt') await assert.rejects(download, /Preparation attempt changed/);
    else await download;
    const run = 'repos/' + repo + '/actions/runs/42';
    const listing = run + '/artifacts?per_page=100&name=' + name;
    assert.deepEqual(
      calls.filter((args) => !args.includes('-i')).map((args) => args[1]),
      [run, run + '/attempts/2/jobs?per_page=100', listing, listing, ...(drift === 'artifact' ? [] : [run])]
    );
    assert.deepEqual(
      calls.filter((args) => args.includes('-i')).map(rangeOf),
      Array.from({ length: 9 }, (_, i) => [i * block, Math.min(zip.length, (i + 1) * block) - 1])
    );
    if (drift === 'artifact') {
      assert.deepEqual(await readdir(stage), []);
      return;
    }
    // A changed run must reject even when all verified files reached the private stage.
    assert.deepEqual((await readdir(stage)).sort(), [...batch].sort());
    for (const [file, bytes] of files) assert.ok((await readFile(join(stage, file))).equals(bytes), file);
  });
}

test('an injected npm transport owns the transfer even with a large ZIP and planned inventory', async (t) => {
  const { root, stage } = await zipStage(t);
  const { commit } = context;
  const version = '1.0.0';
  const name = 'npm-' + version + '-' + commit + '-2';
  const artifact = {
    id: 71,
    name,
    expired: false,
    workflow_run: { id: 42, head_sha: commit },
    size_in_bytes: 9 * block,
    digest: 'sha256:' + 'b'.repeat(64),
  };
  await writeFile(join(root, 'npm.json'), JSON.stringify({ artifact, files: [] }));
  const calls = offlineGitHub(t, root);
  const transfers = [];
  const run = async (cwd, command, args, options) => {
    if (args[0] === 'api') return releaseCommand(cwd, command, args, options);
    transfers.push(args);
    return '';
  };
  const provider = githubQualification({ root, policy, run });
  await provider.downloadPreparation({ version, commit, preparationFiles: batch }, '42', stage);
  assert.deepEqual(transfers, [['run', 'download', '42', '--repo', repo, '--name', name, '--dir', stage]]);
  assert.ok(calls.every((args) => !args.includes('-i')));
  assert.deepEqual(await readdir(stage), []);
});

for (const noResponse of [false, true]) {
  test('CI native GET streams >8 MiB through Xec with an empty transport failure: ' + noResponse, async (t) => {
    const { input, zip, verify } = await fixture(t, archive({ size: 8 * block, method: 0 }));
    const { root, artifact, directory } = input;
    assert.ok(zip.length > 8 * block);
    await writeFile(join(root, 'sample.zip'), zip);
    await writeFile(join(root, 'selection.json'), JSON.stringify({ artifacts: [artifact], total_count: 1 }));
    const calls = offlineGitHub(t, root, undefined, noResponse);
    const provider = githubQualification({ root, policy, run: releaseCommand, nativeFullGet: true });
    await provider.downloadNative(input.context, input.evidence, directory);
    const listing = ['api', 'repos/' + repo + '/actions/runs/42/artifacts?per_page=100'];
    const whole = ['api', '--hostname', 'github.com', '--method', 'GET', '-H',
      'Accept-Encoding: identity', 'repos/' + repo + '/actions/artifacts/71/zip'];
    assert.deepEqual(calls.filter(args => !args.includes('-i')),
      [listing, whole, ...(noResponse ? [listing] : []), listing]);
    if (noResponse) {
      assert.deepEqual(calls[2], listing);
      assert.deepEqual(calls.slice(3, -1).map(rangeOf).sort(([a], [b]) => a - b),
        Array.from({ length: 9 }, (_, i) => [i * block, Math.min(zip.length, (i + 1) * block) - 1]));
    } else assert.equal(calls.length, 3);
    await verify();
  });
}

test('local and CI native downloads apply the same size limit at preflight and selection', async (t) => {
  const { input } = await fixture(t);
  const { root, directory, artifact } = input;
  artifact.size_in_bytes = 161 * block;
  await writeFile(join(root, 'selection.json'), JSON.stringify({ artifacts: [artifact], total_count: 1 }));
  const calls = offlineGitHub(t, root);
  const pin = { ...context, node: 'v' + context.node, attempt: evidence.attempt, runId: evidence.id };
  for (const nativeFullGet of [false, true]) {
    const provider = githubQualification({ root, policy, run: releaseCommand, nativeFullGet });
    await assert.rejects(provider.preflightNative(pin), /missing, expired or ambiguous/);
    await assert.rejects(provider.downloadNative(input.context, input.evidence, directory), /missing, expired or ambiguous/);
  }
  assert.equal(calls.length, 4);
  assert.deepEqual(await readdir(directory), []);
});

for (const [mode, refusal] of [
  ['short', /archive length mismatch/],
  ['empty', /archive length mismatch/],
  ['long', /response too large/],
  ['partial', /interrupted archive response/],
  ['digest', /archive digest/],
  ['proof', /mismatched proof/],
  ['cancel', /stop now/],
  ['aborted', /archive GET cancelled/],
  ['before fallback', /selection changed/],
  ['after success', /selection changed/],
]) {
  test('CI full GET refuses without retrying or staging: ' + mode, async (t) => {
    const { input, zip, selected } = await fixture(t, mode === 'proof' ? archive({ proof: { attempt: 5 } }) : undefined);
    const stop = new AbortController();
    input.context.signal = stop.signal;
    const execute = t.mock.method(ExecutionEngine.prototype, 'execute', async ({ args, stdout, maxBuffer }) => {
      assert.equal(maxBuffer, zip.length);
      assert.equal(args.includes('-i'), false);
      if (mode === 'empty') return { exitCode: 0 };
      if (mode === 'aborted') return { exitCode: 1, aborted: true };
      if (mode === 'cancel') stop.abort(Error('stop now'));
      if (mode === 'before fallback' || mode === 'cancel') return { exitCode: 1 };
      if (mode === 'digest') zip[11] ^= 1;
      const data = mode === 'short' || mode === 'partial' ? zip.subarray(0, -1) : zip;
      if (mode === 'long') stdout.write(Buffer.from([1]));
      await new Promise(resolve => stdout.end(data, resolve));
      return { exitCode: mode === 'partial' ? 1 : 0 };
    });
    const select = async () => ({ ...await selected(), id: input.artifact.id + 1 });
    await assert.rejects(receiveNative({ ...input, fullGet: true, select }), refusal);
    assert.equal(execute.mock.callCount(), 1);
    assert.equal(selected.mock.callCount(), ['before fallback', 'after success'].includes(mode) ? 1 : 0);
    assert.deepEqual(await readdir(input.directory), []);
  });
}

for (const outcome of ['progress', 'idle', 'deadline', 'cancel']) {
  test('native full GET beyond five minutes with two chunks: ' + outcome, async (t) => {
    const { input, zip, selected, verify } = await fixture(t);
    const stop = new AbortController();
    input.context.signal = stop.signal;
    const timeoutMs = outcome === 'deadline' ? 510_000 : 3_600_000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    // AbortSignal.timeout uses Node's internal timers, outside the mock clock.
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException('Transfer expired', 'TimeoutError')), ms);
      return deadline.signal;
    });
    const aborted = [];
    const execute = t.mock.method(ExecutionEngine.prototype, 'execute', async ({ stdout, signal }) => {
      const advance = (ms) => {
        t.mock.timers.tick(ms);
        aborted.push(signal.aborted);
      };
      const middle = Math.floor(zip.length / 2);
      advance(200_000);
      stdout.write(zip.subarray(0, middle));
      advance(200_000);
      stdout.write(zip.subarray(middle, outcome === 'progress' ? zip.length : -1));
      // Pass the first chunk's idle limit. Only the second chunk can renew it.
      advance(outcome === 'idle' ? 299_999 : 109_999);
      if (outcome === 'cancel') stop.abort(Error('cancel mid-transfer'));
      advance(2);
      await new Promise(resolve => stdout.end(resolve));
      return signal.aborted ? { exitCode: 1, aborted: true } : { exitCode: 0 };
    });
    const transfer = receiveNative({ ...input, fullGet: true, timeoutMs });
    if (outcome === 'progress') {
      await transfer;
      await verify();
    } else {
      await assert.rejects(transfer, {
        cancel: /cancel mid-transfer/,
        deadline: { name: 'TimeoutError' },
        idle: /archive GET stalled/,
      }[outcome]);
      assert.deepEqual(await readdir(input.directory), []);
    }
    assert.deepEqual(aborted, [false, false, false, outcome !== 'progress']);
    assert.equal(execute.mock.callCount(), 1);
    const [options] = execute.mock.calls[0].arguments;
    assert.equal(options.timeout, timeoutMs);
    assert.equal(options.args.includes('-i'), false);
    assert.equal(selected.mock.callCount(), outcome === 'progress' ? 1 : 0);
  });
}

test('CI fallback retains the original deadline and propagates it into re-selection', async (t) => {
  const { input } = await fixture(t);
  const execute = t.mock.method(ExecutionEngine.prototype, 'execute', async () => ({ exitCode: 1 }));
  const select = async signal => {
    assert.ok(signal instanceof AbortSignal);
    await timers.setTimeout(1000, undefined, { signal }).catch(() => signal.throwIfAborted());
  };
  await assert.rejects(receiveNative({ ...input, fullGet: true, timeoutMs: 40, select }), { name: 'TimeoutError' });
  assert.equal(execute.mock.callCount(), 1);
  assert.deepEqual(await readdir(input.directory), []);
});

test('public GitHub path streams binary bytes through Xec and checks the selection again', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ size: 8 * block, method: 0 }));
  const { root, artifact, directory } = input;
  await writeFile(join(root, 'sample.zip'), zip);
  await writeFile(join(root, 'selection.json'), JSON.stringify({ artifacts: [artifact], total_count: 1 }));
  const calls = offlineGitHub(t, root);
  const provider = githubQualification({ root, policy, run: releaseCommand });
  await provider.downloadNative(input.context, input.evidence, directory);
  assert.equal(
    calls.filter((args) => args[1] === 'repos/' + repo + '/actions/runs/42/artifacts?per_page=100').length,
    2
  );
  assert.deepEqual(
    calls
      .filter((args) => args.includes('-i'))
      .map(rangeOf)
      .sort((a, b) => a[0] - b[0]),
    Array.from({ length: 9 }, (_, i) => [i * block, Math.min(zip.length, (i + 1) * block) - 1])
  );
  await verify();
});

test('public native transfer rechecks the GitHub identity before repairing a failed first half through Xec', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ size: 10 * block, method: 0 }));
  const { root, artifact, directory } = input;
  await writeFile(join(root, 'sample.zip'), zip);
  await writeFile(join(root, 'selection.json'), JSON.stringify({ artifacts: [artifact], total_count: 1 }));
  const start = 4 * block, piece = block / 4;
  const pause = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms, ...args) =>
    [1000, 2000, 4000].includes(ms) ? Promise.resolve() : pause(ms, ...args));
  const calls = offlineGitHub(t, root, (from, to) => from === start && to - from + 1 > piece);
  const provider = githubQualification({ root, policy, run: releaseCommand });
  await provider.downloadNative(input.context, input.evidence, directory);
  assert.equal(calls.filter(args => args[1] === 'repos/' + repo + '/actions/runs/42/artifacts?per_page=100').length, 3);
  assert.deepEqual(calls.filter(args => args.includes('Cache-Control: no-cache')).map(rangeOf),
    Array.from({ length: 4 }, (_, i) => [start + piece * i, start + piece * (i + 1) - 1]));
  await verify();
});
