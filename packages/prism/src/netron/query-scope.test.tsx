import { act, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import {
  AuthenticationClient, createMultiBackendClient, MultiBackendProvider, NoopTokenStorage,
  QueryCapacityError, type QueryLimits, useNetronQuery,
} from './index.js';

it('shares one catalog read per access scope and refuses excess reads through the Prism API', async () => {
  const auth = new AuthenticationClient({
    storage: new NoopTokenStorage(), autoRefresh: false,
    crossTabSync: { enabled: false }, inactivityConfig: { timeout: 0 },
  });
  auth.setToken('first');
  const client = createMultiBackendClient({
    baseUrl: 'https://gateway.example.test',
    backends: { main: { path: '/main', auth }, storage: { path: '/storage', auth } },
  });
  const limits: QueryLimits = { maxConcurrent: 1, maxQueued: 0 };
  const requests: { signal: AbortSignal; reply: (value: string) => void }[] = [];
  const load = ({ signal }: { signal: AbortSignal }) =>
    new Promise<string>(reply => requests.push({ signal, reply }));

  function Catalog({ name }: { name: string }) {
    const { data, error } = useNetronQuery({
      queryKey: ['permissions', name], queryFn: load, staleTime: Infinity, keepPreviousData: true,
    });
    return <output>{error instanceof QueryCapacityError ? 'busy' : data ?? 'pending'}</output>;
  }
  const tree = (scope: string) => (
    <MultiBackendProvider client={client} autoConnect={false} cacheOptions={limits} cacheScope={scope}>
      <Catalog name="shared" />
      <Catalog name="shared" />
      <Catalog name="other" />
    </MultiBackendProvider>
  );

  const view = render(tree('org-a'));
  try {
    await screen.findByText('busy');
    expect(requests).toHaveLength(1);
    await act(async () => requests[0]!.reply('first catalog'));
    expect(screen.getAllByText('first catalog')).toHaveLength(2);

    view.rerender(tree('org-b'));
    expect(screen.queryByText('first catalog')).toBeNull();
    await screen.findByText('busy');
    expect(requests).toHaveLength(2);
    await act(async () => auth.setToken('second'));
    expect(requests[1]!.signal.aborted).toBe(true);
    await screen.findByText('busy');
    expect(requests).toHaveLength(3);
    await act(async () => {
      requests[2]!.reply('second catalog');
      requests[1]!.reply('late result');
    });
    expect(screen.getAllByText('second catalog')).toHaveLength(2);
    expect(screen.queryByText('late result')).toBeNull();
    expect(requests).toHaveLength(3);
  } finally {
    view.unmount();
    await client.destroy();
    auth.destroy();
  }
});
