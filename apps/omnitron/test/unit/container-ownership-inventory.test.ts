import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ execute: vi.fn(), inspect: vi.fn() }));
vi.mock('@xec-sh/core', () => ({ ExecutionEngine: class {
  execute = native.execute;
  async dispose() {}
} }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFile: native.inspect,
}));
import { inspectStackContainerOwnership, inspectStackContainers, listManagedContainers } from '../../src/infrastructure/container-runtime.js';
import { HostIngressService } from '../../src/infrastructure/host-ingress.service.js';
import { DockerHealthIndicator } from '../../src/monitoring/docker-health.indicator.js';

const scope = { project: 'example', stack: 'dev' };
const database = { ...scope, id: 'a'.repeat(64), name: 'example-dev-db', managed: 'true' };
const unrelated = { id: 'b'.repeat(64), name: 'unrelated', managed: '', project: '', stack: '' };
const otherStack = { ...database, id: 'c'.repeat(64), name: 'example-test-db', stack: 'test' };

beforeEach(() => {
  vi.resetAllMocks();
  native.execute.mockResolvedValue({ stdout: [unrelated, otherStack, database].map(row => JSON.stringify(row)).join('\n') });
});

it('never starts a late native inspection when the health check expires during the listing', async () => {
  const controller = new AbortController();
  native.execute.mockImplementationOnce(async () => {
    controller.abort();
    return { stdout: JSON.stringify(database) };
  });
  native.inspect.mockImplementation((_bin, _args, _options, done) => done(null, { stdout: '[]' }));
  const result = await new DockerHealthIndicator(() => null).check(controller.signal);
  expect(result.status).toBe('unhealthy');
  expect(native.inspect).not.toHaveBeenCalled();
  expect(native.execute.mock.calls[0]![0].signal).toBe(controller.signal);
});

it('propagates cancellation to an active inspect and refuses a late empty inventory', async () => {
  const controller = new AbortController();
  const indicator = new DockerHealthIndicator(() => null);
  native.inspect.mockImplementationOnce((_bin, _args, _options, done) => {
    controller.abort();
    done(new Error('cancelled'));
  });
  expect((await indicator.check(controller.signal)).status).toBe('unhealthy');
  expect(native.inspect.mock.calls[0]![2].signal).toBe(controller.signal);
  const next = new AbortController();
  native.execute.mockImplementationOnce(async () => {
    next.abort();
    return { stdout: '' };
  });
  expect((await indicator.check(next.signal)).status).toBe('unhealthy');
  await indicator.check(next.signal);
  expect(native.execute).toHaveBeenCalledTimes(2);
  expect(native.inspect).toHaveBeenCalledOnce();
});

it('reviews a stack from the ownership listing even when an unrelated native inspection would hang', async () => {
  await expect(inspectStackContainers(scope)).resolves.toEqual([{ id: database.id, name: database.name }]);
  expect(native.execute).toHaveBeenCalledOnce();
  expect(native.execute.mock.calls[0]![0].args).toEqual(expect.arrayContaining(['-a', '--no-trunc', 'label=omnitron.project=example', 'label=omnitron.stack=dev']));
  expect(native.inspect).not.toHaveBeenCalled();
});

it('checks retired identities against the entire engine but only returns scoped removal targets', async () => {
  const ingress = new HostIngressService();
  const retained = vi.spyOn(ingress, 'retainedOrigin').mockImplementation(async (_, read) => {
    expect(await read!()).toEqual([unrelated, otherStack, database].map(({ id, name }) => ({ id, name })));
    return null;
  });
  const result = await inspectStackContainerOwnership(scope, [], ingress, 'teardown');
  expect(retained).toHaveBeenCalledOnce();
  expect(result).toEqual({ containers: [{ id: database.id, name: database.name }] });
  expect(native.execute).toHaveBeenCalledOnce();
  expect(native.execute.mock.calls[0]![0].args).not.toContain('--filter');
  expect(native.inspect).not.toHaveBeenCalled();
});

it('checks declared names against foreign and unmanaged owners before planning any container operation', async () => {
  await expect(inspectStackContainers(scope, [unrelated.name])).rejects.toThrow('unmanaged');
  await expect(inspectStackContainers(scope, [otherStack.name])).rejects.toThrow('another allocation');
  expect(native.execute.mock.calls[0]![0].args).not.toContain('--filter');
  expect(native.inspect).not.toHaveBeenCalled();
});

it('inspects only managed IDs and refuses a partial observation in strict mode', async () => {
  native.inspect.mockImplementation((_bin, args: string[], _options, done) => {
    expect(args).toEqual(['inspect', otherStack.id, database.id]);
    done(null, { stdout: JSON.stringify([{ Id: database.id, Name: '/' + database.name, Config: { Labels: { 'omnitron.managed': 'true' } } }]) });
  });
  await expect(listManagedContainers({ orThrow: true })).rejects.toThrow('inventory changed');
  expect(native.inspect).toHaveBeenCalledOnce();
});

it('polls only the requested stack and rejects changed ownership on the final inspection', async () => {
  const labels = { 'omnitron.managed': 'true', 'omnitron.project': scope.project, 'omnitron.stack': scope.stack };
  native.inspect.mockImplementation((_bin, args: string[], _options, done) => {
    expect(args).toEqual(['inspect', database.id]);
    done(null, { stdout: JSON.stringify([{ Id: database.id, Name: '/' + database.name, Config: { Labels: labels } }]) });
  });
  const read = () => listManagedContainers({ scope, orThrow: true });
  expect(await read()).toMatchObject([{ ...scope, containerId: database.id }]);
  expect(native.execute.mock.calls[0]![0].args).toEqual(expect.arrayContaining(['label=omnitron.stack=dev', 'label=omnitron.project=example']));
  labels['omnitron.stack'] = 'another';
  await expect(read()).rejects.toThrow('scope changed');
});

it('reports an unavailable native inventory separately from an empty one', async () => {
  native.execute.mockRejectedValueOnce(Error('engine unavailable')).mockResolvedValueOnce({ stdout: '' });
  await expect(inspectStackContainers(scope)).rejects.toThrow('engine unavailable');
  await expect(inspectStackContainers(scope)).resolves.toEqual([]);
  expect(native.inspect).not.toHaveBeenCalled();
});

it('reads Console exit evidence only on request from the same native inventory', async () => {
  const name = 'example-proxy';
  native.execute.mockResolvedValue({ stdout: JSON.stringify({ id: database.id, name, managed: 'true' }) });
  const state = { Status: 'exited', ExitCode: 137, FinishedAt: '2026-01-01T00:00:00Z', OOMKilled: false, Error: '' };
  const labels = { 'omnitron.managed': 'true', 'omnitron.service': 'omnitron-nginx' };
  native.inspect.mockImplementation((_bin, _args, _options, done) => done(null, { stdout: JSON.stringify([{
    Id: database.id, Name: '/' + name, Config: { Labels: labels }, State: state,
    Mounts: [{ Source: '/example/config', Destination: '/etc/nginx/nginx.conf', Type: 'bind', RW: false }],
  }]) }));
  const [ordinary] = await listManagedContainers({ orThrow: true });
  expect(ordinary?.mounts).toBeUndefined();
  expect(ordinary?.exit).toBeUndefined();
  const read = () => listManagedContainers({ orThrow: true, consoleEvidence: true });
  expect(await read()).toMatchObject([{ exit: { code: 137, finishedAt: state.FinishedAt, engineError: false, oomKilled: false },
    mounts: [{ source: '/example/config', target: '/etc/nginx/nginx.conf', type: 'bind', readOnly: true }] }]);
  state.OOMKilled = true;
  state.Error = 'failure';
  expect(await read()).toMatchObject([{ exit: { oomKilled: true, engineError: true } }]);
  expect(native.inspect).toHaveBeenCalledTimes(3);
});
