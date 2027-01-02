import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { noMounts } from '../commands/duplicate-runtime-tree.js';
import { withExistingStageGuards } from '../commands/legacy-stage-fence.js';
import { serviceReadFlags } from '../commands/service-record.js';
import { DEFAULT_LEASE_TIMING } from '../services/node-deploy-lease.js';

const stat = (file: string) => fs.lstatSync(file, { bigint: true });
const local = (directory: string) => {
  if (![0xef53n, 0x58465342n, 0x9123683en].includes(fs.statfsSync(directory, { bigint: true }).type))
    throw Error('Unverified application filesystem');
};
function physical(directory: string) {
  const prefix = path.dirname(path.dirname(DEFAULT_LEASE_TIMING.dir));
  if (!directory.startsWith(prefix + '/') || fs.realpathSync.native(directory) !== directory)
    throw Error('Redirected application directory');
  for (let p = directory; p !== '/'; p = path.dirname(p)) {
    const s = stat(p);
    if (!s.isDirectory() || s.mode & 0o022n || (s.uid !== 0n && s.uid !== BigInt(process.getuid!())))
      throw Error('Unexpected deployment directory');
    if (p === prefix) break;
  }
  return stat(directory);
}

/** Cheap denial before hashing any application bytes. This never grants a
 * deletion: both existing locks are acquired again at the commit boundary. */
export function requireDeploymentGuards() {
  const { dir } = DEFAULT_LEASE_TIMING;
  physical(dir);
  for (const name of ['deploy.guard', 'deploy.execution.guard']) {
    const file = path.join(dir, name);
    if (!stat(file).isFile()) throw Error('Unexpected deployment guard');
    fs.accessSync(file, fs.constants.R_OK);
  }
}

/** Use only existing deployment locks. No permission change, remote command,
 * stale lease takeover or recovery is authorized by an archive confirmation. */
export function installationFence<T>(work: () => T): T {
  const { dir } = DEFAULT_LEASE_TIMING;
  const before = physical(dir);
  local(dir);
  return withExistingStageGuards(dir, Number(before.uid), () => {
    if (!same(before, physical(dir)) || ['deploy.lease', 'deploy.execution.json'].some(name =>
      fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }))) throw Error('Deployment is not settled');
    return work();
  });
}

type Stamp = { dev: bigint; ino: bigint; mode: bigint; change: bigint; directory: boolean };
function stamp(value: fs.BigIntStats): Stamp {
  if (value.uid !== BigInt(process.getuid!()) || (!value.isSymbolicLink() && value.mode & 0o022n) ||
      (value.isDirectory() ? (value.mode & 0o700n) !== 0o700n : value.nlink !== 1n || !value.isFile() && !value.isSymbolicLink()))
    throw Error('Unowned or shared application file');
  return { dev: value.dev, ino: value.ino, mode: value.mode, change: value.ctimeNs, directory: value.isDirectory() };
}
function checkEntry(value: fs.BigIntStats, before: Stamp, changed = false) {
  const actual = stamp(value);
  if (actual.dev !== before.dev || actual.ino !== before.ino || actual.mode !== before.mode ||
      (!changed && actual.change !== before.change)) throw Error('Application entry changed');
}

/** Retain a bounded list of names and inode stamps before the ordinary
 * immutable closure check. Never recurse into an unmeasured directory. */
export async function retiredTree(root: string, budget: { entries: number; bytes: number }) {
  const parent = path.dirname(root);
  const anchor = physical(parent);
  local(root);
  const entries = new Map<string, Stamp>();
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative);
    const value = await fs.promises.lstat(file, { bigint: true });
    const identity = stamp(value);
    if (value.dev !== anchor.dev || ++budget.entries > 200_000 || (budget.bytes += Number(value.size)) > 4 * 1024 ** 3 ||
        relative.length > 4096 || relative.split('/').length > 128) throw Error('Application inspection exceeds its budget');
    entries.set(relative, identity);
    if (identity.directory) {
      for await (const child of await fs.promises.opendir(file)) await visit(path.join(relative, child.name));
      checkEntry(await fs.promises.lstat(file, { bigint: true }), identity);
    }
  }
  await visit('');
  const check = () => {
    noMounts(path.dirname(path.dirname(parent)));
    if (!same(anchor, physical(parent))) throw Error('Application directory changed');
    checkEntry(stat(root), entries.get('')!);
  };
  const detach = () => {
    check();
    const privateRoot = fs.mkdtempSync(path.join(parent, '.retired-'));
    const detached = path.join(privateRoot, 'payload');
    const owned = stamp(stat(privateRoot));
    fs.renameSync(root, detached);
    checkEntry(stat(detached), entries.get('')!, true);
    // The canonical path is gone. Before any unlink recheck ALL immutable
    // names after the move. A failure leaves a private, non-launchable tree.
    return async () => {
      noMounts(privateRoot);
      checkEntry(physical(privateRoot), owned, true);
      for (const [relative, expected] of entries) {
        checkEntry(await fs.promises.lstat(path.join(detached, relative), { bigint: true }), expected, !relative);
      }
      // Descend via O_NOFOLLOW descriptors. Replacing a parent with a link
      // cannot redirect an unlink. Added names cause rmdir to fail, never rm -r.
      async function remove(base: string, name: string, relative: string): Promise<void> {
        const file = path.join(base, name);
        const expected = entries.get(relative);
        if (!expected) throw Error('Unexpected application file');
        checkEntry(stat(file), expected, !relative);
        if (!expected.directory) {
          fs.unlinkSync(file);
          return;
        }
        const child = fs.openSync(file, serviceReadFlags | fs.constants.O_DIRECTORY);
        try {
          checkEntry(fs.fstatSync(child, { bigint: true }), expected, !relative);
          const directory = '/proc/self/fd/' + child;
          for (const item of fs.readdirSync(directory)) {
            await remove(directory, item, path.join(relative, item));
            if (++processed % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          }
          checkEntry(stat(file), expected, true);
          fs.rmdirSync(file);
        } finally { fs.closeSync(child); }
      }
      let processed = 0;
      const fd = fs.openSync(privateRoot, serviceReadFlags | fs.constants.O_DIRECTORY);
      try {
        checkEntry(fs.fstatSync(fd, { bigint: true }), owned, true);
        await remove('/proc/self/fd/' + fd, 'payload', '');
        checkEntry(stat(privateRoot), owned, true);
        fs.rmdirSync(privateRoot);
      } finally { fs.closeSync(fd); }
    };
  };
  return { root, check, detach };
}
