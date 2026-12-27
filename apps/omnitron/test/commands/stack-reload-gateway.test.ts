import 'reflect-metadata';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { stackReloadGatewayCommand } from '../../src/commands/stack.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import type { CheckoutGatewayReport } from '../../src/shared/dto/services.js';

const client = vi.hoisted(() => ({ service: vi.fn(), disconnect: vi.fn() }));
const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn(), emitSuccess: vi.fn() }));
vi.mock('../../src/daemon/daemon-client.js', async original => ({
  ...await original<typeof import('../../src/daemon/daemon-client.js')>(), createDaemonClient: () => client,
}));
vi.mock('../../src/commands/output.js', () => output);

const scope = { project: 'fixture', stack: 'dev' };
const options = { from: 'a'.repeat(40), to: 'b'.repeat(40) };
const request = { ...scope, sourceCommit: options.from, targetCommit: options.to };
const digest = 'c'.repeat(64);
const preview: CheckoutGatewayReport = {
  protocol: 1, scope, runtime: { project: 'resolved', stack: 'local' }, previous: '1'.repeat(64), current: '2'.repeat(64),
  savedStart: '3'.repeat(64), currentStart: '4'.repeat(64), launch: 'separate-review-required', digest, applied: false,
  containers: [{ name: 'gateway', id: '5'.repeat(64), changed: true }], container: '5'.repeat(64), generation: '6'.repeat(64),
  sourceCommit: options.from, targetCommit: options.to, file: 'lua/check.lua', operation: 'reload',
};
const project = { reloadCheckoutGateway: vi.fn(), revalidateStack: vi.fn(), startStack: vi.fn() };
const audit = { record: vi.fn() };
const rpc = new ProjectRpcService(project as never, audit as never);
const exitCode = process.exitCode;

beforeEach(() => { client.service.mockResolvedValue(rpc); });
afterEach(() => {
  expect(project.revalidateStack).not.toHaveBeenCalled();
  expect(project.startStack).not.toHaveBeenCalled();
  process.exitCode = exitCode;
  vi.clearAllMocks();
});

it('requires admin even for a preview and leaves ordinary revalidation separate', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, 'reloadCheckoutGateway')).toEqual({ roles: ['admin'] });
  await expect(rpc.revalidateStack(request)).rejects.toThrow(/exact revalidation/);
  expect(project.reloadCheckoutGateway).not.toHaveBeenCalled();
});

it.each(['reload', 'adopt'] as const)('previews and confirms exactly one %s, auditing the resolved runtime only on success', async operation => {
  const report = { ...preview, operation };
  const internal = { ...report, contents: 'internal only', runtime: { ...report.runtime, path: '/local' },
    containers: report.containers.map(item => ({ ...item, workers: [1, 2] })) };
  project.reloadCheckoutGateway.mockResolvedValueOnce(internal).mockResolvedValueOnce({ ...internal, applied: true });
  await stackReloadGatewayCommand(scope.project, scope.stack, options);
  expect(client.service).toHaveBeenCalledWith('OmnitronProject');
  expect(project.reloadCheckoutGateway).toHaveBeenCalledExactlyOnceWith(request);
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith(report);
  expect(audit.record).not.toHaveBeenCalled();
  await stackReloadGatewayCommand(scope.project, scope.stack, { ...options, review: digest });
  expect(project.reloadCheckoutGateway).toHaveBeenNthCalledWith(2, { ...request, review: digest });
  expect(output.emitJson).toHaveBeenLastCalledWith({ ...report, applied: true });
  expect(audit.record).toHaveBeenCalledExactlyOnceWith({
    action: 'project.infrastructure.reload-gateway', resourceType: 'project', resourceId: report.runtime.project,
    details: { stack: report.runtime.stack, review: digest, operation, sourceCommit: report.sourceCommit, targetCommit: report.targetCommit,
      file: report.file, container: report.container, generation: report.generation, previous: report.previous, current: report.current, launch: report.launch },
  });
  expect(client.disconnect).toHaveBeenCalledTimes(2);
});

it('shows the exact digest and separate launch requirement in a human preview', async () => {
  project.reloadCheckoutGateway.mockResolvedValueOnce(preview);
  output.emitJson.mockReturnValueOnce(false);
  await stackReloadGatewayCommand(scope.project, scope.stack, options);
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringContaining('lua/check.lua'));
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringContaining('separate review'));
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringContaining('--review ' + digest));
  expect(output.emitSuccess).not.toHaveBeenCalled();
});

it('rejects extra inputs, absent fields, ambiguous commits and malformed reviews at the RPC boundary', async () => {
  for (const change of [
    { project: ' ' }, { stack: 1 }, { file: 'lua/check.lua' }, { operation: 'adopt' }, { force: true }, { target: [] },
    { sourceCommit: 'HEAD' }, { sourceCommit: options.from.toUpperCase() }, { targetCommit: options.from },
    { targetCommit: [options.to] }, { targetCommit: options.to + '1' }, { review: null }, { review: '' },
    { review: digest.toUpperCase() }, { review: [digest] },
  ]) await expect(rpc.reloadCheckoutGateway({ ...request, ...change } as never)).rejects.toThrow(/exact gateway review/);
  await expect(rpc.reloadCheckoutGateway(scope as never)).rejects.toThrow(/exact gateway review/);
  expect(project.reloadCheckoutGateway).not.toHaveBeenCalled();
  expect(audit.record).not.toHaveBeenCalled();
});

it('rejects malformed input before contacting the daemon', async () => {
  for (const change of [{ from: 'main' }, { to: options.from }, { review: '' }])
    await stackReloadGatewayCommand(scope.project, scope.stack, { ...options, ...change });
  expect(client.service).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('never falls back on an older backend and never resends a lost confirmation', async () => {
  project.reloadCheckoutGateway.mockRejectedValueOnce(Error("Unknown member: 'reloadCheckoutGateway'"))
    .mockRejectedValueOnce(Object.assign(Error('Socket closed'), { code: 'ECONNRESET', details: { contents: 'private' } }));
  await stackReloadGatewayCommand(scope.project, scope.stack, options);
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('does not support'));
  await stackReloadGatewayCommand(scope.project, scope.stack, { ...options, review: digest });
  expect(output.emitError).toHaveBeenLastCalledWith(expect.stringContaining('without --review'), { outcome: 'unknown' });
  expect(project.reloadCheckoutGateway).toHaveBeenCalledTimes(2);
  expect(client.disconnect).toHaveBeenCalledTimes(2);
  expect(audit.record).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('does not report success for a mismatched or missing confirmation', async () => {
  const reloadCheckoutGateway = vi.fn();
  client.service.mockResolvedValue({ reloadCheckoutGateway });
  for (const change of [{ applied: false }, { sourceCommit: options.to }, { digest: '7'.repeat(64) }, { scope: preview.runtime }, { file: [preview.file] }]) {
    reloadCheckoutGateway.mockResolvedValueOnce({ ...preview, applied: true, ...change });
    await stackReloadGatewayCommand(scope.project, scope.stack, { ...options, review: digest });
  }
  expect(output.emitError).toHaveBeenCalledTimes(5);
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(output.emitSuccess).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
