import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { immutableAssetsRoot } from '../../src/services/static-carry-forward.js';
import { checkedLocalAssetProof, observeAssetPool, verifyLocalAssets } from '../../src/services/verify-static-assets.js';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const owner = { project: 'site', stack: 'production', app: 'api' };
const old = 'retained.js', live = 'chunks/home.js', shared = 'shared.js';
const inventory = { [old]: 'one', [live]: 'two', [shared]: 'both' };
const raw = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const manifest = raw({ schema: 1, owner, files: Object.fromEntries(Object.entries(inventory).sort().map(
  ([name, value]) => [name, { sha256: sha(value), bytes: value.length }])) });
const sources = ['prior', 'current'].map((releaseId, i) => ({
  releaseId, manifestSha256: sha(releaseId), binding: 'web', artifactSha256: sha(releaseId + '.tgz'),
  files: i ? { [shared]: sha('both'), [live]: sha('two') } : { [shared]: sha('both') },
}));
const data = { nodeId: 'local', owner, assetsRoot: immutableAssetsRoot(owner), manifestSha256: sha(manifest),
  files: 3, bytes: 10, added: 1, reused: 1 };
const proof = (request = raw({ owner, sources }), receipt = raw({ ok: true, data })) =>
  ({ request, requestSha256: sha(request), receipt, receiptSha256: sha(receipt) });
let base: string, root: string;
const verify = (input = proof()) => observeAssetPool(root, checkedLocalAssetProof(input));

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'asset-observe-')));
  root = join(base, 'public');
  mkdirSync(join(root, 'chunks'), { recursive: true });
  for (const dir of [root, join(root, 'chunks')]) chmodSync(dir, 0o755);
  for (const [name, content] of Object.entries(inventory)) {
    writeFileSync(join(root, name), content);
    chmodSync(join(root, name), 0o444);
  }
  writeFileSync(join(base, 'manifest.json'), manifest);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

it('checks the entire pool twice without preparing or republishing, including retained and shared URLs', async () => {
  const stats = () => [base, root, join(base, 'manifest.json'), join(root, live)].map(file => {
    const state = statSync(file, { bigint: true });
    return [state.ino, state.mtimeNs, state.ctimeNs];
  });
  const before = stats();
  const result = await verify();
  expect(result).toEqual({ verified: true, owner, nodeId: 'local', manifestSha256: sha(manifest),
    files: 3, bytes: 10, requestSha256: proof().requestSha256, receiptSha256: proof().receiptSha256 });
  expect(await verify()).toEqual(result);
  expect(stats()).toEqual(before);
});

it.each(['requestSha256', 'receiptSha256'] as const)('compares independently pinned %s before inspecting the host', async key => {
  await expect(verifyLocalAssets({ ...proof(), [key]: sha('other') })).rejects.toThrow('digest');
});

it.each([{ owner: { ...owner, app: 'other' } }, { nodeId: 'registered' }, { assetsRoot: '/other' },
  { added: 2 }, { bytes: -1 }, { extra: 1 }])('refuses a mismatched or ambiguous receipt %#', change => {
  expect(() => checkedLocalAssetProof(proof(undefined, raw({ ok: true, data: { ...data, ...change } })))).toThrow();
});

it('requires a successful JSON envelope and rejects duplicate keys', () => {
  for (const receipt of [raw(data), raw({ ok: false, data }), Buffer.from('{"ok":false,"ok":true,"data":' + JSON.stringify(data) + '}')])
    expect(() => checkedLocalAssetProof(proof(undefined, receipt))).toThrow();
});

it.each(['missing', 'extra', 'changed', 'pending', 'alias', 'manifest', 'unreadable', 'pending-link'])(
  'refuses %s without repairing the pool', async fault => {
    const path = join(root, old), pending = join(base, 'pending.json');
    if (fault === 'missing') unlinkSync(path);
    if (fault === 'extra') writeFileSync(join(root, 'more.js'), 'extra');
    if (fault === 'changed') { unlinkSync(path); writeFileSync(path, 'bad', { mode: 0o444 }); }
    if (fault === 'pending') writeFileSync(pending, manifest);
    if (fault === 'pending-link') symlinkSync('absent', pending);
    if (fault === 'alias') { renameSync(path, join(base, old)); symlinkSync(join(base, old), path); }
    if (fault === 'manifest') writeFileSync(join(base, 'manifest.json'), Buffer.concat([manifest, Buffer.from(' ')]));
    if (fault === 'unreadable') chmodSync(path, 0o400);
    await expect(verify()).rejects.toThrow();
    if (fault === 'pending') expect(readFileSync(pending)).toEqual(manifest);
    if (fault === 'missing') expect(() => statSync(path)).toThrow();
  },
);

it('verifies all source hashes and total bytes independently of matching URL counts', async () => {
  const changed = sources.map(source => ({ ...source, files: { ...source.files, [shared]: sha('another') } }));
  await expect(verify(proof(raw({ owner, sources: changed })))).rejects.toThrow('inventory differs');
  await expect(verify(proof(undefined, raw({ ok: true, data: { ...data, bytes: 9 } })))).rejects.toThrow('Incomplete');
});
