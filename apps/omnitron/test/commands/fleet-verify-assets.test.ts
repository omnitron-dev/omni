import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fleetVerifyAssetsCommand, type VerifyAssetOptions } from '../../src/commands/fleet-verify-assets.js';

const mock = vi.hoisted(() => ({ verify: vi.fn(), output: vi.fn(), error: vi.fn() }));
vi.mock('../../src/services/verify-static-assets.js', () => ({ verifyLocalAssets: mock.verify }));
vi.mock('../../src/commands/output.js', () => ({ emitError: mock.error, emitJson: mock.output }));
const initial = process.exitCode;
let base: string, options: VerifyAssetOptions;
beforeEach(async () => {
  vi.resetAllMocks();
  process.exitCode = undefined;
  base = await mkdtemp(join(tmpdir(), 'asset-inputs-'));
  options = { local: true, request: join(base, 'request'), receipt: join(base, 'receipt'),
    requestSha256: 'a'.repeat(64), receiptSha256: 'b'.repeat(64) };
  await writeFile(options.request, 'original\n');
  await writeFile(options.receipt, 'response\n');
  mock.output.mockReturnValue(true);
});
afterEach(async () => {
  process.exitCode = initial;
  await rm(base, { recursive: true, force: true });
});

it('passes exact bytes and external review pins, returning only the observation', async () => {
  mock.verify.mockResolvedValue({ verified: true });
  await fleetVerifyAssetsCommand(options);
  expect(mock.verify.mock.calls).toEqual([[{ request: Buffer.from('original\n'), receipt: Buffer.from('response\n'),
    requestSha256: options.requestSha256, receiptSha256: options.receiptSha256 }]]);
  expect(mock.output).toHaveBeenCalledWith({ verified: true });
  expect(mock.error).not.toHaveBeenCalled();
});

it.each(['nonlocal', 'link', 'absent', 'pending'])('fails closed on %s without fallback or repeat', async fault => {
  if (fault === 'nonlocal') options.local = false;
  if (fault === 'link') { const alias = join(base, 'alias'); await symlink(options.request, alias); options.request = alias; }
  if (fault === 'absent') await rm(options.receipt);
  if (fault === 'pending') mock.verify.mockRejectedValue(Error('Publication pending'));
  await fleetVerifyAssetsCommand(options);
  expect(process.exitCode).toBe(1);
  expect(mock.verify).toHaveBeenCalledTimes(fault === 'pending' ? 1 : 0);
  expect(mock.error).toHaveBeenCalledOnce();
  expect(mock.output).not.toHaveBeenCalled();
});
