import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExecutionEngine } from '@xec-sh/core';
import { publishLocalAssets } from '../../src/operations.js';
import { immutableAssetsRoot, verifiedAssetReceipt } from '../../src/services/static-carry-forward.js';

const owner = { project: 'sample', stack: 'prod', app: 'api' };
const digest = 'a'.repeat(64);
const source = { binding: 'site', releaseId: 'release-1', manifestSha256: digest, artifactSha256: digest, files: { 'asset.js': digest } };
const request = { owner, sources: [source] };
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  vi.stubEnv('OMNITRON_HOME', undefined);
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  vi.spyOn(process, 'getuid').mockReturnValue(0);
  vi.spyOn(process, 'geteuid').mockReturnValue(0);
  vi.spyOn(ExecutionEngine.prototype, 'execute').mockRejectedValue(Error('private-sentinel'));
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([{ nodeId: 'local' }, { host: 'localhost' }, { account: 'some-user' }, { storage: '/tmp/example' },
  { sources: [{ ...source, root: '/tmp/example' }] }, { sources: [{ ...source, files: { '../other.js': digest } }] }])(
  'rejects an untrusted local operation %# before running Xec', async extra => {
    await expect(publishLocalAssets({ ...request, ...extra })).rejects.toThrow(/accepts only|Invalid/);
    expect(ExecutionEngine.prototype.execute).not.toHaveBeenCalled();
  });

it('refuses a non-Linux host, a different account or an instance override before taking the machine lease', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  await expect(publishLocalAssets(request)).rejects.toThrow(/Linux host administrator/);
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  vi.mocked(process.getuid!).mockReturnValueOnce(1000);
  await expect(publishLocalAssets(request)).rejects.toThrow(/Linux host administrator/);
  vi.mocked(process.geteuid!).mockReturnValueOnce(1000);
  await expect(publishLocalAssets(request)).rejects.toThrow(/Linux host administrator/);
  vi.stubEnv('OMNITRON_HOME', '/other/instance');
  await expect(publishLocalAssets(request)).rejects.toThrow(/default instance/);
  expect(ExecutionEngine.prototype.execute).not.toHaveBeenCalled();
});

it('preserves a missing lease refusal without sending raw transport output to the caller', async () => {
  vi.stubEnv('PRIVATE_FIXTURE', 'private-sentinel');
  await expect(publishLocalAssets(request)).rejects.toThrow(/^Could not verify the node and acquire the machine deployment lease\. Publication is unconfirmed\./);
  expect(ExecutionEngine.prototype.execute).toHaveBeenCalledOnce();
  const [command] = vi.mocked(ExecutionEngine.prototype.execute).mock.calls[0]!;
  expect(command).toMatchObject({ adapter: 'local', envMode: 'replace', shell: false, cwd: '/' });
  expect(JSON.stringify(command)).not.toContain('private-sentinel');
});

it('requires an exact owner and distinct URL counts on both publication paths', () => {
  const input = { owner, sources: [{ root: '/old', files: source.files }, { root: '/new', files: source.files }] };
  const receipt = { assetsRoot: immutableAssetsRoot(owner), manifestSha256: digest, files: 3, bytes: 3, added: 0, reused: 1 };
  expect(verifiedAssetReceipt(input, JSON.stringify({ ...receipt, raw: 'sentinel' }))).toEqual(receipt);
  for (const drift of [{ assetsRoot: '/other' }, { reused: 2 }, { bytes: -1 }, { manifestSha256: null }])
    expect(() => verifiedAssetReceipt(input, JSON.stringify({ ...receipt, ...drift }))).toThrow(/Invalid immutable asset/);
});
