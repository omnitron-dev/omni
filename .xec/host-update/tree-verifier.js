import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { releaseCommand } from '@xec-sh/ops/release';
import pin from './linux-fs.json' with { type: 'json' };

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = s => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.ctimeNs, s.mtimeNs];

export async function readInput(file, limit, signal) {
  if (!path.isAbsolute(file) || await fs.realpath(file) !== file) throw Error('Expected a physical file path');
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(limit))
      throw Error('Invalid inventory input');
    const bytes = await fd.readFile({ signal });
    if (BigInt(bytes.length) !== stat.size || !isDeepStrictEqual(identity(stat), identity(await fs.lstat(file, { bigint: true }))) ||
        await fs.realpath(file) !== file) throw Error('Inventory input changed');
    return bytes;
  } finally { await fd.close(); }
}

// Only the controller's independently pinned Xec package supplies this code.
// Neither the candidate runtime nor paths on the recipient supply a reader.
export async function withTreeVerifier(archive, arch, consume, signal) {
  signal?.throwIfAborted();
  if (!['x64', 'arm64'].includes(arch)) throw Error('Unsupported Linux verifier architecture');
  const bytes = await readInput(archive, pin.bytes, signal);
  if (bytes.length !== pin.bytes || 'sha512-' + createHash('sha512').update(bytes).digest('base64') !== pin.integrity)
    throw Error('Linux filesystem release differs from its qualified archive');
  const work = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'receiver-'));
  try {
    const binary = 'verify-tree-' + arch;
    const files = ['index.js', 'tree.js', binary];
    await fs.writeFile(path.join(work, 'input.tgz'), bytes, { mode: 0o600, flag: 'wx', signal });
    await releaseCommand(work, 'tar', ['-xzf', './input.tgz', 'package/package.json',
      ...files.map(name => 'package/dist/' + name)], { signal, timeoutMs: 30_000,
      envMode: 'replace', env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
    const metadata = JSON.parse(await readInput(path.join(work, 'package/package.json'), 16384, signal));
    if (metadata.name !== '@xec-sh/linux-fs' || metadata.version !== pin.version || metadata.type !== 'module' ||
        metadata.exports?.['.']?.import !== './dist/index.js') throw Error('Wrong verifier release');
    const directory = path.join(work, 'package/dist');
    const packed = new Map();
    for (const name of files) {
      const content = await readInput(path.join(directory, name), 1024 * 1024, signal);
      if (sha256(content) !== pin.sha256[name]) throw Error('Unexpected Xec verifier member');
      packed.set(name, content);
    }
    const sdk = await import(pathToFileURL(path.join(directory, 'index.js')).href);
    if (sdk.linuxTreeVerifierPath(arch) !== path.join(directory, binary)) throw Error('Wrong verifier selection');
    const verifier = { name: metadata.name, version: pin.version, source: pin.source, integrity: pin.integrity,
      runId: pin.runId, attempt: pin.attempt, platform: 'linux', arch, sha256: pin.sha256[binary] };
    signal?.throwIfAborted();
    return await consume({ work, verifier, binary: packed.get(binary), describe: sdk.describeLinuxTree });
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

export function checkedTree(tree) {
  const expected = { schema: 1, sha256: tree?.sha256, entries: tree?.entries, bytes: tree?.bytes };
  if (typeof expected.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected.sha256) ||
      !Number.isSafeInteger(expected.entries) || expected.entries < 1 || expected.entries > 1_000_000 ||
      !Number.isSafeInteger(expected.bytes) || expected.bytes < 0 || !isDeepStrictEqual(tree, expected))
    throw Error('Invalid expected Linux tree');
  return expected;
}

// Require the raw process result. A transport timeout, a truncated stream or
// an uncertain outcome must never be interpreted as successful verification.
export function verifyTreeReply(tree, result) {
  const expected = checkedTree(tree);
  if (result?.ok !== true || result.exitCode !== 0 || result.signal != null || result.aborted || result.stderr !== '' ||
      result.stdout !== JSON.stringify(expected) + '\n')
    throw Error('No matching Linux tree confirmation');
  return expected;
}
