import { describe, expect, it } from 'vitest';
import type { IAppDefinition, IEcosystemConfig, IStackConfig } from '../../src/config/types.js';
import { pinInternalGroup } from '../../src/infrastructure/container-runtime.js';
import { internalLabels, validateInternalNetwork, verifyInternalEndpoint } from '../../src/infrastructure/internal-network.js';
import { bindService } from '../../src/infrastructure/service-binding.js';
import { resolveAppInfrastructure, resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';
import { resolveStack, resolvedConfigToEnv } from '../../src/project/config-resolver.js';

const network = { name: 'simulation', internal: true } as const;
const daemon: IServiceRequirement = {
  type: 'daemon', networkMode: 'ordinary', ports: { rpc: 8100, p2p: 8101 },
  env: { CLIENT_PORT: '${port:rpc}' },
  healthCheck: { type: 'jsonrpc', target: 'ready', jsonrpc: { method: 'ready', port: 'rpc' } },
  docker: {
    image: 'fixture:1', portMappings: { rpc: 18100, p2p: 18101 },
    variants: { isolated: { network, ports: { rpc: 9100 }, portMappings: { rpc: 19100 }, publishPorts: ['rpc'] } },
  },
};
const selected = { networkMode: 'isolated' };
const resolve = (override: IServiceOverride = selected, requirement = daemon) =>
  withInfrastructureScope('example', 'test', () => resolveServiceRequirement('ledger', requirement, override, 'reader')!);

function appPort(override: IServiceOverride, requirement = daemon) {
  const definition = {
    name: 'reader', version: '1.0.0', processes: [{ name: 'web', module: 'web.ts' }],
    omnitronConfig: { infrastructure: { ledger: requirement } },
  } as IAppDefinition;
  const config = { project: 'example', apps: [{ name: 'reader' }] } as IEcosystemConfig;
  const stack: IStackConfig = { type: 'local', apps: 'all', serviceOverrides: { 'reader/ledger': override } };
  const result = resolveStack(config, 'example', 'test', stack, new Map([['reader', definition]]));
  return resolvedConfigToEnv(result.appConfigs.get('reader')!, 'reader', 'test')['CLIENT_PORT'];
}

describe('internal Docker port publication', () => {
  it('retains all existing mappings for ordinary and internal services without a list', () => {
    const expected = [
      { container: 8100, host: 18100, bindHost: '127.0.0.1' },
      { container: 8101, host: 18101, bindHost: '127.0.0.1' },
    ];
    expect(resolve({}).ports).toEqual(expected);
    expect(resolve({ docker: { network } }).ports).toEqual(expected);
    expect(appPort({})).toBe('18100');
  });

  it('keeps the selected container port for health and gives the client exactly its loopback mapping', () => {
    expect(bindService(daemon, selected)).toMatchObject({ ports: { rpc: 9100, p2p: 8101 }, publishedPorts: { rpc: 19100 } });
    expect(resolve().ports).toEqual([{ container: 9100, host: 19100, bindHost: '127.0.0.1' }]);
    expect(appPort(selected)).toBe('19100');
    const override = { ...selected, ports: { rpc: 9200 }, docker: { portMappings: { rpc: 19200, p2p: 18112 } } };
    expect(resolve(override).ports).toEqual([{ container: 9200, host: 19200, bindHost: '127.0.0.1' }]);
    expect(resolve(override).healthCheck!.test[1]).toContain('http://localhost:9200/');
    expect(appPort(override)).toBe('19200');
  });

  it('supports a base list and stack selection without changing the declared listeners', () => {
    const requirement = { ...daemon, docker: { image: 'fixture:1', network, publishPorts: ['rpc', 'p2p'] } };
    expect(resolve({}, requirement).ports).toHaveLength(2);
    expect(resolve({ docker: { publishPorts: ['rpc'] } }, requirement).ports)
      .toEqual([{ host: 8100, container: 8100, bindHost: '127.0.0.1' }]);
    expect(resolve({ docker: { network, publishPorts: ['rpc'] } }).ports).toHaveLength(1);
  });

  it('rejects a scoped override that would mask the stack-wide publication restriction', () => {
    const resolveScoped = (scoped: IServiceOverride) => withInfrastructureScope('example', 'test', () =>
      resolveAppInfrastructure({ ledger: daemon }, {
        ledger: { docker: { network, publishPorts: ['rpc'] } }, 'reader/ledger': scoped,
      }, 'reader'));
    expect(() => resolveScoped({ docker: { network } })).toThrow(/publishPorts/);
    expect(() => resolveScoped({ docker: { network, publishPorts: ['rpc', 'p2p'] } })).toThrow(/publishPorts/);
    expect(resolveScoped({ docker: { network, publishPorts: ['rpc'] } })[0]?.ports).toHaveLength(1);
  });

  it.each([null, false, 'rpc', [], ['rpc', 'rpc'], ['missing'], ['rpc', 8100], ['toString'], [' rpc'], ['p2p']]
    .map(value => ({ value })))('rejects invalid lists or a missing client port $value', ({ value }) => {
    const override = { ...selected, docker: { publishPorts: value as string[] } };
    expect(() => resolve(override)).toThrow(/publishPorts/);
    expect(() => appPort(override)).toThrow(/publishPorts/);
  });

  it('refuses ambiguous mappings, ordinary networks, public bindings and hidden template fallbacks', () => {
    expect(() => resolve({ docker: { publishPorts: ['rpc'] } })).toThrow(/publishPorts/);
    expect(() => resolve({ ...selected, docker: { network: 'ordinary' } })).toThrow(/publishPorts/);
    expect(() => resolve({ ...selected, docker: { bindHost: '0.0.0.0' } })).toThrow(/publishPorts/);
    expect(() => resolve({ ...selected, ports: { rpc: 8101 } })).toThrow(/publishPorts/);
    expect(() => resolve({ ...selected, docker: { portMappings: { rpc: 65536 } } })).toThrow(/publishPorts/);
    expect(() => resolve({ ...selected, docker: { publishPorts: ['rpc', 'p2p'], portMappings: { rpc: 18101 } } }))
      .toThrow(/publishPorts/);
    expect(() => appPort(selected, { ...daemon, env: { ...daemon.env, ALT: 'http://${host}:${port:p2p}' } }))
      .toThrow(/publishPorts/);
  });

  it('checks both Docker views against the pinned list, allowing an exposed but unpublished port', () => {
    const spec = resolve();
    const [pin] = pinInternalGroup([spec]);
    expect(pin!.ports).toEqual([{ container: 9100, host: 19100, bindHost: '127.0.0.1' }]);
    const owner = validateInternalNetwork(spec)!;
    const id = 'a'.repeat(64), endpointId = 'b'.repeat(64);
    const bridge = { id: 'c'.repeat(64), owner, members: new Map([[id, { name: spec.name, endpointId }]]) };
    const mapping = (port: number) => [{ HostIp: '127.0.0.1', HostPort: String(port) }];
    const rpc = { '9100/tcp': mapping(19100) };
    const extra = { ...rpc, '8101/tcp': mapping(18101) };
    const check = (bindings: unknown, actual: unknown) => verifyInternalEndpoint(bridge, {
      Id: id, Name: '/' + spec.name, State: { Status: 'running' },
      Config: { Labels: { ...owner.labels, ...internalLabels(bridge) } },
      HostConfig: { NetworkMode: bridge.id, PortBindings: bindings },
      NetworkSettings: { Networks: { [owner.name]: { NetworkID: bridge.id, EndpointID: endpointId } }, Ports: actual },
    }, pin!);
    expect(check(rpc, { ...rpc, '8101/tcp': null })).toEqual({ id: bridge.id, group: network.name });
    expect(() => check(extra, extra)).toThrow(/port bindings/);
    expect(() => check(extra, rpc)).toThrow(/port bindings/);
    expect(() => check(rpc, extra)).toThrow(/port bindings/);
    expect(() => check({}, {})).toThrow(/port bindings/);
    expect(() => check(rpc, {})).toThrow(/port bindings/);
  });
});
