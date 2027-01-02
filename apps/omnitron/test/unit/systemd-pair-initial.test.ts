import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { guardianStopProperties } from '../../src/daemon/system-guardian-unit.js';
import { renderSystemdUnit, OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../../src/commands/service-units.js';
import { checkInitialConfig, checkInitialIntent, initialHash as sha, parseInitialPublication } from '../../src/commands/systemd-pair-initial-record.js';
import { createInitialUnit, initialSystemPairCommand, type InitialPairSystem } from '../../src/commands/systemd-pair-initial.js';
import { systemPairCommand } from '../../src/commands/systemd-pair.js';

type Role = 'owner' | 'backend';
const names = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };
const actor = { uid: 901, gid: 910, username: 'resident', homedir: '/home/resident' };
const home = actor.homedir + '/.omnitron', artifact = 'a'.repeat(64);
const base = home + '/runtime/releases/' + artifact, cwd = base + '/packages/0';
const render = (role: Role) => renderSystemdUnit({ scope: 'system', execPath: base + '/node',
  entryPath: cwd + '/dist/daemon/managed-entry.js', workdir: cwd, nodeArgs: [], args: [role],
  path: base + ':/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin', stderrLog: '',
  identity: { user: actor.username, home: actor.homedir }, environment: { OMNITRON_HOME: home },
  ...(role === 'owner' ? { restart: false, forceKill: false } : {}) });
const record = Buffer.from(JSON.stringify({ protocol: 1, instanceHome: home, directory: home + '/execution', scope: 'system', cwd,
  environment: { HOME: actor.homedir, OMNITRON_HOME: home, OMNITRON_EXAMPLE: 'never-print-fixture' },
  owner: { label: 'dev.omnitron.owner', unit: names.owner, artifact },
  backend: { label: 'dev.omnitron.daemon', unit: names.backend, artifact } }));
const evidence = {
  operation: 'initial-system-plan', protocol: 1, actor, instanceHome: home, instance: ['1', '2', '3'], registry: ['1', '4', '5'],
  selection: { protocol: 1, revision: 1, current: artifact, previous: null, bootstrap: artifact, selectedAt: '2027-01-02T14:30:00.000Z' },
  config: sha('config'), launcher: sha('launcher'), record: sha(record), ownerUnit: sha(render('owner')), backendUnit: sha(render('backend')),
};
const encode = (text: string) => Buffer.from(text).toString('base64url');
const published = (fields = {}) => {
  const data = { ...evidence, ...fields };
  return JSON.stringify({ phase: 'published', review: sha(JSON.stringify(data)), ...data });
};
const publication = encode(published());

function fixture() {
  const identity = { uid: actor.uid, gid: actor.gid, machine: 'machine', group: 'workers' };
  const slots: Partial<Record<Role, { id: string; body: string }>> = {};
  const journal: Record<string, string> = {};
  const effects: string[] = [];
  let locked = false;
  const effect = (name: string) => { expect(locked).toBe(true); effects.push(name); };
  const unexpected = (): never => { throw Error('Unexpected operation'); };
  const system: InitialPairSystem = {
    lock: () => { expect(locked).toBe(false); locked = true; return () => { locked = false; }; },
    identity: () => ({ ...identity }), record: () => '1:2', publication: () => sha('anchor'),
    unitIdentity: role => slots[role]?.id ?? null,
    unit: role => slots[role]?.body ?? unexpected(),
    marker: stage => journal[stage] ?? null,
    mark(stage, body) { effect(stage); expect(journal[stage]).toBeUndefined(); journal[stage] = body; },
    absent: role => { expect(slots[role]).toBeUndefined(); },
    create(role, body) {
      effect(role);
      expect(slots[role]).toBeUndefined();
      expect(body).toBe(render(role));
      slots[role] = { body, id: role === 'owner' ? '3:4:5' : '3:6:7' };
      return slots[role].id;
    },
    reload() { effect('reload'); },
    facts: role => ({ ...Object.fromEntries(guardianStopProperties.map(k => [k, ''])), NeedDaemonReload: 'no',
      LoadState: 'loaded', KillMode: 'control-group', ActiveState: 'inactive', SubState: 'dead', MainPID: '0', Job: '',
      User: actor.username, Group: '', Id: names[role], FragmentPath: '/etc/systemd/system/' + names[role], WorkingDirectory: cwd }),
    property: (role, name) => name === 'ExecStartEx'
      ? [[base + '/node', [base + '/node', cwd + '/dist/daemon/managed-entry.js', role], []]] : [],
    mountIdentity: unexpected, replace: unexpected, start: unexpected, attest: unexpected,
  };
  const call = (action: string, review?: string, raw = publication) => initialSystemPairCommand(action, raw, review, system);
  return { system, slots, journal, identity, effects, call };
}

const pair = { owner: artifact, backend: artifact };
const site = { account: actor.username, home, state: home, record: evidence.record, from: pair, to: pair };

it('refuses ordinary review and start after reload without the initial installed receipt', () => {
  const { system, call, effects } = fixture();
  const { review } = call('review'), mark = system.mark;
  system.mark = (stage, body) => {
    if (stage === 'installed') throw Error('lost before installed');
    mark(stage, body);
  };
  expect(() => call('install', review)).toThrow('lost before installed');
  expect(call('observe', review)).toMatchObject({ phase: 'partial', present: ['owner', 'backend'] });
  expect(() => systemPairCommand('review', site, undefined, system)).toThrow('initial registration');
  expect(() => systemPairCommand('start', site, review, system)).toThrow('initial registration');
  expect(effects).toEqual(['intent', 'owner', 'backend', 'reload']);
});

it('binds a fresh native review to both receipts and checks them before each start', () => {
  const { system, call, journal } = fixture();
  call('install', call('review').review);
  const { review } = systemPairCommand('review', site, undefined, system);
  const starts: Role[] = [];
  const facts = system.facts;
  system.facts = role => starts.includes(role)
    ? { ...facts(role), ActiveState: 'active', SubState: 'running', MainPID: '12' } : facts(role);
  system.attest = () => {};
  system.start = role => { starts.push(role); delete journal['installed']; };
  const saved = { ...journal };
  for (const changed of [{}, { installed: saved['installed'] }, { ...saved, installed: '{}' },
    { ...saved, intent: saved['intent']!.replace('"protocol":1', '"protocol":2') },
    { ...saved, installed: saved['installed']!.replace('3:4:5', '3:6:7') },
    { ...saved, installed: saved['installed']!.replace('3:4:5', '3:8:9') }]) {
    delete journal['intent'];
    delete journal['installed'];
    Object.assign(journal, changed);
    expect(() => systemPairCommand('start', site, review, system)).toThrow();
    expect(starts).toEqual([]);
  }
  Object.assign(journal, saved);
  expect(() => systemPairCommand('start', site, review, system)).toThrow('initial registration');
  expect(starts).toEqual(['owner']);
});

it('installs only independently rendered units and observes a lost reply without a second effect', () => {
  const { call, effects, slots } = fixture();
  const preview = call('review');
  expect(preview.phase).toBe('reviewed');
  expect(preview.review).not.toBe(preview.publication);
  expect(() => call('install', preview.publication)).toThrow('review changed');
  expect(effects).toEqual([]);
  const result = call('install', preview.review);
  expect(result).toMatchObject({ phase: 'installed', present: ['owner', 'backend'], runtime: artifact });
  expect(JSON.stringify([preview, result, slots])).not.toContain('never-print-fixture');
  expect(call('observe', preview.review)).toEqual(result);
  expect(call('install', preview.review)).toEqual(result);
  expect(() => call('review')).toThrow('claimed');
  expect(effects).toEqual(['intent', 'owner', 'backend', 'reload', 'installed']);
  slots.owner!.id = 'another-inode';
  expect(() => call('observe', preview.review)).toThrow('original registration');
  expect(() => call('install', preview.review)).toThrow('original registration');
  expect(effects).toHaveLength(5);
});

it('requires the exact private intent, execution directory, active file and roles', () => {
  const plan = parseInitialPublication(publication);
  const file = ['1', '2', '3'], execution = ['1', '4', '5'];
  const intent = Buffer.from(JSON.stringify({ protocol: 1, review: plan.review, file, execution }));
  const verify = (bytes: Buffer, active = record, stamp = file, directory = execution) =>
    checkInitialIntent(plan, active, bytes, stamp, directory);
  expect(() => verify(intent)).not.toThrow();
  for (const invalid of [() => verify(intent, record, execution), () => verify(intent, record, file, file),
    () => verify(intent, Buffer.from('invalid')), () => verify(Buffer.from('invalid'))]) expect(invalid).toThrow('publication');
  for (const altered of [record.toString().replace('omnitron-daemon.service', 'other.service'),
    record.toString().replace('"HOME":"/home/resident"', '"HOME":"/home/another"'),
    record.toString().replace('"HOME":', '"OMNITRON_SOCKET":"/other/daemon.sock","HOME":'),
    record.toString().replace('"HOME":', '"HOME":"/other","HOME":')]) {
    const changed = Buffer.from(altered);
    expect(() => checkInitialIntent({ ...plan, record: sha(changed) }, changed, intent, file, execution)).toThrow('publication');
  }
});

it('does not confirm a unit replaced while the receipt is being recorded', () => {
  const { call, system, slots, effects } = fixture();
  const mark = system.mark, { review } = call('review');
  system.mark = (stage, body) => {
    mark(stage, body);
    if (stage === 'installed') slots.backend!.id = 'other';
  };
  expect(() => call('install', review)).toThrow('registration changed');
  expect(() => call('observe', review)).toThrow('original registration');
  expect(() => call('install', review)).toThrow('original registration');
  expect(effects).toEqual(['intent', 'owner', 'backend', 'reload', 'installed']);
});

it('binds the dedicated first initialization to the exact config file and published selection', () => {
  const { protocol, instanceHome, instance, registry, selection, launcher } = evidence;
  const policy = { role: 'slave', initialized: true, initializedAt: selection.selectedAt, executionHost: { enabled: true } };
  const bytes = Buffer.from(JSON.stringify(policy, null, 2) + '\n'), config = sha(bytes);
  const plan = parseInitialPublication(encode(published({ config })));
  const review = sha(JSON.stringify({ operation: 'initialize-system-slave', protocol, actor, instanceHome, instance,
    registry, selection, config, launcher, policy }));
  const file = ['1', '2', '5'], intent = Buffer.from(JSON.stringify({ protocol, review, file }));
  expect(() => checkInitialConfig(plan, bytes, file, intent)).not.toThrow();
  expect(() => checkInitialConfig(plan, bytes, file)).not.toThrow();
  expect(() => checkInitialConfig(plan, bytes, registry, intent)).toThrow();
  expect(() => checkInitialConfig({ ...plan, launcher: sha('other') }, bytes, file, intent)).toThrow();
  const other = Buffer.from(JSON.stringify({ ...policy, role: 'master' }));
  expect(() => checkInitialConfig({ ...plan, config: sha(other) }, other, file)).toThrow();
});

it('rejects noncanonical data, unrelated identities, changed first selection and untrusted policy before dispatch', () => {
  const { call, effects } = fixture();
  for (const input of [publication + '=', 'A'.repeat(8193), encode(' ' + published()),
    encode(published().replace('{', '{"phase":"published",')), encode(published({ extra: 'never-print-fixture' })),
    encode(published().replace('published', 'checked')), encode(published().replace('resident', 'other')),
    encode(published({ actor: { ...actor, uid: 0 } })), encode(published({ instanceHome: '/home/other/.omnitron' })),
    encode(published({ selection: { ...evidence.selection, bootstrap: 'f'.repeat(64) } })),
    encode(published({ selection: { ...evidence.selection, revision: 2 } })),
    encode(published({ ownerUnit: sha(render('owner').replace('Restart=no', 'Restart=always')) })),
    encode(published({ backendUnit: sha(render('backend').replace('User=resident', 'User=root')) })),
    encode(published({ ownerUnit: evidence.backendUnit, backendUnit: evidence.ownerUnit }))]) {
    expect(() => call('review', undefined, input)).toThrow(/exact published|administrator-rendered/);
  }
  for (const action of ['install', 'observe', 'start', 'enable', 'replace']) expect(() => call(action)).toThrow();
  expect(effects).toEqual([]);
});

it.each(['account', 'group', 'machine', 'instance', 'record', 'job', 'existing', 'journal'])(
  'refuses changed %s after review without any native effect', fault => {
    const { system, slots, journal, identity, call, effects } = fixture();
    const { review } = call('review');
    if (fault === 'account') identity.uid++;
    if (fault === 'group') identity.gid++;
    if (fault === 'machine') identity.machine = 'other';
    if (fault === 'instance') system.record = () => '1:3';
    if (fault === 'record') system.publication = () => sha('different');
    if (fault === 'job') system.absent = () => { throw Error('existing job'); };
    if (fault === 'existing') slots.backend = { id: 'prior', body: render('backend') };
    if (fault === 'journal') journal['intent'] = 'prior';
    expect(() => call('install', review)).toThrow();
    expect(effects).toEqual([]);
  },
);

it.each(['first', 'second', 'reload', 'confirmation'])('never replays after interruption at %s', step => {
  const { system, call, effects } = fixture();
  const { review } = call('review');
  const interrupted = (): never => { throw Error('interrupted'); };
  const create = system.create;
  system.create = (role, body) => step === (role === 'owner' ? 'first' : 'second') ? interrupted() : create(role, body);
  if (step === 'reload') system.reload = interrupted;
  if (step === 'confirmation') system.property = interrupted;
  expect(() => call('install', review)).toThrow('interrupted');
  const before = [...effects];
  expect(() => call('install', review)).toThrow('Incomplete');
  expect(call('observe', review)).toMatchObject({ phase: 'partial', present: step === 'first' ? [] :
    step === 'second' ? ['owner'] : ['owner', 'backend'] });
  expect(effects).toEqual(before);
});

it('stops after publication drift between roles and withholds a receipt for an active manager', () => {
  for (const change of ['anchor', 'running']) {
    const { system, call, journal, effects } = fixture();
    const { review } = call('review'), create = system.create, facts = system.facts;
    if (change === 'anchor') system.create = (role, body) => {
      const id = create(role, body);
      system.publication = () => sha('changed');
      return id;
    };
    else system.facts = role => ({ ...facts(role), ActiveState: 'active', SubState: 'running', MainPID: '123' });
    expect(() => call('install', review)).toThrow();
    expect(journal['installed']).toBeUndefined();
    expect(effects).toEqual(change === 'anchor' ? ['intent', 'owner'] : ['intent', 'owner', 'backend', 'reload']);
  }
});

it.skipIf(process.platform === 'win32')('publishes a new unit without replacing an incumbent or following a link', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'new-unit-'));
  try {
    const file = path.join(directory, names.owner), other = path.join(directory, names.backend);
    createInitialUnit(directory, 'owner', render('owner'));
    expect(fs.statSync(file).mode & 0o7777).toBe(0o644);
    expect(fs.statSync(file).nlink).toBe(1);
    expect(() => createInitialUnit(directory, 'owner', 'different')).toThrow();
    fs.symlinkSync(file, other);
    expect(() => createInitialUnit(directory, 'backend', 'different')).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(render('owner'));
    expect(fs.lstatSync(other).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(directory).sort()).toEqual(Object.values(names).sort());
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
