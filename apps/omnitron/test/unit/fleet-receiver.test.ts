import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { dataChannelRequest, fromDataChannel } from '../../src/execution/data-channel.js';
import { checkReceiverReply, deliverReceiver } from '../../src/services/fleet-receiver.js';
import { loadReceiver, type ReceiverRequest } from '../../src/services/fleet-receiver-inputs.js';
import { sha } from '../../src/services/fleet-delivery-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';

vi.mock('../../src/services/fleet-receiver-inputs.js', () => ({ loadReceiver: vi.fn() }));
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

function fixture() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'receiver-attempt-'));
  dispose.push(dir);
  const inboxId = randomUUID();
  const target = { registrationId: randomUUID(), username: 'root', host: 'machine.invalid', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const pin = stageFenceRecipient(target);
  const b = { schema: 1 as const, inboxId, ...pin, receiverReview: sha('inventory'),
    qualificationSha256: sha('proof'), operatorReview: sha('operator') };
  const entry = { commit: 'a'.repeat(40), platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0',
    artifact: sha('runtime'), archive: sha('archive'), bytes: 512 };
  const tree = { schema: 1, sha256: sha('tree'), entries: 1000, bytes: 4096 };
  const descriptor = { activationAuthorized: false, entry, tree, manifestSha256: sha('RUNTIME'), verifier: { sha256: sha('binary') } };
  const q: ReceiverRequest = { operation: 'review', inboxId, manifest: sha('binding') };
  const input = { b, descriptor, dir, binary: 'binary', archive: 'archive', q } as Awaited<ReturnType<typeof loadReceiver>>;
  vi.mocked(loadReceiver).mockImplementation(async request => ({ ...input, q: request }));
  const authority = { resolve: vi.fn(async () => target), confirm: vi.fn(async () => pin), audit: vi.fn(async () => {}) };
  const steps: string[] = [];
  const home = '/root/.omnitron-maintenance';
  const installed = home + '/runtime/releases/' + entry.artifact;
  const uploads: string[] = [];
  let executable = false;
  const answer = (args: string[]) => {
    const cmd = args[0], last = args.at(-1)!;
    switch (cmd) {
      case '/usr/bin/uname': return 'Linux x86_64\n';
      case '/usr/bin/realpath': return last + '\n';
      case '/usr/bin/stat': return '0:0:' + (last.endsWith('.tgz') ? '600:regular file'
        : last.endsWith('verify-tree') ? (executable ? '500' : '600') + ':regular file' : '700:directory') + '\n';
      case '/usr/bin/df': return 'Avail\n9876543210\n';
      case '/usr/bin/find': case '/usr/bin/mkdir': case '/usr/bin/tar': return '';
      case '/usr/bin/chmod': executable = true; return '';
      case '/usr/bin/sha256sum': return (last.endsWith('.tgz') ? entry.archive : last.endsWith('RUNTIME.json')
        ? descriptor.manifestSha256 : descriptor.verifier.sha256) + '  ' + last + '\n';
      default: break;
    }
    if (cmd?.endsWith('/verify-tree')) return JSON.stringify(tree) + '\n';
    if (cmd !== 'OMNITRON_HOME=' + home || !args.includes('--json')) throw Error('Unexpected command');
    return JSON.stringify({ ok: true, data: args.includes('verify') ? { protocol: 1, packages: 7, platform: 'linux',
      arch: 'x64', nodeVersion: 'v24.10.0', sha256: entry.artifact } : args.includes('install')
      ? { id: entry.artifact, directory: installed, selected: false }
      : { directory: home + '/runtime', selection: null, activation: null } });
  };
  const alter = vi.fn((_command: string, stdout: string) => stdout);
  const channel: Parameters<typeof deliverReceiver>[2] = {
    admitMaintenanceRuntime: vi.fn(async () => {}),
    underLease: async (_target, _purpose, run) => run(),
    readReceiverOutput: async (_, cmd) => {
      steps.push(cmd);
      const args = cmd.slice(1, -1).split("' '");
      expect(args.splice(0, 4)).toEqual(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C']);
      return { code: 0, stdout: alter(cmd, answer(args)), stderr: '' };
    },
    uploadToNode: async (_, file, remote) => {
      expect(fs.existsSync(path.join(dir, 'attempt.json'))).toBe(true);
      expect(remote.startsWith('/root/.omnitron-receiver-' + inboxId + '/')).toBe(true);
      uploads.push(file);
    },
  };
  const send = (operation: ReceiverRequest['operation'], review?: string) =>
    deliverReceiver({ ...q, operation, ...(review && { review }) }, authority, channel);
  return { b, authority, steps, uploads, send, alter, input, dir, pin };
}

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
      if (fault === 'no space' && cmd.includes('/df')) return 'Avail\n1\n';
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
