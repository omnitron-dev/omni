import { describe, it, expect, vi } from 'vitest';
import { MetricsService } from '../src/metrics.service.js';
import { prepareMetricSample } from '../src/sql-storage.js';
import { MemoryMetricsStorage } from '../src/storage.js';
import type { MetricSample } from '../src/types.js';

const sample = (value: number): MetricSample => ({ name: 'cpu', value, timestamp: Date.now(), labels: { app: 'api' } });

describe('one bounded queue and an awaited write boundary', () => {
  it('clusters new primary keys in arrival order and keeps supplied and replayed identities', () => {
    // Arrival order is independent of the source clock, including late samples.
    const points = Array.from({ length: 600 }, (_, i) => prepareMetricSample({ ...sample(i), timestamp: 900 - i }));
    const ids = points.map(point => point.id);
    expect(new Set(ids).size).toBe(points.length);
    expect(ids.every((id, i) => i === 0 || id > ids[i - 1]!)).toBe(true);
    expect(points.map(point => prepareMetricSample(point).id)).toEqual(ids);
    expect(prepareMetricSample({ ...sample(1), id: 'external-key' }).id).toBe('external-key');
  });

  it('waits for in-flight and queued writes, retries the same identities and keeps loss evidence', async () => {
    const storage = new MemoryMetricsStorage();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const batches: MetricSample[][] = [];
    let attempt = 0;
    vi.spyOn(storage, 'write').mockImplementation(async batch => {
      batches.push(batch);
      if (++attempt === 1) await gate;
      if (attempt === 2) throw new Error('database unavailable');
    });
    const errors = vi.fn();
    const svc = new MetricsService({ appName: 'test', collection: { enabled: false }, onError: errors,
      storage: { type: 'memory', batchSize: 2, maxBufferSize: 4 } }, storage);
    svc.recordBatch([sample(1), sample(2)]);
    svc.recordBatch([sample(3), sample(4), sample(5)]);
    let finished = false;
    const pending = svc.flush().finally(() => { finished = true; });
    const refusal = expect(pending).rejects.toThrow('database unavailable');
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(svc.getStorageStatus()).toMatchObject({ pendingSamples: 4, writing: true, droppedSamples: 1, writtenSamples: 0 });
    release();
    await refusal;
    expect(svc.getStorageStatus()).toMatchObject({ pendingSamples: 2, failedWrites: 1, lastError: 'database unavailable' });
    await svc.stop();
    expect(batches[2]!.map(s => s.id)).toEqual(batches[1]!.map(s => s.id));
    expect(svc.getStorageStatus()).toMatchObject({ pendingSamples: 0, pendingBytes: 0, writtenSamples: 4, droppedSamples: 1, lastError: null });
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('retries a failed page on the existing flush interval, not on every sample', async () => {
    vi.useFakeTimers();
    const storage = new MemoryMetricsStorage();
    const write = vi.spyOn(storage, 'write').mockRejectedValue(new Error('database unavailable'));
    const svc = new MetricsService({ appName: 'test', collection: { enabled: false },
      storage: { type: 'memory', batchSize: 2, flushInterval: 200 } }, storage);
    try {
      svc.start();
      // A threshold flush fails shortly before a scheduled flush. The latter
      // must still run on time, even though the last failure was only 20 ms ago.
      await vi.advanceTimersByTimeAsync(180);
      svc.recordBatch([sample(1), sample(2)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.getStorageStatus().failedWrites).toBe(1);
      for (let n = 3; n <= 10; n++) {
        svc.record(sample(n));
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(write).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(12);
      expect(write).toHaveBeenCalledTimes(2);
      const first = write.mock.calls[0]![0];
      expect(write.mock.calls[1]![0]).toEqual(first);
      await vi.advanceTimersByTimeAsync(199);
      svc.recordTyped('gauge', 'cpu', { app: 'api' }, 11);
      svc.recordBatch([sample(12)]);
      expect(write).toHaveBeenCalledTimes(2);
      expect(svc.getStorageStatus()).toMatchObject({ pendingSamples: 12, failedWrites: 2, droppedSamples: 0 });
      write.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(1);
      expect(write.mock.calls[2]![0]).toEqual(first);
      const committed = write.mock.calls.slice(2).flatMap(([page]) => page);
      expect(committed.map(s => s.value)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      expect(new Set(committed.map(s => s.id)).size).toBe(12);
      expect(svc.getStorageStatus()).toMatchObject({ writtenSamples: 12, pendingSamples: 0, pendingBytes: 0, lastError: null });
      svc.recordBatch([sample(13), sample(14)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.getStorageStatus().writtenSamples).toBe(14);
    } finally {
      write.mockResolvedValue(undefined);
      try { await svc.stop(); } finally { vi.useRealTimers(); }
    }
  });

  it('does not delay explicit, durable or stop writes and recovers without a periodic timer', async () => {
    vi.useFakeTimers();
    const storage = new MemoryMetricsStorage();
    const write = vi.spyOn(storage, 'write').mockResolvedValue(undefined).mockRejectedValueOnce(new Error('busy'));
    const svc = new MetricsService({ appName: 'test', collection: { enabled: false },
      storage: { type: 'postgres', batchSize: 1, flushInterval: 100 } }, {
      capabilities: { type: 'postgres', durability: 'persistent' }, write,
      query: storage.query.bind(storage), getLatest: storage.getLatest.bind(storage),
      cleanup: storage.cleanup.bind(storage), evictApp: storage.evictApp.bind(storage),
    });
    try {
      svc.record(sample(1));
      await vi.advanceTimersByTimeAsync(0);
      await expect(svc.recordDurable([sample(2)])).resolves.toMatchObject({ samples: 1 });
      await vi.advanceTimersByTimeAsync(99);
      svc.record(sample(3));
      expect(write).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      svc.record(sample(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.getStorageStatus().writtenSamples).toBe(4);
      expect(write.mock.calls[2]![0]).toEqual(write.mock.calls[0]![0]);
      write.mockRejectedValueOnce(new Error('busy'));
      svc.record(sample(5));
      await vi.advanceTimersByTimeAsync(0);
      write.mockRejectedValueOnce(new Error('still busy'));
      await expect(svc.flush()).rejects.toThrow('still busy');
      await svc.stop();
      expect(svc.getStorageStatus()).toMatchObject({ failedWrites: 3, pendingSamples: 0, writtenSamples: 5 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds UTF-8 bytes and exposes rejected samples without an unhandled rejection', async () => {
    const storage = new MemoryMetricsStorage();
    vi.spyOn(storage, 'write').mockRejectedValue(new Error('offline'));
    const svc = new MetricsService({ appName: 'test', collection: { enabled: false },
      storage: { type: 'memory', maxBufferBytes: 300, batchSize: 1 } }, storage);
    svc.record(sample(1));
    await vi.waitFor(() => expect(svc.getStorageStatus().failedWrites).toBe(1));
    svc.record({ ...sample(2), labels: { text: 'я'.repeat(1000) } });
    expect(svc.getStorageStatus().pendingBytes).toBeLessThanOrEqual(300);
    expect(svc.getStorageStatus().droppedSamples).toBe(1);
    await expect(svc.recordDurable([sample(3)])).rejects.toThrow('cannot confirm durable');
  });

  it('does not retry committed storage when a notification fails', async () => {
    const storage = new MemoryMetricsStorage();
    const write = vi.spyOn(storage, 'write');
    const svc = new MetricsService({ appName: 'test', collection: { enabled: false }, sync: {
      enabled: true, onFlush: async () => { throw new Error('notification unavailable'); },
    } }, storage);
    svc.record(sample(1));
    await svc.flush();
    await svc.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(svc.getStorageStatus()).toMatchObject({ pendingSamples: 0, syncError: 'notification unavailable' });
  });
});
