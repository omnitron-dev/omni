import { afterEach, expect, it, vi } from 'vitest';
import { initialSystemPairCommand, type InitialPairSystem } from '../../src/commands/systemd-pair-initial.js';
import { initialHash as sha } from '../../src/commands/systemd-pair-initial-record.js';
import { systemPairCommand } from '../../src/commands/systemd-pair.js';
import { OWNER_SYSTEMD_UNIT, renderSystemdUnit, SYSTEMD_UNIT } from '../../src/commands/service-units.js';
import { guardianStopProperties } from '../../src/daemon/system-guardian-unit.js';
import { InitialPairError, installInitialPair } from '../../src/services/initial-node-pair.js';

const elapsed = vi.hoisted(() => ({ ms: 0 }));
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { elapsed.ms += ms; } }));
afterEach(() => { vi.restoreAllMocks(); elapsed.ms = 0; });

const site = { rootRuntime: '/root/.omnitron-maintenance/runtime/releases/' + 'a'.repeat(64),
  userRuntime: '/opt/omnitron/first-6790294c-9318-444b-a47a-9a31b13751c7/source', account: 'resident',
  home: '/var/lib/resident', artifact: 'a'.repeat(64), commit: 'b'.repeat(40) };
const { account, home, artifact, commit } = site;
const instanceHome = home + '/.omnitron', directory = instanceHome + '/runtime', base = directory + '/releases/' + artifact;
const cwd = base + '/packages/0', launcher = directory + '/bin/omnitron';
const actor = { uid: 912, gid: 913, username: account, homedir: home };
const selection = { protocol: 1, revision: 1, current: artifact, previous: null, bootstrap: artifact, selectedAt: '2027-01-02T01:30:00.000Z' };
const policy = { role: 'slave', initialized: true, initializedAt: selection.selectedAt, executionHost: { enabled: true } };
const common = { protocol: 1, actor, instanceHome, instance: ['4', '7', '1'], registry: ['4', '8', '1'], selection,
  config: sha(JSON.stringify(policy, null, 2) + '\n'),
  launcher: sha("#!/bin/sh\nexport OMNITRON_HOME='" + instanceHome + "'\nexec '" + base + "/node' '" +
    cwd + "/dist/cli/installed.js' \"$@\"\n") };
type Role = 'owner' | 'backend';
const unit = (role: Role) => renderSystemdUnit({ scope: 'system', execPath: base + '/node', entryPath: cwd + '/dist/daemon/managed-entry.js',
  workdir: cwd, path: base + ':/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin', args: [role], nodeArgs: [], stderrLog: '',
  identity: { user: account, home }, environment: { OMNITRON_HOME: instanceHome },
  ...(role === 'owner' ? { restart: false, forceKill: false } : {}) });
const initialization = { operation: 'initialize-system-slave', ...common, policy };
const plan = { operation: 'initial-system-plan', ...common, record: sha('record'), ownerUnit: sha(unit('owner')), backendUnit: sha(unit('backend')) };
const build = { commit, dirty: false, builtAt: selection.selectedAt };
const names = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };
const ids = { owner: 32, backend: 33 };
const version = '1.2.3', role = (pid: number) => ({ pid, version, ...build });
function status() {
  return { pid: 34, version, build, target: 'local', nodeId: 'local', via: 'unix', cli: { ...role(51), origin: 'build' },
    roles: { owner: role(32), guardian: role(33), backend: role(34) }, apps: [] as string[], appsTotal: 0, appsOnline: 0, errors: [],
    execution: { mode: 'resident', handoffSupported: true, phase: 'active', epoch: 1, connection: { status: 'connected' },
      owner: { id: '1f4fa9c3-359c-4038-8db0-188919fae178', pid: 32 }, ownerVersion: version, ownerBuild: { ...build },
      observedAgeMs: 0, recovery: { status: 'ready' },
      supervision: { type: 'independent', ownerUnit: names.owner, backendUnit: names.backend, guardianPid: 33,
        guardianBuild: { ...build }, guardianVersion: version } } };
}

// Exercise both native CLI handlers against an in-memory service manager.
// No command, file, network or supervisor on the test machine is involved.
function fixture(fail?: string, mutate?: (s: ReturnType<typeof status>) => void) {
  const calls: string[][] = [], phases: string[] = [], effects: string[] = [];
  const slots: Partial<Record<Role, string>> = {}, running = new Set<Role>();
  const journal: Record<string, string> = {};
  const unexpected = (): never => { throw Error('Unexpected machine operation'); };
  const os: InitialPairSystem = {
    identity: () => ({ uid: actor.uid, gid: actor.gid, group: 'group', machine: 'machine' }),
    lock: () => () => {}, record: () => '4:7', publication: () => sha('anchor'),
    marker: stage => journal[stage] ?? null,
    mark(stage, body) { if (fail === 'partial' && stage === 'installed') throw Error('lost'); journal[stage] = body; },
    unitIdentity: roleName => slots[roleName] ? '3:4:' + ids[roleName] : null,
    unit: roleName => slots[roleName] ?? unexpected(), absent: () => {},
    create(roleName, body) { effects.push('create ' + roleName); slots[roleName] = body; return '3:4:' + ids[roleName]; },
    reload() { effects.push('reload'); },
    facts: r => ({ ...Object.fromEntries(guardianStopProperties.map(k => [k, ''])), NeedDaemonReload: 'no',
      LoadState: 'loaded', KillMode: 'control-group', ActiveState: running.has(r) ? 'active' : 'inactive',
      SubState: running.has(r) ? 'running' : 'dead', MainPID: running.has(r) ? String(ids[r]) : '0',
      Job: '', User: account, Group: '', Id: names[r], FragmentPath: '/etc/systemd/system/' + names[r], WorkingDirectory: cwd }),
    property: (r, name) => name === 'ExecStartEx'
      ? [[base + '/node', [base + '/node', cwd + '/dist/daemon/managed-entry.js', r], []]] : [],
    start(r) { running.add(r); effects.push('start ' + r); },
    mountIdentity: unexpected, replace: unexpected, attest: () => {},
  };
  let selected = false, observations = 0, probes = 0, health = 0;
  const io = {
    async phase(step: string) { phases.push(step); },
    async exec(argv: string[]) {
      calls.push(argv);
      const json = (data: unknown) => JSON.stringify({ ok: true, data }) + '\n';
      if (argv.includes('/usr/bin/mkdir')) {
        if (fail === 'existing') throw Object.assign(Error('private diagnostic'), { exitCode: 1 });
        return '';
      }
      if (!argv.includes('--json')) {
        expect(argv.slice(-6)).toEqual([launcher, 'service', 'install', '--scope', 'system', '--prepare']);
        return 'Prepared.\n';
      }
      const [command, action, step, ...rest] = argv.slice(argv.indexOf('--json') + 1);
      const opt = (flag: string) => rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined;
      if (command === 'backend') {
        if (action === 'install') return json({ id: artifact, directory: base, selected: false, build });
        if (action === 'installation') return json({ directory, selection: selected || fail === 'old' ? selection : null, activation: null });
        if (action === 'select') { selected = true; return json({ selection, launcher }); }
        if (action === 'status') {
          const { pid, build: stamp, execution } = status();
          probes++;
          if (fail === 'pending' && probes === 1) execution.recovery.status = 'pending';
          if (fail === 'late' && probes === 1) throw Object.assign(Error('socket starting'), { exitCode: 1 });
          if (fail === 'timeout' || (fail === 'late' && elapsed.ms < 31_000) || fail === 'changed-early' && probes === 1) {
            const { guardianVersion: _version, guardianBuild: _build, ...baseOnly } = execution.supervision;
            return json({ pid, build: stamp, execution: { ...execution, supervision: baseOnly } });
          }
          if (fail === 'changed-early') execution.epoch++;
          return json({ pid, build: stamp, execution });
        }
      }
      if (command === 'service' && ['initialize-system-slave', 'publish-initial-system-plan'].includes(action!)) {
        const isInit = action === 'initialize-system-slave', proof = isInit ? initialization : plan;
        const review = sha(JSON.stringify(proof));
        if (step !== '--check' && step !== review) return unexpected();
        return json({ phase: step === '--check' ? 'checked' : isInit ? 'initialized' : 'published',
          review, ...proof, ...(fail === 'changed' && !isInit && step !== '--check' && { record: sha('other') }) });
      }
      if (action === 'system-pair-initial') {
        const reply = initialSystemPairCommand(step!, opt('--publication')!, opt('--review'), os);
        if (step === 'install' && fail === 'lost') throw Error('lost');
        if (step === 'install' && fail === 'lost-frame') throw Object.assign(Error('lost'), { exitCode: -2 });
        if (step === 'install' && fail === 'lost-exit') throw Object.assign(Error('lost'), { exitCode: -1 });
        if (step === 'install' && fail === 'refused') throw Object.assign(Error('private diagnostic'), { exitCode: 1 });
        return json(reply);
      }
      if (action === 'system-pair') {
        const reply = systemPairCommand(step!, { account: opt('--account')!, home: opt('--instance')!, state: opt('--state')!,
          record: opt('--record')!, from: { owner: opt('--from-owner')!, backend: opt('--from-guardian')! },
          to: { owner: opt('--to-owner')!, backend: opt('--to-guardian')! } }, opt('--review'), os);
        if (step === 'start' && fail === 'start') throw Error('private diagnostic');
        return json(reply);
      }
      if (command === 'status') {
        const sample = status();
        if (++observations === 2) mutate?.(sample);
        return json(sample);
      }
      if (command === 'health') {
        if (fail === 'late' && ++health === 1) throw Object.assign(Error('degraded'), { exitCode: 1 });
        return json({ overall: 'healthy', apps: {}, daemon: { status: 'healthy',
          indicators: [{ name: 'heartbeat', status: fail === 'warning' ? 'warn' : 'pass' }] } });
      }
      return unexpected();
    },
  };
  return { calls, phases, effects, run: (input = site) => installInitialPair(input, io) };
}

it.each(['normal', 'lost', 'lost-frame', 'lost-exit', 'pending'])('installs the reviewed pair once, including a %s response', async mode => {
  const host = fixture(mode);
  await expect(host.run()).resolves.toEqual({ ownerPid: 32, guardianPid: 33, backendPid: 34 });
  expect(host.phases).toEqual(['installing', 'registering', 'starting', 'verifying']);
  expect(host.effects).toEqual(['create owner', 'create backend', 'reload', 'start owner', 'start backend']);
  expect(host.calls.filter(v => v.includes('system-pair-initial')).map(v => v[v.indexOf('system-pair-initial') + 1]))
    .toEqual(['review', 'install', 'observe']);
  expect(host.calls.filter(v => v.includes('system-pair')).map(v => v[v.indexOf('system-pair') + 1])).toEqual(['review', 'start']);
  expect(host.calls.filter(v => v.includes('backend') && v.includes('status'))).toHaveLength(mode === 'pending' ? 2 : 1);
  for (const v of host.calls) {
    expect(v.slice(0, 3)).toEqual(['/usr/bin/env', '--ignore-environment', '--chdir=/']);
    expect(v).not.toContain('up');
    expect(v).not.toContain('stack');
    if (v.includes('system-pair') || v.includes('system-pair-initial')) {
      expect(v).toContain(site.rootRuntime + '/node');
      expect(v).not.toContain('/usr/sbin/runuser');
      expect(v).not.toContain('OMNITRON_HOME=' + instanceHome);
    } else {
      expect(v).toContain('/usr/sbin/runuser');
      expect(v).toContain('OMNITRON_HOME=' + instanceHome);
      expect(v).not.toContain(site.rootRuntime + '/node');
    }
  }
});

it('waits for the asynchronous guardian report and a passing health check without another start', async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed.ms);
  const host = fixture('late');
  await expect(host.run()).resolves.toEqual({ ownerPid: 32, guardianPid: 33, backendPid: 34 });
  expect(elapsed.ms).toBe(33_000);
  expect(host.calls.filter(v => v.includes('health'))).toHaveLength(2);
  expect(host.calls.filter(v => v.includes('system-pair') && v.includes('start'))).toHaveLength(1);
});

it.each(['timeout', 'changed-early'])('refuses %s while waiting for the first guardian build', async mode => {
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed.ms);
  const host = fixture(mode);
  await expect(host.run()).rejects.toThrow(InitialPairError);
  expect(elapsed.ms).toBe(mode === 'timeout' ? 120_000 : 1000);
  expect(host.calls.some(v => v.includes('health'))).toBe(false);
  expect(host.calls.filter(v => v.includes('system-pair') && v.includes('start'))).toHaveLength(1);
});

it.each(['existing', 'old', 'changed', 'partial', 'refused', 'start', 'warning'])('stops on %s without a second issuance', async mode => {
  const host = fixture(mode);
  await expect(host.run()).rejects.toMatchObject({ message: expect.not.stringContaining('private diagnostic') });
  expect(host.calls.filter(v => v.includes('system-pair-initial') && v.includes('install')).length).toBeLessThanOrEqual(1);
  expect(host.effects.filter(e => e.startsWith('start'))).toHaveLength(['start', 'warning'].includes(mode) ? 2 : 0);
  if (mode === 'old') expect(host.calls.some(v => v.includes('select'))).toBe(false);
  if (mode === 'changed') expect(host.calls.some(v => v.includes('system-pair-initial'))).toBe(false);
  if (mode === 'existing') expect(host.calls).toHaveLength(1);
  if (mode === 'partial') expect(host.calls.at(-1)).toContain('observe');
  if (mode === 'refused') expect(host.calls.at(-1)).toContain('install');
});

it.each([
  (s: ReturnType<typeof status>) => { s.roles.owner.commit = 'c'.repeat(40); },
  (s: ReturnType<typeof status>) => { s.execution.epoch++; },
  (s: ReturnType<typeof status>) => { s.execution.supervision.guardianBuild.commit = 'd'.repeat(40); },
  (s: ReturnType<typeof status>) => { s.execution.ownerVersion = '9.9.9'; },
  (s: ReturnType<typeof status>) => { s.execution.supervision.guardianPid++; },
  (s: ReturnType<typeof status>) => { s.apps.push('other'); },
  (s: ReturnType<typeof status>) => { s.roles.backend.dirty = true; },
])('refuses a changed final observation (#%#)', async mutate => {
  await expect(fixture(undefined, mutate).run()).rejects.toThrow(InitialPairError);
});

it('rejects overlapping inputs, root service identities and noncanonical paths before touching the host', async () => {
  const host = fixture();
  for (const changes of [{ userRuntime: site.rootRuntime }, { account: 'root' }, { home: '/home/user/../other' }])
    await expect(host.run({ ...site, ...changes })).rejects.toThrow(InitialPairError);
  expect(host.calls).toHaveLength(0);
});
