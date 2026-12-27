'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  validateKnowledgeGraph,
  validateKnowledgeLocation,
  type KnowledgeGraphData,
  type KnowledgeLocation,
  type KnowledgeSelection,
} from './model.js';
import type { KnowledgeViewport } from './viewport.js';

export interface KnowledgeNeighborhoodRequest {
  graphId: string;
  focus?: KnowledgeSelection;
  visibleBudget: number;
  revision?: string | number;
  signal: AbortSignal;
}

export interface KnowledgeNavigationOptions {
  /** Seed the first visit. Remount the owner on a change of session or collection. */
  initial: KnowledgeLocation;
  loadNeighborhood: (request: KnowledgeNeighborhoodRequest) => Promise<KnowledgeGraphData>;
  visibleBudget?: number;
  /** Change to invalidate the current result when data or permissions change. */
  revision?: string | number;
}

export interface KnowledgeNavigation {
  /** The request center is independent of the local selection in the loaded result. */
  graphId: string;
  focus?: KnowledgeSelection;
  status: 'loading' | 'ready' | 'error';
  canGoBack: boolean;
  canGoForward: boolean;
  open: (location: KnowledgeLocation) => void;
  back: () => void;
  forward: () => void;
  reload: () => void;
}

interface Visit {
  location: KnowledgeLocation;
  selection?: KnowledgeSelection;
  viewport?: KnowledgeViewport;
}

function visit(location: KnowledgeLocation): Visit {
  validateKnowledgeLocation(location);
  const { graphId, focus, viewport } = location;
  return { location: { graphId, focus }, selection: focus, viewport };
}

const empty: KnowledgeGraphData = { entities: [], relations: [] };

/** Spread the result onto KnowledgeGraph. History retains identities and camera
 * coordinates only. Every visit, including Back and Forward, asks the host for
 * a fresh projection, with no re-fetch for a gesture or a local selection. */
export function useKnowledgeNavigation({
  initial,
  loadNeighborhood,
  visibleBudget = 300,
  revision,
}: KnowledgeNavigationOptions) {
  if (!Number.isSafeInteger(visibleBudget) || visibleBudget < 1) throw Error('invalid_graph_budget');
  const [history, setHistory] = useState(() => ({
    past: [] as Visit[],
    current: visit(initial),
    future: [] as Visit[],
  }));
  const { current, past, future } = history;
  const { graphId, focus } = current.location;
  // A visit token must differ even for A -> B -> A with the same graph IDs.
  const request = useMemo(
    () => ({ location: current.location, visibleBudget, revision }),
    [current.location, visibleBudget, revision]
  );
  // Back and Forward restore a location by reference. Only the latest committed
  // projection can accept gestures, even when the same location returns.
  const activeRequest = useRef(request);
  useLayoutEffect(() => {
    activeRequest.current = request;
  }, [request]);
  const [response, setResponse] = useState<{ request: typeof request; data?: KnowledgeGraphData }>();
  const loader = useRef(loadNeighborhood);
  useEffect(() => {
    loader.current = loadNeighborhood;
  }, [loadNeighborhood]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const data = await loader.current({ graphId, focus, visibleBudget, revision, signal });
        if (signal.aborted) return;
        validateKnowledgeGraph(data);
        setResponse({ request, data });
      } catch {
        if (!signal.aborted) setResponse({ request });
      }
    }
    void load();
    return () => controller.abort();
  }, [request, graphId, focus, visibleBudget, revision]);

  const update = useCallback(
    (change: Partial<Visit>) => {
      if (request !== activeRequest.current) return;
      setHistory((state) =>
        state.current.location === request.location ? { ...state, current: { ...state.current, ...change } } : state
      );
    },
    [request]
  );
  const onSelect = useCallback((selection?: KnowledgeSelection) => update({ selection }), [update]);
  const onViewportChange = useCallback((viewport: KnowledgeViewport) => update({ viewport }), [update]);

  const data = response?.request === request ? response.data : undefined;
  const navigation: KnowledgeNavigation = {
    graphId,
    focus,
    status: response?.request !== request ? 'loading' : data ? 'ready' : 'error',
    canGoBack: past.length > 0,
    canGoForward: future.length > 0,
    open: (location) => {
      const next = visit(location);
      setHistory((state) => ({ past: [...state.past, state.current], current: next, future: [] }));
    },
    back: () =>
      setHistory((state) =>
        state.past.length
          ? { past: state.past.slice(0, -1), current: state.past.at(-1)!, future: [state.current, ...state.future] }
          : state
      ),
    forward: () =>
      setHistory((state) =>
        state.future.length
          ? { past: [...state.past, state.current], current: state.future[0], future: state.future.slice(1) }
          : state
      ),
    reload: () => update({ location: { ...current.location } }),
  };

  return {
    navigation,
    data: data ?? empty,
    selection: current.selection ?? null,
    viewport: current.viewport,
    visibleBudget,
    onSelect,
    onViewportChange,
  };
}
