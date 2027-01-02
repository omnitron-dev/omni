import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DockerHealthIndicator } from '../../src/monitoring/docker-health.indicator.js';
import { checkInitialDockerContext, initialDockerHost, initialHostWithoutDocker } from '../../src/daemon/initial-docker.js';

const { lookup, read, command } = vi.hoisted(() => ({ lookup: vi.fn(), read: vi.fn(), command: vi.fn() }));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, default: { ...actual, lstatSync: lookup } };
});
vi.mock('../../src/commands/service-record.js', () => ({ readOwnedServiceBytes: read }));
vi.mock('@xec-sh/core', () => ({ ExecutionEngine: class { execute = command; dispose() {} } }));

const user = '/var/lib/node', home = user + '/.omnitron';
const dir = '/run/user/995', socket = dir + '/docker.sock', endpoint = 'unix://' + socket;
const originalPlatform = process.platform;
const metadata = (uid: number, mode: number, type: 'file' | 'directory' | 'socket' | 'link' = 'directory') => ({
  uid: BigInt(uid), mode: BigInt(mode), isFile: () => type === 'file', isSocket: () => type === 'socket',
  isDirectory: () => type === 'directory', nlink: 1n, ino: 2n, dev: 3n, birthtimeNs: 4n,
});
const files = new Map<string, ReturnType<typeof metadata>>();
const context = () => ({ stacks: [], requiredContainers: [], unresolvedStacks: [], observedServices: [] });
const empty = () => initialHostWithoutDocker(home, { apps: [] });
const noEngine = vi.fn(async () => { throw Error('Docker unavailable'); });

beforeEach(() => {
  vi.clearAllMocks();
  files.clear();
  files.set('/run', metadata(0, 0o755));
  files.set('/run/user', metadata(0, 0o755));
  files.set(dir, metadata(995, 0o700));
  files.set(home + '/runtime/initial-slave.json', metadata(995, 0o600, 'file'));
  files.set(home + '/runtime/supervision.json', metadata(995, 0o600, 'file'));
  files.set(home + '/execution', metadata(995, 0o700));
  lookup.mockImplementation((name: string) => files.get(name));
  read.mockReturnValue(Buffer.from(JSON.stringify({ protocol: 1, review: 'a'.repeat(64),
    file: ['3', '2', '4'], execution: ['3', '2', '4'] })));
  Object.defineProperty(process, 'platform', { value: 'linux' });
  vi.spyOn(process, 'getuid').mockReturnValue(995);
  for (const key of Object.keys(process.env)) if (key.startsWith('DOCKER_')) vi.stubEnv(key, undefined);
  vi.stubEnv('HOME', user);
  vi.stubEnv('XDG_RUNTIME_DIR', dir);
  vi.stubEnv('PATH', '/usr/bin:/bin:/custom');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: originalPlatform });
});

describe('first system slave without Docker', () => {
  it('only accepts the attested successor while the initial socket, inventory and host checks still hold', () => {
    const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
    const hash = (value: unknown) => createHash('sha256').update(bytes(value)).digest('hex');
    const dir = home + '/runtime/';
    const initial = { protocol: 1, review: 'a'.repeat(64), file: ['3', '2', '4'], execution: ['3', '2', '4'] };
    const pair = (artifact: string) => ({ scope: 'system', instanceHome: home, directory: home + '/execution',
      owner: { artifact }, backend: { artifact }, cwd: dir + 'releases/' + artifact + '/packages/0' });
    const from = pair('b'.repeat(64)), to = pair('c'.repeat(64));
    const receipt = { protocol: 1, review: 'd'.repeat(64), record: hash(to), phase: 'applied',
      published: ['3', '8', '4'], selection: { current: to.owner.artifact },
      origin: { first: true, intent: hash(initial), original: hash(from), source: initial.file } };
    files.set(dir + 'initial-supervision.json', metadata(995, 0o600, 'file'));
    files.set(dir + 'initial-supervision.original', metadata(995, 0o600, 'file'));
    const active = files.get(dir + 'supervision.json')!;
    active.ino = 8n;
    read.mockImplementation((name: string) => {
      if (name === dir + 'resident-pair.json') return bytes(receipt);
      if (name === dir + 'supervision.json') return bytes(to);
      if (name.endsWith('.original')) return bytes(from);
      return bytes(initial);
    });
    expect(empty()).toBe(true);
    files.set('/usr/bin/dockerd', metadata(0, 0o755, 'file'));
    expect(empty()).toBe(false);
    files.delete('/usr/bin/dockerd');
    receipt.phase = 'publishing';
    expect(empty()).toBe(false);
    receipt.phase = 'applied';
    active.ino++;
    expect(empty()).toBe(false);
    active.ino--;
    receipt.selection.current = from.owner.artifact;
    expect(empty()).toBe(false);
  });

  it('requires a connected resident inventory and explicitly reports no Docker requirement', async () => {
    let connected = false;
    const health = new DockerHealthIndicator(() => null, noEngine, context, () => connected ? empty() : undefined);
    expect((await health.check()).status).toBe('unhealthy');
    connected = true;
    expect(await health.check()).toMatchObject({ status: 'healthy', message: expect.stringContaining('not required yet'),
      details: { source: 'not-required', total: 0 } });
    expect(noEngine).not.toHaveBeenCalled();
    files.set('/custom/docker', metadata(0, 0o755, 'file'));
    expect((await health.check()).status).toBe('unhealthy');
    files.delete('/custom/docker');
    expect((await health.check()).status).toBe('unhealthy');
    expect(noEngine).toHaveBeenCalledTimes(2);
  });

  it.each(['/var/lib/docker', '/run/docker.sock', '/etc/docker', user + '/.docker', user + '/.local/share/docker',
    '/custom/docker', '/usr/bin/dockerd', '/usr/lib/systemd/system/docker.service'])('keeps native failure visible with %s', async name => {
    files.set(name, metadata(0, 0o755));
    expect((await new DockerHealthIndicator(() => null, noEngine, context, empty).check()).status).toBe('unhealthy');
    expect(noEngine).toHaveBeenCalledOnce();
  });

  it('excludes old installations, changed supervision, explicit endpoints and unknown inventory', async () => {
    expect(empty()).toBe(true);
    vi.stubEnv('DOCKER_HOST', endpoint);
    expect(empty()).toBe(false);
    vi.stubEnv('DOCKER_HOST', undefined);
    const active = files.get(home + '/runtime/supervision.json')!;
    active.ino = 10n;
    expect(empty()).toBe(false);
    active.ino = 2n;
    read.mockImplementationOnce(() => { throw Error('unreadable'); });
    expect((await new DockerHealthIndicator(() => null, noEngine, context, empty).check()).status).toBe('unhealthy');
    files.delete(home + '/runtime/initial-slave.json');
    expect(empty()).toBe(false);
  });

  it('never substitutes empty health for declared or observed infrastructure', async () => {
    for (const config of [{ apps: [{}] }, { apps: [], project: 'sample' }, { apps: [], infrastructure: {} },
      { apps: [], gateway: {} }, { apps: [], stacks: { sample: {} } }])
      expect(initialHostWithoutDocker(home, config as never)).toBe(false);
    for (const extra of [{ requiredContainers: ['database'] }, { unresolvedStacks: ['service/test'] },
      { stacks: [{ project: 'service', stack: 'test', intent: 'inactive' as const }] }, { observedServices: [{}] }]) {
      const check = new DockerHealthIndicator(() => null, noEngine, () => ({ ...context(), ...extra }) as never, empty);
      expect((await check.check()).status).toBe('unhealthy');
    }
    expect((await new DockerHealthIndicator(() => ({} as never), noEngine, context, empty).check()).status).toBe('unhealthy');
    expect((await new DockerHealthIndicator(() => null, noEngine, context).check()).status).toBe('unhealthy');
    expect(noEngine).toHaveBeenCalledTimes(6);
  });
});

describe('private, account-bound Docker endpoint', () => {
  it('derives the endpoint independently of DOCKER_HOST and XDG_RUNTIME_DIR', async () => {
    expect(initialDockerHost(home, process.env)).toBeUndefined();
    files.set(socket, metadata(995, 0o660, 'socket'));
    expect(initialDockerHost(home, process.env)).toBe(endpoint);
    expect(initialDockerHost(home, {})).toBe(endpoint);
    await checkInitialDockerContext(endpoint, user);
    expect(command).not.toHaveBeenCalled();
    expect((await new DockerHealthIndicator(() => null, noEngine, context, empty).check()).status).toBe('unhealthy');
    expect(noEngine).toHaveBeenCalledOnce();
    for (const env of [{ DOCKER_HOST: 'unix:///run/docker.sock' }, { DOCKER_CONTEXT: 'another' }, { XDG_RUNTIME_DIR: '/run/user/994' }])
      expect(() => initialDockerHost(home, env)).toThrow('endpoint');
  });

  it('never takes another user’s directory, a link, a writable path or a non-socket', () => {
    for (const [name, entry] of [[socket, metadata(997, 0o600, 'socket')], [socket, metadata(995, 0o600, 'file')],
      [socket, metadata(995, 0o600, 'link')], [socket, metadata(995, 0o666, 'socket')],
      [dir, metadata(995, 0o755)], [dir, metadata(996, 0o700)], ['/run/user', metadata(0, 0o777)],
      ['/run', metadata(0, 0o755, 'link')]] as const) {
      files.set(socket, metadata(995, 0o660, 'socket'));
      const prev = files.get(name)!;
      files.set(name, entry);
      expect(() => initialDockerHost(home, {})).toThrow('endpoint');
      files.set(name, prev);
    }
  });

  it('only accepts a default context or the matching rootless endpoint without editing Docker configuration', async () => {
    files.set(user + '/.docker/config.json', metadata(995, 0o600, 'file'));
    command.mockResolvedValueOnce({ stdout: 'default unix:///var/run/docker.sock\n' }).mockResolvedValueOnce({ stdout: 'rootless ' + endpoint });
    await checkInitialDockerContext(endpoint, user);
    await checkInitialDockerContext(endpoint, user);
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ command: 'docker', shell: false,
      args: ['context', 'inspect', '--format', expect.any(String)] }));
    for (const stdout of ['other unix:///run/user/994/docker.sock', '', 'default unix:///run/user/994/docker.sock']) {
      command.mockResolvedValueOnce({ stdout });
      await expect(checkInitialDockerContext(endpoint, user)).rejects.toThrow('endpoint');
    }
    command.mockRejectedValueOnce(Error('untrusted details'));
    await expect(checkInitialDockerContext(endpoint, user)).rejects.toThrow('endpoint');
  });
});
