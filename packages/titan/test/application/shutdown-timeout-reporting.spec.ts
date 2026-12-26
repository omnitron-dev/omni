/** A timeout is unknown completion, regardless of a hook's criticality.
 * Application and the standalone controller must report the same failure. */
import 'reflect-metadata';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { Application } from '../../src/application/index.js';
import { ShutdownPriority, ShutdownReason, ApplicationEvent } from '../../src/types.js';

async function appWith(options: Record<string, unknown>, task: Record<string, unknown>) {
  const app = await Application.create({
    disableCoreModules: true,
    disableGracefulShutdown: false,
    environment: 'test',
    ...options,
  } as never);
  app.registerShutdownTask(task as never);
  await app.start();
  return app;
}

describe('shutdown budget reporting', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('allows a 60s direct stop to finish a dispose task after the 30s application default', async () => {
    const app = await appWith({}, {
      name: 'final flush', priority: ShutdownPriority.Last,
      handler: () => new Promise(resolve => setTimeout(resolve, 35_000)),
    });
    const completed = vi.fn();
    app.on(ApplicationEvent.ShutdownComplete, completed);
    vi.useFakeTimers();
    const result = expect(app.stop({ timeout: 60_000 })).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(36_000);
    await result;
    expect(completed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('charges prior hooks and phases once, names the unfinished task and never reports its late result as success', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const app = await appWith({ disableGracefulShutdown: true }, {
      name: 'writer drain', priority: ShutdownPriority.Normal,
      handler: () => new Promise(resolve => setTimeout(resolve, 10_000)),
    });
    app.onStop(() => new Promise<void>(resolve => setTimeout(resolve, 25_000)));
    app.registerShutdownTask({ name: 'final flush', priority: ShutdownPriority.Last, timeout: 90_000, handler: () => blocked });
    const cleanup = vi.fn(), completed = vi.fn(), tasks = vi.fn(), errors = vi.fn();
    app.registerCleanup(cleanup);
    app.on(ApplicationEvent.ShutdownComplete, completed);
    app.on(ApplicationEvent.ShutdownTaskComplete, tasks);
    app.on(ApplicationEvent.ShutdownTaskError, errors);
    vi.useFakeTimers();
    const result = expect(app.stop({ timeout: 60_000 })).rejects.toMatchObject({
      phase: 'dispose', taskName: 'final flush', timeoutMs: 25_000,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    release();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(tasks).toHaveBeenCalledTimes(1);
    expect(tasks.mock.calls[0]?.[0]).toEqual({ task: 'writer drain' });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]?.[0]).toMatchObject({ task: 'final flush' });
    expect(cleanup).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
  });

  it('keeps shorter task deadlines under an extended direct stop', async () => {
    const app = await appWith({ disableGracefulShutdown: true }, {
      name: 'short flush', priority: ShutdownPriority.Last, timeout: 100, handler: () => new Promise(() => undefined),
    });
    vi.useFakeTimers();
    const result = expect(app.stop({ timeout: 60_000 })).rejects.toMatchObject({ taskName: 'short flush', timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await result;
  });

  it('reports a synchronous overrun even if the event loop never serviced its timer', async () => {
    let elapsed = 0;
    const app = await appWith({ disableGracefulShutdown: true }, {
      name: 'seal', priority: ShutdownPriority.Last, handler: () => { elapsed += 1001; },
    });
    const completed = vi.fn();
    app.on(ApplicationEvent.ShutdownTaskComplete, completed);
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    await expect(app.stop({ timeout: 1000 })).rejects.toMatchObject({
      phase: 'dispose', taskName: 'seal', timeoutMs: 1000,
    });
    expect(completed).not.toHaveBeenCalled();
  });

  it('stops before module teardown when the remaining budget expires in DI', async () => {
    const app = await appWith({ disableGracefulShutdown: true }, {
      name: 'drain', handler: () => new Promise(resolve => setTimeout(resolve, 750)),
    });
    const cleanup = vi.fn();
    app.registerCleanup(cleanup);
    vi.spyOn(app.container, 'destroyInstances').mockImplementation(() => new Promise<void>(resolve => setTimeout(resolve, 500)));
    vi.useFakeTimers();
    const result = expect(app.stop({ timeout: 1000 })).rejects.toThrow('Container instance teardown timed out after 250ms');
    await vi.advanceTimersByTimeAsync(1500);
    await result;
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('does not grant cleanup a fresh timeout or run the next handler after expiry', async () => {
    const app = await appWith({ disableGracefulShutdown: true }, {
      name: 'drain', handler: () => new Promise(resolve => setTimeout(resolve, 700)),
    });
    const next = vi.fn();
    app.registerCleanup(() => new Promise<void>(resolve => setTimeout(resolve, 500)));
    app.registerCleanup(next);
    vi.useFakeTimers();
    const result = expect(app.stop({ timeout: 1000 })).rejects.toThrow('Cleanup handler timed out after 300ms');
    await vi.advanceTimersByTimeAsync(1500);
    await result;
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects when the shared shutdown budget runs out', async () => {
    const app = await appWith(
      { gracefulShutdownTimeout: 100 },
      {
        id: 'very-slow',
        name: 'Very Slow Task',
        handler: () => new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      },
    );

    await expect(app.shutdown(ShutdownReason.Manual)).rejects.toThrow(/timed out|timeout/i);
  });

  it('says what was skipped', async () => {
    const app = await appWith(
      { gracefulShutdownTimeout: 100 },
      {
        id: 'very-slow',
        name: 'Very Slow Task',
        handler: () => new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      },
    );

    await expect(app.shutdown(ShutdownReason.Manual)).rejects.toThrow(/shutdown is incomplete/i);
  });

  it('rejects an unfinished non-critical task without closing its dependencies', async () => {
    const errors: string[] = [];
    const completed: unknown[] = [];
    let cleaned = false;
    const app = await appWith(
      { gracefulShutdownTimeout: 5_000 },
      {
        id: 'slow',
        name: 'Slow Task',
        timeout: 50,
        handler: () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
      },
    );
    app.on(ApplicationEvent.ShutdownTaskError, (d: { task: string }) => errors.push(d.task));
    app.on(ApplicationEvent.ShutdownComplete, data => completed.push(data));
    app.registerCleanup(() => { cleaned = true; });

    await expect(app.shutdown(ShutdownReason.Manual)).rejects.toThrow(/shutdown is incomplete/i);
    expect(errors).toContain('Slow Task');
    expect(completed).toEqual([]);
    expect(cleaned).toBe(false);
  });
});
