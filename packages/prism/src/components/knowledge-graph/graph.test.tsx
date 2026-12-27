import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import {
  KnowledgeGraph,
  type KnowledgeGraphData,
  type KnowledgeNeighborhoodRequest,
  type KnowledgeViewport,
  entityNodeId,
  relationNodeId,
  useKnowledgeNavigation,
} from './index.js';
describe('knowledge workspace controls', () => {
  it('restores the opener and preserves the index selection after closing a localized dialog', async () => {
    render(
      <KnowledgeGraph
        labels={{ title: 'Карта знаний', expand: 'Развернуть' }}
        data={{ entities: [{ id: 'a', label: 'Alpha', kind: 'claim' }], relations: [] }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Index' }));
    fireEvent.click(screen.getByRole('button', { name: 'claim Alpha' }));
    const expand = () => screen.getByRole('button', { name: 'Развернуть' });
    expand().focus();
    fireEvent.click(expand());
    const dialog = screen.getByRole('dialog', { name: 'Карта знаний' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(expand()));
    expect(screen.getByRole('button', { name: 'claim Alpha' }).getAttribute('aria-current')).toBe('true');
  });

  it('retains accessible theme controls, filtering and selection in index view', () => {
    render(
      <ThemeProvider theme={createTheme({ shape: { borderRadius: 3 } })}>
        <KnowledgeGraph
          data={{
            entities: [
              { id: 'a', label: 'Alpha', kind: 'claim' },
              { id: 'b', label: 'Beta', kind: 'definition' },
            ],
            relations: [],
          }}
        />
      </ThemeProvider>
    );
    const index = screen.getByRole('button', { name: 'Index' });
    expect(index.className).toContain('MuiButton-root');
    fireEvent.click(index);
    const search = screen.getByRole('searchbox', { name: 'Find an entity or relation' });
    expect(search.closest('.MuiTextField-root')).not.toBeNull();
    fireEvent.change(search, { target: { value: 'Alpha' } });
    const result = screen.getByRole('button', { name: /claim Alpha/ });
    expect(screen.queryByRole('button', { name: /definition Beta/ })).toBeNull();
    fireEvent.click(result);
    expect(result.getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('region', { name: 'Selected object' })).not.toBeNull();
  });
});

it('updates observation badges without changing selection or semantic kind', () => {
  const data = (label: string) => ({
    entities: [{ id: 'a', label: 'Claim', kind: 'claim', badges: [{ label, tone: 'warning' as const }] }],
    relations: [],
  });
  const { rerender } = render(<KnowledgeGraph data={data('Not checked')} />);
  fireEvent.click(screen.getByRole('button', { name: 'Index' }));
  fireEvent.click(screen.getByRole('button', { name: /claim Claim Not checked/ }));
  rerender(<KnowledgeGraph data={data('Premises changed')} />);
  const selected = screen.getByRole('button', { name: /claim Claim Premises changed/ });
  expect(selected.getAttribute('aria-current')).toBe('true');
  expect(screen.queryByText('Not checked')).toBeNull();
  expect(selected.querySelector('.MuiChip-root')).not.toBeNull();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Premises changed' } });
  expect(screen.getByRole('button', { name: /claim Claim Premises changed/ })).toBeTruthy();
});

function measureCanvas() {
  // Supply physical canvas measurements, not a fake graph or event handler.
  // Happy DOM has no layout engine; React Flow and its selection store are real.
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return this.classList.contains('react-flow__node') ? 220 : 1200;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return this.classList.contains('react-flow__node') ? 100 : 600;
    },
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private targets = new Set<Element>();
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.targets.add(target);
        queueMicrotask(() => {
          if (this.targets.has(target))
            this.callback(
              [
                {
                  target,
                  contentRect: new DOMRect(
                    0,
                    0,
                    (target as HTMLElement).offsetWidth,
                    (target as HTMLElement).offsetHeight
                  ),
                } as ResizeObserverEntry,
              ],
              this as unknown as ResizeObserver
            );
        });
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }
  );
  onTestFinished(() => {
    cleanup();
    vi.unstubAllGlobals();
    if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
    if (height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
  });
}

it('keeps one selection when a relation edge is clicked after selecting an entity', async () => {
  measureCanvas();
  const onSelect = vi.fn();
  const { container } = render(
    <KnowledgeGraph
      onSelect={onSelect}
      data={{
        entities: [
          { id: 'source', kind: 'claim', label: 'Source' },
          { id: 'map', kind: 'map', label: 'Interpretation' },
        ],
        relations: [
          {
            id: 'r',
            kind: 'context',
            label: 'Joint contract',
            inputs: [
              { entity: 'source', role: 'first' },
              { entity: 'source', role: 'second' },
            ],
            outputs: [{ entity: 'map', role: 'owner' }],
          },
        ],
      }}
    />
  );
  await waitFor(() => expect(container.querySelectorAll('.react-flow__edge')).toHaveLength(3));
  fireEvent.click(screen.getByRole('button', { name: 'map Interpretation' }));
  await waitFor(() =>
    expect(screen.getByRole('region', { name: 'Selected object' }).textContent).toContain('Interpretation')
  );
  const interaction = container.querySelector('.react-flow__edge-interaction')!;
  fireEvent.click(interaction);
  await waitFor(() =>
    expect(screen.getByRole('region', { name: 'Selected object' }).textContent).toContain('Joint contract')
  );
  expect(onSelect.mock.calls.map(([selection]) => selection).filter(Boolean)).toEqual([
    { type: 'entity', id: 'map' },
    { type: 'relation', id: 'r' },
  ]);
  expect(container.querySelectorAll('.react-flow__node.selected')).toHaveLength(1);
  expect(container.querySelector('.react-flow__node.selected')?.textContent).toContain('Joint contract');
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Selected object' })).toBeNull());
});

const point = { id: 'a', kind: 'claim', label: 'Alpha' };
const single = { entities: [point], relations: [] };
const target = { type: 'entity', id: 'a' } as const;
const origin = { x: 21, y: 37, zoom: 1.5 };
const shifted = () => ({ [entityNodeId('a')]: { x: 40, y: -20 } });
const map = () => screen.getByRole('region', { name: 'Map' });
const transform = () => map().querySelector<HTMLElement>('.react-flow__viewport')?.style.transform;

it('keeps a controlled transform through measurement and honors history over anchor correction', async () => {
  measureCanvas();
  const onViewportChange = vi.fn();
  const props = { data: single, viewportAnchor: target, onViewportChange };
  const { rerender } = render(<KnowledgeGraph {...props} viewport={origin} />);
  await waitFor(() => expect(transform()).toBe('translate(21px,37px) scale(1.5)'));
  expect(onViewportChange).not.toHaveBeenCalled();
  rerender(<KnowledgeGraph {...props} viewport={{ x: 4, y: 5, zoom: 0.7 }} layout={shifted} />);
  await waitFor(() => expect(transform()).toBe('translate(4px,5px) scale(0.7)'));
  expect(onViewportChange).not.toHaveBeenCalled();
  fireEvent.keyDown(map(), { key: 'ArrowRight' });
  expect(onViewportChange).toHaveBeenCalledExactlyOnceWith({ x: -44, y: 5, zoom: 0.7 });
  expect(transform()).toBe('translate(4px,5px) scale(0.7)');
});

it('anchors by typed identity and retains keyboard focus after a changed layout', async () => {
  measureCanvas();
  const data = {
    entities: [point],
    relations: [
      { ...point, kind: 'proof', inputs: [{ entity: 'a', role: 'in' }], outputs: [{ entity: 'a', role: 'out' }] },
    ],
  };
  const onViewportChange = vi.fn();
  const baseline = { [relationNodeId('a')]: { x: 600, y: 200 } };
  const props = { data, defaultViewport: origin, onViewportChange };
  const { rerender } = render(<KnowledgeGraph {...props} layout={() => baseline} />);
  const focusNode = await screen.findByRole('group', { name: 'claim: Alpha' });
  focusNode.focus();
  fireEvent.keyDown(focusNode, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('region', { name: 'Selected object' })).toBeTruthy());
  rerender(<KnowledgeGraph {...props} layout={() => ({ ...baseline, ...shifted() })} />);
  await waitFor(() => expect(transform()).toBe('translate(-39px,67px) scale(1.5)'));
  expect(document.activeElement).toBe(focusNode);
  expect(onViewportChange).toHaveBeenCalledExactlyOnceWith({ x: -39, y: 67, zoom: 1.5 });
  rerender(<KnowledgeGraph {...props} layout={() => ({ ...baseline, ...shifted() })} />);
  expect(onViewportChange).toHaveBeenCalledTimes(1);
  rerender(<KnowledgeGraph {...props} viewportAnchor={null} layout={() => baseline} />);
  expect(onViewportChange).toHaveBeenCalledTimes(1);
});

it('returns focus from a removed node to the map but leaves other controls alone', async () => {
  measureCanvas();
  const second = { entities: [{ ...point, id: 'b', label: 'Beta' }], relations: [] };
  const { rerender } = render(<KnowledgeGraph data={single} defaultViewport={origin} />);
  const node = await screen.findByRole('group', { name: 'claim: Alpha' });
  node.focus();
  rerender(<KnowledgeGraph data={second} />);
  await waitFor(() => expect(document.activeElement).toBe(map()));
  const button = screen.getByRole('button', { name: 'Expand workspace' });
  act(() => button.focus());
  rerender(<KnowledgeGraph data={single} />);
  await waitFor(() => expect(screen.getByRole('group', { name: 'claim: Alpha' })).toBeTruthy());
  expect(document.activeElement).toBe(button);
  expect(transform()).toBe('translate(21px,37px) scale(1.5)');
});

it('pans and zooms from the keyboard and preserves the view across index remounts', async () => {
  measureCanvas();
  const onViewportChange = vi.fn();
  render(<KnowledgeGraph data={single} defaultViewport={origin} onViewportChange={onViewportChange} maxZoom={1.6} />);
  await waitFor(() => expect(transform()).toBe('translate(21px,37px) scale(1.5)'));
  fireEvent.keyDown(map(), { key: '+', ctrlKey: true });
  fireEvent.keyDown(screen.getByRole('group', { name: 'claim: Alpha' }), { key: 'ArrowUp' });
  expect(onViewportChange).not.toHaveBeenCalled();
  fireEvent.keyDown(map(), { key: 'ArrowUp' });
  expect(onViewportChange).toHaveBeenLastCalledWith({ x: 21, y: 85, zoom: 1.5 });
  fireEvent.keyDown(map(), { key: '+' });
  await waitFor(() => expect(transform()).toContain('scale(1.6)'));
  expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
  fireEvent.keyDown(map(), { key: '-' });
  await waitFor(() => expect(transform()).toContain('scale(1.33'));
  const saved = transform();
  fireEvent.click(screen.getByRole('button', { name: 'Index' }));
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  await waitFor(() => expect(transform()).toBe(saved));
  fireEvent.keyDown(map(), { key: '0' });
  await waitFor(() => expect(transform()).not.toBe(saved));
});

it('uses native wheel and trackpad pinch zoom with an anchored semantic projection change', async () => {
  measureCanvas();
  const moves: KnowledgeViewport[] = [];
  function ControlledMap() {
    const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 });
    return (
      <KnowledgeGraph
        data={single}
        viewport={viewport}
        viewportAnchor={target}
        onViewportChange={(next) => {
          moves.push(next);
          setViewport(next);
        }}
        layout={viewport.zoom > 1 ? shifted : undefined}
      />
    );
  }
  render(<ControlledMap />);
  const pane = map().querySelector('.react-flow__pane')!;
  // Happy DOM's WheelEvent lacks the inherited MouseEvent coordinates.
  const wheel = (deltaY: number, ctrlKey = false) => {
    const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
    Object.defineProperties(event, { clientX: { value: 200 }, clientY: { value: 100 }, ctrlKey: { value: ctrlKey } });
    fireEvent(pane, event);
  };
  wheel(-100);
  await waitFor(() => expect(moves).toHaveLength(2));
  const [gesture, anchored] = moves;
  expect(gesture.zoom).toBeGreaterThan(1);
  expect(anchored.x + 40 * anchored.zoom).toBeCloseTo(gesture.x);
  expect(anchored.y - 20 * anchored.zoom).toBeCloseTo(gesture.y);
  expect(anchored.zoom).toBe(gesture.zoom);
  fireEvent.keyDown(map(), { key: 'ArrowRight' });
  expect(moves.at(-1)!.x).toBeCloseTo(anchored.x - 48);
  wheel(-2, true);
  await waitFor(() => expect(moves.at(-1)!.zoom).toBeGreaterThan(gesture.zoom));
});

it('fits a first measured map without edges exactly once and waits for a valid selection in a large graph', async () => {
  measureCanvas();
  const data = { entities: Array.from({ length: 10001 }, (_, i) => ({ ...point, id: String(i) })), relations: [] };
  const onViewportChange = vi.fn();
  const props = { data, visibleBudget: 3, onViewportChange };
  const { rerender } = render(<KnowledgeGraph {...props} selection={null} />);
  expect(map().querySelectorAll('.react-flow__node')).toHaveLength(0);
  rerender(<KnowledgeGraph {...props} selection={{ type: 'entity', id: '10000' }} />);
  await waitFor(() => expect(onViewportChange).toHaveBeenCalledTimes(1));
  expect(map().querySelectorAll('.react-flow__node')).toHaveLength(1);
  expect(map().querySelectorAll('.react-flow__node.selected')).toHaveLength(1);
  rerender(<KnowledgeGraph {...props} selection={{ type: 'entity', id: 'missing' }} />);
  expect(map().querySelectorAll('.react-flow__node')).toHaveLength(0);
  rerender(<KnowledgeGraph {...props} selection={{ type: 'entity', id: '7' }} />);
  await waitFor(() => expect(map().querySelectorAll('.react-flow__node.selected')).toHaveLength(1));
  expect(onViewportChange).toHaveBeenCalledTimes(1);
});

it('rejects invalid transforms and limits before handing them to the renderer', () => {
  expect(() => render(<KnowledgeGraph data={single} viewport={{ ...origin, x: NaN }} />)).toThrow(
    'invalid_graph_viewport'
  );
  expect(() => render(<KnowledgeGraph data={single} defaultViewport={{ ...origin, zoom: 0 }} />)).toThrow(
    'invalid_graph_viewport'
  );
  expect(() => render(<KnowledgeGraph data={single} minZoom={2} maxZoom={1} />)).toThrow('invalid_graph_zoom_limits');
});

it('accepts controlled node selection only from the host, even after a declined click', async () => {
  measureCanvas();
  const onSelect = vi.fn();
  const props = { data: single, onSelect, defaultViewport: origin };
  const { rerender } = render(<KnowledgeGraph {...props} selection={null} />);
  const node = await screen.findByRole('group', { name: 'claim: Alpha' });
  fireEvent.click(node);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(target);
  expect(screen.queryByRole('region', { name: 'Selected object' })).toBeNull();
  fireEvent.click(node);
  expect(onSelect).toHaveBeenCalledTimes(2);
  rerender(<KnowledgeGraph {...props} selection={target} />);
  await waitFor(() => expect(map().querySelector('.react-flow__node.selected')).toBe(node));
  expect(onSelect).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  expect(onSelect).toHaveBeenLastCalledWith(undefined);
  expect(map().querySelector('.react-flow__node.selected')).toBe(node);
});

it('does not re-fit on late edge labels or on geometry updates to a selected node', async () => {
  measureCanvas();
  const onViewportChange = vi.fn();
  const props = { onViewportChange, selection: target };
  const { rerender } = render(<KnowledgeGraph {...props} data={single} />);
  await waitFor(() => expect(onViewportChange).toHaveBeenCalledTimes(1));
  fireEvent.keyDown(map(), { key: '-' });
  const current = transform();
  expect(onViewportChange).toHaveBeenCalledTimes(2);
  const node = screen.getByRole('group', { name: 'claim: Alpha' });
  const position = node.style.transform;
  fireEvent.keyDown(node, { key: 'ArrowRight' });
  await waitFor(() => expect(node.style.transform).not.toBe(position));
  const moved = node.style.transform;
  const data = {
    entities: [point],
    relations: [
      {
        ...point,
        kind: 'relation',
        inputs: [{ entity: 'a', role: 'input' }],
        outputs: [{ entity: 'a', role: 'output' }],
      },
    ],
  };
  rerender(<KnowledgeGraph {...props} data={data} />);
  await waitFor(() => expect(map().querySelectorAll('[data-edge-label]')).toHaveLength(2));
  expect(node.style.transform).toBe(moved);
  expect(transform()).toBe(current);
  expect(onViewportChange).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Fit to view' }));
  await waitFor(() => expect(transform()).not.toBe(current));
});

it('navigates nested graphs with the keyboard, preserving ordered partial ports and each visit’s camera', async () => {
  measureCanvas();
  const user = userEvent.setup();
  const role = 'Допущение / Hypothesis ∀x ∈ Ω. ' + 'α + β ≤ γ ∧ '.repeat(25) + 'δ';
  const focus = { type: 'relation', id: 'a' } as const;
  const index: KnowledgeGraphData = {
    entities: [
      ...Array.from({ length: 10_000 }, (_, i) => ({ ...point, id: String(i), label: String(i) })),
      { ...point, subgraph: { graphId: 'details', focus, viewport: { x: 13, y: 18, zoom: 0.8 } } },
    ],
    relations: [],
  };
  const details: KnowledgeGraphData = {
    entities: [point, { id: 'missing', kind: 'source', label: 'Omega', unresolved: true }],
    relations: [
      {
        id: 'a',
        label: 'Joint result',
        kind: 'proof',
        inputs: [
          { entity: 'missing', role },
          { entity: 'missing', role: 'again' },
        ],
        outputs: [{ entity: 'a', role: 'result' }],
      },
    ],
  };
  const load = vi.fn(async (request: KnowledgeNeighborhoodRequest) =>
    request.graphId === 'overview' ? index : details
  );
  function Browser() {
    const graph = useKnowledgeNavigation({
      initial: { graphId: 'overview', focus: target, viewport: origin },
      loadNeighborhood: load,
      visibleBudget: 3,
    });
    return <KnowledgeGraph {...graph} labels={{ unresolved: 'Не загружено' }} />;
  }
  render(<Browser />);
  await screen.findByRole('heading', { name: 'Alpha' });
  expect(map().querySelectorAll('.react-flow__node')).toHaveLength(1);
  fireEvent.keyDown(map(), { key: 'ArrowRight' });
  const saved = transform();
  expect(saved).toBe('translate(-27px,37px) scale(1.5)');
  expect(load).toHaveBeenCalledTimes(1);

  screen.getByRole('button', { name: 'Open subgraph' }).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(transform()).toBe('translate(13px,18px) scale(0.8)'));
  expect(map()).toHaveFocus();
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ graphId: 'details', focus, visibleBudget: 3 }));
  expect(screen.getByRole('group', { name: 'source: Omega (Не загружено)' })).toBeVisible();
  const ports = screen.getByRole('region', { name: 'Selected object' }).querySelectorAll('li');
  expect(Array.from(ports, (li) => li.textContent)).toEqual([
    role + ': Omega (Не загружено)',
    'again: Omega (Не загружено)',
    'result: Alpha',
  ]);
  await waitFor(() => expect(map().querySelectorAll('.react-flow__edge')).toHaveLength(3));
  fireEvent.keyDown(map(), { key: 'ArrowUp' });
  const moved = transform();
  expect(moved).toBe('translate(13px,66px) scale(0.8)');
  fireEvent.click(screen.getByRole('button', { name: 'Index' }));
  screen.getByRole('button', { name: 'Previous view' }).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByRole('button', { name: 'claim Alpha' })).toHaveFocus());
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  await waitFor(() => expect(transform()).toBe(saved));
  screen.getByRole('button', { name: 'Next view' }).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(transform()).toBe(moved));
  expect(screen.getByRole('heading', { name: 'Joint result' })).toBeVisible();
  expect(load.mock.calls.map(([request]) => request.graphId)).toEqual(['overview', 'details', 'overview', 'details']);
});

it('pages each side independently by keyboard and opens a repeated unresolved endpoint on the last page', async () => {
  const user = userEvent.setup();
  const focus = { type: 'relation', id: 'proof' } as const;
  const input = { entity: 'a', role: 'premise' };
  const unresolved = { entity: 'missing', role: 'reference' };
  const data = {
    entities: [point, { id: 'missing', label: 'Source', kind: 'claim', unresolved: true }],
    relations: [
      {
        id: 'proof',
        kind: 'derivation',
        label: 'Result',
        inputs: [input, input, unresolved, input, unresolved],
        outputs: [input, input, { entity: 'a', role: 'conclusion' }],
      },
    ],
  };
  const load = vi.fn(async (_request: KnowledgeNeighborhoodRequest) => data);
  function Browser() {
    const graph = useKnowledgeNavigation({ initial: { graphId: 'root', focus }, loadNeighborhood: load, visibleBudget: 2 });
    return (
      <KnowledgeGraph
        {...graph}
        labels={{ inputs: 'Входы', outputs: 'Выходы', previousPage: 'Назад', nextPage: 'Далее' }}
      />
    );
  }
  render(<Browser />);
  const inputs = within(await screen.findByRole('navigation', { name: 'Входы' }));
  const outputs = within(screen.getByRole('navigation', { name: 'Выходы' }));
  const list = screen.getByRole('list', { name: 'Входы' });
  const text = () => within(list).getAllByRole('listitem').map((item) => item.textContent);
  expect(text()).toEqual(['premise: Alpha', 'premise: Alpha']);
  expect(inputs.getByRole('status')).toHaveTextContent('1–2 / 5');
  const next = inputs.getByRole('button', { name: 'Далее' });
  act(() => next.focus());
  await user.keyboard('{Enter}');
  expect(list).toHaveAttribute('start', '3');
  expect(text()).toEqual(['reference: Source (Unresolved)', 'premise: Alpha']);
  expect(next).toHaveFocus();
  await user.keyboard(' ');
  expect(inputs.getByRole('status')).toHaveTextContent('5–5 / 5');
  expect(list).toHaveAttribute('start', '5');
  expect(within(list).getByRole('listitem')).toHaveAttribute('aria-posinset', '5');
  expect(within(list).getByRole('listitem')).toHaveAttribute('aria-setsize', '5');
  expect(next).toHaveAttribute('aria-disabled', 'true');
  expect(inputs.getByRole('button', { name: 'Назад' })).toHaveFocus();
  expect(outputs.getByRole('status')).toHaveTextContent('1–2 / 3');
  fireEvent.click(outputs.getByRole('button', { name: 'Далее' }));
  expect(screen.getByRole('list', { name: 'Выходы' })).toHaveTextContent('conclusion: Alpha');
  expect(text()).toEqual(['reference: Source (Unresolved)']);
  expect(load).toHaveBeenCalledOnce();
  act(() => within(list).getByRole('button', { name: 'Source (Unresolved)' }).focus());
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('heading', { name: 'Source (Unresolved)' })).toBeVisible();
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ focus: { type: 'entity', id: 'missing' } }));
});

it('caps long details at 50 occurrences per side and resets pages when the relation, ports or budget change', () => {
  const ports = Array.from({ length: 10_001 }, (_, i) => ({ entity: 'a', role: `port-${i}` }));
  const relation = { kind: 'proof', label: 'Many occurrences', inputs: ports, outputs: ports };
  const data = { entities: [point], relations: [{ ...relation, id: 'one' }, { ...relation, id: 'two' }] };
  const one = { type: 'relation', id: 'one' } as const;
  const two = { type: 'relation', id: 'two' } as const;
  const { rerender } = render(<KnowledgeGraph data={data} selection={one} />);
  const inputs = () => screen.getByRole('list', { name: 'Inputs' });
  const next = () => fireEvent.click(
    within(screen.getByRole('navigation', { name: 'Inputs' })).getByRole('button', { name: 'Next page' })
  );
  expect(within(inputs()).getAllByRole('listitem')).toHaveLength(50);
  expect(within(screen.getByRole('list', { name: 'Outputs' })).getAllByRole('listitem')).toHaveLength(50);
  next();
  expect(inputs()).toHaveAttribute('start', '51');
  expect(inputs().firstElementChild).toHaveTextContent('port-50: Alpha');
  rerender(<KnowledgeGraph data={data} selection={two} />);
  expect(inputs()).toHaveAttribute('start', '1');
  next();
  const reordered = { ...data, relations: [{ ...relation, id: 'two', inputs: [...ports].reverse() }] };
  rerender(<KnowledgeGraph data={reordered} selection={two} />);
  expect(inputs()).toHaveAttribute('start', '1');
  expect(inputs().firstElementChild).toHaveTextContent('port-10000: Alpha');
  next();
  rerender(<KnowledgeGraph data={reordered} selection={two} visibleBudget={1} />);
  expect(inputs()).toHaveAttribute('start', '1');
  expect(within(inputs()).getByRole('listitem')).toHaveTextContent('port-10000: Alpha');
});

it('loads a neighbourhood on demand and retries a failed load without showing stale objects', async () => {
  const load = vi
    .fn(async (_request: KnowledgeNeighborhoodRequest): Promise<KnowledgeGraphData> => single)
    .mockResolvedValueOnce({ ...single, entities: [{ ...point, unresolved: true }] })
    .mockRejectedValueOnce(new Error('private provider message'));
  function Browser() {
    const graph = useKnowledgeNavigation({ initial: { graphId: 'home' }, loadNeighborhood: load });
    return <KnowledgeGraph {...graph} />;
  }
  render(<Browser />);
  fireEvent.click(screen.getByRole('button', { name: 'Index' }));
  const stub = await screen.findByRole('button', { name: 'claim Alpha (Unresolved)' });
  fireEvent.click(stub);
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Load neighbourhood' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Could not load this neighbourhood.');
  expect(document.body.textContent).not.toContain('private provider message');
  expect(stub.isConnected).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'claim Alpha' })).toHaveFocus();
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ graphId: 'home', focus: target }));
  expect(load).toHaveBeenCalledTimes(3);
});

it('hides old objects immediately on permission changes and never restores a denied visit from history', async () => {
  const load = vi.fn(async ({ graphId, revision }: KnowledgeNeighborhoodRequest) => {
    if (revision !== 1) throw Error('denied');
    return { entities: [{ ...point, label: graphId, subgraph: { graphId: 'child', focus: target } }], relations: [] };
  });
  function Browser({ revision }: { revision: number }) {
    const graph = useKnowledgeNavigation({
      initial: { graphId: 'parent', focus: target },
      loadNeighborhood: load,
      revision,
    });
    return <KnowledgeGraph {...graph} />;
  }
  const { rerender } = render(<Browser revision={1} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open subgraph' }));
  await screen.findByRole('heading', { name: 'child' });
  rerender(<Browser revision={2} />);
  expect(screen.queryByRole('heading')).toBeNull();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Previous view' }));
  await screen.findByRole('alert');
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ graphId: 'parent', revision: 2 }));
  expect(screen.queryByRole('heading')).toBeNull();
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('lets keyboard users clear a selection that is absent from the current revision', async () => {
  const user = userEvent.setup();
  function Browser({ revision }: { revision: number }) {
    const graph = useKnowledgeNavigation({
      initial: { graphId: 'home', focus: target },
      revision,
      loadNeighborhood: async () => (revision === 2 ? { entities: [], relations: [] } : single),
    });
    return <KnowledgeGraph {...graph} />;
  }
  const { rerender } = render(<Browser revision={1} />);
  fireEvent.click(screen.getByRole('button', { name: 'Index' }));
  expect(await screen.findByRole('button', { name: 'claim Alpha' })).toHaveAttribute('aria-current', 'true');
  rerender(<Browser revision={2} />);
  const unavailable = await screen.findByText('The selected object is unavailable in this view.');
  act(() => screen.getByRole('button', { name: 'Clear selection' }).focus());
  await user.keyboard('{Enter}');
  expect(unavailable).not.toBeInTheDocument();
  rerender(<Browser revision={3} />);
  expect(await screen.findByRole('button', { name: 'claim Alpha' })).toHaveAttribute('aria-current', 'false');
  expect(screen.queryByRole('region', { name: 'Selected object' })).toBeNull();
});

it('rejects malformed provider replies before rendering objects and keyboard actions', async () => {
  const load = vi
    .fn(async (): Promise<KnowledgeGraphData> => single)
    .mockResolvedValueOnce({} as KnowledgeGraphData)
    .mockResolvedValueOnce({ entities: [{ ...point, label: {} as string }], relations: [] })
    .mockResolvedValueOnce({ entities: [{ ...point, subgraph: { graphId: '' } }], relations: [] });
  function Browser() {
    const graph = useKnowledgeNavigation({ initial: { graphId: 'home', focus: target }, loadNeighborhood: load });
    return <KnowledgeGraph {...graph} />;
  }
  render(<Browser />);
  for (let i = 0; i < 3; i++) {
    await screen.findByRole('alert');
    expect(screen.queryByRole('heading')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  }
  expect(await screen.findByRole('heading', { name: 'Alpha' })).toBeVisible();
});
