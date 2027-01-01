import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../../src/commands/doctor.js';
import type { StorageJobPolicy } from '../../src/shared/storage-batch.js';
import type { StorageSnapshot } from '../../src/shared/dto/storage.js';

const { service, observeStorage, disconnect, emitJson } = vi.hoisted(() => ({
  service: vi.fn(), observeStorage: vi.fn(), disconnect: vi.fn().mockResolvedValue(undefined), emitJson: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: () => ({ service, disconnect }) }));
vi.mock('../../src/commands/output.js', () => ({ emitJson, isJsonMode: () => true }));

const destinations = (['postgres-data', 'postgres-wal', 'minio-data'] as const).map((role, index) => ({
  service: index < 2 ? 'private-db' : 'private-objects', role, containerId: (index < 2 ? 'a' : 'b').repeat(64),
  startedAt: '2026-03-01T00:00:00.000000123Z', mount: '/private/' + role, maxBytes: 420001,
}));
const policy: StorageJobPolicy = {
  project: 'private-project', stack: 'private-stack', job: 'private-job', expectedOwner: 'private-owner',
  destinations, maxScratchBytes: 420002,
};

function observation(): StorageSnapshot {
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const reading = { device: 'private-device', observedAt, availableBytes: 10, totalBytes: 100 };
  const uses = destinations.map(({ maxBytes: _limit, ...pin }) => ({
    ...pin, container: 'private-container', project: policy.project, stack: policy.stack, ...reading,
  }));
  return {
    measuredAt: observedAt, expiresAt: new Date(now + 30_000).toISOString(), gaps: [], writeVerified: false,
    id: 'private-snapshot', owner: policy.expectedOwner, host: [{ ...reading, role: 'scratch' }],
    volumes: [{ ...reading, engine: 'private-engine', filesystemId: 'private-fs', uses }],
  };
}

let dir: string;
let file: string;
const originalExit = process.exitCode;
beforeEach(() => {
  vi.clearAllMocks();
  observeStorage.mockReset();
  service.mockResolvedValue({ observeStorage });
  dir = mkdtempSync(join(tmpdir(), 'doctor-policy-'));
  file = join(dir, 'private-job.json');
  writeFileSync(file, JSON.stringify(policy), { mode: 0o600 });
  process.exitCode = 0;
});
afterEach(() => {
  process.exitCode = originalExit;
  rmSync(dir, { recursive: true, force: true });
});

async function run(snapshot: StorageSnapshot | Error) {
  if (snapshot instanceof Error) observeStorage.mockRejectedValueOnce(snapshot);
  else observeStorage.mockResolvedValueOnce(snapshot);
  await doctorCommand({ storageJob: file });
  expect(service).toHaveBeenCalledExactlyOnceWith('OmnitronInfra');
  expect(observeStorage).toHaveBeenCalledExactlyOnceWith();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(emitJson).toHaveBeenCalledOnce();
  const report = emitJson.mock.calls[0]![0];
  expect(JSON.stringify(report)).not.toMatch(/private|42000[12]|2026-03|[ab]{64}/);
  expect(report).not.toHaveProperty('volumeCapacity');
  expect(report.writeVerified).toBe(false);
  expect(process.exitCode).toBe(report.jobCoverage.complete ? 0 : 1);
  return report;
}

describe('doctor --storage-job', () => {
  it('checks the owner and pins once, without using free bytes as proof of admission', async () => {
    expect(await run(observation())).toMatchObject({
      complete: true, ok: true, findings: [], skipped: [],
      jobCoverage: { expected: 4, matched: 4, complete: true, issues: [] },
    });
  });

  it('distinguishes a successful built-in scan from a missing pair on an embedded service', async () => {
    const snapshot = observation();
    snapshot.volumes[0]!.uses.splice(0, 2);
    expect(await run(snapshot)).toMatchObject({
      complete: true, ok: false, skipped: [], findings: [{ id: 'infra.storage-job', severity: 'error' }],
      jobCoverage: { expected: 4, matched: 2, complete: false,
        issues: [{ target: 1, reason: 'missing' }, { target: 2, reason: 'missing' }] },
    });
  });

  it.each([
    ['project', 'another', 'missing'], ['stack', 'another', 'missing'], ['service', 'another', 'missing'],
    ['containerId', 'f'.repeat(64), 'changed'], ['startedAt', '2026-03-01T00:00:00.000000124Z', 'changed'],
    ['mount', '/elsewhere', 'changed'],
  ] as const)('requires the same %s', async (key, value, reason) => {
    const snapshot = observation();
    snapshot.volumes[0]!.uses[1]![key] = value;
    expect((await run(snapshot)).jobCoverage).toEqual({
      expected: 4, matched: 3, complete: false, issues: [{ target: 2, reason }],
    });
  });

  it('rejects ambiguity even with one exact match and reports missing scratch space', async () => {
    const snapshot = observation();
    const uses = snapshot.volumes[0]!.uses;
    uses.push({ ...uses[2]!, mount: '/different' });
    snapshot.host = [];
    expect((await run(snapshot)).jobCoverage).toMatchObject({
      matched: 2, complete: false, issues: [{ target: 3, reason: 'ambiguous' }, { target: 'scratch', reason: 'missing' }],
    });
  });

  it('handles the scheduler scratch-only policy without a container', async () => {
    writeFileSync(file, JSON.stringify({ ...policy, destinations: [] }));
    const snapshot = observation();
    snapshot.volumes = [];
    expect((await run(snapshot)).jobCoverage).toMatchObject({ expected: 1, matched: 1, complete: true });
  });

  it.each(['owner-changed', 'policy-changed'] as const)('does not claim coverage after %s', async reason => {
    const snapshot = observation();
    if (reason === 'owner-changed') snapshot.owner = 'different';
    else service.mockImplementationOnce(async () => {
      writeFileSync(file, JSON.stringify({ ...policy, job: 'changed' }));
      return { observeStorage };
    });
    expect(await run(snapshot)).toMatchObject({
      complete: true, ok: false, jobCoverage: { complete: false, reason },
    });
  });

  it.each(['gap', 'partial-host', 'bad-counters', 'stale', 'unavailable'] as const)(
    'fails closed on %s without disclosing the RPC response', async kind => {
      const snapshot = observation();
      if (kind === 'gap') snapshot.gaps.push('private diagnostic');
      if (kind === 'partial-host') snapshot.host[0]!.role = 'vm';
      if (kind === 'bad-counters') snapshot.volumes[0]!.uses[0]!.availableBytes = -1;
      if (kind === 'stale') snapshot.expiresAt = new Date(0).toISOString();
      expect(await run(kind === 'unavailable' ? Error('private error') : snapshot)).toMatchObject({
        complete: false, ok: false, skipped: [{ id: 'infra.volume-capacity' }],
        jobCoverage: { complete: false, reason: ['stale', 'unavailable'].includes(kind) ? kind : 'incomplete' },
      });
    });

  it('rejects a comparison before reading any files or calling the owner', async () => {
    await expect(doctorCommand({ storageJob: '', compareVolumes: '' })).rejects.toThrow(/separately/);
    expect(service).not.toHaveBeenCalled();
  });

  it.each(['bad-json', 'duplicate', 'too-large', 'symlink', 'writable', 'unpaired', 'mixed', 'extra'] as const)(
    'rejects a %s policy before RPC with a safe message', async kind => {
      if (kind === 'bad-json') writeFileSync(file, 'private bad json');
      if (kind === 'duplicate') writeFileSync(file, JSON.stringify(policy).replace(
        '"mount":', '"mo\\u0075nt":"/private/old","mount":'));
      if (kind === 'too-large') writeFileSync(file, JSON.stringify(policy) + ' '.repeat(128 * 1024));
      if (kind === 'symlink') {
        symlinkSync(file, file + '.link');
        file += '.link';
      }
      if (kind === 'writable') chmodSync(file, 0o622);
      if (kind === 'unpaired') writeFileSync(file, JSON.stringify({ ...policy, destinations: destinations.slice(1) }));
      if (kind === 'mixed') {
        const copy = structuredClone(destinations);
        copy[1]!.containerId = 'f'.repeat(64);
        writeFileSync(file, JSON.stringify({ ...policy, destinations: copy }));
      }
      if (kind === 'extra') writeFileSync(file, JSON.stringify({ ...policy, privateTicket: 'private' }));
      await expect(doctorCommand({ storageJob: file })).rejects.toThrow(/^Expected a local StorageJobPolicy [^.]+\.$/);
      expect(service).not.toHaveBeenCalled();
    });

  it('keeps the existing unscoped volume report unchanged', async () => {
    service.mockResolvedValueOnce({ listContainers: async () => [] });
    await doctorCommand({ volumesOnly: true });
    expect(emitJson).toHaveBeenCalledExactlyOnceWith({
      ok: true, complete: true, volumeCapacity: [], writeVerified: false, worst: null, findings: [], skipped: [],
    });
    expect(observeStorage).not.toHaveBeenCalled();
  });
});
