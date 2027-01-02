import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import type { BuildRecord } from '../../src/services/release.service.js';

const runner = vi.hoisted(() => vi.fn());
const messages = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../src/release/build-run.js', () => ({ runReleaseBuild: runner }));
vi.mock('@xec-sh/kit', () => ({ log: messages, table: vi.fn() }));
const { releaseBuildCommand } = await import('../../src/commands/release.js');
const { ReleaseService } = await import('../../src/services/release.service.js');

function outcome(gates: ReleaseManifest['gates'], artifactFailures?: ReleaseManifest['artifactFailures']) {
  return {
    id: 'sample-202611041900-aaaaaaaa-bbbbbbbb', durationMs: 100,
    manifestPath: '/isolated/release/manifest.json',
    manifest: {
      gates, artifacts: [{ app: 'api', version: '1.0.0', sha256: 'a'.repeat(64), bytes: 100 }],
      project: { onRemote: true }, omni: { onRemote: true }, artifactFailures,
    },
  };
}

beforeEach(() => { vi.clearAllMocks(); process.exitCode = 0; });
afterEach(() => { process.exitCode = 0; });

describe('release build completion agrees in CLI and Console', () => {
  it.each([
    { name: 'passed checks', gates: [{ name: 'test', status: 'passed' as const }], code: 0, state: 'done', reason: null },
    { name: 'failed checks', gates: [{ name: 'test', status: 'failed' as const }], code: 1, state: 'failed', reason: 'test' },
    { name: 'skipped checks', gates: [{ name: 'test', status: 'not-run' as const }], code: 2, state: 'failed', reason: 'test' },
    { name: 'timed out checks', gates: [{ name: 'test', status: 'timed-out' as const }], code: 2, state: 'failed', reason: 'timed-out' },
    { name: 'killed checks', gates: [{ name: 'test', status: 'killed' as const }], code: 2, state: 'failed', reason: 'killed' },
    { name: 'no recorded checks', gates: [], code: 2, state: 'failed', reason: 'No release checks' },
    { name: 'missing artifact', gates: [{ name: 'test', status: 'passed' as const }],
      failures: [{ app: 'worker', error: 'compiler failed' }], code: 1, state: 'failed', reason: 'worker' },
  ])('$name', async ({ gates, failures, code, state, reason }) => {
    const result = outcome(gates, failures);
    runner.mockResolvedValue(result);
    await releaseBuildCommand('sample');
    expect(process.exitCode).toBe(code);
    expect(messages.success).toHaveBeenCalledTimes(code === 0 ? 1 : 0);
    expect(messages.info).toHaveBeenCalledWith(expect.stringContaining(result.manifestPath));

    const logger = { info: vi.fn(), error: vi.fn() } as unknown as ILogger;
    const service = new ReleaseService(logger);
    const record = service.start({ project: 'sample' }, 'operator');
    await vi.waitFor(() => expect(record.state).toBe(state));
    expect(record.releaseId).toBe(result.id);
    expect(record.gates).toEqual(gates);
    expect(record.percent).toBe(100);
    expect(record.finishedAt).not.toBeNull();
    if (reason) expect(record.error).toContain(reason);
    else expect(record.error).toBeNull();
  });
});

it('runs independent projects concurrently and isolates queued cancellation and failures', async () => {
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as unknown as ILogger;
  const service = new ReleaseService(logger, 2);
  const finish = new Map<string, (value: ReturnType<typeof outcome>) => void>();
  runner.mockImplementation((name: string) => new Promise(resolve => finish.set(name, resolve)));
  const alpha = service.start({ project: 'alpha' }, 'first');
  const beta = service.start({ project: 'beta' }, 'second');
  const cancelled = service.start({ project: 'gamma' }, 'third');
  const next = service.start({ project: 'delta' }, 'fourth');
  expect([...finish.keys()]).toEqual(['alpha', 'beta']);
  expect(cancelled.state).toBe('queued');
  expect(next.state).toBe('queued');
  expect(() => service.start({ project: 'alpha' }, 'another')).toThrow(alpha.buildId);
  expect(() => service.start({ project: 'delta' }, 'another')).toThrow(next.buildId);
  expect(service.stop(cancelled.buildId).state).toBe('stopped');
  finish.get('beta')!(outcome([{ name: 'tests', status: 'failed' }]));
  await vi.waitFor(() => expect(next.state).toBe('running'));
  expect(alpha.state).toBe('running');
  expect(beta.state).toBe('failed');
  expect([...finish.keys()]).toEqual(['alpha', 'beta', 'delta']);
  finish.get('alpha')!(outcome([]));
  finish.get('delta')!(outcome([]));
  await vi.waitFor(() => expect(service.activeBuildCount).toBe(0));
});

function historyStore() {
  const rows = new Map<string, unknown>();
  const store = {
    kvKeys: async (prefix?: string) => [...rows.keys()].filter(key => key.startsWith(prefix ?? '')),
    kvGetSync: <T>(key: string) => structuredClone(rows.get(key)) as T | null,
    kvSetSync: <T>(key: string, value: T) => { rows.set(key, structuredClone(value)); },
    kvDeleteSync: (key: string) => { rows.delete(key); },
  };
  return { rows, store };
}

it('recovers job history without replaying builds or persisting environment values', async () => {
  const { rows, store } = historyStore();
  const logger = { info: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const service = new ReleaseService(logger, 1, store);
  runner.mockImplementation(() => new Promise(() => {}));
  const first = service.start({ project: 'first', env: { TEST_KEY: 'private-test-value' } }, 'alice');
  const second = service.start({ project: 'second' }, 'bob');
  expect(service.stop(second.buildId).state).toBe('stopped');
  expect(JSON.stringify([...rows.values()])).not.toContain('private-test-value');
  const after = new ReleaseService(logger, 1, store);
  const calls = runner.mock.calls.length;
  await after.restore();
  expect(after.build(first.buildId)?.state).toBe('interrupted');
  expect(after.build(second.buildId)?.state).toBe('stopped');
  expect(after.activeBuildCount).toBe(0);
  expect(runner).toHaveBeenCalledTimes(calls);
});

describe('recovering the exact release after a controller restart', () => {
  const id = 'sample-202611041900-aaaaaaaa-bbbbbbbb-AbCd12';
  const manifest: ReleaseManifest = {
    id, project: { repo: '/project', commit: 'a'.repeat(40) }, omni: { repo: '/sdk', commit: 'b'.repeat(40) },
    builtBy: 'builder', builtAt: '2026-11-04T19:01:00Z', builtWith: { omnitron: '1.0.0', packages: [] },
    statics: { stack: 'test', dir: 'public', files: 1, bytes: 20 },
    artifacts: [{ app: 'api', version: '1.0.0', sha256: 'a'.repeat(64), bytes: 100 }],
    gates: [{ name: 'build', status: 'passed', detail: 'private-detail', output: 'private-output' }],
    testPlan: { mode: 'none', selected: ['build'], omitted: ['unit'] },
  };
  const logger = { info: vi.fn(), error: vi.fn() } as unknown as ILogger;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'release-recovery-'));
    await mkdir(join(root, id));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function interruptedBuild(result = manifest, publish = false) {
    const { rows, store } = historyStore();
    const publisher = vi.fn();
    const service = new ReleaseService(logger, 1, store, publisher);
    runner.mockImplementationOnce((_project, _options, phase) => {
      phase({ releaseId: id, phase: 'packing', percent: 84, at: new Date().toISOString(), testPlan: manifest.testPlan });
      return new Promise(() => {});
    });
    const job = service.start({
      project: 'sample', forStack: 'test', tests: 'none', publish, projectCommit: manifest.project.commit,
      omniCommit: manifest.omni.commit, env: { PRIVATE: 'private-value' },
    }, 'operator');
    const raw = JSON.stringify(result, null, 2) + '\n';
    await writeFile(join(root, id, 'manifest.json'), raw);
    const restart = async () => {
      const after = new ReleaseService(logger, 1, store, publisher);
      vi.spyOn(after, 'root').mockReturnValue(root);
      await after.restore();
      return after.build(job.buildId);
    };
    return { rows, store, job, publisher, restart, digest: createHash('sha256').update(raw).digest('hex') };
  }

  it('persists the digest of the original bytes, without replaying work or storing override output', async () => {
    const { restart, digest, rows } = await interruptedBuild();
    const recovered = await restart();
    expect(recovered).toMatchObject({ releaseId: id, state: 'done', manifestSha256: digest, testPlan: manifest.testPlan });
    expect(recovered?.gates).toEqual([{ name: 'build', status: 'passed' }]);
    expect(JSON.stringify([...rows.values()])).not.toContain('private-');
    await rm(join(root, id, 'manifest.json'));
    expect(await restart()).toEqual(recovered);
    expect(runner).toHaveBeenCalledOnce();
  });

  it('keeps failed builds and unconfirmed publication out of the deployable state', async () => {
    const failed = await interruptedBuild({ ...manifest, artifactFailures: [{ app: 'worker', error: 'private-text' }] });
    expect(await failed.restart()).toMatchObject({ state: 'failed', manifestSha256: failed.digest, error: 'worker: Artifact build failed' });
    const pending = await interruptedBuild(manifest, true);
    expect(await pending.restart()).toMatchObject({ state: 'interrupted', phase: 'Publication unconfirmed', manifestSha256: pending.digest });
    expect(pending.publisher).not.toHaveBeenCalled();
  });

  it('never recovers a SHA-256 manifest for a 40-digit project pin with the same prefix', async () => {
    const commit = 'a'.repeat(64);
    const { restart, store, job, digest } = await interruptedBuild({ ...manifest, project: { ...manifest.project, commit } });
    expect(await restart()).toMatchObject({ state: 'interrupted' });
    for (const projectCommit of [commit, commit.slice(0, 12)]) {
      store.kvSetSync('release:build:' + job.buildId, { ...job, request: { ...job.request, projectCommit } });
      expect(await restart()).toMatchObject({ state: 'done', manifestSha256: digest });
    }
    expect(runner).toHaveBeenCalledOnce();
  });

  it('rejects another job, different source pins, overwritten bytes or inconsistent checkpoints', async () => {
    const { restart, store, job } = await interruptedBuild();
    const changes: Partial<BuildRecord>[] = [
      { request: { ...job.request, project: 'other' } },
      { request: { ...job.request, projectCommit: 'aaaaaaaa' + 'f'.repeat(32) } },
      { request: { ...job.request, omniCommit: 'bbbbbbbb' + 'e'.repeat(32) } },
      { request: { ...job.request, frameworkSource: { repository: '/foreign' } } },
      { request: { ...job.request, forStack: 'another' } },
      { request: { ...job.request, tests: 'all' } },
      { testPlan: { mode: 'none', selected: ['another'], omitted: [] } },
      { gates: [{ name: 'build', status: 'failed' }] },
      { manifestSha256: 'c'.repeat(64) },
      { history: [{ ...job.history[0]!, releaseId: id.slice(0, -7) }] },
      { releaseId: '../' + id },
    ];
    for (const change of changes) {
      store.kvSetSync('release:build:' + job.buildId, { ...job, ...change });
      const restored = await restart();
      expect(restored?.state, JSON.stringify(change)).toBe('interrupted');
      expect(restored?.manifestSha256).toBe(change.manifestSha256);
    }
  });
});

it('records a verified store index only after a successful build and confirmed publication', async () => {
  const logger = { info: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const done = Promise.withResolvers<{ location: string; indexSha256: string }>();
  const publisher = vi.fn(async () => done.promise);
  const service = new ReleaseService(logger, 1, undefined, publisher);
  const auth = vi.fn(async () => {});
  const checked = outcome([{ name: 'test', status: 'passed' }]);
  runner.mockResolvedValueOnce(checked);
  const record = service.start({ project: 'sample', publish: true }, 'operator', auth);
  await vi.waitFor(() => expect(publisher).toHaveBeenCalledOnce());
  expect(runner).toHaveBeenCalledWith('sample', expect.objectContaining({ forPublication: true }), expect.any(Function));
  expect(auth).toHaveBeenCalledOnce();
  expect(record.state).toBe('running');
  expect(record.publication).toBeUndefined();
  const receipt = { location: 's3://releases', indexSha256: 'e'.repeat(64) };
  done.resolve(receipt);
  await vi.waitFor(() => expect(record.state).toBe('done'));
  expect(record.publication).toEqual(receipt);
  runner.mockResolvedValueOnce(outcome([{ name: 'test', status: 'failed' }]));
  const failed = service.start({ project: 'sample', publish: true }, 'operator', auth);
  await vi.waitFor(() => expect(failed.state).toBe('failed'));
  expect(publisher).toHaveBeenCalledTimes(1);
  expect(() => service.start({ project: 'sample', skipGates: true, publish: true }, 'operator')).toThrow('full gate run');
});

it('revalidates a queued actor before executing project code and before publishing', async () => {
  const logger = { info: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const publisher = vi.fn();
  const service = new ReleaseService(logger, 1, undefined, publisher);
  const first = Promise.withResolvers<ReturnType<typeof outcome>>();
  runner.mockReturnValueOnce(first.promise);
  const revoked = vi.fn(async () => { throw Error('Role revoked'); });
  const running = service.start({ project: 'first', publish: true }, 'operator', revoked);
  const waiting = service.start({ project: 'second', publish: true }, 'operator', revoked);
  first.resolve(outcome([{ name: 'test', status: 'passed' }]));
  await vi.waitFor(() => expect(service.activeBuildCount).toBe(0));
  expect([running.state, waiting.state]).toEqual(['failed', 'failed']);
  expect(waiting.error).toBe('Role revoked');
  expect(runner).toHaveBeenCalledTimes(1);
  expect(publisher).not.toHaveBeenCalled();
});

it('removes admitted environment values from gate details, phase history, errors and service logs', async () => {
  const logger = { info: vi.fn(), error: vi.fn() };
  const service = new ReleaseService(logger as unknown as ILogger);
  const secret = 'private-fixture-build-secret';
  const gates = [{ name: 'check', status: 'failed' as const, detail: 'rejected ' + secret }];
  runner.mockImplementationOnce(async (_project, _options, phase) => {
    phase({ phase: 'testing ' + secret, percent: 50, at: new Date().toISOString(), gates });
    return outcome(gates);
  });
  const job = service.start({ project: 'sample', env: { PRIVATE_VALUE: secret } }, 'operator');
  await vi.waitFor(() => expect(job.state).toBe('failed'));
  expect(job.error).toContain('[redacted]');
  expect(JSON.stringify([job, logger.info.mock.calls, logger.error.mock.calls])).not.toContain(secret);
});
