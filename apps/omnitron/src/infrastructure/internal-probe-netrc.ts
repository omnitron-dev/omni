import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import { validateProbeNetrc } from '../commands/probe-netrc.js';
import { OMNITRON_HOME } from '../config/defaults.js';

const file = 'health.netrc';
const directoryFlags = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;
const fileFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const identity = (st: BigIntStats) => [String(st.ino), String(st.birthtimeNs)];
const unchanged = (a: BigIntStats, b: BigIntStats) =>
  a.ino === b.ino && a.dev === b.dev && a.ctimeNs === b.ctimeNs;

function requireOwner(st: BigIntStats, mode: 0o600 | 0o700 | undefined) {
  if (!process.getuid || st.uid !== BigInt(process.getuid()) || st.ino <= 0n || st.birthtimeNs <= 0n ||
      (mode === undefined ? (st.mode & 0o022n) !== 0n : (st.mode & 0o7777n) !== BigInt(mode)) ||
      (mode === 0o600 ? !st.isFile() || st.nlink !== 1n || st.size > 4096n : !st.isDirectory()))
    throw Error('Unconfirmed probe ownership');
}

async function sourcePath(name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) throw Error('Invalid probe owner');
  const root = join(OMNITRON_HOME, 'probe-netrc');
  requireOwner(await lstat(OMNITRON_HOME, { bigint: true }), undefined);
  requireOwner(await lstat(root, { bigint: true }), 0o700);
  try { await lstat(join(root, '.' + name + '.pending')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return join(root, name);
    throw error;
  }
  throw Error('Probe synchronization is pending');
}

async function contents(handle: FileHandle, before: BigIntStats): Promise<Buffer> {
  const data = Buffer.alloc(4097);
  const { bytesRead } = await handle.read(data, 0, data.length, 0);
  if (BigInt(bytesRead) !== before.size || !unchanged(before, await handle.stat({ bigint: true })))
    throw Error('Probe file changed while reading');
  return data.subarray(0, bytesRead);
}

type Access = 'reserve' | 'activate' | 'verify';
/** Pin the private directory and the regular file across all checks. Only a
 * newly allocated empty directory can receive a new, initially empty inode. */
async function withFile<T>(path: string, access: Access,
  work: (handle: FileHandle, st: BigIntStats, pin: string[][]) => Promise<T>) {
  if (await realpath(path) !== path) throw Error('Unconfirmed probe directory');
  const dir = await open(path, directoryFlags);
  try {
    // On the Linux recipient, use the open directory even if its path is renamed.
    const base = process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : path;
    const target = join(base, file);
    const reserve = access === 'reserve';
    if (reserve) {
      requireOwner(await dir.stat({ bigint: true }), undefined);
      if ((await readdir(base)).length) throw Error('Expected an empty probe allocation');
      await dir.chmod(0o700);
    }
    const handle = await open(target, fileFlags | (reserve ? constants.O_CREAT | constants.O_EXCL | constants.O_RDWR :
      access === 'activate' ? constants.O_RDWR : constants.O_RDONLY), 0o600);
    try {
      const folder = await dir.stat({ bigint: true });
      const st = await handle.stat({ bigint: true });
      requireOwner(folder, 0o700);
      requireOwner(st, 0o600);
      if ((await readdir(base)).length !== 1 || !unchanged(st, await lstat(target, { bigint: true })) ||
          !unchanged(folder, await lstat(path, { bigint: true }))) throw Error('Unconfirmed probe directory entries');
      const result = await work(handle, st, [identity(folder), identity(st)]);
      const current = await handle.stat({ bigint: true });
      requireOwner(current, 0o600);
      if ((access !== 'activate' && !unchanged(current, st)) || !unchanged(current, await lstat(target, { bigint: true })) ||
          !unchanged(folder, await lstat(path, { bigint: true })) || await realpath(path) !== path)
        throw Error('Probe identity changed during verification');
      if (reserve) await dir.sync();
      return result;
    } finally { await handle.close(); }
  } finally { await dir.close(); }
}

/** No account bytes or password-derived digest leave this owner. Only filesystem
 * identities enter the immutable allocation receipt. */
export async function internalProbeVolume(name: string, destination?: {
  path: string; access: Access; approve: (pin: string[][]) => string;
}): Promise<string | undefined> {
  try {
    const source = await sourcePath(name);
    return await withFile(source, 'verify', async (input, generation, sourceIdentity) => {
      const bytes = await contents(input, generation);
      try {
        validateProbeNetrc(bytes);
        if (!destination) return undefined;
        const { path, access, approve } = destination;
        return await withFile(path, access, async (output, st, targetIdentity) => {
          const receipt = approve([...sourceIdentity, [String(generation.ctimeNs)], ...targetIdentity]);
          if (access === 'reserve') {
            if (st.size !== 0n) throw Error('Probe file was not empty');
            return receipt;
          }
          if (access === 'activate' && st.size === 0n) {
            if (!unchanged(generation, await lstat(join(await sourcePath(name), file), { bigint: true })))
              throw Error('Probe source changed');
            await output.writeFile(bytes);
            await output.sync();
          }
          const copy = await contents(output, await output.stat({ bigint: true }));
          try {
            if (!copy.equals(bytes)) throw Error('Probe data differs');
          } finally { copy.fill(0); }
          await sourcePath(name);
          return receipt;
        });
      } finally { bytes.fill(0); }
    });
  } catch {
    throw Error('Cannot verify the private internal health probe');
  }
}
