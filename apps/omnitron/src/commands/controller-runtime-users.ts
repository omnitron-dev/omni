import fs from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';

/** Run as the independent supervisor. Check only the dedicated service
 * account. Retain no arguments, paths, mappings or descriptor targets. */
export function requireUnusedRuntime(uid: number, artifact: string) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || !(uid > 0) || !/^[a-f0-9]{64}$/.test(artifact))
    throw Error('Missing independent runtime observer');
  const check = (value: Buffer | string) => {
    if (value.includes(artifact)) throw Error('The old runtime is still referenced');
  };
  const ids = () => fs.readdirSync('/proc').filter(p => /^[1-9]\d*$/.test(p) &&
    fs.statSync('/proc/' + p).uid === uid).sort();
  const life = (pid: string) => {
    const value = readProcessLifetime(Number(pid));
    if (value.state !== 'alive' || !value.identity) throw Error('Stale process observation');
    return value.identity;
  };
  const initial = ids();
  if (initial.length < 3 || initial.length > 4096) throw Error('Incomplete process observation');
  const before = initial.map(life);
  for (const id of initial) {
    const base = '/proc/' + id;
    for (const file of ['exe', 'cwd', 'root']) check(fs.readlinkSync(base + '/' + file));
    for (const file of ['maps', 'cmdline', 'mountinfo']) check(fs.readFileSync(base + '/' + file));
    for (const fd of fs.readdirSync(base + '/fd')) check(fs.readlinkSync(base + '/fd/' + fd));
  }
  if (!same(initial, ids()) || !same(before, initial.map(life))) throw Error('Unstable process inventory');
}
