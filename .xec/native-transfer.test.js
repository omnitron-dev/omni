import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExecutionEngine } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from './github-qualification.mjs';
import { decodeNativeZip } from './native-zip.js';
import { receiveNative } from './native-transfer.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const block = 1024 ** 2;
const repo = 'example/platform';
const context = { commit: 'a'.repeat(40), previous: 'b'.repeat(40), node: '24.10.0' };
const evidence = { id: 42, attempt: 2, commit: context.commit, workflowCommit: context.commit };
const policy = { repository: repo, branch: 'main', qualification: { timeoutMs: 20_000 } };

// Write the ZIP independently of the decoder, with realistic streamed members.
// Accommodate both ordinary descriptors and the ZIP64 form produced by Actions.
function archive({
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
  const entries = [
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
    const shared = Buffer.concat([u16(zip64 ? 45 : 20), u16(stream ? 0x808 : 0x800), u16(method), u32(0x58210000)]);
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
        u64(2),
        u64(2),
        u64(directory.length),
        u64(offset),
        u32(0x07064b50),
        u32(0),
        u64(offset + directory.length),
        u32(1),
      ])
    : Buffer.alloc(0);
  const count = u16(zip64 ? 0xffff : 2);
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

test('caller-selected GitHub transport still owns the entire download of a large native artifact', async (t) => {
  const { input } = await fixture(t);
  const calls = [];
  const driver = githubQualification({
    root: input.root,
    policy,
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

test('public GitHub path streams binary bytes through Xec and checks the selection again', async (t) => {
  const { input, zip, verify } = await fixture(t, archive({ size: 8 * block, method: 0 }));
  const { root, artifact, directory } = input;
  await writeFile(join(root, 'sample.zip'), zip);
  await writeFile(join(root, 'selection.json'), JSON.stringify({ artifacts: [artifact], total_count: 1 }));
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
    return execute.call(this, {
      ...options,
      command: process.execPath,
      args: [local, ...options.args],
      envMode: 'replace',
      env: options.env ?? {},
    });
  });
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
