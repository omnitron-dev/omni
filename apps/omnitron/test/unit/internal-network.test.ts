import { createServer } from 'node:net';
import { once } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ execute: vi.fn(), inspect: vi.fn(), probe: vi.fn(), dispose: vi.fn() }));
vi.mock('@xec-sh/core', () => ({
  DockerAdapter: class { async containerExists() { return true; } inspectContainer = docker.inspect; },
  ExecutionEngine: class { execute = docker.execute; dispose = docker.dispose; },
}));
vi.mock('../../src/infrastructure/internal-network.js', async original => ({
  ...await original<object>(), probeInternalPort: docker.probe,
}));
import { containerSpecHash, createContainer, getContainerState, inspectInternalGroup, inspectPinnedInternalGroup,
  pinInternalGroup, planContainerAction } from '../../src/infrastructure/container-runtime.js';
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
    return { Id, Name: '/' + config.name, Image: imageId, Config: { Image: config.image, Labels: labels, Env: ['VALUE=private-input'] },
      HostConfig: { NetworkMode: network, PortBindings: structuredClone(ports) }, State: { Status: 'running', StartedAt: started, Running: true },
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
  return { bridge, entries, entry: entries[0]!, commands, runtime };
}

beforeEach(() => { vi.resetAllMocks(); docker.probe.mockResolvedValue(undefined); });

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
    Object.assign(entry.Config, { Entrypoint: null, Cmd: null });
    Object.assign(entry.HostConfig, { RestartPolicy: { Name: desired.restart, MaximumRetryCount: 0 }, Memory: 0,
      MemoryReservation: 0, NanoCpus: 0, CpuPeriod: 0, CpuQuota: 0 });
    const review = () => inspectExistingInfrastructure([desired], {
      inventory: async () => ({ containers: [{ id, name: desired.name }] }),
      inspect: async () => [entry], image: async () => ({ Id: imageId, Config: {} }),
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
