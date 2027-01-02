import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { inboxIdPattern } from '../commands/system-delivery-site.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { KernelCatalogEntry } from '../shared/dto/kernel-catalog.js';
import { shellEscape } from '../shared/shell-escape.js';
import { receiverUploadRetirement, verifiedReceiver } from './fleet-receiver.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { DeployTarget } from './remote-deployer.service.js';

async function privateDirectory(dir: string) {
  const st = await fs.lstat(dir);
  return st.isDirectory() && st.uid === process.getuid!() && (st.mode & 0o7777) === 0o700 && await fs.realpath(dir) === dir;
}

// Only a hint for finding an existing receipt. Never let a directory scan
// approve bytes, choose the recipient or supply a remote path.
async function findReceipt(home: string, artifact: string, nodeId: string) {
  const catalog = path.join(home, 'system-receiver-inputs');
  if (!await privateDirectory(catalog).catch(() => false)) return undefined;
  let remaining = 128;
  for await (const item of await fs.opendir(catalog)) {
    if (--remaining < 0) break;
    if (!item.isDirectory() || !inboxIdPattern.test(item.name)) continue;
    const dir = path.join(catalog, item.name);
    try {
      if (!await privateDirectory(dir)) continue;
      const read = (file: string) => JSON.parse(readOwnedServiceBytes(path.join(dir, file), process.getuid!(), 16_384, true).toString('utf8'));
      const hint = read('verified.json');
      if (hint?.result?.receiverArtifact !== artifact || hint.request?.inboxId !== item.name ||
          hint.request.operation !== 'install' || read('manifest.json')?.nodeId !== nodeId) continue;
      const { manifest, review } = hint.request;
      if (typeof manifest === 'string' && typeof review === 'string') return { inboxId: item.name, manifest, review };
    } catch {
      // Incomplete and unrelated imports may coexist with a verified receiver.
      continue;
    }
  }
  return undefined;
}

type Read = (command: string) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Under the node lease, reuse only the exact archive of an acknowledged
 * passive install. Never pass the administrative directory to the service.
 * The installer still checks the opened descriptor and hashes all bytes. */
export async function retainedKernelArchive(target: DeployTarget, entry: KernelCatalogEntry, read: Read, home = OMNITRON_HOME) {
  if (target.username !== 'root' || !target.registrationId || !target.expectedHostFingerprint) return undefined;
  const recipient = stageFenceRecipient(target);
  const receipt = await findReceipt(home, entry.artifact, recipient.nodeId);
  if (!receipt) return undefined;
  const installed = await verifiedReceiver(receipt, home);
  if (!isDeepStrictEqual(installed.recipient, recipient) || !isDeepStrictEqual(installed.entry, entry))
    throw Error('Passive receiver differs from the registered kernel or recipient');

  const retirement = await receiverUploadRetirement(receipt, entry.artifact, home);
  const dir = '/root/.omnitron-receiver-' + receipt.inboxId;
  const file = dir + (retirement ? '/verify-tree' : '/runtime.tgz');
  const expect = async (output: string, ...argv: string[]) => {
    const result = await read(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C', ...argv].map(shellEscape).join(' '));
    if (result.code !== 0 || result.stderr !== '' || (result.stdout !== output && result.stdout !== output + '\n'))
      throw Error('Unconfirmed retained kernel archive');
  };
  await expect(['/root', dir, file].join('\n'), '/usr/bin/realpath', '-e', '--', '/root', dir, file);
  await expect('0:0:700:directory\n0:0:700:directory', '/usr/bin/stat', '-c', '%u:%g:%a:%F', '--', '/root', dir);
  if (retirement) {
    // A successful retirement leaves precisely the pinned verifier. In
    // depth-first order the first non-match must be the parent itself.
    await expect(dir, '/usr/bin/find', dir, '-depth', '-maxdepth', '1', '-name', 'verify-tree', '-type', 'f',
      '-uid', '0', '-gid', '0', '-links', '1', '-perm', '0500', '-size', '-1048577c', '-o', '-print', '-quit');
    await expect(retirement.verifier + '  ' + file, '/usr/bin/sha256sum', '--', file);
    retirement.confirm();
    return undefined; // Normal catalog transfer. Never replay a receiver install.
  }
  await expect('0:0:600:regular file:1:' + entry.bytes, '/usr/bin/stat', '-c', '%u:%g:%a:%F:%h:%s', '--', file);
  await expect(entry.archive + '  ' + file, '/usr/bin/sha256sum', '--', file);
  return file;
}
