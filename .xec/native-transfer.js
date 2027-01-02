// GitHub's artifact ID is immutable within an attempt. Keep bytes private until a
// second selection and the ZIP digest agree. No mutation is retried.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { Writable } from 'node:stream';
import timers from 'node:timers/promises';
import { lstat, open, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { $ } from '@xec-sh/core';
import { decodeNativeZip, maxZip } from './native-zip.js';

class Refusal extends Error {}
class InterruptedGet extends Refusal {
  constructor() { super('GET failed'); }
}
function ensure(ok, reason) {
  if (!ok) throw new Refusal('GitHub artifact: ' + reason);
}
const width = 6,
  blockSize = 1024 ** 2;
// Capture binary bytes in a bounded private Writable, never as decoded stdout,
// and give Xec no stderr destination or sensitive argument.
async function capture(root, argv, signal, max, destination, transfer) {
  const output = [],
    controller = new AbortController();
  // A whole ZIP may take longer than a single range. Bound inactivity
  // separately while the original receive deadline covers all requests.
  const idleMs = 300_000, reportStep = 16 * blockSize;
  let bytes = 0, idle, nextReport = reportStep;
  const stalled = () => controller.abort(new Refusal('archive GET stalled'));
  function watch() {
    clearTimeout(idle);
    idle = setTimeout(stalled, idleMs);
    idle.unref?.();
  }
  function checkTransfer() {
    signal.throwIfAborted();
    ensure(bytes <= max, 'response too large');
    controller.signal.throwIfAborted();
  }
  const sink = new Writable({
    write(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > max) controller.abort();
      else if (destination) {
        destination.set(chunk, bytes - chunk.length);
        if (chunk.length && idle && !signal.aborted && !controller.signal.aborted) watch();
        if (bytes >= nextReport && bytes < max) {
          nextReport = (Math.floor(bytes / reportStep) + 1) * reportStep;
          transfer.progress('Received ' + bytes + '/' + max + ' native bytes');
        }
      } else output.push(Buffer.from(chunk));
      done();
    },
  });
  function interrupted() {
    // A partial or otherwise failed body is not an empty transport outage.
    ensure(!destination || bytes === 0, 'interrupted archive response');
    throw new InterruptedGet();
  }
  let result;
  try {
    if (destination) watch();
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
      timeout: destination ? transfer.timeoutMs : idleMs,
      nothrow: true,
      throwOnNonZeroExit: false,
    });
  } catch (error) {
    checkTransfer();
    if (destination && error?.name === 'AbortError') throw new Refusal('archive GET cancelled');
    interrupted();
  } finally {
    clearTimeout(idle);
    idle = undefined;
  }
  checkTransfer();
  if (destination) {
    ensure(!result.aborted && !result.signal, 'archive GET cancelled');
    if (result.exitCode !== 0) interrupted();
    ensure(sink.writableFinished && bytes === destination.length, 'archive length mismatch');
    return destination;
  }
  if (result.exitCode !== 0 || result.signal || result.aborted || !sink.writableFinished) interrupted();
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

async function receive({ root, repo, artifact, context, evidence, select, timeoutMs, progress, fullGet }, get, kind) {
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
  const route = 'repos/' + repo + '/actions/artifacts/' + id + '/zip';
  const fresh = Array.from({ length: Math.ceil(size / blockSize) }, (_, i) => i * blockSize);
  let completed = 0,
    limit = width;
  const wait = async ms => {
    try {
      await timers.setTimeout(ms, undefined, { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    signal.throwIfAborted();
  };
  async function readRange(from, to, refresh = false) {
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
      ...(refresh ? ['-H', 'Cache-Control: no-cache'] : []),
      '-H',
      'Range: bytes=' + from + '-' + to,
      route,
    ];
    const bytes = await get(root, args, signal, to - from + 1 + 65536);
    signal.throwIfAborted();
    sliceReply(bytes, { from, to }, size).copy(archive, from);
  }
  // Only one stranded native block is eligible. Reconfirm the original ID
  // before requesting uncached ranges from the very same GitHub endpoint.
  // At most four serial pieces, plus one split of a failed piece (six GETs
  // total). Neither a verified prefix nor a malformed response is replayed.
  async function repairNative(from, to) {
    await wait(4000);
    ensure(valid(await select(signal)), 'selection changed during download');
    signal.throwIfAborted();
    progress('Recovering the remaining ' + (to - from + 1) + ' native bytes after checking the artifact');
    const step = Math.ceil((to - from + 1) / 4);
    let split = false;
    for (let first = from; first <= to; first += step) {
      const last = Math.min(first + step - 1, to);
      try {
        await readRange(first, last, true);
      } catch (error) {
        signal.throwIfAborted();
        if (split || first === last || !(error instanceof InterruptedGet)) throw error;
        split = true;
        await wait(8000);
        const middle = first + Math.floor((last - first + 1) / 2);
        await readRange(first, middle - 1, true);
        await readRange(middle, last, true);
      }
    }
  }
  async function worker(pass, retry) {
    try {
      // An outage must not generate one failed request per block in the archive.
      // At most one window of missing ranges can accumulate before backoff.
      while (pass.ranges.length && pass.active < limit && pass.active + pass.deferred.length < width) {
        // With one slot left, a single worker would consume the entire
        // untouched tail before any retry. Only the fresh queue survives
        // the outer loop, so always drain a retry pass completely.
        if (retry === 0 && pass.deferred.length === width - 1) break;
        signal.throwIfAborted();
        const from = pass.ranges.shift(),
          to = Math.min(size, from + blockSize) - 1;
        pass.active++;
        try {
          await readRange(from, to);
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof InterruptedGet)) throw error;
          if (retry < 2) {
            // Retire excess workers as their reads finish. A verified range
            // never enters the retry queue.
            limit = Math.max(2, Math.ceil(limit / 2));
            pass.deferred.push(from);
            continue;
          }
          // One stranded range can otherwise waste an entire large download.
          // Keep the original deadline, including any native suffix repair.
          const length = to - from + 1;
          if (completed + length !== size || completed * 10 < size * 9 || length < 2) throw error;
          const middle = from + Math.floor(length / 2);
          progress('Reading the remaining ' + length + ' ' + kind + ' bytes in two ranges');
          let remaining = from;
          try {
            await readRange(from, middle - 1);
            remaining = middle;
            await readRange(middle, to);
          } catch (halfError) {
            signal.throwIfAborted();
            if (kind !== 'native' || remaining === to || !(halfError instanceof InterruptedGet)) throw halfError;
            await repairNative(remaining, to);
          }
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
  } else if (kind === 'native' && fullGet === true && get === capture) {
    // Stream straight into the same bounded ZIP buffer. Only a transport
    // failure before any bytes arrived may use the shared range deadline.
    const args = ['api', '--hostname', 'github.com', '--method', 'GET', '-H', 'Accept-Encoding: identity', route];
    try {
      await capture(root, args, signal, size, archive, { timeoutMs, progress });
      signal.throwIfAborted();
      completed = size;
      fresh.length = 0;
      progress('Received ' + size + '/' + size + ' native bytes');
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof InterruptedGet)) throw error;
      ensure(valid(await select(signal)), 'selection changed during download');
      signal.throwIfAborted();
      progress('Native GET failed before any bytes arrived, trying verified ranges');
    }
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
        await wait(1000 * 2 ** retry);
      }
    }
  }
  ensure(completed === size, 'incomplete transfer');
  // The native decoder checks the same digest before reading either member.
  // The final re-selection after validation is mandatory even after a repair.
  let payload = archive;
  if (kind === 'native') {
    payload = decodeNativeZip(archive, { size_in_bytes: size, digest, runId, attempt, commit, previous, node });
  } else {
    ensure('sha256:' + createHash('sha256').update(archive).digest('hex') === digest, 'GitHub archive digest');
  }
  ensure(valid(await select(signal)), 'selection changed during download');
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
