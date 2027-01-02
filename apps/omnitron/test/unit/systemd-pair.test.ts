import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renderSystemdUnit, OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../../src/commands/service-units.js';
import { guardianStopProperties } from '../../src/daemon/system-guardian-unit.js';
import { readPairPreparation, replaceReviewedUnit, systemPairCommand, verifyPriorPreparation, type PairSystem, type SystemPairRequest } from '../../src/commands/systemd-pair.js';

it.skipIf(process.platform === 'win32').each([0o644, 0o640, 0o600])(
  'preserves the exact unit permissions %i during replacement and return', mode => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-mode-'));
    try {
      for (const role of ['owner', 'backend'] as const) {
        const file = path.join(directory, role === 'owner' ? OWNER_SYSTEMD_UNIT : SYSTEMD_UNIT);
        fs.writeFileSync(file, 'original');
        fs.chmodSync(file, mode);
        const { uid, gid } = fs.statSync(file);
        for (const [before, after] of [['original', 'replacement'], ['replacement', 'original']] as const) {
          replaceReviewedUnit(directory, role, before, after);
          expect(fs.statSync(file)).toMatchObject({ uid, gid, nlink: 1 });
          expect(fs.statSync(file).mode & 0o7777).toBe(mode);
          expect(fs.readFileSync(file, 'utf8')).toBe(after);
        }
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  },
);

it.skipIf(process.platform === 'win32')('refuses unexpected or changed units without leaving a temporary file', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-refusal-'));
  const file = path.join(directory, OWNER_SYSTEMD_UNIT);
  try {
    fs.writeFileSync(file, 'current');
    for (const mode of [0o666, 0o744, 0o644]) {
      fs.chmodSync(file, mode);
      expect(() => replaceReviewedUnit(directory, 'owner', mode === 0o644 ? 'stale' : 'current', 'new')).toThrow();
      expect(fs.readdirSync(directory)).toEqual([OWNER_SYSTEMD_UNIT]);
      expect(fs.statSync(file).mode & 0o7777).toBe(mode);
      expect(fs.readFileSync(file, 'utf8')).toBe('current');
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

const request: SystemPairRequest = { account: 'resident', home: '/private/instance', state: '/var/lib/sample-state',
  from: { owner: 'a'.repeat(64), backend: 'b'.repeat(64) }, to: { owner: 'c'.repeat(64), backend: 'd'.repeat(64) }, record: 'e'.repeat(64) };
type Role = 'owner' | 'backend';
const names = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };

it.skipIf(!process.getuid)('binds private preparation bytes to their publication and rejects any consumed attempt', () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-preparation-'));
  const dir = path.join(runtime, 'local-updates');
  const write = (file: string, value: object) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const id = (data: object) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const plan = { protocol: 1, instance: request.home };
  const digest = id(plan);
  const resident = 'a'.repeat(64);
  const file = path.join(dir, 'prepared.json');
  const prior = path.join(dir, 'current.json');
  const receipt = path.join(runtime, 'resident-pair.json');
  const prepared = { protocol: 1, digest, plan };
  const read = () => readPairPreparation(request, process.getuid!(), digest, resident, (_site, _uid, fn) => fn(dir, runtime));
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    write(path.join(runtime, 'state.db'), {});
    const replacement = (sha: string) => verifyPriorPreparation(request, process.getuid!(), sha, resident, (_site, _uid, fn) => fn(dir, runtime));
    const pending = { ...plan, systemPair: { hostReview: resident } };
    const other = { protocol: 1, digest: id(pending), plan: pending };
    write(file, other);
    expect(() => replacement(id(other))).toThrow('already includes');
    write(file, prepared);
    expect(() => replacement(id(other))).toThrow('changed');
    expect(() => replacement(id(prepared))).not.toThrow();
    const first = read();
    expect(first.prepared).toEqual(prepared);
    expect(read()).toStrictEqual(first);
    fs.renameSync(file, file + '.old');
    write(file, prepared);
    expect(read().identity).not.toBe(first.identity);
    fs.chmodSync(file, 0o644);
    expect(read).toThrow('Unsafe');
    fs.unlinkSync(file);
    fs.symlinkSync(file + '.old', file);
    expect(read).toThrow('Unsafe');
    fs.unlinkSync(file);
    fs.linkSync(file + '.old', file);
    expect(read).toThrow('Unsafe');
    fs.unlinkSync(file + '.old');
    for (const marker of [path.join(dir, digest + '.json'), path.join(runtime, 'resident-pair-' + resident + '.original'),
      path.join(runtime, 'resident-pair-' + resident + '.receipt')]) {
      write(marker, {});
      expect(read).toThrow('unconsumed');
      fs.unlinkSync(marker);
    }
    write(prior, { ...prepared, phase: 'aborted' });
    expect(read).toThrow('unconsumed');
    const previous = { protocol: 1, digest: id({}), plan: {} };
    write(prior, { ...previous, phase: 'draining' });
    expect(read).toThrow('unconsumed');
    write(prior, { ...previous, phase: 'accepted' });
    const accepted = read();
    write(receipt, { protocol: 1, review: resident, phase: 'restored' });
    expect(read).toThrow('unconsumed');
    write(receipt, { protocol: 1, review: 'e'.repeat(64), phase: 'applying' });
    expect(read).toThrow('unconsumed');
    write(receipt, { protocol: 1, review: 'e'.repeat(64), phase: 'applied' });
    expect(read().identity).not.toBe(accepted.identity);
  } finally { fs.rmSync(runtime, { recursive: true, force: true }); }
});

function render(role: Role, id: string) {
  const root = request.home + '/runtime/releases/' + id;
  return renderSystemdUnit({ scope: 'system', execPath: root + '/node', workdir: root + '/packages/0',
    entryPath: root + '/packages/0/dist/daemon/managed-entry.js', args: [role], nodeArgs: [], path: '/usr/bin:/bin',
    stderrLog: '/tmp/test', identity: { user: request.account, home: '/var/lib/sample' }, environment: { OMNITRON_HOME: request.home },
    ...(role === 'owner' ? { restart: false, forceKill: false } : {}) }).replace('[Service]\n',
    '[Service]\nTemporaryFileSystem=/private:mode=0755\nBindPaths=/var/lib/sample-state:/private/instance\n' +
    'BindReadOnlyPaths=/var/lib/reviewed/sample:/opt/services/sample\nGroup=workers\n');
}
function fixture() {
  const unit = { owner: render('owner', request.from.owner), backend: render('backend', request.from.backend) };
  const loaded = { ...request.from };
  const pid = { owner: 0, backend: 0 }, effects: string[] = [];
  const override: Record<string, string> = {};
  let revision = '42:43', state = request.record, fail = false;
  const os: PairSystem = {
    identity: () => ({ uid: 997, gid: 987, group: 'workers', machine: 'fixture' }),
    record(input) { if (input.record !== state) throw Error('active record'); return revision; },
    mountIdentity: () => '7:130',
    unit: role => unit[role],
    facts: role => ({ ...Object.fromEntries(guardianStopProperties.map(key => [key, ''])), NeedDaemonReload: 'no', LoadState: 'loaded',
      KillMode: 'control-group', Id: names[role], FragmentPath: '/etc/systemd/system/' + names[role], User: 'resident', Group: 'workers',
      WorkingDirectory: request.home + '/runtime/releases/' + loaded[role] + '/packages/0',
      ActiveState: pid[role] ? 'active' : 'inactive', SubState: pid[role] ? 'running' : 'dead', MainPID: String(pid[role]), Job: '', ...override }),
    property(role, name) {
      if (name === 'BindReadOnlyPaths') return [['/var/lib/reviewed/sample', '/opt/services/sample', false, 16_384]];
      if (name === 'BindPaths') return [[request.state, request.home, false, 16_384]];
      if (name === 'TemporaryFileSystem') return [['/private', 'mode=0755']];
      const base = request.home + '/runtime/releases/' + loaded[role];
      return [[base + '/node', [base + '/node', base + '/packages/0/dist/daemon/managed-entry.js', role], []]];
    },
    replace(role, before, after) {
      if (unit[role] !== before || fail && role === 'backend') throw Error('simulated interruption');
      unit[role] = after; effects.push('replace ' + role);
    },
    reload() {
      for (const role of ['owner', 'backend'] as const) loaded[role] = unit[role].includes(request.to[role]) ? request.to[role] : request.from[role];
      effects.push('reload');
    },
    start(role) { effects.push('start ' + role); pid[role] = role === 'owner' ? 419 : 827; },
    attest(role, actual) { if (actual !== pid[role]) throw Error('native identity mismatch'); },
  };
  return { os, unit, pid, effects, override, interrupt: (v: boolean) => { fail = v; }, move: () => { revision = '42:44'; },
    record: (v: string) => { state = v; }, call: (act: string, token?: string, input = request) => systemPairCommand(act, input, token, os) };
}

it.each(['legacy', 'registered'])('updates a %s pair, resumes an interrupted write and observes a repeated start', registration => {
  const f = fixture(), original = 'a'.repeat(64);
  f.os.marker = stage => registration === 'legacy' ? null : JSON.stringify(stage === 'intent'
    ? { protocol: 1, review: original, publication: 'b'.repeat(64) }
    : { protocol: 1, review: original, units: { owner: '1:4:7', backend: '1:5:9' } });
  const { review } = f.call('review');
  f.interrupt(true);
  expect(() => f.call('install', review)).toThrow('interruption');
  expect(f.effects).toEqual(['replace owner']);
  f.interrupt(false);
  f.call('install', review);
  expect(f.unit).toEqual({ owner: render('owner', request.to.owner), backend: render('backend', request.to.backend) });
  expect(f.call('start', review).native.map(job => job.mainPid)).toEqual([419, 827]);
  f.call('start', review);
  expect(f.effects).toEqual(['replace owner', 'replace backend', 'reload', 'start owner', 'start backend']);
});

it('restores two different original role hashes and the exact original native policy under a fresh review', () => {
  const f = fixture(), before = { ...f.unit };
  f.call('install', f.call('review').review);
  const rollback = { ...request, from: request.to, to: request.from, record: 'f'.repeat(64) };
  f.record(rollback.record);
  f.call('install', f.call('review', undefined, rollback).review, rollback);
  expect(f.unit).toEqual(before);
});

it.each(['account', 'namespace', 'extra directive', 'scope', 'role', 'drop-in', 'job', 'stop side effect',
  'dirty reload', 'native program', 'privileged flag', 'foreign root', 'replacement record', 'active', 'changed review', 'wrong target',
  'replaced application copy', 'writable application mount', 'system mount', 'overlapping mount', 'wrong loaded mounts'])('refuses %s before a native effect', fault => {
  const f = fixture(), { review } = f.call('review');
  const input = structuredClone(request);
  if (fault === 'account') f.override['User'] = 'other';
  if (fault === 'namespace') f.unit.owner = f.unit.owner.replace('BindPaths=/var/lib/sample-state:', 'BindPaths=/var/lib/other:');
  if (fault === 'extra directive') f.unit.owner = f.unit.owner.replace('[Service]\n', '[Service]\nRestartPreventExitStatus=9\n');
  if (fault === 'scope') f.override['FragmentPath'] = '/etc/systemd/user/' + OWNER_SYSTEMD_UNIT;
  if (fault === 'role') f.unit.backend = f.unit.owner;
  if (fault === 'drop-in') f.override['DropInPaths'] = '/etc/other.conf';
  if (fault === 'job') f.override['Job'] = '893';
  if (fault === 'stop side effect') f.override['ConsistsOf'] = 'other.service';
  if (fault === 'dirty reload') f.override['NeedDaemonReload'] = 'unknown';
  if (fault === 'native program' || fault === 'privileged flag' || fault === 'wrong loaded mounts') {
    const normal = f.os.property;
    f.os.property = (role, name) => {
      if (fault === 'wrong loaded mounts' && name === 'BindPaths') return [['/var/lib/another', request.home, false, 0]];
      if (name === 'ExecStartEx' && fault === 'native program') return [['/opt/unrelated', ['/opt/unrelated'], []]];
      const rows = normal(role, name) as unknown[][];
      if (name === 'ExecStartEx' && fault === 'privileged flag') rows[0]![2] = ['privileged'];
      return rows;
    };
  }
  if (fault === 'foreign root') f.move();
  if (fault === 'replacement record') f.record('f'.repeat(64));
  if (fault === 'active') f.pid.backend = 98;
  if (fault === 'wrong target') input.to.owner = '9'.repeat(64);
  if (fault === 'replaced application copy') f.os.mountIdentity = () => '7:197';
  if (fault === 'writable application mount') f.unit.owner = f.unit.owner.replace('BindReadOnlyPaths=', 'BindPaths=');
  if (fault === 'system mount') f.unit.owner = f.unit.owner.replace('/opt/services/sample', '/usr/bin');
  if (fault === 'overlapping mount') f.unit.owner = f.unit.owner.replace('Group=workers', 'BindReadOnlyPaths=/srv/other:/opt/services/sample/sub\nGroup=workers');
  expect(() => f.call('install', fault === 'changed review' ? '8'.repeat(64) : review, input)).toThrow();
  expect(f.effects).toEqual([]);
});

it('refuses a mixed pair or a changed kernel process before starting the next role', () => {
  const f = fixture(), { review } = f.call('review');
  expect(() => f.call('start', review)).toThrow('Install');
  expect(f.effects).toEqual([]);
  f.call('install', review);
  f.pid.owner = 42;
  f.os.attest = () => { throw Error('kernel credential mismatch'); };
  expect(() => f.call('start', review)).toThrow('kernel credential');
  expect(f.effects).not.toContain('start backend');
});
