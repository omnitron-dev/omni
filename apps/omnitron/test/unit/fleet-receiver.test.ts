import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { dataChannelRequest, fromDataChannel } from '../../src/execution/data-channel.js';
import { checkReceiverReply, completeFleetReceiver, deliverReceiver, verifiedReceiver } from '../../src/services/fleet-receiver.js';
import { completionReceipt, decodeCompletion, type ReceiverCompletionRequest } from '../../src/shared/dto/receiver-completion.js';
import { initialNodePackage, loadReceiver, receiverRequest, type ReceiverRequest } from '../../src/services/fleet-receiver-inputs.js';
import { extendInitialReceiver } from '../../src/services/initial-receiver.js';
import { InitialNodeJournal } from '../../src/services/initial-node-journal.js';
import { sha } from '../../src/services/fleet-delivery-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { retentionPurpose } from '../../src/shared/receiver-retention.js';

vi.mock('../../src/services/fleet-receiver-inputs.js', async load => ({
  ...await load<typeof import('../../src/services/fleet-receiver-inputs.js')>(), loadReceiver: vi.fn(), initialNodePackage: vi.fn(),
}));
const dispose: string[] = [];
afterEach(() => {
  for (const dir of dispose.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.resetAllMocks();
});

it.each(['', '\n', '\n\n'])('preserves exact verifier line endings %j and the original command status', end => {
  for (const large of [false, true]) {
    const cmd = (large ? ' '.repeat(16500) : '') + "printf 'ok" + end + "'; exit 37";
    const frame = dataChannelRequest(cmd, true);
    const output = spawnSync('/bin/sh', ['-c', frame.command], { input: frame.stdin, encoding: 'utf8' });
    expect(output.status).toBe(37);
    expect(fromDataChannel(output.stdout)).toEqual({ ok: true, text: 'ok' + end });
  }
});

function fixture(registrationId: string = randomUUID(), build = 'a') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'receiver-attempt-'));
  dispose.push(dir);
  const inboxId = randomUUID();
  const target = { registrationId, username: 'root', host: 'machine.invalid', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const pin = stageFenceRecipient(target);
  const b = { schema: 1 as const, inboxId, ...pin, receiverReview: sha('inventory'),
    qualificationSha256: sha('proof'), operatorReview: sha('operator') };
  const entry = { commit: build.repeat(40), platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0',
    artifact: sha(build + 'runtime'), archive: sha(build + 'archive'), bytes: 512 };
  const tree = { schema: 1, sha256: sha(build + 'tree'), entries: 1000, bytes: 4096 };
  const descriptor = { activationAuthorized: false, entry, tree, manifestSha256: sha(build + 'RUNTIME'), verifier: { sha256: sha('binary') } };
  const q: ReceiverRequest = { operation: 'review', inboxId, manifest: sha(build + 'binding') };
  const input = { b, descriptor, dir, binary: 'binary', archive: 'archive', q } as Awaited<ReturnType<typeof loadReceiver>>;
  vi.mocked(loadReceiver).mockImplementation(async request => ({ ...input, q: request }));
  const authority = { resolve: vi.fn(async () => target), confirm: vi.fn(async () => pin),
    audit: vi.fn(async (_request: unknown, _phase: string) => {}) };
  const steps: string[] = [];
  const home = '/root/.omnitron-maintenance';
  const installed = home + '/runtime/releases/' + entry.artifact;
  const uploads: string[] = [];
  let executable = false, occupied = false;
  const install = vi.fn<() => { code: number; stdout: string; stderr: string } | undefined>();
  const answer = (args: string[]) => {
    const cmd = args[0], last = args.at(-1)!;
    const prior = input.previous;
    const old = prior && args.some(part => part.includes(prior.inboxId) || part.includes(prior.descriptor.entry.artifact));
    const inventory = old ? prior.descriptor : descriptor;
    switch (cmd) {
      case '/usr/bin/uname': return 'Linux x86_64\n';
      case '/usr/bin/realpath': return args.slice(args.indexOf('--') + 1).join('\n') + '\n';
      case '/usr/bin/stat': return args.slice(args.indexOf('--') + 1).map((file, index) =>
        args.includes('%d:%i:%z') ? '44:' + (100 + index) + ':2026-01-01 12:34:56.123456789 +0000\n' :
        args.includes('%u:%g:%a:%F:%s') && file.endsWith('.tgz') ? '0:0:600:regular file:' + entry.bytes + '\n' :
        args.includes('%d') ? '44\n' :
        args.includes('-f') ? '4096:520000000:4000000\n' :
        '0:0:' + (file.endsWith('.tgz') ? '600:regular file'
          : file.endsWith('verify-tree') ? (old || executable ? '500' : '600') + ':regular file' : '700:directory') + '\n').join('');
      case '/usr/bin/find': return args.includes('-depth')
        ? (occupied && args.includes(entry.artifact) ? installed + '\n' : '') + args[1] + '\n' : '';
      case '/usr/bin/mkdir': case '/usr/bin/tar': return '';
      case '/usr/bin/chmod': executable = true; return '';
      case '/usr/bin/sha256sum': return (last.endsWith('.tgz') ? entry.archive : last.endsWith('RUNTIME.json')
        ? inventory.manifestSha256 : inventory.verifier.sha256) + '  ' + last + '\n';
      default: break;
    }
    if (cmd?.endsWith('/verify-tree')) return JSON.stringify(inventory.tree) + '\n';
    if (cmd !== 'OMNITRON_HOME=' + home || !args.includes('--json')) throw Error('Unexpected command');
    return JSON.stringify({ ok: true, data: args.includes('verify') ? { protocol: 1, packages: 7, platform: 'linux',
      arch: 'x64', nodeVersion: 'v24.10.0', sha256: inventory.entry.artifact } : args.includes('install')
      ? { id: entry.artifact, directory: installed, selected: false }
      : { directory: home + '/runtime', selection: null, activation: null } });
  };
  const alter = vi.fn((_command: string, stdout: string) => stdout);
  let revoke = false;
  let renew: (() => Promise<void>) | undefined;
  let held = false;
  const confirmLease = vi.fn(async () => { if (!held) throw Error('No active lease'); });
  const channel: Parameters<typeof deliverReceiver>[2] = {
    confirmLease,
    admitMaintenanceRuntime: vi.fn(async () => {}),
    underLease: async (_target, _purpose, run, _kernel, authorizeRenewal) => {
      renew = authorizeRenewal;
      held = true;
      try { return await run(); } finally { held = false; }
    },
    readReceiverOutput: async (_, cmd) => {
      steps.push(cmd);
      const args = cmd.slice(1, -1).split("' '");
      expect(args.splice(0, 4)).toEqual(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C']);
      if (args.includes('install')) {
        const rejection = install();
        if (rejection) return rejection;
        occupied = true;
      }
      return { code: 0, stdout: alter(cmd, answer(args)), stderr: '' };
    },
    uploadToNode: async (_, file, remote) => {
      expect(fs.existsSync(path.join(dir, 'attempt.json'))).toBe(true);
      expect(remote.startsWith('/root/.omnitron-receiver-' + inboxId + '/')).toBe(true);
      uploads.push(file);
      if (file === 'archive' && revoke && renew) {
        authority.confirm.mockRejectedValueOnce(Error('session revoked'));
        await renew();
      }
    },
  };
  const send = (operation: ReceiverRequest['operation'], review?: string) =>
    deliverReceiver({ ...q, operation, ...(review && { review }) }, authority, channel);
  return { b, authority, steps, uploads, send, alter, input, dir, pin, install, confirmLease, channel,
    publish: () => { occupied = true; }, revoke: () => { revoke = true; } };
}

// Unlike an ordinary extension, initial-node retained only its catalog, the
// first installation journal and the original verifier on the recipient.
async function firstExtension() {
  const prior = fixture();
  const next = fixture(prior.pin.nodeId, 'b');
  const { b, descriptor } = prior.input;
  const previous = descriptor.entry, candidate = next.input.descriptor.entry;
  next.input.previous = { inboxId: b.inboxId, b, descriptor, dir: prior.dir,
    artifact: previous.artifact, manifest: prior.input.q.manifest, review: sha('unused') };
  const records = new Map<string, unknown>();
  const store = {
    kvGetSync<T>(key: string) { return structuredClone(records.get(key) ?? null) as T | null; },
    kvUpdateSync<T>(key: string, update: (current: T | null) => T) {
      const value = update(this.kvGetSync<T>(key));
      records.set(key, structuredClone(value));
      return value;
    },
  };
  const open = () => new InitialNodeJournal(store, () => {}, error => { throw error; });
  const first = open();
  first.start(prior.pin, b.inboxId, previous.commit, async report => {
    for (const phase of ['preparing', 'transferring', 'installing', 'registering', 'starting', 'verifying'] as const)
      await report(phase, previous.artifact);
    return { ownerPid: 5, backendPid: 6, guardianPid: 7 };
  }, async () => {});
  await vi.waitFor(() => expect(first.activeCount).toBe(0));
  const source = first.status(prior.pin);
  expect(source?.phase).toBe('ready');
  const request = { nodeId: b.nodeId, endpoint: b.endpointSha256, fingerprint: b.sshFingerprint, requestId: next.b.inboxId,
    previousCommit: previous.commit, previousArtifact: previous.artifact,
    targetCommit: candidate.commit, receiverArtifact: candidate.artifact };
  vi.mocked(initialNodePackage).mockImplementation(async commit =>
    ({ binary: 'binary', archive: 'archive', descriptor: commit === previous.commit ? descriptor : next.input.descriptor }));
  const auth = { ...next.authority, audit: vi.fn(async (_phase: string) => {}), authorizeReceiver: vi.fn(async () => {}) };
  type Channel = Parameters<typeof extendInitialReceiver>[3];
  const channel: Channel = { ...next.channel,
    inspectInstalledBundle: vi.fn(async () => ({ commit: previous.commit, managed: {
      ownerArtifact: previous.artifact, backendArtifact: previous.artifact, applicationAccount: {},
    } }) as Awaited<ReturnType<Channel['inspectInstalledBundle']>>),
    async uploadToNode(_, file, remote) {
      expect(records.get('initial-receiver/1/' + next.b.inboxId)).toMatchObject({ phase: 'transferring' });
      expect(remote.startsWith('/root/.omnitron-receiver-' + next.b.inboxId + '/')).toBe(true);
      next.uploads.push(file);
    },
  };
  const send = (operation: ReceiverRequest['operation']) =>
    extendInitialReceiver({ operation, ...request }, open(), auth, channel);
  return { ...next, send, request, auth, source, open, records };
}

it('extends the original passive copy without replacing its verifier, reissuing installation or changing service selection', async () => {
  const f = await firstExtension();
  expect(await f.send('review')).toMatchObject({ phase: 'reviewed', activationAuthorized: false });
  expect(f.uploads).toEqual([]);
  expect(f.auth.authorizeReceiver).not.toHaveBeenCalled();
  expect(await f.send('install')).toMatchObject({ phase: 'installed', activationAuthorized: false });
  expect(f.auth.authorizeReceiver).toHaveBeenCalledWith(f.pin, { id: f.request.requestId, from: f.request.previousCommit,
    commit: f.request.targetCommit, receiverArtifact: f.request.receiverArtifact, previousArtifact: f.request.previousArtifact });
  await expect(f.send('install')).rejects.toThrow();
  expect(await f.send('inspect')).toMatchObject({ phase: 'installed', receiverArtifact: f.request.receiverArtifact });
  expect(f.open().status(f.pin)).toEqual(f.source);
  expect(f.uploads).toEqual(['binary', 'archive']);
  expect(f.install).toHaveBeenCalledTimes(1);
  expect(f.steps.every(c => !c.includes("'select'") && !c.includes("'-delete'"))).toBe(true);
});

it('observes the exact initial extension after the native reply was lost, with only the original dispatch on disk', async () => {
  const f = await firstExtension();
  await expect(f.send('inspect')).rejects.toThrow();
  f.install.mockImplementationOnce(() => {
    expect(f.records.get('initial-receiver/1/' + f.request.requestId)).toMatchObject({ phase: 'issued' });
    f.publish();
    throw Error('lost reply');
  });
  await expect(f.send('install')).rejects.toThrow(/passive install/);
  await expect(f.send('install')).rejects.toThrow();
  expect((await f.send('inspect')).phase).toBe('installed');
  f.request.requestId = randomUUID();
  await expect(f.send('inspect')).rejects.toThrow();
  expect(f.install).toHaveBeenCalledTimes(1);
});

it('requires an approved Console request, the exact predecessor, both verified distributions and the live administrative pin', async () => {
  const f = await firstExtension();
  f.auth.authorizeReceiver.mockRejectedValueOnce(Error('No active platform approval'));
  await expect(f.send('install')).rejects.toThrow(/approval/);
  const original = { ...f.request };
  for (const changed of [{ previousArtifact: sha('wrong') }, { receiverArtifact: sha('other') }, { endpoint: sha('moved') },
    { previousCommit: 'c'.repeat(40) }, { requestId: f.source!.id }]) {
    Object.assign(f.request, original, changed);
    await expect(f.send('install')).rejects.toThrow();
  }
  Object.assign(f.request, original);
  f.alter.mockImplementation((command, stdout) => command.includes(f.source!.id + '/verify-tree') ? 'changed' : stdout);
  await expect(f.send('install')).rejects.toThrow(/previous release/);
  expect(f.install).not.toHaveBeenCalled();
  expect(f.uploads).toEqual([]);
});

async function extension() {
  const prior = fixture();
  const { review } = await prior.send('review');
  const installed = await prior.send('install', review);
  const next = fixture(prior.pin.nodeId, 'b');
  const { b, dir, descriptor, q } = prior.input;
  const pin = { inboxId: b.inboxId, manifest: q.manifest, review, artifact: installed.receiverArtifact };
  next.input.b.previous = pin;
  next.input.previous = { ...pin, b, dir, descriptor };
  return { ...next, previous: next.input.previous, pin };
}

async function unsettledExtension() {
  const f = await extension();
  const { review } = await f.send('review');
  f.install.mockImplementation(() => { throw Error('unknown'); });
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat');
  const other = fixture(f.b.nodeId, 'c');
  other.input.previous = f.previous;
  other.input.b.previous = f.pin;
  const { review: inspectorReview } = await other.send('review');
  await other.send('install', inspectorReview);
  const selector = { inboxId: f.b.inboxId, manifest: f.input.q.manifest, review,
    inspector: other.b.inboxId, inspectorManifest: other.input.q.manifest, inspectorReview };
  vi.mocked(loadReceiver).mockImplementation(async q => {
    const input = q.inboxId === selector.inspector ? other.input : f.input;
    if (q.inboxId !== input.b.inboxId || q.manifest !== input.q.manifest) throw Error('Unexpected input');
    return { ...input, q: receiverRequest.parse(q) };
  });
  const calls: string[] = [];
  let lose = false, refuse = false;
  const channel: Parameters<typeof completeFleetReceiver>[2] = {
    ...f.channel,
    readReceiverOutput: async (target, cmd, timeout) => {
      const payload = cmd.split(' service receiver-completion --request ')[1];
      if (!payload) {
        const control = cmd.includes(other.b.inboxId) || cmd.includes(other.input.descriptor.entry.artifact);
        return (control ? other : f).channel.readReceiverOutput(target, cmd, timeout);
      }
      expect(cmd).toContain('/releases/' + other.input.descriptor.entry.artifact + '/node');
      const command = decodeCompletion(payload);
      calls.push(command.operation);
      if (command.operation === 'preflight' && refuse) throw Error('Missing protocol or unsettled registry');
      if (command.operation === 'complete') {
        expect(fs.existsSync(path.join(f.dir, 'completion-requested.json'))).toBe(true);
        f.publish();
        if (lose) throw Error('lost after publication');
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: completionReceipt(command) }) + '\n' };
    },
  };
  const run = (operation: ReceiverCompletionRequest['operation'], completion?: string) =>
    completeFleetReceiver({ ...selector, operation, ...(completion && { completion }) }, f.authority, channel);
  return { f, other, selector, run, calls, lose: () => { lose = true; }, refuse: () => { refuse = true; } };
}

it.each([true, false])('binds one distinct completion to the original extension without replay (lost=%s)', async lost => {
  const { f, selector, run, calls, lose } = await unsettledExtension();
  const request = { inboxId: selector.inboxId, manifest: selector.manifest, review: selector.review };
  const prior = fs.readFileSync(path.join(f.dir, 'install-requested.json'));
  const { completion } = await run('review');
  await expect(run('inspect', completion)).rejects.toThrow();
  await expect(run('complete', sha('other'))).rejects.toThrow();
  if (lost) {
    lose();
    await expect(run('complete', completion)).rejects.toThrow('unconfirmed');
    await expect(f.send('inspect', selector.review)).rejects.toThrow();
    await expect(verifiedReceiver(request, 'fixture')).rejects.toThrow();
  } else await expect(run('complete', completion)).resolves.toMatchObject({ phase: 'published', originalOutcome: 'unknown' });
  await expect(run('complete', completion)).rejects.toThrow('do not repeat');
  await expect(run('review')).rejects.toThrow();
  for (let n = 0; n < 2; n++) await expect(run('inspect', completion)).resolves.toMatchObject({
    ...selector, phase: 'published', completion, selected: false, activationAuthorized: false, originalOutcome: 'unknown',
  });
  await expect(verifiedReceiver(request, 'fixture')).resolves.toMatchObject({ entry: f.input.descriptor.entry });
  expect(calls).toEqual(['review', 'preflight', 'complete', 'inspect', 'inspect']);
  expect(f.install).toHaveBeenCalledOnce();
  expect(f.uploads).toEqual(['binary', 'archive']);
  expect(fs.readFileSync(path.join(f.dir, 'install-requested.json'))).toEqual(prior);
  for (const file of ['verified.json', 'copy-refused.json']) expect(fs.existsSync(path.join(f.dir, file))).toBe(false);
  fs.writeFileSync(path.join(f.dir, 'completion.json'), '{}');
  await expect(verifiedReceiver(request, 'fixture')).rejects.toThrow();
  await expect(run('inspect', completion)).rejects.toThrow();
});

it.each(['capacity', 'archive', 'slot', 'predecessor', 'intent', 'inspector', 'lease', 'refusal', 'preflight'])(
  'requires fresh completion evidence before issuing (%s)', async fault => {
    const { f, other, run, calls, refuse } = await unsettledExtension();
    const { completion } = await run('review');
    if (fault === 'slot') f.publish();
    if (fault === 'preflight') refuse();
    if (fault === 'lease') f.confirmLease.mockRejectedValueOnce(Error('lease lost'));
    if (fault === 'intent') fs.writeFileSync(path.join(f.dir, 'attempt.json'), '{}');
    if (fault === 'refusal') fs.writeFileSync(path.join(f.dir, 'copy-refused.json'), '{}');
    if (fault === 'inspector') fs.writeFileSync(path.join(other.dir, 'verified.json'), '{}');
    if (fault === 'predecessor') fs.writeFileSync(path.join(f.previous.dir, 'verified.json'), '{}');
    f.alter.mockImplementation((cmd, out) => {
      if (fault === 'capacity' && cmd.includes('%S:%b:%a')) return '4096:520000000:1\n'.repeat(2);
      if (fault === 'archive' && cmd.includes('/sha256sum') && cmd.includes('.tgz')) return 'changed';
      return out;
    });
    await expect(run('complete', completion)).rejects.toThrow();
    expect(calls).toEqual(['lease', 'preflight'].includes(fault) ? ['review', 'preflight'] : ['review']);
    expect(fs.existsSync(path.join(f.dir, 'completion-requested.json'))).toBe(false);
    expect(f.install).toHaveBeenCalledOnce();
  });

it('rechecks a revoked session at archive lease renewal and never reissues the transfer', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  f.revoke();
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat install');
  expect(fs.existsSync(path.join(f.dir, 'install-requested.json'))).toBe(false);
  expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
  await expect(f.send('inspect', review)).rejects.toThrow();
  await expect(f.send('install', review)).rejects.toThrow();
  expect(f.uploads).toEqual(['binary', 'archive']);
});

it('confirms the original archive before the first execution and never selects a runtime', async () => {
  const f = fixture();
  const reviewed = await f.send('review');
  expect(f.uploads).toEqual([]);
  expect(reviewed).toMatchObject({ activationAuthorized: false, phase: 'reviewed', selected: false });
  expect(() => checkReceiverReply(f.input, { ...reviewed, activationAuthorized: true })).toThrow();
  await expect(f.send('install', sha('other'))).rejects.toThrow();
  const installed = await f.send('install', reviewed.review);
  expect(installed).toEqual({ ...reviewed, phase: 'installed' });
  expect(f.uploads).toEqual(['binary', 'archive']);
  const firstExec = f.steps.findIndex(line => line.includes('/node\''));
  expect(firstExec).toBeGreaterThan(f.steps.findIndex(line => line.includes('/source/RUNTIME.json')));
  expect(f.steps.filter(line => line.includes("'install'"))).toHaveLength(1);
  expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(true);
  await expect(f.send('inspect', reviewed.review)).resolves.toEqual(installed);
  expect(f.uploads).toHaveLength(2);
});

it.each(['wrong architecture', 'existing store', 'no space', 'helper', 'archive', 'tree', 'manifest', 'selected', 'active'])(
  'refuses %s without issuing an installation receipt', async fault => {
    const f = fixture();
    const { review } = await f.send('review');
    f.alter.mockImplementation((cmd, out) => {
      if (fault === 'wrong architecture' && cmd.includes('/uname')) return 'Linux aarch64\n';
      if (fault === 'existing store' && cmd.includes('/find')) return 'existing\n';
      if (fault === 'no space' && cmd.includes('%S:%b:%a')) return '4096:520000000:1\n';
      if (cmd.includes('/sha256sum') && cmd.includes(({ helper: 'verify-tree', archive: 'runtime.tgz',
        manifest: 'RUNTIME.json' } as Record<string, string>)[fault] ?? 'none')) return 'bad checksum';
      if (fault === 'tree' && out.includes('"entries"')) return out.trim();
      if (fault === 'selected') return out.replace('"selected":false', '"selected":true');
      if (fault === 'active') return out.replace('"activation":null', '"activation":{}');
      return out;
    });
    await expect(f.send('install', review)).rejects.toThrow('unconfirmed');
    expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
    if (!['selected', 'active'].includes(fault)) expect(f.steps.some(line => line.includes('/node\''))).toBe(false);
    if (['existing store', 'wrong architecture', 'no space'].includes(fault)) expect(f.uploads).toEqual([]);
  });

it('checks both vacant names in a single find without changing the installation', async () => {
  const f = fixture();
  await f.send('review');
  const list = f.steps.filter(command => command.includes("'/usr/bin/find'"));
  expect(list).toHaveLength(1);
  expect(list[0]).toContain(`'(' '-name' '.omnitron-maintenance' '-o' '-name' '.omnitron-receiver-${f.b.inboxId}' ')' '-print'`);
  expect(f.uploads).toEqual([]);
});

it.each(['truncated', 'reordered', 'wrong mode', 'transport'])('rejects %s directory observations and reports the stage only', async fault => {
  const f = await extension();
  f.alter.mockImplementation((cmd, out) => {
    if (!cmd.includes('/runtime/releases')) return out;
    if (cmd.includes('/realpath')) {
      if (fault === 'truncated') return out.split('\n').slice(0, 3).join('\n') + '\n';
      if (fault === 'reordered') return out.trimEnd().split('\n').reverse().join('\n') + '\n';
      if (fault === 'transport') throw Error('private endpoint details');
    }
    if (fault === 'wrong mode' && cmd.includes('/stat')) return out.replace('700', '770');
    return out;
  });
  await expect(f.send('review')).rejects.toThrow(/^No verified passive receiver observation\. Failed at previous directories\.$/);
  expect(f.uploads).toEqual([]);
  expect(f.steps.some(command => command.includes('/verify-tree'))).toBe(false);
});

it.each([
  ['less than the runtime reserve', '4096:520000000:1758160\n'],
  ['no space for two rounded trees', '4096:520000000:2097300\n'],
  ['more than the volume', '4096:520000000:520000001\n'],
  ['missing block size', ':520000000:4000000\n'],
  ['truncated', '4096:520000000:4000000'],
])('refuses %s before transferring a passive receiver', async (_, reply) => {
  const f = fixture();
  const { review } = await f.send('review');
  f.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') ? reply : out);
  await expect(f.send('install', review)).rejects.toThrow('Failed at available space');
  expect(f.uploads).toEqual([]);
  expect(fs.existsSync(path.join(f.dir, 'attempt.json'))).toBe(false);
});

it('requires space on the existing release mount independently of staging', async () => {
  const f = await extension();
  f.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') ?
    '4096:520000000:4000000\n4096:520000000:1758160\n' : out);
  await expect(f.send('review')).rejects.toThrow('Failed at available space');
  expect(f.uploads).toEqual([]);
});

it('reports the exact remaining deficit on a shared receiver volume before any write', async () => {
  const f = await extension();
  f.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') ?
    '4096:520000000:2099418\n4096:520000000:2099417\n' : out);
  await expect(f.send('review')).rejects.toThrow(
    'Shared volume needs 512 more bytes (8599212032 available, 8599212544 required including 8589934592 reserved).');
  expect(f.uploads).toEqual([]);
  expect(fs.existsSync(path.join(f.dir, 'attempt.json'))).toBe(false);
});

it.each([
  ['Staging', '4096:520000000:2097152\n4096:520000000:4000000\n', 5169664],
  ['Release', '4096:520000000:4000000\n4096:520000000:2097152\n', 4108288],
] as const)('reports only the %s shortfall on split volumes', async (role, rows, deficit) => {
  const f = await extension();
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'%d'")) return '44\n45\n';
    return cmd.includes('%S:%b:%a') ? rows : out;
  });
  await expect(f.send('review')).rejects.toThrow(`${role} volume needs ${deficit} more bytes`);
  expect(f.uploads).toEqual([]);
});

it.each(['untrusted path', '4096:123:124', '4096:520000001:4000000', '2048:520000000:4000000'])(
  'withholds the entire deficit if the second reading is malformed or inconsistent (%s)', async row => {
    const f = await extension();
    f.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') ? `4096:520000000:1\n${row}\n` : out);
    await expect(f.send('review')).rejects.toThrow(/^No verified passive receiver observation\. Failed at available space\.$/);
    expect(f.uploads).toEqual([]);
  });

it('charges the archive and source only to staging when the release tree has its own volume', async () => {
  const f = await extension();
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'%d'")) return '44\n45\n';
    if (cmd.includes('%S:%b:%a')) return '4096:520000000:2098600\n4096:520000000:2098250\n';
    return out;
  });
  const { review } = await f.send('review');
  await expect(f.send('install', review)).resolves.toMatchObject({ phase: 'installed' });
  const same = await extension();
  same.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') ? '4096:520000000:2098600\n4096:520000000:2098250\n' : out);
  await expect(same.send('review')).rejects.toThrow('Failed at available space');
});

it.each(['remounted', 'staging depleted'])('rejects a late volume change (%s) without issuing the install', async fault => {
  const f = await extension();
  const { review } = await f.send('review');
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'%d'")) return fault === 'remounted' && f.uploads.length ? '44\n46\n' : '44\n45\n';
    if (cmd.includes('%S:%b:%a') && f.uploads.length) return '4096:520000000:123\n4096:520000000:4000000\n';
    return out;
  });
  await expect(f.send('install', review)).rejects.toThrow('Failed at installation space');
  expect(fs.existsSync(path.join(f.dir, 'install-requested.json'))).toBe(false);
});

it('checks the final copy budget after transport and before recording an install request', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  f.alter.mockImplementation((cmd, out) => cmd.includes('%S:%b:%a') && f.uploads.length > 0 ?
    '4096:520000000:4000000\n4096:520000000:2097152\n' : out);
  await expect(f.send('install', review)).rejects.toThrow(
    'Do not repeat install. Failed at installation space. Shared volume needs 4108288 more bytes');
  expect(f.uploads).toEqual(['binary', 'archive']);
  expect(f.steps.some(cmd => cmd.includes("'install'"))).toBe(false);
  expect(fs.existsSync(path.join(f.dir, 'install-requested.json'))).toBe(false);
});

it('keeps the original intent after a lost reply and reconciles by inspection only', async () => {
  const f = fixture();
  const { review } = await f.send('review');
  await expect(f.send('inspect', review)).rejects.toThrow();
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'install'")) throw Error('reply lost');
    return out;
  });
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat');
  await expect(f.send('install', review)).rejects.toThrow();
  await expect(f.send('inspect', review)).resolves.toMatchObject({ selected: false, phase: 'installed' });
  expect(f.steps.filter(line => line.includes("'install'"))).toHaveLength(1);
  expect(f.uploads).toHaveLength(2);
});

it('checks the registered endpoint after upload, before executing any transferred bytes', async () => {
  const f = fixture();
  const { review } = await f.send('review');
  f.authority.confirm.mockImplementation(async () => f.uploads.length ? { ...f.pin, endpointSha256: sha('other') } : f.pin);
  await expect(f.send('install', review)).rejects.toThrow('unconfirmed');
  expect(f.uploads).toEqual(['binary']);
  expect(f.steps.some(line => line.includes('/chmod'))).toBe(false);
});

it('adds a distinct passive release, preserving both the earlier tree and its immutable acceptance', async () => {
  const f = await extension();
  const receipt = path.join(f.previous.dir, 'verified.json');
  const before = fs.readFileSync(receipt);
  const approved = await f.send('review');
  const checks = f.steps.filter(s => s.includes("'/usr/bin/stat'") && s.includes('/runtime/releases') && !s.includes('verify-tree'));
  expect(checks).toHaveLength(3);
  expect(checks[0]).toContain("'%u:%g:%a:%F'");
  expect(checks[1]).toContain("'%d' '--' '/root' '/root/.omnitron-maintenance/runtime/releases'");
  expect(checks[2]).toContain("'%S:%b:%a' '--' '/root' '/root/.omnitron-maintenance/runtime/releases'");
  expect(approved.previousArtifact).toBe(f.pin.artifact);
  expect(f.uploads).toEqual([]);
  expect(() => checkReceiverReply(f.input, { ...approved, previousArtifact: sha('other') })).toThrow();
  f.steps.length = 0;
  const installed = await f.send('install', approved.review);
  expect(installed).toEqual({ ...approved, phase: 'installed' });
  expect(f.steps.filter(s => s.includes("'/usr/bin/mkdir'"))).toHaveLength(2);
  expect(f.steps.filter(s => s.includes("'install'"))).toHaveLength(1);
  expect(f.steps.filter(s => s.includes(f.pin.artifact) && s.includes("'installation'"))).toHaveLength(2);
  expect(f.steps.filter(s => s.includes("'/usr/bin/find'") && s.includes('/runtime/releases'))).toHaveLength(2);
  expect(f.steps.some(s => s.includes("'select'") || s.includes("'activate'") || s.includes("'/usr/bin/rm'"))).toBe(false);
  await expect(f.send('inspect', approved.review)).resolves.toEqual(installed);
  expect(f.uploads).toEqual(['binary', 'archive']);
  expect(fs.readFileSync(receipt)).toEqual(before);
});

it('uses the immediately preceding add-only installation without traversing historical inboxes', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  const installed = await f.send('install', review);
  const { b, dir, descriptor, q } = f.input;
  const pin = { inboxId: b.inboxId, manifest: q.manifest, artifact: installed.receiverArtifact, review };
  const next = fixture(b.nodeId, 'c');
  next.input.b.previous = pin;
  next.input.previous = { ...pin, b, dir, descriptor };
  const approved = await next.send('review');
  expect(approved.previousArtifact).toBe(installed.receiverArtifact);
  expect(next.steps.some(s => s.includes(f.previous.inboxId))).toBe(false);
  fs.writeFileSync(path.join(dir, 'install-requested.json'), '{}');
  await expect(next.send('install', approved.review)).rejects.toThrow();
  expect(next.uploads).toEqual([]);
});

it.each(['other host', 'forged review', 'changed attempt', 'no acceptance', 'changed acceptance'])(
  'rejects %s before connecting to the previous receiver', async fault => {
    const f = await extension();
    if (fault === 'other host') f.previous.b.nodeId = randomUUID();
    if (fault === 'forged review') f.pin.review = sha('another');
    if (fault === 'changed attempt') fs.writeFileSync(path.join(f.previous.dir, 'attempt.json'), '{}');
    if (fault === 'no acceptance') fs.unlinkSync(path.join(f.previous.dir, 'verified.json'));
    if (fault === 'changed acceptance') fs.writeFileSync(path.join(f.previous.dir, 'verified.json'), '{}');
    await expect(f.send('review')).rejects.toThrow();
    expect(f.steps).toHaveLength(0);
    expect(f.uploads).toHaveLength(0);
  });

it.each(['unsafe home', 'old verifier', 'old tree', 'active', 'pending', 'occupied'])(
  'refuses an extension with %s before recording intent', async fault => {
    const f = await extension();
    const { review } = await f.send('review');
    f.alter.mockImplementation((cmd, out) => {
      if (fault === 'unsafe home' && cmd.includes('/realpath') && cmd.includes('/runtime/releases')) return '/elsewhere\n';
      if (fault === 'old verifier' && cmd.includes('/sha256sum') && cmd.includes(f.pin.inboxId)) return 'bad checksum';
      if (fault === 'old tree' && cmd.includes(f.pin.inboxId) && out.includes('"entries"')) return out.trim();
      if (fault === 'active') return out.replace('"selection":null', '"selection":{}');
      if (fault === 'pending') return out.replace('"activation":null', '"activation":{}');
      if (fault === 'occupied' && cmd.includes('/find') && cmd.includes('/runtime/releases')) return 'occupied\n';
      return out;
    });
    await expect(f.send('install', review)).rejects.toThrow();
    expect(fs.existsSync(path.join(f.dir, 'attempt.json'))).toBe(false);
    expect(f.uploads).toEqual([]);
  });

it.each(['occupied', 'active'])('rechecks if the receiver became %s during upload', async fault => {
  const f = await extension();
  const { review } = await f.send('review');
  f.alter.mockImplementation((cmd, out) => {
    if (!f.uploads.length) return out;
    if (fault === 'active') return out.replace('"selection":null', '"selection":{}');
    if (cmd.includes('/find') && cmd.includes('/runtime/releases')) return 'occupied\n';
    return out;
  });
  await expect(f.send('install', review)).rejects.toThrow();
  expect(f.steps.some(s => s.includes("'install'"))).toBe(false);
  f.alter.mockImplementation((_cmd, out) => out);
  await expect(f.send('inspect', review)).rejects.toThrow();
  expect(fs.existsSync(path.join(f.dir, 'install-requested.json'))).toBe(false);
  expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
});

it('withholds acceptance if the previous release changes after install', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  let issued = false;
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'install'")) issued = true;
    return issued && cmd.includes(f.pin.artifact) && cmd.includes('RUNTIME.json') ? 'changed' : out;
  });
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat');
  expect(issued).toBe(true);
  expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
  await expect(f.send('inspect', review)).rejects.toThrow();
});

function negative(artifact: string) {
  return { code: 1, stderr: '', stdout: JSON.stringify({ ok: false, error: 'Runtime reserve would be exceeded before copy',
    data: { schema: 1, kind: 'runtime-copy-refused', artifact } }) + '\n' };
}

it('preserves a pre-copy refusal for the same extension without accepting a later independent installation', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  const artifact = f.input.descriptor.entry.artifact;
  f.install.mockReturnValue(negative(artifact));
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat install');
  const refusal = path.join(f.dir, 'copy-refused.json');
  const proof = fs.readFileSync(refusal, 'utf8');
  expect(JSON.parse(proof)).toEqual({ request: { ...f.input.q, operation: 'install', review },
    reply: JSON.parse(negative(artifact).stdout) });
  for (let i = 0; i < 2; i++) await expect(f.send('inspect', review)).rejects.toThrow('refusal confirmed before copy');
  expect(f.authority.audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'inspect' }), 'refused-before-copy');
  f.alter.mockImplementation((cmd, out) => cmd.includes('/find') ?
    '/root/.omnitron-maintenance/runtime/releases/' + artifact + '\n' + out : out);
  await expect(f.send('inspect', review)).rejects.toThrow('Failed at final confirmation');
  f.alter.mockImplementation((_cmd, out) => out);
  fs.writeFileSync(refusal, proof.replace(artifact, sha('other')));
  await expect(f.send('inspect', review)).rejects.toThrow('Failed at final confirmation');
  await expect(f.send('install', review)).rejects.toThrow();
  expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
  expect(f.install).toHaveBeenCalledOnce();
  expect(f.uploads).toEqual(['binary', 'archive']);
});

it.each(['lost', 'older error', 'other artifact', 'different exit', 'extra field', 'stderr'])(
  'keeps a vacant slot unknown after %s and never retries the original command', async fault => {
    const f = await extension();
    const { review } = await f.send('review');
    f.install.mockImplementation(() => {
      if (fault === 'lost') throw Error('private transport details');
      if (fault === 'older error') return { code: 1, stdout: '', stderr: 'Insufficient runtime installation space before copy' };
      const response = negative(fault === 'other artifact' ? sha('other') : f.input.descriptor.entry.artifact);
      if (fault === 'different exit') response.code = 125;
      if (fault === 'extra field') response.stdout = response.stdout.replace('{"ok"', '{"extra":true,"ok"');
      if (fault === 'stderr') response.stderr = 'private diagnostic';
      return response;
    });
    await expect(f.send('install', review)).rejects.toThrow('Do not repeat install');
    expect(fs.existsSync(path.join(f.dir, 'copy-refused.json'))).toBe(false);
    f.steps.length = 0;
    await expect(f.send('inspect', review)).rejects.toThrow(/^Release slot vacant\. Original installation outcome unknown\. Do not repeat install\.$/);
    expect(f.steps.some(cmd => cmd.includes("'install'") || cmd.includes('/mkdir') || cmd.includes('/chmod'))).toBe(false);
    expect(f.install).toHaveBeenCalledOnce();
    expect(f.uploads).toEqual(['binary', 'archive']);
    expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
  });

it.each(['changed predecessor', 'source changed', 'late contender', 'truncated result', 'lost output'])(
  'requires a stable empty slot and both inputs for refusal inspection (%s)', async fault => {
    const f = await extension();
    const { review } = await f.send('review');
    f.install.mockReturnValue(negative(f.input.descriptor.entry.artifact));
    await expect(f.send('install', review)).rejects.toThrow();
    let slots = 0;
    f.alter.mockImplementation((cmd, out) => {
      if (fault === 'changed predecessor' && cmd.includes(f.pin.artifact) && cmd.includes('/RUNTIME.json')) return 'changed';
      if (fault === 'source changed' && cmd.includes('/source/RUNTIME.json')) return 'changed';
      if (fault === 'late contender' && cmd.includes('/find') && ++slots === 2)
        return '/root/.omnitron-maintenance/runtime/releases/' + f.input.descriptor.entry.artifact + '\n' + out;
      if (fault === 'truncated result' && cmd.includes('/find')) return '\n';
      if (fault === 'lost output' && cmd.includes('/find')) return '';
      return out;
    });
    await expect(f.send('inspect', review)).rejects.toThrow('No verified passive receiver observation');
    expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(false);
    expect(f.install).toHaveBeenCalledOnce();
  });

it('records only the observed state of an unresolved extension, preserving the original intent and unknown outcome', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  f.install.mockImplementation(() => { throw Error('lost reply'); });
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat');
  const records = () => fs.readdirSync(f.dir).sort().map(name => [name, fs.readFileSync(path.join(f.dir, name), 'utf8')]);
  const original = records();
  f.steps.length = 0;
  const { entry, tree } = f.input.descriptor;
  for (let i = 0; i < 2; i++) {
    await expect(f.send('inspect', review)).rejects.toThrow('Original installation outcome unknown');
    expect(f.authority.audit).toHaveBeenLastCalledWith({ ...f.input.q, operation: 'inspect', review }, 'unconfirmed', {
      schema: 1, kind: 'passive-receiver-vacancy', observedAt: expect.any(String),
      nodeId: f.b.nodeId, endpointSha256: f.b.endpointSha256,
      attemptSha256: sha(fs.readFileSync(path.join(f.dir, 'install-requested.json'))),
      previousArtifact: f.pin.artifact, receiverArtifact: entry.artifact,
      archiveSha256: entry.archive, sourceTreeSha256: tree.sha256,
      slot: 'vacant', installStaging: 'absent', selection: null, activation: null,
      originalOutcome: 'unknown', replayAuthorized: false, activationAuthorized: false,
    });
  }
  expect(records()).toEqual(original);
  expect(f.steps.filter(cmd => cmd.includes('/sha256sum') && cmd.includes('/runtime.tgz'))).toHaveLength(2);
  expect(f.steps.filter(cmd => cmd.includes('.install-*') && cmd.endsWith("'-print' '-quit'"))).toHaveLength(4);
  expect(f.confirmLease).toHaveBeenCalledTimes(2);
  expect(f.steps.some(cmd => cmd.includes("'install'") || cmd.includes('/mkdir') || cmd.includes('/chmod') || cmd.includes('/source/node'))).toBe(false);
  expect(f.uploads).toEqual(['binary', 'archive']);
  expect(f.install).toHaveBeenCalledOnce();
});

it.each(['larger', 'shorter', 'truncated size', 'changed after hash'])(
  'bounds the retained archive before reading and rejects a changed final size (%s)', async fault => {
    const f = await extension();
    const { review } = await f.send('review');
    f.install.mockImplementation(() => { throw Error('lost reply'); });
    await expect(f.send('install', review)).rejects.toThrow();
    f.steps.length = 0;
    let checks = 0;
    const late = fault === 'changed after hash';
    f.alter.mockImplementation((cmd, out) => {
      if (!cmd.includes('%u:%g:%a:%F:%s') || !cmd.includes('/runtime.tgz')) return out;
      checks++;
      if (late && checks === 1) return out;
      if (fault === 'truncated size') return out.trimEnd();
      return '0:0:600:regular file:' + (f.input.descriptor.entry.bytes + (fault === 'shorter' ? -1 : 1)) + '\n';
    });
    await expect(f.send('inspect', review)).rejects.toThrow('No verified passive receiver observation');
    expect(checks).toBe(late ? 2 : 1);
    expect(f.steps.filter(cmd => cmd.includes('/sha256sum') && cmd.includes('/runtime.tgz'))).toHaveLength(late ? 1 : 0);
    expect(f.authority.audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'inspect' }), 'unconfirmed');
    expect(f.install).toHaveBeenCalledOnce();
  });

it('discards the observation if the lease is lost while reloading the original inputs', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  f.install.mockImplementation(() => { throw Error('lost reply'); });
  await expect(f.send('install', review)).rejects.toThrow();
  const reload = vi.mocked(loadReceiver);
  reload.mockClear();
  reload.mockImplementationOnce(async q => ({ ...f.input, q })).mockImplementationOnce(async q => {
    f.confirmLease.mockRejectedValueOnce(Error('lease revoked during verification'));
    return { ...f.input, q };
  });
  await expect(f.send('inspect', review)).rejects.toThrow('Failed at final confirmation');
  expect(reload).toHaveBeenCalledTimes(2);
  expect(f.confirmLease).toHaveBeenCalledOnce();
  expect(f.authority.audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'inspect' }), 'unconfirmed');
  expect(f.install).toHaveBeenCalledOnce();
  expect(f.uploads).toEqual(['binary', 'archive']);
  for (const file of ['verified.json', 'copy-refused.json']) expect(fs.existsSync(path.join(f.dir, file))).toBe(false);
});

it.each(['residual', 'late residual', 'archive', 'source', 'registration', 'input', 'receipt', 'truncated', 'mount', 'identity',
  'same-size rewrite', 'staging after scan'])(
  'never attests a vacant release after a partial or conflicting inspection (%s)', async fault => {
    const f = await extension();
    const { review } = await f.send('review');
    f.install.mockImplementation(() => { throw Error('lost reply'); });
    await expect(f.send('install', review)).rejects.toThrow();
    let checks = 0;
    f.alter.mockImplementation((cmd, out) => {
      if (fault === 'archive' && cmd.includes('/sha256sum') && cmd.includes('/runtime.tgz')) return 'changed';
      if (fault === 'source' && cmd.includes('/source/RUNTIME.json')) return 'changed';
      if (fault === 'identity' && cmd.includes('%d:%i')) return out.trimEnd();
      if (fault === 'mount' && cmd.includes('%d:%i') && checks === 2) return out.replace('44:104', '46:104');
      if (cmd.includes('%d:%i:%z') && checks === 2 && (fault === 'same-size rewrite' || fault === 'staging after scan')) {
        const file = fault === 'same-size rewrite' ? 103 : 104;
        return out.replace('44:' + file + ':2026-', '44:' + file + ':2027-');
      }
      if (!cmd.includes('.install-*')) return out;
      checks++;
      if (fault === 'residual' || (checks === 2 && fault === 'late residual')) return out.trimEnd() + '/.install-partial\n' + out;
      if (checks === 2) {
        if (fault === 'truncated') return '';
        if (fault === 'registration') f.authority.confirm.mockResolvedValueOnce({ ...f.b, nodeId: randomUUID() });
        if (fault === 'input') vi.mocked(loadReceiver).mockResolvedValueOnce({ ...f.input, dir: 'changed' });
        if (fault === 'receipt') fs.writeFileSync(path.join(f.dir, 'install-requested.json'), '{}');
      }
      return out;
    });
    await expect(f.send('inspect', review)).rejects.toThrow('No verified passive receiver observation');
    expect(f.authority.audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'inspect' }), 'unconfirmed');
    for (const file of ['copy-refused.json', 'verified.json']) expect(fs.existsSync(path.join(f.dir, file))).toBe(false);
    expect(f.install).toHaveBeenCalledOnce();
  });

it('requires both trees after a lost reply, then records one exact acceptance using inspection alone', async () => {
  const f = await extension();
  const { review } = await f.send('review');
  f.alter.mockImplementation((cmd, out) => {
    if (cmd.includes("'install'")) throw Error('lost reply');
    return out;
  });
  await expect(f.send('install', review)).rejects.toThrow('Do not repeat');
  const file = path.join(f.dir, 'verified.json');
  f.steps.length = 0;
  const target = f.input.descriptor.entry.artifact;
  f.alter.mockImplementation((cmd, out) => cmd.includes('/realpath') && cmd.includes(target) ? '' : out);
  await expect(f.send('inspect', review)).rejects.toThrow('Failed at installed path.');
  expect(fs.existsSync(file)).toBe(false);
  f.alter.mockImplementation((cmd, out) => cmd.includes('/verify-tree') && cmd.includes(target) ? 'changed' : out);
  await expect(f.send('inspect', review)).rejects.toThrow('Failed at installed tree.');
  expect(fs.existsSync(file)).toBe(false);
  for (const artifact of [f.pin.artifact, f.input.descriptor.entry.artifact]) {
    f.alter.mockImplementation((cmd, out) => cmd.includes(artifact) && cmd.includes('/RUNTIME.json') ? 'changed' : out);
    await expect(f.send('inspect', review)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  }
  f.alter.mockImplementation((_cmd, out) => out);
  const result = await f.send('inspect', review);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ result, request: { ...f.input.q, operation: 'install', review } });
  fs.writeFileSync(file, '{}');
  await expect(f.send('inspect', review)).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('{}');
  expect(f.steps.some(s => s.includes("'install'") || s.includes('/mkdir') || s.includes('/chmod'))).toBe(false);
  expect(f.uploads).toHaveLength(2);
});

it.each(['success', 'lost', 'lost-audit', 'lost-lease', 'lost-proof', 'slow', 'old', 'refusal', 'drift'])('retires the prior upload only on affirmative install (%s)', async mode => {
  const f = await extension();
  const { review } = await f.send('review');
  const calls: string[] = [];
  f.authority.audit.mockClear();
  if (mode === 'lost-audit') f.authority.audit.mockImplementation(async (_q, phase) => {
    if (phase === 'prior-upload-unconfirmed') throw Error('unavailable retention audit');
  });
  const clock = mode === 'slow' ? vi.spyOn(performance, 'now').mockReturnValue(0) : undefined;
  const original = f.channel.readReceiverOutput;
  f.channel.readReceiverOutput = async (target, cmd, timeout) => {
    if (cmd.includes(' service receiver-retention --request ')) {
      calls.push(cmd);
      expect(fs.existsSync(path.join(f.dir, 'verified.json'))).toBe(true);
      if (mode === 'lost-lease') f.confirmLease.mockRejectedValueOnce(Error('lease expired'));
      else if (mode === 'lost' || mode === 'lost-audit') throw Error('disconnect');
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: {
        retired: f.pin.inboxId, retained: mode === 'lost-proof' ? f.input.descriptor.entry.artifact : f.pin.artifact,
      } }) };
    }
    const result = await original(target, cmd, timeout);
    if (cmd.includes("'install'") && mode !== 'old') {
      const reply = JSON.parse(result.stdout);
      clock?.mockReturnValue(29 * 60_000);
      reply.data.receiverRetentionProtocol = 1;
      if (mode === 'refusal') reply.data.selected = true;
      result.stdout = JSON.stringify(reply);
    }
    if (mode === 'drift' && cmd.includes("'installation'") && cmd.includes(f.pin.artifact) && f.install.mock.calls.length)
      result.stdout = '{}';
    return result;
  };
  if (mode === 'refusal' || mode === 'drift') {
    await expect(f.send('install', review)).rejects.toThrow('unconfirmed');
  } else {
    await expect(f.send('install', review)).resolves.toMatchObject({ phase: 'installed' });
    clock?.mockRestore();
    expect(f.authority.audit.mock.calls.map(([, phase]) => phase)).toEqual(['requested', 'installed',
      ...(mode === 'old' ? [] : [mode === 'slow' ? 'prior-upload-deferred'
        : mode.startsWith('lost') ? 'prior-upload-unconfirmed' : 'prior-upload-retired'])]);
    await expect(f.send('inspect', review)).resolves.toMatchObject({ phase: 'installed' });
  }
  expect(f.install).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(mode === 'success' || mode.startsWith('lost') ? 1 : 0);
  const proof = path.join(f.previous.dir, 'upload-retired.json');
  expect(fs.existsSync(proof)).toBe(mode === 'success');
  if (calls.length) {
    const q = JSON.parse(Buffer.from(calls[0]!.split('--request ')[1]!, 'base64url').toString());
    expect(q).toMatchObject({ inboxId: f.b.inboxId, review, artifact: f.input.descriptor.entry.artifact,
      prior: { inboxId: f.pin.inboxId, review: f.pin.review, artifact: f.pin.artifact } });
    if (mode === 'success') {
      expect(fs.statSync(proof).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(proof, 'utf8'))).toEqual({
        schema: 1, kind: 'passive-receiver-upload-retired', successor: { inboxId: f.b.inboxId, manifest: f.input.q.manifest, review },
        purpose: retentionPurpose(q), reply: { ok: true, data: { retired: f.pin.inboxId, retained: f.pin.artifact } },
      });
    }
  }
});
