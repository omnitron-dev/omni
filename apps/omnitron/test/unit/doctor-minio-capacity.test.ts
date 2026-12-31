import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { volumeChanges } from '../../src/commands/volume-changes.js';
import { Findings, doctorCommand, checkInfrastructure } from '../../src/commands/doctor.js';
import { observeStorage } from '../../src/infrastructure/storage-observation.js';
import { nativeHealthCheck } from '../../src/infrastructure/health-recovery.js';
import { MINIO_IMAGE, MINIO_RECIPE_SHA256 } from '../../src/infrastructure/presets/minio.js';
import type { ContainerState } from '../../src/infrastructure/types.js';

const { execute, service, disconnect, emitJson } = vi.hoisted(() => ({
  execute: vi.fn(), service: vi.fn(), disconnect: vi.fn().mockResolvedValue(undefined), emitJson: vi.fn(),
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: () => ({ service, disconnect }) }));
vi.mock('../../src/commands/output.js', () => ({ emitJson, isJsonMode: () => true }));
vi.mock('@xec-sh/core', async original => ({
  ...await original<object>(),
  ExecutionEngine: class { execute = execute; async dispose() {} },
}));

const host = 'unix:///run/test/docker.sock';
const id = 'a'.repeat(64);
const labels = {
  'omnitron.managed': 'true', 'omnitron.service': 'minio', 'omnitron.project': 'sample', 'omnitron.stack': 'test',
  'org.omnitron.minio-recipe': MINIO_RECIPE_SHA256,
};
const container: ContainerState = {
  name: 'sample-test-minio', service: 'minio', project: 'sample', stack: 'test', labels,
  image: MINIO_IMAGE, containerId: id, startedAt: '2026-05-04T01:02:03.000Z', status: 'running', health: 'healthy',
};
const mount = { Type: 'volume', Name: 'sample-storage', Destination: '/data', RW: true };
const observation = {
  Id: id, Name: '/' + container.name, Config: { Image: MINIO_IMAGE, Labels: labels },
  State: { Status: 'running', StartedAt: container.startedAt }, Mounts: [mount],
};
const firstDir = '252 17 41ed';
const firstFs = 'a402 1024 10000 100 100';
const gibKiB = 1024 ** 2;

beforeEach(() => {
  vi.clearAllMocks();
  execute.mockReset();
  vi.stubEnv('DOCKER_HOST', host);
  vi.stubEnv('DOCKER_CONTEXT', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

function probe(native: unknown, identities: string, counters: string, after = native) {
  for (const stdout of [JSON.stringify([native]), identities, counters, JSON.stringify([after])])
    execute.mockResolvedValueOnce({ stdout });
}

function checkVolumes(findings: Findings, ...containers: ContainerState[]) {
  return checkInfrastructure(findings, { service: vi.fn().mockResolvedValue({ listContainers: async () => containers }) }, true);
}

async function check(row: string, native: unknown = observation, target = container) {
  probe(native, firstDir, row);
  const findings = new Findings();
  await checkVolumes(findings, target);
  return findings;
}

it('separates pending failures from Docker health without replaying probes or leaking output', async () => {
  const end = new Date().toISOString();
  const current: ContainerState = { name: 'sample', image: 'sample', containerId: id,
    status: 'running', health: 'healthy', startedAt: new Date(Date.now() - 30000).toISOString(),
    healthCheck: nativeHealthCheck({ FailingStreak: 3, Log: [{ End: end, ExitCode: -1, Output: 'private' }] }, { Retries: 5 }) };
  const listContainers = vi.fn(async () => [current]);
  const findings = new Findings();
  await checkInfrastructure(findings, { service: vi.fn().mockResolvedValue({ listContainers }) });
  expect(listContainers).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  expect(findings.all()).toMatchObject([{ id: 'infra.health-probe', evidence: expect.arrayContaining([
    'Docker health: healthy', 'Last probe: ' + end + ', exit: -1', 'Consecutive failures: 3, threshold: 5',
  ]) }]);
  expect(JSON.stringify([current, findings.all()])).not.toContain('private');
  current.startedAt = new Date(Date.now() + 1000).toISOString();
  const changed = new Findings();
  await checkInfrastructure(changed, { service: vi.fn().mockResolvedValue({ listContainers }) });
  expect(changed.all()[0]?.evidence).toContain('Last probe: unknown');
  expect(changed.all()[0]?.evidence).toContain('Consecutive failures: unknown, threshold: unknown');
});

describe('doctor MinIO write capacity on a local engine', () => {
  it('distinguishes an empty inventory from an unavailable observation', async () => {
    const listContainers = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(Error('private details')).mockResolvedValueOnce(null);
    const client = { service: vi.fn().mockResolvedValue({ listContainers }) };
    const findings = new Findings();
    await checkInfrastructure(findings, client);
    expect(findings.skipped()).toEqual([]);
    await checkInfrastructure(findings, client);
    await checkInfrastructure(findings, client);
    expect(findings.skipped().map(item => item.id)).toEqual(['infra.*', 'infra.*']);
    expect(findings.all()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('checks a running container once through the ordinary inventory', async () => {
    probe(observation, firstDir, firstFs);
    const findings = new Findings();
    const current = { ...container, healthCheck: { completedAt: new Date().toISOString(), exitCode: 0 } };
    await checkInfrastructure(findings, { service: vi.fn().mockResolvedValue({ listContainers: async () => [current] }) });
    expect(findings.all().map(item => item.id)).toEqual(['infra.minio-capacity']);
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('pins one local endpoint per inventory and checks every generation before and after reading', async () => {
    vi.stubEnv('DOCKER_CONTEXT', 'selected');
    const targets = Array.from({ length: 8 }, (_, i) => ({
      ...container, name: 'store-' + i, containerId: String(i + 1).repeat(64),
    }));
    const prepare = (endpoint: string) => {
      execute.mockClear().mockResolvedValueOnce({ stdout: endpoint });
      for (const c of targets) probe({ ...observation, Id: c.containerId, Name: '/' + c.name }, firstDir, firstFs);
    };
    const verify = (endpoint: string) => {
      const commands = execute.mock.calls.map(([cmd]) => cmd.args);
      expect(commands).toHaveLength(1 + 4 * targets.length);
      expect(commands[0].slice(0, 2)).toEqual(['context', 'inspect']);
      for (const [i, c] of targets.entries()) {
        const group = commands.slice(1 + 4 * i, 5 + 4 * i);
        expect(group.map(args => args.slice(0, 3))).toEqual(
          ['container', 'exec', 'exec', 'container'].map(action => ['--host', endpoint, action])
        );
        for (const args of group) expect(args[args.indexOf('--') + 1]).toBe(c.containerId);
      }
    };
    prepare(host);
    const findings = new Findings();
    await checkVolumes(findings, ...targets);
    expect(findings.skipped()).toEqual([]);
    verify(host);
    for (const endpoint of ['unix:///run/second.sock', 'unix:///run/third.sock']) {
      prepare(endpoint);
      const snapshot = await observeStorage(async () => targets, 'test', {}, false);
      expect(snapshot.gaps).toEqual([]);
      expect(snapshot.volumes[0]?.uses).toHaveLength(targets.length);
      verify(endpoint);
    }
  });

  it('retains a failed context for the whole snapshot and resolves again on the next observation', async () => {
    vi.stubEnv('DOCKER_CONTEXT', 'selected');
    const inventory = async () => [container, { ...container, name: 'second', containerId: 'b'.repeat(64) }];
    execute.mockRejectedValueOnce(Error('private diagnostic output'));
    const failed = await observeStorage(inventory, 'test', {}, false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(failed.volumes).toEqual([]);
    expect(failed.gaps).toEqual([
      container.name + ': could not complete Docker endpoint lookup',
      'second: could not complete Docker endpoint lookup',
    ]);
    expect(JSON.stringify(failed.gaps)).not.toContain('private diagnostic output');
    execute.mockResolvedValueOnce({ stdout: host });
    probe(observation, firstDir, firstFs);
    const next = await observeStorage(async () => [container], 'test', {}, false);
    expect(next.gaps).toEqual([]);
    expect(next.volumes).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it('reports an exhausted shared filesystem even with healthy liveness, without a PUT or a mutable target', async () => {
    vi.stubEnv('DOCKER_CONTEXT', 'selected');
    execute.mockResolvedValueOnce({ stdout: host + '\n' });
    const findings = await check('a402 1024 566886400 4454220 4454220');
    expect(findings.all()).toEqual([expect.objectContaining({ id: 'infra.minio-capacity', severity: 'error' })]);
    expect(findings.all()[0]!.evidence.join(' ')).toContain('4561121280 of 580491673600 bytes');
    expect(findings.all()[0]!.evidence.join(' ')).toContain('part by capacity: none');
    expect(findings.skipped()).toEqual([]);
    expect(execute.mock.calls.map(([cmd]) => cmd.args)).toEqual([
      ['context', 'inspect', '--format', expect.any(String)],
      ['--host', host, 'container', 'inspect', '--format', expect.any(String), '--', id],
      ['--host', host, 'exec', '--', id, '/bin/stat', '-L', '-c', '%d %i %f', '/data'],
      ['--host', host, 'exec', '--', id, '/bin/stat', '-f', '-c', '%i %S %b %f %a', '/data'],
      ['--host', host, 'container', 'inspect', '--format', expect.any(String), '--', id],
    ]);
    expect(execute.mock.calls[1]![0].args[5]).not.toMatch(/\.Env|\.Cmd|\.Log/);
    for (const [command] of execute.mock.calls)
      expect(command).toMatchObject({ adapter: 'local', shell: false, command: 'docker', timeout: 2500, throwOnNonZeroExit: true });
    expect(container.health).toBe('healthy');
  });

  it.each([
    [gibKiB, 'error', 'none', 'insufficient'],
    [gibKiB + 1, 'warning', '511 bytes', 'insufficient'],
    [2 * gibKiB, 'warning', '536870911 bytes', 'insufficient'],
    [2 * gibKiB + 1, 'warning', '536871423 bytes', 'fits'],
    [3 * gibKiB, 'warning', '1073741823 bytes', 'fits'],
    [3 * gibKiB + 1, null, '', ''],
  ] as const)('uses strict byte boundaries at %s KiB available, excluding reserved blocks', async (free, severity, max, unknown) => {
    // Of 110 GiB, 10 GiB are reserved by the filesystem. MinIO sees a 100 GiB drive.
    const findings = await check(`a402 1024 ${110 * gibKiB} ${10 * gibKiB + free} ${free}`);
    expect(findings.worst).toBe(severity);
    expect(findings.skipped()).toEqual([]);
    if (severity) {
      const evidence = findings.all()[0]!.evidence.join(' ');
      expect(evidence).toContain('part by capacity: ' + max);
      expect(evidence).toContain('reservation (1 GiB): ' + unknown);
    }
  });

  it('also recognises the single-drive release with a custom service name', async () => {
    const image = 'quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z';
    const service = 'media';
    const owner = { ...labels, 'omnitron.service': service };
    const findings = await check(firstFs,
      { ...observation, Config: { Image: image, Labels: owner } }, { ...container, image, service, labels: owner });
    expect(findings.worst).toBe('error');
  });

  it.each([
    { Id: 'f'.repeat(64) }, { Name: '/other' },
    { State: { ...observation.State, StartedAt: '2026-05-04T02:00:00Z' } },
    { Config: { ...observation.Config, Labels: { ...labels, 'omnitron.stack': 'other' } } },
    { Config: { ...observation.Config, Labels: { ...labels, 'org.omnitron.minio-recipe': 'other' } } },
    { Mounts: [] }, { Mounts: [{ ...mount, RW: false }] }, { Mounts: [{ ...mount, Destination: '/other' }] },
    { Mounts: [mount, { ...mount, Destination: '/more' }] },
  ])('does not execute stat on an unverified target %#', async change => {
    const findings = await check('', { ...observation, ...change });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(findings.skipped()).toHaveLength(1);
    expect(findings.worst).toBeNull();
  });

  it('rejects both explicit and context-selected remote engines before any container operation', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://remote.invalid:2376');
    const findings = new Findings();
    await checkVolumes(findings, container);
    expect(execute).not.toHaveBeenCalled();
    vi.stubEnv('DOCKER_CONTEXT', 'remote');
    execute.mockResolvedValueOnce({ stdout: 'ssh://remote.invalid' });
    await checkVolumes(findings, container);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(findings.skipped()).toHaveLength(2);
  });

  it('skips unknown images and incomplete identities, including stopped containers and ignoring unrelated ones', async () => {
    const findings = new Findings();
    vi.stubEnv('DOCKER_CONTEXT', 'never-needed');
    await checkVolumes(findings, { ...container, image: 'custom:1' }, { ...container, containerId: id.slice(0, 12) },
      { ...container, image: 'other:1', service: 'other' }, { ...container, status: 'exited' });
    expect(execute).not.toHaveBeenCalled();
    expect(findings.skipped()).toHaveLength(3);
  });

  it.each(['', '0 4096 100 99 1', 'a 4096 100 99 100', 'a 4096 100 101 1', 'a 4096 100 99 1\nother',
    'a 4096 9007199254740992 100 100'])(
    'marks invalid output as unknown %#', async row => {
      const findings = await check(row);
      expect(findings.skipped()).toHaveLength(1);
      expect(findings.worst).toBeNull();
    });

  it.each([
    ['initial container inspection', 0],
    ['data directory verification', 1],
    ['filesystem counters', 2],
    ['final generation verification', 3],
  ] as const)('reports failure during %s identically to the scheduler and doctor', async (step, index) => {
    const fail = () => {
      for (const stdout of [JSON.stringify([observation]), firstDir, firstFs].slice(0, index))
        execute.mockResolvedValueOnce({ stdout });
      execute.mockRejectedValueOnce(Error('private diagnostic output'));
    };
    fail();
    const findings = new Findings();
    await checkVolumes(findings, container);
    expect(findings.volumes.size).toBe(0);
    const message = container.name + ': could not complete ' + step;
    expect(findings.skipped()).toEqual([{ id: 'infra.volume-capacity', reason: message }]);
    fail();
    const snapshot = await observeStorage(async () => [container], 'test', {}, false);
    expect(snapshot.gaps).toEqual([message]);
    expect(snapshot.volumes).toEqual([]);
    expect(execute).toHaveBeenCalledTimes((index + 1) * 2);
  });
});

describe('doctor --volumes-only', () => {
  const data = '/var/lib/postgresql/data';
  const wal = data + '/pg_wal';
  const journal = '/omnitron-journal';
  const owner = { ...labels, 'omnitron.service': 'postgres' };
  const pg = {
    ...container, name: 'sample-test-postgres', service: 'postgres', labels: owner,
    image: 'postgres:17-alpine', containerId: 'b'.repeat(64),
  };
  const native = {
    ...observation, Id: pg.containerId, Name: '/' + pg.name, Config: { Image: pg.image, Labels: owner },
    Mounts: [{ ...mount, Name: 'sample-db', Destination: data }],
  };
  const same = [firstDir, '252 18 41c0', firstDir].join('\n');
  const counters = 'a402 4096 26214400 1048576 1048576';

  async function volumes(containers: ContainerState[], compareVolumes?: string) {
    const listContainers = vi.fn().mockResolvedValue(containers);
    service.mockResolvedValue({ listContainers });
    await doctorCommand(compareVolumes ? { compareVolumes } : { volumesOnly: true });
    expect(service).toHaveBeenCalledExactlyOnceWith('OmnitronInfra');
    expect(listContainers).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(emitJson).toHaveBeenCalledTimes(1);
    return emitJson.mock.calls[0]![0];
  }

  it.each(['stable', 'missing', 'added', 'replaced', 'not-newer', 'empty', 'skipped'] as const)(
    'keeps comparison coverage separate from the snapshot for %s', async mode => {
      const groups = [...(await check(counters)).volumes.values()];
      const prior = groups[0]!.uses[0]!;
      prior.observedAt = mode === 'not-newer' ? '2999-01-01T00:00:00Z' : '2000-01-01T00:00:00Z';
      if (mode === 'replaced') {
        prior.container = 'earlier-minio';
        prior.containerId = 'f'.repeat(64);
      }
      const dir = mkdtempSync(join(tmpdir(), 'doctor-volumes-'));
      const saved = process.exitCode;
      try {
        process.exitCode = 0;
        const file = join(dir, 'before.json');
        writeFileSync(file, JSON.stringify({ data: {
          complete: true, comparisonComplete: false, ok: false,
          volumeCapacity: mode === 'added' || mode === 'empty' ? [] : groups,
        } }));
        const inventory = mode === 'missing' || mode === 'empty' ? [] : [container];
        if (inventory.length) probe(observation, firstDir, counters);
        if (mode === 'skipped') inventory.push({ ...pg, image: 'postgres:18-alpine' });
        const result = await volumes(inventory, file);
        const stable = mode === 'stable';
        expect(result).toMatchObject({
          ok: stable, complete: mode !== 'skipped', comparisonComplete: stable, writeVerified: false,
        });
        expect(process.exitCode).toBe(stable ? 0 : 1);
        if (!stable) expect(result.findings).toContainEqual(expect.objectContaining({
          id: 'infra.volume-comparison', severity: 'error',
        }));
        if (mode === 'empty') expect(result.volumeChanges).toEqual([]);
        else if (stable || mode === 'skipped') expect(result.volumeChanges).toMatchObject([
          { comparable: true, usedDeltaBytes: 0 },
        ]);
        else {
          expect(result.volumeChanges).toMatchObject([{ comparable: false, reason: mode }]);
          expect(result.volumeChanges[0]).not.toHaveProperty('usedDeltaBytes');
        }
      } finally {
        process.exitCode = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });

  it('matches the surviving replica before assigning a renamed replacement or a missing reading', async () => {
    const group = [...(await check(counters)).volumes.values()][0]!;
    const first = { ...group.uses[0]!, observedAt: '2000-01-01T00:00:00Z' };
    const other = { ...first, container: 'second', containerId: 'b'.repeat(64), availableBytes: first.availableBytes + 1 };
    const prior = [{ ...group, uses: [other, first] }];
    const replacement = { ...group.uses[0]!, container: 'renamed', containerId: 'c'.repeat(64) };
    const stable = { container: first.container, comparable: true, usedDeltaBytes: 0 };
    expect(volumeChanges(prior, [group])).toMatchObject([stable, { container: 'second', reason: 'missing' }]);
    expect(volumeChanges(prior, [{ ...group, uses: [replacement, ...group.uses] }])).toMatchObject([
      { container: 'renamed', previousContainer: 'second', reason: 'replaced' }, stable,
    ]);
  });

  it.each([-1, 0, 1])('reports a single shared batch limit at 8 GiB plus %i KiB even if MinIO has room', async change => {
    const free = 8 * gibKiB + change;
    const reading = `a402 1024 ${550 * gibKiB} ${free} ${free}`;
    probe(native, same, reading + '\n' + reading);
    probe(observation, '252 22 41ed', reading);
    const result = await volumes([pg, container]);
    expect(result).toMatchObject({ complete: true, ok: change > 0, writeVerified: false });
    expect(result.findings.map((f: { id: string }) => f.id)).toEqual(change > 0 ? [] : ['infra.storage-reserve']);
    if (change <= 0) {
      expect(result.worst).toBe('warning');
      expect(result.findings[0].evidence.join(' ')).toContain(change ? '1024 bytes below reserve' : 'At the reserve');
    }
    expect(execute).toHaveBeenCalledTimes(8);
  });

  it('chooses the smallest margin instead of the smallest free counter', async () => {
    const reading = `a402 1024 ${550 * gibKiB} ${7 * gibKiB} ${7 * gibKiB}`;
    probe(native, same, reading + '\n' + reading);
    probe(observation, '252 22 41ed', counters); // 4 GiB free on a 100 GiB quota
    const result = await volumes([pg, container]);
    expect(result.findings).toMatchObject([{ id: 'infra.storage-reserve' }]);
    expect(result.findings[0].evidence.join(' ')).toContain('1073741824 bytes below reserve');
  });

  it('reports one shared device with all three uses, the minimum free space and earliest observation', async () => {
    const t1 = '2026-05-04T03:12:00.000Z', t2 = '2026-05-04T03:12:01.000Z';
    const clock = vi.spyOn(Date.prototype, 'toISOString').mockReturnValueOnce(t1).mockReturnValueOnce(t2);
    try {
      probe(native, same, counters + '\n' + counters);
      probe(observation, '252 22 41ed', 'a402 4096 26214400 900000 900000');
      const result = await volumes([pg, container]);
      expect(result).toMatchObject({
        complete: true, ok: true, volumeCapacity: [{
          engine: expect.stringMatching(/^[0-9a-f]{64}$/), device: '252', filesystemId: 'a402',
          totalBytes: 100 * 1024 ** 3, availableBytes: 900000 * 4096, observedAt: t1,
          uses: [
            { role: 'postgres-data', containerId: pg.containerId, mount: data, observedAt: t1, availableBytes: 4 * 1024 ** 3 },
            { role: 'postgres-wal', container: pg.name, startedAt: pg.startedAt, mount: data, observedAt: t1 },
            { role: 'minio-data', containerId: id, service: 'minio', project: 'sample', stack: 'test', mount: '/data', observedAt: t2 },
          ],
        }],
      });
      expect(JSON.stringify(result)).not.toMatch(/docker.sock|sample-db|omnitron.managed|omnitron.service/);
    } finally { clock.mockRestore(); }
  });

  it('follows a separate PostGIS WAL directory and confirms the effective data directory without reading the environment', async () => {
    const image = 'imresamu/postgis:17-3.5-alpine';
    const split = { ...native, Config: { ...native.Config, Image: image },
      Mounts: [...native.Mounts, { ...mount, Name: 'sample-journal', Destination: journal }] };
    const secondDir = '253 19 41c0';
    probe(split, [firstDir, secondDir, firstDir, secondDir].join('\n'), counters + '\n' + 'beef 4096 2000 1000 1000');
    const result = await volumes([{ ...pg, image }]);
    expect(result.volumeCapacity).toMatchObject([
      { device: '252', uses: [{ role: 'postgres-data', mount: data }] },
      { device: '253', availableBytes: 4096000, uses: [{ role: 'postgres-wal', mount: journal }] },
    ]);
    const exec = ['--host', host, 'exec', '--user', 'postgres', '--', pg.containerId, '/bin/stat'];
    expect(execute.mock.calls[1]![0].args).toEqual([...exec, '-L', '-c', '%d %i %f', data, wal, '/proc/1/cwd', journal + '/current']);
    expect(execute.mock.calls[2]![0].args).toEqual([...exec, '-f', '-c', '%i %S %b %f %a', data, wal]);
    for (const [command] of execute.mock.calls) expect(command.args.join(' ')).not.toMatch(/\.Env|\.Cmd|\.Log/);
  });

  it('keeps a real pair of counters when a virtual device reports different quotas', async () => {
    probe(native, same, counters + '\n' + counters);
    probe(observation, '252 22 41ed', 'a402 4096 52428800 900000 900000');
    const result = await volumes([pg, container]);
    expect(result.volumeCapacity).toMatchObject([{
      capacityVaries: true, totalBytes: 200 * 1024 ** 3, availableBytes: 900000 * 4096,
      uses: [{ totalBytes: 100 * 1024 ** 3 }, { totalBytes: 100 * 1024 ** 3 }, { totalBytes: 200 * 1024 ** 3 }],
    }]);
  });

  const directTarget = '/var/lib/separate-wal';
  const direct = { ...native, Mounts: [...native.Mounts, {
    Type: 'bind', Source: '/private/example', Destination: directTarget, RW: true,
  }] };
  it('keeps a failed WAL check local and reads the next container once', async () => {
    execute.mockResolvedValueOnce({ stdout: JSON.stringify([direct]) })
      .mockRejectedValueOnce(Error('private host mount'));
    probe(observation, firstDir, 'a402 4096 26214400 2097152 2097152');
    const result = await volumes([pg, container]);
    expect(result).toMatchObject({
      complete: false, ok: false, skipped: [{ reason: pg.name + ': could not complete WAL link verification' }],
      volumeCapacity: [{ uses: [{ role: 'minio-data', container: container.name }] }],
    });
    expect(execute).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(result)).not.toContain('private host mount');
  });

  it.each([
    [directTarget, '253 19 41c0', true],
    [directTarget, '253 20 41c0', false],
    [directTarget + '/other', '253 19 41c0', false],
  ] as const)('checks a direct WAL bind by both link and directory identity %#', async (link, targetId, valid) => {
    for (const stdout of [JSON.stringify([direct]), link, [firstDir, '253 19 41c0', firstDir, targetId].join('\n'),
      counters + '\n' + 'beef 4096 2000 1000 1000', JSON.stringify([direct])]) execute.mockResolvedValueOnce({ stdout });
    const result = await volumes([pg]);
    expect(result.complete).toBe(valid);
    expect(result.volumeCapacity).toHaveLength(valid ? 2 : 0);
    expect(execute.mock.calls[1]![0].args.slice(-4)).toEqual(['/bin/busybox', 'readlink', '-n', wal]);
    if (valid) {
      expect(execute.mock.calls[2]![0].args.at(-1)).toBe(directTarget);
      expect(result.volumeCapacity[1].uses[0]).toMatchObject({ role: 'postgres-wal', mount: wal });
    }
    expect(JSON.stringify(result)).not.toMatch(/separate-wal|private\/example/);
  });

  it.each(['/var/lib/../other', '/var/lib/a\nb', '/var/lib/postgresql/data/passwd', '--version', '/var/lib/two words'])(
    'never runs a command with an unverified mount argument %#', async Destination => {
      const mounts = [...native.Mounts, { ...direct.Mounts[1], Destination }];
      execute.mockResolvedValueOnce({ stdout: JSON.stringify([{ ...native, Mounts: mounts }]) });
      expect((await volumes([pg])).complete).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
    });

  it('does not pool different filesystems by device number alone', async () => {
    probe(native, same, counters + '\n' + counters);
    probe(observation, '252 18 41ed', counters.replace('a402', 'b412'));
    expect((await volumes([pg, container])).volumeCapacity).toHaveLength(2);
  });

  it.each([
    { dirs: [firstDir, firstDir, '252 21 41ed'].join('\n') },
    { dirs: [firstDir, '252 18 81c0', firstDir].join('\n') },
    { dirs: [firstDir, '253 18 41c0', firstDir].join('\n') },
    { dirs: same + '\n252 42 41ed', split: true },
    { dirs: same, after: { ...native, State: { ...native.State, StartedAt: '2026-05-04T01:02:04.000Z' } } },
  ])('rejects unverified directories, WAL destinations and changes during sampling %#', async ({ dirs, split, after }) => {
    probe(split ? { ...native, Mounts: [...native.Mounts, { ...mount, Destination: journal }] } : native,
      dirs, counters + '\n' + counters, after ?? native);
    expect(await volumes([pg])).toMatchObject({ volumeCapacity: [], complete: false, ok: false, skipped: [{ id: 'infra.volume-capacity' }] });
  });

  it('marks an unsupported version incomplete without running a probe', async () => {
    expect(await volumes([{ ...pg, image: 'postgres:18-alpine' }])).toMatchObject({ volumeCapacity: [], complete: false, ok: false });
    expect(execute).not.toHaveBeenCalled();
  });
});
