import { createServer } from 'node:net';
import { once } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ execute: vi.fn(), inspect: vi.fn(), probe: vi.fn(), dispose: vi.fn() }));
const volumes = vi.hoisted(() => ({ prepareInternalVolumes: vi.fn(), verifyInternalVolumes: vi.fn() }));
vi.mock('../../src/infrastructure/internal-volumes.js', () => volumes);
vi.mock('@xec-sh/core', () => ({
  DockerAdapter: class { async containerExists() { return true; } inspectContainer = docker.inspect; },
  ExecutionEngine: class { execute = docker.execute; dispose = docker.dispose; },
}));
vi.mock('../../src/infrastructure/internal-network.js', async original => ({
  ...await original<object>(), probeInternalPort: docker.probe,
}));
import { containerSpecHash, createContainer, getContainerState, inspectInternalGroup, inspectPinnedInternalGroup,
  pinInternalGroup, planContainerAction, verifyInternalLaunch } from '../../src/infrastructure/container-runtime.js';
import { assertOrdinaryNetwork, internalNetworkSpec, readInternalBridge, validateInternalNetwork } from '../../src/infrastructure/internal-network.js';
import { resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { inspectExistingInfrastructure } from '../../src/infrastructure/existing-containers.js';
import type { IDockerNetworkConfig } from '../../src/infrastructure/types.js';

const network = 'b'.repeat(64), id = 'a'.repeat(64), second = 'd'.repeat(64), imageId = 'sha256:' + '3'.repeat(64);
const started = '2027-01-01T00:00:00Z';
const isolated = { name: 'simulation', internal: true } as const;
function spec(name = 'client', group: string | IDockerNetworkConfig | undefined = isolated, project = 'example') {
  return withInfrastructureScope(project, 'preview', () => resolveServiceRequirement(name, {
    type: 'daemon', ports: { rpc: 9100 }, env: {}, docker: {
      image: 'fixture:1', environment: { VALUE: 'private-input' }, network: group, portMappings: { rpc: name === 'client' ? 19100 : 19101 },
    },
  })!);
}
function fixture(expected = [spec()]) {
  const image = { id: imageId, cmd: ['/bin/fixture'], entrypoint: null as string[] | null, user: '', cwd: '' };
  const owner = validateInternalNetwork(expected[0]!)!;
  const ids = [id, second];
  const members: Record<string, { Name: string; EndpointID: string }> = {};
  const bridge = { name: owner.name, id: network, internal: true, driver: 'bridge', scope: 'local', labels: { ...owner.labels },
    options: {} as Record<string, string>, members };
  const entries = expected.map((config, i) => {
    const Id = ids[i]!;
    members[Id] = { Name: config.name, EndpointID: '2'.repeat(64) };
    const ports = { '9100/tcp': [{ HostPort: String(config.ports[0]!.host), HostIp: '127.0.0.1' }] };
    const labels: Record<string, string> = { ...config.labels, ...owner.labels, 'omnitron.network-id': network,
      'omnitron.spec-hash': containerSpecHash(config), 'omnitron.spec-hash-schema': '2' };
    const Entrypoint = config.entrypoint ? config.entrypoint.slice(0, 1) : null;
    const Cmd = config.entrypoint || config.command?.length ? [...(config.entrypoint?.slice(1) ?? []), ...(config.command ?? [])] : [...image.cmd];
    const [Path, ...Args] = [...(Entrypoint ?? []), ...Cmd];
    return { Id, Name: '/' + config.name, Image: imageId, Path, Args, ExecIDs: null,
      Config: { Image: config.image, Labels: labels, Env: ['VALUE=private-input'], Cmd, Entrypoint, User: '', WorkingDir: '' },
      HostConfig: { NetworkMode: network, PortBindings: structuredClone(ports), Privileged: false, PublishAllPorts: false,
        RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
        CapAdd: null, Devices: [], DeviceRequests: null, ExtraHosts: [], VolumesFrom: [], SecurityOpt: null,
        PidMode: '', UTSMode: '', IpcMode: 'private', UsernsMode: '' }, State: { Status: 'running', StartedAt: started, Running: true },
      NetworkSettings: { Networks: { [owner.name]: { NetworkID: network, EndpointID: '2'.repeat(64) } }, Ports: ports },
      Mounts: config.volumes.map(v => ({ Source: '/private-source', Type: 'volume', Name: v.source, Destination: v.target, RW: !v.readonly })) };
  });
  const commands: string[][] = [];
  const runtime = { security: ['name=rootless'], missing: false, created: network };
  docker.inspect.mockImplementation(async () => entries[0]);
  docker.execute.mockImplementation(async ({ command, args }: { command: string; args: string[] }) => {
    expect(command).toBe('docker');
    commands.push(args);
    const answer = (value: unknown) => ({ stdout: JSON.stringify(value) });
    if (args[0] === 'info') return answer(runtime.security);
    if (args[0] === 'image' && args[1] === 'inspect') return answer(image);
    if (args[0] === 'network') {
      if (args[1] === 'create') {
        runtime.missing = false;
        return { stdout: runtime.created };
      }
      if (runtime.missing) throw Object.assign(Error('missing'), { code: 'COMMAND_FAILED', stderr: 'Error: No such network: ' + owner.name });
      return answer(bridge);
    }
    const current = entries[0]!;
    if (args[1] === 'create') {
      current.Config.Labels = Object.fromEntries(args.flatMap((s, i) => s === '--label' ? [args[i + 1]!.split('=')] : []));
      current.State.Status = 'created';
      return { stdout: id };
    }
    if (args[1] === 'start') {
      current.State.Status = 'running';
      members[id] = { Name: expected[0]!.name, EndpointID: '2'.repeat(64) };
      return { stdout: id };
    }
    if (args[1] === 'inspect') return answer(entries.filter(item => item.Id === args.at(-1) || item.Name === '/' + args.at(-1)));
    throw Error('Unexpected Docker request');
  });
  return { bridge, entries, entry: entries[0]!, commands, runtime, image };
}

beforeEach(() => {
  vi.resetAllMocks();
  docker.probe.mockResolvedValue(undefined);
  volumes.prepareInternalVolumes.mockResolvedValue({});
  volumes.verifyInternalVolumes.mockResolvedValue(undefined);
});

describe('explicit rootless service groups', () => {
  it('confirms the published IPv4 loopback listener without issuing an RPC or sending credentials', async () => {
    const runtime = await vi.importActual<typeof import('../../src/infrastructure/internal-network.js')>(
      '../../src/infrastructure/internal-network.js');
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('No fixture listener');
      const bytes: number[] = [];
      const received = new Promise<void>(resolve => server.once('connection', socket => {
        socket.on('data', chunk => bytes.push(chunk.length));
        socket.on('end', resolve);
      }));
      const desired = spec();
      desired.ports[0]!.host = address.port;
      fixture([desired]);
      docker.probe.mockImplementation(runtime.probeInternalPort);
      const result = await inspectInternalGroup([desired]);
      await received;
      expect(result.containers[0]?.ports[0]?.host).toBe(address.port);
      expect(bytes).toHaveLength(0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps ordinary services on their original bridge and isolates groups by the complete stack identity', () => {
    const a = spec(), b = spec('peer'), other = spec('client', isolated, 'other');
    expect(a.network).toBe(b.network);
    expect(a.internalNetwork).toBe('simulation');
    expect(other.network).not.toBe(a.network);
    expect(spec('other', 'ordinary').network).toBe('ordinary');
    expect(spec('other', { name: 'legacy' }).network).toBe('example-preview_default');
    expect(() => spec('unmarked', a.network)).toThrow(/reserved/);
    expect(() => assertOrdinaryNetwork(network.slice(0, 12), JSON.stringify([{ Name: a.network }]))).toThrow(/internal/);
    expect(() => assertOrdinaryNetwork(network, JSON.stringify([{ Name: 'ordinary' }]))).not.toThrow();
    expect(() => internalNetworkSpec(isolated, {})).toThrow(/managed/);
    expect(() => spec('peer', { ...isolated, driver: 'host' })).toThrow(/bridge/);
    expect(() => spec('peer', { ...isolated, gateway: '127.0.0.1' })).toThrow(/bridge/);
    expect(containerSpecHash(a)).not.toBe(containerSpecHash(spec('client', 'ordinary')));
  });

  it('keeps restart authority with the provisioner only on the selected internal network', () => {
    const resolve = (restart?: string, internal = true) => withInfrastructureScope('example', 'preview', () =>
      resolveServiceRequirement('db', { ports: {}, env: {}, docker: { image: 'fixture:1', ...(restart !== undefined && { restart }) } },
        internal ? { docker: { network: isolated } } : undefined)!);
    expect(resolve().restart).toBe('no');
    expect(resolve('no').restart).toBe('no');
    expect(resolve(undefined, false).restart).toBe('unless-stopped');
    expect(resolve('always', false).restart).toBe('always');
    for (const restart of ['unless-stopped', 'always', 'on-failure:2', '']) expect(() => resolve(restart)).toThrow(/restart/);
    expect(() => pinInternalGroup([{ ...resolve(), restart: 'always' }])).toThrow(/restart/);
    expect(docker.execute).not.toHaveBeenCalled();
  });

  it.each(['public', 'bind', 'host', 'unscoped', 'name', 'image'])('rejects an invalid %s before Docker effects', async change => {
    const config = spec();
    if (change === 'public') config.ports[0]!.bindHost = '0.0.0.0';
    if (change === 'bind') config.volumes = [{ source: '/host', target: '/service' }];
    if (change === 'host') config.extraHosts = ['alias:host-gateway'];
    if (change === 'unscoped') delete config.labels['omnitron.stack'];
    if (change === 'name') config.network = 'bridge';
    if (change === 'image') config.image = '--network=host';
    await expect(createContainer(config, { pull: 'never' })).rejects.toThrow();
    expect(docker.execute).not.toHaveBeenCalled();
  });

  it('creates a labeled internal bridge only on exact absence, pins its ID and checks the Created and Running attachments', async () => {
    const desired = spec(), { runtime, commands, bridge } = fixture([desired]);
    runtime.missing = true;
    delete bridge.members[id];
    await expect(createContainer(desired, { fullId: true, pull: 'never' })).resolves.toBe(id);
    const creations = commands.filter(args => args[1] === 'create');
    expect(creations).toHaveLength(2);
    expect(creations[0]).toEqual(['network', 'create', '--internal', '--driver', 'bridge',
      ...Object.entries(bridge.labels).flatMap(([k, v]) => ['--label', k + '=' + v]), '--', desired.network]);
    expect(creations[1]![creations[1]!.indexOf('--network') + 1]).toBe(network);
    expect(creations[1]).toContain('--restart=no');
    expect(commands.filter(args => args[0] === 'container' && args[1] === 'inspect')
      .every(args => args.some(arg => arg.includes('RestartPolicy')))).toBe(true);
    expect(creations[1]).toContain('127.0.0.1:19100:9100');
    expect(commands.filter(args => args[0] === 'container').map(args => args[1])).toEqual(['create', 'inspect', 'start', 'inspect']);
    const actual = await getContainerState(desired.name);
    expect(planContainerAction(desired, actual).type).toBe('noop');
    expect(() => planContainerAction(desired, { ...actual!, internalNetwork: { id: network, group: 'other' } })).toThrow(/internal/);
    expect(docker.dispose).toHaveBeenCalledTimes(commands.length);
  });

  it('never treats transport failure as native absence or adopts a replacement ID', async () => {
    const run = vi.fn().mockResolvedValueOnce('["name=rootless"]').mockRejectedValueOnce(
      Object.assign(Error('unreachable'), { code: 'TIMEOUT_ERROR', stderr: 'No such network: ' + spec().network }));
    await expect(readInternalBridge(run, validateInternalNetwork(spec())!, true)).rejects.toThrow(/unreachable/);
    expect(run).toHaveBeenCalledTimes(2);
    const { runtime } = fixture();
    runtime.missing = true;
    runtime.created = second;
    await expect(createContainer(spec(), { pull: 'never' })).rejects.toThrow(/changed/);
  });

  it.each(['rootful', 'public', 'foreign', 'overlay', 'option', 'member', 'endpoint', 'staged'])(
    'refuses a %s network before allocating an additional container', async change => {
      const { entry, bridge, commands, runtime } = fixture();
      if (change === 'rootful') runtime.security = ['name=seccomp'];
      if (change === 'public') bridge.internal = false;
      if (change === 'foreign') bridge.labels['omnitron.stack'] = 'other';
      if (change === 'overlay') bridge.driver = 'overlay';
      if (change === 'option') bridge.options['com.docker.network.bridge.gateway_mode_ipv4'] = 'routed';
      if (change === 'member') delete entry.Config.Labels['omnitron.network-group'];
      if (change === 'endpoint') entry.NetworkSettings.Networks[bridge.name]!.EndpointID = second;
      if (change === 'staged') entry.State.Status = 'created';
      await expect(createContainer(spec('peer'), { pull: 'never' })).rejects.toThrow();
      expect(commands.some(args => args.includes('create') || args.includes('start'))).toBe(false);
    });

  it('checks the exact native group around TCP probes and reports only public identities', async () => {
    const desired = [spec(), spec('peer')];
    desired[0]!.volumes = [{ source: 'named-volume', target: '/sandbox', readonly: true }];
    fixture(desired);
    const result = await inspectInternalGroup(desired);
    expect(result).toEqual({ group: isolated.name, networkId: network, containers: desired.map((c, i) => ({
      id: [id, second][i], name: c.name, status: 'running', imageId, startedAt: started,
      ports: c.ports, volumes: i ? [] : [{ name: 'named-volume', target: '/sandbox', readonly: true }],
    })) });
    expect(docker.probe.mock.calls).toEqual([[19100], [19101]]);
    expect(JSON.stringify(result)).not.toMatch(/private|Labels|environment|Source|omnitron/);
  });

  it('projects only approved pin fields, rejecting legacy, missing and stale specification receipts', async () => {
    const config = spec();
    config.labels['unrelated'] = 'private-label';
    config.command = ['private-command'];
    config.healthCheck = { test: ['CMD', 'private-health'] };
    config.volumes = [{ source: 'named', target: '/vol' }];
    Object.assign(config.volumes[0]!, { ignored: 'private-mount' });
    config.resources = Object.assign({ cpus: 0 }, { ignored: 'private-resource' });
    const { entry } = fixture([config]);
    Object.assign(entry.HostConfig, { Memory: 0, MemoryReservation: 0, NanoCpus: 0, ShmSize: 0, CpuPeriod: 0, CpuQuota: 0 });
    const pins = pinInternalGroup([config]);
    expect(JSON.stringify(pins)).not.toMatch(/private|command|environment|health|unrelated|ignored/);
    expect(pins[0]!.hash).toBe(containerSpecHash(config));
    config.ports[0]!.host++;
    await expect(inspectPinnedInternalGroup(pins)).resolves.toMatchObject({ networkId: network });
    entry.Config.Labels['omnitron.spec-hash-schema'] = '1';
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/specification/);
    delete entry.Config.Labels['omnitron.spec-hash-schema'];
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/specification/);
    entry.Config.Labels['omnitron.spec-hash-schema'] = '2';
    entry.Config.Labels['omnitron.spec-hash'] = 'f'.repeat(16);
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/specification/);
    expect(() => pinInternalGroup([spec(), spec('peer', { ...isolated, name: 'other' })])).toThrow(/group/);
    expect(() => pinInternalGroup([spec(), spec()])).toThrow(/group/);
  });

  it.each(['extra container', 'missing container', 'extra network', 'wrong network', 'bad image', 'port', 'config',
    'unpublished', 'binding', 'unreachable', 'race', 'mount', 'restart'])('fails closed on %s', async change => {
    const { entry, bridge } = fixture();
    if (change === 'extra container') bridge.members[second] = { Name: 'guest', EndpointID: id };
    if (change === 'missing container') delete bridge.members[id];
    if (change === 'extra network') entry.NetworkSettings.Networks['bridge'] = { NetworkID: second, EndpointID: second };
    if (change === 'wrong network') entry.NetworkSettings.Networks[bridge.name]!.NetworkID = second;
    if (change === 'bad image') entry.Image = 'fixture:latest';
    if (change === 'port') entry.NetworkSettings.Ports['9100/tcp'][0]!.HostIp = '0.0.0.0';
    if (change === 'config') entry.HostConfig.PortBindings['9100/tcp'][0]!.HostIp = '0.0.0.0';
    if (change === 'unpublished') entry.NetworkSettings.Ports['9100/tcp'] = [];
    if (change === 'binding') entry.HostConfig.NetworkMode = 'host';
    if (change === 'unreachable') docker.probe.mockRejectedValueOnce(Error('unavailable'));
    if (change === 'race') docker.probe.mockImplementationOnce(() => { bridge.id = second; });
    if (change === 'restart') docker.probe.mockImplementationOnce(() => { entry.State.StartedAt = '2027-01-01T00:01:00Z'; });
    if (change === 'mount') entry.Mounts.push({ Type: 'bind', Source: '/private', Name: '', Destination: '/other', RW: true });
    await expect(inspectInternalGroup([spec()])).rejects.toThrow();
  });

  it('does not issue preservation evidence for a container on a changed bridge', async () => {
    const desired = spec(), { entry, bridge } = fixture();
    bridge.internal = false;
    Object.assign(entry.HostConfig, { RestartPolicy: { Name: desired.restart, MaximumRetryCount: 0 }, Memory: 0,
      MemoryReservation: 0, NanoCpus: 0, CpuPeriod: 0, CpuQuota: 0 });
    const review = () => inspectExistingInfrastructure([desired], {
      inventory: async () => ({ containers: [{ id, name: desired.name }] }),
      inspect: async () => [entry], image: async () => ({ Id: imageId, Config: { Cmd: ['/bin/fixture'] } }),
    });
    const result = await review();
    expect(result.review.digest).toBeNull();
    expect(result.state.ready).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private-input');
    expect(result.review.checks.at(-1)?.message).toMatch(/internal network verification/);
    bridge.internal = true;
    expect((await review()).state.ready).toBe(true);
  });
});

describe('native internal process proof', () => {
  it.each([undefined, { Name: 'always', MaximumRetryCount: 0 }, { Name: 'no', MaximumRetryCount: 1 },
    { Name: 'unless-stopped', MaximumRetryCount: 0 }, { Name: 'no' }])(
    'rejects an unconfirmed native restart policy %j on launch and observation despite an unchanged receipt', async policy => {
      const desired = spec();
      const { entry, commands, bridge } = fixture([desired]);
      Object.assign(entry.HostConfig, { RestartPolicy: policy });
      const pins = pinInternalGroup([desired]);
      await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/process/);
      expect(docker.probe).not.toHaveBeenCalled();
      delete bridge.members[id];
      await expect(createContainer(desired, { pull: 'never' })).rejects.toThrow(/process/);
      expect(commands.some(args => args[1] === 'start')).toBe(false);
    });

  it('refuses a change of restart policy during a loopback probe', async () => {
    const { entry } = fixture();
    docker.probe.mockImplementationOnce(() => { entry.HostConfig.RestartPolicy.Name = 'always'; });
    await expect(inspectInternalGroup([spec()])).rejects.toThrow(/process/);
  });

  it('requires the issued volume receipt and the no-copy mount before starting an internal service', async () => {
    const desired = spec();
    desired.volumes = [{ source: 'data', target: '/data', readonly: true }];
    const { commands, bridge } = fixture([desired]);
    delete bridge.members[id];
    const stamp = { 'omnitron.internal-volumes': second };
    volumes.prepareInternalVolumes.mockResolvedValue(stamp);
    await createContainer(desired, { pull: 'never', internalVolumeReceipt: second });
    expect(volumes.prepareInternalVolumes).toHaveBeenCalledWith(desired, second, expect.any(Function));
    const create = commands.find(args => args[1] === 'create')!;
    expect(create).not.toContain('-v');
    expect(create[create.indexOf('--mount') + 1]).toBe('type=volume,src=data,dst=/data,volume-nocopy,readonly');
    expect(volumes.verifyInternalVolumes.mock.calls.map(([, , phase, retained]) => [phase, retained])).toEqual([
      ['created', second], ['running', undefined],
    ]);
    expect(volumes.verifyInternalVolumes.mock.calls[0]![1]).toMatchObject({
      labels: stamp, mounts: [{ source: '/private-source', name: 'data', target: '/data', readOnly: true }],
    });
    await inspectInternalGroup([desired]);
    expect(volumes.verifyInternalVolumes).toHaveBeenCalledTimes(4);
    volumes.verifyInternalVolumes.mockRejectedValueOnce(Error('missing allocation'));
    await expect(inspectInternalGroup([desired])).rejects.toThrow(/missing allocation/);
  });

  it.each(['created', 'exited', 'running'])('rechecks the original %s ID before a managed start or restart', async status => {
    const desired = spec();
    const { entry } = fixture([desired]);
    entry.State.Status = status;
    const original = await getContainerState(desired.name, { fullId: true });
    await expect(verifyInternalLaunch(desired, original!)).resolves.toBeUndefined();
    entry.Args = ['different'];
    await expect(verifyInternalLaunch(desired, original!)).rejects.toThrow(/process/);
    entry.State.StartedAt = '2027-01-01T01:00:00Z';
    await expect(verifyInternalLaunch(desired, original!)).rejects.toThrow(/allocation changed/);
  });

  it('checks the default entrypoint against the exact image with an explicit command on both reads', async () => {
    const desired = spec();
    desired.command = ['--private-command', 'private-input'];
    const { entry, image, commands } = fixture([desired]);
    image.entrypoint = ['/bin/entry', '--service'];
    entry.Config.Entrypoint = [...image.entrypoint];
    entry.Path = '/bin/entry';
    entry.Args = ['--service', ...desired.command];
    const pins = pinInternalGroup([desired]);
    const observation = await inspectPinnedInternalGroup(pins);
    expect(commands.filter(args => args[0] === 'image').map(args => args.at(-1))).toEqual([desired.image, desired.image]);
    expect(commands.every(args => args[1] !== 'exec')).toBe(true);
    expect(JSON.stringify({ observation, pins, commands })).not.toMatch(/private-input|private-command|\/bin\/entry/);
    entry.Config.Entrypoint = ['/bin/other'];
    entry.Path = '/bin/other';
    entry.Args = [...desired.command];
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/process/);
  });

  it('keeps argument boundaries, clears image CMD on an explicit entrypoint and never exposes observed arguments', async () => {
    const desired = spec();
    desired.entrypoint = ['/bin/new', '--one argument'];
    desired.command = ['private-input', ''];
    const { entry } = fixture([desired]);
    const pins = pinInternalGroup([desired]);
    await expect(inspectPinnedInternalGroup(pins)).resolves.toMatchObject({ group: 'simulation' });
    entry.Config.Cmd = entry.Args = ['--one', 'argument', 'private-input', ''];
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/^Internal process, image or container privileges could not be verified$/);
    const override = spec();
    override.entrypoint = ['/bin/new'];
    fixture([override]);
    await expect(inspectInternalGroup([override])).resolves.toMatchObject({ group: 'simulation' });
  });

  it.each(['cmd', 'entry', 'path', 'args', 'image default', 'image identity', 'working directory', 'user',
    'privileged', 'capability', 'host namespace', 'host network', 'device', 'docker socket', 'exec', 'malformed image'])(
    'rejects a changed %s despite an unchanged image label and specification receipt', async mutation => {
      const { entry, image } = fixture();
      if (mutation === 'cmd') entry.Config.Cmd = [entry.Path = '/bin/other'];
      if (mutation === 'entry') { entry.Config.Entrypoint = ['/bin/other']; entry.Config.Cmd = []; entry.Path = '/bin/other'; }
      if (mutation === 'path') entry.Path = '/bin/changed';
      if (mutation === 'args') entry.Args = ['private-argument'];
      if (mutation === 'image default') image.cmd = ['/bin/other'];
      if (mutation === 'image identity') image.id = 'sha256:' + 'e'.repeat(64);
      if (mutation === 'working directory') entry.Config.WorkingDir = '/other';
      if (mutation === 'user') entry.Config.User = '0';
      if (mutation === 'privileged') entry.HostConfig.Privileged = true;
      if (mutation === 'capability') Object.assign(entry.HostConfig, { CapAdd: ['SYS_ADMIN'] });
      if (mutation === 'host namespace') entry.HostConfig.PidMode = 'host';
      if (mutation === 'host network') entry.HostConfig.NetworkMode = 'host';
      if (mutation === 'device') Object.assign(entry.HostConfig, { Devices: [{}] });
      if (mutation === 'docker socket') entry.Mounts.push({ Type: 'bind', Source: '/run/docker.sock', Name: '', Destination: '/rpc', RW: true });
      if (mutation === 'exec') Object.assign(entry, { ExecIDs: [id] });
      if (mutation === 'malformed image') Object.assign(image, { cmd: 'private-input' });
      await expect(inspectInternalGroup([spec()])).rejects.toThrow(/Internal/);
      expect(docker.probe).not.toHaveBeenCalled();
    });

  it('detects process drift on the second read and refuses the first launch if a Created container was changed', async () => {
    const { entry } = fixture();
    docker.probe.mockImplementationOnce(() => { entry.Config.Cmd = [entry.Path = '/bin/substitute']; });
    await expect(inspectInternalGroup([spec()])).rejects.toThrow(/process/);
    const fresh = fixture();
    delete fresh.bridge.members[id];
    fresh.entry.Config.Cmd = [fresh.entry.Path = '/bin/substitute'];
    await expect(createContainer(spec(), { pull: 'never' })).rejects.toThrow(/process/);
    expect(fresh.commands.some(args => args[1] === 'start')).toBe(false);
  });

  it('does not copy errors containing command output across the reader boundary', async () => {
    fixture();
    const run = docker.execute.getMockImplementation()!;
    docker.execute.mockImplementation(async ({ args, command }) => {
      if (args[0] === 'image') throw Object.assign(Error('private-input'), { stdout: 'private-input' });
      return run({ args, command });
    });
    await expect(inspectInternalGroup([spec()])).rejects.toThrow(/^Internal process, image or container privileges could not be verified$/);
  });
});

function authenticated() {
  const desired = withInfrastructureScope('example', 'preview', () => resolveServiceRequirement('client', {
    type: 'daemon', ports: { rpc: 9100, p2p: 9101 }, env: { RPC: '${port:rpc}' },
    docker: {
      image: 'fixture:1', network: isolated, publishPorts: ['rpc'], portMappings: { rpc: 19100 },
      volumes: { 'probe-netrc': { source: 'probe-netrc', target: '/run/probe', readonly: true } },
    },
    healthCheck: { type: 'jsonrpc', target: 'ready', jsonrpc: { method: 'ready', port: 'rpc', boundedProbe: true,
      requireResult: true, resultProfile: 'strict-v1', probeNetrcAuth: 'digest', probeNetrcFile: '/run/probe/health.netrc' } },
  })!);
  const runtime = fixture([desired]);
  const schedule = { Test: [...desired.healthCheck!.test] };
  const health = { Status: 'healthy' };
  Object.assign(runtime.entry.Config, { Healthcheck: schedule });
  Object.assign(runtime.entry.State, { Health: health });
  return { ...runtime, desired, health, schedule };
}

describe('private authenticated health commands', () => {
  it.each(['', '0', '0:0'])('pins the health command for container user "%s" and probes only the published RPC port', async user => {
    const { entry, image, desired, commands } = authenticated();
    entry.Config.User = image.user = user;
    const pins = pinInternalGroup([desired]);
    expect(pins[0]?.probeDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(pins)).not.toContain('curl');
    const observed = await inspectPinnedInternalGroup(pins);
    expect(docker.probe.mock.calls).toEqual([[19100]]);
    expect(JSON.stringify(observed)).not.toMatch(/curl|probeDigest|Healthcheck/);
    const formats = commands.filter(args => args[0] === 'container' && args[1] === 'inspect').map(args => args[3]);
    expect(formats).toHaveLength(2);
    for (const format of formats) {
      expect(format).toContain('"Healthcheck":{"Test"');
      expect(format).not.toMatch(/\.Env|\.Log|\.Output/);
    }
    delete pins[0]!.probeDigest;
    await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/exact, nonempty/);
  });

  it.each(['address', 'path', 'mode', 'missing', 'uid', 'starting', 'unhealthy', 'no status', 'after', 'after status'])(
    'fails closed on a change in %s even with the expected specification and process', async change => {
      const { entry, image, desired, schedule, health } = authenticated();
      const pins = pinInternalGroup([desired]);
      const replace = () => { schedule.Test[1] = schedule.Test[1]!.replace('localhost:9100', 'localhost:9101'); };
      if (change === 'address') replace();
      if (change === 'path') schedule.Test[1] = schedule.Test[1]!.replace('health.netrc', 'other.netrc');
      if (change === 'mode') schedule.Test[0] = 'CMD';
      if (change === 'missing') schedule.Test = [];
      if (change === 'uid') entry.Config.User = image.user = '1001';
      if (change === 'starting' || change === 'unhealthy') health.Status = change;
      if (change === 'no status') Object.assign(entry.State, { Health: undefined });
      if (change === 'after') docker.probe.mockImplementationOnce(replace);
      if (change === 'after status') docker.probe.mockImplementationOnce(() => { health.Status = 'unhealthy'; });
      await expect(inspectPinnedInternalGroup(pins)).rejects.toThrow(/internal health command/);
      expect(docker.probe).toHaveBeenCalledTimes(change.startsWith('after') ? 1 : 0);
    });

  it('checks the command before allowing access to the private file or starting a stopped container', async () => {
    const { entry, desired, schedule, bridge, commands } = authenticated();
    entry.State.Status = 'created';
    delete bridge.members[id];
    Object.assign(entry.State, { Health: undefined });
    const actual = await getContainerState(desired.name, { fullId: true });
    await expect(verifyInternalLaunch(desired, actual!)).resolves.toBeUndefined();
    schedule.Test[1] = 'private-unapproved-command';
    await expect(verifyInternalLaunch(desired, actual!)).rejects.toThrow(/^The internal health command, user or readiness could not be confirmed$/);
    await expect(createContainer(desired, { pull: 'never' })).rejects.toThrow(/internal health command/);
    expect(volumes.verifyInternalVolumes).not.toHaveBeenCalled();
    expect(commands.some(args => args[1] === 'start')).toBe(false);
  });
});
