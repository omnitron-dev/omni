import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { VirtualList } from './virtual-list.js';

// Supply only the geometry missing from happy-dom. Keep the real virtualizer,
// row measurements and scroll notifications in the path under test.
function viewport() {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(48);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VirtualList', () => {
  it('renders a short list and clears all rows when access changes', () => {
    viewport();
    const rows = ['first', 'second', 'third'];
    const view = (items: string[]) => (
      <VirtualList items={items} getKey={(item) => item} maxHeight={240}>
        {(item) => <div data-testid="row">{item}</div>}
      </VirtualList>
    );
    const { rerender } = render(view(rows));
    expect(screen.getAllByTestId('row').map((row) => row.textContent)).toEqual(rows);
    rerender(view([]));
    expect(screen.queryAllByTestId('row')).toHaveLength(0);
  });

  it('limits key lookups to the visible window when scrolling through a large stable list', () => {
    viewport();
    const items = Array.from({ length: 10_000 }, (_, i) => i);
    let keys = 0;
    const getKey = (id: number) => {
      keys++;
      return id;
    };
    const view = (label: string, data = items) => (
      <VirtualList items={data} getKey={getKey} maxHeight={240}>
        {(id) => (
          <div data-testid="row">
            {label} {id}
          </div>
        )}
      </VirtualList>
    );
    const { container, rerender } = render(view('first'));
    const scroller = container.firstElementChild!;
    const mount = keys;
    rerender(view('second'));
    const update = keys - mount;
    expect(screen.getByText('second 0')).toBeInTheDocument();
    for (let page = 1; page <= 10; page++) {
      fireEvent.scroll(scroller, { target: { scrollTop: page * 100 * 48 } });
      expect(screen.getByText('second ' + page * 100)).toBeInTheDocument();
    }
    const scroll = keys - mount - update;
    expect(screen.getAllByTestId('row').length).toBeLessThanOrEqual(15);
    const beforeReplacement = keys;
    rerender(
      view(
        'replacement',
        items.map((id) => id + items.length)
      )
    );
    const replacement = keys - beforeReplacement;
    if (process.env.PRISM_MEASURE_LIST) console.info({ mount, update, scroll, replacement });
    expect(screen.getByText('replacement 11000')).toBeInTheDocument();
    expect(screen.queryByText('second 1000')).not.toBeInTheDocument();
    expect(mount).toBeLessThan(2 * items.length);
    expect(update).toBeLessThan(100);
    expect(scroll).toBeLessThan(1000);
    expect(replacement).toBeLessThan(2 * items.length);
  });

  it('retains DOM identity on reorder and invalidates stale keys and estimates', () => {
    viewport();
    const items = Array.from({ length: 100 }, (_, i) => i);
    const getKey = (id: number) => 'a-' + id;
    const list = (data: number[], key = getKey, estimateSize = 48) => (
      <VirtualList items={data} getKey={key} estimateSize={estimateSize} maxHeight={240}>
        {(id) => <span>Row {id}</span>}
      </VirtualList>
    );
    const { container, rerender } = render(list(items));
    const first = screen.getByText('Row 0');
    const reordered = [1, 0, ...items.slice(2)];
    rerender(list(reordered));
    expect(screen.getByText('Row 0')).toBe(first);
    expect(first.parentElement).toHaveAttribute('data-index', '1');
    const newScope = (id: number) => 'b-' + id;
    rerender(list(reordered, newScope));
    expect(first).not.toBeInTheDocument();
    const sizer = container.firstElementChild!.firstElementChild!;
    const initialHeight = getComputedStyle(sizer).height;
    rerender(list(reordered, newScope, 80));
    expect(getComputedStyle(sizer).height).not.toBe(initialHeight);
  });

  it('checks the pixel threshold with padding and rearms for a new tail, not an inline callback', () => {
    viewport();
    const reached = vi.fn();
    const items = Array.from({ length: 20 }, (_, i) => i);
    const view = (data: number[]) => (
      <VirtualList items={data} getKey={(id) => id} maxHeight={240} paddingY={16} onEndReached={() => reached()}>
        {(id) => <div>Row {id}</div>}
      </VirtualList>
    );
    const { container, rerender } = render(view([]));
    rerender(view(items));
    const scroll = (distance: number) =>
      fireEvent.scroll(container.firstElementChild!, {
        target: { scrollTop: 20 * 48 + 2 * 16 - 240 - distance },
      });
    scroll(201);
    expect(reached).not.toHaveBeenCalled();
    scroll(200);
    scroll(150);
    rerender(view([...items]));
    expect(reached).toHaveBeenCalledTimes(1);
    rerender(view([...items, 20]));
    expect(reached).toHaveBeenCalledTimes(2);
    rerender(view([...items, 21]));
    expect(reached).toHaveBeenCalledTimes(3);
    rerender(view([]));
    expect(reached).toHaveBeenCalledTimes(3);
  });
});
