import { afterEach, expect, it, vi } from 'vitest';
import { observeManagedSupervision } from '../../src/daemon/execution-launcher.js';
import type { ManagedRuntime } from '../../src/daemon/managed-runtime.js';

const connect = vi.hoisted(() => vi.fn());
vi.mock('../../src/daemon/private-control-client.js', async original => ({
  ...await original<typeof import('../../src/daemon/private-control-client.js')>(), privateControlClient: connect,
}));
const config = { directory: '/fixture', owner: { unit: 'owner.service', label: 'owner' },
  backend: { unit: 'backend.service', label: 'backend' } } as ManagedRuntime;
afterEach(() => { vi.restoreAllMocks(); connect.mockReset(); });

it('serves status immediately during the private read and reuses the parent’s own reply', async () => {
  const pending = Promise.withResolvers<unknown>();
  const close = vi.fn();
  connect.mockResolvedValue({ service: { status: () => pending.promise }, close });
  const current = observeManagedSupervision(config, process.ppid);
  expect(current()).toMatchObject({ guardianPid: process.ppid });
  expect(current()).not.toHaveProperty('guardianVersion');
  const build = { commit: 'c'.repeat(40), dirty: false, builtAt: '2026-01-03T01:02:03Z' };
  pending.resolve({ pid: process.ppid, version: '1.2.3', build });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(current()).toMatchObject({ guardianVersion: '1.2.3', guardianBuild: build });
  expect(connect).toHaveBeenCalledTimes(1);
});

it('discards a different PID and retries after a bounded delay; older replies carry no guessed version', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const close = vi.fn();
  const status = vi.fn().mockResolvedValueOnce({ pid: process.ppid + 1, version: 'wrong' }).mockResolvedValue({ pid: process.ppid });
  connect.mockResolvedValue({ service: { status }, close });
  const current = observeManagedSupervision(config, process.ppid);
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(current()).not.toHaveProperty('guardianVersion');
  expect(connect).toHaveBeenCalledTimes(1);
  now.mockReturnValue(31_000);
  current();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  now.mockReturnValue(62_000);
  expect(current()).not.toHaveProperty('guardianVersion');
  expect(connect).toHaveBeenCalledTimes(2);
});
