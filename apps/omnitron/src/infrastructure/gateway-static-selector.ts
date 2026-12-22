import { randomUUID } from 'node:crypto';
import { access, constants, lstat, mkdir, open, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';

const build = /^[a-f0-9]{16}$/;
const current = /^current-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/;

async function optional<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function directory(path: string) {
  const st = await lstat(path);
  if (!st.isDirectory() || (st.mode & 0o022) !== 0 || (st.uid !== 0 && st.uid !== process.getuid?.()) ||
      await realpath(path) !== path) throw Error('Unsafe gateway build directory');
}

// The publisher must be able to replace the link and open its parent for fsync.
// Check the receiver's actual access without creating a probe or taking the lock.
async function reviewPublicationAccess(root: string, locks: string, file: string) {
  await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  const parent = await optional(() => lstat(locks));
  if (!parent) return;
  if (!parent.isDirectory() || (parent.mode & 0o077) || parent.uid !== process.getuid?.())
    throw Error('Unsafe gateway lock directory');
  const lock = await optional(() => lstat(file));
  if (!lock) {
    await access(locks, constants.W_OK | constants.X_OK);
    return;
  }
  if (!lock.isFile() || lock.nlink !== 1 || (lock.mode & 0o022) || lock.uid !== process.getuid?.())
    throw Error('Unsafe gateway lock file');
  await access(file, constants.R_OK | constants.W_OK);
}

/** The same lock as GatewayHandoff.adopt. A partial adoption owns the link too:
 * seeing the old direct symlink is insufficient when the live slot is already published. */
export async function selectDirectGatewayBuild(root: string, link: string, digest?: string) {
  if (!current.test(link) || link.length > 230 || (digest !== undefined && !build.test(digest)))
    throw Error('Invalid gateway selector or build');
  const suffix = link.slice('current-'.length);
  const live = 'live-' + suffix, path = join(root, link);
  const locks = join(root, '.gateway-locks'), file = join(locks, live + '.lock');
  const inspect = async () => {
    const previous = await optional(() => readlink(path));
    if ((previous !== undefined && !build.test(previous)) ||
        await optional(() => lstat(join(root, live))) || await optional(() => lstat(join(root, 'routes-' + suffix))))
      throw Error('This gateway is reserved for generation handoff. Direct publication refused');
    return previous;
  };
  if (digest === undefined) {
    if (await optional(() => lstat(root))) {
      await directory(root);
      await inspect();
      await reviewPublicationAccess(root, locks, file);
    }
    return { link, mode: 'direct' as const };
  }
  await directory(root);
  await mkdir(locks, { recursive: true, mode: 0o700 });
  return withKernelFileLock(file, async () => {
    await directory(root);
    const previous = await inspect();
    await directory(join(root, digest));
    if (previous !== digest) {
      const temp = join(root, '.' + randomUUID());
      await symlink(digest, temp);
      try { await rename(temp, path); }
      finally { await optional(() => unlink(temp)); }
    }
    const dir = await open(root, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
    if (await inspect() !== digest) throw Error('Gateway selection could not be confirmed');
    return { link, digest, mode: 'direct' as const };
  });
}
