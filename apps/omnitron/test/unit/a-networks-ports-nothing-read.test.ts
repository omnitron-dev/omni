/**
 * A network's ports that nothing read.
 *
 * payments declares Bitcoin's ports per network — testnet 18332/18333,
 * mainnet 8332/8333 — and monerod's for mainnet (18081/18080), in its docker
 * variants, and nothing read them (2026-09-23). A stack running Bitcoin on
 * mainnet in a container would have published, addressed and health-checked
 * regtest's 18443 while the daemon listened on 8332; the test stack, running
 * it on the node, had to repeat 8332 in its own override. The ports of the
 * network the stack runs now come from the variant of the block it
 * provisions by (`bindService`), and the stack still has the last word.
 */

import { describe, it, expect } from 'vitest';

import { bindService } from '../../src/infrastructure/service-binding.js';
import { selectBareMetal } from '../../src/infrastructure/bare-metal-plan.js';
import { resolveAppInfrastructure, resolveInfrastructure, resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';
import { resolveStack, resolvedConfigToEnv } from '../../src/project/config-resolver.js';
import type { IEcosystemConfig, IStackConfig, IAppDefinition } from '../../src/config/types.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';

/** payments's bitcoin, cut to its ports: regtest by declaration, each network's in its variants. */
const bitcoin = {
  type: 'daemon',
  networkMode: 'regtest',
  ports: { rpc: 18443, p2p: 18444 },
  env: { BITCOIN_RPC_URL: 'http://${host}:${port:rpc}' },
  healthCheck: {
    type: 'jsonrpc',
    target: 'getblockchaininfo',
    jsonrpc: { port: 'rpc', method: 'getblockchaininfo', path: '' },
  },
  docker: { image: 'btcpayserver/bitcoin:31.0', variants: { mainnet: { ports: { rpc: 8332, p2p: 8333 } } } },
  bareMetal: {
    systemdUnit: 'bitcoind',
    dataDir: '/var/lib/bitcoind',
    variants: {
      mainnet: { ports: { rpc: 8332, p2p: 8333 }, configTemplate: 'rpcport=${port:rpc}\nport=${port:p2p}\n' },
    },
  },
} as const;

const envOf = (override: IServiceOverride) => {
  const definition = {
    name: 'payments',
    version: '1.0.0',
    processes: [{ name: 'http', module: 'apps/payments/src/http.ts' }],
    omnitronConfig: { infrastructure: { bitcoin: bitcoin as never } },
  } as IAppDefinition;
  const config = { project: 'sample', apps: [{ name: 'payments' }] } as IEcosystemConfig;
  const stack = { type: 'local', apps: 'all', serviceOverrides: { bitcoin: override } } as IStackConfig;
  const resolved = resolveStack(config, 'sample', 'test', stack, new Map([['payments', definition]]));
  return resolvedConfigToEnv(resolved.appConfigs.get('payments')!, 'payments', 'test');
};

describe("a stack on mainnet gets mainnet's ports", () => {
  it('in a container: listening, published, reached and health-checked on them', () => {
    const container = resolveServiceRequirement('bitcoin', bitcoin as never, { networkMode: 'mainnet' })!;

    expect(container.ports).toEqual([
      { host: 8332, container: 8332, bindHost: '127.0.0.1' },
      { host: 8333, container: 8333, bindHost: '127.0.0.1' },
    ]);
    expect(container.healthCheck?.test.join(' ')).toContain('localhost:8332');
    expect(envOf({ networkMode: 'mainnet' })['BITCOIN_RPC_URL']).toBe('http://127.0.0.1:8332');
  });

  it('on the node: its unit configured, and its applications pointed, without the stack repeating them', () => {
    const onTheNode: IServiceOverride = { networkMode: 'mainnet', provisioning: 'bareMetal' };

    expect(selectBareMetal('bitcoin', bitcoin, onTheNode)?.configContent).toBe('rpcport=8332\nport=8333\n');
    expect(envOf(onTheNode)['BITCOIN_RPC_URL']).toBe('http://127.0.0.1:8332');
  });
});

describe('what stays as it was', () => {
  it('the declared network keeps the declaration’s ports', () => {
    expect(bindService(bitcoin).ports).toEqual({ rpc: 18443, p2p: 18444 });
  });

  it('the stack has the last word', () => {
    expect(bindService(bitcoin, { networkMode: 'mainnet', ports: { rpc: 18555 } }).ports).toEqual({
      rpc: 18555,
      p2p: 8333,
    });
  });

  it('an address elsewhere is the stack’s alone', () => {
    const elsewhere = { networkMode: 'mainnet', external: { host: '192.168.200.8', ports: { rpc: 9332 } } };
    expect(bindService(bitcoin, elsewhere).ports).toEqual({ rpc: 9332 });
  });
});

describe('changing the network of a managed service', () => {
  const service: IServiceRequirement = {
    networkMode: 'sandbox', ports: { rpc: 1500 }, secrets: { access: 'sandbox-only' },
    env: { SERVICE_NETWORK: '${network}' },
    docker: { image: 'example', command: ['serve', '--sandbox'], variants: {
      offline: { command: ['serve', '--offline'], ports: { rpc: 1501 } },
    } },
    bareMetal: { systemdUnit: 'example', configTemplate: 'mode=sandbox', variants: {
      online: { configTemplate: 'mode=online', ports: { rpc: 1502 } },
    } },
  };

  it.each(['docker', 'bareMetal'] as const)('requires the chosen %s variant, regardless of the other provisioner', provisioning => {
    const override = { provisioning, networkMode: provisioning === 'docker' ? 'online' : 'offline' };
    expect(() => bindService(service, override)).toThrow(/variant/);
    expect(() => selectBareMetal('example', service, override)).toThrow(/variant/);
    expect(() => resolveServiceRequirement('example', service, override)).toThrow(/variant/);
    expect(() => resolveInfrastructure({}, { example: service }, { example: override })).toThrow(/variant/);
    expect(() => resolveAppInfrastructure({ example: service }, { 'app/example': override }, 'app')).toThrow(/variant/);
    expect(() => envOf({ provisioning, networkMode: 'missing' })).toThrow(/variant/);
  });

  it('does not treat ports, stack credentials or a command override as a declaration of another network', () => {
    const override = { networkMode: 'other', ports: { rpc: 1503 }, secrets: { access: 'other-only' }, docker: { command: ['other'] } };
    expect(() => bindService(service, override)).toThrow(/docker.*variant/);
    expect(() => bindService({ networkMode: 'sandbox', docker: {} }, override)).toThrow(/docker.*variant/);
    expect(() => bindService({ networkMode: 'sandbox', docker: {} }, { ...override, provisioning: 'bareMetal' })).toThrow(/bareMetal.*variant/);
  });

  it('rejects empty, malformed and inherited variants before the base command can be used', () => {
    for (const variants of [{}, { offline: null }, { offline: [] }, { offline: 'other' }, { offline: {} },
      Object.create({ offline: { command: ['other'] } })]) {
      expect(() => bindService({ ...service, docker: { ...service.docker, variants } }, { networkMode: 'offline' })).toThrow(/variant/);
    }
    for (const networkMode of ['', ' ', null, 3, 'constructor', 'toString', '__proto__'])
      expect(() => bindService(service, { networkMode } as IServiceOverride)).toThrow(/variant/);
  });

  it('cannot carry a base command or host configuration to a variant that only names a port', () => {
    const variants = { other: { ports: { rpc: 1599 } } };
    const override = { networkMode: 'other' };
    expect(() => resolveServiceRequirement('example', { ...service, docker: { ...service.docker, variants } }, override)).toThrow(/command/);
    expect(() => selectBareMetal('example', { ...service, bareMetal: { ...service.bareMetal, variants } },
      { ...override, provisioning: 'bareMetal' })).toThrow(/configTemplate/);
  });

  it('checks the final Docker command and entrypoint, including stack overrides', () => {
    const docker = { image: 'example', entrypoint: ['sandbox'], command: ['--sandbox'],
      variants: { other: { command: ['--other'], ports: { rpc: 1599 } } } };
    const override = { networkMode: 'other' };
    const requirement = { ...service, docker };
    expect(() => resolveServiceRequirement('example', requirement, override)).toThrow(/entrypoint/);
    for (const command of [[], [' '], ['--other', null], null]) {
      const invalid = { ...override, docker: { entrypoint: ['other'], command } } as IServiceOverride;
      expect(() => resolveServiceRequirement('example', requirement, invalid)).toThrow(/command/);
    }
    const explicit = { ...override, docker: { entrypoint: ['other'] } };
    expect(resolveServiceRequirement('example', requirement, explicit)).toMatchObject({
      entrypoint: ['other'], command: ['--other'], ports: [{ container: 1599 }],
    });
  });

  it('does not reuse a host unit or installation command on the reverse switch', () => {
    const bareMetal = { systemdUnit: 'example', unitTemplate: 'start-online', installCommand: 'install-online',
      variants: { sandbox: { configTemplate: 'mode=sandbox' } } };
    const requirement = { networkMode: 'online', bareMetal };
    const override: IServiceOverride = { networkMode: 'sandbox' };
    expect(() => selectBareMetal('example', requirement, override)).toThrow(/unitTemplate/);
    override.bareMetal = { unitTemplate: 'start-sandbox' };
    expect(() => selectBareMetal('example', requirement, override)).toThrow(/installCommand/);
    override.bareMetal.installCommand = 'install-sandbox';
    expect(selectBareMetal('example', requirement, override)?.installCommand).toBe('install-sandbox');
  });

  it('preserves explicit variants, same-network defaults and independent external or disabled bindings', () => {
    expect(resolveServiceRequirement('example', service, { networkMode: 'sandbox' })?.command).toEqual(['serve', '--sandbox']);
    expect(resolveServiceRequirement('example', service, { networkMode: 'offline' })?.command).toEqual(['serve', '--offline']);
    expect(bindService(service, { networkMode: 'offline' }).secrets).toEqual({});
    expect(selectBareMetal('example', service, { provisioning: 'bareMetal', networkMode: 'online' })?.configContent).toBe('mode=online');
    const external = { host: 'localhost', ports: { rpc: 1503 }, secrets: { access: 'other-only' } };
    expect(bindService(service, { networkMode: 'other', external })).toMatchObject({ provisioning: 'external', ...external });
    expect(bindService(service, { networkMode: 'other', disabled: true })).toMatchObject({ provisioning: 'disabled', secrets: {}, ports: {} });
  });
});
