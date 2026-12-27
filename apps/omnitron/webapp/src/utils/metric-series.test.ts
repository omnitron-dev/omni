import { expect, it } from 'vitest';
import type { MetricsTimeSeries } from '@omnitron-dev/omnitron/dto/services';
import { metricLines, metricScope, metricSources, type MetricScope } from './metric-series';

function pair(series: MetricsTimeSeries[], scope?: MetricScope) {
  const names = { east: 'Replica', west: 'Replica' };
  const lines = (name: string) => metricLines(series, name, '', false, names, 10_000, scope);
  return metricSources(series, lines('cpu_percent'), lines('memory_bytes'), names);
}

const report = (name: string, value: number, labels: Record<string, string> = {}, app = 'catalog/staging/api'): MetricsTimeSeries =>
  ({ name, app, labels, points: [{ timestamp: 1000, value }] });

it('pairs sparse, differently ordered readings by identity even when two registry names match', () => {
  const series = [
    report('cpu_percent', 7, { pool: 'web', node: 'west' }),
    report('memory_bytes', 512, { pool: 'web', node: 'east' }),
    report('cpu_percent', 0, { node: 'east', pool: 'web' }),
    report('memory_bytes', 0, { node: 'west', pool: 'queue' }),
    report('memory_bytes', -1, { pool: 'web', node: 'west' }),
  ];
  const original = structuredClone(series);
  const rows = pair(series);
  expect(rows).toHaveLength(3);
  expect(rows.find(row => row.search.includes('east'))).toMatchObject({
    cpu: { latest: 0 }, memory: { latest: 512 }, label: 'catalog/staging/api · Replica (east) · pool=web',
  });
  const west = rows.find(row => row.cpu?.latest === 7);
  expect(west?.cpu?.name).toContain('west');
  expect(west?.memory).toBeUndefined();
  expect(rows.find(row => row.memory?.latest === 0)?.cpu).toBeUndefined();
  expect(series).toEqual(original);
});

it('does not leak other scopes, child processes or invalid samples into the searchable list', () => {
  const one = report('cpu_percent', 5);
  const rows = pair([
    report('cpu_percent', 20, {}, 'catalog/preview/api'),
    report('cpu_percent', 10, { node: 'east' }),
    report('memory_bytes', 10, {}, one.app + '/worker'),
    report('memory_bytes', NaN, {}, 'catalog/staging/unsampled'),
    one,
  ], { localPrefixes: ['catalog/staging/'], remote: [] });
  expect(rows.map(row => row.label)).toEqual([one.app]);
  expect(pair([one], metricScope('catalog', 'missing', [], []))).toEqual([]);
});

it('distinguishes identical short names with disjoint CPU and memory histories', () => {
  const [left, right] = pair([
    report('cpu_percent', 30, {}, 'catalog/dev/api'),
    report('memory_bytes', 10, {}, 'catalog/test/api'),
  ]);
  expect(left?.cpu?.name).toBe('catalog/dev/api');
  expect(right?.memory?.name).toBe('catalog/test/api');
});
