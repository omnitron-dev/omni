/**
 * Unit tests for ProcessHealthChecker
 *
 * Tests health checks, status reporting, events, and trend analysis
 */

import 'reflect-metadata';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProcessHealthChecker } from '../../src/process-health.js';
import type { IHealthStatus, ServiceProxy } from '../../src/types.js';

// Mock logger
const createMockLogger = () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  child: vi.fn().mockReturnThis(),
});

// Mock service proxy
const createMockProxy = (healthStatus: IHealthStatus['status'] = 'healthy'): ServiceProxy<any> =>
  ({
    __processId: 'test-process',
    __destroy: vi.fn().mockResolvedValue(undefined),
    __getMetrics: vi.fn().mockResolvedValue({ cpu: 50, memory: 512, requests: 100, errors: 0 }),
    __getHealth: vi.fn().mockResolvedValue({
      status: healthStatus,
      checks: [{ name: 'general', status: healthStatus === 'healthy' ? 'pass' : 'fail' }],
      timestamp: Date.now(),
    }),
  }) as any;

describe('ProcessHealthChecker', () => {
  let checker: ProcessHealthChecker;
  let mockLogger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockLogger = createMockLogger();
    checker = new ProcessHealthChecker(mockLogger as any);
  });

  afterEach(() => {
    checker.removeAllListeners();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('Monitor lifetime', () => {
    const options = { interval: 1_000, timeout: 5_000, retries: 3 };
    const healthy: IHealthStatus = { status: 'healthy', checks: [], timestamp: 1 };
    const failed: IHealthStatus = { status: 'unhealthy', checks: [], timestamp: 2 };

    it('keeps the first pending probe inside the interval guard', async () => {
      const pending = Promise.withResolvers<IHealthStatus>();
      const proxy = createMockProxy();
      vi.mocked(proxy.__getHealth).mockReturnValueOnce(pending.promise);
      checker.startMonitoring('http', proxy, options);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(1);
      pending.resolve(healthy);
      await vi.advanceTimersByTimeAsync(500);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(2);
      expect(checker.getHealthHistory('http')).toHaveLength(2);
    });

    it.each(['stop', 'destroy'])('releases a pending deadline on %s and ignores a late answer', async (action) => {
      const pending = Promise.withResolvers<IHealthStatus>();
      const proxy = createMockProxy();
      vi.mocked(proxy.__getHealth).mockReturnValueOnce(pending.promise);
      checker.startMonitoring('http', proxy, options);
      if (action === 'stop') checker.stopMonitoring('http');
      else checker.destroy();
      expect(vi.getTimerCount()).toBe(0);
      pending.resolve(failed);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(1);
      expect(checker.getHealthHistory('http')).toEqual([]);
    });

    it('retires the old interval without releasing or writing to a replacement with the same ID', async () => {
      const old = createMockProxy();
      const next = createMockProxy();
      const previous = Promise.withResolvers<IHealthStatus>();
      const current = Promise.withResolvers<IHealthStatus>();
      vi.mocked(old.__getHealth).mockResolvedValueOnce(healthy).mockReturnValueOnce(previous.promise);
      vi.mocked(next.__getHealth).mockReturnValueOnce(current.promise);
      const changed = vi.fn();
      checker.on('health:change', changed);
      checker.startMonitoring('http', old, options);
      await vi.advanceTimersByTimeAsync(1_000);
      checker.stopMonitoring('http');
      checker.startMonitoring('http', next, options);
      previous.resolve(failed);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(checker.getHealth('http')).toBeNull();
      expect(next.__getHealth).toHaveBeenCalledTimes(1);
      current.resolve(healthy);
      await vi.advanceTimersByTimeAsync(0);
      expect(checker.getHealthHistory('http')).toEqual([healthy]);
      expect(changed).not.toHaveBeenCalled();
    });

    it('stops a retry in backoff after a synchronous proxy failure', async () => {
      const proxy = createMockProxy();
      vi.mocked(proxy.__getHealth).mockImplementationOnce(() => {
        throw new Error('offline');
      });
      checker.startMonitoring('http', proxy, options);
      await vi.advanceTimersByTimeAsync(1);
      checker.stopMonitoring('http');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(1);
      expect(checker.getHealth('http')).toBeNull();
    });

    it('does not retry when the proxy itself stops the monitor and throws', async () => {
      const proxy = createMockProxy();
      vi.mocked(proxy.__getHealth).mockImplementationOnce(() => {
        checker.stopMonitoring('http');
        throw new Error('retired');
      });
      checker.startMonitoring('http', proxy, options);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(checker.getHealth('http')).toBeNull();
    });

    it('observes a late rejection when the proxy retires before returning its promise', async () => {
      const pending = Promise.withResolvers<IHealthStatus>();
      const proxy = createMockProxy();
      vi.mocked(proxy.__getHealth).mockImplementationOnce(() => {
        checker.stopMonitoring('http');
        return pending.promise;
      });
      checker.startMonitoring('http', proxy, options);
      expect(vi.getTimerCount()).toBe(0);
      pending.reject(new Error('late'));
      await vi.advanceTimersByTimeAsync(6_000);
      expect(proxy.__getHealth).toHaveBeenCalledTimes(1);
      expect(checker.getHealth('http')).toBeNull();
    });

    it('cancels the metrics fallback without publishing a failure in the replacement', async () => {
      const pending = Promise.withResolvers<unknown>();
      const fallback = { __getMetrics: () => pending.promise };
      checker.startMonitoring('http', fallback as never, options);
      checker.stopMonitoring('http');
      expect(vi.getTimerCount()).toBe(0);
      checker.startMonitoring('http', createMockProxy(), options);
      await vi.advanceTimersByTimeAsync(0);
      pending.reject(new Error('old connection'));
      await vi.advanceTimersByTimeAsync(0);
      expect(checker.getHealthHistory('http')).toHaveLength(1);
      expect(checker.isHealthy('http')).toBe(true);
    });

    it('does not carry a failure count across a replacement inside a health listener', async () => {
      const first = createMockProxy('unhealthy');
      vi.mocked(first.__getHealth).mockResolvedValueOnce(healthy);
      const second = createMockProxy('unhealthy');
      const critical = vi.fn();
      checker.on('health:critical', critical);
      checker.once('health:change', () => {
        checker.stopMonitoring('http');
        checker.startMonitoring('http', second, options);
      });
      checker.startMonitoring('http', first, options);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(second.__getHealth).toHaveBeenCalledTimes(5);
      expect(critical).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(critical).toHaveBeenCalledTimes(1);
    });
  });

  describe('Start Monitoring', () => {
    it('should start health monitoring for a process', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 3 });

      // Initial check happens immediately
      await vi.advanceTimersByTimeAsync(100);
      expect(proxy.__getHealth).toHaveBeenCalled();
    });

    it('should perform checks at specified interval', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 3 });

      await vi.advanceTimersByTimeAsync(3500);

      // Initial + 3 interval checks
      expect(proxy.__getHealth).toHaveBeenCalledTimes(4);
    });

    it('should use default options if not specified', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, {});

      // Default interval is 30000ms
      await vi.advanceTimersByTimeAsync(30100);

      expect(proxy.__getHealth).toHaveBeenCalled();
    });

    it('should not start if already monitoring', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      checker.startMonitoring('proc-1', proxy, { interval: 1000 });

      await vi.advanceTimersByTimeAsync(1500);

      // Should only have one monitoring running
      expect((proxy.__getHealth as vi.Mock).mock.calls.length).toBeLessThanOrEqual(3);
    });

    it('should log debug message when starting', () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });

      expect(mockLogger.debug).toHaveBeenCalledWith({ processId: 'proc-1' }, 'Starting health monitoring');
    });
  });

  describe('Stop Monitoring', () => {
    it('should stop health monitoring', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(2500);

      const callsBefore = (proxy.__getHealth as vi.Mock).mock.calls.length;

      checker.stopMonitoring('proc-1');

      await vi.advanceTimersByTimeAsync(2000);

      expect(proxy.__getHealth).toHaveBeenCalledTimes(callsBefore);
    });

    it('should clear health history on stop', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(1500);

      checker.stopMonitoring('proc-1');

      expect(checker.getHealth('proc-1')).toBeNull();
      expect(checker.getHealthHistory('proc-1')).toEqual([]);
    });

    it('should handle stopping non-existent monitoring', () => {
      expect(() => checker.stopMonitoring('non-existent')).not.toThrow();
    });

    it('should log debug message when stopping', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      checker.stopMonitoring('proc-1');

      expect(mockLogger.debug).toHaveBeenCalledWith({ processId: 'proc-1' }, 'Stopped health monitoring');
    });
  });

  describe('Get Health Status', () => {
    it('should return current health status', async () => {
      const proxy = createMockProxy('healthy');

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      const health = checker.getHealth('proc-1');

      expect(health?.status).toBe('healthy');
    });

    it('should return null if no health recorded', () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });

      // Without advancing time, no health check has completed
      // Note: Initial check starts async, so might be null
      // Let's check without any time advancement
      const healthBefore = checker.getHealthHistory('proc-1');
      expect(healthBefore.length).toBe(0);
    });

    it('should return null for unknown process', () => {
      expect(checker.getHealth('unknown')).toBeNull();
    });
  });

  describe('Get Health History', () => {
    it('should return health history', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(3500);

      const history = checker.getHealthHistory('proc-1');

      expect(history.length).toBeGreaterThanOrEqual(3);
    });

    it('should return empty array for unknown process', () => {
      expect(checker.getHealthHistory('unknown')).toEqual([]);
    });

    it('should limit history to 100 entries', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 10 });

      // Collect more than 100 entries
      await vi.advanceTimersByTimeAsync(1500);

      const history = checker.getHealthHistory('proc-1');
      expect(history.length).toBeLessThanOrEqual(100);
    });
  });

  describe('isHealthy', () => {
    it('should return true for healthy process', async () => {
      const proxy = createMockProxy('healthy');

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      expect(checker.isHealthy('proc-1')).toBe(true);
    });

    it('should return false for unhealthy process', async () => {
      const proxy = createMockProxy('unhealthy');

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      expect(checker.isHealthy('proc-1')).toBe(false);
    });

    it('should return false for degraded process', async () => {
      const proxy = createMockProxy('degraded');

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      expect(checker.isHealthy('proc-1')).toBe(false);
    });

    it('should return false for unknown process', () => {
      expect(checker.isHealthy('unknown')).toBe(false);
    });

    it('says whether the probe timed out or the process was unreachable', async () => {
      // Three consecutive failures replace the worker, so the recorded reason
      // is what an operator reads when asking why. A worker that merely
      // answered slowly under load and one that refused the connection used to
      // produce the same sentence, `Failed to connect to process`.
      const slow = {
        __processId: 'test-process',
        __destroy: vi.fn(),
        // Never settles: the health check's own timeout has to fire.
        __getMetrics: vi.fn(() => new Promise(() => {})),
      } as never;

      checker.startMonitoring('slow', slow, { interval: 1000, timeout: 50 });
      await vi.advanceTimersByTimeAsync(200);

      const slowStatus = checker.getHealth('slow');
      expect(slowStatus?.status).toBe('unhealthy');
      expect(slowStatus?.checks[0]?.message).toMatch(/did not answer the health probe in time/);

      const refusing = {
        __processId: 'test-process',
        __destroy: vi.fn(),
        __getMetrics: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      } as never;

      checker.startMonitoring('refusing', refusing, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      const refusedStatus = checker.getHealth('refusing');
      expect(refusedStatus?.checks[0]?.message).toMatch(/Failed to reach process: .*ECONNREFUSED/);
    });

    it('returns false for a process that exposes no probe at all', async () => {
      // The basic check pings `__getMetrics` to ask "can I call anything on
      // this process". It used to skip the ping when the method was absent and
      // fall through to `status: 'healthy'` — reporting a process fine having
      // verified nothing about it. "I could not check" is not "it is fine".
      //
      // The guard that skipped it, `'__getMetrics' in proxy`, never fired in
      // practice because a Netron interface proxy answers `in` for every name,
      // so the dangerous branch was reachable only for a plain object. It is
      // still the wrong answer to give.
      const bare = { __processId: 'test-process', __destroy: vi.fn() } as never;

      checker.startMonitoring('proc-1', bare, { interval: 1000 });
      await vi.advanceTimersByTimeAsync(100);

      expect(checker.isHealthy('proc-1')).toBe(false);
    });
  });

  describe('Health Check with Retries', () => {
    it('should retry on health check failure', async () => {
      const proxy = createMockProxy();
      let attempts = 0;
      (proxy.__getHealth as vi.Mock).mockImplementation(async () => {
        attempts++;
        if (attempts < 3) {
          throw new Error('Temporary failure');
        }
        return { status: 'healthy', checks: [], timestamp: Date.now() };
      });

      checker.startMonitoring('proc-1', proxy, { interval: 5000, timeout: 1000, retries: 3 });

      // Wait for initial check with retries (each retry has 1000ms delay)
      await vi.advanceTimersByTimeAsync(3500);

      expect(attempts).toBe(3);
      expect(checker.isHealthy('proc-1')).toBe(true);
    });

    it('should mark unhealthy after retries exhausted', async () => {
      const proxy = createMockProxy();
      (proxy.__getHealth as vi.Mock).mockRejectedValue(new Error('Persistent failure'));

      checker.startMonitoring('proc-1', proxy, { interval: 5000, timeout: 1000, retries: 2 });

      await vi.advanceTimersByTimeAsync(3500);

      expect(checker.isHealthy('proc-1')).toBe(false);
    });
  });

  describe('Health Check Timeout', () => {
    it('should timeout slow health checks', async () => {
      const proxy = createMockProxy();
      (proxy.__getHealth as vi.Mock).mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10000));
        return { status: 'healthy', checks: [], timestamp: Date.now() };
      });

      checker.startMonitoring('proc-1', proxy, { interval: 5000, timeout: 100, retries: 1 });

      await vi.advanceTimersByTimeAsync(2000);

      expect(checker.isHealthy('proc-1')).toBe(false);
    });
  });

  describe('Fallback Health Check', () => {
    it('should use basic health check when __getHealth not available', async () => {
      const proxy = {
        __processId: 'test-process',
        __destroy: vi.fn(),
        __getMetrics: vi.fn().mockResolvedValue({ cpu: 50, memory: 512 }),
      } as any;

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(100);

      // Should use basic connectivity check
      expect(proxy.__getMetrics).toHaveBeenCalled();
    });

    it('should return healthy when basic check passes', async () => {
      const proxy = {
        __processId: 'test-process',
        __destroy: vi.fn(),
        __getMetrics: vi.fn().mockResolvedValue({ cpu: 50, memory: 512 }),
      } as any;

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(100);

      const health = checker.getHealth('proc-1');
      expect(health?.status).toBe('healthy');
      expect(health?.checks[0].name).toBe('connectivity');
      expect(health?.checks[0].status).toBe('pass');
    });

    it('should return unhealthy when basic check fails', async () => {
      const proxy = {
        __processId: 'test-process',
        __destroy: vi.fn(),
        __getMetrics: vi.fn().mockRejectedValue(new Error('Connection failed')),
      } as any;

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(100);

      const health = checker.getHealth('proc-1');
      expect(health?.status).toBe('unhealthy');
      expect(health?.checks[0].status).toBe('fail');
    });
  });

  describe('Health Change Events', () => {
    it('should emit health:change on status transition', async () => {
      const proxy = createMockProxy('healthy');
      let currentStatus: IHealthStatus['status'] = 'healthy';

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => ({
        status: currentStatus,
        checks: [],
        timestamp: Date.now(),
      }));

      const handler = vi.fn();
      checker.on('health:change', handler);

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(100);

      // Change to unhealthy
      currentStatus = 'unhealthy';
      await vi.advanceTimersByTimeAsync(1100);

      expect(handler).toHaveBeenCalledWith('proc-1', expect.objectContaining({ status: 'unhealthy' }));
    });

    it('should not emit event when status unchanged', async () => {
      const proxy = createMockProxy('healthy');

      const handler = vi.fn();
      checker.on('health:change', handler);

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(3500);

      // Status stays healthy, no change events
      expect(handler).not.toHaveBeenCalled();
    });

    it('should log status change', async () => {
      const proxy = createMockProxy('healthy');
      let currentStatus: IHealthStatus['status'] = 'healthy';

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => ({
        status: currentStatus,
        checks: [],
        timestamp: Date.now(),
      }));

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(100);

      currentStatus = 'unhealthy';
      await vi.advanceTimersByTimeAsync(1100);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          processId: 'proc-1',
          oldStatus: 'healthy',
          newStatus: 'unhealthy',
        }),
        'Process health status changed'
      );
    });
  });

  describe('Critical Health Events', () => {
    it('should emit health:critical after consecutive failures', async () => {
      const proxy = createMockProxy('unhealthy');

      const handler = vi.fn();
      checker.on('health:critical', handler);

      checker.startMonitoring('proc-1', proxy, { interval: 100, timeout: 50, retries: 1 });

      // Wait for more than 5 consecutive failures
      await vi.advanceTimersByTimeAsync(800);

      expect(handler).toHaveBeenCalled();
    });

    it('should reset failure count on healthy check', async () => {
      const proxy = createMockProxy('unhealthy');
      let currentStatus: IHealthStatus['status'] = 'unhealthy';

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => ({
        status: currentStatus,
        checks: [],
        timestamp: Date.now(),
      }));

      const handler = vi.fn();
      checker.on('health:critical', handler);

      checker.startMonitoring('proc-1', proxy, { interval: 100, timeout: 50, retries: 1 });

      // 3 failures
      await vi.advanceTimersByTimeAsync(350);

      // Recover
      currentStatus = 'healthy';
      await vi.advanceTimersByTimeAsync(150);

      // 3 more failures
      currentStatus = 'unhealthy';
      await vi.advanceTimersByTimeAsync(350);

      // Should not have emitted critical because count was reset
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('Analyze Trends', () => {
    it('should analyze stable trends', async () => {
      const proxy = createMockProxy('healthy');

      checker.startMonitoring('proc-1', proxy, { interval: 100 });

      await vi.advanceTimersByTimeAsync(2500);

      const analysis = checker.analyzeTrends('proc-1');

      expect(analysis.trend).toBe('stable');
      expect(analysis.availability).toBe(1);
    });

    it('should analyze improving trends', async () => {
      const proxy = createMockProxy('healthy');
      let checkCount = 0;

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => {
        checkCount++;
        // First 10 are mostly unhealthy, last 10 are healthy
        const status = checkCount <= 10 ? (checkCount <= 8 ? 'unhealthy' : 'healthy') : 'healthy';
        return { status, checks: [], timestamp: Date.now() };
      });

      checker.startMonitoring('proc-1', proxy, { interval: 100 });

      await vi.advanceTimersByTimeAsync(2500);

      const analysis = checker.analyzeTrends('proc-1');

      expect(analysis.trend).toBe('improving');
    });

    it('should analyze degrading trends', async () => {
      const proxy = createMockProxy('healthy');
      let checkCount = 0;

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => {
        checkCount++;
        // First 10 (older history) should be mostly healthy
        // Last 10 (recent history) should be mostly unhealthy
        // olderHistory is slice(-20, -10), recentHistory is slice(-10)
        // So with 20 checks: checks 1-10 are older (healthy), checks 11-20 are recent (unhealthy)
        const status = checkCount <= 10 ? 'healthy' : 'unhealthy';
        return { status, checks: [], timestamp: Date.now() };
      });

      checker.startMonitoring('proc-1', proxy, { interval: 100 });

      // Need at least 20 checks: 10 for older, 10 for recent
      await vi.advanceTimersByTimeAsync(2200);

      const analysis = checker.analyzeTrends('proc-1');

      expect(analysis.trend).toBe('degrading');
    });

    it('should return stable for insufficient history', () => {
      const proxy = createMockProxy('healthy');

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });

      // Only 1 check
      const analysis = checker.analyzeTrends('proc-1');

      expect(analysis.trend).toBe('stable');
    });

    it('should return stable for unknown process', () => {
      const analysis = checker.analyzeTrends('unknown');

      expect(analysis.trend).toBe('stable');
      expect(analysis.availability).toBe(0);
    });

    it('should calculate availability correctly', async () => {
      const proxy = createMockProxy('healthy');
      let checkCount = 0;

      (proxy.__getHealth as vi.Mock).mockImplementation(async () => {
        checkCount++;
        // Alternate between healthy and unhealthy
        const status = checkCount % 2 === 0 ? 'unhealthy' : 'healthy';
        return { status, checks: [], timestamp: Date.now() };
      });

      checker.startMonitoring('proc-1', proxy, { interval: 100 });

      await vi.advanceTimersByTimeAsync(1100);

      const analysis = checker.analyzeTrends('proc-1');

      expect(analysis.availability).toBeCloseTo(0.5, 1);
    });
  });

  describe('Error Handling', () => {
    it('should handle health check errors gracefully', async () => {
      const proxy = createMockProxy();
      (proxy.__getHealth as vi.Mock).mockRejectedValue(new Error('Network error'));

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(1500);

      expect(mockLogger.error).toHaveBeenCalled();
      expect(checker.isHealthy('proc-1')).toBe(false);
    });

    it('should record error health status', async () => {
      const proxy = createMockProxy();
      (proxy.__getHealth as vi.Mock).mockRejectedValue(new Error('Check failed'));

      checker.startMonitoring('proc-1', proxy, { interval: 1000, timeout: 5000, retries: 1 });

      await vi.advanceTimersByTimeAsync(1500);

      const health = checker.getHealth('proc-1');
      expect(health?.status).toBe('unhealthy');
      expect(health?.checks[0].status).toBe('fail');
      expect(health?.checks[0].message).toContain('Check failed');
    });
  });

  describe('Multiple Processes', () => {
    it('should monitor multiple processes independently', async () => {
      const proxy1 = createMockProxy('healthy');
      const proxy2 = createMockProxy('unhealthy');

      checker.startMonitoring('proc-1', proxy1, { interval: 1000 });
      checker.startMonitoring('proc-2', proxy2, { interval: 1000 });

      await vi.advanceTimersByTimeAsync(100);

      expect(checker.isHealthy('proc-1')).toBe(true);
      expect(checker.isHealthy('proc-2')).toBe(false);
    });

    it('should stop monitoring independently', async () => {
      const proxy1 = createMockProxy();
      const proxy2 = createMockProxy();

      checker.startMonitoring('proc-1', proxy1, { interval: 1000 });
      checker.startMonitoring('proc-2', proxy2, { interval: 1000 });

      await vi.advanceTimersByTimeAsync(100);

      checker.stopMonitoring('proc-1');

      await vi.advanceTimersByTimeAsync(1500);

      expect(checker.getHealth('proc-1')).toBeNull();
      expect(checker.getHealth('proc-2')).not.toBeNull();
    });
  });

  describe('Health Status Timestamp', () => {
    it('should include timestamp in health status', async () => {
      const proxy = createMockProxy();

      checker.startMonitoring('proc-1', proxy, { interval: 1000 });

      await vi.advanceTimersByTimeAsync(100);

      const health = checker.getHealth('proc-1');
      expect(health?.timestamp).toBeDefined();
      expect(typeof health?.timestamp).toBe('number');
    });
  });
});
