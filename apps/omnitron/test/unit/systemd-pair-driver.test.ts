import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardianGroupIdentity } from '../../src/daemon/system-guardian-cgroup.js';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { beforeEach, expect, it, vi } from 'vitest';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT, renderSystemdUnit } from '../../src/commands/service-units.js';
import type { ResidentPairReview } from '../../src/commands/service-resident-pair.js';
import { assertTargetGeneration, inspectTransition, nativePairDigest, pairDriver, type NativeFence, type PairHost, type PairJournal } from '../../src/commands/systemd-pair-driver.js';
import { guardianStopProperties } from '../../src/daemon/system-guardian-unit.js';
import type { RuntimeUpdateIdentity } from '../../src/shared/dto/runtime-update.js';

vi.mock('@omnitron-dev/common/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@omnitron-dev/common/process-identity')>(), readProcessLifetime: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(readProcessLifetime).mockImplementation(pid => ({ state: 'alive', identity: 'birth-' + pid }));
});

type Role = 'owner' | 'backend';
const names = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };
const site = { account: 'resident', home: '/private/instance', state: '/var/lib/sample-state' };
const sha = (letter: string) => letter.repeat(64);
const from = { owner: sha('a'), guardian: sha('a'), backend: sha('b'), record: sha('1') };
const to = { owner: sha('c'), guardian: sha('c'), backend: sha('c'), record: sha('2') };
const review: ResidentPairReview = { review: sha('d'), revision: 13, selectionRevision: 13, from, to, active: from };
const base = (artifact: string) => site.home + '/runtime/releases/' + artifact;
const bindings = 'TemporaryFileSystem=/private:mode=0755\nBindPaths=/var/lib/sample-state:/private/instance\n' +
  'BindReadOnlyPaths=/var/lib/reviewed/sample:/opt/services/sample\nGroup=workers\n';

function render(role: Role, artifact: string) {
  return renderSystemdUnit({ scope: 'system', execPath: base(artifact) + '/node', workdir: base(artifact) + '/packages/0',
    entryPath: base(artifact) + '/packages/0/dist/daemon/managed-entry.js', args: [role], nodeArgs: [], path: '/usr/bin:/bin',
    stderrLog: '/tmp/test', identity: { user: site.account, home: '/var/lib/sample' }, environment: { OMNITRON_HOME: site.home },
    ...(role === 'owner' ? { restart: false, forceKill: false } : {}) }).replace('[Service]\n', '[Service]\n' + bindings);
}

/** Disk, loaded definitions, live processes and the private selector move independently. */
function fixture() {
  const unit = { owner: render('owner', from.owner), backend: render('backend', from.guardian) };
  const loaded = { owner: from.owner, backend: from.guardian };
  const pid = { owner: 21, backend: 22 };
  const state = { active: from, mount: '1:2', directory: '3:4', ownerGroup: '5:6',
    observeOwner: () => {}, lose: '', refuse: '', onIntent: (_operation: string) => {}, after: (_operation: string) => {} };
  const effects: string[] = [], receipts: string[] = [];
  const perform = (name: string, mutate: () => void) => {
    effects.push(name);
    if (state.refuse === name) throw Error('manager refused');
    mutate();
    state.after(name);
    if (state.lose === name) throw Error('reply lost');
  };
  const identity = (): RuntimeUpdateIdentity => ({
    scope: 'system', ownerId: 'lifetime-' + pid.owner, ownerLifetime: 'birth-' + pid.owner, ownerPid: pid.owner,
    guardianPid: pid.backend, backendPid: pid.backend + 1, revision: 13, retiredPids: [pid.backend, pid.backend + 1, 58],
    owner: state.active.owner, guardian: state.active.guardian, backend: state.active.backend,
    ownerCommit: state.active.owner.slice(0, 40), backendCommit: state.active.backend.slice(0, 40),
  });
  const host: PairHost = {
    identity: () => ({ uid: 997, gid: 987, group: 'workers', machine: 'fixture' }),
    record(request) {
      if (request.record !== state.active.record || request.to.owner !== state.active.owner ||
          request.to.backend !== state.active.guardian) throw Error('private selector changed');
      return state.directory;
    },
    unit: role => unit[role],
    mountIdentity: () => state.mount,
    facts: role => ({ ...Object.fromEntries(guardianStopProperties.map(key => [key, ''])),
      NeedDaemonReload: unit[role] === render(role, loaded[role]) ? 'no' : 'yes', LoadState: 'loaded',
      KillMode: 'control-group', Id: names[role], FragmentPath: '/etc/systemd/system/' + names[role], User: site.account,
      Group: 'workers', WorkingDirectory: base(loaded[role]) + '/packages/0', Job: '',
      Delegate: 'no', ControlGroup: '/system.slice/' + names[role],
      ActiveState: pid[role] ? 'active' : 'inactive', SubState: pid[role] ? 'running' : 'dead', MainPID: String(pid[role]) }),
    property(role, name) {
      if (name === 'BindReadOnlyPaths') return [['/var/lib/reviewed/sample', '/opt/services/sample', false, 16_384]];
      if (name === 'BindPaths') return [[site.state, site.home, false, 16_384]];
      if (name === 'TemporaryFileSystem') return [['/private', 'mode=0755']];
      const root = base(loaded[role]);
      return [[root + '/node', [root + '/node', root + '/packages/0/dist/daemon/managed-entry.js', role], []]];
    },
    stop: role => perform('stop ' + role, () => { pid[role] = 0; }),
    replace(role, previous, body) {
      perform('replace ' + role, () => {
        if (unit[role] !== previous || pid.owner || pid.backend) throw Error('unsafe unit replacement');
        unit[role] = body;
      });
    },
    reload() {
      perform('reload owner', () => {
        for (const role of ['owner', 'backend'] as const) loaded[role] = unit[role].includes(to.owner) ? to.owner : from.owner;
      });
    },
    start: role => perform('start ' + role, () => { pid[role] = (role === 'owner' ? 41 : 42) + (state.active === from ? 10 : 0); }),
    attest(role, actual, request) {
      if (pid[role] !== actual || request.to[role] !== loaded[role]) throw Error('wrong native process');
    },
  };
  const journal: PairJournal = (operation, completed) => {
    const key = operation.action + ' ' + operation.role;
    receipts.push(operation.direction + ' ' + key + (completed ? ' done' : ' intent'));
    if (!completed) state.onIntent(key);
  };
  const fence: NativeFence = (_host, current, onlyOwner) => {
    if (onlyOwner) state.observeOwner();
    return {
      owner: { group: '/owner', identity: state.ownerGroup, lifetimes: ['worker-58'] },
      backend: onlyOwner ? null : { group: '/guardian', directoryId: '8:9',
        guardianProcess: String(current.guardianPid), backendProcess: String(current.backendPid) },
    };
  };
  const empty = vi.fn((name: string) => {
    if (pid[name === SYSTEMD_UNIT ? 'backend' : 'owner']) throw Error('live native members');
  });
  const { token } = inspectTransition(site, review, host);
  const singleton = vi.fn((group: string, member: number) => group + ':' + member);
  const driver = pairDriver(site, review, token, journal, host, fence, empty, singleton);
  return { driver, state, host, identity, effects, receipts, token, pid, unit, loaded, empty, singleton };
}

const stopping = ['stop backend', 'stop owner'];
const starting = ['replace owner', 'replace backend', 'reload owner', 'start owner', 'start backend'];

const boot = '11111111-1111-4111-8111-111111111111:';
const previous = { pid: 41, lifetime: boot + '100' };

function idleFixture() {
  const f = fixture();
  f.state.active = to;
  for (const role of ['owner', 'backend'] as const) {
    f.unit[role] = render(role, to.owner);
    f.loaded[role] = to.owner;
  }
  f.pid.owner = 51;
  f.pid.backend = 52;
  const lifetimes = new Map([[51, boot + '202'], [52, boot + '201']]);
  vi.mocked(readProcessLifetime).mockImplementation(pid => {
    const identity = lifetimes.get(pid);
    return identity ? { state: 'alive', identity } : { state: 'dead' };
  });
  return { ...f, lifetimes };
}

it('binds both later native lifetimes and the two singleton cgroups without dispatching a job', () => {
  const f = idleFixture();
  const observed = f.driver.idleTarget(previous);
  expect(observed).toEqual({ ownerPid: 51, ownerLifetime: boot + '202', guardianPid: 52,
    guardianLifetime: boot + '201', fenceSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const expected = [
    ['/system.slice/' + names.owner, 51], ['/system.slice/' + names.backend, 52],
  ];
  expect(f.singleton.mock.calls).toEqual([...expected, ...expected]);
  expect(f.driver.idleTarget(previous)).toEqual(observed);
  f.singleton.mockReturnValue('another-directory');
  expect(f.driver.idleTarget(previous).fenceSha256).not.toBe(observed.fenceSha256);
  assertTargetGeneration(observed, { ...f.identity(), ownerLifetime: observed.ownerLifetime });
  expect(f.effects).toEqual([]);
  expect(f.receipts).toEqual([]);
});

it.each(['owner', 'backend'] as const)('requires a singleton %s cgroup including descendant processes', role => {
  const f = idleFixture();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-pair-')));
  try {
    const createGroup = (dir: string, descendants: number, pid: number) => {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'cgroup.type'), 'domain\n');
      fs.writeFileSync(path.join(dir, 'cgroup.events'), 'populated 1\nfrozen 0\n');
      fs.writeFileSync(path.join(dir, 'cgroup.stat'), 'nr_descendants ' + descendants + '\nnr_dying_descendants 0\n');
      fs.writeFileSync(path.join(dir, 'cgroup.procs'), pid + '\n');
    };
    for (const service of ['owner', 'backend'] as const)
      createGroup(path.join(root, names[service]), 0, f.pid[service]);
    f.singleton.mockImplementation((group, pid) => guardianGroupIdentity(path.join(root, path.basename(group)), [pid]));
    f.driver.idleTarget(previous);
    const group = path.join(root, names[role]);
    fs.writeFileSync(path.join(group, 'cgroup.stat'), 'nr_descendants 1\nnr_dying_descendants 0\n');
    createGroup(path.join(group, 'nested'), 0, 100);
    expect(() => f.driver.idleTarget(previous)).toThrow('nested process');
    expect(f.effects).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.each(['active predecessor', 'unknown predecessor', 'same owner', 'same guardian', 'earlier', 'reboot',
  'invalid lifetime', 'owner missing', 'guardian missing', 'shared PID', 'process changed', 'stale unit',
  'different mount', 'extra member', 'group changed', 'PID reuse'])('refuses an idle target with %s', fault => {
  const f = idleFixture();
  switch (fault) {
    case 'active predecessor': f.lifetimes.set(previous.pid, previous.lifetime); break;
    case 'unknown predecessor': vi.mocked(readProcessLifetime).mockReturnValue({ state: 'unknown' }); break;
    case 'same owner': f.lifetimes.set(51, previous.lifetime); break;
    case 'same guardian': f.lifetimes.set(52, previous.lifetime); break;
    case 'earlier': f.lifetimes.set(52, boot + '99'); break;
    case 'reboot': f.lifetimes.set(51, boot.replace('1', '2') + '300'); break;
    case 'invalid lifetime': f.lifetimes.set(51, boot + 'unknown'); break;
    case 'owner missing': f.pid.owner = 0; break;
    case 'guardian missing': f.pid.backend = 0; break;
    case 'shared PID': f.pid.owner = f.pid.backend; break;
    case 'process changed': f.host.attest = () => { throw Error('wrong executable'); }; break;
    case 'stale unit': f.unit.backend = render('backend', from.owner); f.loaded.backend = from.owner; break;
    case 'different mount': f.state.mount = '1:9'; break;
    case 'extra member': f.singleton.mockImplementationOnce(() => { throw Error('not alone'); }); break;
    case 'group changed': f.singleton.mockReturnValueOnce('different'); break;
    case 'PID reuse': f.singleton.mockImplementationOnce(() => { f.lifetimes.set(52, boot + '203'); return 'group'; }); break;
    default: throw Error('Unknown native observation case');
  }
  expect(() => f.driver.idleTarget(previous)).toThrow();
  expect(f.effects).toEqual([]);
  expect(f.receipts).toEqual([]);
});

it.each(['owner PID', 'guardian PID', 'owner claim', 'owner reuse', 'guardian reuse', 'exited'])(
  'rechecks both native identities at acceptance after %s drift', fault => {
    const f = idleFixture();
    const idle = f.driver.idleTarget(previous);
    const current = { ...f.identity(), ownerLifetime: idle.ownerLifetime };
    if (fault === 'owner PID') current.ownerPid++;
    if (fault === 'guardian PID') current.guardianPid++;
    if (fault === 'owner claim') current.ownerLifetime = boot + '205';
    if (fault === 'owner reuse') f.lifetimes.set(51, boot + '205');
    if (fault === 'guardian reuse') f.lifetimes.set(52, boot + '205');
    if (fault === 'exited') f.lifetimes.delete(52);
    expect(() => assertTargetGeneration(idle, current)).toThrow();
  });

it('stops guardian before owner, starts owner first, then restores the exact original mixed service definitions', async () => {
  const f = fixture(), initial = { ...f.unit };
  expect(f.driver.stopped()).toBe(false);
  await f.driver.stop(f.identity());
  expect(f.driver.stopped()).toBe(true);
  f.state.active = to;
  startPair(f, 'target');
  expect(f.unit.owner).toEqual(render('owner', to.owner));
  expect(f.unit.backend).toEqual(render('backend', to.guardian));
  await f.driver.stop(f.identity());
  f.state.active = from;
  startPair(f, 'previous');
  expect(f.unit).toEqual(initial);
  expect(f.loaded).toEqual({ owner: from.owner, backend: from.guardian });
  expect(f.identity().backend).toBe(from.backend);
  expect(f.effects).toEqual([...stopping, ...starting, ...stopping, ...starting]);
  expect(f.receipts).toEqual([...stopping.map(name => 'previous ' + name), ...starting.map(name => 'target ' + name),
    ...stopping.map(name => 'target ' + name), ...starting.map(name => 'previous ' + name)]
    .flatMap(name => [name + ' intent', name + ' done']));
});

it('reverses a partial owner write while systemd still has the original loaded pair', async () => {
  const f = fixture(), initial = { ...f.unit };
  await f.driver.stop(f.identity());
  f.state.active = to;
  f.state.refuse = 'replace backend';
  expect(() => startPair(f, 'target')).toThrow();
  expect(f.unit).toEqual({ owner: render('owner', to.owner), backend: initial.backend });
  expect(f.receipts.at(-1)).toBe('target replace backend intent');
  expect(f.driver.stopped()).toBe(true);
  f.state.active = from;
  startPair(f, 'previous');
  expect(f.unit).toEqual(initial);
  expect(f.effects).toEqual([...stopping, 'replace owner', 'replace backend', 'replace owner', 'reload owner', 'start owner', 'start backend']);
});

it.each([...stopping, ...starting])('observes the exact completed state after a lost %s acknowledgement', async lost => {
  const f = fixture();
  f.state.lose = lost;
  await f.driver.stop(f.identity());
  f.state.active = to;
  startPair(f, 'target');
  expect(f.effects).toEqual([...stopping, ...starting]);
  expect(f.receipts).toHaveLength(2 * f.effects.length);
  expect(f.receipts.filter(entry => entry.endsWith(lost + ' done'))).toHaveLength(1);
});

it.each(['mount', 'private directory', 'policy', 'selection', 'guardian PID', 'owner PID', 'controller hash'])(
  'blocks a changed %s without dispatching a stop', async fault => {
    const f = fixture(), current = f.identity();
    if (fault === 'mount') f.state.mount = '1:3';
    if (fault === 'private directory') f.state.directory = '3:5';
    if (fault === 'policy') f.unit.backend = f.unit.backend.replace('[Service]\n', '[Service]\nExecStop=/bin/false\n');
    if (fault === 'selection') f.state.active = to;
    if (fault === 'guardian PID') f.pid.backend++;
    if (fault === 'owner PID') f.pid.owner++;
    if (fault === 'controller hash') current.backend = sha('9');
    await expect(f.driver.stop(current)).rejects.toThrow();
    expect(f.effects).toEqual([]);
  });

it.each(['owner PID', 'owner cgroup', 'mount', 'guardian returned'])('leaves the owner running after %s drift at the first stop', async fault => {
  const f = fixture();
  f.state.after = operation => {
    if (operation !== 'stop backend') return;
    if (fault === 'owner PID') f.pid.owner++;
    if (fault === 'owner cgroup') f.state.ownerGroup = '5:7';
    if (fault === 'mount') f.state.mount = '1:9';
    if (fault === 'guardian returned') f.pid.backend = 33;
  };
  await expect(f.driver.stop(f.identity())).rejects.toThrow();
  expect(f.effects).toEqual(['stop backend']);
  expect(f.pid.owner).toBeGreaterThan(0);
});

it.each(['backend', 'owner'] as const)('rechecks the %s PID after writing the stop intent', async role => {
  const f = fixture();
  f.state.onIntent = operation => { if (operation === 'stop ' + role) f.pid[role] += 100; };
  await expect(f.driver.stop(f.identity())).rejects.toThrow();
  expect(f.effects).not.toContain('stop ' + role);
});

it('does not start the guardian if the owner changes while the intent is being saved', async () => {
  const f = fixture();
  await f.driver.stop(f.identity());
  f.state.active = to;
  f.state.onIntent = operation => { if (operation === 'start backend') f.pid.owner += 100; };
  expect(() => startPair(f, 'target')).toThrow();
  expect(f.effects).not.toContain('start backend');
});

it('requires matching private selection, revision and external review hash in the native plan', () => {
  const f = fixture();
  for (const token of ['', f.token.slice(1), f.token + '0', 'z'.repeat(64)])
    expect(() => pairDriver(site, review, token, vi.fn(), f.host)).toThrow('binding');
  expect(() => inspectTransition(site, { ...review, selectionRevision: 5 }, f.host)).toThrow();
  expect(() => inspectTransition(site, { ...review, active: to }, f.host)).toThrow();
  expect(nativePairDigest(f.token, review, sha('e'))).not.toBe(nativePairDigest(f.token, review, sha('f')));
  expect(nativePairDigest(f.token, review, sha('e'))).not.toBe(nativePairDigest(f.token, { ...review, revision: 14 }, sha('e')));
  expect(f.effects).toEqual([]);
});

it.each(starting)('rejects a replaced application mount after journaling %s and before issuing it', async action => {
  const f = fixture();
  await f.driver.stop(f.identity());
  f.state.active = to;
  f.state.onIntent = name => { if (name === action) f.state.mount = '1:99'; };
  expect(() => startPair(f, 'target')).toThrow();
  expect(f.effects).toEqual([...stopping, ...starting.slice(0, starting.indexOf(action))]);
  expect(f.receipts.at(-1)).toBe('target ' + action + ' intent');
});

it.each([...stopping, ...starting])('does not replay or confirm an unobserved %s operation', async refused => {
  const f = fixture();
  f.state.refuse = refused;
  await expect((async () => {
    await f.driver.stop(f.identity());
    f.state.active = to;
    startPair(f, 'target');
  })()).rejects.toThrow('unconfirmed');
  expect(f.effects.at(-1)).toBe(refused);
  expect(f.effects.filter(operation => operation === refused)).toHaveLength(1);
  expect(f.receipts.at(-1)).toMatch(new RegExp(refused + ' intent$'));
});

it.each(['gone', 'permanent', 'PID reuse', 'policy drift', 'admission revoked', 'lost acknowledgement'])(
  'only repeats observations between backend and owner stops (%s)', async fault => {
    const f = fixture(), current = f.identity();
    const group = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pair-owner-')));
    const members = path.join(group, 'cgroup.procs');
    fs.writeFileSync(path.join(group, 'cgroup.type'), 'domain\n');
    fs.writeFileSync(path.join(group, 'cgroup.events'), 'populated 1\nfrozen 0\n');
    fs.writeFileSync(path.join(group, 'cgroup.stat'), 'nr_descendants 0\nnr_dying_descendants 0\n');
    fs.writeFileSync(members, '21\n58\n999\n');
    const observations = vi.fn(() => { guardianGroupIdentity(group, [21, 58]); });
    f.state.observeOwner = observations;
    if (fault === 'lost acknowledgement') f.state.lose = 'stop owner';
    let revoked = false;
    const validate = () => { if (revoked) throw Error('admission revoked'); };
    vi.useFakeTimers();
    try {
      const pending = f.driver.stop(current, validate);
      const success = fault === 'gone' || fault === 'lost acknowledgement';
      const checked = success ? expect(pending).resolves.toBeUndefined() : expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.effects).toEqual(['stop backend']);
      expect(f.receipts.at(-1)).toBe('previous stop owner intent');
      expect(observations).toHaveBeenCalledTimes(1);
      if (fault !== 'permanent') fs.writeFileSync(members, '58\n21\n');
      if (fault === 'policy drift') f.state.mount = '1:999';
      if (fault === 'admission revoked') revoked = true;
      if (fault === 'PID reuse') vi.mocked(readProcessLifetime).mockImplementation(pid =>
        ({ state: 'alive', identity: pid === 58 ? 'reused' : 'birth-' + pid }));
      await vi.advanceTimersByTimeAsync(1600);
      await checked;
      expect(f.effects).toEqual(success ? stopping : ['stop backend']);
      expect(f.receipts.filter(value => value.endsWith(' intent'))).toEqual(['previous stop backend intent', 'previous stop owner intent']);
      if (success) {
        expect(observations).toHaveBeenCalledTimes(3);
        expect(f.driver.stopped()).toBe(true);
        f.state.active = to;
        startPair(f, 'target');
        f.state.lose = '';
        await f.driver.stop(f.identity());
        f.state.active = from;
        startPair(f, 'previous');
        expect(f.loaded).toEqual({ owner: from.owner, backend: from.guardian });
        expect(f.effects).toEqual([...stopping, ...starting, ...stopping, ...starting]);
      }
    } finally {
      vi.useRealTimers();
      fs.rmSync(group, { recursive: true, force: true });
    }
  });

function startPair(f: ReturnType<typeof fixture>, direction: 'target' | 'previous') {
  f.driver.startGuardian(direction, f.driver.startOwner(direction));
}
