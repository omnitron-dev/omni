import { createHash } from 'node:crypto';
import { constants, lstat, open, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { GATEWAY_STATIC_ROOT } from '../services/static-carry-forward.js';
import { gatewayUploadPath, stageGatewayBuild } from './gateway-static-selector.js';

export const MAX_GATEWAY_UPLOAD_BYTES = 512 * 1024 * 1024;

interface GatewayRecipient { tree: string; uid: string; gid: string }
interface GatewayTransfer extends GatewayRecipient { bytes: string; upload: string }

/** Created by the controller only after matching the installed receiver's
 * terminal refusal against the exact request. A lost reply is never one. */
export class GatewayPublicationRefused extends Error {
  constructor(readonly archive: string, message = 'Gateway upload refused') {
    super(message);
    this.name = 'GatewayPublicationRefused';
  }
}

function recipient(archive: string, options: GatewayRecipient) {
  const uid = process.getuid?.(), gid = process.getgid?.();
  if (!uid || !gid || uid !== process.geteuid?.() || gid !== process.getegid?.() ||
      String(uid) !== options.uid || String(gid) !== options.gid)
    throw Error('Gateway receiver differs from the registered application account');
  if (![archive, options.tree].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))
    throw Error('Invalid gateway archive or tree digest');
  return { uid, gid };
}

async function privateDirectory(account: { uid: number; gid: number }, optional = false) {
  const root = GATEWAY_STATIC_ROOT, locks = join(root, '.gateway-locks');
  const base = await lstat(root);
  if (!base.isDirectory() || ![0, account.uid].includes(base.uid) || (base.mode & 0o022) ||
      await realpath(root) !== root) throw Error('Unsafe gateway build directory');
  const parent = await lstat(locks, { bigint: true }).catch(error => {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!parent) return undefined;
  if (!parent.isDirectory() || parent.uid !== BigInt(account.uid) || parent.gid !== BigInt(account.gid) ||
      (parent.mode & 0o7777n) !== 0o700n || await realpath(locks) !== locks)
    throw Error('Unsafe gateway upload directory');
  return [base.dev, base.ino, parent.dev, parent.ino].join(':');
}

/** Request the upload through the installed service CLI before sending bytes.
 * A node without this command cannot silently fall back to an SSH-owned file. */
export async function probeGatewayUpload(archive: string, options: GatewayRecipient) {
  const account = recipient(archive, options);
  await privateDirectory(account, true);
  const result = await stageGatewayBuild(GATEWAY_STATIC_ROOT, archive, options.tree);
  await privateDirectory(account);
  return { ...result, ...account };
}

export async function receiveGatewayUpload(archive: string, options: GatewayTransfer, input: AsyncIterable<unknown> = process.stdin) {
  const account = recipient(archive, options);
  const bytes = Number(options.bytes);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_GATEWAY_UPLOAD_BYTES || String(bytes) !== options.bytes)
    throw Error('Invalid gateway upload size');
  const file = gatewayUploadPath(GATEWAY_STATIC_ROOT, options.upload);
  const parent = await privateDirectory(account);
  try {
    return await stageUpload(archive, options, input, account, file, parent, bytes);
  } catch (error) {
    // Only a known rejection before publication can be reviewed for retry.
    // A partial build, unknown metadata or changed directory remains ambiguous.
    if (await privateDirectory(account) !== parent) throw error;
    const destination = join(GATEWAY_STATIC_ROOT, archive.slice(0, 16));
    for (const path of [destination, destination + '.delivered']) {
      try { await lstat(path); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      throw error;
    }
    throw Object.assign(Error('Gateway upload refused before publication', { cause: error }), {
      code: 'GATEWAY_UPLOAD_REFUSED', details: { archive, tree: options.tree, upload: options.upload },
    });
  }
}

/** The service opens its own new file under the host lease. Keep its descriptor
 * until staging and cleanup finish, so a replacement cannot reuse its inode. */
async function stageUpload(archive: string, options: GatewayTransfer, input: AsyncIterable<unknown>,
  account: { uid: number; gid: number }, file: string, parent: string | undefined, bytes: number) {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const owned = async () => {
      const descriptor = await handle.stat({ bigint: true });
      if (await privateDirectory(account) !== parent) throw Error('Gateway upload directory changed');
      const current = await lstat(file, { bigint: true }).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!current) return undefined;
      if (current.dev !== descriptor.dev || current.ino !== descriptor.ino ||
          !current.isFile() || current.uid !== BigInt(account.uid) || current.gid !== BigInt(account.gid) ||
          (current.mode & 0o7777n) !== 0o600n || current.nlink !== 1n)
        throw Error('Unsafe gateway upload');
      return current;
    };
    try {
      if ((await owned())?.size !== 0n) throw Error('Gateway upload changed before receipt');
      const hash = createHash('sha256');
      let received = 0;
      for await (const chunk of input) {
        if (!Buffer.isBuffer(chunk) || chunk.length > bytes - received)
          throw Error('Invalid or oversized gateway upload');
        received += chunk.length;
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (received !== bytes || hash.digest('hex') !== archive) throw Error('Gateway upload size or digest mismatch');
      await handle.sync();
      if ((await owned())?.size !== BigInt(bytes)) throw Error('Gateway upload changed during receipt');
      const result = await stageGatewayBuild(GATEWAY_STATIC_ROOT, archive, options.tree, options.upload);
      if (!result.ready) throw Error('Gateway staging is unconfirmed');
      return { ...result, ...account };
    } finally {
      // Successful staging removes the archive. A short stream or a build
      // published concurrently can leave our own upload behind.
      if (await owned()) await unlink(file);
    }
  } finally { await handle.close(); }
}
