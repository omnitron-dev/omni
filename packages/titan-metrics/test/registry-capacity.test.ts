import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsRegistry } from '../src/registry.js';
import { MetricsService } from '../src/metrics.service.js';
import { MemoryMetricsStorage } from '../src/storage.js';

const sample = (name: string, app: string, value = 1) => ({ name, labels: { app }, value, timestamp: Date.now() });

describe('one write-recency limit per registry', () => {
  afterEach(() => vi.restoreAllMocks());

  it('requires a positive integer before constructing the recency index', () => {
    for (const limit of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new MetricsRegistry([], limit)).toThrow(/maxSeries/);
    }
    expect(new MetricsRegistry().getSeriesStatus().maxSeries).toBe(10_000);
  });

  it('counts one histogram per label set and refreshes only successful writes across families', () => {
    vi.spyOn(Date, 'now').mockReturnValue(123);
    const registry = new MetricsRegistry([1, 10], 3);
    registry.counter('calls', { app: 'a', method: 'list' });
    registry.histogram('duration', {}, 5);
    registry.gauge('size', {}, 2);
    registry.counter('calls', { method: 'list', app: 'a' }, 3);
    expect(registry.getSeriesStatus().activeSeries).toBe(3);
    expect(registry.snapshot()).toHaveLength(4);
    expect(registry.toPrometheusText()).toContain('duration_bucket{le="10"} 1');
    registry.histogram('duration', {}, NaN);
    expect(() => registry.gauge('duration', {}, 5)).toThrow();
    registry.record(sample('raw', 'b'));
    expect(registry.toPrometheusText()).not.toContain('duration');
    registry.gauge('size', {}, 4);
    registry.record(sample('raw', 'b', 8));
    registry.histogram('duration', {}, 7);
    expect(registry.toPrometheusText()).not.toContain('calls');
    expect(registry.getSeriesStatus()).toEqual({ activeSeries: 3, maxSeries: 3, families: 3, evictedSeries: 2 });
    registry.histogram('duration', {}, 1);
    registry.counter('calls', { app: 'a', method: 'list' }, 2);
    const scrape = registry.toPrometheusText();
    expect(scrape).toContain('duration_sum 8');
    expect(scrape).toContain('duration_count 2');
    expect(scrape).toContain('calls{app="a",method="list"} 2');
    expect(scrape).toContain('raw{app="b"} 8');
    expect(scrape).not.toContain('size');
  });

  it('releases provisional entries on promotion and keeps gauge recency and eviction ownership', () => {
    const r = new MetricsRegistry([1], 3);
    r.record(sample('temp', 'x'));
    r.record(sample('calls', 'x', 90));
    r.record(sample('calls', 'y', 50));
    r.define({ type: 'gauge', name: 'temp', help: 'Current' });
    r.define({ type: 'counter', name: 'calls', help: 'Declared' });
    expect(r.getSeriesStatus().activeSeries).toBe(1);
    r.record(sample('calls', 'y', 2));
    r.record(sample('duration', 'x', 42));
    r.histogram('duration', { app: 'y' }, 3);
    expect(r.getSeriesStatus().evictedSeries).toBe(0);
    r.record(sample('other', 'z'));
    expect(r.toPrometheusText()).not.toContain('temp{');
    expect(r.toPrometheusText()).toContain('calls{app="y"} 2');
    expect(r.toPrometheusText()).toContain('duration_sum{app="y"} 3');
    expect(r.getSeriesStatus()).toMatchObject({ activeSeries: 3, families: 4, evictedSeries: 1 });
    r.evictApp('y');
    expect(r.getSeriesStatus()).toMatchObject({ activeSeries: 1, families: 3, evictedSeries: 1 });
    r.reset();
    expect(r.getSeriesStatus()).toMatchObject({ activeSeries: 0, families: 2, evictedSeries: 1 });
    r.record(sample('calls', 'x', 3));
    r.record(sample('calls', 'x', 4));
    expect(r.toPrometheusText()).toContain('calls{app="x"} 7');
    r.clear();
    expect(r.toPrometheusText()).toBe('');
    expect(r.getSeriesStatus()).toMatchObject({ activeSeries: 0, families: 0, evictedSeries: 1 });
    r.gauge('calls', {}, 42);
    expect(r.snapshot()).toHaveLength(1);
  });

  it('keeps a one-slot family linked and reclaims dynamic names under sustained churn', () => {
    const r = new MetricsRegistry(undefined, 1);
    for (let i = 0; i < 10_000; i++) {
      r.record(sample('dynamic_' + i, 'first'));
      r.record(sample('dynamic_' + i, 'second'));
    }
    expect(r.snapshot()).toMatchObject([{ name: 'dynamic_9999', labels: { app: 'second' } }]);
    expect(r.getSeriesStatus()).toEqual({ activeSeries: 1, maxSeries: 1, families: 1, evictedSeries: 19_999 });
  });

  it('bounds service exposition without discarding queued or stored observations', async () => {
    const service = new MetricsService({ appName: 'daemon', maxSeries: 2, collection: { enabled: false } },
      new MemoryMetricsStorage(32));
    service.record(sample('first', 'a'));
    service.recordBatch([sample('second', 'b'), sample('third', 'c')]);
    service.recordTyped('histogram', 'last', { app: 'a' }, 8);
    expect(service.getRegistry().getSeriesStatus()).toMatchObject({ activeSeries: 2, evictedSeries: 2 });
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 4, droppedSamples: 0 });
    await service.flush();
    expect(await service.querySeries({})).toHaveLength(4);
    await service.evictApp('a');
    expect(service.getRegistry().getSeriesStatus().activeSeries).toBe(1);
    expect(await service.querySeries({})).toHaveLength(2);
  });
});
