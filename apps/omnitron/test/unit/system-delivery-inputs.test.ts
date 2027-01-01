import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { renderSystemdUnit } from '../../src/commands/service-units.js';
import { retireAcceptedUpload, systemDeliveryCommand } from '../../src/commands/system-delivery.js';
import { verifyOperatorInputs, verifyPlanInputs } from '../../src/commands/system-delivery-inputs.js';
import { deliveryRoot, deliverySite, inboxRoot, sshPublicPin } from '../../src/commands/system-delivery-site.js';
import { directPairFixture, systemPairHandoffFixture, systemPairPlanFixture } from './systemd-pair-plan.fixture.js';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function fixture() {
  const { raw } = systemPairHandoffFixture();
  const builds = structuredClone([raw.ownerBaseline, raw.baseline, raw.candidate] as const);
  const operator = hash('operator').slice(0, 40), operatorDigest = hash('operator-runtime');
  const receipt = { schema: 1, commit: operator, previous: raw.candidate.commit, runId: 42, attempt: 1,
    node: raw.candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: hash('archive'), bytes: 1234 };
  const proof = { schema: 2, intent: randomUUID(), workflow: operator, run: '43', attempt: '2',
    mixed: { hostReview: hash('a'), review: hash('b'), stacks: 2, applications: 2, revisions: [10, 11, 12] },
    retained: { hostReview: hash('c'), review: hash('d'), stacks: 3, applications: 3, revisions: [13, 13, 13] },
    finalRevision: 14, operator, operatorDigest, builds, applied: true, restored: true, resultSha256: hash('result') };
  const operatorInputs = (native = encode(receipt), evidence = encode(proof), changes = {}) => {
    const descriptor = compact({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
      operator: proof.operator, operatorDigest: proof.operatorDigest, nativeSha256: hash(native),
      archiveSha256: receipt.archive, bytes: receipt.bytes, proofSha256: hash(evidence), ...changes });
    return [descriptor, hash(descriptor), native, evidence] as const;
  };
  const verified = verifyOperatorInputs(...operatorInputs());
  const planInputs = (plan: unknown = raw, bytes = encode(plan), changes = {}) => {
    const descriptor = compact({ schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
      operator, operatorDigest, planSha256: hash(bytes), hostReview: hash(compact(plan)), ...changes });
    return [descriptor, hash(descriptor), bytes, raw.host.nodeId, verified] as const;
  };
  return { raw, receipt, proof, operatorInputs, planInputs, verified };
}

it('binds the two separately reviewed descriptors to all build receipts and the exact saved plan', () => {
  const { receipt, proof, raw, verified, operatorInputs, planInputs } = fixture();
  expect(verified).toEqual({ operator: receipt.commit, operatorDigest: receipt.runtime,
    archiveSha256: receipt.archive, bytes: receipt.bytes, builds: proof.builds });
  expect(verifyOperatorInputs(...operatorInputs(compact(receipt)))).toEqual(verified);
  expect(verifyPlanInputs(...planInputs())).toEqual({ hostReview: hash(compact(raw)), planSha256: hash(encode(raw)) });
});

function directInputs() {
  const { raw } = directPairFixture();
  const { proof, operatorInputs, planInputs, verified } = fixture();
  const { mixed: _mixed, retained: _retained, ...common } = proof;
  const direct = { hostReview: hash('direct'), review: hash('replacement'), stacks: 3, applications: 3, revisions: [5, 6, 7] };
  const automaticReturn = { hostReview: hash('failed-host'), review: hash('failed-plan'), stacks: 3, applications: 3,
      revisions: [3, 4, 5], phase: 'rolled-back', unhealthyMs: 30_000, observations: 3, failedGenerationSha256: hash('failed') };
  const rehearsal = { ...common, schema: 3, builds: [raw.baseline, raw.candidate], automaticReturn, direct, finalRevision: 7 };
  const check = (drift = {}) => verifyOperatorInputs(...operatorInputs(undefined, encode({ ...rehearsal, ...drift })));
  return { check, rehearsal, raw, proof, direct, automaticReturn, planInputs, verified, operatorInputs };
}

it('requires a completed three-stack direct round trip with the two exact native receipts', () => {
  const { check, rehearsal, raw, proof, direct, automaticReturn, planInputs, verified } = directInputs();
  const op = check();
  const plan = (value = raw, operator = op) => {
    const [descriptor, digest, bytes] = planInputs(value);
    return verifyPlanInputs(descriptor, digest, bytes, value.host.nodeId, operator);
  };
  expect(plan()).toEqual({ hostReview: hash(compact(raw)), planSha256: hash(encode(raw)) });
  expect(() => plan(raw, verified)).toThrow();
  const [descriptor, digest, bytes, node] = planInputs();
  expect(() => verifyPlanInputs(descriptor, digest, bytes, node, op)).toThrow();
  for (const key of ['baseline', 'candidate'] as const)
    expect(() => plan({ ...raw, [key]: { ...raw[key], attempt: raw[key].attempt + 1 } })).toThrow();
  for (const drift of [{ restored: false }, { applied: false }, { finalRevision: 6 }, { builds: proof.builds },
    { direct: { ...direct, stacks: 2 } }, { direct: { ...direct, applications: 2 } },
    { automaticReturn: undefined }, { automaticReturn: { ...automaticReturn, review: direct.review } },
    ...[{ revisions: [2, 3, 4] }, { phase: 'accepted' }, { observations: 2 }, { unhealthyMs: 29_999 },
      { failedGenerationSha256: '' }].map(delta => ({ automaticReturn: { ...automaticReturn, ...delta } })),
    { direct: { ...direct, hostReview: direct.review } }, { direct: { ...direct, revisions: [5, 5, 7] } },
    { builds: [...rehearsal.builds].reverse() }, { retained: proof.retained }, { mixed: proof.mixed }])
    expect(() => check(drift)).toThrow();
});

it('rejects swapped reviews, changed files, alternate encodings and an unrelated node', () => {
  const { receipt, proof, raw, operatorInputs, planInputs } = fixture();
  const [operator, first, native, evidence] = operatorInputs();
  const [plan, second, bytes, nodeId, verified] = planInputs();
  expect(() => verifyOperatorInputs(operator, second, native, evidence)).toThrow();
  expect(() => verifyOperatorInputs(operator, first, compact(receipt), evidence)).toThrow();
  expect(() => verifyOperatorInputs(operator, first, native, encode({ ...proof, attempt: '3' }))).toThrow();
  expect(() => verifyPlanInputs(plan, first, bytes, nodeId, verified)).toThrow();
  expect(() => verifyPlanInputs(plan, second, bytes, randomUUID(), verified)).toThrow();
  expect(() => verifyPlanInputs(plan, second, encode({ ...raw, rollout: randomUUID() }), nodeId, verified)).toThrow();
  expect(() => verifyPlanInputs(...planInputs(raw, compact(raw)))).toThrow();
  expect(() => verifyOperatorInputs(...operatorInputs(native, compact(proof)))).toThrow();
  const duplicate = Buffer.from(native.toString().replace('{', '{"schema":0,'));
  expect(() => verifyOperatorInputs(...operatorInputs(duplicate))).toThrow();
});

it('rejects noncanonical descriptor bytes and extra, activating or inconsistent fields even with new reviews', () => {
  const { operatorInputs, planInputs } = fixture();
  for (const drift of [{ schema: 2 }, { kind: 'other' }, { activationAuthorized: true }, { extra: true },
    { operator: 'd'.repeat(40) }, { operatorDigest: hash('other') }]) {
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, undefined, drift))).toThrow();
    expect(() => verifyPlanInputs(...planInputs(undefined, undefined, drift))).toThrow();
  }
  for (const drift of [{ nativeSha256: hash('other') }, { proofSha256: hash('other') },
    { archiveSha256: hash('other') }, { bytes: 1235 }])
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, undefined, drift))).toThrow();
  const [operator, , native, proof] = operatorInputs();
  const pretty = encode(JSON.parse(operator.toString()));
  expect(() => verifyOperatorInputs(pretty, hash(pretty), native, proof)).toThrow();
  const [plan, , bytes, nodeId, verified] = planInputs();
  const newline = Buffer.concat([plan, Buffer.from('\n')]);
  expect(() => verifyPlanInputs(newline, hash(newline), bytes, nodeId, verified)).toThrow();
  for (const drift of [{ hostReview: hash(bytes) }, { planSha256: hash(compact(JSON.parse(bytes.toString()))) }])
    expect(() => verifyPlanInputs(...planInputs(undefined, undefined, drift))).toThrow();
});

it('rejects malformed or inconsistent native receipts and broken build chains with recomputed descriptors', () => {
  for (const drift of [{ schema: 2 }, { previous: 'a'.repeat(40) }, { commit: 'b'.repeat(40) }, { runtime: hash('drift') },
    { runId: 43 }, { attempt: 0 }, { platform: 'darwin' }, { arch: 'arm64' }, { node: 'v22.23.4' },
    { archive: '' }, { bytes: 0 }, { bytes: 2 * 1024 ** 3 + 1 }, { extra: true }]) {
    const { receipt, operatorInputs } = fixture();
    Object.assign(receipt, drift);
    expect(() => verifyOperatorInputs(...operatorInputs())).toThrow();
  }
  const { proof, receipt, operatorInputs } = fixture();
  const [a, b] = proof.builds;
  for (const drift of [{ previous: b.commit }, { previous: 'c'.repeat(40) }, { commit: receipt.commit },
    { runtime: receipt.runtime }, { runId: a.runId }, { archive: a.archive }, { bytes: -1 }, { unknown: true }]) {
    const builds = [a, { ...b, ...drift }, proof.builds[2]];
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, encode({ ...proof, builds })))).toThrow();
  }
});

it('requires independent, complete mixed and retained rehearsals and the final return', () => {
  const { proof, operatorInputs } = fixture();
  const { mixed, retained } = proof;
  for (const drift of [{ schema: 1 }, { workflow: 'e'.repeat(40) }, { run: '043' }, { attempt: 2 }, { intent: 'bad' },
    { applied: false }, { restored: false }, { resultSha256: '' }, { builds: proof.builds.slice(1) },
    { mixed: { ...mixed, stacks: 3 } }, { mixed: { ...mixed, revisions: [10, 10, 12] } },
    { retained: { ...retained, review: mixed.hostReview } }, { retained: { ...retained, applications: 2 } },
    { retained: { ...retained, revisions: [13, 14, 13] } }, { finalRevision: 13 }])
    expect(() => verifyOperatorInputs(...operatorInputs(undefined, encode({ ...proof, ...drift })))).toThrow();
});

it('rejects a staged, misbound or internally inconsistent host plan even with fresh file and host digests', () => {
  const { raw, planInputs } = fixture();
  const staged = systemPairPlanFixture().raw;
  staged.host.nodeId = raw.host.nodeId;
  expect(() => verifyPlanInputs(...planInputs(staged))).toThrow();
  for (const key of ['ownerBaseline', 'baseline', 'candidate'] as const)
    expect(() => verifyPlanInputs(...planInputs({ ...raw, [key]: { ...raw[key], attempt: raw[key].attempt + 1 } }))).toThrow();
  raw.pair.restore.backend = raw.baseline.runtime;
  expect(() => verifyPlanInputs(...planInputs())).toThrow('role bindings');
});

// Keep the actual native unit parser, delivery inventory, both provenance
// records and all proof and plan checks. Only the host and runtime are virtual.
const host = vi.hoisted(() => ({
  identity: vi.fn(() => ({ uid: 930, gid: 940, group: 'workers', machine: '1'.repeat(32) })),
  anchor: vi.fn(() => '7:100'), unit: vi.fn(), read: vi.fn(), verify: vi.fn(), unlock: vi.fn(),
  archive: vi.fn(),
}));
vi.mock('../../src/commands/systemd-pair.js', async original => ({
  ...await original<typeof import('../../src/commands/systemd-pair.js')>(),
  systemPairHost: host, systemInstanceAnchor: host.anchor, lockSystemPair: () => host.unlock,
}));
vi.mock('../../src/commands/service-record.js', () => ({ serviceReadFlags: 0, readOwnedServiceBytes: host.read }));
vi.mock('../../src/commands/system-delivery-runtime.js', () => ({ verifyOperatorRuntime: host.verify, verifyOperatorArchive: host.archive }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

function installed(direct = false) {
  const inputs = directInputs();
  const { raw, verified, operatorInputs, planInputs } = fixture();
  const [operator, operatorReview, native, proof] = direct
    ? inputs.operatorInputs(undefined, encode(inputs.rehearsal)) : operatorInputs();
  const [plan, planReview, bytes] = planInputs(direct ? inputs.raw : raw);
  const nodeId = (direct ? inputs.raw : raw).host.nodeId;
  const key = 'ssh-ed25519 ' + Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 1)]).toString('base64');
  const instance = '/srv/service/instance';
  const args = { operatorReview, nodeId, fingerprint: sshPublicPin(key), endpoint: hash('endpoint'),
    instance, state: instance, account: 'resident' };
  const a = direct ? inputs.raw.baseline.runtime : raw.ownerBaseline.runtime, b = raw.baseline.runtime, c = raw.candidate.runtime;
  const render = (role: 'owner' | 'backend', id: string) => {
    const root = instance + '/runtime/releases/' + id;
    return renderSystemdUnit({ scope: 'system', execPath: root + '/node', workdir: root + '/packages/0',
      entryPath: root + '/packages/0/dist/daemon/managed-entry.js', args: [role], nodeArgs: [], path: '/usr/bin:/bin',
      stderrLog: '/tmp/test', identity: { user: args.account, home: '/srv/service' }, environment: { OMNITRON_HOME: instance },
      ...(role === 'owner' ? { restart: false, forceKill: false } : {}) });
  };
  const units = { owner: render('owner', a), backend: render('backend', a) };
  host.unit.mockImplementation((role: keyof typeof units) => units[role]);
  const files = new Map([['/etc/ssh/ssh_host_ed25519_key.pub', Buffer.from(key)]]);
  host.read.mockImplementation((file: string, uid: number) => {
    if (uid !== 0 || !files.has(file)) throw Error('Unexpected host read');
    return files.get(file);
  });
  const privateDirs = new Set<string>();
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, options?: { throwIfNoEntry?: boolean }) =>
    options?.throwIfNoEntry === false && !files.has(file) ? undefined : ({
    ino: 101n, dev: 7n, mode: files.has(file) ? 0o600 : privateDirs.has(file) ? 0o700 : 0o755, uid: 0, nlink: 1,
    isFile: () => files.has(file), isDirectory: () => !files.has(file),
  })) as unknown as typeof fs.lstatSync);
  const { review, binding: recipient } = deliverySite(args);
  const directory = path.join(deliveryRoot, 'operator-' + review);
  const metadata = path.join(directory, 'receipts'), delivery = path.join(deliveryRoot, 'plan-' + review + '-' + planReview);
  const inboxId = randomUUID();
  const operatorInbox = randomUUID();
  privateDirs.add(metadata);
  privateDirs.add(delivery);
  files.set(metadata + '/operator.json', operator);
  files.set(metadata + '/NATIVE.json', native);
  files.set(metadata + '/system-transition-proof.json', proof);
  files.set(metadata + '/recipient.json', compact({ schema: 1, recipient, inboxId: operatorInbox }));
  files.set(delivery + '/plan.json', plan);
  files.set(delivery + '/host.json', bytes);
  files.set(delivery + '/recipient.json', compact({ schema: 1, recipient, inboxId, planReview }));
  vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: string) => dir === directory ? ['receipts', 'runtime', 'node']
    : [...files.keys()].filter(file => path.dirname(file) === dir).map(file => path.basename(file))) as typeof fs.readdirSync);
  const options = { ...args, review, planReview };
  const inspect = (operation = 'inspect-return') => systemDeliveryCommand(operation, options);
  return { inspect, options, directory, metadata, delivery, files, verified, units, render, a, b, c, recipient, inboxId,
    privateDirs, operatorInbox, hostReview: hash(compact(inputs.raw)) };
}

function acceptedDelivery() {
  const { directory, metadata, delivery, files, units, render, a, c, recipient, privateDirs,
    operatorInbox, hostReview, options, inspect } = installed(true);
  const input = path.join(inboxRoot, operatorInbox);
  const invocation = [directory + '/node', directory + '/runtime/packages/0/dist/commands/systemd-pair-transition.js',
    delivery + '/host.json'];
  const site = { home: recipient.instance, state: recipient.state, account: recipient.account };
  units.owner = render('owner', c);
  units.backend = render('backend', c);
  privateDirs.add(inboxRoot);
  privateDirs.add(input);
  files.set(input + '.json', compact({ schema: 1, inboxId: operatorInbox, review: options.review, directory: '7:101' }));
  const archive = input + '/runtime.tgz';
  files.set(archive, Buffer.from('archive'));
  for (const name of ['NATIVE.json', 'operator.json', 'system-transition-proof.json'])
    files.set(input + '/' + name, files.get(metadata + '/' + name)!);
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => { files.delete(String(file)); });
  vi.spyOn(fs, 'openSync').mockImplementation(file => { expect(file).toBe(input); return 42; });
  vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
  vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
  const confirm = vi.fn(), unchanged = vi.fn();
  host.archive.mockResolvedValue(unchanged);
  const prune = () => retireAcceptedUpload(invocation, site, hostReview, confirm);
  return { prune, archive, input, files, unlink, confirm, unchanged, inspect, units, render, a };
}

it('retires only the duplicate upload from a confirmed direct system pair and preserves inspect-return', async () => {
  const { prune, archive, files, unlink, inspect, confirm, unchanged } = acceptedDelivery();
  const before = await inspect();
  const original = [...files.keys()];
  expect(unlink).not.toHaveBeenCalled();
  await prune();
  expect(unlink.mock.calls).toEqual([[archive]]);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(unchanged).toHaveBeenCalledTimes(1);
  expect([...files.keys()]).toEqual(original.filter(name => name !== archive));
  expect(await inspect()).toEqual(before);
});

it.each(['mixed', 'archive', 'publication', 'terminal', 'inbox', 'units'])('preserves the upload on %s drift', async kind => {
  const { prune, input, files, unlink, units, render, a, confirm, unchanged } = acceptedDelivery();
  if (kind === 'mixed') units.owner = render('owner', a);
  if (kind === 'archive') unchanged.mockImplementation(() => { throw Error('archive'); });
  if (kind === 'publication') host.verify.mockRejectedValueOnce(Error('unconfirmed publication'));
  if (kind === 'terminal') confirm.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('changed'); });
  if (kind === 'inbox') files.set(input + '/operator.json', compact({ unrelated: true }));
  if (kind === 'units') confirm.mockImplementationOnce(() => { units.backend = render('backend', a); });
  await expect(prune()).rejects.toThrow();
  expect(unlink).not.toHaveBeenCalled();
});

it('recovers only the original passive receipt at every intermediate A/C unit combination', async () => {
  const { inspect, directory, verified, units, render, a, c, recipient, inboxId } = installed();
  const original = await inspect('inspect');
  expect(original).toMatchObject({ phase: 'plan-verified', activationAuthorized: false, recipient, inboxId });
  for (const owner of [a, c]) for (const guardian of [a, c]) {
    units.owner = render('owner', owner);
    units.backend = render('backend', guardian);
    if (owner === c || guardian === c) await expect(inspect('inspect')).rejects.toThrow('recipient changed');
    await expect(inspect()).resolves.toStrictEqual({ ...original, phase: 'return-verified' });
    expect(host.verify).toHaveBeenLastCalledWith(directory, verified);
  }
  expect(host.verify).toHaveBeenCalledTimes(5);
  expect(host.unlock).toHaveBeenCalledTimes(8);
});

it('refuses a third runtime, policy changes, host drift and a different live pair during return inspection', async () => {
  const { inspect, options, units, render, a, b, c } = installed();
  units.owner = render('owner', b);
  await expect(inspect()).rejects.toThrow('release differs');
  units.owner = render('owner', c).replace('/usr/bin:/bin', '/usr/bin');
  await expect(inspect()).rejects.toThrow('recipient changed');
  units.owner = render('owner', c);
  host.anchor.mockReturnValueOnce('7:101');
  await expect(inspect()).rejects.toThrow('recipient changed');
  host.identity.mockReturnValueOnce({ uid: 931, gid: 940, group: 'workers', machine: '1'.repeat(32) });
  await expect(inspect()).rejects.toThrow('recipient changed');
  await expect(systemDeliveryCommand('inspect-return', { ...options, fingerprint: 'SHA256:' + 'a'.repeat(43) }))
    .rejects.toThrow('host key differs');
  expect(host.verify).not.toHaveBeenCalled();
  host.verify.mockImplementationOnce(() => { units.owner = render('owner', a); });
  await expect(inspect()).rejects.toThrow('changed during delivery');
  host.anchor.mockReturnValueOnce('7:100').mockReturnValueOnce('7:100').mockReturnValueOnce('7:101');
  await expect(inspect()).rejects.toThrow('changed during delivery');
});

it('rechecks both original delivery records, inventory, operator, runtime and plan before reporting a return', async () => {
  const { inspect, metadata, delivery, files, units, render, c } = installed();
  units.backend = render('backend', c);
  for (const file of [metadata + '/recipient.json', delivery + '/recipient.json', metadata + '/NATIVE.json',
    metadata + '/system-transition-proof.json', delivery + '/host.json']) {
    const saved = files.get(file)!;
    files.set(file, compact({ schema: 1, inboxId: randomUUID() }));
    await expect(inspect()).rejects.toThrow();
    files.set(file, saved);
  }
  files.set(delivery + '/unexpected', Buffer.alloc(0));
  await expect(inspect()).rejects.toThrow('inventory');
  files.delete(delivery + '/unexpected');
  host.verify.mockRejectedValueOnce(Error('runtime drift'));
  await expect(inspect()).rejects.toThrow('runtime drift');
});
