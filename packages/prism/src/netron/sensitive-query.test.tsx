import { act, render } from '@testing-library/react';
import { useSensitiveQuery } from '@omnitron-dev/netron-react';
import { expect, expectTypeOf, it } from 'vitest';
import {
  createMultiBackendClient, MultiBackendProvider, type SensitiveQueryOptions, useNetronSensitiveQuery,
} from './index.js';

it('exposes the same sensitive reader and refreshes once through the Prism provider after page restoration', async () => {
  expect(useNetronSensitiveQuery).toBe(useSensitiveQuery);
  const client = createMultiBackendClient({
    baseUrl: 'https://gateway.example.test', backends: { main: { path: '/main' } },
  });
  const calls: { signal: AbortSignal; reply: (label: string) => void }[] = [];
  const options: SensitiveQueryOptions<string> = {
    queryKey: ['account', 'label'], isSessionActive: () => true, staleTime: Infinity,
    queryFn: ({ signal }) => new Promise(resolve => calls.push({ signal, reply: resolve })),
  };
  function Account() {
    const { data } = useNetronSensitiveQuery(options);
    expectTypeOf(data).toEqualTypeOf<string | undefined>();
    return <output>{data ?? '-'}</output>;
  }
  const view = render(
    <MultiBackendProvider client={client} autoConnect={false} cacheScope="reader">
      <Account /><Account />
    </MultiBackendProvider>
  );
  try {
    expect(calls).toHaveLength(1);
    await act(async () => calls[0]!.reply('A'));
    expect(view.container.textContent).toBe('AA');
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
      expect(view.container.textContent).toBe('--');
    });
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(calls).toHaveLength(2);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(calls[1]!.signal.aborted).toBe(true);
    await act(async () => calls[1]!.reply('late'));
    expect(view.container.textContent).toBe('--');
  } finally {
    view.unmount();
    await client.destroy();
  }
});
