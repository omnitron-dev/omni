// GitHub Actions produces flat, streamed ZIPs. Never extract a member path.
// Each caller supplies an independent allowlist, after verifying the archive digest.
import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
function check(ok, reason) {
  if (!ok) throw Error('Invalid GitHub ZIP: ' + reason);
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const maxZip = 160 * 1024 ** 2;
const maxTgz = maxZip + 1024 ** 2;
export function decodeActionsZip(bytes, limits, totalLimit, signal) {
  const expected = limits.size;
  check(Buffer.isBuffer(bytes) && expected > 0 && expected <= 128, 'member inventory');
  signal?.throwIfAborted();
  const u16 = (p) => bytes.readUInt16LE(p),
    u32 = (p) => bytes.readUInt32LE(p);
  const u64 = (p) => {
    const n = bytes.readBigUInt64LE(p);
    check(n <= BigInt(maxTgz), 'ZIP64 limit');
    return Number(n);
  };
  const e = bytes.length - 22;
  check(e > 0 && bytes.length <= maxZip && u32(e) === 0x06054b50 && u32(e + 4) === 0 && !u16(e + 20), 'ZIP end');
  let count = u16(e + 10),
    size = u32(e + 12),
    offset = u32(e + 16),
    end = e;
  check(u16(e + 8) === count, 'split archive');
  if (e >= 76 && u32(e - 20) === 0x07064b50) {
    end = e - 76;
    check(
      !u32(e - 16) &&
        u64(e - 12) === end &&
        u32(e - 4) === 1 &&
        u32(end) === 0x06064b50 &&
        u64(end + 4) === 44 &&
        !u32(end + 16) &&
        !u32(end + 20) &&
        u64(end + 24) === expected &&
        u64(end + 32) === expected &&
        (count === 65535 || count === expected) &&
        (size === 0xffffffff || size === u64(end + 40)) &&
        (offset === 0xffffffff || offset === u64(end + 48)),
      'ZIP64 end'
    );
    count = expected;
    size = u64(end + 40);
    offset = u64(end + 48);
  }
  check(count === expected && offset + size === end && size <= 2048 * count, 'central directory');
  // ZIP64 extension only for explicit sentinel fields. Arbitrary alternate
  // names, link metadata, file comments and encrypted members are unsupported.
  function expand(pos, len, fields) {
    const keys = Object.keys(fields).filter((k) => fields[k] === 0xffffffff);
    if (!keys.length) {
      check(len === 0, 'unexpected extra field');
      return fields;
    }
    check(len === 4 + keys.length * 8 && u16(pos) === 1 && u16(pos + 2) === len - 4, 'ZIP64 extra field');
    keys.forEach((k, i) => {
      fields[k] = u64(pos + 4 + 8 * i);
    });
    return fields;
  }
  const entries = [];
  const remaining = new Map(limits);
  let p = offset, total = 0;
  for (let i = 0; i < count; i++) {
    check(p + 46 <= end && u32(p) === 0x02014b50 && !u16(p + 32) && !u16(p + 34), 'central record');
    const flags = u16(p + 8),
      method = u16(p + 10),
      nl = u16(p + 28),
      ext = u16(p + 30),
      attrs = u32(p + 38);
    check(nl > 0 && nl <= 255 && p + 46 + nl + ext <= end, 'central member bounds');
    const name = bytes.subarray(p + 46, p + 46 + nl);
    const key = name.toString('utf8');
    const limit = remaining.get(key);
    check(remaining.delete(key) && name.equals(Buffer.from(key)), 'unexpected or duplicate name');
    check(
      (flags & ~0x80e) === 0 &&
        (method === 8 || (method === 0 && !(flags & 6))) &&
        !(attrs & 0x418) &&
        [0, 8].includes(attrs >>> 28) &&
        !((attrs >>> 16) & 0o6000),
      'file flags, type or mode'
    );
    const { plain, packed, at } = expand(p + 46 + nl, ext, {
      plain: u32(p + 24),
      packed: u32(p + 20),
      at: u32(p + 42),
    });
    total += plain;
    check(
      plain > 0 &&
        plain <= limit &&
        total <= totalLimit &&
        packed > 0 &&
        packed <= maxZip &&
        (method === 8 || plain === packed),
      'member lengths'
    );
    entries.push({
      key,
      flags,
      method,
      name,
      plain,
      packed,
      at,
      crc: u32(p + 16),
      version: u16(p + 6),
      time: u32(p + 12),
    });
    p += 46 + nl + ext;
  }
  entries.sort((a, b) => a.at - b.at);
  check(p === end && entries[0].at === 0, 'unexpected directory or prefix');
  const result = new Map();
  for (const [i, entry] of entries.entries()) {
    signal?.throwIfAborted();
    const { key, flags, method, name, plain, packed, at, crc, version, time } = entry;
    const next = entries[i + 1]?.at ?? offset;
    check(
      at + 30 <= next &&
        u32(at) === 0x04034b50 &&
        u16(at + 4) === version &&
        u16(at + 6) === flags &&
        u16(at + 8) === method &&
        u32(at + 10) === time &&
        u16(at + 26) === name.length &&
        bytes.subarray(at + 30, at + 30 + name.length).equals(name),
      'local header'
    );
    const nl = at + 30 + name.length,
      len = u16(at + 28),
      data = nl + len;
    const local = expand(nl, len, { plain: u32(at + 22), packed: u32(at + 18) });
    let tail = data + packed;
    check(tail <= next, 'overlap');
    if (flags & 8) {
      check(
        [0, plain].includes(local.plain) && [0, packed].includes(local.packed) && [0, crc].includes(u32(at + 14)),
        'streamed lengths'
      );
      if ([16, 24].includes(next - tail)) {
        check(u32(tail) === 0x08074b50, 'descriptor signature');
        tail += 4;
      }
      check(
        u32(tail) === crc &&
          ((next - tail === 12 && u32(tail + 4) === packed && u32(tail + 8) === plain) ||
            (next - tail === 20 && u64(tail + 4) === packed && u64(tail + 12) === plain)),
        'descriptor'
      );
    } else
      check(tail === next && u32(at + 14) === crc && local.plain === plain && local.packed === packed, 'local lengths');
    const input = bytes.subarray(data, data + packed);
    let output = input;
    if (method === 8) {
      const z = inflateRawSync(input, { maxOutputLength: plain, info: true });
      check(z.engine.bytesWritten === packed, 'trailing DEFLATE input');
      output = z.buffer;
    }
    check(output.length === plain && crc32(output) === crc, 'member integrity');
    result.set(key, output);
  }
  return result;
}

// Both the GitHub ZIP digest and the inner native receipt are required before publication.
export function decodeNativeZip(bytes, pin) {
  const { commit, previous, attempt, node } = pin;
  check(bytes.length === pin.size_in_bytes && 'sha256:' + sha(bytes) === pin.digest, 'GitHub archive digest');
  const files = decodeActionsZip(bytes, new Map([['runtime.tgz', maxTgz], ['NATIVE.json', 16384]]), maxTgz + 16384);
  const result = { body: files.get('runtime.tgz'), meta: files.get('NATIVE.json') };
  const proof = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(result.meta));
  check(typeof proof?.runtime === 'string' && /^[a-f0-9]{64}$/.test(proof.runtime), 'proof runtime');
  check(['arm64', 'x64'].includes(proof.arch), 'architecture');
  const exact = {
    schema: 1,
    commit,
    previous,
    runId: pin.runId,
    attempt,
    node: 'v' + node,
    runtime: proof.runtime,
    platform: 'linux',
    arch: proof.arch,
    archive: sha(result.body),
    bytes: result.body.length,
  };
  // This is precisely the format emitted by .xec/native-artifact.mjs.
  check(result.meta.equals(Buffer.from(JSON.stringify(exact, null, 2) + '\n')), 'noncanonical or mismatched proof');
  return { ...result, proof };
}
