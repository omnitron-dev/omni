import { log } from '@xec-sh/kit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OutputCommand, prepareCommandOutput } from '../../src/cli/output-command.js';
import { finishJsonModeGuard } from '../../src/commands/output.js';
import { registerTelemetryReset } from '../../src/commands/telemetry-reset.js';
import { resetEnvCache } from '../../src/shared/env-config.js';

const client = vi.hoisted(() => ({ service: vi.fn(), disconnect: vi.fn() }));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: () => client }));
const service = { previewReset: vi.fn(), resetHistory: vi.fn(), resetReceipt: vi.fn() };
const review = 'd6b9ebe9-88db-44d4-870e-a9ff5e52fc2d';
const receiptCommand = 'omnitron telemetry reset --scope both --receipt ' + review;
const identity = { controller: 'controller-1', database: 'omnitron' };
const preview = {
  ...identity, scope: 'both', review, expiresAt: '2030-04-01T00:10:00.000Z',
  targets: [{ kind: 'metrics', bytes: 1048576 }, { kind: 'logs', bytes: 2097152 }],
};
const receipt = {
  ...identity, scope: 'both', completedAt: '2030-04-01T00:06:00.000Z',
  targets: preview.targets.map(({ kind, bytes }) => ({ kind, beforeBytes: bytes, afterBytes: 8192 })),
};
const exitCode = process.exitCode;
let stdout: string[], stderr: string[];

beforeEach(() => {
  process.exitCode = undefined;
  vi.stubEnv('OMNITRON_OUTPUT', undefined);
  resetEnvCache();
  client.service.mockResolvedValue(service);
  service.previewReset.mockResolvedValue(preview);
  service.resetHistory.mockResolvedValue(receipt);
  service.resetReceipt.mockResolvedValue(receipt);
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr.push(String(chunk)); return true; });
});

afterEach(() => {
  finishJsonModeGuard();
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  resetEnvCache();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function run(args: string[], json = true) {
  const program = new OutputCommand('omnitron').exitOverride().option('--json');
  program.hook('preAction', (_root, action) => prepareCommandOutput(action));
  registerTelemetryReset(program);
  await program.parseAsync(['telemetry', 'reset', ...args, ...(json ? ['--json'] : [])], { from: 'user' });
  finishJsonModeGuard();
}

it.each(['metrics', 'logs', 'both'])('previews %s by default and with --dry-run', async scope => {
  const expected = { ...preview, scope, targets: preview.targets.filter(t => scope === 'both' || t.kind === scope) };
  service.previewReset.mockResolvedValue(expected);
  await run(['--scope', scope]);
  await run(['--scope', scope, '--dry-run']);
  expect(client.service.mock.calls).toEqual([['OmnitronTelemetry'], ['OmnitronTelemetry']]);
  expect(service.previewReset.mock.calls).toEqual([[{ scope }], [{ scope }]]);
  expect(service.resetHistory).not.toHaveBeenCalled();
  expect(service.resetReceipt).not.toHaveBeenCalled();
  expect(stdout.map(line => JSON.parse(line))).toEqual(Array(2).fill({ ok: true, data: expected }));
  expect(stderr).toEqual([]);
  expect(client.disconnect).toHaveBeenCalledTimes(2);
});

it('passes only the requested scope and one exact review, without refreshing it', async () => {
  const expected = { ...receipt, scope: 'logs', targets: receipt.targets.slice(1) };
  service.resetHistory.mockResolvedValue(expected);
  await run(['--scope', 'logs', '--review', review]);
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(service.resetHistory).toHaveBeenCalledExactlyOnceWith({ scope: 'logs', review });
  expect(service.resetReceipt).not.toHaveBeenCalled();
  expect(JSON.parse(stdout.join(''))).toEqual({ ok: true, data: expected });
  expect(stderr).toEqual([]);
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it.each(['metrics', 'logs', 'both'])('reads only the stored receipt for %s and the original UUID', async scope => {
  const expected = { ...receipt, scope, targets: receipt.targets.filter(t => scope === 'both' || t.kind === scope) };
  service.resetReceipt.mockResolvedValue(expected);
  await run(['--scope', scope, '--receipt', review]);
  expect(service.resetReceipt).toHaveBeenCalledExactlyOnceWith({ scope, review });
  expect(service.resetHistory).not.toHaveBeenCalled();
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(JSON.parse(stdout.join(''))).toEqual({ ok: true, data: expected });
  expect(stderr).toEqual([]);
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it.each(['missing', 'mismatched scope', 'connection lost'])('keeps an unavailable receipt unconfirmed (%s)', async scenario => {
  if (scenario === 'connection lost') client.service.mockRejectedValueOnce(new Error('Connection lost.'));
  else service.resetReceipt.mockResolvedValueOnce(scenario === 'missing' ? null : { ...receipt, scope: 'metrics' });
  await run(['--scope', 'both', '--receipt', review]);
  expect(service.resetReceipt).toHaveBeenCalledTimes(scenario === 'connection lost' ? 0 : 1);
  expect(service.resetHistory).not.toHaveBeenCalled();
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(stdout).toEqual([]);
  expect(JSON.parse(stderr.join(''))).toMatchObject({
    ok: false, outcome: 'unknown', scope: 'both', receiptCommand, error: expect.stringContaining(receiptCommand),
  });
  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it('offers a read-only follow-up after a lost reply and then shows the recorded completion time', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  const success = vi.spyOn(log, 'success').mockImplementation(() => {});
  vi.spyOn(log, 'info').mockImplementation(() => {});
  service.resetHistory.mockRejectedValueOnce(new Error('Request timed out.'));
  await run(['--scope', 'both', '--review', review], false);
  expect(error).toHaveBeenCalledWith(expect.stringContaining(receiptCommand));
  expect(success).not.toHaveBeenCalled();
  expect(service.resetReceipt).not.toHaveBeenCalled();
  process.exitCode = undefined;
  await run(['--scope', 'both', '--receipt', review], false);
  expect(success).toHaveBeenCalledWith(expect.stringContaining(receipt.completedAt));
  expect(service.resetHistory).toHaveBeenCalledOnce();
  expect(service.resetReceipt).toHaveBeenCalledExactlyOnceWith({ scope: 'both', review });
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(process.exitCode ?? 0).toBe(0);
});

it('shows the scope, covered data, expiry and exact confirmation before showing the size change', async () => {
  const info = vi.spyOn(log, 'info').mockImplementation(() => {});
  const success = vi.spyOn(log, 'success').mockImplementation(() => {});
  await run(['--scope', 'both'], false);
  const output = info.mock.calls.flat().join(' ');
  for (const text of ['Preview only', identity.controller, identity.database, 'metrics', 'logs', 'all apps',
    'synced copies', 'Audit records', 'files', 'queued entries', preview.expiresAt,
    'omnitron telemetry reset --scope both --review ' + review]) expect(output).toContain(text);
  expect(success).not.toHaveBeenCalled();
  info.mockClear();
  await run(['--scope', 'both', '--review', review], false);
  expect(success).toHaveBeenCalledWith(expect.stringContaining(receipt.completedAt));
  expect(info.mock.calls.flat().join(' ')).toContain('1.0MB → 8.0KB');
});

it.each([
  ['--scope', 'all'], ['--scope', 'both', '--review', 'yes'], ['--scope', 'metrics', '--review', review.toUpperCase()],
  ['--scope', 'logs', '--dry-run', '--review', review],
  ['--scope', 'logs', '--receipt', 'invalid'], ['--scope', 'metrics', '--receipt', review, '--dry-run'],
  ['--scope', 'both', '--receipt', review, '--review', review],
])('rejects invalid input before connecting (%s %s)', async (...args) => {
  await run(args);
  expect(client.service).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(stderr.join(''))).toMatchObject({ ok: false, outcome: 'not-started' });
});

it.each([
  ['--review', review], ['--scope', 'logs', '--scope', 'both'],
  ['--scope', 'logs', '--review', review, '--review', review], ['--scope', 'both', 'extra'],
  ['--scope', 'both', '--receipt', review, '--receipt', review],
])('refuses missing or ambiguous arguments (%s %s)', async (...args) => {
  await expect(run(args)).rejects.toMatchObject({ exitCode: 1 });
  expect(client.service).not.toHaveBeenCalled();
});

it('refuses a preview for another scope before revealing its review', async () => {
  await run(['--scope', 'metrics']);
  expect(stdout).toEqual([]);
  expect(stderr.join('')).not.toContain(review);
  expect(process.exitCode).toBe(1);
  expect(service.resetHistory).not.toHaveBeenCalled();
});

it('stops before reset if the connected backend lacks the telemetry service', async () => {
  client.service.mockRejectedValueOnce(new Error('Unknown service OmnitronTelemetry'));
  await run(['--scope', 'both', '--review', review]);
  expect(client.service).toHaveBeenCalledExactlyOnceWith('OmnitronTelemetry');
  expect(service.resetHistory).not.toHaveBeenCalled();
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(JSON.parse(stderr.join(''))).toMatchObject({ ok: false, outcome: 'not-started' });
  expect(process.exitCode).toBe(1);
});

it.each(['lost reply', 'wrong scope', 'incomplete targets'])('never retries an unconfirmed reset (%s)', async scenario => {
  if (scenario === 'lost reply') service.resetHistory.mockRejectedValueOnce(new Error('Socket closed during RPC'));
  else service.resetHistory.mockResolvedValueOnce(scenario === 'wrong scope'
    ? { ...receipt, scope: 'metrics' } : { ...receipt, targets: receipt.targets.slice(0, 1) });
  await run(['--scope', 'both', '--review', review]);
  expect(service.resetHistory).toHaveBeenCalledOnce();
  expect(service.resetReceipt).not.toHaveBeenCalled();
  expect(service.previewReset).not.toHaveBeenCalled();
  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(stdout).toEqual([]);
  expect(JSON.parse(stderr.join(''))).toMatchObject({ ok: false, error: expect.stringMatching(/Do not repeat/), outcome: 'unknown', receiptCommand });
  expect(process.exitCode).toBe(1);
});
