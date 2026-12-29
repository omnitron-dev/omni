import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import type { FleetStaticAssetReceipt, LocalStaticAssetRequest } from '../shared/dto/static-assets.js';
import { assetRequest } from './fleet-static-assets.js';
import { verifiedAssetReceipt } from './static-carry-forward.js';

/** The two hashes come from the same approved deployment record, never from the pool being inspected. */
export type LocalAssetProof = {
  request: Uint8Array;
  requestSha256: string;
  receipt: Uint8Array;
  receiptSha256: string;
};

function decode(raw: Uint8Array, expected: string): unknown {
  if (!(raw instanceof Uint8Array) || raw.length > 4 * 1024 * 1024 || typeof expected !== 'string')
    throw Error('Invalid asset evidence');
  const copy = Buffer.from(raw);
  if (createHash('sha256').update(copy).digest('hex') !== expected) throw Error('Asset evidence digest mismatch');
  return parseStrict(copy);
}

export function checkedLocalAssetProof({ request, requestSha256, receipt, receiptSha256 }: LocalAssetProof) {
  const input = decode(request, requestSha256) as LocalStaticAssetRequest;
  if (!input || Object.keys(input).sort().join(',') !== 'owner,sources') throw Error('Expected a local asset request');
  const checked = assetRequest({ ...input, nodeId: 'local' });
  const reply = decode(receipt, receiptSha256) as { ok: boolean; data: FleetStaticAssetReceipt };
  if (reply?.ok !== true || !reply.data || Object.keys(reply).sort().join(',') !== 'data,ok')
    throw Error('Expected the successful JSON publication receipt');
  const pool = verifiedAssetReceipt(checked, JSON.stringify(reply.data));
  if (!isDeepStrictEqual(reply.data, { ...pool, owner: checked.owner, nodeId: 'local' }))
    throw Error('Asset publication identity mismatch');
  return { checked, pool, requestSha256, receiptSha256 };
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs)
    throw Error('Asset pool changed during observation');
}

/** The caller supplies the canonical root from the receipt. Tests use a private directory. */
export async function observeAssetPool(root: string, proof: ReturnType<typeof checkedLocalAssetProof>) {
  const { pool, checked, requestSha256, receiptSha256 } = proof;
  const owner = dirname(root), manifest = join(owner, 'manifest.json'), pending = join(owner, 'pending.json');
  const stable = new Map<string, BigIntStats>();
  const idle = async () => {
    try { await lstat(pending); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    throw Error('Asset publication is pending');
  };
  if (await realpath(root) !== root) throw Error('Unexpected asset pool alias');
  stable.set(owner, await lstat(owner, { bigint: true }));
  await idle();

  const regular = async (file: string) => {
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw Error('Expected a private regular asset inode');
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      unchanged(stat, await handle.stat({ bigint: true }));
      stable.set(file, stat);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  const metadata = await regular(manifest);
  let raw: Buffer;
  try { raw = await metadata.readFile(); }
  finally { await metadata.close(); }
  if (createHash('sha256').update(raw).digest('hex') !== pool.manifestSha256)
    throw Error('Asset pool manifest no longer matches publication');
  const record = parseStrict(raw) as {
    schema: number; owner: unknown; files: Record<string, { sha256: string; bytes: number }>;
  };
  if (record?.schema !== 1 || !isDeepStrictEqual(checked.owner, record.owner) || !record.files ||
      typeof record.files !== 'object' || Array.isArray(record.files) || Object.keys(record.files).length !== pool.files)
    throw Error('Invalid asset pool manifest');
  for (const source of checked.sources) {
    for (const [name, hash] of Object.entries(source.files)) {
      if (!Object.hasOwn(record.files, name) || record.files[name]?.sha256 !== hash)
        throw Error('Reviewed asset inventory differs from publication');
    }
  }
  let files = 0, bytes = 0;
  const visit = async (dir: string, prefix: string) => {
    const state = await lstat(dir, { bigint: true });
    if (!state.isDirectory() || (state.mode & 0o027n) !== 0o005n) throw Error('Invalid public asset directory');
    stable.set(dir, state);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name, file = join(dir, entry.name);
      if (name.length > 1024 || !/^[a-zA-Z0-9_@+-][a-zA-Z0-9._@+-]*$/.test(entry.name))
        throw Error('Invalid public asset name');
      if (entry.isDirectory()) {
        await visit(file, name + '/');
        continue;
      }
      const expected = Object.hasOwn(record.files, name) && record.files[name];
      if (!entry.isFile() || !expected || !Number.isSafeInteger(expected.bytes) || expected.bytes < 0)
        throw Error('Unexpected public asset');
      const handle = await regular(file);
      try {
        const stat = stable.get(file)!;
        if ((stat.mode & 0o226n) !== 0o004n || stat.size !== BigInt(expected.bytes))
          throw Error('Asset size or permissions changed');
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        if (hash.digest('hex') !== expected.sha256) throw Error('Published asset content changed');
      } finally { await handle.close(); }
      files++;
      bytes += expected.bytes;
    }
  };
  await visit(root, '');
  if (files !== pool.files || bytes !== pool.bytes) throw Error('Incomplete public asset inventory');
  // No lease or recovery here. Detect replacement, concurrent writes and late additions, then sample intent again.
  for (const [file, state] of stable) unchanged(state, await lstat(file, { bigint: true }));
  await idle();
  if (await realpath(root) !== root) throw Error('Asset pool changed during observation');
  return { verified: true, owner: checked.owner, nodeId: checked.nodeId, requestSha256, receiptSha256,
    manifestSha256: pool.manifestSha256, files, bytes };
}

/** Verify only the storage snapshot. The caller binds the machine, release provenance and gateway separately. */
export async function verifyLocalAssets(input: LocalAssetProof) {
  const proof = checkedLocalAssetProof(input);
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      (process.env['OMNITRON_HOME'] && process.env['OMNITRON_HOME'] !== join(userInfo().homedir, '.omnitron')))
    throw Error('Local asset verification requires the enrolled Linux host administrator and default instance');
  return observeAssetPool(proof.pool.assetsRoot, proof);
}
