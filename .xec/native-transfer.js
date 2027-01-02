// GitHub's artifact ID is immutable within an attempt. Keep bytes private until a
// second selection and the ZIP digest agree. No mutation is retried.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { lstat, open, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { $ } from '@xec-sh/core';
import { decodeNativeZip, maxZip } from './native-zip.js';

class Refusal extends Error {}
function ensure(ok, reason) {
  if (!ok) throw new Refusal('GitHub artifact: ' + reason);
}
const width = 6,
  blockSize = 1024 ** 2;
// Capture binary bytes in a bounded private Writable, never as decoded stdout,
// and give Xec no stderr destination or sensitive argument.
async function capture(root, argv, signal, max) {
  const output = [],
    controller = new AbortController();
  let bytes = 0;
  const sink = new Writable({
    write(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > max) controller.abort();
      else output.push(Buffer.from(chunk));
      done();
    },
  });
  let result;
  try {
    result = await $.execute({
      command: 'gh',
      args: argv,
      cwd: root,
      adapter: 'local',
      shell: false,
      stdout: sink,
      stderr: 'ignore',
      signal: AbortSignal.any([signal, controller.signal]),
      env: {
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_DEBUG: '',
        GH_FORCE_TTY: '',
        NO_COLOR: '1',
        GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      },
      progress: { enabled: false },
      maxBuffer: max,
      timeout: 300000,
      nothrow: true,
      throwOnNonZeroExit: false,
    });
  } catch {
    throw new Refusal(bytes > max ? 'response too large' : 'GET failed');
  }
  signal.throwIfAborted();
  ensure(bytes <= max, 'response too large');
  if (result.exitCode !== 0 || result.signal || result.aborted || !sink.writableFinished)
    throw new Refusal('GET failed');
  return Buffer.concat(output);
}
function sliceReply(raw, range, size) {
  const { from, to } = range;
  const prefix = raw.subarray(0, 65536).toString('latin1');
  const end = /\r?\n\r?\n/.exec(prefix);
  ensure(end, 'missing response boundary');
  const lines = prefix.slice(0, end.index).split(/\r?\n/);
  ensure(/^HTTP\/(?:1\.[01]|2(?:\.0)?|3(?:\.0)?) 206(?: |$)/i.test(lines.shift()), 'expected partial response');
  const fields = new Map();
  for (const line of lines) {
    const m = /^([a-zA-Z0-9!#$%&'*+.^_`|~-]+):[ \t]*(.*?)\s*$/.exec(line);
    ensure(m, 'response syntax');
    const name = m[1].toLowerCase();
    if (['content-range', 'content-length', 'content-encoding', 'content-type'].includes(name)) {
      ensure(!fields.has(name), 'duplicate response field');
      fields.set(name, m[2]);
    }
  }
  const body = raw.subarray(end.index + end[0].length);
  ensure(fields.get('content-range') === 'bytes ' + from + '-' + to + '/' + size, 'range mismatch');
  ensure(
    body.length === to - from + 1 &&
      (!fields.has('content-length') || fields.get('content-length') === String(body.length)),
    'length mismatch'
  );
  ensure(
    (fields.get('content-encoding') ?? 'identity').toLowerCase() === 'identity' &&
      !/^multipart\//i.test(fields.get('content-type') ?? ''),
    'unexpected encoding'
  );
  return body;
}

// Only the source of the ZIP bytes changes. The live run, exact length,
// digest, two expected members and second GitHub selection remain mandatory.
async function readArchive(file, output, signal) {
  ensure(typeof file === 'string' && isAbsolute(file) && typeof process.getuid === 'function', 'private archive required');
  const initial = await lstat(file, { bigint: true });
  const same = (stat) =>
    stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.ctimeNs === initial.ctimeNs &&
    stat.uid === BigInt(process.getuid()) && stat.nlink === 1n &&
    [0o400n, 0o600n].includes(stat.mode & 0o7777n) && stat.size === BigInt(output.length);
  ensure(same(initial) && (await realpath(file)) === file, 'unsafe archive or length mismatch');
  const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    ensure(same(await source.stat({ bigint: true })), 'replaced archive');
    let offset = 0;
    while (offset < output.length) {
      signal.throwIfAborted();
      const { bytesRead } = await source.read(output, offset, Math.min(blockSize, output.length - offset), offset);
      ensure(bytesRead > 0, 'truncated archive');
      offset += bytesRead;
    }
    ensure(same(await source.stat({ bigint: true })) && same(await lstat(file, { bigint: true })) &&
      (await realpath(file)) === file, 'archive changed during verification');
  } finally {
    await source.close();
  }
}

async function receive({ root, repo, artifact, context, evidence, select, timeoutMs, progress }, get, kind) {
  const { id, size_in_bytes: size, digest, name } = artifact;
  const { commit, previous, node } = context;
  const source = kind === 'native' ? (evidence.workflowCommit ?? commit) : commit;
  const taggedAttempt = artifact.workflow_run?.run_attempt;
  const runId = evidence.id,
    attempt = kind === 'native' ? evidence.attempt : evidence.run_attempt;
  const valid = (a) =>
    a?.id === id &&
    a.name === name &&
    a.expired === false &&
    a.digest === digest &&
    a.size_in_bytes === size &&
    a.workflow_run?.id === runId &&
    a.workflow_run.head_sha === source &&
    a.workflow_run.run_attempt === taggedAttempt &&
    (taggedAttempt === undefined || taggedAttempt === attempt);
  ensure(
    Number.isSafeInteger(runId) &&
      runId > 0 &&
      Number.isSafeInteger(attempt) &&
      attempt > 0 &&
      (evidence.run_attempt === undefined || evidence.run_attempt === attempt) &&
      (evidence.attempt === undefined || evidence.attempt === attempt) &&
      (evidence.commit === undefined || evidence.commit === commit) &&
      (evidence.head_sha === undefined || evidence.head_sha === source) &&
      (evidence.workflowCommit === undefined || evidence.workflowCommit === source) &&
      /^[a-f0-9]{40}$/.test(source) &&
      valid(artifact) &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      typeof name === 'string' &&
      name.length > 0 &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= maxZip &&
      typeof digest === 'string' &&
      /^sha256:[a-f0-9]{64}$/.test(digest),
    'invalid identity'
  );
  const group = new AbortController();
  const budget = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any(context.signal ? [group.signal, budget, context.signal] : [group.signal, budget]);
  signal.throwIfAborted();
  const archive = Buffer.allocUnsafe(size);
  const fresh = Array.from({ length: Math.ceil(size / blockSize) }, (_, i) => i * blockSize);
  let completed = 0,
    limit = width;
  async function readRange(from, to) {
    signal.throwIfAborted();
    const args = [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'GET',
      '-i',
      '-H',
      'Accept-Encoding: identity',
      '-H',
      'Range: bytes=' + from + '-' + to,
      'repos/' + repo + '/actions/artifacts/' + id + '/zip',
    ];
    const bytes = await get(root, args, signal, to - from + 1 + 65536);
    signal.throwIfAborted();
    sliceReply(bytes, { from, to }, size).copy(archive, from);
  }
  async function worker(pass, retry) {
    try {
      // An outage must not generate one failed request per block in the archive.
      // At most one window of missing ranges can accumulate before backoff.
      while (pass.ranges.length && pass.active < limit && pass.active + pass.deferred.length < width) {
        signal.throwIfAborted();
        const from = pass.ranges.shift(),
          to = Math.min(size, from + blockSize) - 1;
        pass.active++;
        try {
          await readRange(from, to);
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof Refusal) || error.message !== 'GET failed') throw error;
          if (retry < 2) {
            // Retire excess workers as their reads finish. A verified range
            // never enters the retry queue.
            limit = Math.max(2, Math.ceil(limit / 2));
            pass.deferred.push(from);
            continue;
          }
          // One stranded range can otherwise waste an entire large download.
          // Split only that hole, once, under the original deadline. Never
          // subdivide a malformed response or retry a failed half.
          const length = to - from + 1;
          if (completed + length !== size || completed * 10 < size * 9 || length < 2) throw error;
          const middle = from + Math.floor(length / 2);
          progress('Reading the remaining ' + length + ' ' + kind + ' bytes in two ranges');
          await readRange(from, middle - 1);
          await readRange(middle, to);
        } finally {
          pass.active--;
        }
        signal.throwIfAborted();
        completed += to - from + 1;
        if (completed === size || completed % (16 * blockSize) === 0)
          progress('Received ' + completed + '/' + size + ' ' + kind + ' bytes');
      }
    } catch (error) {
      group.abort(error);
    }
  }
  if (context.nativeArchive !== undefined) {
    ensure(kind === 'native', 'expected native archive');
    await readArchive(context.nativeArchive, archive, signal);
    signal.throwIfAborted();
    completed = size;
    fresh.length = 0;
    progress('Read ' + size + ' retained native bytes for verification');
  }
  while (fresh.length) {
    let ranges = fresh;
    for (let retry = 0; ranges.length; retry++) {
      const pass = { ranges, active: 0, deferred: [] };
      await Promise.all(Array.from({ length: limit }, () => worker(pass, retry)));
      signal.throwIfAborted();
      ranges = pass.deferred;
      if (ranges.length) {
        progress('Deferred ' + ranges.length + ' ' + kind + ' ranges, retry ' + (retry + 1) + '/2');
        try {
          await pause(1000 * 2 ** retry, undefined, { signal });
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
      }
    }
  }
  ensure(completed === size, 'incomplete transfer');
  // The native decoder checks the same digest before reading either member.
  // Keep both paths single-pass over the ZIP and re-select only after validation.
  let payload = archive;
  if (kind === 'native') {
    payload = decodeNativeZip(archive, { size_in_bytes: size, digest, runId, attempt, commit, previous, node });
  } else {
    ensure('sha256:' + createHash('sha256').update(archive).digest('hex') === digest, 'GitHub archive digest');
  }
  ensure(valid(await select()), 'selection changed during download');
  signal.throwIfAborted();
  return { payload, signal };
}

// The caller owns archive-specific validation and extraction. Never write a
// member or a partial ZIP to the supplied directory.
export async function receiveArtifactZip(input, get = capture) {
  const { payload } = await receive(input, get, 'artifact');
  return payload;
}

export async function receiveNative(input, get = capture) {
  const { directory } = input;
  const {
    payload: { meta, body },
    signal,
  } = await receive(input, get, 'native');
  // The caller supplies an exclusive staging directory. It verifies the complete
  // inventory and publishes it as a single unit after the native runtime check.
  for (const [name, data] of [
    ['NATIVE.json', meta],
    ['runtime.tgz', body],
  ])
    await writeFile(join(directory, name), data, { flag: 'wx', mode: 0o600, signal, flush: true });
}
