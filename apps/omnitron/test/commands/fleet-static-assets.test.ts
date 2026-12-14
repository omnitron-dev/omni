import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleetPublishAssetsCommand } from '../../src/commands/fleet-static-assets.js';

const mock = vi.hoisted(() => ({
  publish: vi.fn(), local: vi.fn(), service: vi.fn(), disconnect: vi.fn(), available: vi.fn(),
  error: vi.fn(), json: vi.fn(), success: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  LONG_REQUEST_TIMEOUT: 600_000, createDaemonClient: () => ({ service: mock.service, disconnect: mock.disconnect }),
}));
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: mock.available }));
vi.mock('../../src/services/local-static-assets.js', () => ({ publishLocalAssets: mock.local }));
vi.mock('../../src/commands/output.js', () => ({ emitError: mock.error, emitJson: mock.json, emitSuccess: mock.success }));

const owner = { project: 'site', stack: 'production', app: 'api' };
const sources = [{ releaseId: 'release-1', binding: 'web', manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64),
  files: { 'a.js': 'c'.repeat(64) } }];
const receipt = { nodeId: 'registered', owner, manifestSha256: 'd'.repeat(64), files: 4, added: 0, reused: 1, bytes: 3 };
let dir: string, file: string;
const initial = process.exitCode;
beforeEach(async () => {
  vi.resetAllMocks();
  process.exitCode = undefined;
  dir = await mkdtemp(join(tmpdir(), 'fleet-request-'));
  file = join(dir, 'input.json');
  await writeFile(file, JSON.stringify({ owner, sources }));
  mock.service.mockResolvedValue({ publishStaticAssets: mock.publish });
  mock.publish.mockResolvedValue(receipt);
  mock.available.mockResolvedValue(true);
});
afterEach(async () => {
  process.exitCode = initial;
  await rm(dir, { recursive: true, force: true });
});

it.each([true, false])('sends one node ID, owner and inventory to the daemon, JSON mode %s', async json => {
  mock.json.mockReturnValue(json);
  await fleetPublishAssetsCommand('registered', file);
  expect(mock.service).toHaveBeenCalledWith('OmnitronNodes');
  expect(mock.publish.mock.calls).toEqual([[{ nodeId: 'registered', owner, sources }]]);
  expect(mock.json).toHaveBeenCalledWith(receipt);
  if (json) expect(mock.success).not.toHaveBeenCalled();
  else expect(mock.success).toHaveBeenCalledWith(expect.stringContaining('0 added, 1 reused'));
  expect(mock.disconnect).toHaveBeenCalledOnce();
  expect(process.exitCode).toBeUndefined();
});

it.each(['{bad-private-sentinel', JSON.stringify({ owner, sources, nodeId: 'other' }), JSON.stringify({ owner, sources, host: 'other' }),
  JSON.stringify({ owner, sources: [{ ...sources[0], privateKey: 'private-sentinel' }] })])(
  'rejects invalid or ambiguous input %# before a remote call', async content => {
    await writeFile(file, content);
    await fleetPublishAssetsCommand('registered', file);
    expect(mock.publish).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(JSON.stringify(mock.error.mock.calls)).not.toContain('private-sentinel');
    expect(mock.disconnect).toHaveBeenCalledOnce();
  },
);
it('does not retry a lost confirmation or claim success', async () => {
  mock.publish.mockRejectedValue(Error('Publication is unconfirmed'));
  await fleetPublishAssetsCommand('registered', file);
  expect(mock.publish).toHaveBeenCalledOnce();
  expect(mock.error).toHaveBeenCalledWith('Publication is unconfirmed');
  expect(mock.local).not.toHaveBeenCalled();
  expect(mock.json).not.toHaveBeenCalled();
  expect(mock.disconnect).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it('publishes only on the explicit local path without contacting the controller', async () => {
  mock.local.mockResolvedValue({ ...receipt, nodeId: 'local' });
  await fleetPublishAssetsCommand(undefined, file, true);
  expect(mock.local.mock.calls).toEqual([[{ owner, sources }]]);
  expect(mock.json).toHaveBeenCalledWith({ ...receipt, nodeId: 'local' });
  expect(mock.available).not.toHaveBeenCalled();
  expect(mock.service).not.toHaveBeenCalled();
  expect(mock.disconnect).not.toHaveBeenCalled();
});

it.each([[undefined, false], ['registered', true]] as const)('rejects missing and conflicting destinations %#', async (id, local) => {
  await fleetPublishAssetsCommand(id, file, local);
  expect(process.exitCode).toBe(1);
  expect(mock.local).not.toHaveBeenCalled();
  expect(mock.publish).not.toHaveBeenCalled();
});

it('never falls back to a controller after a local failure', async () => {
  mock.local.mockRejectedValue(Error('Unconfirmed'));
  await fleetPublishAssetsCommand(undefined, file, true);
  expect(process.exitCode).toBe(1);
  expect(mock.local).toHaveBeenCalledOnce();
  expect(mock.publish).not.toHaveBeenCalled();
  expect(mock.json).not.toHaveBeenCalled();
});
