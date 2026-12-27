import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { entityNodeId, relationNodeId, type KnowledgeSelection } from './model.js';

/** Canvas pixels = graph coordinates * zoom + (x, y). */
export interface KnowledgeViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface KnowledgeViewportOptions {
  /** Controlled transform. Echo onViewportChange to accept gestures and anchor corrections. */
  viewport?: KnowledgeViewport;
  /** Seed the uncontrolled transform instead of fitting the first measured projection. */
  defaultViewport?: KnowledgeViewport;
  onViewportChange?: (viewport: KnowledgeViewport) => void;
  /** Pin this object's layout origin during a relayout. Defaults to the selection. Pass null to disable. */
  viewportAnchor?: KnowledgeSelection | null;
  minZoom?: number;
  maxZoom?: number;
}

interface PositionedNode {
  id: string;
  position: { x: number; y: number };
}

function same(a: KnowledgeViewport | undefined, b: KnowledgeViewport) {
  return a?.zoom === b.zoom && a.x === b.x && a.y === b.y;
}

function validate(view: KnowledgeViewport) {
  if (![view.x, view.y, view.zoom].every(Number.isFinite) || view.zoom <= 0) throw Error('invalid_graph_viewport');
}

export function useGraphViewport(
  { viewport, defaultViewport, onViewportChange, viewportAnchor, minZoom = 0.1, maxZoom = 2 }: KnowledgeViewportOptions,
  previous: readonly PositionedNode[],
  nodes: readonly PositionedNode[]
) {
  if (!Number.isFinite(minZoom) || !Number.isFinite(maxZoom) || minZoom <= 0 || maxZoom < minZoom)
    throw Error('invalid_graph_zoom_limits');
  const [local, setLocal] = useState(defaultViewport);
  const value = viewport ?? local;
  if (value) validate(value);
  const zoom = Math.max(minZoom, Math.min(maxZoom, value?.zoom ?? 1));
  const view = useMemo(() => (value && value.zoom !== zoom ? { ...value, zoom } : value), [value, zoom]);
  const prior = useRef(view);
  const proposal = useRef<KnowledgeViewport | undefined>(undefined);
  const change = useCallback(
    (next: KnowledgeViewport) => {
      validate(next);
      if (same(view, next)) return;
      proposal.current = next;
      if (!viewport) setLocal(next);
      onViewportChange?.(next);
    },
    [view, viewport, onViewportChange]
  );

  useLayoutEffect(() => {
    // An explicit history restore wins over anchoring. An accepted wheel or pinch
    // proposal may itself change the projection in the same React commit.
    const restored = view && !same(prior.current, view) && !same(proposal.current, view);
    prior.current = view;
    proposal.current = undefined;
    if (!viewportAnchor || !view || restored || previous === nodes) return;
    const id = viewportAnchor.type === 'entity' ? entityNodeId(viewportAnchor.id) : relationNodeId(viewportAnchor.id);
    const from = previous.find((node) => node.id === id)?.position;
    const to = nodes.find((node) => node.id === id)?.position;
    if (!from || !to || (from.x === to.x && from.y === to.y)) return;
    change({
      x: view.x + (from.x - to.x) * view.zoom,
      y: view.y + (from.y - to.y) * view.zoom,
      zoom: view.zoom,
    });
  }, [previous, nodes, viewportAnchor, view, change]);

  return { viewport: view, onViewportChange: change, minZoom, maxZoom };
}
