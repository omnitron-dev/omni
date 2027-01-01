import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import * as processTools from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import * as fences from '../../src/commands/legacy-stage-fence.js';
import { runFleetUserTransition } from '../../src/services/fleet-user-transition.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { NodeLease } from '../../src/services/node-deploy-lease.js';
import { holdUserPair } from '../../src/services/user-pair-holder.js';
import { userPairBinding, userPairInvocation, userPairPurpose, userPairResult, userPairTimeout,
  type UserPairBinding, type UserPairInvocation } from '../../src/services/user-pair-binding.js';

vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn(),
}));
const dirs: string[] = [];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
});

function setup() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'user-pair-'));
  dirs.push(home);
  fs.mkdirSync(path.join(home, 'user-pair-transitions'), { mode: 0o700 });
  const target = { registrationId: randomUUID(), host: 'example.invalid', username: 'root', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const recipient = stageFenceRecipient(target);
  const commandId = sha('apply');
  const input = { operation: 'execute', commandId } as const;
  const grant = userPairBinding.parse({
    scope: 'user', activationAuthorized: true, receiverArtifact: sha('receiver'), qualification: sha('qualification'),
    machineIdSha256: sha('machine'), account: { uid: 1001, gid: 1001, homeSha256: sha(home) }, recipient,
    maintenanceReview: sha('platform'),
    request: { owner: sha('a'), guardian: sha('a'), backend: sha('b'), target: sha('b'), hostReview: sha('site'), revision: 6 },
    intent: { ownerId: randomUUID(), epoch: 5, ownerPid: 71, guardianPid: 72, backendPid: 73,
      action: 'apply', commandId, hostReview: sha('site'), review: sha('resident'), coldReview: sha('cold') },
  });
  const result = { action: 'apply', commandId, review: grant.intent.review, coldReview: grant.intent.coldReview,
    generation: { ownerId: randomUUID(), epoch: 7, ownerPid: 81, guardianPid: 82, backendPid: 83 } };
  const authority = { approved: vi.fn(async () => grant), confirm: vi.fn(async () => recipient),
    resolve: vi.fn(async () => target), audit: vi.fn(async () => {}) };
  let active = false, purpose = '';
  const channel = {
    admitMaintenanceRuntime: vi.fn(async () => {}), confirmLease: vi.fn(async () => { expect(active).toBe(true); }),
    async underLease<T>(_target: unknown, description: string, work: () => Promise<T>, _kernel?: unknown, renew?: () => Promise<void>) {
      active = true;
      purpose = description;
      try { await renew!(); return await work(); } finally { active = false; }
    },
    readReceiverOutput: vi.fn(async (_target: unknown, command: string, timeout: number) => {
      expect(active).toBe(true);
      const match = command.match(/ service user-pair (execute|observe) --command-id (\w+) --nonce ([a-f0-9-]+)$/)!;
      const invocation = userPairInvocation.parse({ operation: match[1], commandId: match[2], nonce: match[3] });
      expect(purpose).toBe(userPairPurpose(invocation, grant));
      expect(timeout).toBe(userPairTimeout(invocation));
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: result, nonce: invocation.nonce }) };
    }),
  };
  const run = (operation: 'execute' | 'observe' = 'execute') =>
    runFleetUserTransition({ ...input, operation }, authority, channel, home);
  return { grant, result, run, authority, target, channel, home, input };
}

it('consumes one command before dispatch, retains uncertainty and allows only observation with that binding', async () => {
  const f = setup();
  await expect(f.run('observe')).rejects.toThrow(/unconfirmed/);
  f.channel.readReceiverOutput.mockRejectedValueOnce(Error('private wire reply'));
  await expect(f.run()).rejects.toThrow(/Observe/);
  await expect(f.run()).rejects.toThrow(/Observe/);
  await expect(f.run('observe')).resolves.toEqual(f.result);
  f.grant.intent.coldReview = sha('foreign');
  await expect(f.run('observe')).rejects.toThrow(/Observe/);
  expect(f.channel.readReceiverOutput).toHaveBeenCalledTimes(2);
  expect(f.channel.readReceiverOutput.mock.calls[0]![1]).not.toContain(f.grant.intent.hostReview);
});

it('requires explicit user approval, completed handoff, pinned registration and a new generation', async () => {
  const { grant, result, authority, run, channel } = setup();
  expect(() => userPairBinding.parse({ ...grant, scope: 'system' })).toThrow();
  expect(() => userPairBinding.parse({ ...grant, activationAuthorized: false })).toThrow();
  expect(() => userPairBinding.parse({ ...grant, request: { ...grant.request, previousBackend: sha('a') } })).toThrow();
  expect(() => userPairBinding.parse({ ...grant, request: { ...grant.request, backend: sha('a') } })).toThrow();
  expect(() => userPairBinding.parse({ ...grant, intent: { ...grant.intent, action: 'restore' } })).toThrow();
  expect(() => userPairBinding.parse({ ...grant, intent: { ...grant.intent, action: 'restore', applyCommandId: grant.intent.commandId } })).toThrow();
  for (const patch of [{ epoch: 5 }, { epoch: 8 }, { ownerId: grant.intent.ownerId }, { guardianPid: grant.intent.backendPid }])
    expect(() => userPairResult(grant, { ...result, generation: { ...result.generation, ...patch } })).toThrow();
  authority.confirm.mockResolvedValueOnce({ ...grant.recipient, endpointSha256: sha('other') });
  await expect(run()).rejects.toThrow(/registration/);
  expect(channel.readReceiverOutput).not.toHaveBeenCalled();
});

it('does not revive a lease after its scoped renewal was refused', async () => {
  const authorize = vi.fn(async () => {});
  const run = vi.fn(async () => 'RENEWED');
  const lease = new NodeLease('node', run, 'scoped', undefined, Date.now, authorize);
  await lease.confirm('first');
  authorize.mockRejectedValueOnce(Error('revoked'));
  await expect(lease.confirm('second')).rejects.toThrow(/authorization/);
  await expect(lease.confirm('third')).rejects.toThrow(/authorization/);
  expect(run).toHaveBeenCalledTimes(1);
});

// Synthetic Linux file ownership, manager registration and flock presence.
// The schema-1 bytes, controller binding and child socket are real.
function host() {
  const f = setup();
  const directory = f.home;
  const invocation = userPairInvocation.parse({ ...f.input, nonce: randomUUID() });
  const token = randomUUID();
  const lease = { token, holder: 'controller', stack: userPairPurpose(invocation, f.grant), startedAt: new Date().toISOString() };
  const execution = { schema: 1, id: randomUUID(), token, timeoutMs: userPairTimeout(invocation) };
  const write = (name: string, body: string) => fs.writeFileSync(path.join(directory, name), body, { mode: 0o600 });
  write('deploy.lease', JSON.stringify(lease));
  write('deploy.execution.json', JSON.stringify(execution) + '\n');
  write('deploy.execution.guard', '');
  const guard = { directory, close: vi.fn(), check: vi.fn() };
  vi.spyOn(fences, 'openMachineLeaseDirectory').mockReturnValue(guard);
  vi.spyOn(fences, 'readStageMachineIdentity').mockReturnValue({ bootId: randomUUID(), machineIdSha256: f.grant.machineIdSha256 });
  const read = fences.readStageFile;
  vi.spyOn(fences, 'readStageFile').mockImplementation((dir, name) => read(dir, name, process.getuid!()));
  const lockIno = fs.statSync(path.join(directory, 'deploy.execution.guard'), { bigint: true }).ino;
  const stat = fs.fstatSync;
  vi.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
    const s = stat(fd, options);
    if (s.ino === lockIno) Object.assign(s, { uid: 0n });
    return s;
  });
  const busy = vi.mocked(processTools.execFileSync).mockImplementation(() => {
    throw Object.assign(Error('busy'), { status: 79, signal: null });
  });
  const authority = { signal: new AbortController().signal, current: vi.fn(() => f.grant) };
  function start(binding: UserPairBinding, input: UserPairInvocation = invocation) {
    const child = processTools.fork(path.join(import.meta.dirname, 'user-pair-worker.fixture.ts'), [], {
      execArgv: ['--import', 'tsx/esm'], stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'ipc'],
      env: { PATH: process.env['PATH'], OMNITRON_HOME: directory, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1',
        XDG_RUNTIME_DIR: '/run/user/1001', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1001/bus' },
    });
    const exited = new Promise<unknown>((resolve, reject) => {
      let answer: unknown;
      child.on('message', data => { answer = data; });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve(answer) : reject(Error('Lease lost')));
    });
    child.send({ input, binding, result: f.result });
    return { channel: child.stdio[3] as Duplex, exited };
  }
  return { ...f, busy, guard, write, lease, execution, invocation, start, local: authority };
}

it('serves the pinned service worker over an inherited socket without passing a deployment bearer', async () => {
  const f = host();
  const result = await holdUserPair(f.invocation, f.local, binding => f.start(binding));
  expect(result).toEqual({ nonce: f.invocation.nonce, data: f.result });
  expect(JSON.stringify(result)).not.toContain(f.lease.token);
  expect(f.local.current.mock.calls.length).toBeGreaterThanOrEqual(5);
  expect(f.guard.close).toHaveBeenCalledOnce();
});

it('refuses a missing flock, a mismatched lease and an expired heartbeat before opening a worker', async () => {
  const f = host();
  const start = vi.fn(() => { throw Error('Unexpected dispatch'); });
  f.busy.mockReturnValueOnce(Buffer.alloc(0));
  await expect(holdUserPair(f.invocation, f.local, start)).rejects.toThrow(/exclusive/);
  f.write('deploy.execution.json', JSON.stringify({ ...f.execution, token: randomUUID() }) + '\n');
  await expect(holdUserPair(f.invocation, f.local, start)).rejects.toThrow(/matching/);
  f.write('deploy.execution.json', JSON.stringify(f.execution) + '\n');
  fs.utimesSync(path.join(f.home, 'deploy.lease'), 1, 1);
  await expect(holdUserPair(f.invocation, f.local, start)).rejects.toThrow(/Expired/);
  expect(start).not.toHaveBeenCalled();
});

it.each(['registration', 'challenge'])('revokes a real worker when the %s changes', async failure => {
  const f = host();
  await expect(holdUserPair(f.invocation, f.local, binding => {
    if (failure === 'registration') f.grant.maintenanceReview = sha('released');
    else binding.intent.coldReview = sha('other');
    return f.start(binding);
  })).rejects.toThrow();
  expect(f.guard.close).toHaveBeenCalledOnce();
});
