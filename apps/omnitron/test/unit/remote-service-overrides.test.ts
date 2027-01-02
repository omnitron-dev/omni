import { expect, it, vi } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { IAppDefinition, IEcosystemConfig, IStackConfig } from '../../src/config/types.js';
import { resolveInfrastructure, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';
import { ProjectService } from '../../src/services/project.service.js';

const ledger: IServiceRequirement = {
  type: 'daemon', critical: false, ports: { rpc: 9100 }, env: {}, networkMode: 'dev',
  docker: { image: 'example:1', command: ['dev'], variants: { simulation: { command: ['simulation'] } } },
  bareMetal: { systemdUnit: 'ledger' },
};
const isolated = { networkMode: 'simulation', docker: { network: { name: 'sandbox', internal: true } } } as const;
const required = { ...isolated, critical: true } as const satisfies IServiceOverride;
const config: IEcosystemConfig = { ...DEFAULT_ECOSYSTEM, project: 'sample', apps: [] };
const definitions = (...names: string[]) => new Map<string, IAppDefinition>(names.map(name => [name, {
  name, version: '1.0.0', processes: [{ name: 'http', module: 'http.js' }],
  omnitronConfig: { infrastructure: { ledger } },
}]));
const controller: ProjectService = Object.create(ProjectService.prototype);
const collect = (serviceOverrides: Record<string, IServiceOverride>, names = ['reports'], type: IStackConfig['type'] = 'remote') =>
  controller['collectDeclaredServices']('sample', { type, serviceOverrides }, config, { definitions: definitions(...names) });

it('delivers a shared specification with or without a matching app entry and inherits mandatory readiness', async () => {
  const cases: Record<string, IServiceOverride>[] = [{ ledger: required }, { ledger: required, 'reports/ledger': isolated }];
  for (const overrides of cases) {
    const declared = await collect(overrides, ['reader', 'reports']);
    const containers = withInfrastructureScope('sample', 'test', () => resolveInfrastructure({}, declared, overrides));
    expect(containers).toMatchObject([{ critical: true, internalNetwork: 'sandbox', command: ['simulation'] }]);
  }
});

it.each([
  ['private group', required],
  ['mandatory readiness', { critical: true }],
  ['host service', { provisioning: 'bareMetal' }],
  ['ports', { ports: { rpc: 9101 } }],
] satisfies [string, IServiceOverride][])('rejects an app-only %s that a remote plan would lose', async (_, override) => {
  await expect(collect({ 'reports/ledger': override })).rejects.toThrow(/reports\/ledger/);
});

it('checks both orders before collapsing equal declarations and refuses a masked global selection', async () => {
  for (const names of [['reader', 'reports'], ['reports', 'reader']]) {
    await expect(collect({ ledger: required, 'reports/ledger': {} }, names, 'cluster')).rejects.toThrow(/reports\/ledger/);
    await expect(collect({ ledger: required, 'reader/ledger': { ...required, docker: { image: 'other:1' } } }, names))
      .rejects.toThrow(/reader\/ledger/);
  }
  await expect(collect({ ledger: required, 'undefined/ledger': {} })).rejects.toThrow(/Remote service/);
});

it('keeps application-local choices and excludes disabled or external declarations from provisioning', async () => {
  await expect(collect({ 'reports/ledger': required }, ['reports'], 'local')).resolves.toEqual({ ledger });
  await expect(collect({ 'reports/ledger': { disabled: true } })).resolves.toEqual({});
  await expect(collect({ 'reports/ledger': { external: { host: 'elsewhere', ports: { rpc: 9102 } } } })).resolves.toEqual({});
});

it('blocks a host inspection that would incorrectly inspect the base instead of the requested external service', async () => {
  const serviceOverrides = { 'reports/ledger': { external: { host: 'elsewhere', ports: { rpc: 9102 } } } };
  await expect(controller['collectDeclaredServices']('sample', { type: 'remote', serviceOverrides }, config,
    { definitions: definitions('reports'), external: true })).rejects.toThrow(/reports\/ledger/);
});

it('refuses a lossy deployment before planning placement or issuing any infrastructure command', async () => {
  const service: ProjectService = Object.create(ProjectService.prototype);
  const invokeOnSlave = vi.fn(), provisionNodeInfrastructure = vi.fn(), resolveStackApps = vi.fn();
  Object.assign(service, {
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }, getSlaveConnector: () => ({ invokeOnSlave }),
    loadAppDefinitions: async () => definitions('reports'), resolveStackApps, provisionNodeInfrastructure,
  });
  const stack: IStackConfig = {
    type: 'remote', nodes: [{ host: 'fixture', role: 'app' }], serviceOverrides: { 'reports/ledger': required },
  };
  await expect(service['startRemoteStack']('sample', 'test', stack, config)).rejects.toThrow(/reports\/ledger/);
  expect(resolveStackApps).not.toHaveBeenCalled();
  expect(provisionNodeInfrastructure).not.toHaveBeenCalled();
  expect(invokeOnSlave).not.toHaveBeenCalled();
});
