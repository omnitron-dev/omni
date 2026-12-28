import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { Chart, type ChartProps, type ChartSeries } from '../index.js';

const receive = vi.hoisted(() => vi.fn((_props: Pick<ChartProps, 'type' | 'series'>) => null));
vi.mock('react-apexcharts', () => ({ default: receive }));

afterEach(() => {
  cleanup();
  receive.mockClear();
});

it('retains numeric non-axis series and requires exactly two numeric interval endpoints', () => {
  expectTypeOf<number[]>().toExtend<ChartSeries>();
  expectTypeOf<Array<number | null>>().not.toExtend<ChartSeries>();
  expectTypeOf<[{ data: [{ x: string; y: [number] }] }]>().not.toExtend<ChartSeries>();
  expectTypeOf<[{ data: [{ x: number; y: [number, number, number] }] }]>().not.toExtend<ChartSeries>();
});

it('passes named intervals and missing observations unchanged to the lazy chart', async () => {
  const intervals: ChartSeries = [
    {
      name: 'Minutes',
      data: [
        { x: 'Focus', y: [540, 585] },
        { x: 'Start', y: [0, 1] },
        { x: 'End', y: [1439, 1440] },
        { x: 'Missing', y: null },
      ],
    },
  ];
  const numeric: ChartSeries = [
    {
      data: [
        { x: 1, y: [10, 30] },
        { x: 2, y: null },
      ],
    },
  ];
  const missing: ChartSeries = [{ data: [3, null, 5] }];
  const view = render(<Chart type="rangeBar" series={intervals} />);
  await waitFor(() => expect(receive.mock.calls.at(-1)?.[0].series).toBe(intervals));
  view.rerender(<Chart type="rangeArea" series={numeric} />);
  expect(receive.mock.calls.at(-1)?.[0].series).toBe(numeric);
  view.rerender(<Chart type="line" series={missing} />);
  expect(receive.mock.calls.at(-1)?.[0].series).toBe(missing);
});
