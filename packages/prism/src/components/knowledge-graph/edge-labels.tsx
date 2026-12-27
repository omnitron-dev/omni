import { ZoomInIcon, ZoomOutIcon } from '../../icons/controls.js';
import {
  createContext,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react';
import {
  Controls,
  ControlButton,
  EdgeLabelRenderer,
  getViewportForBounds,
  useNodes,
  useNodesInitialized,
  useReactFlow,
  useViewportStore,
} from '@xyflow/react';
import Box from '@mui/material/Box';
import { FitViewIcon as FitScreenIcon } from '../../icons/controls.js';
import { EdgeLabelStore } from './label-store.js';
import type { KnowledgeViewport } from './viewport.js';
import { enclosingRect, placeEdgeLabels, type LabelAnchor, type LabelRect } from './label-layout.js';

export const EdgeLabelsContext = createContext<EdgeLabelStore | null>(null);
export function useEdgeLabel(anchor: LabelAnchor | undefined) {
  const store = useContext(EdgeLabelsContext);
  const { id, text, x, y } = anchor ?? {};
  useLayoutEffect(() => {
    if (!store || id === undefined || text === undefined || x === undefined || y === undefined) return undefined;
    store.set({ id, text, x, y });
    return () => store.remove(id);
  }, [store, id, text, x, y]);
}
type Size = { width: number; height: number };
function MeasuredLabel({
  anchor,
  box,
  maxWidth,
  onSize,
}: {
  anchor: LabelAnchor;
  box?: LabelRect;
  maxWidth: number;
  onSize: (id: string, size: Size | undefined) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = (width: number, height: number) => {
      if (width > 0 && height > 0) onSize(anchor.id, { width: Math.ceil(width), height: Math.ceil(height) });
    };
    measure(element.offsetWidth, element.offsetHeight);
    const observer = new ResizeObserver((entries) => {
      const border = entries[0]?.borderBoxSize?.[0];
      measure(border?.inlineSize ?? element.offsetWidth, border?.blockSize ?? element.offsetHeight);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      onSize(anchor.id, undefined);
    };
  }, [anchor.id, onSize]);
  return (
    <Box
      component="span"
      ref={ref}
      aria-hidden="true"
      data-edge-label={anchor.id}
      className="nodrag nopan prism-knowledge__edge-label"
      sx={{
        position: 'absolute',
        left: box?.x ?? anchor.x,
        top: box?.y ?? anchor.y,
        visibility: box ? 'visible' : 'hidden',
        width: 'max-content',
        maxWidth,
        bgcolor: 'var(--prism-graph-bg)',
        color: 'var(--prism-graph-text)',
        borderRadius: 0.5,
        px: 0.75,
        py: 0.25,
        fontSize: 12,
        lineHeight: 1.4,
        boxSizing: 'border-box',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        pointerEvents: 'none',
        zIndex: 1,
      }}
    >
      {anchor.text}
    </Box>
  );
}

export interface CanvasCommands {
  key: (key: string) => boolean;
}

/** One measured, collision-aware label plane for the entire incidence graph. */
export function EdgeLabels({
  store,
  gap,
  maxWidth,
  fitLabel,
  zoomInLabel,
  zoomOutLabel,
  minZoom,
  maxZoom,
  autoFit,
  edgeCount,
  commands,
  onViewportChange,
}: {
  store: EdgeLabelStore;
  gap: number;
  maxWidth: number;
  fitLabel: string;
  zoomInLabel: string;
  zoomOutLabel: string;
  minZoom: number;
  maxZoom: number;
  autoFit: boolean;
  edgeCount: number;
  commands: Ref<CanvasCommands>;
  onViewportChange: (next: KnowledgeViewport) => void;
}) {
  const anchors = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map());
  const nodes = useNodes();
  const initialized = useNodesInitialized();
  const { getViewport, viewportInitialized } = useReactFlow();
  const canvasWidth = useViewportStore((state) => state.width);
  const canvasHeight = useViewportStore((state) => state.height);
  const atMinZoom = useViewportStore((state) => state.transform[2] <= minZoom);
  const atMaxZoom = useViewportStore((state) => state.transform[2] >= maxZoom);
  const initialFit = useRef(false);
  const onSize = useCallback(
    (id: string, size: Size | undefined) =>
      setSizes((prior) => {
        const old = prior.get(id);
        if (old?.width === size?.width && old?.height === size?.height) return prior;
        const next = new Map(prior);
        if (size) next.set(id, size);
        else next.delete(id);
        return next;
      }),
    []
  );
  const obstacles = useMemo(
    () =>
      nodes.flatMap((node) => {
        const width = node.measured?.width,
          height = node.measured?.height;
        return width && height && !node.hidden ? [{ ...node.position, width, height }] : [];
      }),
    [nodes]
  );
  const placements = useMemo(
    () =>
      placeEdgeLabels(
        anchors.flatMap((anchor) => {
          const size = sizes.get(anchor.id);
          return size ? [{ ...anchor, ...size }] : [];
        }),
        obstacles,
        gap
      ),
    [anchors, sizes, obstacles, gap]
  );
  const boxes = useMemo(() => new Map(placements.map((l) => [l.id, l.box])), [placements]);
  const bounds = useMemo(() => enclosingRect([...obstacles, ...placements.map((l) => l.box)]), [obstacles, placements]);
  // Send discrete commands through the same owner as gesture changes. An
  // imperative Flow command during a wheel gesture can inherit the preceding
  // viewport sync event and be silently filtered out by the gesture handler.
  const fit = useCallback(() => {
    if (bounds && canvasWidth > 0 && canvasHeight > 0)
      onViewportChange(getViewportForBounds(bounds, canvasWidth, canvasHeight, minZoom, maxZoom, 0.12));
  }, [bounds, canvasWidth, canvasHeight, minZoom, maxZoom, onViewportChange]);
  const scale = useCallback(
    (factor: number) => {
      const { x, y, zoom } = getViewport();
      const next = Math.max(minZoom, Math.min(maxZoom, zoom * factor));
      if (next === zoom) return;
      const ratio = next / zoom;
      onViewportChange({
        x: x * ratio + ((1 - ratio) * canvasWidth) / 2,
        y: y * ratio + ((1 - ratio) * canvasHeight) / 2,
        zoom: next,
      });
    },
    [getViewport, canvasWidth, canvasHeight, minZoom, maxZoom, onViewportChange]
  );
  useLayoutEffect(() => {
    // Wait for measured labels as well as nodes. Subsequent edits/drags preserve
    // the user's viewport; the explicit fit command always includes every label.
    if (
      autoFit &&
      !initialFit.current &&
      viewportInitialized &&
      canvasWidth > 0 &&
      canvasHeight > 0 &&
      initialized &&
      bounds &&
      anchors.length === edgeCount &&
      placements.length === edgeCount
    ) {
      initialFit.current = true;
      fit();
    }
  }, [
    autoFit,
    viewportInitialized,
    canvasWidth,
    canvasHeight,
    initialized,
    bounds,
    anchors.length,
    placements.length,
    edgeCount,
    fit,
  ]);
  useImperativeHandle(
    commands,
    () => ({
      key(key) {
        const { x, y, zoom } = getViewport();
        switch (key) {
          case 'ArrowLeft':
            onViewportChange({ x: x + 48, y, zoom });
            break;
          case 'ArrowRight':
            onViewportChange({ x: x - 48, y, zoom });
            break;
          case 'ArrowUp':
            onViewportChange({ x, y: y + 48, zoom });
            break;
          case 'ArrowDown':
            onViewportChange({ x, y: y - 48, zoom });
            break;
          case '+':
          case '=':
            scale(1.2);
            break;
          case '-':
            scale(1 / 1.2);
            break;
          case '0':
            fit();
            break;
          default:
            return false;
        }
        return true;
      },
    }),
    [fit, getViewport, onViewportChange, scale]
  );
  return (
    <>
      <EdgeLabelRenderer>
        <svg
          aria-hidden="true"
          width="1"
          height="1"
          style={{ position: 'absolute', overflow: 'visible', pointerEvents: 'none' }}
        >
          {placements.map(({ id, x, y, box }) => {
            const endX = Math.max(box.x, Math.min(x, box.x + box.width));
            const endY = Math.max(box.y, Math.min(y, box.y + box.height));
            if (endX === x && endY === y) return null;
            return (
              <g key={id} data-edge-label-leader={id} stroke="var(--prism-graph-muted)" strokeWidth="1">
                <path d={`M ${x} ${y} L ${endX} ${endY}`} fill="none" strokeDasharray="3 3" />
                <circle cx={x} cy={y} r="2" fill="var(--prism-graph-bg)" />
              </g>
            );
          })}
        </svg>
        {anchors.map((anchor) => (
          <MeasuredLabel
            key={anchor.id}
            anchor={anchor}
            box={boxes.get(anchor.id)}
            maxWidth={maxWidth}
            onSize={onSize}
          />
        ))}
      </EdgeLabelRenderer>
      <Controls showInteractive={false} showFitView={false} showZoom={false}>
        <ControlButton disabled={atMaxZoom} onClick={() => scale(1.2)} title={zoomInLabel} aria-label={zoomInLabel}>
          <ZoomInIcon />
        </ControlButton>
        <ControlButton
          disabled={atMinZoom}
          onClick={() => scale(1 / 1.2)}
          title={zoomOutLabel}
          aria-label={zoomOutLabel}
        >
          <ZoomOutIcon />
        </ControlButton>
        <ControlButton onClick={fit} title={fitLabel} aria-label={fitLabel}>
          <FitScreenIcon />
        </ControlButton>
      </Controls>
    </>
  );
}
