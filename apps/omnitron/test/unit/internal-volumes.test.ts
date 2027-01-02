import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({
  execute: vi.fn(), inspect: vi.fn(), start: vi.fn(), remove: vi.fn(), list: vi.fn(),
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
import { createContainer, inspectInternalGroup } from '../../src/infrastructure/container-runtime.js';
import { InfrastructureService } from '../../src/infrastructure/infrastructure.service.js';
import { internalNetworkSpec, validateInternalNetwork } from '../../src/infrastructure/internal-network.js';
import { prepareInternalVolumes } from '../../src/infrastructure/internal-volumes.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';

const source = 'example-preview-database', target = '/data', id = 'a'.repeat(64), network = 'b'.repeat(64);
let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(await realpath(tmpdir()), 'internal-volumes-'));
});
afterEach(async () => { await rm(root, { recursive: true }); });

function fixture() {
  const labels = { 'omnitron.managed': 'true', 'omnitron.project': 'example', 'omnitron.stack': 'preview', 'omnitron.service': 'db' };
  const spec: ResolvedContainer = {
    name: 'example-preview-db', labels, image: 'fixture:1', restart: 'no', environment: {}, ports: [], volumes: [{ source, target }],
    ...internalNetworkSpec({ internal: true, name: 'group' }, labels),
  };
  const owner = validateInternalNetwork(spec)!;
  const members: Record<string, { Name: string; EndpointID: string }> = {};
  const image = { id: 'sha256:' + '3'.repeat(64), cmd: ['/bin/fixture'], entrypoint: null, user: '', cwd: '' };
  const bridge = { name: owner.name, id: network, scope: 'local', driver: 'bridge', internal: true, labels: owner.labels, options: {}, members };
  const path = join(root, 'volumes', source, '_data');
  const volume = { name: source, path, driver: 'local', scope: 'local', options: false, labels: {} as Record<string, string>,
    created: '2027-01-01T00:00:00Z' };
  const container = {
    Id: id, Name: '/' + spec.name, Image: image.id, Path: image.cmd[0], Args: [], ExecIDs: null,
    Config: { Image: spec.image, Labels: {} as Record<string, string>, Cmd: image.cmd, Entrypoint: null, User: '', WorkingDir: '' },
    HostConfig: { NetworkMode: network, Privileged: false, PublishAllPorts: false, CapAdd: null, Devices: [], DeviceRequests: null,
      ExtraHosts: [], VolumesFrom: null, PidMode: '', UTSMode: '', IpcMode: 'private', UsernsMode: '', SecurityOpt: null },
    State: { StartedAt: '2027-01-01T00:01:00Z', Status: 'created' },
    Mounts: [{ Type: 'volume', Source: path, Destination: target, Name: source, RW: true }],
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
        await mkdir(path, { recursive: true });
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
  return { spec, volume, container, state, commands, path, run, stop, provision, effects };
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
