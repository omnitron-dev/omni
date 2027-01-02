import { expect, it, vi } from 'vitest';
import { readEmptyPairPreviews, readPairPreviews, renewalWorker, systemPreview } from '../../src/commands/systemd-preview.js';
import { checkedPairPreview, emptySystemIntent, pairPreviewSource, requirePreviewBoot } from '../../src/shared/system-preview.js';
import { previewFixture } from './systemd-preview.fixture.js';

const runner = vi.hoisted(() => vi.fn());

function vacantPreview() {
  const { request: named, installed } = previewFixture();
  const { project: _p, stack: _s, ...input } = named;
  const { baseline, target } = input;
  const build = { commit: 'e'.repeat(40), dirty: false };
  const execution = {
    mode: 'resident', phase: 'active', handoffSupported: true, recovery: { status: 'ready' }, connection: { status: 'connected' },
    ownerBuild: build, owner: { pid: 49, id: '10000000-0000-4000-8000-000000000000' }, epoch: 2, observedAgeMs: 500,
    supervision: { type: 'independent', guardianPid: 50, guardianBuild: build,
      ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service' },
    blockers: { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 0 },
  };
  const status = { target: 'local', nodeId: 'local', via: 'unix', pid: 51, build, execution,
    appsTotal: 0, appsOnline: 0, apps: [], errors: [] };
  const source = { checked: true, current: baseline, candidate: baseline, schemaScope: 'node',
    coldStackAdmissionProtocol: 1, runtimeRestartProtocol: 1, directPairRestartProtocol: 1,
    infrastructure: { protocol: 1, coverage: 'reviewed-declarations', digest: emptySystemIntent,
      intentDigest: emptySystemIntent, containers: [] } };
  const candidate = { ...source, candidate: target, returnCheck: { ...source, revision: installed.selection.revision } };
  const registry = { online: true, projects: [] };
  const replies: unknown[] = [installed, status, registry, [], source, status, registry, [], candidate, status, installed];
  return { request: { ...input, empty: true }, replies, source, candidate, status };
}

it('observes both artifacts and the return as the service account without issuing a stop', async () => {
  const { request, replies } = vacantPreview();
  runner.mockReset().mockImplementation(async () => ({ stdout: JSON.stringify({ ok: true, data: replies.shift() }) }));
  const result = await systemPreview(request);
  expect(result.reports.map(report => report.backupWindow.target)).toEqual([request.baseline, request.target]);
  expect(result.reports[0]).toMatchObject({ kind: 'empty-system', projects: [], stacks: [], backupOperations: [], assignments: [] });
  expect(runner.mock.calls.map(([, args]) => args.slice(args.indexOf('--json') + 1))).toEqual([
    ['backend', 'installation'], ['status'], ['project', 'list'], ['stack', 'list'],
    ['backend', 'select', request.baseline, '--check'], ['status'], ['project', 'list'], ['stack', 'list'],
    ['backend', 'select', request.target, '--check', '--check-return', request.baseline], ['status'], ['backend', 'installation'],
  ]);
  expect(runner.mock.calls.reduce((sum, [, , options]) => sum + options.timeout, 0)).toBeLessThan(390_000);
});

it('refuses partial, mixed, stale or busy observations on the empty path', async () => {
  const { request, replies, status, source, candidate } = vacantPreview();
  const { execution } = status;
  const invalid: [number, unknown][] = [
    [1, { ...status, apps: [{}] }], [2, { online: false, projects: [] }], [2, { online: true }], [3, undefined],
    [4, { ...source, infrastructure: { ...source.infrastructure, coverage: 'certified-declarations' } }],
    [5, { ...status, execution: { ...execution, epoch: 3 } }], [6, { online: true, projects: [{ enabledStacks: [] }] }],
    [7, [{ project: 'assigned', stacks: [] }]],
    ...[{ controlPlaneDatabase: null }, { containers: [{}] }, { intentDigest: '1'.repeat(64) }]
      .map(fields => [8, { ...candidate, infrastructure: { ...candidate.infrastructure, ...fields } }] as [number, unknown]),
    [8, { ...candidate, returnCheck: { ...candidate.returnCheck, revision: 1 } }],
    [8, { ...candidate, directPairRestartProtocol: undefined }], [8, { ...candidate, schemaScope: 'enrolled-node' }],
    [9, { ...status, execution: { ...execution, blockers: { ...execution.blockers, backupOperations: 1 } } }],
    [9, { ...status, execution: { ...execution, blockers: {} } }], [10, null],
  ];
  for (const [index, invalidReply] of invalid) {
    const obs = [...replies];
    obs[index] = invalidReply;
    await expect(readEmptyPairPreviews(request, async () => obs.shift())).rejects.toThrow();
  }
  await expect(systemPreview({ ...request, stack: 'named' })).rejects.toThrow();
});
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
      ['stack', 'stop', 'store', 'live', '--keep-infrastructure', '--for-runtime', runtime, '--dry-run']),
    ['stack', 'status', 'store', 'live'], ['stack', 'start', 'store', 'live', '--infrastructure', 'preserve', '--dry-run'],
    ['stack', 'status', 'store', 'live'], installation]);
});

it('bounds the dedicated transient unit inside the CLI deadline and only invokes read-only commands', async () => {
  const { request, obs, data } = previewFixture();
  runner.mockReset().mockImplementation(async () => ({ stdout: JSON.stringify({ ok: true, data: obs.shift() }) }));
  await expect(systemPreview(request)).resolves.toEqual(data);
  expect(runner).toHaveBeenCalledTimes(7);
  let total = 0;
  for (const [index, [exe, args, options]] of runner.mock.calls.entries()) {
    const seconds = [20, 90, 90, 25, 90, 25, 20][index]!;
    total += seconds;
    expect(exe).toBe('/usr/bin/systemd-run');
    expect(args).toEqual(expect.arrayContaining(['--uid=1001', '--gid=1002', '--property=NoNewPrivileges=yes',
      '--property=BindPaths=/srv/state:/srv/view', '--property=RuntimeMaxSec=' + (seconds - 5) + 's', '--property=TimeoutStopSec=3s',
      '--property=KillMode=control-group', '--json']));
    expect(args).not.toContain('--property=RuntimeMaxSec=2h');
    expect(args).not.toContain('--review');
    if (index === 1 || index === 2 || index === 4) expect(args).toContain('--dry-run');
    else if (index === 3 || index === 5) expect(args.slice(-4)).toEqual(['stack', 'status', 'store', 'live']);
    else expect(args.slice(-2)).toEqual(['backend', 'installation']);
    expect(options).toEqual({ timeout: seconds * 1000, maxBuffer: 1024 * 1024,
      env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
  }
  expect(total).toBeLessThan(390);
});

it.each([
  { protocol: 2 }, { current: 'e'.repeat(64) }, { revision: 8 }, { previous: 'd'.repeat(64) },
  { bootstrap: 'f'.repeat(64) }, { selectedAt: '2026-02-21T12:01:00.000Z' }, { extra: 'field' },
])('rejects selector drift at a stable activation fence %o', async drift => {
  const { request, installed, obs } = previewFixture();
  obs[6] = { ...installed, selection: { ...installed.selection, ...drift } };
  await expect(readPairPreviews(request, async () => obs.shift())).rejects.toThrow();
});

it.each([0, 6])('rejects pending activation on snapshot %d', async index => {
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

it.each(['missing', 'relocated', 'changed generation', 'other source'] as const)(
  'projects only scoped digests and blocks an unconfirmed return (%s)', async fault => {
    const { request, scope, obs, stack, data, start } = previewFixture();
    if (fault === 'missing') obs[3] = obs[5] = { ...stack, infrastructureReview: null };
    if (fault === 'relocated') start.digest = 'b'.repeat(64);
    const result = await readPairPreviews(request, async () => obs.shift());
    expect(JSON.stringify(result)).not.toContain('private-fixture-value');
    const app = structuredClone(stack.apps[0]!);
    if (fault === 'changed generation') app.generation = '12345678-0000-4000-8000-123456780000';
    if (fault === 'other source') app.release.treeSha256 = 'f'.repeat(64);
    const { source } = pairPreviewSource(scope, [{ name: app.handleKey, generation: app.generation, origin: app.release }]);
    expect(() => requirePreviewBoot(result.boot!, source)).toThrow();
    expect(checkedPairPreview(result, scope).boot?.source).toBe(data.boot.source);
    const { revision, reports } = data;
    expect(checkedPairPreview({ revision, reports }, scope)).toEqual({ revision, reports });
  });

it('allows a single-use reconcile return under both cold protocols and an explicitly empty review', async () => {
  const { request, data, obs, stack } = previewFixture();
  obs[3] = obs[5] = { ...stack, infrastructureReview: null, infrastructureMode: 'reconcile' };
  const result = await readPairPreviews(request, async () => obs.shift());
  expect(() => requirePreviewBoot(result.boot!, data.boot.source)).not.toThrow();
});

it.each([undefined, { state: 'unreported' }])('binds the working-tree generations with release %o', async release => {
  const { request, obs, stack, start, scope } = previewFixture();
  const app = { ...stack.apps[0]!, release };
  obs[3] = obs[5] = { ...stack, selectedRelease: undefined, apps: [app] };
  obs[4] = { ...start, selection: { workingTree: true } };
  const result = await readPairPreviews(request, async () => obs.shift());
  const { source } = pairPreviewSource(scope, [{ name: app.handleKey, generation: app.generation, origin: { state: 'unreported' } }]);
  expect(() => requirePreviewBoot(result.boot!, source)).not.toThrow();
});

it.each(['managed origin', 'application only', 'unreported ID', 'modified', 'absent release'] as const)(
  'keeps %s outside the authority of a direct rollback', async fault => {
    const { request, obs, stack, start } = previewFixture();
    if (fault === 'managed origin') obs[3] = { ...stack, config: { type: 'local', managedOrigin: request } };
    else if (fault === 'application only') obs[4] = { ...start, targets: [{ node: 'local', applicationOnly: true }] };
    else {
      const release = fault === 'unreported ID' ? { state: 'unreported', releaseId: 'old' } :
        fault === 'modified' ? { state: 'modified' } : undefined;
      obs[3] = obs[5] = { ...stack, apps: [{ ...stack.apps[0]!, release }],
        ...(fault !== 'absent release' && { selectedRelease: undefined }) };
      if (fault !== 'absent release') obs[4] = { ...start, selection: { workingTree: true } };
    }
    await expect(readPairPreviews(request, async () => obs.shift())).rejects.toThrow();
  });

it.each(['consumer', 'launch', 'source', 'container', 'scope', 'policy', 'revision', 'protocol', 'target'] as const)(
  'does not accept a drifted %s as rollback evidence', async fault => {
    const { request, obs, stack, start, data } = previewFixture();
    if (fault === 'consumer') stack.apps[0]!.release.consumer.manifestSha256 = 'd'.repeat(64);
    if (fault === 'launch') stack.apps[0]!.release.launchId = '12345678-0000-4000-8000-123456780000';
    if (fault === 'source') start.selection.release = 'producer';
    if (fault === 'container') start.targets[0]!.infrastructure.containers[0]!.id = 'e'.repeat(64);
    if (fault === 'scope') obs[3] = { ...stack, runtimeScope: { project: 'else', stack: 'live' } };
    if (fault === 'policy') obs[5] = { ...stack, infrastructureReview: 'e'.repeat(64) };
    if (fault === 'revision') obs[5] = { ...stack, selectedRelease: { ...stack.selectedRelease, id: 'new' } };
    if (fault === 'protocol') data.reports[0]!.backupWindow.infrastructure.runtimeRestartProtocol = 2;
    if (fault === 'target') obs[4] = { ...start, targets: [...start.targets, start.targets[0]] };
    await expect(readPairPreviews(request, async () => obs.shift())).rejects.toThrow();
  });

it.each([false, true])('revalidates only the registered preservation in the service view (native drift %s)', async drift => {
  const { request, scope, installed, obs, start, stack } = previewFixture();
  const verifyRoles = vi.fn();
  const worker = renewalWorker(request, { selection: installed.selection, verifyRoles });
  const native = start.targets[0]!.infrastructure;
  const renewal = { protocol: 1, scope, runtime: scope, previous: 'e'.repeat(64), current: drift ? '1'.repeat(64) : native.digest,
    savedStart: stack.infrastructureReview, currentStart: start.digest, launch: 'renew', digest: '2'.repeat(64),
    applied: false, containers: native.containers.map(row => ({ ...row, changed: true })) };
  const responses = [{ roles: 1 }, ...obs, renewal, { roles: 2 }, { ...renewal, applied: true }];
  runner.mockReset().mockImplementation(async () => ({ stdout: JSON.stringify({ ok: true, data: responses.shift() }) }));
  if (drift) await expect(worker.inspect()).rejects.toThrow('native preservation');
  else {
    await expect(worker.inspect()).resolves.toMatchObject({ renewal });
    expect(verifyRoles.mock.calls).toEqual([[{ roles: 1 }], [{ roles: 2 }]]);
    await expect(worker.apply('--checkout-restart')).rejects.toThrow();
    await expect(worker.apply(renewal.digest)).resolves.toEqual({ ...renewal, applied: true });
  }
  const commands = runner.mock.calls.map(([, argv]) => {
    expect(argv).toEqual(expect.arrayContaining(['--uid=1001', '--gid=1002', '--property=BindPaths=/srv/state:/srv/view']));
    return argv.slice(argv.indexOf('--json') + 1);
  });
  const target = ['stack', 'revalidate', 'store', 'live'];
  expect(commands.filter(args => args.includes('revalidate'))).toEqual(drift ? [target] : [target, [...target, '--review', renewal.digest]]);
  expect(commands.filter(args => args.includes('--review'))).toHaveLength(drift ? 0 : 1);
});
