import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SchedulerExecutor } from '../src/scheduler.executor.js';
import { JobStatus, type IJobListener, type ISchedulerLockProvider } from '../src/scheduler.interfaces.js';
import { SchedulerRegistry } from '../src/scheduler.registry.js';
import { SchedulerService } from '../src/scheduler.service.js';

function fixture(provider?: ISchedulerLockProvider, listeners?: IJobListener[]) {
  const config = {
    maxConcurrent: 1, queueSize: 1, shutdownTimeout: 1_000,
    distributed: { enabled: !!provider, lockTTL: 1_000 },
  };
  const executor = new SchedulerExecutor(config, listeners);
  const service = new SchedulerService(
    new SchedulerRegistry(config), executor, config, undefined, undefined, undefined, provider
  );
  return { service, executor };
}

describe('scheduled fire admission under backpressure', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each(['pause', 'delete', 'replacement', 'restart', 'rearm'])(
    'withdraws the queued fire and its name immediately on %s',
    async (mode) => {
      const { service, executor } = fixture();
      const busy = Promise.withResolvers<void>();
      const old = vi.fn();
      const next = vi.fn();
      service.addTimeout('busy', 60_000, () => busy.promise);
      const job = service.addTimeout('task', 10, old, { preventOverlap: true });
      await service.onStart();
      const occupying = service.triggerJob('busy');
      await vi.advanceTimersByTimeAsync(10);
      expect(executor.getQueuedJobCount()).toBe(1);
      expect(executor.hasExclusiveExecution('task')).toBe(true);

      if (mode === 'delete' || mode === 'replacement') service.deleteJob('task');
      else if (mode !== 'rearm') service.stopJob('task');
      if (mode === 'restart' || mode === 'rearm') service.startJob('task');
      if (mode === 'replacement') service.addTimeout('task', 10, next, { preventOverlap: true });
      expect(executor.getQueuedJobCount()).toBe(0);
      expect(executor.hasExclusiveExecution('task')).toBe(false);

      await vi.advanceTimersByTimeAsync(10);
      const renewed = mode === 'restart' || mode === 'rearm' || mode === 'replacement';
      expect(executor.getQueuedJobCount()).toBe(renewed ? 1 : 0);
      busy.resolve();
      await occupying;
      await vi.advanceTimersByTimeAsync(0);
      expect(old).toHaveBeenCalledTimes(mode === 'restart' || mode === 'rearm' ? 1 : 0);
      expect(next).toHaveBeenCalledTimes(mode === 'replacement' ? 1 : 0);
      if (renewed) expect(service.getJob('task')).toMatchObject({ status: JobStatus.COMPLETED, executionCount: 1 });
      else expect(job).toMatchObject({ status: JobStatus.PAUSED, executionCount: 0, isRunning: false });
      await service.onStop();
    }
  );

  it.each([
    ['delete', 'replace', 'cancel'],
    ['start', 'replace', 'cancel'],
    ['start', 'replace', 'abort'],
    ['delete', 'start', 'abort'],
    ['start', 'start', 'cancel'],
    ['start', 'stop', 'abort'],
  ])('preserves a nested registration during %s → %s via %s', async (outer, inner, event) => {
    const gate = Promise.withResolvers<void>();
    const original = vi.fn();
    const replacement = vi.fn();
    let nestedHandle: unknown;
    let first = true;
    const reenter = (): void => {
      if (inner === 'replace') {
        service.deleteJob('task');
        service.addTimeout('task', 10, replacement, { preventOverlap: true });
      } else if (inner === 'start') service.startJob('task');
      else service.stopJob('task');
      nestedHandle = service.getJob('task')?.instance;
    };
    const { service, executor } = fixture(undefined, [{
      onJobStart: (_, context) => {
        if (!first) return;
        first = false;
        if (event === 'abort') context.signal?.addEventListener('abort', reenter, { once: true });
        return gate.promise;
      },
      onJobCancelled: () => {
        if (event === 'cancel') reenter();
      },
    }]);
    service.addTimeout('task', 10, original, { preventOverlap: true });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(10);
    expect(executor.getPendingObserverCount()).toBe(1);
    if (outer === 'delete') service.deleteJob('task');
    else service.startJob('task');
    expect(nestedHandle).toBeDefined();
    expect(service.getJob('task')?.instance).toBe(nestedHandle);
    expect(service.getJob('task')?.status).toBe(inner === 'stop' ? JobStatus.PAUSED : JobStatus.PENDING);
    await vi.advanceTimersByTimeAsync(10);
    expect(executor.getPendingObserverCount()).toBe(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.getPendingObserverCount()).toBe(0);
    expect(original).toHaveBeenCalledTimes(inner === 'start' ? 1 : 0);
    expect(replacement).toHaveBeenCalledTimes(inner === 'replace' ? 1 : 0);
    await service.onStop();
  });

  it('allows an immediate rearm inside cancellation without overwriting its running status', async () => {
    const gate = Promise.withResolvers<void>();
    const handler = vi.fn();
    const { service, executor } = fixture(undefined, [{
      onJobStart: vi.fn().mockImplementationOnce(() => gate.promise),
      onJobCancelled: () => service.startJob('task'),
    }]);
    const job = service.addInterval('task', 100, handler, { immediate: true, preventOverlap: true });
    await service.onStart();
    service.stopJob('task');
    expect(job.status).toBe(JobStatus.RUNNING);
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executor.getPendingObserverCount()).toBe(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.getPendingObserverCount()).toBe(0);
    await service.onStop();
  });

  it('leaves a queued manual trigger alone when its timer is paused', async () => {
    const { service, executor } = fixture();
    const busy = Promise.withResolvers<void>();
    const task = vi.fn();
    service.addTimeout('busy', 60_000, () => busy.promise);
    service.addInterval('task', 10, task, { preventOverlap: true });
    await service.onStart();
    const occupying = service.triggerJob('busy');
    const manual = service.triggerJob('task');
    await vi.advanceTimersByTimeAsync(10);
    service.stopJob('task');
    expect(executor.getQueuedJobCount()).toBe(1);
    expect(executor.hasExclusiveExecution('task')).toBe(true);
    busy.resolve();
    await occupying;
    expect((await manual).status).toBe('success');
    expect(task).toHaveBeenCalledTimes(1);
    await service.onStop();
  });

  it('withdraws a fire waiting for its start listener before invoking the handler', async () => {
    const gate = Promise.withResolvers<void>();
    const { service, executor } = fixture(undefined, [{ onJobStart: () => gate.promise }]);
    const handler = vi.fn();
    service.addTimeout('task', 10, handler, { preventOverlap: true });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(10);
    expect(executor.getPendingObserverCount()).toBe(1);
    service.stopJob('task');
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).not.toHaveBeenCalled();
    expect(executor.getRunningJobCount()).toBe(0);
    await service.onStop();
  });

  it('preserves a live handler and its name but does not retry a retired schedule', async () => {
    const gate = Promise.withResolvers<void>();
    const retryIf = vi.fn(() => true);
    const { service, executor } = fixture();
    service.addTimeout('task', 10, () => gate.promise, { preventOverlap: true, retry: { maxAttempts: 2, retryIf } });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(10);
    service.stopJob('task');
    expect(executor.getActiveHandlerCount()).toBe(1);
    expect((await service.triggerJob('task')).status).toBe('cancelled');
    gate.reject(new Error('old handler failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(retryIf).not.toHaveBeenCalled();
    expect(executor.hasExclusiveExecution('task')).toBe(false);
    await service.onStop();
  });

  it('withdraws a retry while it waits for retry observers', async () => {
    const gate = Promise.withResolvers<void>();
    const retry = vi.fn(() => gate.promise);
    const { service, executor } = fixture(undefined, [{ onJobRetry: retry }]);
    const handler = vi.fn().mockRejectedValueOnce(new Error('retryable'));
    service.addTimeout('task', 10, handler, { preventOverlap: true, retry: { delay: 1 } });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(10);
    expect(retry).toHaveBeenCalledTimes(1);
    service.stopJob('task');
    expect(executor.hasExclusiveExecution('task')).toBe(false);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(executor.getRunningJobCount()).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    await service.onStop();
  });

  it.each(['busy', 'error'])('bounds pending locks independently per protected job and recovers on %s', async mode => {
    const gate = Promise.withResolvers<string | null>();
    const acquireLock = vi.fn<ISchedulerLockProvider['acquireLock']>()
      .mockImplementationOnce(() => gate.promise).mockResolvedValue('winner');
    const releaseLock = vi.fn(async () => true);
    const { service } = fixture({ acquireLock, releaseLock });
    const task = vi.fn();
    const other = vi.fn();
    service.addInterval('task', 10, task, { preventOverlap: true });
    service.addTimeout('other', 25, other, { preventOverlap: true });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(400);
    expect(acquireLock).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
    expect(task).not.toHaveBeenCalled();
    if (mode === 'busy') gate.resolve(null);
    else gate.reject(new Error('provider unavailable'));
    await vi.advanceTimersByTimeAsync(10);
    expect(acquireLock).toHaveBeenCalledTimes(3);
    expect(task).toHaveBeenCalledTimes(1);
    expect(releaseLock).not.toHaveBeenCalled();
    await service.onStop();
  });

  it('does not let an obsolete lock response clear the new acquisition for the same job', async () => {
    const old = Promise.withResolvers<string | null>();
    const current = Promise.withResolvers<string | null>();
    const acquireLock = vi.fn<ISchedulerLockProvider['acquireLock']>()
      .mockImplementationOnce(() => old.promise).mockImplementation(() => current.promise);
    const releaseLock = vi.fn(async () => true);
    const { service } = fixture({ acquireLock, releaseLock });
    const task = vi.fn();
    service.addInterval('task', 10, task, { preventOverlap: true });
    await service.onStart();
    await vi.advanceTimersByTimeAsync(10);
    service.startJob('task');
    await vi.advanceTimersByTimeAsync(10);
    old.resolve('expired');
    await vi.advanceTimersByTimeAsync(30);
    expect(acquireLock).toHaveBeenCalledTimes(2);
    expect(task).not.toHaveBeenCalled();
    current.resolve('won');
    await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(1);
    expect(releaseLock).not.toHaveBeenCalled();
    await service.onStop();
  });

  it('preserves independent acquisition attempts without preventOverlap', async () => {
    const gate = Promise.withResolvers<string | null>();
    const acquireLock = vi.fn(() => gate.promise);
    const { service } = fixture({ acquireLock, releaseLock: vi.fn(async () => true) });
    const task = vi.fn();
    service.addInterval('task', 10, task);
    await service.onStart();
    await vi.advanceTimersByTimeAsync(30);
    expect(acquireLock).toHaveBeenCalledTimes(3);
    gate.resolve(null);
    await service.onStop();
    expect(task).not.toHaveBeenCalled();
  });
});
