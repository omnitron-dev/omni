import { Buffer } from 'node:buffer';
import { inboxIdPattern } from '../commands/system-delivery-site.js';
import { shellEscape } from '../shared/shell-escape.js';
import { knownPairLocation, pairJournalRoot as root } from '../shared/system-pair-diagnostic.js';

type Read = (command: string) => Promise<{ code: number; stdout: string; stderr: string }>;

// Old supervisors retain an optional, private refusal with no attempt ID.
// Only project a single exact host review and revision under the Fleet lease.
// This is never a receipt, a reason to retry, or an input to service selection.
export async function readPrepareDiagnostic(hostReview: string, revision: number, read: Read): Promise<string | undefined> {
  if (!/^[0-9a-f]{64}$/.test(hostReview) || !Number.isSafeInteger(revision) || revision < 1) return undefined;
  const run = async (...args: string[]) => {
    const reply = await read(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C', ...args].map(shellEscape).join(' '));
    if (reply.code !== 0 || reply.stderr !== '' || Buffer.byteLength(reply.stdout) > 1024)
      throw Error('No confirmed preparation diagnostic');
    return reply.stdout.replace(/\n$/, '');
  };
  if (await run('/usr/bin/realpath', '-e', '--', root) !== root ||
      await run('/usr/bin/stat', '-c', '%u:%a:%F', '--', root) !== '0:700:directory') return undefined;
  const prefix = 'refusal-' + hostReview + '-';
  const list = () => run('/usr/bin/find', root, '-maxdepth', '1', '-name', prefix + '*.json', '-printf', '%f\\n');
  const name = await list();
  if (!name.startsWith(prefix) || !name.endsWith('.json') || !inboxIdPattern.test(name.slice(prefix.length, -5))) return undefined;
  const file = root + '/' + name;
  const identity = () => run('/usr/bin/stat', '-c', '%u:%a:%F:%h:%s:%d:%i:%z', '--', file);
  const before = await identity();
  const size = Number(/^0:600:regular file:1:([1-9]\d{0,3}):\d+:\d+:.+$/.exec(before)?.[1]);
  if (!Number.isInteger(size) || size > 1024) return undefined;
  const text = await run('/usr/bin/head', '-c', '1025', '--', file);
  if (Buffer.byteLength(text) !== size || before !== await identity() || name !== await list()) return undefined;
  const location: unknown = JSON.parse(text)?.location;
  if (!knownPairLocation(location) || text !== JSON.stringify({ operation: 'prepare', hostReview, revision, location })) return undefined;
  return location;
}
