import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { metricsStorageReading } from '../../src/shared/metrics-storage-reading.js';
import { OmnitronMetricsRpcService } from '../../src/services/metrics.rpc-service.js';
import type { MetricsStorageStatus } from '../../src/shared/dto/metrics.js';

const now = Date.now();
const status: MetricsStorageStatus = { type: 'postgres', durability: 'persistent', pendingSamples: 0,
  pendingBytes: 0, capacityBytes: 16777216, capacity: 50000, oldestPendingAt: null, writing: false,
  writtenSamples: 100, droppedSamples: 0, failedWrites: 0, lastWriteAt: new Date(now).toISOString(),
  lastError: null, cleanupError: null, syncError: null };

describe('the same persistence reading for health, CLI and Console', () => {
  it('never interprets missing or volatile evidence as a database commit', () => {
    expect(metricsStorageReading(null).severity).toBe('warning');
    expect(metricsStorageReading({ ...status, durability: 'volatile' }).detail).toContain('lost on restart');
    expect(metricsStorageReading({ ...status, lastWriteAt: null }).summary).toContain('awaiting');
    expect(metricsStorageReading(status).severity).toBe('success');
  });
  it('distinguishes write refusal, retention, delayed writes and loss after recovery', () => {
    const limited = metricsStorageReading({ ...status, sampledOut: 22 });
    expect(limited.detail).toContain('22 periodic readings kept live only');
    expect(limited.detail).not.toContain('lost');
    expect(metricsStorageReading({ ...status, lastError: 'disk full' }).detail).toContain('Write failed: disk full');
    expect(metricsStorageReading({ ...status, cleanupError: 'locked' }).detail).toContain('Retention failed: locked');
    expect(metricsStorageReading({ ...status, pendingSamples: 2, oldestPendingAt: new Date(now - 65000).toISOString() }, now).severity).toBe('warning');
    expect(metricsStorageReading({ ...status, droppedSamples: 1 }).detail).toContain('1 samples lost');
  });
  it('shows the last successful retention pass and warns when locked rows prevent progress', () => {
    const lastCleanup = { removed: 1000, batches: 1, more: true, maxAgeMs: 604800000, completedAt: new Date(now).toISOString() };
    const progress = metricsStorageReading({ ...status, lastCleanup });
    expect(progress.severity).toBe('success');
    expect(progress.detail).toContain('Retention removed 1000');
    expect(progress.detail).toContain('Further cleanup pending');
    const overdue = metricsStorageReading({ ...status, lastCleanup, overdueSweepDueAt: new Date(now - 3_600_000).toISOString() });
    expect(overdue.severity).toBe('warning');
    expect(overdue.detail).toContain('is still incomplete');
    expect(overdue.detail).toContain('Retention removed 1000');
    const stalled = metricsStorageReading({ ...status, lastCleanup: { ...lastCleanup, removed: 0 } });
    expect(stalled.severity).toBe('warning');
    expect(stalled.detail).toContain('without progress');
    expect(metricsStorageReading({ ...status, lastCleanup: { ...lastCleanup, more: false } }).detail).toContain('No expired samples');
  });

  it.each([
    ['index-vacuum', 'index maintenance'], ['vacuum-wal', 'vacuum waits for WAL'], ['slow-write', 'slow PostgreSQL write'],
    ['time-budget', 'cleanup time limit'],
  ] as const)(
    'keeps the warning but reports %s without claiming a scan ran', (deferred, reason) => {
      const lastCleanup = { removed: 0, batches: 0, more: true, maxAgeMs: 604800000, completedAt: new Date(now).toISOString(), deferred };
      const reading = metricsStorageReading({ ...status, lastCleanup });
      expect(reading.severity).toBe('warning');
      expect(reading.detail).toContain(reason);
      expect(reading.detail).not.toContain('Expired samples remain');
    });

  it('allows viewers to inspect storage and denies them maintenance', () => {
    const roles = (method: string) => Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, OmnitronMetricsRpcService.prototype, method).roles;
    expect(roles('getStorageStatus')).toContain('viewer');
    expect(roles('querySeries')).toContain('service_role');
    expect(roles('flush')).not.toContain('viewer');
    expect(roles('cleanup')).toEqual(['admin']);
    expect(roles('evictApp')).toEqual(['admin']);
  });
});
