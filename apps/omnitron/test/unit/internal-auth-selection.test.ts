import { expect, it } from 'vitest';
import { validateServiceOverrides } from '../../src/infrastructure/service-binding.js';
import { resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';

const source: IServiceRequirement = {
  ports: { rpc: 9200, peer: 9300 }, env: {},
  docker: { image: 'example:1' },
  healthCheck: { type: 'jsonrpc', target: 'status', jsonrpc: {
    method: 'status', port: 'rpc', auth: { type: 'cookie', file: '/old/unused' }, path: '',
  } },
};

const deployment: IServiceOverride = {
  internalProbeAuth: 'basic',
  docker: {
    network: { internal: true, name: 'local' }, publishPorts: ['rpc'],
    volumes: { 'probe-netrc': { source: 'probe-netrc', target: '/run/probe', readonly: true } },
  },
};

function resolve(requirement: IServiceRequirement, override: IServiceOverride) {
  return withInfrastructureScope('example', 'test', () => resolveServiceRequirement('ledger', requirement, override));
}

it.each(['basic', 'digest'] as const)('selects the private %s probe without changing the development declaration', auth => {
  const rpc = source.healthCheck!.jsonrpc!;
  const original = auth === 'basic' ? source : { ...source, healthCheck: { ...source.healthCheck!,
    jsonrpc: { ...rpc, auth: { type: auth, user: 'fixture', password: 'unused' }, path: '/rpc' } } };
  const previous = structuredClone(original);
  const container = resolve(original, { ...deployment, internalProbeAuth: auth })!;
  expect(container.internalProbeNetrc).toBe(true);
  expect(container.restart).toBe('no');
  expect(container.ports).toEqual([{ container: 9200, host: 9200, bindHost: '127.0.0.1' }]);
  const check = container.healthCheck!.test[1]!;
  for (const text of ['--' + auth, '--netrc-file', '/run/probe/health.netrc', 'timeout', 'jq', 'status',
    auth === 'basic' ? "http://localhost:9200'" : "http://localhost:9200/rpc'"]) expect(check).toContain(text);
  expect(JSON.stringify(container)).not.toContain('unused');
  expect(original).toEqual(previous);
});

it('does not silently use the original probe, or let a stack change its endpoint or command', () => {
  const { docker } = deployment;
  for (const override of [
    { internalProbeAuth: 'basic' }, { ...deployment, disabled: true }, { ...deployment, provisioning: 'bareMetal' },
    { ...deployment, internalProbeAuth: 'other' }, { ...deployment, docker: { ...docker, volumes: {} } },
    { ...deployment, docker: { ...docker, healthCheck: { test: ['CMD', 'true'] } } },
  ]) expect(() => resolve(source, override as IServiceOverride)).toThrow(/probe/i);
  expect(() => resolve({ ...source, healthCheck: { type: 'tcp', target: 'rpc' } }, deployment)).toThrow(/internalProbeAuth/);
  expect(() => resolve(source, { docker: docker! })).toThrow(/inline authentication/);
  expect(() => validateServiceOverrides({ ledger: deployment, 'client/ledger': { docker: docker! } }))
    .toThrow(/internalProbeAuth/);
});
