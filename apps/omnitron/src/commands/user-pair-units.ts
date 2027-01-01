import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readServiceDefinition } from './service-definition.js';
import { readOwnedServiceBytes } from './service-record.js';
import { renderSystemdUnit, unitPathFor } from './service-units.js';
import { replaceReviewedUnit } from './systemd-pair.js';

/**
 * Trusted, receiver-local observations made under the outer operation lease.
 * Identity includes the registered account, boot and manager lifetime, groups,
 * service paths, workload and maintenance fence. This is not an RPC argument.
 * The stop receipt also attests the empty native groups and application drain.
 */
export interface UserPairFence {
  signal: AbortSignal;
  inspect(): {
    manager: string; hostReview: string; ownerUnitSha256: string; guardianUnitSha256: string;
    stopped?: { action: 'apply' | 'restore'; review: string; commandId: string };
  };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

/** Accept only the canonical pair, changing the two sealed paths per role.
 * The token covers the full original and replacement. Deriving both images
 * from either one avoids keeping another copy of the service environment. */
export function userPairUnits(fence: UserPairFence, instance: string, hostReview: string,
  original: string, replacement: string, action: string, review?: string) {
  const { homedir, uid } = os.userInfo();
  const directory = path.dirname(unitPathFor('linux', 'user', homedir));
  const anchor = () => {
    const d = lstatSync(directory, { bigint: true });
    if (realpathSync(directory) !== directory || !d.isDirectory() || d.uid !== BigInt(uid) || (d.mode & 0o022n))
      throw Error('Unsafe user service directory');
    return d.dev + ':' + d.ino;
  };
  const root = anchor();
  const pairs = (['owner', 'backend'] as const).map(role => {
    const file = unitPathFor('linux', 'user', homedir, role === 'owner');
    const read = () => {
      const bytes = readOwnedServiceBytes(file, uid, 128 * 1024);
      const body = bytes.toString('utf8');
      if (!Buffer.from(body).equals(bytes)) throw Error('Malformed user unit');
      return body;
    };
    const d = readServiceDefinition(read(), 'linux', 'user', path.basename(file), homedir);
    if (d.home !== instance || d.role !== role || !d.environment['PATH']) throw Error('Foreign user unit');
    const image = (artifact: string) => {
      const release = path.join(instance, 'runtime/releases', artifact), workdir = path.join(release, 'packages/0');
      return renderSystemdUnit({ scope: 'user', execPath: path.join(release, 'node'), workdir,
        entryPath: path.join(workdir, 'dist/daemon/managed-entry.js'), path: d.environment['PATH']!,
        args: [role], nodeArgs: [], environment: { OMNITRON_HOME: instance }, stderrLog: '',
        ...(role === 'owner' && { restart: false, forceKill: false }) });
    };
    return { role, read, before: image(original), after: image(replacement) };
  });
  const approved = { ...fence.inspect() };
  if (!digest(approved.manager) || approved.hostReview !== hostReview) throw Error('User manager or host approval changed');
  const binding = sha(JSON.stringify(['linux-user-pair-v1', uid, directory, root, approved.manager,
    pairs.map(p => [p.role, sha(p.before), sha(p.after)])]));
  const writing = action === 'apply' || action === 'restore';
  const commandId = approved.stopped?.commandId;
  function count() {
    fence.signal.throwIfAborted();
    if (anchor() !== root) throw Error('User unit directory changed');
    const evidence = fence.inspect();
    const unitHashes = [evidence.ownerUnitSha256, evidence.guardianUnitSha256];
    if (evidence.manager !== approved.manager || evidence.hostReview !== hostReview ||
        (writing && (!digest(commandId) || evidence.stopped?.commandId !== commandId ||
          evidence.stopped.action !== action || evidence.stopped.review !== review)))
      throw Error('Missing or changed user manager and stop evidence');
    let prefix = 0;
    for (const [i, pair] of pairs.entries()) {
      const body = pair.read();
      if (sha(body) !== unitHashes[i]) throw Error('User unit observation changed');
      if (body === pair.after && i === prefix) prefix++;
      else if (body !== pair.before) throw Error('Unconfirmed user unit image or order');
    }
    return prefix;
  }
  let progress = count();
  const check = () => {
    if (count() !== progress) throw Error('User unit pair changed during publication');
    fence.signal.throwIfAborted();
  };
  return {
    binding, commandId, check,
    get progress() { return progress; },
    step() {
      check();
      if (!writing) throw Error('Cannot change units during inspection');
      const forward = action === 'apply';
      const p = pairs[forward ? progress : progress - 1];
      if (!p) throw Error('Already at the reviewed user unit boundary');
      replaceReviewedUnit(directory, p.role, forward ? p.before : p.after, forward ? p.after : p.before);
      progress += forward ? 1 : -1;
      check();
    },
  };
}
