/**
 * What a remote check actually reports.
 *
 * The OS row of every remote node card in the console was wrong, and had
 * been since the check was written. Observed live on `acme-test`:
 *
 *   os: { platform: "linux", arch: "acme-cpp", hostname: "x86_64" }
 *
 * `acme-cpp` is the machine's HOSTNAME and `x86_64` is its ARCHITECTURE. The
 * command was `uname -s -m -n` and the parser read the reply as
 * `[platform, arch, hostname]` — but `uname` does not print in the order of
 * its flags. It prints its fields in one fixed order, so the reply was
 * `Linux <nodename> <machine>` every time.
 */

import { describe, it, expect, vi } from 'vitest';

const sshMock = vi.fn();

vi.mock('../../src/execution/execution.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/execution/execution.service.js')>();
  class MockExecutionService {
    ssh = sshMock;
    exec = vi.fn();
    dispose = vi.fn();
    constructor(_logger: any) {}
  }
  return { ...actual, ExecutionService: MockExecutionService };
});

const { RemoteOpsService } = await import('../../src/services/remote-ops.service.js');

const silentLogger: any = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {},
  child: () => silentLogger,
};

const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0, duration: 1 });

describe('checkSsh — reading a remote machine', () => {
  it('does not swap the hostname and the architecture', async () => {
    sshMock.mockReset();
    // One field per line, in the order asked for — which is the point: the
    // reply can no longer be read in an order the command does not promise.
    sshMock.mockResolvedValue(ok('ok\nLinux\nacme-cpp\nx86_64\n6.8.0-51-generic'));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkSsh({ host: '203.0.113.185' });

    expect(result.connected).toBe(true);
    expect(result.os).toEqual({
      platform: 'linux',
      hostname: 'acme-cpp',
      arch: 'x86_64',
      release: '6.8.0-51-generic',
    });
  });

  it('carries the kernel release rather than an empty string', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue(ok('ok\nDarwin\nmac-1\narm64\n24.4.0'));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkSsh({ host: 'mac-1.example' });

    // The worker used to write `release: ''` unconditionally, so the field
    // existed on every row and said nothing on all of them.
    expect(result.os?.release).toBe('24.4.0');
  });

  it('reports a failure with its reason on one line', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue({
      stdout: '',
      stderr: 'Permission denied (publickey).\nsome trailing noise',
      exitCode: 255,
      duration: 3,
    });

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkSsh({ host: 'node.example' });

    expect(result.connected).toBe(false);
    expect(result.error).toBe('Permission denied (publickey).');
  });
});

/**
 * What a node's answer looks like on the wire since it travels the data
 * channel: `throughDataChannel` hex-encodes the command's stdout on the node,
 * so the masker has nothing to match (`execution/data-channel.ts`).
 */
const answered = (text: string) => ok(Buffer.from(text, 'utf8').toString('hex'));

describe('checkRemoteOmnitron — registered service account', () => {
  const target = { host: 'node.example', username: 'root', expectedHostFingerprint: 'SHA256:' + 'A'.repeat(43) };
  const registration = { id: 'sample', daemonPort: 9700 };
  const alias = '/var/lib/omnitron-node/.omnitron/config.json\n';
  const user = 'uid=990(omnitron) gid=989(omnitron) groups=989(omnitron)';
  const files = ['41ed', '41ed', '41ed', '41c0', '41c0', 'a1ff', '41c0', '41c0', '8180', '41c0', '41c0', '81c0']
    .map((mode, i) => (i < 6 ? '0:0:' : '990:989:') + mode + ':1:' + (i + 1)).join('\n');
  const binding = [answered(alias), answered(user), answered(files)];
  function mock(...replies: ReturnType<typeof ok>[]) {
    sshMock.mockReset();
    for (const reply of replies) sshMock.mockResolvedValueOnce(reply);
  }
  const build = { dirty: false, commit: 'a'.repeat(40) };
  const execution = { mode: 'resident', ownerVersion: '0.4.51', ownerBuild: build };
  const status = { ok: true, data: { pid: 41, build, execution } };
  const check = () => new RemoteOpsService(silentLogger).checkRemoteOmnitron(target, 15_000, registration);

  it('uses the enrolled launcher with the proven account and reads live backend status without a tree scan', async () => {
    mock(...binding, answered(JSON.stringify(status)), ...binding);
    expect(await check()).toEqual({ connected: true, pid: 41, version: '0.4.51' });
    const calls = sshMock.mock.calls;
    expect(calls).toHaveLength(7);
    for (const [address, , options] of calls) {
      expect(address).toBe(target);
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(15_000);
    }
    expect(calls[0]![1]).toContain('readlink');
    expect(calls[1]![1]).toContain('/usr/bin/id');
    expect(calls[2]![1]).toContain('/usr/bin/stat');
    const command = calls[3]![1];
    expect(command).toContain('/usr/sbin/runuser');
    expect(command).toContain('--ignore-environment');
    expect(command).toContain('OMNITRON_HOME=/var/lib/omnitron-node/.omnitron');
    expect(command).toMatch(/--user.*omnitron.*runtime\/bin\/omnitron.*--json.*backend.*status/);
    expect(command).not.toMatch(/command -v omnitron|runtime verify|inspectServingArtifact|--input-type/);
    expect(calls.slice(4).map(c => c[1])).toEqual(calls.slice(0, 3).map(c => c[1]));
  });

  it('never reports a different owner release as the backend version', async () => {
    mock(...binding, answered(JSON.stringify({ ok: true, data: { pid: 41, execution, build: { ...build, commit: 'b'.repeat(40) } } })), ...binding);
    expect(await check()).toEqual({ connected: true, pid: 41 });
  });

  it('only consults the original CLI when the registration has no account link', async () => {
    sshMock.mockReset().mockResolvedValueOnce({ ...ok(''), exitCode: 1 })
      .mockResolvedValueOnce(answered(JSON.stringify({ ok: true, data: { pid: 26 } })));
    expect(await check()).toEqual({ connected: true, pid: 26 });
    expect(sshMock.mock.calls[1]![1]).toContain('command -v omnitron');
    for (const [address, node] of [[{ ...target, username: 'other' }, registration],
      [{ ...target, expectedHostFingerprint: '' }, registration], [target, undefined], [target, { ...registration, daemonPort: 9999 }]] as const) {
      sshMock.mockReset().mockResolvedValueOnce(answered(JSON.stringify({ ok: true, data: { pid: 26 } })));
      await new RemoteOpsService(silentLogger).checkRemoteOmnitron(address, 15_000, node);
      expect(sshMock).toHaveBeenCalledTimes(1);
      expect(sshMock.mock.calls[0]![1]).toContain('command -v omnitron');
    }
  });

  it('keeps partial enrollment, malformed replies and transport failures distinct from not installed', async () => {
    for (const replies of [
      [{ ...ok(''), exitCode: 1, stderr: 'transport failed' }],
      [answered('/unrelated/.omnitron/config.json\n')],
      [answered(alias + '\n')],
      [answered(alias), answered(user.replace('990', '0'))],
      [answered(alias), answered(user + ',0(root)')],
      [answered(alias), answered(user), answered(files.replace('81c0', 'a1ff'))],
      [answered(alias), answered(user), answered(files.replace('8180', '81a4'))],
      [answered(alias), answered(user), answered(files.replace('990:989', '0:0'))],
      [...binding, { ...ok(''), exitCode: 127, stderr: 'omnitron: command not found' }],
      [...binding, answered(JSON.stringify({ ...status, ok: false })), ...binding],
      [...binding, answered(JSON.stringify({ ...status, data: { pid: 0, execution } })), ...binding],
      [...binding, answered(JSON.stringify(status)), answered(alias), answered(user), answered(files + '1')],
      [...binding, answered(JSON.stringify(status)), { ...ok(''), exitCode: 1 }],
      [...binding, ok('bad frame')],
    ]) {
      mock(...replies);
      expect(await check()).toEqual({ connected: false, error: expect.stringMatching(/Could not verify/) });
      expect(sshMock).toHaveBeenCalledTimes(replies.length);
    }
  });

  it('spends one deadline across metadata and backend reads', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      sshMock.mockReset().mockImplementationOnce(async () => { now.mockReturnValue(9000); return answered(alias); })
        .mockImplementationOnce(async () => { now.mockReturnValue(15_001); return answered(user); });
      expect(await check()).toMatchObject({ connected: false });
      expect(sshMock).toHaveBeenCalledTimes(2);
      expect(sshMock.mock.calls[1]![2].timeout).toBe(6000);
    } finally { now.mockRestore(); }
  });
});

describe('checkRemoteOmnitron — absent is not the same as down', () => {
  it('says so when omnitron is not installed', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue({
      stdout: '', stderr: 'omnitron: command not found', exitCode: 127, duration: 2,
    });

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    // The console has a "Not installed" dot state it reaches by matching this
    // text. Every failure used to come back as a bare `{ connected: false }`,
    // so that state was unreachable and the dot always said "offline".
    expect(result.connected).toBe(false);
    expect(result.error).toMatch(/command not found/);
  });

  it('reads a running daemon', async () => {
    // The answer a node actually gives. This test used to assert a flat
    // `{pid, version, uptime, role}` — a shape nobody had measured — and
    // passed against a reader that could never recognise a real node. The
    // fleet listed every daemon `○ offline` for as long as both existed.
    sshMock.mockReset();
    sshMock.mockResolvedValue(
      answered(
        JSON.stringify({
          ok: true,
          data: { version: '0.2.0', pid: 42, uptime: 1000, role: 'slave', appsTotal: 6, appsOnline: 6, apps: [] },
        }),
      ),
    );

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result).toMatchObject({ connected: true, pid: 42, version: '0.2.0', role: 'slave' });
    expect(result.error).toBeUndefined();
  });

  it('does not read a flat object as a daemon', async () => {
    // Not a node's answer in any version that has shipped. Accepting one
    // would make any JSON with the right field names read as a healthy
    // daemon, and this check runs against whatever `omnitron` happens to be
    // on the far end of an SSH session.
    sshMock.mockReset();
    sshMock.mockResolvedValue(answered(JSON.stringify({ pid: 42, version: '0.2.0' })));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result.connected).toBe(false);
    expect(result.error).toMatch(/no running daemon/);
  });

  it('distinguishes "answered with nonsense" from "is not running"', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue(answered('<html>a proxy ate this</html>'));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result.connected).toBe(false);
    expect(result.error).toMatch(/did not return JSON/);
  });

  it('asks through the data channel, so an answer the masker would rewrite arrives whole', async () => {
    // A daemon's `errors` can quote anything an app said — `"token": …`
    // included — and through the masker that became `"token": [REDACTED]`,
    // which is not JSON: a running daemon read as «did not return JSON».
    sshMock.mockReset();
    sshMock.mockResolvedValue(
      answered(JSON.stringify({ ok: true, data: { pid: 7, errors: ['{"token":"a1b2","password":"hunter2"}'] } })),
    );

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result).toMatchObject({ connected: true, pid: 7 });
    expect(String(sshMock.mock.calls[0]![1])).toContain("od -An -v -tx1");
  });

  it('refuses a channel that came back rewritten, rather than reading it', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue(ok('7b226f6b223a[REDACTED]'));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result.connected).toBe(false);
    expect(result.error).toMatch(/data channel came back as something other than its encoding/);
  });

  it('refuses a role it does not recognise instead of passing it through', async () => {
    sshMock.mockReset();
    sshMock.mockResolvedValue(answered(JSON.stringify({ ok: true, data: { pid: 1, role: 'something-else' } })));

    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.checkRemoteOmnitron({ host: 'node.example' });

    expect(result.role).toBeUndefined();
  });
});

describe('ping — the host never reaches a shell', () => {
  it('refuses a host that is not one, without spawning anything', async () => {
    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.ping("x'; touch /tmp/pwned; '");

    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/Invalid host/);
  });

  it('reaches the loopback address it is given', async () => {
    // A real ICMP ping to 127.0.0.1: no network, no privileges beyond what
    // the daemon already has, and it proves the argument list actually runs.
    const ops = new RemoteOpsService(silentLogger);
    const result = await ops.ping('127.0.0.1', 3_000);

    expect(result.reachable).toBe(true);
    expect(result.latencyMs).not.toBeNull();
  });
});
