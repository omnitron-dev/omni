import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

// A single vault read keeps a rotation from combining two credential generations.
// Restrict the grammar to unquoted, portable curl netrc tokens.
function render(value: string | null): string {
  let record: unknown;
  try {
    record = value && JSON.parse(value);
  } catch {
    // A parser error can contain a fragment of its input.
  }
  const token = (x: unknown): x is string =>
    typeof x === 'string' && /^[\x21-\x7e]{1,1024}$/.test(x) && !/["#\\]/.test(x);
  if (!record || typeof record !== 'object' || !('user' in record) || !('password' in record) ||
      !token(record.user) || record.user.includes(':') || !token(record.password))
    throw Error('Expected a vault record with a user and password suitable for netrc');
  return '# Omnitron health probe v1\nmachine localhost login ' + record.user + ' password ' + record.password + '\n';
}

/** Accept only the exact single-account representation emitted by syncProbeNetrc. */
export function validateProbeNetrc(bytes: Buffer): void {
  const match = /^# Omnitron health probe v1\nmachine localhost login (\S+) password (\S+)\n$/.exec(bytes.toString('utf8'));
  if (!match || !bytes.equals(Buffer.from(render(JSON.stringify({ user: match[1], password: match[2] })))))
    throw Error('Invalid probe account file');
}

async function directory(dir: string, create: boolean) {
  if (create) {
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & (create ? 0o077 : 0o022)))
    throw Error('Expected an owner-controlled probe directory');
  return stat;
}

/** A directory bind mount follows atomic replacement. A file bind would pin the old inode. */
export async function syncProbeNetrc(home: string, name: string, read: () => Promise<string | null>) {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) || !path.isAbsolute(home) || !process.getuid)
    throw Error('Use a lowercase probe name and an absolute POSIX controller home');
  await directory(home, false);
  const root = path.join(home, 'probe-netrc');
  const target = path.join(root, name);
  const file = path.join(target, 'health.netrc');
  await directory(root, true);
  // This private staging directory also serializes vault reads for the same
  // destination. Never reclaim a preexisting writer's staging directory.
  const staging = path.join(root, '.' + name + '.pending');
  const temp = path.join(staging, 'health.netrc');
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    const before = await directory(target, true);
    const entries = await fs.readdir(target);
    if (entries.length && (entries.length !== 1 || entries[0] !== 'health.netrc'))
      throw Error('Probe directory contains unmanaged entries');
    const inspect = async () => {
      const stat = await fs.lstat(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stat) return undefined;
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 ||
          stat.size > 4096 || !(await fs.readFile(file, 'utf8')).startsWith('# Omnitron health probe v1\n'))
        throw Error('Refusing to replace an unmanaged probe file');
      return stat;
    };
    const previous = await inspect();
    const data = render(await read());
    const output = await fs.open(temp, 'wx', 0o600);
    try {
      await output.writeFile(data);
      await output.sync();
    } finally {
      await output.close();
    }
    const after = await directory(target, false);
    const current = await inspect();
    if (before.dev !== after.dev || before.ino !== after.ino || (after.mode & 0o077) ||
        previous?.ino !== current?.ino || previous?.ctimeMs !== current?.ctimeMs)
      throw Error('Probe destination changed during provisioning');
    await fs.rename(temp, file);
    const dir = await fs.open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
    return target;
  } finally {
    await fs.rm(temp, { force: true });
    await fs.rmdir(staging);
  }
}
