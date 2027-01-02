import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { readProjectStacks, resolveProjectStacks } from '../../src/config/project-stacks.js';
import { resolveAppInfrastructure, resolveInfrastructure, resolveServiceRequirement, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import type { IServiceOverride, IServiceRequirement } from '../../src/infrastructure/types.js';

const optional: IServiceRequirement = {
  type: 'daemon', critical: false, ports: { rpc: 9100 }, env: {}, docker: { image: 'example:1' },
};
const isolated = { docker: { network: { name: 'simulation', internal: true } } } as const;
const required = { ...isolated, critical: true } as const satisfies IServiceOverride;

it('makes a private service mandatory only in the opting-in stack, before network admission', () => {
  withInfrastructureScope('example', 'test', () => {
    expect(() => resolveServiceRequirement('ledger', optional, isolated)).toThrow(/internal services/i);
    const [spec] = resolveInfrastructure({}, { ledger: optional }, { ledger: required });
    expect(spec).toMatchObject({ critical: true, internalNetwork: 'simulation' });
    const [app] = resolveAppInfrastructure({ ledger: optional }, { 'reports/ledger': required }, 'reports');
    expect(app).toMatchObject({ critical: true, internalNetwork: 'simulation' });
    expect(resolveServiceRequirement('ledger', optional, { ...required, disabled: true })).toBeNull();
  });
  withInfrastructureScope('example', 'dev', () => {
    expect(resolveServiceRequirement('ledger', optional)?.critical).toBe(false);
    expect(resolveServiceRequirement('ledger', { ...optional, critical: true })?.critical).toBe(true);
    const defaultService = { ...optional };
    delete defaultService.critical;
    expect(resolveServiceRequirement('ledger', defaultService)?.critical).toBe(true);
  });
});

it('keeps a mandatory stack service mandatory when an application also selects its network', () => {
  const overrides = { ledger: { critical: true }, 'reports/ledger': isolated } as const;
  const [spec] = withInfrastructureScope('example', 'test', () =>
    resolveAppInfrastructure({ ledger: optional }, overrides, 'reports'));
  expect(spec).toMatchObject({ critical: true, internalNetwork: 'simulation' });
});

const invalid = [false, 0, 1, 'false', 'true', null, undefined, [], {}].map(value => ({ value }));
it.each(invalid)('refuses critical=$value in runtime and ecosystem overrides', ({ value }) => {
  const override = { critical: value } as unknown as IServiceOverride;
  const stack = { type: 'local', serviceOverrides: { 'reports/ledger': override } } as const;
  expect(() => defineEcosystem({ apps: [], stacks: { test: stack } })).toThrow(/critical/);
  expect(() => resolveServiceRequirement('ledger', { ...optional, critical: true }, override)).toThrow(/critical/);
  expect(() => resolveServiceRequirement('ledger', optional, { ...override, disabled: true })).toThrow(/critical/);
  expect(() => resolveAppInfrastructure({ ledger: optional }, { ledger: override, 'reports/ledger': required }, 'reports'))
    .toThrow(/critical/);
});

it('checks the committed stack overrides on load, even if the ecosystem masks the stack', async () => {
  const root = await mkdtemp(join(tmpdir(), 'critical-stack-'));
  try {
    const file = join(root, 'omnitron.stacks.json');
    const stacks = { test: { type: 'remote', serviceOverrides: { ledger: required } } } as const;
    await writeFile(file, JSON.stringify(stacks));
    expect(readProjectStacks(file, 'example')).toEqual(stacks);
    expect(defineEcosystem({ apps: [], stacks }).stacks).toEqual(stacks);
    for (const critical of [false, 'true', null]) {
      await writeFile(file, JSON.stringify({ test: { type: 'remote', serviceOverrides: { ledger: { critical } } } }));
      expect(() => resolveProjectStacks({ stacks }, root)).toThrow(/Cannot read stack overrides/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
