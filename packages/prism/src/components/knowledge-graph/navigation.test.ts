import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useKnowledgeNavigation, type KnowledgeNeighborhoodRequest } from './navigation.js';
import type { KnowledgeGraphData } from './model.js';

it('ignores late selection and camera events after Back, Forward and a change of revision or budget', async () => {
  const focus = { type: 'entity', id: 'point' } as const;
  const viewport = { x: 12, y: 7, zoom: 1.5 };
  const { result, rerender } = renderHook(
    ({ revision, visibleBudget }) =>
      useKnowledgeNavigation({
        initial: { graphId: 'A', focus, viewport },
        revision,
        visibleBudget,
        loadNeighborhood: async () => ({ entities: [{ id: focus.id, label: 'Point', kind: 'claim' }], relations: [] }),
      }),
    { initialProps: { revision: 1, visibleBudget: 5 } }
  );
  const ready = () => waitFor(() => expect(result.current.navigation.status).toBe('ready'));
  const replay = (old: typeof result.current) => {
    act(() => {
      old.onSelect(undefined);
      old.onViewportChange({ x: 99, y: 1, zoom: 2 });
    });
    expect(result.current.selection).toEqual(focus);
    expect(result.current.viewport).toEqual(viewport);
  };
  await ready();
  const first = result.current;
  act(() => result.current.navigation.open({ graphId: 'B', focus, viewport }));
  await ready();
  const second = result.current;
  act(() => result.current.navigation.back());
  await ready();
  replay(first);
  act(() => result.current.navigation.forward());
  await ready();
  replay(second);
  const priorRevision = result.current;
  rerender({ revision: 2, visibleBudget: 5 });
  await ready();
  replay(priorRevision);
  const priorBudget = result.current;
  rerender({ revision: 2, visibleBudget: 6 });
  await ready();
  replay(priorBudget);
  act(() => {
    result.current.onSelect(undefined);
    result.current.onViewportChange({ ...viewport, x: 31 });
  });
  expect(result.current.selection).toBeNull();
  expect(result.current.viewport?.x).toBe(31);
});

it('aborts superseded requests, isolates visits even for repeated IDs and drops forward history on a new branch', async () => {
  const pending: {
    request: KnowledgeNeighborhoodRequest;
    resolve: (data: KnowledgeGraphData) => void;
    reject: (error: Error) => void;
  }[] = [];
  const initial = { graphId: 'A' };
  const { result, rerender, unmount } = renderHook(
    (visibleBudget: number) =>
      useKnowledgeNavigation({
        initial,
        visibleBudget,
        loadNeighborhood: (request) => new Promise((resolve, reject) => pending.push({ request, resolve, reject })),
      }),
    { initialProps: 12 }
  );
  expect(result.current.navigation.status).toBe('loading');
  act(() => result.current.navigation.open({ graphId: 'B' }));
  expect(pending[0].request.signal.aborted).toBe(true);
  act(() => result.current.navigation.back());
  expect(pending[1].request.signal.aborted).toBe(true);
  expect(result.current.navigation.canGoForward).toBe(true);
  const latest = { entities: [{ id: 'a', label: 'Latest', kind: 'claim' }], relations: [] };
  await act(async () => pending[2].resolve(latest));
  // This provider ignored AbortSignal and returned the original A last.
  await act(async () => {
    pending[1].reject(new Error('expired'));
    pending[0].resolve({ entities: [], relations: [] });
  });
  expect(result.current.data).toBe(latest);
  expect(result.current.navigation.status).toBe('ready');
  act(() => result.current.navigation.open({ graphId: 'C' }));
  expect(result.current.navigation.canGoForward).toBe(false);
  expect(result.current.data.entities).toHaveLength(0);
  rerender(9);
  expect(pending[3].request.signal.aborted).toBe(true);
  expect(pending[4].request.visibleBudget).toBe(9);
  unmount();
  expect(pending[4].request.signal.aborted).toBe(true);
});
