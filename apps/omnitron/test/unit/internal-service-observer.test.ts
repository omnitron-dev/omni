import { expect, it, vi } from 'vitest';
import type { IAppDefinition, IEcosystemAppEntry } from '../../src/config/types.js';
import { internalNetworkSpec } from '../../src/infrastructure/internal-network.js';
import type { ResolvedContainer } from '../../src/infrastructure/types.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import { internalServiceObserver, internalServicePlan, internalServiceRequirements } from '../../src/orchestrator/internal-service-observer.js';
import { renderNodeAppConfig } from '../../src/project/node-app-config.js';

const origin = { project: 'sample', stack: 'test' };
const execution = { ...origin, stack: 'deployed' };
const app = 'archive';
const group = 'sandbox';
function service(name: string, network = group): ResolvedContainer {
  const labels = { 'omnitron.project': origin.project, 'omnitron.stack': origin.stack, 'omnitron.app': app,
    'omnitron.managed': 'true', 'omnitron.service': name, 'private.setting': 'not-for-export' };
  return { name: 'sample-test-' + name, image: 'sample:1', environment: { DATA: 'not-for-export' }, restart: 'no',
    command: ['run', 'not-for-export'], labels, ports: [], volumes: [], ...internalNetworkSpec({ name: network, internal: true }, labels) };
}

const serviceDefinition = { ports: {}, env: {}, docker: { image: 'sample:1' } };
const selection = { docker: { network: { name: group, internal: true as const } } };
const definition: IAppDefinition = { name: app, version: '1', processes: [],
  omnitronConfig: { infrastructure: { writer: serviceDefinition, queue: serviceDefinition } } };
const consumer = { releaseId: 'approved', manifestSha256: 'a'.repeat(64), app };
const binding = { releaseId: 'producer', manifestSha256: 'b'.repeat(64), consumer, artifactSha256: 'c'.repeat(64),
  treeSha256: 'd'.repeat(64), entrySha256: 'e'.repeat(64) };
const reading = { group, networkId: '5'.repeat(64), containers: [] };
const overrides = { writer: selection, queue: selection };
const plan = (...desired: ResolvedContainer[]) => internalServicePlan(origin, execution, app, definition, desired, overrides);
function launch(): IEcosystemAppEntry {
  return { name: 'sample/deployed/archive', releaseRoot: '/verified', bootstrap: '/verified/entry.js',
    internalServices: plan(service('writer'), service('queue'))! };
}
const request = () => ({ signal: new AbortController().signal });

it('binds the group revision without carrying command, environment or arbitrary labels', () => {
  const entry = launch();
  const pins = entry.internalServices!.pins;
  expect(pins).toHaveLength(2);
  expect(JSON.stringify(entry)).not.toContain('not-for-export');
  const prior = installedEntryRevision(entry, undefined, '/owner');
  pins[0]!.hash = '3'.repeat(16);
  expect(installedEntryRevision(entry, undefined, '/owner')).not.toEqual(prior);
});

it('rejects a missing owner before launching a process that needs internal services', () => {
  const network = { name: group, internal: true } as const;
  const declared = { ...definition, omnitronConfig: { infrastructure: { writer: { ports: {}, env: {}, docker: { network } } } } };
  expect(() => internalServicePlan(origin, execution, app, declared, [])).toThrow(/Missing owner/);
  expect(() => internalServicePlan(origin, execution, app, declared, [service('writer', 'other')])).toThrow(/Missing owner/);
  expect(internalServicePlan(origin, execution, app, declared, [service('writer')])?.group).toBe(group);
});

it('refuses an installed group with even one member restarted outside the verified launch', () => {
  expect(() => plan(service('writer'), { ...service('queue'), restart: 'always' })).toThrow(/restart/);
});

it('refuses siblings, partial groups and mixed destinations', async () => {
  expect(internalServicePlan(origin, execution, app, definition, [service('unrelated')])).toBeUndefined();
  expect(() => plan(service('queue'), service('unrelated'))).toThrow(/Missing owner/);
  expect(() => plan(service('queue'), service('writer', 'another'))).toThrow(/Missing owner/);
  expect(() => plan(service('queue'), service('writer'), service('unrelated'))).toThrow(/complete/);
  const other = service('writer');
  other.labels['omnitron.stack'] = 'foreign';
  expect(() => plan(other, service('queue'))).toThrow(/complete/);
  const fence = () => () => {};
  await expect(internalServiceObserver({ ...launch(), name: 'another' }, binding, fence)).rejects.toThrow(/scope/);
  await expect(internalServiceObserver(launch(), { ...binding, consumer: { ...consumer, app: 'other' } }, fence)).rejects.toThrow(/scope/);
});

it('delivers only the selected group to a recipient that lacks the original overrides', async () => {
  const selected = internalServiceRequirements(app, { writer: serviceDefinition, queue: serviceDefinition }, overrides);
  const body = renderNodeAppConfig({
    project: origin.project, sourceStack: origin.stack, artifactRoot: '/fixture',
    apps: [{ name: app, bootstrap: 'src/bootstrap.ts' }], artifacts: [{ app, version: '1' }],
    managedServiceGroups: [...selected.map(row => ({ ...row, extra: 'private-value' })),
      { app: 'another', service: 'other', group: 'other' }],
  });
  expect(body).not.toContain('private-value');
  const { default: config } = await import('data:text/javascript;base64,' + Buffer.from(body).toString('base64'));
  const allocation = config.stacks.deployed.managedServiceGroups;
  expect(allocation).toEqual([{ app, service: 'writer', group }, { app, service: 'queue', group }]);
  const deployed = (...members: ResolvedContainer[]) =>
    internalServicePlan(origin, execution, app, definition, members, undefined, allocation);
  expect(deployed(service('writer'), service('queue'))).toEqual(plan(service('writer'), service('queue')));
  expect(() => deployed()).toThrow(/Missing owner/);
  expect(() => deployed(service('writer', 'previous'), service('queue', 'previous'))).toThrow(/Missing owner/);
  expect(() => internalServicePlan(origin, execution, app, undefined, [], undefined, allocation)).toThrow(/Invalid/);
});

it('does not attach to a former private group after switching providers or disabling a service', () => {
  for (const writer of [{ disabled: true }, { external: { host: 'outside', ports: {} } }, { provisioning: 'bareMetal' as const }]) {
    expect(() => internalServicePlan(origin, execution, app, definition, [service('writer')], { writer })).toThrow(/Unexpected member/);
  }
});

it('rechecks each request for the exact consumer and public stack, ignoring selectors from a child', async () => {
  const inspect = vi.fn(async () => reading);
  const owner = launch();
  const observe = (await internalServiceObserver(owner, binding, () => () => {}, inspect))!;
  owner.internalServices!.origin.stack = 'other';
  const extra = { ...request(), stack: 'other', group: 'other' };
  await expect(observe(extra)).resolves.toMatchObject({ ...origin, consumer, observation: reading, workersReady: false });
  await expect(observe(request())).resolves.toMatchObject({ ...origin, consumer });
  expect(inspect).toHaveBeenCalledTimes(3);
  inspect.mockResolvedValueOnce({ ...reading, group: 'changed' });
  await expect(observe(request())).rejects.toThrow(/changed/);
  inspect.mockResolvedValueOnce({ ...reading, networkId: 'f'.repeat(64) });
  await expect(observe(request())).rejects.toThrow(/changed/);
});

it('discards a late observation after restart, stop or loss of the child', async () => {
  const controller = new AbortController();
  let revision = 1;
  const fence = () => {
    const expected = revision;
    return () => { if (revision !== expected) throw Error('retired'); };
  };
  const inspect = vi.fn(async () => { revision++; return reading; });
  await expect(internalServiceObserver(launch(), binding, fence, inspect)).rejects.toThrow(/retired/);
  inspect.mockResolvedValueOnce(reading);
  const observe = (await internalServiceObserver(launch(), binding, fence, inspect))!;
  expect(inspect).toHaveBeenCalledTimes(2);
  inspect.mockClear();
  await expect(observe(request())).rejects.toThrow(/retired/);
  inspect.mockImplementationOnce(async () => { controller.abort(); return reading; });
  await expect(observe(controller)).rejects.toThrow();
  await expect(observe(controller)).rejects.toThrow();
  expect(inspect).toHaveBeenCalledTimes(2);
});
