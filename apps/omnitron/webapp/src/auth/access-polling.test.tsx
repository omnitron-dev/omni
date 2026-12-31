// @vitest-environment happy-dom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { usePolledResource, usePollingEffect } from 'src/hooks/use-polled-resource';
import { changeAppOperation, useProjectStore } from 'src/stores/project.store';
import { ConsoleAccessProvider, useAccess } from './access';

const { describeAccess, listStacks } = vi.hoisted(() => ({ describeAccess: vi.fn(), listStacks: vi.fn() }));
vi.mock('src/netron/client', () => ({
  access: { describe: describeAccess },
  project: { listStacks },
}));
vi.mock('./store', () => ({
  useAuthStore: () => ({ id: 'reader', role: 'viewer' }),
}));

it('installs inventory grants before the first child poll and retires them on revocation', async () => {
  const snapshot = (allowed: boolean) => ({
    userId: 'reader', role: 'viewer', roles: [],
    capabilities: [{ service: 'OmnitronProject', method: 'listStacks', allowed, conditional: false, roles: ['viewer'] }],
  });
  describeAccess.mockResolvedValueOnce(snapshot(true)).mockResolvedValueOnce(snapshot(false)).mockResolvedValueOnce(snapshot(true));
  listStacks.mockResolvedValue([]);
  const inventory = () => useProjectStore.getState();
  const view = renderHook(() => {
    const { can, refresh } = useAccess();
    usePollingEffect(() => void inventory().fetchStacks('sample'), {
      intervalMs: 60_000, enabled: can('OmnitronProject.listStacks'),
    });
    return refresh;
  }, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <MemoryRouter><ConsoleAccessProvider>{children}</ConsoleAccessProvider></MemoryRouter>
    ),
  });
  await waitFor(() => expect(inventory().stacksByProject.sample).toEqual([]));
  expect(listStacks).toHaveBeenCalledOnce();
  await act(async () => { await view.result.current(); });
  expect(inventory().stacksByProject.sample).toBeUndefined();
  expect(await inventory().fetchStacks('sample')).toBeNull();
  expect(listStacks).toHaveBeenCalledOnce();
  await act(async () => { await view.result.current(); });
  expect(listStacks).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(await inventory().fetchStacks('sample')).toBeNull();
  expect(listStacks).toHaveBeenCalledTimes(2);
});

it('loses grants on an access timeout without releasing unresolved commands for that session', async () => {
  const reader = { userId: 'reader', role: 'viewer', roles: [], capabilities: [] };
  describeAccess.mockResolvedValueOnce(reader).mockRejectedValueOnce(Error('timeout')).mockResolvedValueOnce(reader);
  const view = renderHook(useAccess, { wrapper: ({ children }: { children: ReactNode }) =>
    <MemoryRouter><ConsoleAccessProvider>{children}</ConsoleAccessProvider></MemoryRouter> });
  await waitFor(() => expect(view.result.current.snapshot).toEqual(reader));
  const name = 'sample/dev/api';
  changeAppOperation(name, undefined, { action: 'stop', state: 'unconfirmed' });
  await act(async () => { await view.result.current.refresh(); });
  expect(view.result.current.snapshot).toBeNull();
  await act(async () => { await view.result.current.refresh(); });
  expect(view.result.current.snapshot).toEqual(reader);
  expect(useProjectStore.getState().appOperations.has(name)).toBe(true);
  view.unmount();
  expect(useProjectStore.getState().appOperations.has(name)).toBe(false);
});

it('uses the latest committed error formatter without restarting the reader', async () => {
  const fetcher = vi.fn(async () => { throw new Error('offline'); });
  const view = renderHook((custom: boolean) => usePolledResource(fetcher, {
    intervalMs: null, ...(custom && { describeError: () => 'custom' }),
  }), { initialProps: false });
  await waitFor(() => expect(view.result.current.error).toBe('offline'));
  view.rerender(true);
  await act(async () => { await view.result.current.refresh(); });
  expect(view.result.current.error).toBe('custom');
  view.rerender(false);
  await act(async () => { await view.result.current.refresh(); });
  expect(view.result.current.error).toBe('offline');
  expect(fetcher).toHaveBeenCalledTimes(3);
});
