import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backendRecoverCommand, backendUpgradeCommand } from '../../src/commands/backend.js';

const api = vi.hoisted(() => ({ replace: vi.fn(), error: vi.fn(), connect: vi.fn(), recover: vi.fn(),
  inspectSource: vi.fn(), resumeSource: vi.fn(), existing: vi.fn(), info: vi.fn(),
  inspect: vi.fn(), fence: vi.fn(), adoption: vi.fn(), output: vi.fn(), installation: vi.fn() }));
vi.mock('../../src/daemon/backend-upgrade.js', () => ({ replaceBackend: api.replace, recoverBackend: api.recover }));
vi.mock('../../src/daemon/reviewed-backend-recovery.js', () => ({
  inspectCertifiedSource: api.inspectSource, resumeCertifiedSource: api.resumeSource,
  inspectInterruptedActivation: api.inspect, prepareReviewedBackendRecovery: api.fence, checkPreparedSourceAdoption: api.adoption,
}));
vi.mock('../../src/daemon/daemon-client.js', async original => ({
  ...await original<typeof import('../../src/daemon/daemon-client.js')>(), createDaemonClient: api.connect,
}));
vi.mock('../../src/commands/output.js', () => ({ emitJson: api.output, emitError: api.error, emitInfo: api.info, emitStep: vi.fn() }));
vi.mock('../../src/daemon/runtime-installation.js', () => ({
  RuntimeInstallation: { openReadOnly: api.installation, open: api.existing }, assertOrdinaryRecoveryAllowed: async () => undefined,
}));

const admission = { targetRuntimeHash: 'a'.repeat(64), backend: {
  pid: 123, controller: { ownerId: 'owner', controllerId: 'controller', epoch: 1 },
}, configuration: { registryDigest: 'b'.repeat(64), sha256: 'c'.repeat(64) }, backups: [] };
const good = { ok: true, data: { checked: true, admission } };
const previousExit = process.exitCode;
let directory: string;
let file: string;
beforeEach(async () => {
  vi.resetAllMocks();
  api.output.mockReturnValue(true);
  api.installation.mockResolvedValue(null);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-review-'));
  file = path.join(directory, 'review.json');
  api.connect.mockReturnValue({ status: async () => ({ execution: { handoffSupported: true } }),
    service: async () => ({ status: async () => ({}) }), disconnect: async () => undefined });
  api.replace.mockResolvedValue({ checked: true });
});
afterEach(async () => {
  process.exitCode = previousExit;
  await fs.rm(directory, { recursive: true, force: true });
});

const interrupted = { phase: 'prepared', writer: 'previous', previousProcess: 'dead', durable: true,
  originalTicket: true, held: false, markedPid: null, inFlight: 0, inventory: '1'.repeat(64) };

it('checks adoption only with the original runtime and never requests recovery during inspection', async () => {
  const source = { runtimeHash: '2'.repeat(64) };
  const fence = { preparedSource: true, activation: { previous: source.runtimeHash }, inventoryDigest: interrupted.inventory };
  const artifact = vi.fn().mockResolvedValue(source), close = vi.fn();
  api.inspect.mockResolvedValue(interrupted);
  api.fence.mockResolvedValue(fence);
  api.installation.mockResolvedValue({ artifact, close });
  await backendRecoverCommand(file, { check: true });
  expect(api.error).not.toHaveBeenCalled();
  expect(artifact).toHaveBeenCalledWith(source.runtimeHash);
  expect(api.adoption).toHaveBeenCalledWith(fence, source);
  expect(api.output).toHaveBeenCalledWith({ ...interrupted, previousAdoptionChecked: true });
  expect(close).toHaveBeenCalledOnce();
  expect(api.recover).not.toHaveBeenCalled();
});

it.each([{ held: true }, { durable: false }, { writer: 'candidate' }, { originalTicket: false },
  { previousProcess: 'unknown' }, { markedPid: 1024 }, { inFlight: 1 }])('only reports a blocked inspection for %o', async change => {
  api.inspect.mockResolvedValue({ ...interrupted, ...change });
  await backendRecoverCommand(file, { check: true });
  expect(api.output).toHaveBeenCalledWith(expect.objectContaining({ previousAdoptionChecked: false }));
  expect(api.fence).not.toHaveBeenCalled();
  expect(api.installation).not.toHaveBeenCalled();
  expect(api.recover).not.toHaveBeenCalled();
});

it('rejects an empty review instead of falling through to ordinary recovery', async () => {
  await backendRecoverCommand(file, { review: '' });
  expect(api.error).toHaveBeenCalledOnce();
  expect(api.recover).not.toHaveBeenCalled();
});

const sourceReview = { review: '1'.repeat(64), epoch: 18, ownerPid: 123 };

it('inspects the certified source through a read-only installation without requesting an activation', async () => {
  const installation = { close: vi.fn() };
  api.installation.mockResolvedValue(installation);
  api.inspectSource.mockResolvedValue(sourceReview);
  await backendRecoverCommand(undefined, { certifiedSource: true, check: true });
  expect(api.error).not.toHaveBeenCalled();
  expect(api.inspectSource).toHaveBeenCalledWith(installation);
  expect(api.output).toHaveBeenCalledWith(sourceReview);
  expect(installation.close).toHaveBeenCalledOnce();
  expect(api.existing).not.toHaveBeenCalled();
  expect(api.resumeSource).not.toHaveBeenCalled();
  expect(api.recover).not.toHaveBeenCalled();
});

it('submits one exact source review to the existing installation and requires live verification', async () => {
  const installation = { close: vi.fn() };
  api.existing.mockResolvedValue(installation);
  api.resumeSource.mockResolvedValue(sourceReview);
  api.output.mockReturnValue(false);
  await backendRecoverCommand(undefined, { certifiedSource: true, review: sourceReview.review });
  expect(api.error).not.toHaveBeenCalled();
  expect(api.existing).toHaveBeenCalledWith(undefined, { existing: true });
  expect(api.resumeSource).toHaveBeenCalledExactlyOnceWith(installation, sourceReview.review);
  expect(api.output).toHaveBeenCalledWith(sourceReview);
  expect(api.info).toHaveBeenCalledWith(expect.stringContaining('Verify live backend status'));
  expect(installation.close).toHaveBeenCalledOnce();
  expect(api.installation).not.toHaveBeenCalled();
  expect(api.recover).not.toHaveBeenCalled();
});

it('closes the installation on a lost activation reply without retrying', async () => {
  const installation = { close: vi.fn() };
  const lost = Error('Activation reply lost');
  api.existing.mockResolvedValue(installation);
  api.resumeSource.mockRejectedValue(lost);
  await backendRecoverCommand(undefined, { certifiedSource: true, review: sourceReview.review });
  expect(api.error).toHaveBeenCalledWith(lost);
  expect(api.resumeSource).toHaveBeenCalledOnce();
  expect(installation.close).toHaveBeenCalledOnce();
  expect(api.output).not.toHaveBeenCalled();
  expect(api.recover).not.toHaveBeenCalled();
});

it.each([
  {}, { review: '' }, { review: 'invalid' }, { check: true, review: '' }, { check: true, review: sourceReview.review },
  { check: true, currentState: true }, { certifiedCandidate: true, review: sourceReview.review },
  { check: true, checkpoint: 'unexpected' },
])('rejects ambiguous certified source arguments before opening any installation %o', async ({ checkpoint, ...options }) => {
  await backendRecoverCommand(checkpoint, { certifiedSource: true, ...options });
  expect(api.error).toHaveBeenCalledOnce();
  expect(api.existing).not.toHaveBeenCalled();
  expect(api.installation).not.toHaveBeenCalled();
  expect(api.recover).not.toHaveBeenCalled();
});

it('hands the saved check to the native supervisor with its original cancellation scope', async () => {
  await fs.writeFile(file, JSON.stringify(good), { mode: 0o600 });
  await backendUpgradeCommand(directory, { fromCheck: file });
  expect(api.error).not.toHaveBeenCalled();
  expect(api.replace).toHaveBeenCalledWith(directory, expect.objectContaining({ checkOnly: false, admission }));
});

it('repeats a passive check after a busy owner or an expired observation', async () => {
  api.replace.mockRejectedValueOnce(Error('Execution mutations have not settled'))
    .mockRejectedValueOnce(Object.assign(Error('request timeout'), { code: 408 }));
  await backendUpgradeCommand(directory, { check: true });
  expect(api.error).not.toHaveBeenCalled();
  expect(api.replace).toHaveBeenCalledTimes(3);
  expect(api.replace.mock.calls.every(([, options]) => options.checkOnly === true)).toBe(true);
  expect(api.connect).not.toHaveBeenCalled();
});

it.each([
  [true, Error('Planned execution owner or application inventory changed')],
  [false, Object.assign(Error('response lost'), { code: 408 })],
])('returns the first non-retryable result (check %s)', async (check, error) => {
  api.replace.mockRejectedValueOnce(error);
  await backendUpgradeCommand(directory, { check });
  expect(api.error).toHaveBeenCalledWith(error);
  expect(api.replace).toHaveBeenCalledOnce();
});

it.each([
  { ok: false, data: good.data },
  { ok: true, data: { ...good.data, checked: false } },
  { ok: true, data: { ...good.data, admission: { ...admission, targetRuntimeHash: undefined } } },
  { ok: true, data: { ...good.data, admission: { ...admission, backups: [{}] } } },
])('rejects an incomplete check before contacting the running controller', async invalid => {
  await fs.writeFile(file, JSON.stringify(invalid), { mode: 0o600 });
  await backendUpgradeCommand(directory, { fromCheck: file });
  expect(api.error).toHaveBeenCalledOnce();
  expect(api.connect).not.toHaveBeenCalled();
  expect(api.replace).not.toHaveBeenCalled();
});
