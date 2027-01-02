import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({
  execute: vi.fn(), inspect: vi.fn(), start: vi.fn(), remove: vi.fn(), list: vi.fn(), home: '/mock-home',
}));
vi.mock('../../src/config/defaults.js', async original => ({
  ...await original<object>(), get OMNITRON_HOME() { return docker.home; },
}));
vi.mock('@xec-sh/core', () => ({
  DockerAdapter: class {
    async isAvailable() { return true; }
    async listImages(image: string) { return [image]; }
    inspectContainer = docker.inspect;
    startContainer = docker.start;
    removeContainer = docker.remove;
    listContainers = docker.list;
  },
  ExecutionEngine: class { execute = docker.execute; async dispose() {} },
}));
import { createContainer, inspectInternalGroup, pinInternalGroup } from '../../src/infrastructure/container-runtime.js';
import { syncProbeNetrc } from '../../src/commands/probe-netrc.js';
import { resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { internalNetworkSpec, validateInternalNetwork } from '../../src/infrastructure/internal-network.js';
import { prepareInternalVolumes } from '../../src/infrastructure/internal-volumes.js';
import type { IServiceRequirement, ResolvedContainer } from '../../src/infrastructure/types.js';

const source = 'example-preview-database', target = '/data', id = 'a'.repeat(64), network = 'b'.repeat(64);
let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(await realpath(tmpdir()), 'internal-volumes-'));
  docker.home = root;
});
afterEach(async () => { await rm(root, { recursive: true }); });

function fixture(selected?: ResolvedContainer) {
  const labels = { 'omnitron.managed': 'true', 'omnitron.project': 'example', 'omnitron.stack': 'preview', 'omnitron.service': 'db' };
  const spec: ResolvedContainer = selected ?? {
    name: 'example-preview-db', labels, image: 'fixture:1', restart: 'no', environment: {}, ports: [],
    volumes: [{ source: 'example-preview-database', target: '/data' }],
    ...internalNetworkSpec({ internal: true, name: 'group' }, labels),
  };
  const { source, target, readonly } = spec.volumes[0]!;
  const owner = validateInternalNetwork(spec)!;
  const members: Record<string, { Name: string; EndpointID: string }> = {};
  const image = { id: 'sha256:' + '3'.repeat(64), cmd: ['/bin/fixture'], entrypoint: null, user: '', cwd: '' };
  const bridge = { name: owner.name, id: network, scope: 'local', driver: 'bridge', internal: true, labels: owner.labels, options: {}, members };
  const path = join(root, 'volumes', source, '_data');
  const volume = { name: source, path, driver: 'local', scope: 'local', options: false, labels: {} as Record<string, string>,
    created: '2027-01-01T00:00:00Z' };
  const container = {
    Id: id, Name: '/' + spec.name, Image: image.id, Path: image.cmd[0], Args: [], ExecIDs: null,
    Config: { Image: spec.image, Labels: {} as Record<string, string>, Cmd: image.cmd, Entrypoint: null, User: '', WorkingDir: '',
      ...(spec.healthCheck && { Healthcheck: { Test: [...spec.healthCheck.test] } }) },
    HostConfig: { NetworkMode: network, Privileged: false, PublishAllPorts: false, CapAdd: null, Devices: [], DeviceRequests: null,
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
      ExtraHosts: [], VolumesFrom: null, PidMode: '', UTSMode: '', IpcMode: 'private', UsernsMode: '', SecurityOpt: null },
    State: { StartedAt: '2027-01-01T00:01:00Z', Status: 'created', ...(spec.healthCheck && { Health: { Status: 'healthy' } }) },
    Mounts: [{ Type: 'volume', Source: path, Destination: target, Name: source, RW: !readonly }],
    NetworkSettings: { Networks: { [owner.name]: { NetworkID: network, EndpointID: 'c'.repeat(64) } } },
  };
  const state = {
    exists: false, allocated: false, extraUser: false, security: ['name=rootless'],
    onVolume: async () => {}, onContainer: async () => {},
  };
  const commands: string[][] = [];
  const start = () => {
    container.State.Status = 'running';
    members[container.Id] = { Name: spec.name, EndpointID: 'c'.repeat(64) };
  };
  const stop = () => {
    container.State.Status = 'exited';
    delete members[container.Id];
  };
  const readLabels = (args: string[]) => Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1]!.split('=')] : []));
  const run = async (args: string[]) => {
    commands.push(args);
    if (args[0] === 'info') return JSON.stringify(args[2]!.includes('DockerRootDir') ? { root, security: state.security } : state.security);
    if (args[0] === 'network' && args[1] === 'inspect') return JSON.stringify(bridge);
    if (args[0] === 'image' && args[1] === 'inspect') return JSON.stringify(image);
    if (args[0] === 'volume') {
      if (args[1] === 'ls') return state.allocated ? source + '\n' : '';
      if (args[1] === 'create') {
        await mkdir(path, { recursive: true, mode: 0o755 });
        volume.labels = readLabels(args);
        state.allocated = true;
        await state.onVolume();
        return source;
      }
      if (args[1] === 'inspect' && state.allocated) return JSON.stringify(volume);
    }
    if (args[0] === 'container') {
      if (args[1] === 'ls') return [state.exists && container.Id, state.extraUser && 'd'.repeat(64)].filter(Boolean).join('\n');
      if (args[1] === 'create') {
        state.exists = true;
        if (container.Config.Labels['omnitron.creation']) container.Id = 'e'.repeat(64);
        container.Config.Labels = readLabels(args);
        container.State.Status = 'created';
        await state.onContainer();
        return container.Id;
      }
      if (args[1] === 'inspect') return JSON.stringify([container]);
      if (args[1] === 'start') { start(); return container.Id; }
    }
    throw new Error('Unexpected fixture operation');
  };
  docker.execute.mockImplementation(async ({ args }: { args: string[] }) => ({ stdout: await run(args) }));
  docker.inspect.mockImplementation(async () => structuredClone(container));
  docker.list.mockImplementation(async () => state.exists ? [spec.name] : []);
  docker.start.mockImplementation(start);
  docker.remove.mockImplementation(() => { stop(); state.exists = false; });
  const provision = async () => {
    const service = new InfrastructureService(createNullLogger(), { config: {}, normalizedServices: {}, containers: [spec] });
    try { return await service.provision(); } finally { service.dispose(); }
  };
  const effects = () => commands.filter(args => ['create', 'start'].includes(args[1]!)).map(args => args.slice(0, 2).join(' '));
  return { spec, volume, container, state, commands, path, run, stop, provision, effects, image };
}

describe('dedicated storage for an internal Docker group', () => {
  it('checks an empty volume before first start, then keeps written data on reboot and an approved recreation', async () => {
    const { spec, container, commands, effects, path, stop, provision } = fixture();
    const first = await provision();
    expect(first.ready, JSON.stringify(first.services)).toBe(true);
    expect(effects()).toEqual(['volume create', 'container create', 'container start']);
    expect(commands.find(a => a[0] === 'container' && a[1] === 'create')).toContain('type=volume,src=' + source + ',dst=/data,volume-nocopy');
    expect(commands.find(a => a[0] === 'container' && a[1] === 'ls')).toEqual(expect.arrayContaining(['--all', '--no-trunc', 'volume=' + source]));
    const receipt = container.Config.Labels['omnitron.internal-volumes'];
    expect(receipt).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(path, 'data'), 'retained');
    stop();
    expect((await provision()).ready).toBe(true);
    expect(docker.start).toHaveBeenCalledWith(id);
    expect((await inspectInternalGroup([spec])).containers[0]?.volumes).toEqual([{ name: source, target, readonly: false }]);
    spec.environment = { MODE: 'next' };
    expect((await provision()).ready).toBe(true);
    expect(docker.remove).toHaveBeenCalledTimes(1);
    expect(effects()).toEqual(['volume create', 'container create', 'container start', 'container create', 'container start']);
    expect(container.Id).not.toBe(id);
    expect(container.Config.Labels['omnitron.internal-volumes']).toBe(receipt);
  });

  it('rejects a pre-existing name anywhere in the declaration without allocating a partial set', async () => {
    const { spec, effects, state } = fixture();
    state.allocated = true;
    spec.volumes.unshift({ source: 'another', target: '/another' });
    await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow(/already allocated/);
    expect(effects()).toEqual([]);
  });

  it('does not acquire an empty orphaned data directory absent from the Docker inventory', async () => {
    const { spec, effects, path } = fixture();
    await mkdir(path, { recursive: true });
    await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow(/already allocated/);
    expect(effects()).toEqual([]);
  });

  it('revalidates the receipt between removal of a predecessor and attachment to a new container', async () => {
    const { spec, effects, path, provision, stop, state } = fixture();
    expect((await provision()).ready).toBe(true);
    spec.environment = { MODE: 'next' };
    docker.remove.mockImplementationOnce(async () => {
      stop();
      state.exists = false;
      await rename(path, path + '-original');
      await mkdir(path);
    });
    expect((await provision()).ready).toBe(false);
    expect(docker.remove).toHaveBeenCalledTimes(1);
    expect(effects()).toEqual(['volume create', 'container create', 'container start']);
  });

  it.each(['race', 'content', 'driver', 'options', 'link', 'path', 'scope'])('refuses %s before attaching a new volume', async kind => {
    const { spec, state, path, volume, effects } = fixture();
    state.onVolume = async () => {
      if (kind === 'race') volume.labels['omnitron.volume-creation'] = '00000000-0000-4000-8000-000000000000';
      if (kind === 'content') await writeFile(join(path, '.file'), 'foreign');
      if (kind === 'driver') volume.driver = 'remote';
      if (kind === 'options') volume.options = true;
      if (kind === 'link') { await rename(path, path + '-other'); await symlink(path + '-other', path); }
      if (kind === 'path') volume.path += '-different';
      if (kind === 'scope') volume.scope = 'global';
    };
    await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow(/volume/);
    expect(effects()).toEqual(['volume create']);
  });

  it.each(['content', 'shared', 'mount', 'replacement'])('rechecks %s after Docker create and before start', async kind => {
    const { spec, state, path, container, effects, provision } = fixture();
    state.onContainer = async () => {
      if (kind === 'content') await writeFile(join(path, '.file'), 'unexpected');
      if (kind === 'shared') state.extraUser = true;
      if (kind === 'mount') container.Mounts[0]!.Type = 'bind';
      if (kind === 'replacement') { await rename(path, path + '-old'); await mkdir(path); }
    };
    await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow();
    expect((await provision()).ready).toBe(false);
    expect(docker.start).not.toHaveBeenCalled();
    expect(effects()).toEqual(['volume create', 'container create']);
  });

  it.each(['receipt', 'owner', 'nonce', 'path', 'other-user', 'recreated', 'missing'])('rejects %s on observation and a later start', async kind => {
    const { spec, state, path, volume, container, stop, provision, effects } = fixture();
    await createContainer(spec, { pull: 'never' });
    if (kind === 'receipt') delete container.Config.Labels['omnitron.internal-volumes'];
    if (kind === 'owner') volume.labels['omnitron.volume-owner'] = '0'.repeat(64);
    if (kind === 'nonce') volume.labels['omnitron.volume-creation'] = '00000000-0000-4000-8000-000000000000';
    if (kind === 'path') container.Mounts[0]!.Source += '-different';
    if (kind === 'other-user') state.extraUser = true;
    if (kind === 'recreated') { await rename(path, path + '-old'); await mkdir(path); }
    if (kind === 'missing') state.allocated = false;
    await expect(inspectInternalGroup([spec])).rejects.toThrow(/volume/i);
    stop();
    expect((await provision()).ready).toBe(false);
    expect(docker.start).not.toHaveBeenCalled();
    expect(docker.remove).not.toHaveBeenCalled();
    expect(effects()).toEqual(['volume create', 'container create', 'container start']);
  });

  it('does not remove the running predecessor on a changed mount assignment', async () => {
    const { spec, provision } = fixture();
    expect((await provision()).ready).toBe(true);
    spec.volumes[0]!.readonly = true;
    expect((await provision()).ready).toBe(false);
    expect(docker.remove).not.toHaveBeenCalled();
  });

  it('rejects a native auto-restart policy change before resuming the same stopped ID', async () => {
    const { container, stop, provision } = fixture();
    expect((await provision()).ready).toBe(true);
    stop();
    container.HostConfig.RestartPolicy.Name = 'unless-stopped';
    expect((await provision()).ready).toBe(false);
    expect(docker.start).not.toHaveBeenCalled();
    expect(docker.remove).not.toHaveBeenCalled();
  });

  it('requires a verified local root and a successful absence check, without exposing Docker output', async () => {
    const { spec, state, run, effects } = fixture();
    state.security = [];
    await expect(prepareInternalVolumes(spec, undefined, run)).rejects.toThrow(/rootless/);
    state.security = ['name=rootless'];
    await expect(prepareInternalVolumes(spec, undefined, args => {
      if (args[0] === 'volume') throw Error('private diagnostic');
      return run(args);
    })).rejects.toThrow(/^Could not verify internal volume allocation$/);
    expect(effects()).toEqual([]);
  });
});

function requirement(): IServiceRequirement {
  return {
    type: 'daemon', ports: {}, env: {},
    docker: { image: 'fixture:1', network: { internal: true, name: 'group' }, volumes: {
      'probe-netrc': { source: 'probe-netrc', target: '/run/probe', readonly: true },
    } },
    healthCheck: { type: 'jsonrpc', target: 'ready', timeout: '5s', jsonrpc: {
      port: '9100', method: 'ready', boundedProbe: true, requireResult: true, resultProfile: 'strict-v1',
      probeNetrcAuth: 'digest', probeNetrcFile: '/run/probe/health.netrc',
    } },
  };
}
const resolve = (input = requirement()) => withInfrastructureScope('example', 'preview', () =>
  resolveServiceRequirement('db', input)!);
const sync = (name: string, password = 'private-fixture') =>
  syncProbeNetrc(root, name, async () => JSON.stringify({ user: 'fixture-user', password }));

describe('owner-provisioned internal probe account', () => {
  it.each(['basic', 'digest'] as const)('provisions one %s account on a verified read-only volume and confirms it on every launch', async auth => {
    const input = requirement();
    input.healthCheck!.jsonrpc!.probeNetrcAuth = auth;
    const { spec, path, commands, container, state, provision, stop } = fixture(resolve(input));
    const folder = await sync(spec.name);
    const file = join(path, 'health.netrc');
    let emptyBeforeVerification = false;
    state.onContainer = async () => { emptyBeforeVerification = (await stat(file)).size === 0; };
    expect((await provision()).ready).toBe(true);
    expect(emptyBeforeVerification).toBe(true);
    expect(await readdir(path)).toEqual(['health.netrc']);
    expect((await stat(path)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readFile(file)).equals(await readFile(join(folder, 'health.netrc')))).toBe(true);
    const create = commands.find(a => a[0] === 'container' && a[1] === 'create')!;
    expect(create).toContain('type=volume,src=' + spec.name + '-probe-netrc,dst=/run/probe,volume-nocopy,readonly');
    expect(create[create.indexOf('--health-cmd') + 1]).toContain('--' + auth);
    const observed = await inspectInternalGroup([spec]);
    expect(JSON.stringify([commands, spec, container, observed, pinInternalGroup([spec])])).not.toMatch(/fixture-user|private-fixture/);
    stop();
    expect((await provision()).ready).toBe(true);
    expect(docker.start).toHaveBeenCalledWith(id);
  });

  it.each(['shared', 'writable', 'overlap', 'alias', 'inline', 'override', 'weak', 'file', 'source'])(
    'rejects %s outside the dedicated strict probe contract', kind => {
      const input = requirement();
      const mounts = input.docker!.volumes!;
      const check = input.healthCheck!.jsonrpc!;
      if (kind === 'shared') Object.assign(mounts['probe-netrc']!, { source: 'shared:probe-netrc' });
      if (kind === 'writable') Object.assign(mounts['probe-netrc']!, { readonly: false });
      if (kind === 'overlap') mounts['extra'] = '/run';
      if (kind === 'alias') mounts['extra'] = '/run/probe/other';
      if (kind === 'inline') check.auth = { type: 'digest', user: 'fixture-user', password: 'private-fixture' };
      if (kind === 'override') input.docker!.healthCheck = { test: ['CMD-SHELL', 'true'] };
      if (kind === 'weak') delete check.resultProfile;
      if (kind === 'file') check.probeNetrcFile = '/other/health.netrc';
      if (kind === 'source') Object.assign(mounts['probe-netrc']!, { source: 'arbitrary' });
      expect(() => resolve(input)).toThrow(/probe/i);
      expect(docker.execute).not.toHaveBeenCalled();
    });

  it.each(['other-service', 'pending', 'permissions', 'folder', 'extra', 'malformed', 'hardlink', 'symlink'])(
    'rejects a source with %s before allocating anything', async kind => {
      const { spec, effects } = fixture(resolve());
      const folder = await sync(kind === 'other-service' ? 'example-preview-other' : spec.name);
      const file = join(folder, 'health.netrc');
      if (kind === 'pending') await mkdir(join(root, 'probe-netrc', '.' + spec.name + '.pending'));
      if (kind === 'permissions') await chmod(file, 0o644);
      if (kind === 'folder') await chmod(folder, 0o755);
      if (kind === 'extra') await writeFile(join(folder, 'other'), 'sample');
      if (kind === 'malformed') await writeFile(file, '# Omnitron health probe v1\nprivate-fixture\n');
      if (kind === 'hardlink') await link(file, join(root, 'other'));
      if (kind === 'symlink') { await rename(file, join(root, 'other')); await symlink(join(root, 'other'), file); }
      await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow(/^Could not verify internal volume allocation$/);
      expect(effects()).toEqual([]);
    });

  it.each(['uid', 'command', 'mount', 'receipt', 'rotation'])('withholds the account and start after %s drift during allocation', async kind => {
    const { spec, container, image, state, effects, path } = fixture(resolve());
    await sync(spec.name);
    state.onContainer = async () => {
      if (kind === 'uid') container.Config.User = image.user = '123';
      if (kind === 'command') container.Config.Healthcheck!.Test[1] = 'true';
      if (kind === 'mount') container.Mounts[0]!.RW = true;
      if (kind === 'receipt') container.Config.Labels['omnitron.internal-volumes'] = 'f'.repeat(64);
      if (kind === 'rotation') await sync(spec.name, 'next-fixture');
    };
    await expect(createContainer(spec, { pull: 'never' })).rejects.toThrow();
    expect(effects()).toEqual(['volume create', 'container create']);
    expect((await stat(join(path, 'health.netrc'))).size).toBe(0);
  });

  it.each(['content', 'permissions', 'folder', 'extra', 'replaced', 'rotation', 'hardlink'])(
    'rejects %s after start without rewriting data on observation or resuming the service', async kind => {
      const { spec, stop, provision, path } = fixture(resolve());
      await sync(spec.name);
      await createContainer(spec, { pull: 'never' });
      const file = join(path, 'health.netrc');
      if (kind === 'content') await writeFile(file, 'changed');
      if (kind === 'permissions') await chmod(file, 0o640);
      if (kind === 'folder') await chmod(path, 0o750);
      if (kind === 'extra') await writeFile(join(path, '.extra'), 'extra');
      if (kind === 'replaced') {
        await rename(file, join(root, 'previous'));
        await writeFile(file, await readFile(join(root, 'previous')), { mode: 0o600 });
      }
      if (kind === 'rotation') await sync(spec.name, 'next-fixture');
      if (kind === 'hardlink') await link(file, join(root, 'other'));
      const before = await stat(file);
      await expect(inspectInternalGroup([spec])).rejects.toThrow(/^Could not verify internal volume allocation$/);
      stop();
      expect((await provision()).ready).toBe(false);
      expect(docker.start).not.toHaveBeenCalled();
      expect((await stat(file)).ctimeMs).toBe(before.ctimeMs);
    });
});
