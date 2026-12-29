import { expect, it, vi } from 'vitest';
import { readPairPreviews, systemPreview } from '../../src/commands/systemd-preview.js';
import { previewFixture } from './systemd-preview.fixture.js';

const runner = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: Object.assign(() => { throw Error('Use promisified systemd-run'); },
    { [Symbol.for('nodejs.util.promisify.custom')]: runner }),
}));
vi.mock('../../src/commands/systemd-pair.js', () => ({
  systemPairHost: { identity: () => ({ uid: 1001, gid: 1002, group: 'workers' }) },
}));
vi.mock('../../src/commands/systemd-pair-transition.js', () => ({
  trustedTool: (file: string) => file,
  workerProperties: () => ['--property=NoNewPrivileges=yes', '--property=RuntimeMaxSec=2h', '--property=BindPaths=/srv/state:/srv/view'],
}));

it('reads both artifacts between identical installation snapshots, including an older management bootstrap', async () => {
  const { request, obs, data } = previewFixture();
  const read = vi.fn(async (_args: string[]) => obs.shift());
  await expect(readPairPreviews(request, read)).resolves.toEqual(data);
  const installation = ['backend', 'installation'];
  expect(read.mock.calls.map(([args]) => args)).toEqual([installation,
    ...[request.baseline, request.target].map(runtime =>
      ['stack', 'stop', 'store', 'live', '--keep-infrastructure', '--for-runtime', runtime, '--dry-run']), installation]);
});

it('bounds the dedicated transient unit inside the CLI deadline and only invokes read-only commands', async () => {
  const { request, obs, data } = previewFixture();
  runner.mockReset().mockImplementation(async () => ({ stdout: JSON.stringify({ ok: true, data: obs.shift() }) }));
  await expect(systemPreview(request)).resolves.toEqual(data);
  expect(runner).toHaveBeenCalledTimes(4);
  for (const [index, [exe, args, options]] of runner.mock.calls.entries()) {
    expect(exe).toBe('/usr/bin/systemd-run');
    expect(args).toEqual(expect.arrayContaining(['--uid=1001', '--gid=1002', '--property=NoNewPrivileges=yes',
      '--property=BindPaths=/srv/state:/srv/view', '--property=RuntimeMaxSec=85s', '--property=TimeoutStopSec=3s',
      '--property=KillMode=control-group', '--json']));
    expect(args).not.toContain('--property=RuntimeMaxSec=2h');
    expect(args).not.toContain('--review');
    if (index === 1 || index === 2) expect(args).toContain('--dry-run');
    else expect(args.slice(-2)).toEqual(['backend', 'installation']);
    expect(options).toEqual({ timeout: 90_000, maxBuffer: 1024 * 1024,
      env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
  }
});

it.each([
  { protocol: 2 }, { current: 'e'.repeat(64) }, { revision: 8 }, { previous: 'd'.repeat(64) },
  { bootstrap: 'f'.repeat(64) }, { selectedAt: '2026-02-21T12:01:00.000Z' }, { extra: 'field' },
])('rejects selector drift at a stable activation fence %o', async drift => {
  const { request, installed, obs } = previewFixture();
  obs[3] = { ...installed, selection: { ...installed.selection, ...drift } };
  await expect(readPairPreviews(request, async () => obs.shift())).rejects.toThrow();
});

it.each([0, 3])('rejects pending activation on snapshot %d', async index => {
  const { request, installed, obs } = previewFixture();
  const read = vi.fn(async () => {
    const reply = obs.shift();
    return read.mock.calls.length === index + 1 ? { ...installed, activation: { pending: true } } : reply;
  });
  await expect(readPairPreviews(request, read)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(index + 1);
});

it.each([
  { baseline: 'not-a-digest' }, { stack: 'other/name' }, { project: '--review' }, { executable: 'alternate' },
])('rejects invalid scope or unknown inputs before running commands %o', async change => {
  const { request } = previewFixture();
  const read = vi.fn();
  await expect(readPairPreviews({ ...request, ...change }, read)).rejects.toThrow();
  await expect(readPairPreviews({ ...request, baseline: request.target }, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

type Report = ReturnType<typeof previewFixture>['data']['reports'][number];
const invalid: Array<[string, (item: Report) => void]> = [
  ['project', r => { r.project = 'other'; }],
  ['keep infrastructure', r => { delete r.keepInfrastructure; }],
  ['digest', r => { r.digest = 'f'.repeat(64); }],
  ['unconfirmed target', r => { r.targets[0]!.reason = 'not ready'; }],
  ['target count', r => { r.targets.length = 0; }],
  ['application set', r => { r.targets[0]!.applications = []; }],
  ['runtime', r => { r.backupWindow.target = '1'.repeat(64); }],
  ['minutes', r => { r.backupWindow.minutes = 30; }],
  ['database', r => { r.backupWindow.infrastructure.database = '8'.repeat(64); }],
  ['container identity', r => { r.backupWindow.infrastructure.containers[0]!.id = '2'.repeat(64); }],
];
it.each(invalid)('rejects divergent previews for %s', async (_label, change) => {
  const { request, data, obs } = previewFixture();
  change(data.reports[1]!);
  await expect(readPairPreviews(request, async () => obs.shift())).rejects.toThrow();
});
