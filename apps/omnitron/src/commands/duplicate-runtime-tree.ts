import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

// The immutable installation can be on another filesystem. Refuse a mount
// inside the upload even for a bind of another directory on the same device.
export function noMounts(stage: string) {
  const lines = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  if (lines.pop() !== '' || !lines.length) throw Error('Incomplete mount inventory');
  for (const line of lines) {
    const fields = line.split(' ');
    for (const raw of [fields[3], fields[4]]) {
      const file = raw?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      if (!file?.startsWith('/') || file === stage || file.startsWith(stage + '/'))
        throw Error('Mounted or unverifiable receiver input');
    }
  }
}

// Only remove names known to both audited copies, including empty directories
// (not part of protocol 1). A later addition cannot be swept up recursively.
export function duplicates(source: string, installed: string, retired?: number) {
  const device = fs.lstatSync(source, { bigint: true }).dev;
  const cutoff = retired === undefined ? null : BigInt(retired) * 1_000_000n;
  let bytes = 0n;
  const names = [''];
  const cleanup: (() => void)[] = [];
  for (const name of names) {
    const file = path.join(source, name), copy = path.join(installed, name);
    const a = fs.lstatSync(file, { bigint: true }), b = fs.lstatSync(copy, { bigint: true });
    bytes += a.size;
    if (cutoff !== null && (a.ctimeNs > cutoff || names.length > 65_536 ||
        a.uid !== BigInt(process.getuid!()) || b.dev !== device || bytes > 1024n ** 3n ||
        a.isDirectory() && (a.mode & 0o700n) !== 0o700n))
      throw Error('Changed, unwritable or oversized staging copy');
    if (names.length > 1_000_000 || a.dev !== device || a.mode !== b.mode || a.uid !== b.uid ||
        (a.dev === b.dev && a.ino === b.ino)) throw Error('Unconfirmed receiver duplicate');
    if (a.isDirectory()) {
      const list = fs.readdirSync(file).sort();
      if (!same(list, fs.readdirSync(copy).sort())) throw Error('Different installed inventory');
      for (const child of list) names.push(path.join(name, child));
    } else if (a.nlink !== 1n || b.nlink !== 1n || a.size !== b.size) throw Error('Shared receiver entry');
    cleanup.push(() => {
      if (cutoff !== null && fs.realpathSync.native(path.dirname(file)) !== path.dirname(file))
        throw Error('Redirected interrupted installation');
      const now = fs.lstatSync(file, { bigint: true });
      if (now.ino !== a.ino || now.dev !== a.dev || now.mode !== a.mode || now.uid !== a.uid ||
          (!a.isDirectory() && now.ctimeNs !== a.ctimeNs)) throw Error('Receiver input changed');
      if (a.isDirectory()) fs.rmdirSync(file);
      else fs.unlinkSync(file);
    });
  }
  return cleanup.reverse();
}
