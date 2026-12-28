'use client';

import { DocSidebar } from '../doc-layout/doc-sidebar.js';
import { CursorPagination } from '../table/cursor-pagination.js';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ReactFlow,
  BaseEdge,
  getSmoothStepPath,
  type EdgeProps,
  Background,
  Handle,
  Position,
  MarkerType,
  NodeChangeset,
  type Node,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { PanelLayout } from '../../layouts/panel-layout.js';
import Dialog from '@mui/material/Dialog';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { useTheme, type SxProps, type Theme } from '@mui/material/styles';
import {
  entityNodeId,
  exceedsKnowledgeBudget,
  relationNodeId,
  incidenceGraph,
  projectKnowledgeGraph,
  validateKnowledgeGraph,
  type KnowledgeGraphData,
  type KnowledgeSelection,
  type KnowledgeProjection,
  type KnowledgeRelation,
  type KnowledgeBadge,
} from './model.js';
/** @internal */
import './graph.css';
import { EdgeLabels, EdgeLabelsContext, useEdgeLabel, type CanvasCommands } from './edge-labels.js';
import { EdgeLabelStore } from './label-store.js';
import { useGraphViewport, type KnowledgeViewportOptions } from './viewport.js';
import type { KnowledgeNavigation } from './navigation.js';

export const defaultKnowledgeGraphLabels = {
  title: 'Knowledge map',
  search: 'Find an entity or relation',
  all: 'Whole map',
  list: 'Index',
  indexTitle: 'Objects and relations',
  openIndex: 'Expand graph index',
  closeIndex: 'Close graph index',
  collapseIndex: 'Collapse graph index',
  map: 'Map',
  empty: 'No objects to display.',
  invalid: 'The graph contains invalid identities or references.',
  budget: 'Choose an object to inspect its neighbourhood.',
  partial: 'Showing a neighbourhood',
  omitted: 'Relations outside the display budget',
  details: 'Selected object',
  inputs: 'Inputs',
  outputs: 'Outputs',
  previousPage: 'Previous page',
  nextPage: 'Next page',
  fit: 'Fit to view',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  lock: 'Toggle interaction',
  hint: 'Select an object in the index or map. Focus the map and use arrows to pan, + or − to zoom and 0 to fit.',
  clear: 'Clear selection',
  expand: 'Expand workspace',
  collapse: 'Close expanded workspace',
  navigation: 'Graph navigation',
  back: 'Previous view',
  forward: 'Next view',
  subgraph: 'Open subgraph',
  neighborhood: 'Load neighbourhood',
  unresolved: 'Unresolved',
  loading: 'Loading neighbourhood…',
  loadFailed: 'Could not load this neighbourhood.',
  unavailable: 'The selected object is unavailable in this view.',
  retry: 'Retry',
};
export type KnowledgeGraphLabels = typeof defaultKnowledgeGraphLabels;
type GraphNode = Node<
  {
    label: string;
    kind: string;
    selection: KnowledgeSelection;
    unresolved?: boolean;
    description?: string;
    badges?: readonly KnowledgeBadge[];
    inputs?: number;
    outputs?: number;
  },
  'knowledge'
> & { layoutPosition: XYPosition };
export interface KnowledgeGraphProps extends KnowledgeViewportOptions {
  data: KnowledgeGraphData;
  /** Supplied together with the controlled view by useKnowledgeNavigation. */
  navigation?: KnowledgeNavigation;
  labels?: Partial<KnowledgeGraphLabels>;
  /** Bound graph nodes, including relation nodes, and allow twice as many ordered edges. */
  visibleBudget?: number;
  /** Optional independent persistence key for the graph index. */
  panelPersistKey?: string;
  /** Controlled index and map selection. Use null to clear it. */
  selection?: KnowledgeSelection | null;
  onSelect?: (selection: KnowledgeSelection | undefined) => void;
  /** Only visual coordinates. No semantic operation is implied by a drag. */
  onLayoutChange?: (positions: Readonly<Record<string, XYPosition>>) => void;
  layout?: (projection: KnowledgeProjection) => Readonly<Record<string, XYPosition>>;
  renderDetails?: (selection: KnowledgeSelection) => ReactNode;
  height?: number;
  /** Space between measured label boxes and graph nodes, in canvas units. */
  edgeLabelGap?: number;
  /** Wrap long roles without truncation; measured before collision placement. */
  edgeLabelMaxWidth?: number;
  className?: string;
  sx?: SxProps<Theme>;
}
function Badges({ badges }: { badges?: readonly KnowledgeBadge[] }) {
  if (!badges?.length) return null;
  return (
    <Box component="span" sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mt: 1 }}>
      {badges.map((badge, index) => (
        <Chip
          component="span"
          key={index}
          label={badge.label}
          size="small"
          variant="outlined"
          color={badge.tone ?? 'default'}
          sx={{ height: 'auto', minHeight: 24, '& .MuiChip-label': { whiteSpace: 'normal', py: 0.25 } }}
        />
      ))}
    </Box>
  );
}
const EntityNode = memo(function EntityNodeView({ data, selected }: NodeProps<GraphNode>) {
  return (
    <div
      style={{ minHeight: Math.max(76, Math.max(data.inputs ?? 0, data.outputs ?? 0) * 24 + 24) }}
      data-unresolved={data.unresolved || undefined}
      className={`prism-knowledge__node ${data.selection.type === 'relation' ? 'prism-knowledge__relation' : ''} ${selected ? 'is-selected' : ''}`}
    >
      {data.selection.type === 'relation' ? (
        Array.from({ length: data.inputs ?? 0 }, (_, i) => (
          <Handle
            key={i}
            id={`inputs:${i}`}
            type="target"
            position={Position.Left}
            style={{ top: `${((i + 1) / ((data.inputs ?? 0) + 1)) * 100}%` }}
            isConnectable={false}
          />
        ))
      ) : (
        <Handle type="target" position={Position.Left} isConnectable={false} />
      )}
      <span className="prism-knowledge__kind">{data.kind}</span>
      <strong>{data.label}</strong>
      <Badges badges={data.badges} />
      {data.selection.type === 'relation' ? (
        Array.from({ length: data.outputs ?? 0 }, (_, i) => (
          <Handle
            key={i}
            id={`outputs:${i}`}
            type="source"
            position={Position.Right}
            style={{ top: `${((i + 1) / ((data.outputs ?? 0) + 1)) * 100}%` }}
            isConnectable={false}
          />
        ))
      ) : (
        <Handle type="source" position={Position.Right} isConnectable={false} />
      )}
    </div>
  );
});
function KnowledgeEdge(props: EdgeProps) {
  const [path, x, y] = getSmoothStepPath(props);
  useEdgeLabel(typeof props.label === 'string' ? { id: props.id, text: props.label, x, y } : undefined);
  return (
    <BaseEdge
      id={props.id}
      path={path}
      markerEnd={props.markerEnd}
      markerStart={props.markerStart}
      style={props.style}
      interactionWidth={props.interactionWidth}
    />
  );
}
const edgeTypes = { knowledge: KnowledgeEdge };
const nodeTypes = { knowledge: EntityNode };

/** Each occurrence owns its original ordinal, including repeated and unresolved endpoints. */
function RelationPorts({
  label,
  labels,
  ports,
  pageSize,
  renderEndpoint,
}: {
  label: string;
  labels: KnowledgeGraphLabels;
  ports: KnowledgeRelation['inputs'];
  pageSize: number;
  renderEndpoint: (id: string) => ReactNode;
}) {
  const [page, setPage] = useState({ ports, start: 0 });
  // A refreshed relation can reorder its ports without changing its ID or length.
  if (page.ports !== ports) setPage({ ports, start: 0 });
  const start = page.ports === ports ? page.start : 0;
  const end = Math.min(start + pageSize, ports.length);
  return (
    <div>
      <strong>{label}</strong>
      {ports.length > pageSize ? (
        <CursorPagination
          labels={{ navigation: label, previous: labels.previousPage, next: labels.nextPage }}
          previous={start > 0 ? () => setPage({ ports, start: start - pageSize }) : null}
          next={end < ports.length ? () => setPage({ ports, start: end }) : null}
          status={`${start + 1}–${end} / ${ports.length}`}
        />
      ) : (
        <span> ({ports.length})</span>
      )}
      <ol aria-label={label} start={start + 1}>
        {ports.slice(start, end).map((port, i) => (
          <li key={start + i} aria-posinset={start + i + 1} aria-setsize={ports.length}>
            {port.role}: {renderEndpoint(port.entity)}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Deterministic initial grid, deliberately not a causal/topological ordering. Hosts may supply a layout algorithm. */
function defaultLayout(p: KnowledgeProjection): Record<string, XYPosition> {
  const positions: Record<string, XYPosition> = {};
  p.entities.forEach((e, i) => {
    positions[entityNodeId(e.id)] = { x: (i % 3) * 340, y: Math.floor(i / 3) * 170 };
  });
  p.relations.forEach((r, i) => {
    positions[relationNodeId(r.id)] = {
      x: (i % 3) * 340 + 170,
      y: Math.floor(p.entities.length / 3) * 170 + 180 + Math.floor(i / 3) * 150,
    };
  });
  return positions;
}
export function KnowledgeGraph({
  data: source,
  navigation,
  labels: overrides,
  visibleBudget = 300,
  panelPersistKey,
  selection,
  viewport,
  defaultViewport,
  onViewportChange,
  viewportAnchor,
  minZoom,
  maxZoom,
  onSelect,
  onLayoutChange,
  layout = defaultLayout,
  renderDetails,
  height = 560,
  edgeLabelGap = 8,
  edgeLabelMaxWidth = 240,
  className,
  sx,
}: KnowledgeGraphProps) {
  if (
    !Number.isFinite(edgeLabelGap) ||
    edgeLabelGap < 0 ||
    !Number.isFinite(edgeLabelMaxWidth) ||
    edgeLabelMaxWidth <= 0
  )
    throw Error('invalid_edge_label_options');
  const [labelStore] = useState(() => new EdgeLabelStore());
  const theme = useTheme(),
    labels = useMemo(() => ({ ...defaultKnowledgeGraphLabels, ...overrides }), [overrides]);
  const [expanded, setExpanded] = useState(false);
  const titleId = useId();
  // The inline graph unmounts while expanded. Restore to the new opener.
  const expandRef = useRef<HTMLButtonElement>(null);
  useOverlayFocusReturn(expanded, { returnFocusRef: expandRef });
  const [query, setQuery] = useState(''),
    [localSelection, setSelected] = useState<KnowledgeSelection>(),
    [view, setView] = useState<'map' | 'list'>('map');
  const valid = useMemo(() => {
    try {
      validateKnowledgeGraph(source);
      return true;
    } catch {
      return false;
    }
  }, [source]);
  const data = useMemo(() => {
    if (!valid) return { entities: [], relations: [] };
    if (!source.entities.some((entity) => entity.unresolved)) return source;
    return {
      ...source,
      entities: source.entities.map((entity) =>
        entity.unresolved ? { ...entity, label: `${entity.label} (${labels.unresolved})` } : entity
      ),
    };
  }, [source, valid, labels.unresolved]);
  const desired = selection === undefined ? localSelection : selection;
  const byId = useMemo(() => new Map(data.entities.map((entity) => [entity.id, entity])), [data]);
  const object = useMemo(() => {
    if (!desired) return undefined;
    return desired.type === 'entity' ? byId.get(desired.id) : data.relations.find((item) => item.id === desired.id);
  }, [data, byId, desired]);
  const selected = desired && object ? desired : undefined;
  const subgraph = object?.subgraph;
  const browsing = !!navigation;
  useEffect(() => {
    if (selection === undefined && localSelection && !selected) {
      setSelected(undefined);
      onSelect?.(undefined);
    }
  }, [selection, localSelection, selected, onSelect]);
  const limited = useMemo(() => exceedsKnowledgeBudget(data, visibleBudget), [data, visibleBudget]);
  const focus = limited ? selected : undefined;
  const projection = useMemo(() => projectKnowledgeGraph(data, focus, visibleBudget), [data, focus, visibleBudget]);
  const graph = useMemo(() => incidenceGraph(projection), [projection]);
  const positions = useMemo(() => layout(projection), [layout, projection]);
  const [previous, setNodes] = useState<GraphNode[]>([]);
  const nodes = useMemo(() => {
    const prior = new Map(previous.map((n) => [n.id, n]));
    const next = graph.nodes.map<GraphNode>((n) => {
      const existing = prior.get(n.id);
      const layoutPosition = positions[n.id] ?? { x: 0, y: 0 };
      if (!Number.isFinite(layoutPosition.x) || !Number.isFinite(layoutPosition.y))
        throw Error('invalid_graph_position');
      // Keep a drag through data refreshes, but honour a changed host layout.
      const unchanged =
        existing && existing.layoutPosition.x === layoutPosition.x && existing.layoutPosition.y === layoutPosition.y;
      if (unchanged && existing.data === n) return existing;
      return {
        ...existing,
        id: n.id,
        type: 'knowledge',
        layoutPosition,
        position: unchanged ? existing.position : layoutPosition,
        data: n,
        ariaLabel: `${n.kind}: ${n.label}`,
        deletable: false,
      };
    });
    return previous.length === next.length && previous.every((node, i) => node === next[i]) ? previous : next;
  }, [previous, graph, positions]);
  useLayoutEffect(() => {
    if (previous !== nodes) setNodes(nodes);
  }, [previous, nodes]);
  const camera = useGraphViewport(
    {
      viewport,
      defaultViewport,
      onViewportChange,
      viewportAnchor: viewportAnchor === undefined ? selected : viewportAnchor,
      minZoom,
      maxZoom,
    },
    previous,
    nodes,
    browsing
  );
  const commands = useRef<CanvasCommands>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const navigationBar = useRef<HTMLElement>(null);
  const currentResult = useRef<HTMLButtonElement>(null);
  const detailsTitle = useRef<HTMLHeadingElement>(null);
  // Keep keyboard focus inside the same dialog while a request replaces its
  // trigger. A user who moved elsewhere while waiting retains that focus.
  function navigate(action: () => void) {
    navigationBar.current?.focus({ preventScroll: true });
    setQuery('');
    action();
  }
  useLayoutEffect(() => {
    const bar = navigationBar.current;
    if (!bar || bar.ownerDocument.activeElement !== bar || navigation?.status !== 'ready') return;
    const target = view === 'map' ? canvas.current : (currentResult.current ?? detailsTitle.current);
    target?.focus();
  }, [navigation?.status, view]);
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    // Flow reconciles its keyed node elements after the host projection commits.
    // Only recover focus if that exact target was removed and nobody else has it.
    queueMicrotask(() => {
      const target = lastFocused.current;
      if (target && !target.isConnected && target.ownerDocument.activeElement === target.ownerDocument.body)
        canvas.current?.focus({ preventScroll: true });
    });
  }, [graph]);
  const displayedNodes = useMemo(
    () =>
      nodes.map((node) => ({
        ...node,
        selected: selected?.id === node.data.selection.id && selected.type === node.data.selection.type,
      })),
    [nodes, selected]
  );
  const edges = useMemo(
    () =>
      graph.edges.map((e) => ({
        ...e,
        type: 'knowledge',
        markerEnd: { type: MarkerType.ArrowClosed },
        focusable: true,
        ariaLabel: e.label,
        deletable: false,
      })),
    [graph]
  );
  const choose = useCallback(
    (s: KnowledgeSelection | undefined) => {
      // A controlled choice may be missing from this projection and still be clearable.
      if (desired?.id === s?.id && desired?.type === s?.type) return;
      if (selection === undefined) setSelected(s);
      onSelect?.(s);
    },
    [onSelect, selection, desired]
  );
  const onNodesChange = useCallback(
    (batch: NodeChangeset<GraphNode>) => {
      const changes = batch.toArray();
      // Selection has one owner. React Flow emits user intents; controlled node
      // props are a projection of that selection, never a second feedback source.
      const selectedChange = [...changes].reverse().find((change) => change.type === 'select' && change.selected);
      if (selectedChange?.type === 'select') {
        const node = graph.nodes.find((candidate) => candidate.id === selectedChange.id);
        if (node) choose(node.selection);
      } else {
        const id = selected && (selected.type === 'entity' ? entityNodeId(selected.id) : relationNodeId(selected.id));
        if (changes.some((change) => change.type === 'select' && !change.selected && change.id === id))
          choose(undefined);
      }
      const geometry = changes.filter((change) => change.type !== 'remove' && change.type !== 'select');
      if (geometry.length) {
        const updates = new NodeChangeset<GraphNode>(geometry);
        setNodes((current) => updates.applyTo(current));
      }
    },
    [graph, choose, selected]
  );
  const index = useMemo(
    () =>
      [
        ...data.entities.map((e) => ({ ...e, selection: { type: 'entity' as const, id: e.id } })),
        ...data.relations.map((r) => ({ ...r, selection: { type: 'relation' as const, id: r.id } })),
      ].filter((e) =>
        `${e.label}\n${e.kind}\n${e.id}\n${e.badges?.map((b) => b.label).join(' ') ?? ''}`
          .toLocaleLowerCase()
          .includes(query.toLocaleLowerCase())
      ),
    [data, query]
  );
  // A restored result may be deep in the index. Keep it keyboard-reachable
  // without rendering an unbounded list or matching a different typed ID.
  const indexed = useMemo(() => {
    const page = index.slice(0, visibleBudget);
    if (browsing && selected && !query && index.length > visibleBudget) {
      const active = index.findIndex((item) => item.id === selected.id && item.selection.type === selected.type);
      if (active >= visibleBudget) page[visibleBudget - 1] = index[active];
    }
    return page;
  }, [index, browsing, selected, query, visibleBudget]);
  const graphIndex = useMemo(
    () => (
      <Box className="prism-knowledge__index">
        <TextField
          fullWidth
          size="small"
          type="search"
          label={labels.search}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          sx={{ mb: 2 }}
        />
        <ul className="prism-knowledge__results">
          {indexed.map((item) => (
            <li key={JSON.stringify(item.selection)}>
              <Button
                ref={selected?.id === item.id && selected.type === item.selection.type ? currentResult : undefined}
                type="button"
                variant="text"
                aria-current={selected?.id === item.id && selected.type === item.selection.type}
                onClick={() => choose(item.selection)}
              >
                <span>{item.kind}</span>
                {item.label}
                <Badges badges={item.badges} />
              </Button>
            </li>
          ))}
        </ul>
        <small>
          {Math.min(index.length, visibleBudget)} / {index.length}
        </small>
        <Button type="button" onClick={() => choose(undefined)}>
          {labels.clear}
        </Button>
      </Box>
    ),
    [labels, query, index, indexed, visibleBudget, selected, choose]
  );
  const content = (
    <Box
      className={['prism-knowledge', view === 'list' && 'is-list', className].filter(Boolean).join(' ')}
      sx={[
        {
          '--prism-graph-border': theme.palette.divider,
          '--prism-graph-bg': theme.palette.background.paper,
          '--prism-graph-text': theme.palette.text.primary,
          '--prism-graph-muted': theme.palette.text.secondary,
          '--prism-graph-accent': theme.palette.primary.main,
          '--prism-graph-radius': `${theme.shape.borderRadius}px`,
          '--prism-graph-hover': theme.palette.action.hover,
          ...(expanded && { flexShrink: 0 }),
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <header className="prism-knowledge__header">
        <strong id={titleId}>{labels.title}</strong>
        <span>
          {projection.entities.length + projection.relations.length} / {projection.total}
        </span>
        <Button
          variant={view === 'map' ? 'contained' : 'outlined'}
          type="button"
          aria-pressed={view === 'map'}
          onClick={() => setView('map')}
        >
          {labels.map}
        </Button>
        <Button
          variant={view === 'list' ? 'contained' : 'outlined'}
          type="button"
          aria-pressed={view === 'list'}
          onClick={() => setView('list')}
        >
          {labels.list}
        </Button>
        <Button ref={expanded ? undefined : expandRef} type="button" onClick={() => setExpanded((v) => !v)}>
          {expanded ? labels.collapse : labels.expand}
        </Button>
      </header>
      {navigation && (
        <nav ref={navigationBar} className="prism-knowledge__navigation" aria-label={labels.navigation} tabIndex={-1}>
          <Button type="button" disabled={!navigation.canGoBack} onClick={() => navigate(navigation.back)}>
            {labels.back}
          </Button>
          <Button type="button" disabled={!navigation.canGoForward} onClick={() => navigate(navigation.forward)}>
            {labels.forward}
          </Button>
          {navigation.status === 'loading' && <span role="status">{labels.loading}</span>}
          {navigation.status === 'error' && (
            <>
              <span role="alert">{labels.loadFailed}</span>
              <Button type="button" onClick={() => navigate(navigation.reload)}>
                {labels.retry}
              </Button>
            </>
          )}
          {navigation.status === 'ready' && desired && !selected && <span role="status">{labels.unavailable}</span>}
        </nav>
      )}
      {!valid ? (
        <p role="alert">{labels.invalid}</p>
      ) : !navigation || navigation.status === 'ready' ? (
        <>
          <p id={titleId + '-hint'} className="prism-knowledge__hint">
            {labels.hint}
          </p>
          {view === 'list' ? (
            graphIndex
          ) : (
            <PanelLayout
              title={labels.indexTitle}
              labels={{ expand: labels.openIndex, collapse: labels.collapseIndex, close: labels.closeIndex }}
              panel={({ collapsed }) => (
                <>
                  <Box hidden={collapsed}>{graphIndex}</Box>
                  {collapsed && (
                    <DocSidebar
                      compact
                      items={indexed.map((item) => ({
                        id: JSON.stringify(item.selection),
                        label: item.label,
                      }))}
                      activeId={selected && JSON.stringify(selected)}
                      onItemClick={(item) => {
                        const target = index.find((entry) => JSON.stringify(entry.selection) === item.id);
                        if (target) choose(target.selection);
                      }}
                    />
                  )}
                </>
              )}
              height={expanded ? '75dvh' : height}
              width={240}
              offset={88}
              persistKey={panelPersistKey}
              navigationKey={selected ? selected.type + ':' + selected.id : ''}
              sx={{ px: 1, pb: 1 }}
            >
              <div
                ref={canvas}
                role="region"
                aria-label={labels.map}
                aria-describedby={titleId + '-hint'}
                tabIndex={0}
                onFocusCapture={(event) => {
                  lastFocused.current = event.target;
                }}
                onBlurCapture={(event) => {
                  if (event.relatedTarget) lastFocused.current = null;
                }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
                  if (commands.current?.key(event.key)) event.preventDefault();
                }}
                className="prism-knowledge__canvas"
                style={{ height: view === 'map' ? (expanded ? '75dvh' : height) : undefined }}
              >
                {view === 'map' && nodes.length > 0 ? (
                  <EdgeLabelsContext.Provider value={labelStore}>
                    <ReactFlow<GraphNode>
                      nodes={displayedNodes}
                      edges={edges}
                      nodeTypes={nodeTypes}
                      edgeTypes={edgeTypes}
                      onNodesChange={onNodesChange}
                      onEdgeClick={(_event, edge) => {
                        const occurrence = graph.edges.find((item) => item.id === edge.id);
                        if (occurrence) choose({ type: 'relation', id: occurrence.relationId });
                      }}
                      onNodeDragStop={(_e, node) =>
                        onLayoutChange?.(
                          Object.fromEntries(nodes.map((n) => [n.id, n.id === node.id ? node.position : n.position]))
                        )
                      }
                      nodesConnectable={false}
                      deleteKeyCode={null}
                      edgesReconnectable={false}
                      {...camera}
                      defaultViewport={camera.viewport}
                      zoomOnScroll
                      zoomOnPinch
                      forceColorMode={theme.palette.mode}
                      ariaLabelConfig={{
                        'controls.zoomIn.ariaLabel': labels.zoomIn,
                        'controls.zoomOut.ariaLabel': labels.zoomOut,
                        'controls.fitView.ariaLabel': labels.fit,
                        'controls.interactive.ariaLabel': labels.lock,
                      }}
                    >
                      <Background gap={24} />
                      <EdgeLabels
                        minZoom={camera.minZoom}
                        maxZoom={camera.maxZoom}
                        autoFit={!camera.viewport}
                        edgeCount={edges.length}
                        commands={commands}
                        onViewportChange={camera.onViewportChange}
                        store={labelStore}
                        gap={edgeLabelGap}
                        maxWidth={edgeLabelMaxWidth}
                        fitLabel={labels.fit}
                        zoomInLabel={labels.zoomIn}
                        zoomOutLabel={labels.zoomOut}
                      />
                    </ReactFlow>
                  </EdgeLabelsContext.Provider>
                ) : (
                  <div className="prism-knowledge__empty">
                    {projection.total === 0 ? labels.empty : projection.limited ? labels.budget : labels.list}
                  </div>
                )}
              </div>
            </PanelLayout>
          )}
          {projection.limited && (
            <p className="prism-knowledge__hint" role="status">
              {labels.partial}: {projection.entities.length + projection.relations.length} / {projection.total}.{' '}
              {labels.omitted}: {projection.omittedRelations}.
            </p>
          )}
          {selected && object && (
            <section className="prism-knowledge__details" aria-label={labels.details}>
              <h3 tabIndex={-1} ref={detailsTitle}>
                {object.label}
              </h3>
              <p>{object.description}</p>
              {navigation && (
                <>
                  {subgraph && (
                    <Button type="button" onClick={() => navigate(() => navigation.open(subgraph))}>
                      {labels.subgraph}
                    </Button>
                  )}
                  <Button
                    type="button"
                    onClick={() => navigate(() => navigation.open({ graphId: navigation.graphId, focus: selected }))}
                  >
                    {labels.neighborhood}
                  </Button>
                </>
              )}
              {selected.type === 'relation' && (
                <div className="prism-knowledge__ports">
                  {(['inputs', 'outputs'] as const).map((side) => (
                    <RelationPorts
                      key={JSON.stringify([selected.id, side, visibleBudget])}
                      label={labels[side]}
                      labels={labels}
                      ports={(object as KnowledgeRelation)[side]}
                      pageSize={Math.min(visibleBudget, 50)}
                      renderEndpoint={(id) => {
                        const endpoint = byId.get(id);
                        if (!navigation || !endpoint?.unresolved) return endpoint?.label;
                        return (
                          <Button
                            type="button"
                            onClick={() =>
                              navigate(() => navigation.open({ graphId: navigation.graphId, focus: { type: 'entity', id } }))
                            }
                          >
                            {endpoint.label}
                          </Button>
                        );
                      }}
                    />
                  ))}
                </div>
              )}
              {renderDetails?.(selected)}
            </section>
          )}
        </>
      ) : null}
    </Box>
  );
  return expanded ? (
    <Dialog open fullScreen disableRestoreFocus onClose={() => setExpanded(false)} aria-labelledby={titleId}>
      {content}
    </Dialog>
  ) : (
    content
  );
}
