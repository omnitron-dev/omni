import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SchedulerExecutor } from '../src/scheduler.executor.js';
import { CronExpression, JobStatus, type ISchedulerLockProvider } from '../src/scheduler.interfaces.js';
import { SchedulerRegistry } from '../src/scheduler.registry.js';
import { SchedulerService } from '../src/scheduler.service.js';

// Hold only the first acquisition. All transitions use scheduled fires, since
// an explicit triggerJob intentionally bypasses distributed coordination.
function fixture() {
  const first = Promise.withResolvers<string | null>();
  const acquireLock = vi
    .fn<ISchedulerLockProvider['acquireLock']>()
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue('next');
  const releaseLock = vi.fn(async () => true);
  const config = { distributed: { enabled: true, lockTTL: 100 }, shutdownTimeout: 1_000 };
  const service = new SchedulerService(
    new SchedulerRegistry(config),
    new SchedulerExecutor(config),
    config,
    undefined,
    undefined,
    undefined,
    { acquireLock, releaseLock }
  );
  const handler = vi.fn();
  return { service, first, acquireLock, releaseLock, handler };
}

describe('a distributed fire that outlives its schedule', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each(['timeout', 'interval', 'immediate interval', 'immediate cron'])(
    'never dispatches after stop or releases the fire window early (%s)',
    async (kind) => {
      const { service, first, acquireLock, releaseLock, handler } = fixture();
      if (kind === 'timeout') service.addTimeout('task', 200, handler);
      else if (kind === 'immediate cron')
        service.addCronJob('task', CronExpression.EVERY_HOUR, handler, { immediate: true });
      else service.addInterval('task', 200, handler, { immediate: kind === 'immediate interval' });
      await service.onStart();
      await vi.advanceTimersByTimeAsync(kind.startsWith('immediate') ? 0 : 200);
      expect(acquireLock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^scheduler:fire:task:/), 100);
      await service.onStop();
      first.resolve('won');
      await vi.advanceTimersByTimeAsync(500);
      expect(handler).not.toHaveBeenCalled();
      expect(acquireLock).toHaveBeenCalledTimes(1);
      expect(releaseLock).not.toHaveBeenCalled();
    }
  );

  it('retires the pending callback when the job is deleted', async () => {
    const { service, first, acquireLock, releaseLock, handler } = fixture();
    service.addTimeout('task', 200, handler);
    await service.onStart();
    await vi.advanceTimersByTimeAsync(200);
    expect(acquireLock).toHaveBeenCalledTimes(1);
    expect(service.deleteJob('task')).toBe(true);
    first.resolve('old');
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getJob('task')).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();
    await service.onStop();
  });

  it.each(['busy', 'error'])('does not advance a paused interval after late %s', async (outcome) => {
    const { service, first, acquireLock, handler } = fixture();
    const job = service.addInterval('task', 200, handler);
    await service.onStart();
    await vi.advanceTimersByTimeAsync(200);
    expect(acquireLock).toHaveBeenCalledTimes(1);
    service.stopJob('task');
    const prior = job.nextExecution;
    await vi.advanceTimersByTimeAsync(7);
    if (outcome === 'error') first.reject(new Error('lock unavailable'));
    else first.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(job.status).toBe(JobStatus.PAUSED);
    expect(job.nextExecution).toEqual(prior);
    expect(handler).not.toHaveBeenCalled();
    await service.onStop();
  });

  it.each(['service restart', 'job restart', 'replacement'])('keeps the new timeout intact after %s', async (mode) => {
    const { service, first, acquireLock, releaseLock, handler } = fixture();
    const next = mode === 'replacement' ? vi.fn() : handler;
    service.addTimeout('task', 200, handler);
    await service.onStart();
    await vi.advanceTimersByTimeAsync(200);
    expect(acquireLock).toHaveBeenCalledTimes(1);
    if (mode === 'service restart') {
      await service.onStop();
      await service.onStart();
    } else if (mode === 'job restart') {
      service.stopJob('task');
      service.startJob('task');
    } else {
      service.deleteJob('task');
      service.addTimeout('task', 200, next);
    }
    first.resolve('old');
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).not.toHaveBeenCalled();
    expect(service.getJob('task')).toMatchObject({ status: JobStatus.PENDING, executionCount: 0 });
    await vi.advanceTimersByTimeAsync(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(acquireLock).toHaveBeenCalledTimes(2);
    expect(releaseLock).not.toHaveBeenCalled();
    await service.onStop();
  });

  it.each(['won', 'busy', 'error'])('can still cancel a replacement timer after late %s', async (outcome) => {
    const { service, first, acquireLock, releaseLock, handler } = fixture();
    service.addTimeout('task', 200, handler);
    await service.onStart();
    await vi.advanceTimersByTimeAsync(200);
    await service.onStop();
    await service.onStart();
    if (outcome === 'error') first.reject(new Error('lock unavailable'));
    else first.resolve(outcome === 'won' ? 'old' : null);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getJob('task')?.status).toBe(JobStatus.PENDING);
    await service.onStop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(acquireLock).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();
  });
});
