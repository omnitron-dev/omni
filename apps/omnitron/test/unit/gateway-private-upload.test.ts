import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionResult } from '@xec-sh/core';
import { sshCommandRequest } from '../../src/execution/data-channel.js';
import { ExecutionService } from '../../src/execution/execution.service.js';
import { gatewayUploadPath } from '../../src/infrastructure/gateway-static-selector.js';
import { GatewayPublicationRefused, MAX_GATEWAY_UPLOAD_BYTES, probeGatewayUpload, receiveGatewayUpload } from '../../src/infrastructure/gateway-upload.js';
import type { InstalledBundle } from '../../src/services/host-upgrade.js';
import { managedApplicationCommand } from '../../src/services/managed-rollout.js';
import { DEFAULT_LEASE_TIMING, guardScript } from '../../src/services/node-deploy-lease.js';
import { RemoteDeployer } from '../../src/services/remote-deployer.service.js';

const node = vi.hoisted(() => ({ root: '', confirm: vi.fn(), command: '', guarded: '' }));
vi.mock('../../src/services/static-carry-forward.js', () => ({ get GATEWAY_STATIC_ROOT() { return node.root; } }));
vi.mock('../../src/services/node-deploy-lease.js', async importOriginal => {
  const lease = await importOriginal<typeof import('../../src/services/node-deploy-lease.js')>();
  return {
    ...lease,
    withNodeLeases: async (_nodes: unknown, _purpose: unknown, _logger: unknown, run: (lease: unknown) => Promise<unknown>) =>
      run({ has: () => true, confirm: node.confirm, guard: (_host: string, command: string, timeout: number) => {
        node.command = command;
        node.guarded = lease.guardScript(lease.DEFAULT_LEASE_TIMING, 'test-token', command, timeout);
        return node.guarded;
      } }),
  };
});

const target = { registrationId: 'example', host: 'example.invalid', expectedHostFingerprint: 'pinned' };
beforeEach(() => {
  node.root = realpathSync(mkdtempSync(join(tmpdir(), 'gateway-upload-')));
  chmodSync(node.root, 0o755);
  node.confirm.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { rmSync(node.root, { recursive: true, force: true }); });

function reply(data: unknown, exitCode = 0) {
  return { exitCode, stdout: exitCode ? '' : JSON.stringify({ ok: true, data }),
    stderr: exitCode ? JSON.stringify(data) : '' } as ExecutionResult;
}

/** Stop at the Xec transport boundary. The command frame, binary input,
 * installed command implementations, archive and filesystem are real. */
function fixture() {
  const source = join(node.root, 'web');
  mkdirSync(source, { mode: 0o755 });
  writeFileSync(join(source, 'index.html'), 'hello', { mode: 0o644 });
  const logger = { warn: vi.fn(), debug: vi.fn(), info: vi.fn() } as never;
  const execution = new ExecutionService(logger);
  const deployer = new RemoteDeployer(logger, execution);
  vi.spyOn(deployer, 'assertNoPendingHostOperations').mockResolvedValue(undefined);
  const account = { uid: process.getuid!(), gid: process.getgid!(), instanceHome: join(node.root, '.omnitron') };
  const bundle = { managed: { applicationAccount: account } } as InstalledBundle;
  const hooks = { probe: vi.fn(), beforeWrite: vi.fn(), afterWrite: vi.fn(), reply: vi.fn() };
  let file = '', digest = '', upload = '';
  const execute = vi.spyOn(execution, 'execute').mockImplementation(async request => {
    expect(request.adapter).toBe('ssh');
    expect(request.adapterOptions).toMatchObject({ expectedHostFingerprint: 'pinned', hostKeyChecking: 'strict' });
    expect(request.command).toBe(node.guarded);
    const matched = /omnitron --json fleet (probe|receive)-static ([a-f0-9]{64}) --tree ([a-f0-9]{64}) --uid (\d+) --gid (\d+)/.exec(node.command);
    if (!matched) throw Error('Unexpected gateway command');
    const [, command, archive, tree, uid, gid] = matched;
    const options = { tree: tree!, uid: uid!, gid: gid! };
    if (command === 'probe') {
      expect(node.command).toBe(managedApplicationCommand(account, matched[0]));
      expect(request.stdin).toBeUndefined();
      const data = await probeGatewayUpload(archive!, options);
      digest = data.digest;
      if ('upload' in data && data.upload) {
        upload = data.upload;
        file = gatewayUploadPath(node.root, upload);
      }
      return hooks.probe(data) ?? reply(data);
    }
    const input = request.stdin as Buffer;
    expect(Buffer.isBuffer(input)).toBe(true);
    const bytes = String(input.byteLength);
    expect(node.command).toBe(managedApplicationCommand(account, matched[0] + " --upload '" + upload + "' --bytes " + bytes));
    expect(upload && gatewayUploadPath(node.root, upload)).toBe(file);
    const transfer = { ...options, bytes, upload };
    const payload: Buffer = hooks.beforeWrite(file, input, transfer) ?? input;
    async function* chunks() {
      yield payload.subarray(0, 5);
      hooks.afterWrite(file);
      yield payload.subarray(5);
    }
    let result;
    try { result = reply(await receiveGatewayUpload(archive!, transfer, chunks())); }
    catch (error) {
      result = reply({ ...error as object, ok: false, error: (error as Error).message }, 1);
    }
    return hooks.reply(result) ?? result;
  });
  return { account, hooks, execute, file: () => file, digest: () => digest,
    stage: (expected?: string) => deployer.stageDirectGateway(target, source, bundle, expected) };
}

describe('direct gateway private upload', () => {
  it('preserves binary stdin, stderr and exit status through the managed command and native Linux lease', () => {
    const home = { instanceHome: node.root };
    const timing = { ...DEFAULT_LEASE_TIMING, dir: node.root };
    const input = Buffer.from([0x1f, 0x8b, 0, 255, 13, 10, 39, 0]);
    writeFileSync(join(node.root, 'deploy.lease'), JSON.stringify({ token: 'fixture' }));
    const run = (command: string) => {
      const managed = managedApplicationCommand(home, command);
      // Linux provides the deployment host's util-linux flock and GNU sync.
      // Other platforms still exercise the actual service-account wrapper.
      const frame = sshCommandRequest(process.platform === 'linux' ? guardScript(timing, 'fixture', managed, 10_000) : managed, input);
      return spawnSync('/bin/sh', ['-c', frame.command], {
        input: frame.stdin, env: { PATH: process.env['PATH'], OMNITRON_HOME: node.root }, timeout: 15_000,
      });
    };
    const copied = run('cat');
    expect(copied.status, copied.stderr.toString()).toBe(0);
    expect(copied.stdout).toEqual(input);
    const refused = run('cat >&2 && exit 1');
    expect(refused.status).toBe(1);
    expect(refused.stdout.length).toBe(0);
    expect(refused.stderr).toEqual(input);
  });

  it('publishes a single private archive as the enrolled user and reuses a verified build', async () => {
    const f = fixture();
    const observed: number[] = [];
    f.hooks.afterWrite.mockImplementation((file: string) => {
      const stat = lstatSync(file);
      observed.push(stat.uid, stat.gid, stat.nlink, stat.mode & 0o7777);
    });
    const digest = await f.stage();
    expect(observed).toEqual([f.account.uid, f.account.gid, 1, 0o600]);
    expect(readFileSync(join(node.root, digest, 'index.html'), 'utf8')).toBe('hello');
    expect(existsSync(f.file())).toBe(false);
    expect(await f.stage()).toBe(digest);
    expect(f.hooks.beforeWrite).toHaveBeenCalledOnce();
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  it.each(['uid', 'gid'] as const)('rejects a different receiver %s during the probe', async key => {
    const f = fixture();
    f.account[key]++;
    await expect(f.stage()).rejects.toThrow(/registered application account/);
    expect(f.hooks.beforeWrite).not.toHaveBeenCalled();
  });

  it('requires the exact reviewed archive before probing the host', async () => {
    const f = fixture();
    await expect(f.stage('0'.repeat(64))).rejects.toThrow(/reviewed upload/);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(['file', 'symlink', 'directory'])('refuses a preexisting %s at the requested destination', async kind => {
    const f = fixture();
    f.hooks.beforeWrite.mockImplementation((file: string) => {
      if (kind === 'directory') mkdirSync(file);
      else if (kind === 'symlink') symlinkSync('never-created', file);
      else writeFileSync(file, 'earlier delivery');
    });
    await expect(f.stage()).rejects.toBeInstanceOf(GatewayPublicationRefused);
    expect(f.hooks.afterWrite).not.toHaveBeenCalled();
    if (kind === 'directory') expect(lstatSync(f.file()).isDirectory()).toBe(true);
    else if (kind === 'symlink') expect(lstatSync(f.file()).isSymbolicLink()).toBe(true);
    else expect(readFileSync(f.file(), 'utf8')).toBe('earlier delivery');
  });

  it.each(['symlink', 'hardlink', 'regular'])('does not follow or remove a substituted %s', async kind => {
    const f = fixture();
    const other = join(node.root, 'other');
    writeFileSync(other, 'unrelated');
    f.hooks.afterWrite.mockImplementation((file: string) => {
      unlinkSync(file);
      if (kind === 'symlink') symlinkSync(other, file);
      else if (kind === 'hardlink') linkSync(other, file);
      else writeFileSync(file, 'unrelated', { mode: 0o600 });
    });
    await expect(f.stage()).rejects.toBeInstanceOf(GatewayPublicationRefused);
    expect(readFileSync(f.file(), 'utf8')).toBe('unrelated');
    expect(readFileSync(other, 'utf8')).toBe('unrelated');
    expect(existsSync(join(node.root, f.digest()))).toBe(false);
  });

  it.each(['short', 'oversized', 'corrupt'])('bounds the stream and removes only its own %s upload', async kind => {
    const f = fixture();
    f.hooks.beforeWrite.mockImplementation((_file: string, content: Buffer) => {
      if (kind === 'short') return content.subarray(0, -1);
      if (kind === 'oversized') return Buffer.concat([content, Buffer.from('extra')]);
      return Buffer.alloc(content.length, 1);
    });
    await expect(f.stage()).rejects.toMatchObject({ name: 'GatewayPublicationRefused', archive: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(existsSync(f.file())).toBe(false);
    expect(existsSync(join(node.root, f.digest()))).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it('rejects a larger declared transfer before creating a file', async () => {
    const f = fixture();
    f.hooks.beforeWrite.mockImplementation((_file, _input, transfer) => {
      transfer.bytes = String(MAX_GATEWAY_UPLOAD_BYTES + 1);
    });
    await expect(f.stage()).rejects.not.toBeInstanceOf(GatewayPublicationRefused);
    expect(f.hooks.afterWrite).not.toHaveBeenCalled();
    expect(existsSync(f.file())).toBe(false);
  });

  it('refuses unsafe directory permissions before any transfer', async () => {
    const f = fixture();
    const locks = join(node.root, '.gateway-locks');
    mkdirSync(locks);
    chmodSync(locks, 0o750);
    await expect(f.stage()).rejects.toThrow(/upload directory/);
    expect(f.hooks.beforeWrite).not.toHaveBeenCalled();
  });

  it('rejects an aliased upload directory without creating a reservation', async () => {
    const f = fixture();
    const aliased = join(node.root, 'other');
    mkdirSync(aliased, { mode: 0o700 });
    symlinkSync(aliased, join(node.root, '.gateway-locks'));
    await expect(f.stage()).rejects.toThrow(/upload directory/);
    expect(f.hooks.beforeWrite).not.toHaveBeenCalled();
    expect(existsSync(join(aliased, 'prepare-static.lock'))).toBe(false);
  });

  it.each(['', '.delivered'])('never classifies an incomplete destination (%s) as a retryable refusal', async suffix => {
    const f = fixture();
    f.hooks.beforeWrite.mockImplementation((_file: string, input: Buffer) => {
      const destination = join(node.root, f.digest() + suffix);
      if (suffix) writeFileSync(destination, 'incomplete');
      else mkdirSync(destination);
      return input.subarray(0, -1);
    });
    await expect(f.stage()).rejects.not.toBeInstanceOf(GatewayPublicationRefused);
    expect(existsSync(join(node.root, f.digest() + suffix))).toBe(true);
    expect(existsSync(f.file())).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it('requires the installed receiver capability and a matching account before sending bytes', async () => {
    const f = fixture();
    f.hooks.probe.mockReturnValueOnce(reply({ ok: false, error: 'unsupported command' }, 1))
      .mockImplementationOnce(data => reply({ ...data, uid: data.uid + 1 }));
    await expect(f.stage()).rejects.not.toBeInstanceOf(GatewayPublicationRefused);
    await expect(f.stage()).rejects.toThrow(/did not confirm/);
    expect(f.hooks.beforeWrite).not.toHaveBeenCalled();
  });

  it('reconfirms the lease before sending the archive', async () => {
    const f = fixture();
    f.hooks.probe.mockImplementation(() => { node.confirm.mockRejectedValue(Error('lease lost')); });
    await expect(f.stage()).rejects.toThrow('lease lost');
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.hooks.beforeWrite).not.toHaveBeenCalled();
  });

  it.each(['lost', 'malformed', 'different', 'timeout', 'unsupported'])('never treats a %s acknowledgement as a refusal or repeats the transfer', async kind => {
    const f = fixture();
    f.hooks.reply.mockImplementation(() => {
      if (kind === 'lost') throw Error('lost acknowledgement');
      if (kind === 'malformed') return { exitCode: 1, stdout: '', stderr: '{' };
      if (kind === 'timeout') return { exitCode: 124, stdout: '', stderr: 'timeout' };
      if (kind === 'unsupported') return reply({ ok: false, error: 'unsupported command' }, 1);
      return reply({ ok: false, error: 'different ticket', code: 'GATEWAY_UPLOAD_REFUSED', details: {} }, 1);
    });
    await expect(f.stage()).rejects.not.toBeInstanceOf(GatewayPublicationRefused);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(node.root, f.digest(), 'index.html'), 'utf8')).toBe('hello');
  });
});
