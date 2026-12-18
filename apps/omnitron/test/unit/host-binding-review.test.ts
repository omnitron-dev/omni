import { describe, expect, it, vi } from 'vitest';
import 'reflect-metadata';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { validateAccessRequirements } from '@omnitron-dev/titan/netron/auth';
import { HOST_BINDING_PROFILES, reviewHostBindings } from '../../src/infrastructure/host-binding-review.js';
import { inspectPreservedHosts } from '../../src/infrastructure/host-preservation.js';
import { withMarker } from '../../src/infrastructure/bare-metal-plan.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';
import { ProjectService } from '../../src/services/project.service.js';

const target = { project: 'demo', stack: 'ledger', release: 'release-7', commit: 'a'.repeat(40),
  manifestSha256: 'c'.repeat(64), nodeId: 'receiver', sshFingerprint: 'SHA256:' + 'A'.repeat(43) };
const services: Record<string, IServiceRequirement> = {};
const overrides: Record<string, IServiceOverride> = {};
for (const [name, unit, user, config, fields] of [
  ['bitcoin', 'bitcoind', 'bitcoin', '/etc/bitcoin/bitcoin.conf', 'rpcauth=${secret:rpc_auth}'],
  ['monero-daemon', 'monerod', 'monero', '/etc/monero/monerod.conf', 'rpc-login=${secret:rpc_user}:${secret:rpc_password}'],
  ['monero-wallet-rpc', 'monero-wallet-rpc', 'monero-wallet', '/etc/monero/monero-wallet-rpc.conf',
    'daemon-login=${secret:daemon_user}:${secret:daemon_password}\nrpc-login=${secret:rpc_user}:${secret:rpc_password}'],
] as const) {
  services[name] = { env: {}, ports: {}, bareMetal: { variants: { mainnet: { systemdUnit: unit, user, configFile: config,
    dataDir: name === 'bitcoin' ? '/var/lib/bitcoind' : '/var/lib/monero/.bitmonero',
    configTemplate: fields + '\n', unitTemplate: '[Service]\nUser=${user}\nExecStart=/usr/bin/fixture-service\n' } } } };
  overrides[name] = { networkMode: 'mainnet', provisioning: 'bareMetal',
    secrets: Object.fromEntries([...fields.matchAll(/\$\{secret:(\w+)\}/g)].map(m => [m[1]!, { secret: 'fixture.private.' + name + '.' + m[1] }])) };
}

describe('passive verification of installed host profiles', () => {
  const resolved: Record<string, IServiceOverride> = Object.fromEntries(Object.entries(overrides).map(([name, setting]) =>
    [name, { ...setting, secrets: Object.fromEntries(Object.keys(setting.secrets!).map(key => [key, 'private-value'])) }]));
  function fixture() {
    const state = vi.fn(async (unit: string) => {
      const binding = Object.values(HOST_BINDING_PROFILES).find(b => b.unit + '.service' === unit)!;
      return ['LoadState=loaded', 'UnitFileState=enabled', 'ActiveState=active', 'SubState=running', 'Job=', 'NeedDaemonReload=no',
        'DropInPaths=', 'FragmentPath=/etc/systemd/system/' + unit, 'User=' + binding.user, 'MainPID=123',
        'InvocationID=' + '1'.repeat(32)].join('\n');
    });
    return { state, proof: vi.fn(async () => ({ state: 'verified-private' as const, receipt: 'f'.repeat(64) })),
      readUnit: vi.fn(async (file: string) => {
        const profile = Object.values(HOST_BINDING_PROFILES).find(b => file.endsWith('/' + b.unit + '.service'))!;
        return withMarker('[Service]\nUser=' + profile.user + '\nExecStart=/usr/bin/fixture-service\n');
      }), directory: vi.fn(async () => ['3', '400']) };
  }
  it('binds only fixed native units and the actual invocation to the public digest', async () => {
    const host = fixture();
    const proof = await inspectPreservedHosts(services, resolved, host);
    expect(proof.map(p => p.name)).toEqual(Object.keys(services));
    expect(proof.every(p => /^[a-f0-9]{64}$/.test(p.fingerprint))).toBe(true);
    expect(JSON.stringify(proof)).not.toMatch(/private-value|fff{12}|\/etc|InvocationID/);
    expect(host.state).toHaveBeenCalledTimes(6);
    const changed = fixture();
    changed.directory.mockResolvedValue(['3', '401']);
    const next = await inspectPreservedHosts(services, resolved, changed);
    expect(next[0]).not.toEqual(proof[0]);
    expect(next[2]).toEqual(proof[2]);
    await expect(inspectPreservedHosts(services, resolved, fixture())).resolves.toEqual(proof);
  });

  it.each(['Job=52', 'ActiveState=activating', 'NeedDaemonReload=yes', 'DropInPaths=/etc/other', 'User=root',
    'FragmentPath=/tmp/other', 'InvocationID=', 'MainPID=0', 'UnitFileState=disabled'])('blocks %s', async row => {
    const host = fixture(), prior = host.state.getMockImplementation()!;
    host.state.mockImplementation(async unit => (await prior(unit)).replace(new RegExp('^' + row.split('=')[0] + '=.*$', 'm'), row));
    await expect(inspectPreservedHosts(services, resolved, host)).rejects.toThrow(/changing/);
  });

  it('refuses a mixed observation even when a fresh invocation reuses the PID', async () => {
    const host = fixture(), prior = host.state.getMockImplementation()!;
    let seen = false;
    host.state.mockImplementation(async unit => {
      const state = await prior(unit);
      if (unit !== 'bitcoind.service') return state;
      if (seen) return state.replace('1'.repeat(32), '2'.repeat(32));
      seen = true;
      return state;
    });
    await expect(inspectPreservedHosts(services, resolved, host)).rejects.toThrow(/Cannot confirm/);
  });

  it('does not run declared commands or accept missing profiles, an unreadable proof, or a substituted file', async () => {
    const host = fixture();
    await expect(inspectPreservedHosts({ ...services, extra: services['bitcoin']! },
      { ...resolved, extra: resolved['bitcoin']! }, host)).rejects.toThrow(/identity/);
    await expect(inspectPreservedHosts({ unbound: { env: {}, ports: {} } }, {}, host)).rejects.toThrow(/identity/);
    expect(host.state).not.toHaveBeenCalled();
    await expect(inspectPreservedHosts(services, resolved, { ...host, proof: async () => null })).rejects.toThrow(/Cannot confirm/);
    await expect(inspectPreservedHosts(services, resolved, { ...host, proof: async () => ({ state: 'unreadable' }) })).rejects.toThrow(/Cannot confirm/);
    await expect(inspectPreservedHosts(services, resolved, { ...host, readUnit: async () => 'something else' })).rejects.toThrow(/Cannot confirm/);
  });
});

describe('public review of passive host bindings', () => {
  it('restricts the native master method to a controller administrator at transport dispatch', () => {
    const rule = Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, 'reviewStackHostBindings');
    expect(rule).toEqual({ roles: ['admin'] });
    for (const role of ['viewer', 'operator', 'service_role', 'admin']) {
      expect(validateAccessRequirements({ roles: [role], permissions: [] }, rule).allowed).toBe(role === 'admin');
    }
  });
  it('binds release, recipient and application-selected references while exposing only hashes and public file identities', () => {
    const plan = reviewHostBindings(target, services, overrides);
    expect(plan.bindings).toHaveLength(3);
    expect(JSON.stringify(plan)).not.toMatch(/fixture\.private|ExecStart|\$\{secret/);
    const rotated = structuredClone(overrides);
    rotated['bitcoin']!.secrets!['rpc_auth'] = { secret: 'another.fixture.ref' };
    expect(reviewHostBindings(target, services, rotated).digest).not.toBe(plan.digest);
    expect(reviewHostBindings({ ...target, nodeId: 'second' }, services, overrides).digest).not.toBe(plan.digest);
    expect(reviewHostBindings({ ...target, manifestSha256: 'd'.repeat(64) }, services, overrides).digest).not.toBe(plan.digest);
  });

  it('refuses literals, unsupported credential directives and other privileged or ambiguous variants', () => {
    const literal = structuredClone(overrides);
    literal['bitcoin']!.secrets!['rpc_auth'] = 'fixture-literal';
    expect(() => reviewHostBindings(target, services, literal)).toThrow(/declared vault reference/);
    const variant = structuredClone(services);
    variant['bitcoin']!.bareMetal!.variants!['mainnet']!.configTemplate += 'rpcpassword=fixture\n';
    expect(() => reviewHostBindings(target, variant, overrides)).toThrow(/admitted public credential/);
    variant['bitcoin']!.bareMetal!.variants!['mainnet']!.configTemplate = services['bitcoin']!.bareMetal!.variants!['mainnet']!.configTemplate!;
    variant['bitcoin']!.bareMetal!.variants!['mainnet']!.unitTemplate += 'ExecStartPre=+/usr/bin/fixture\n';
    expect(() => reviewHostBindings(target, variant, overrides)).toThrow(/unprivileged/);
    expect(() => reviewHostBindings(target, services, { ...overrides, 'app/bitcoin': overrides['bitcoin']! })).toThrow(/unambiguous/);
  });

  it('rejects caller-supplied secret selectors, credentials, public keys or templates before any project access', async () => {
    const resolveProjectStack = vi.fn(async () => ({ project: 'demo', stack: 'ledger' }));
    const reviewStackHostBindings = vi.fn(async () => reviewHostBindings(target, services, overrides));
    const rpc = new ProjectRpcService({ resolveProjectStack, reviewStackHostBindings } as unknown as ProjectService);
    const input = { project: 'demo', stack: 'ledger', release: 'release-7', nodeId: 'receiver' };
    for (const field of ['secret', 'publicKey', 'unit', 'config', 'fingerprint']) {
      await expect(rpc.reviewStackHostBindings({ ...input, [field]: 'injected' })).rejects.toThrow();
    }
    expect(resolveProjectStack).not.toHaveBeenCalled();
    await expect(rpc.reviewStackHostBindings(input)).resolves.toHaveProperty('protocol', 1);
    expect(reviewStackHostBindings).toHaveBeenCalledWith(input);
  });

  it('requires the checked release and exact registered pin before using captured service declarations', async () => {
    const stack = { type: 'remote', nodes: [{ nodeId: target.nodeId, host: 'fixture.invalid' }], serviceOverrides: overrides };
    const release = { id: target.release, remoteDefinitions: new Map(), manifestSha256: target.manifestSha256,
      manifest: { project: { commit: target.commit } } };
    const config = { stacks: { ledger: stack, unrelated: {} } };
    const mock = { loadProjectConfig: vi.fn(async () => config), registry: { get: () => ({ path: import.meta.dirname }) },
      placement: vi.fn((_project: string, name: string) => {
        if (name !== 'ledger') throw Error('Unrelated placement unavailable');
        return undefined;
      }),
      resolveNodeCredentials: vi.fn(async () => ({ expectedHostFingerprint: target.sshFingerprint })),
      admitRelease: vi.fn(async () => release), collectDeclaredServices: vi.fn(async () => services),
      resolveOverrideSecrets: vi.fn(() => { throw Error('A public review cannot read the vault'); }) };
    const service: ProjectService = Object.assign(Object.create(ProjectService.prototype), mock);
    const review = service.reviewStackHostBindings.bind(service);
    await expect(review(target)).resolves.toHaveProperty('digest');
    expect(mock.placement).toHaveBeenCalledExactlyOnceWith('demo', 'ledger');
    expect(mock.resolveNodeCredentials).toHaveBeenCalledWith('fixture.invalid', 9700, 'receiver');
    expect(mock.collectDeclaredServices).toHaveBeenCalledWith('demo', stack, config, { definitions: release.remoteDefinitions });
    expect(mock.resolveOverrideSecrets).not.toHaveBeenCalled();
    await expect(review({ ...target, stack: 'missing' })).rejects.toThrow(/pinned recipient/);
    expect(mock.resolveNodeCredentials).toHaveBeenCalledTimes(1);
    await expect(review({ ...target, nodeId: 'unregistered' })).rejects.toThrow(/pinned recipient/);
    mock.admitRelease.mockRejectedValueOnce(Error('release changed'));
    await expect(review(target)).rejects.toThrow(/release changed/);
    expect(mock.collectDeclaredServices).toHaveBeenCalledTimes(1);
  });
});
