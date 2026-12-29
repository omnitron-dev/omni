import { beforeEach, expect, it, vi } from 'vitest';
import { releaseCommand } from '@xec-sh/ops/release';
import { observeRetiredDockerBackup } from '../../src/execution/retired-docker-backup.js';

vi.mock('@xec-sh/ops/release', () => ({ releaseCommand: vi.fn() }));

const command = vi.mocked(releaseCommand);
const input = {
  daemonId: 'engine-a',
  operationId: 'a5636d30-bc2e-4318-8e52-76b6c3d35104',
  previousId: 'a'.repeat(64),
  currentId: 'b'.repeat(64),
  reviewedAt: '2026-12-03T21:54:58.020Z',
  hostPort: 15432,
};
const other = 'c'.repeat(64);
const createdAt = '2026-12-03T21:54:58.020083764Z';
const startedAt = '2026-12-03T21:54:59.012Z';
const network = 'team-dev_default';
const engine = JSON.stringify(input.daemonId);
const inventory = input.currentId + '|\n' + other + '|1fbe90fb-8ce5-403c-bbe0-d50fdf339026';
const binding = (HostIp: string, HostPort = '15432') => ({ HostIp, HostPort });
const target = [input.currentId, createdAt, startedAt, 'running', true, 234, 'healthy', network,
  { '5432/tcp': [binding('127.0.0.1')] }];
const failure = 'Could not confirm retirement of the Docker backup network namespace';

function fixture(changes: Record<number, string> = {}, truncate = -1) {
  const results = [engine, '', engine, inventory, engine, JSON.stringify(target), engine];
  let i = 0;
  command.mockReset().mockImplementation(async (_cwd, _exe, _args, options) => {
    const index = i++ % results.length;
    await options?.onEvent?.({ type: 'command-complete', executable: 'docker', status: 0,
      durationMs: 1, at: Date.now(), cancelled: false, outputTruncated: index === truncate });
    return changes[index] ?? results[index]!;
  });
}

beforeEach(() => fixture());

it('pins every observation to the same Engine and returns stable evidence without transient state', async () => {
  const observed = { createdAt, startedAt, network };
  await expect(observeRetiredDockerBackup(input)).resolves.toEqual(observed);
  const info = ['info', '--format', '{{json .ID}}'];
  expect(command.mock.calls.map(call => call[2])).toEqual([
    info,
    ['ps', '-a', '--no-trunc', '--filter', 'label=sh.xec.execution=' + input.operationId, '--format', '{{.ID}}'],
    info,
    ['ps', '-a', '--no-trunc', '--format', '{{.ID}}|{{.Label "sh.xec.execution"}}'],
    info,
    ['inspect', '--type', 'container', '--format', expect.stringContaining('{{json .HostConfig.NetworkMode}}'), '--', input.currentId],
    info,
  ]);
  for (const [, exe, args, options] of command.mock.calls) {
    expect(exe).toBe('docker');
    expect(args.join(' ')).not.toMatch(/Env|Mounts|Args|Config\.Labels|json \.\}\}/);
    if (args[0] === 'inspect') expect(args[4]).toContain('{{json .NetworkSettings.Ports}}');
    expect(options!.timeoutMs).toBeGreaterThan(0);
    expect(options!.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(options!.outputLimit).toBeLessThanOrEqual(1024 * 1024);
  }
  await expect(observeRetiredDockerBackup(input)).resolves.toEqual(observed);
});

it('allows equal start and creation times, but requires a strictly earlier review', async () => {
  const data = [...target];
  data[2] = createdAt;
  fixture({ 5: JSON.stringify(data) });
  await expect(observeRetiredDockerBackup(input)).resolves.toEqual({ createdAt, startedAt: createdAt, network });
  await expect(observeRetiredDockerBackup({ ...input, reviewedAt: createdAt })).rejects.toThrow(failure);
});

it('rejects even successful replies outside the common observation budget', async () => {
  const clock = vi.spyOn(performance, 'now');
  try {
    let now = 0;
    clock.mockImplementation(() => (now += 1_500));
    await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
    expect(command.mock.calls.length).toBeLessThan(7);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { previousId: input.currentId }, { previousId: 'a'.repeat(63) }, { currentId: input.currentId + '\n' },
  { currentId: '--all' }, { operationId: input.operationId + ',other' }, { operationId: 'bad' },
  { daemonId: 'engine id' }, { reviewedAt: '2026-02-30T00:00:00Z' }, { reviewedAt: '2026-12-03' },
  { hostPort: 0 }, { hostPort: 1.2 }, { hostPort: 65536 }, { hostPort: Number.NaN },
])('rejects invalid inputs before any command %#', async change => {
  await expect(observeRetiredDockerBackup({ ...input, ...change })).rejects.toThrow(failure);
  expect(command).not.toHaveBeenCalled();
});

it.each([0, 2, 4, 6])('rejects an Engine change at check %i', async index => {
  fixture({ [index]: '"other-engine"' });
  await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
});

it.each([0, 1, 2, 3, 4, 5, 6])('rejects a truncated response even if parseable at %i', async index => {
  fixture({}, index);
  await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
});

it.each([
  { 1: other }, { 3: '' }, { 3: other + '|' }, { 3: inventory + '\n' + input.previousId + '|' },
  { 3: inventory + '\n' + input.currentId + '|' }, { 3: input.currentId }, { 3: inventory + '\nabc|' },
  { 3: input.currentId + '|\n' + other + '|' + input.operationId },
  { 3: inventory + '|' }, { 3: inventory + '\n' + 'd'.repeat(64) + '|' + input.operationId.toUpperCase() },
  { 3: input.currentId + '|1fbe90fb-8ce5-403c-bbe0-d50fdf339026' },
])('rejects conflicting or incomplete ownership inventory %#', async change => {
  fixture(change);
  await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
});

it.each([
  [0, other], [1, input.reviewedAt], [1, '2026-12-03T21:54:58.019999999Z'], [1, 'bad'],
  [2, '2026-12-03T21:54:58.020083763Z'], [2, '2026-12-03T21:54:58.0200837640Z'],
  [3, 'paused'], [4, false], [5, 0], [5, 1.5], [5, '7'], [6, 'starting'], [6, null],
  [7, 'none'], [7, 'host'], [7, 'container:' + other], [7, ''], [7, 'extra|fields'], [9, 'unexpected'],
] as const)('rejects contradictory target inspection %#', async (field, value) => {
  const changed: unknown[] = [...target];
  changed[field] = value;
  fixture({ 5: JSON.stringify(changed) });
  await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
});

it.each([
  ['0.0.0.0'], ['0.0.0.0', '::'], ['::', '0.0.0.0'], ['127.0.0.1', '::1'], ['::1', '127.0.0.1'],
])('accepts a single IPv4 publication and its optional IPv6 counterpart %#', async (...addresses) => {
  const ports = { '5432/tcp': addresses.map(ip => binding(ip)), '1234/tcp': null };
  fixture({ 5: JSON.stringify([...target.slice(0, 8), ports]) });
  await expect(observeRetiredDockerBackup(input)).resolves.toEqual({ createdAt, startedAt, network });
});

it.each([
  null, {}, { '5432/udp': [binding('127.0.0.1')] }, { '5433/tcp': [binding('127.0.0.1')] },
  { '5432/tcp': [binding('127.0.0.1')], '5433/tcp': [binding('127.0.0.1')] },
  ...[
    null, [], [null], [{}], [binding('::')], [binding('::1')], [binding('10.0.0.9')],
    [binding('127.0.0.1', '5432')], [binding('0.0.0.0', '015432')], [{ HostIp: '127.0.0.1', HostPort: 15432 }],
    [binding('127.0.0.1'), binding('127.0.0.1')], [binding('127.0.0.1'), binding('0.0.0.0')],
    [binding('127.0.0.1'), binding('::')], [binding('0.0.0.0'), binding('::1')],
    [binding('0.0.0.0'), binding('::', '15433')], [binding('0.0.0.0'), binding('::'), binding('::')],
  ].map(bindings => ({ '5432/tcp': bindings })),
])('refuses incomplete, conflicting or ambiguous PostgreSQL publication %#', async ports => {
  fixture({ 5: JSON.stringify([...target.slice(0, 8), ports]) });
  await expect(observeRetiredDockerBackup(input)).rejects.toThrow(failure);
});

it('never surfaces raw Docker diagnostics or accepts missing command completion', async () => {
  command.mockRejectedValueOnce(new Error('private daemon information'));
  await expect(observeRetiredDockerBackup(input)).rejects.toEqual(new Error(failure));
  command.mockResolvedValueOnce(engine);
  await expect(observeRetiredDockerBackup(input)).rejects.toEqual(new Error(failure));
});
