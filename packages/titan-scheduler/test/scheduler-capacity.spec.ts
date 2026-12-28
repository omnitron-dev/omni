import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SCHEDULER_EVENTS } from '../src/scheduler.constants.js';
import { SchedulerExecutor } from '../src/scheduler.executor.js';
import { SchedulerRegistry } from '../src/scheduler.registry.js';
import { SchedulerService } from '../src/scheduler.service.js';
import type { IJobListener, ISchedulerConfig } from '../src/scheduler.interfaces.js';

function scheduler(config: ISchedulerConfig, listeners?: IJobListener[]) {
  const executor = new SchedulerExecutor(config, listeners);
  const service = new SchedulerService(new SchedulerRegistry(config), executor, config);
  return { executor, service };
}

describe('Scheduler capacity during cancellation, deadlines and retries', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries preparation but preserves an uncertain outcome once the handler closes replay', async () => {
    const retryIf = vi.fn(() => true);
    const onJobRetry = vi.fn();
    const onJobError = vi.fn();
    const onJobStart = vi.fn();
    const { service, executor } = scheduler(
      { retry: { maxAttempts: 3, delay: 1, retryIf } }, [{ onJobRetry, onJobError, onJobStart }]
    );
    const preflight = new Error('unavailable');
    const lost = Object.freeze(Object.assign(new Error('post-commit logging failed'), { code: '40001' }));
    let writes = 0;
    service.addTimeout('effect', 60_000, async context => {
      if (context.attempt === 1) throw preflight;
      if (!context.preventRetry) throw new Error('missing preventRetry');
      const close = context.preventRetry;
      close();
      close();
      delete context.preventRetry;
      writes++;
      throw lost;
    });
    const result = await service.triggerJob('effect');
    expect(result).toMatchObject({ status: 'failure', attempt: 2 });
    expect(result.error).toBe(lost);
    expect(writes).toBe(1);
    expect(retryIf).toHaveBeenCalledExactlyOnceWith(preflight);
    expect(onJobRetry).toHaveBeenCalledTimes(1);
    expect(onJobError).toHaveBeenCalledTimes(1);
    expect(onJobError.mock.calls[0]![1]).toBe(lost);
    for (const [, context] of onJobStart.mock.calls) expect(context).not.toHaveProperty('preventRetry');
    expect(onJobError.mock.calls[0]![2]).not.toHaveProperty('preventRetry');
    expect(executor.getActiveHandlerCount()).toBe(0);
  });

  it('keeps handler capabilities out of context payloads sent to a worker', async () => {
    const { service } = scheduler({ retry: { maxAttempts: 1 } });
    service.addTimeout('transfer', 60_000, async context => {
      expect(typeof context.preventRetry).toBe('function');
      const { signal, ...payload } = context;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(payload).not.toHaveProperty('preventRetry');
      expect(structuredClone(payload)).toStrictEqual(payload);
      expect(structuredClone(context)).not.toHaveProperty('preventRetry');
    });
    expect(await service.triggerJob('transfer')).toMatchObject({ status: 'success' });
  });

  it('isolates the retry decision across concurrent handlers and later triggers of the same job', async () => {
    const { service } = scheduler({ retry: { maxAttempts: 2, delay: 1 } });
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let first = true;
    service.addTimeout('publish', 60_000, async context => {
      if (first) {
        first = false;
        context.preventRetry?.();
        closed.resolve();
        await release.promise;
        throw new Error('outcome unknown');
      }
      if (context.attempt === 1) throw new Error('transient read error');
    });
    const pending = service.triggerJob('publish');
    await closed.promise;
    expect(await service.triggerJob('publish')).toMatchObject({ status: 'success', attempt: 2 });
    release.resolve();
    expect(await pending).toMatchObject({ status: 'failure', attempt: 1 });
    expect(await service.triggerJob('publish')).toMatchObject({ status: 'success', attempt: 2 });
  });

  it('bounds live work across independent timeouts, then admits the queue in FIFO order', async () => {
    vi.useFakeTimers();
    const { service, executor } = scheduler({ maxConcurrent: 2, queueSize: 30, queueTimeout: 1_000 });
    await service.onStart();
    const gate = Promise.withResolvers<void>();
    const names = Array.from({ length: 32 }, (_, i) => 'worker-' + i);
    const started: string[] = [];
    let live = 0;
    let peak = 0;
    for (const name of names) {
      service.addTimeout(
        name,
        60_000,
        async () => {
          started.push(name);
          peak = Math.max(peak, ++live);
          await gate.promise;
          --live;
        },
        { timeout: 10 }
      );
    }

    const all = Promise.all(names.map((name) => service.triggerJob(name)));
    await vi.advanceTimersByTimeAsync(200);
    const stalled = { peak, live, active: executor.getActiveHandlerCount(), queued: executor.getQueuedJobCount() };
    gate.resolve();
    const results = await all;
    await vi.advanceTimersByTimeAsync(0);
    await service.onStop();
    expect(stalled).toEqual({ peak: 2, live: 2, active: 2, queued: 30 });
    expect(started).toEqual(names);
    expect(peak).toBe(2);
    expect(results.filter((result) => result.status === 'failure')).toHaveLength(2);
    expect(results.filter((result) => result.status === 'success')).toHaveLength(30);
    expect(executor.getActiveHandlerCount()).toBe(0);
    expect(executor.getQueuedJobCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles cancellation promptly but holds capacity while a handler ignores abort', async () => {
    vi.useFakeTimers();
    const { service, executor } = scheduler({ maxConcurrent: 1, queueSize: 1, queueTimeout: 50 });
    const gate = Promise.withResolvers<void>();
    let id = '';
    service.addTimeout('blocked', 60_000, async (context) => {
      id = context.executionId;
      await gate.promise;
    });
    const other = vi.fn();
    service.addTimeout('other', 60_000, other);
    const run = service.triggerJob('blocked');
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.cancelJob(id)).toBe(true);
    expect((await run).status).toBe('failure');
    const waiting = Promise.allSettled([service.triggerJob('other'), service.triggerJob('other')]);
    await vi.advanceTimersByTimeAsync(51);
    const results = await waiting;
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toMatchObject([
      { status: 'rejected', reason: { message: expect.stringMatching(/Queued job/i) } },
      { status: 'rejected', reason: { message: expect.stringMatching(/queue is full/i) } },
    ]);
    expect(other).not.toHaveBeenCalled();
    expect(executor.getActiveHandlerCount()).toBe(0);
    expect((await service.triggerJob('other')).status).toBe('success');
  });

  it('signals the handler at its deadline and releases capacity without cancelling or retrying the execution', async () => {
    vi.useFakeTimers();
    const onJobCancelled = vi.fn();
    const onJobRetry = vi.fn();
    const { service, executor } = scheduler({ maxConcurrent: 1 }, [{ onJobCancelled, onJobRetry }]);
    const stopped = vi.fn();
    service.addTimeout(
      'cooperative',
      60_000,
      ({ signal }) =>
        new Promise<void>((resolve) => {
          signal!.addEventListener(
            'abort',
            () => {
              stopped(signal!.reason);
              resolve();
            },
            { once: true }
          );
        }),
      { timeout: 10, retry: { maxAttempts: 3, delay: 1 } }
    );
    const other = vi.fn();
    service.addTimeout('queued', 60_000, other);
    const first = service.triggerJob('cooperative');
    const queued = service.triggerJob('queued');
    await vi.advanceTimersByTimeAsync(11);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(onJobRetry).not.toHaveBeenCalled();
    const failure = await first;
    expect(failure.status).toBe('failure');
    expect(failure.error?.message).toContain('timed out after 10ms');
    expect(stopped.mock.calls[0]?.[0]).toBe(failure.error);
    expect(onJobCancelled).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
    expect((await queued).status).toBe('success');
    expect(executor.getActiveHandlerCount()).toBe(0);
  });

  it('never retries past a deadline while the prior attempt is live, even without preventOverlap', async () => {
    vi.useFakeTimers();
    const onJobRetry = vi.fn();
    const { service, executor } = scheduler({ maxConcurrent: 2 }, [{ onJobRetry }]);
    const gate = Promise.withResolvers<void>();
    const blocked = vi.fn(() => gate.promise);
    service.addTimeout('slow', 60_000, blocked, { timeout: 10, retry: { maxAttempts: 3, delay: 1 } });
    const run = service.triggerJob('slow');
    await vi.advanceTimersByTimeAsync(11);
    try {
      expect(onJobRetry).not.toHaveBeenCalled();
      expect(await run).toMatchObject({ status: 'failure', attempt: 1 });
      expect(executor.getActiveHandlerCount()).toBe(1);
      // A separate, deliberately overlapping execution can use the other slot.
      const separate = service.triggerJob('slow');
      await vi.advanceTimersByTimeAsync(0);
      expect(executor.getActiveHandlerCount()).toBe(2);
      gate.resolve();
      expect((await separate).status).toBe('success');
      expect(blocked).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      executor.cancelAllJobs();
      await run;
    }
  });

  it('gives a requeued retry its own deadline under the original execution id', async () => {
    vi.useFakeTimers();
    const { service, executor } = scheduler({ maxConcurrent: 1, queueTimeout: 1_000 });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const attempts: string[] = [];
    service.addTimeout('first', 60_000, () => first.promise);
    service.addTimeout('second', 60_000, () => second.promise);
    service.addTimeout(
      'retry',
      60_000,
      (context) => {
        attempts.push(context.executionId);
        if (context.attempt === 1) throw new Error('retryable');
      },
      { retry: { maxAttempts: 2, delay: 1 } }
    );

    const a = service.triggerJob('first');
    const retry = service.triggerJob('retry');
    const b = service.triggerJob('second');
    const all = Promise.allSettled([a, retry, b]);
    await vi.advanceTimersByTimeAsync(500);
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(executor.getQueuedJobCount()).toBe(1), { interval: 1 });
    // The old wait would expire at t=1000. The new one lasts until at least t=1500.
    await vi.advanceTimersByTimeAsync(550);
    const queued = executor.getQueuedJobCount();
    second.resolve();
    const results = await all;
    expect(queued).toBe(1);
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { status: 'success', attempt: 2 } });
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not replay a successful effect when completion observers fail', async () => {
    const failure = new Error('private observer details');
    const throwing = () => {
      throw failure;
    };
    const rejecting = () => Promise.reject(failure);
    const { service, executor } = scheduler({ maxConcurrent: 1 }, [{ onJobComplete: rejecting }]);
    const effect = vi.fn().mockReturnValue('private result');
    const completed = vi.fn();
    const retried = vi.fn();
    const diagnostics = vi.fn();
    executor.on(SCHEDULER_EVENTS.JOB_COMPLETED, throwing);
    executor.on(SCHEDULER_EVENTS.JOB_COMPLETED, rejecting);
    executor.on(SCHEDULER_EVENTS.JOB_COMPLETED, completed);
    executor.on(SCHEDULER_EVENTS.JOB_RETRYING, retried);
    executor.on(SCHEDULER_EVENTS.SCHEDULER_ERROR, throwing);
    executor.on(SCHEDULER_EVENTS.SCHEDULER_ERROR, rejecting);
    executor.on(SCHEDULER_EVENTS.SCHEDULER_ERROR, diagnostics);
    service.addTimeout('private-job', 60_000, effect, {
      retry: { maxAttempts: 3, delay: 1 },
      onSuccess: throwing,
    });
    const result = await service.triggerJob('private-job');
    expect(effect).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'success', attempt: 1, result: 'private result' });
    expect(retried).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledTimes(1);
    expect(diagnostics).toHaveBeenCalledTimes(4);
    const reports = diagnostics.mock.calls.map(([report]) => report);
    expect(reports.map((report) => report.source).sort()).toEqual([
      'listener',
      'onSuccess',
      'subscriber',
      'subscriber',
    ]);
    for (const report of reports) {
      expect(report).toEqual({
        scope: 'job-observer',
        event: SCHEDULER_EVENTS.JOB_COMPLETED,
        source: expect.any(String),
      });
    }
  });

  it('preserves the job error and retry decisions when lifecycle notifications fail', async () => {
    const { service, executor } = scheduler({ maxConcurrent: 1 });
    const jobError = new Error('job failure');
    const observerError = new Error('observer failure');
    const handler = vi.fn().mockRejectedValue(jobError);
    const retryIf = vi.fn((cause: Error) => cause === jobError);
    const diagnostics = vi.fn();
    executor.on(SCHEDULER_EVENTS.SCHEDULER_ERROR, diagnostics);
    executor.on(SCHEDULER_EVENTS.JOB_STARTED, () => {
      throw observerError;
    });
    executor.on(SCHEDULER_EVENTS.JOB_RETRYING, () => {
      throw observerError;
    });
    executor.on(SCHEDULER_EVENTS.JOB_FAILED, () => Promise.reject(observerError));
    service.addTimeout('failing', 60_000, handler, { retry: { maxAttempts: 2, delay: 1, retryIf } });

    const result = await service.triggerJob('failing');
    expect(result.status).toBe('failure');
    expect(result.error).toBe(jobError);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(retryIf).toHaveBeenCalledExactlyOnceWith(jobError);
    expect(diagnostics.mock.calls.map(([report]) => report.event)).toEqual([
      SCHEDULER_EVENTS.JOB_STARTED,
      SCHEDULER_EVENTS.JOB_RETRYING,
      SCHEDULER_EVENTS.JOB_STARTED,
      SCHEDULER_EVENTS.JOB_FAILED,
    ]);
  });

  it('keeps slot ownership independent of the mutable handler context', async () => {
    vi.useFakeTimers();
    const { service, executor } = scheduler({ maxConcurrent: 1 });
    const gate = Promise.withResolvers<void>();
    service.addTimeout(
      'mutable',
      60_000,
      async (context) => {
        context.executionId = 'local-label';
        await gate.promise;
      },
      { timeout: 10, preventOverlap: true }
    );
    const run = service.triggerJob('mutable');
    await vi.advanceTimersByTimeAsync(11);
    expect((await run).status).toBe('failure');
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.getActiveHandlerCount()).toBe(0);
    expect(executor.hasExclusiveExecution('mutable')).toBe(false);
  });

  it('disarms each queue deadline at admission and removes abort listeners on settlement', async () => {
    vi.useFakeTimers();
    const { service, executor } = scheduler({ maxConcurrent: 1, queueTimeout: 50 });
    const first = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    service.addTimeout('serial', 60_000, async (context) => {
      signals.push(context.signal!);
      await (signals.length === 1 ? first : next).promise;
    });
    const a = service.triggerJob('serial');
    const b = service.triggerJob('serial');
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.getQueuedJobCount()).toBe(1);
    first.resolve();
    await a;
    await vi.advanceTimersByTimeAsync(0);
    const during = { queued: executor.getQueuedJobCount(), timers: vi.getTimerCount() };
    next.resolve();
    await b;
    expect(during).toEqual({ queued: 0, timers: 1 });
    expect(signals.map((signal) => getEventListeners(signal, 'abort').length)).toEqual([0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
