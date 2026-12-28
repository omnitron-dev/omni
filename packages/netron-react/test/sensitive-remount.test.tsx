import { StrictMode, useLayoutEffect, useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import { MultiBackendProvider, useSensitiveQuery } from '../src/index.js';

let client: MultiBackendClient;
const reads: { resolve: (value: string) => void; reject: (reason: Error) => void }[] = [];
const commits: string[][] = [[], []];

beforeEach(() => {
  reads.length = 0;
  for (const history of commits) history.length = 0;
  client = new MultiBackendClient({ baseUrl: 'https://example.invalid', backends: { site: { path: '/' } } });
});

afterEach(async () => {
  cleanup();
  await client.destroy();
});

function Reader({ staleTime, index }: { staleTime: number; index: number }) {
  const output = useRef<HTMLOutputElement>(null);
  const result = useSensitiveQuery<string>({
    queryKey: ['seat'],
    staleTime,
    queryFn: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
  });
  // A passive effect can erase a stale result before rerender() returns.
  // Observe the committed DOM, avoiding uncommitted StrictMode renders.
  useLayoutEffect(() => {
    commits[index]!.push(output.current!.textContent ?? '');
  });
  return <output ref={output}>{result.data ?? (result.isError ? 'missing' : '-')}</output>;
}

function tree(count: number, staleTime: number, key = 'original') {
  return (
    <StrictMode>
      <MultiBackendProvider client={client} cacheScope="same" autoConnect={false}>
        {Array.from({ length: count }, (_, i) => (
          <Reader key={`${key}:${i}`} index={i} staleTime={staleTime} />
        ))}
      </MultiBackendProvider>
    </StrictMode>
  );
}

for (const count of [1, 2]) {
  for (const staleTime of [0, Infinity]) {
    it.each(['immediate', 'next tick', 'replace React key'])(
      `protects the first commit after the last reader leaves (readers=${count}, staleTime=${staleTime}, %s)`,
      async (when) => {
        const view = render(tree(count, staleTime));
        await act(async () => { reads[0]!.resolve('A'); });
        expect(view.container.textContent).toBe('A'.repeat(count));

        // The provider, scope and query key stay fixed. A changed React key
        // replaces the reader(s) directly without a separate empty commit.
        const replace = when === 'replace React key';
        if (!replace) {
          view.rerender(tree(0, staleTime));
          expect(view.container.textContent).toBe('');
          if (when === 'next tick') await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        }
        for (const history of commits) history.length = 0;
        view.rerender(tree(count, staleTime, replace ? 'replacement' : 'original'));
        for (const history of commits.slice(0, count)) expect(history[0]).toBe('-');
        expect(view.container.textContent).toBe('-'.repeat(count));
        await act(async () => {});
        expect(view.container.textContent).toBe('-'.repeat(count));
        expect(reads).toHaveLength(2);
        await act(async () => { reads[1]!.reject(Object.assign(new Error('missing'), { status: 404 })); });
        expect(view.container.textContent).toBe('missing'.repeat(count));
        expect(commits.flat()).not.toContain('A');
        expect(reads).toHaveLength(2);
      },
    );
  }
}

it('retains fresh data when a second reader subscribes alongside a live reader', async () => {
  const view = render(tree(1, Infinity));
  await act(async () => { reads[0]!.resolve('A'); });
  expect(view.container.textContent).toBe('A');
  commits[0]!.length = 0;
  view.rerender(tree(2, Infinity));
  await act(async () => {});
  expect(view.container.textContent).toBe('AA');
  expect(commits[0]).not.toContain('-');
  expect(reads).toHaveLength(1);
});
