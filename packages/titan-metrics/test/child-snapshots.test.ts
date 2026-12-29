import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';
import { MetricsCollector } from '../src/collector.js';
import { MetricsRegistry } from '../src/registry.js';
import { MetricsService } from '../src/metrics.service.js';
import { MemoryMetricsStorage } from '../src/storage.js';
import { SQLiteMetricsStorage, type MetricsDatabase } from '../src/sql-storage.js';

afterEach(() => vi.useRealTimers());

it.each(['next tick', 'stop and restart'])('rejects an older worker snapshot after a newer result (%s)', async mode => {
  vi.useFakeTimers();
  type Workers = Array<{ app: string; pid: number; requests: number; errors: number; status: string }>;
  const old = Promise.withResolvers<Workers>(), fresh = Promise.withResolvers<Workers>();
  const getMetrics = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const drainChildSamples = vi.fn().mockResolvedValue([]);
  const registry = new MetricsRegistry();
  const collector = new MetricsCollector(registry, 'daemon',
    { enabled: true, interval: 100, process: false, system: true, rpc: true, custom: true }, { getMetrics, drainChildSamples });
  collector.start();
  try {
    if (mode === 'next tick') await vi.advanceTimersByTimeAsync(100);
    else { collector.stop(); collector.start(); }
    expect(getMetrics).toHaveBeenCalledTimes(2);
    fresh.resolve([{ app: 'api', pid: 9, requests: 3, errors: 0, status: 'online' }]);
    await vi.advanceTimersByTimeAsync(0);
    const latest = registry.toPrometheusText();
    expect(Object.fromEntries(collector.drain().map(row => [row.name, row.value]))).toEqual({
      app_instances: 1, rpc_requests_total: 3, rpc_errors_total: 0, app_status: 1,
    });
    old.resolve([
      { app: 'api', pid: 2, requests: 19, errors: 4, status: 'online' },
      { app: 'api', pid: 3, requests: 26, errors: 5, status: 'stopped' },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.toPrometheusText()).toBe(latest);
    expect(collector.drain()).toEqual([]);
    expect(drainChildSamples).toHaveBeenCalledOnce();
  } finally { collector.stop(); }
});

it('accepts ordered slow polls and out-of-order deltas only while their collection run is active', async () => {
  vi.useFakeTimers();
  const poll = Promise.withResolvers<Array<{ app: string; requests: number }>>();
  const next = Promise.withResolvers<Array<{ app: string; requests: number }>>();
  const batch = (value: number) => [{ app: 'api', samples: [
    { name: 'rpc_requests_total', timestamp: Date.now(), value, labels: { app: 'api', method: 'list' } },
  ] }];
  const first = Promise.withResolvers<ReturnType<typeof batch>>(), last = Promise.withResolvers<ReturnType<typeof batch>>();
  const drainChildSamples = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(batch(2)).mockReturnValueOnce(last.promise);
  const registry = new MetricsRegistry();
  const collector = new MetricsCollector(registry, 'daemon',
    { enabled: true, interval: 100, process: false, system: true, rpc: true, custom: true }, {
      getMetrics: vi.fn().mockReturnValueOnce(poll.promise).mockReturnValueOnce(next.promise).mockResolvedValue([{ app: 'api', requests: 3 }]),
      drainChildSamples,
    });
  collector.start();
  try {
    await vi.advanceTimersByTimeAsync(100);
    poll.resolve([{ app: 'api', requests: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.toPrometheusText()).toContain('rpc_requests_total{app="api",source="child"} 1');
    next.resolve([{ app: 'api', requests: 2 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.toPrometheusText()).toContain('rpc_requests_total{app="api",method="list"} 2');
    first.resolve(batch(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(drainChildSamples).toHaveBeenCalledTimes(3);
    expect(registry.toPrometheusText()).toContain('rpc_requests_total{app="api",method="list"} 3');
    collector.stop();
    collector.drain();
    last.resolve(batch(99));
    await vi.advanceTimersByTimeAsync(0);
    expect(collector.drain()).toEqual([]);
  } finally { collector.stop(); }
});

it('sums concurrent workers per app without accumulating polls or retaining PID identities', async () => {
  vi.useFakeTimers();
  const registry = new MetricsRegistry(undefined, 8);
  registry.define({ name: 'rpc_requests_total', type: 'counter', help: 'Calls' });
  let generation = 1;
  const collector = new MetricsCollector(registry, 'daemon',
    { enabled: true, interval: 100, process: false, system: true, rpc: true, custom: true }, {
      getMetrics: async () => [
        { app: 'one', pid: generation++, cpu: 80, memory: 90, uptime: 60, requests: 8, errors: 1, status: 'online' },
        { app: 'two', pid: generation++ },
        { app: 'one', pid: generation++, cpu: 70, memory: 95, uptime: 15, requests: 9, errors: 2, status: 'stopped' },
      ],
    });
  collector.start();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    const history = collector.drain();
    expect(history).toHaveLength(101 * 8);
    expect(history.every(point => point.labels['source'] === 'child' && !('pid' in point.labels))).toBe(true);
    expect(registry.getSeriesStatus()).toMatchObject({ activeSeries: 8, families: 7, evictedSeries: 0 });
    const visible = registry.snapshot();
    const one = visible.filter(row => row.labels['app'] === 'one');
    expect(Object.fromEntries(one.map(row => [row.name, row.value]))).toEqual({
      app_instances: 2, cpu_percent: 150, memory_bytes: 185, uptime_seconds: 15,
      rpc_requests_total: 17, rpc_errors_total: 3, app_status: 0,
    });
    expect(visible.filter(row => row.labels['app'] === 'two')).toMatchObject([{ name: 'app_instances', value: 1 }]);
    expect(registry.toPrometheusText()).not.toContain('pid=');
  } finally { collector.stop(); }
});

it('publishes the current worker set after a restart and keeps individual request deltas', async () => {
  vi.useFakeTimers();
  const getMetrics = vi.fn()
    .mockResolvedValueOnce([
      { app: 'api', pid: 3, requests: 7, errors: 2, status: 'online' },
      { app: 'api', pid: 4, requests: 8, errors: 3, status: 'online' },
    ])
    .mockResolvedValue([{ app: 'api', pid: 5, requests: 2, errors: 0, status: 'online' }]);
  const service = new MetricsService({ appName: 'daemon', collection: { interval: 100, process: false } },
    new MemoryMetricsStorage(32), {
      getMetrics,
      drainChildSamples: async () => [{ app: 'api', samples: [
        { name: 'rpc_requests_total', timestamp: Date.now(), value: 1, labels: { app: 'api', method: 'list' } },
      ] }],
    });
  service.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await service.flush();
    expect((await service.getSnapshot()).apps['api']).toMatchObject({ requests: 15, errors: 5, instances: 2, status: 'online' });
    await vi.advanceTimersByTimeAsync(100);
    await service.flush();
    expect((await service.getSnapshot()).apps['api']).toMatchObject({ requests: 2, errors: 0, instances: 1, status: 'online' });
    expect(await service.getPrometheusText()).toContain('rpc_requests_total{app="api",source="child"} 2');
    expect(await service.getPrometheusText()).toContain('rpc_requests_total{app="api",method="list"} 2');
  } finally { await service.stop(); }
});

it('keeps aggregate snapshots distinct from per-method deltas in both memory and SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'metrics-snapshots-'));
  const sqlite = new Database(join(directory, 'samples.db'));
  const db = new Kysely<MetricsDatabase>({ dialect: new SqliteDialect({ database: sqlite }) });
  try {
    sqlite.pragma('journal_mode=WAL');
    sqlite.pragma('synchronous=FULL');
    const timestamp = Date.now() - 100;
    const labels = { app: 'service', source: 'child' };
    const samples = [
      { name: 'rpc_requests_total', timestamp, value: 42, labels },
      { name: 'rpc_errors_total', timestamp, value: 3, labels },
      { name: 'app_instances', timestamp, value: 2, labels },
      { name: 'app_status', timestamp, value: 1, labels },
      { name: 'rpc_requests_total', timestamp: timestamp + 1, value: 1, labels: { app: 'service', method: 'list' } },
      { name: 'rpc_errors_total', timestamp: timestamp + 1, value: 1, labels: { app: 'service', method: 'list' } },
    ];
    for (const storage of [new MemoryMetricsStorage(32), new SQLiteMetricsStorage(db)]) {
      const service = new MetricsService({ appName: 'daemon', collection: { enabled: false }, maxSeries: 3 }, storage);
      if (storage instanceof SQLiteMetricsStorage) {
        await storage.initialize();
        await service.recordDurable(samples);
      } else {
        service.recordBatch(samples);
        await service.flush();
      }
      expect(service.getRegistry().getSeriesStatus()).toMatchObject({ activeSeries: 3, evictedSeries: 3 });
      expect((await service.getSnapshot()).apps['service']).toMatchObject({ requests: 42, errors: 3, instances: 2, status: 'online' });
      expect(await service.querySeries({ names: ['rpc_requests_total'] })).toHaveLength(2);
    }
  } finally {
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});
