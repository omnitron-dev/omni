import { render, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ComparisonScale, type ComparisonScaleProps, type ComparisonScaleRow } from './index.js';

const rows = [
  { id: 'a', label: 'Alpha', value: 0, shape: 'circle' },
  { id: 'b', label: 'Beta', value: 12, shape: 'diamond' },
  { id: 'c', label: 'Gamma', value: 12, shape: 'square' },
  { id: 'd', label: 'Delta', value: 24, shape: 'triangle' },
  { id: 'e', label: 'No sample', value: null, shape: 'circle' },
] as const satisfies readonly ComparisonScaleRow[];

const props: ComparisonScaleProps = {
  min: 0, max: 24, caption: 'Latency', unit: 'ms', rows, missingLabel: 'No data',
};

describe('ComparisonScale', () => {
  it('has one native text table, a common range and no progress semantics', () => {
    const { getByRole, getAllByRole, queryByRole } = render(<ComparisonScale {...props} />);
    expect(getAllByRole('table')).toHaveLength(1);
    const table = getByRole('table', { name: 'Latency (0–24 ms)' });
    expect(queryByRole('progressbar')).toBeNull();
    expect(queryByRole('img')).toBeNull();
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    rows.forEach(({ label, value, shape }) => {
      const row = within(table).getByRole('rowheader', { name: label }).closest('tr')!;
      const cell = within(row).getByRole('cell');
      expect(cell.textContent).toBe(value === null ? 'No data' : String(value));
      const track = cell.querySelector('[data-prism-scale-track]')!;
      expect(track.getAttribute('aria-hidden')).toBe('true');
      const marker = track.querySelector('svg');
      if (value === null) expect(marker).toBeNull();
      else {
        expect(marker?.style.left).toBe(`${(value / 24) * 100}%`);
        expect(marker?.dataset.prismScaleMarker).toBe(shape);
      }
    });
  });

  it('keeps equal values and distinct symbols aligned after a reorder', () => {
    const { getAllByRole, rerender } = render(<ComparisonScale {...props} />);
    rerender(<ComparisonScale {...props} rows={[...rows].reverse()} />);
    const rendered = getAllByRole('row');
    expect(rendered.map((row) => row.querySelector('th')?.textContent)).toEqual([...rows].reverse().map((r) => r.label));
    const middle = rendered.slice(2, 4).map((row) => row.querySelector('svg')!);
    expect(middle.map((m) => m.style.left)).toEqual(['50%', '50%']);
    expect(middle.map((m) => m.firstElementChild?.tagName.toLowerCase())).toEqual(['rect', 'path']);
  });

  it('uses a nonzero origin and formats endpoints and results, skipping missing values', () => {
    const { getByRole, getByText } = render(
      <ComparisonScale
        {...props}
        caption="Разница"
        unit="мс"
        min={-1}
        max={1}
        rows={[rows[0], rows[4]]}
        formatValue={(n) => n.toFixed(1).replace('.', ',')}
        missingLabel="Нет данных"
      />,
    );
    expect(getByRole('table', { name: 'Разница (-1,0–1,0 мс)' }).querySelector('svg')?.style.left).toBe('50%');
    expect(getByText('0,0')).toBeInTheDocument();
    expect(getByText('Нет данных')).toBeInTheDocument();
  });

  it.each([
    { min: 24 }, { min: 25 }, { min: NaN }, { max: Infinity },
    { rows: [rows[0], rows[0]] },
    ...[-1, 25, NaN, Infinity].map((value) => ({ rows: [{ ...rows[0], value }] })),
  ])('rejects malformed or misleading input %j', (overrides) => {
    expect(() => renderToString(<ComparisonScale {...props} {...overrides} />)).toThrow(RangeError);
  });

  it.each([
    { min: null },
    { max: '24' },
    { min: false },
    { rows: [{ ...rows[0], id: 1 }, { ...rows[1], id: '1' }] },
    { rows: [{ ...rows[0], id: undefined }] },
    { rows: [{ ...rows[0], shape: 'unknown' }] },
    { rows: [{ ...rows[0], shape: 'toString' }] },
    { rows: [{ ...rows[0], shape: ['circle'] }] },
  ])('rejects untyped input before rendering a misleading scale %j', (overrides) => {
    const input: unknown = { ...props, ...overrides };
    expect(() => renderToString(<ComparisonScale {...(input as ComparisonScaleProps)} />)).toThrow(RangeError);
  });
});
