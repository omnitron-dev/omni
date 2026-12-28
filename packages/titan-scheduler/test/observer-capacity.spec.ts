import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SCHEDULER_EVENTS } from '../src/scheduler.constants.js';
import { SchedulerExecutor } from '../src/scheduler.executor.js';
import { SchedulerRegistry } from '../src/scheduler.registry.js';
import { SchedulerService } from '../src/scheduler.service.js';
import type { IJobListener, ISchedulerConfig } from '../src/scheduler.interfaces.js';

function setup(listeners: IJobListener[], options: ISchedulerConfig = {}) {
  const config = { maxConcurrent: 1, queueTimeout: 50, observerTimeout: 10, ...options };
  const executor = new SchedulerExecutor(config, listeners);
  const service = new SchedulerService(new SchedulerRegistry(config), executor, config);
  const diagnostics = vi.fn();
  executor.on(SCHEDULER_EVENTS.SCHEDULER_ERROR, diagnostics);
  return { service, executor, diagnostics };
}

describe('Bounded scheduler notifications', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['onJobStart', 'onJobComplete', 'onSuccess'] as const)(
    'cancels the wait for %s without losing the result or leaving a reservation',
    async phase => {
      const gate = Promise.withResolvers<void>();
      let id = '';
      let signal!: AbortSignal;
      const effect = vi.fn(() => {});
      const { service, executor } = setup([{
        onJobStart(job, context) {
          if (job.name !== 'held') return;
          id = context.executionId;
          signal = context.signal!;
          return phase === 'onJobStart' ? gate.promise : undefined;
        },
        onJobComplete(job) {
          return job.name === 'held' && phase === 'onJobComplete' ? gate.promise : undefined;
        },
      }], { observerTimeout: 5000 });
      await service.onStart();
      service.addTimeout('held', 60_000, effect, {
        preventOverlap: true,
        onSuccess: () => phase === 'onSuccess' ? gate.promise : undefined,
        retry: { maxAttempts: 3, delay: 1 },
      });
      const next = vi.fn();
      service.addTimeout('next', 60_000, next);
      const first = service.triggerJob('held');
      await vi.advanceTimersByTimeAsync(0);
      expect(id).not.toBe('');
      const second = service.triggerJob('next');
      expect(executor.cancelJob(id)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(next).toHaveBeenCalledOnce();
      expect(executor.hasExclusiveExecution('held')).toBe(false);
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      expect((await first).status).toBe(phase === 'onJobStart' ? 'failure' : 'success');
      expect((await second).status).toBe('success');
      expect(effect).toHaveBeenCalledTimes(phase === 'onJobStart' ? 0 : 1);
      await service.onStop();
      expect(vi.getTimerCount()).toBe(0);
      expect(executor.getPendingObserverCount()).toBe(1);
      gate.reject(new Error('late rejection'));
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.getPendingObserverCount()).toBe(0);
    }
  );

  it('limits outstanding promises across deadlines and restores admission on settlement', async () => {
    const gate = Promise.withResolvers<void>();
    const observer = vi.fn(() => gate.promise);
    const { service, executor, diagnostics } = setup([{ onJobComplete: observer }], { maxPendingObservers: 2 });
    const effect = vi.fn(() => {});
    service.addTimeout('held', 60_000, effect, { retry: { maxAttempts: 3, delay: 1 } });
    const results = Promise.all(Array.from({ length: 32 }, () => service.triggerJob('held')));
    await vi.advanceTimersByTimeAsync(21);
    expect(effect).toHaveBeenCalledTimes(32);
    expect((await results).every(r => r.status === 'success')).toBe(true);
    expect(observer).toHaveBeenCalledTimes(2);
    expect(executor.getPendingObserverCount()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(diagnostics).toHaveBeenCalledTimes(32);
    diagnostics.mock.calls.forEach(([data], index) => expect(data).toEqual({
      scope: 'job-observer', event: SCHEDULER_EVENTS.JOB_COMPLETED,
      source: 'listener', reason: index < 2 ? 'timeout' : 'capacity',
    }));
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await service.triggerJob('held');
    expect(observer).toHaveBeenCalledTimes(3);
    expect(executor.getPendingObserverCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares a single deadline across listeners and the success callback', async () => {
    const gate = Promise.withResolvers<void>();
    const after = vi.fn();
    const delay = () => new Promise<void>(resolve => setTimeout(resolve, 7));
    const { service, diagnostics } = setup([
      { onJobComplete: delay }, { onJobComplete: () => gate.promise }, { onJobComplete: after },
    ]);
    service.addTimeout('work', 60_000, () => {}, { onSuccess: after });
    const settled = vi.fn();
    void service.triggerJob('work').then(settled);
    await vi.advanceTimersByTimeAsync(9);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(after).not.toHaveBeenCalled();
    expect(diagnostics).toHaveBeenCalledOnce();
  });

  it.each(['onJobError', 'onError', 'onJobRetry'] as const)('preserves the original failure across stalled %s', async phase => {
    const gate = Promise.withResolvers<void>();
    const { service, executor } = setup([{
      onJobError: () => phase === 'onJobError' ? gate.promise : undefined,
      onJobRetry: () => phase === 'onJobRetry' ? gate.promise : undefined,
    }]);
    // Retry backoff uses node:timers/promises. Exercise that path on its actual clock.
    vi.useRealTimers();
    const error = new Error('original failure');
    const handler = vi.fn().mockRejectedValue(error);
    service.addTimeout('work', 60_000, handler, {
      retry: { maxAttempts: 2, delay: 1 },
      onError: () => phase === 'onError' ? gate.promise : undefined,
    });
    const result = await service.triggerJob('work');
    expect(handler).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'failure', error, attempt: 2 });
    expect(executor.getRunningJobCount()).toBe(0);
    expect(executor.getPendingObserverCount()).toBe(1);
    gate.resolve();
    await gate.promise;
    expect(executor.getPendingObserverCount()).toBe(0);
  });

  it('detaches before returning from a callback which cancels its own run', async () => {
    const gate = Promise.withResolvers<void>();
    const { service, executor } = setup([{
      onJobStart(_job, context) {
        executor.cancelJob(context.executionId);
        return gate.promise;
      },
    }]);
    const handler = vi.fn();
    service.addTimeout('job', 60_000, handler, { preventOverlap: true });
    const settled = vi.fn();
    void service.triggerJob('job').then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
    expect(handler).not.toHaveBeenCalled();
    expect(executor.hasExclusiveExecution('job')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    gate.resolve();
    await gate.promise;
    expect(executor.getPendingObserverCount()).toBe(0);
  });

  it('keeps observer accessors and late changes out of the execution result', async () => {
    const gate = Promise.withResolvers<void>();
    const { service, executor, diagnostics } = setup([
      { get onJobStart(): never { throw new Error('failed getter'); } },
      {
        onJobStart(_job, context) { context.executionId = 'other'; },
        async onJobComplete(_job, result) {
          await gate.promise;
          result.status = 'failure';
        },
      },
    ]);
    const handler = vi.fn(() => {});
    service.addTimeout('job', 60_000, handler, { preventOverlap: true });
    const pending = service.triggerJob('job');
    await vi.advanceTimersByTimeAsync(11);
    const result = await pending;
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(result.status).toBe('success');
    expect(result.executionId).not.toBe('other');
    expect(handler).toHaveBeenCalledOnce();
    expect(executor.getRunningJobCount()).toBe(0);
    expect(executor.getPendingObserverCount()).toBe(0);
    expect(diagnostics).toHaveBeenCalledTimes(2);
  });

  it('bounds cancellation notifications detached from the handler', async () => {
    const gate = Promise.withResolvers<void>();
    const onJobCancelled = vi.fn(() => gate.promise);
    const { executor, service, diagnostics } = setup([{ onJobCancelled }], { maxPendingObservers: 1 });
    service.addTimeout('work', 60_000, vi.fn());
    const first = service.triggerJob('work');
    executor.cancelAllJobs();
    await first;
    await vi.advanceTimersByTimeAsync(11);
    const second = service.triggerJob('work');
    executor.cancelAllJobs();
    await second;
    expect(onJobCancelled).toHaveBeenCalledOnce();
    expect(diagnostics.mock.calls.map(([data]) => data.reason)).toEqual(['timeout', 'capacity']);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.getPendingObserverCount()).toBe(0);
  });

  it.each([{ observerTimeout: 0 }, { observerTimeout: 2 ** 31 }, { maxPendingObservers: -1 }, { maxPendingObservers: NaN }])(
    'rejects invalid observer limits %j', config => {
      expect(() => setup([], config)).toThrow(/observer/i);
    }
  );
});
