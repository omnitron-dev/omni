import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';

import {
  Container,
  ContainerDisposedError,
  DuplicateRegistrationError,
  InvalidProviderError,
  LifecycleEvent,
  LifecycleManager,
  createMultiToken,
  createToken,
} from '../../src/nexus/index.js';

describe('Container lifecycle subscribers', () => {
  it('recognizes only active subscriptions when preparing optional events', () => {
    const manager = new LifecycleManager();
    const event = LifecycleEvent.BeforeRegister;
    const observer = { onEvent: vi.fn(), events: [event] };
    const hook = vi.fn();
    expect(manager.hasListeners(event)).toBe(false);
    manager.on(event, hook);
    expect(manager.hasListeners(event)).toBe(true);
    manager.off(event, hook);
    expect(manager.hasListeners(event)).toBe(false);
    manager.addObserver(observer);
    expect(manager.hasListeners(event)).toBe(true);
    expect(manager.hasListeners(LifecycleEvent.AfterRegister)).toBe(false);
    manager.setEnabled(false);
    expect(manager.hasListeners(event)).toBe(false);
    manager.removeObserver(observer);
    manager.setEnabled(true);
    manager.addObserver({ onEvent: vi.fn() });
    expect(manager.hasListeners(event)).toBe(true);
  });

  it('delivers validated registrations synchronously before publishing the provider', async () => {
    class Service {}
    const container = new Container();
    const token = createMultiToken<string>('handlers');
    const order: string[] = [];
    const before = vi.fn(async (key) => {
      order.push(container.has(key) ? 'before:existing' : 'before:new');
      await Promise.resolve();
      order.push('async');
    });
    const event = vi.fn();
    const published = vi.fn();
    container.addHook('beforeRegister', before);
    container.on(LifecycleEvent.BeforeRegister, event);
    container.on(LifecycleEvent.AfterRegister, published);
    container.addHook('afterRegister', () => {
      order.push('after');
    });

    expect(container.register(Service)).toBe(container);
    expect(before).toHaveBeenCalledWith(Service, { useClass: Service });
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ token: Service }));
    container.off(LifecycleEvent.BeforeRegister, event);
    expect(() => container.register(Service)).toThrow(DuplicateRegistrationError);
    expect(() => container.register(token, {})).toThrow(InvalidProviderError);
    container.register(token, { useValue: 'a' }).register(token, { useValue: 'b' });
    expect(order).toEqual(['before:new', 'after', 'before:new', 'after', 'before:existing', 'after']);
    expect(before).toHaveBeenCalledWith(token, { useValue: 'a' });
    expect(event).toHaveBeenCalledTimes(1);
    expect(published.mock.calls.map(([data]) => data.metadata.provider)).toEqual([
      { useClass: Service },
      { useValue: 'a' },
      { useValue: 'b' },
    ]);
    await container.dispose();
  });

  it('preserves a registration made from inside a beforeRegister hook', async () => {
    const container = new Container();
    const token = createToken<string>('choice');
    const nested = () => {
      container.off(LifecycleEvent.BeforeRegister, nested);
      container.register(token, { useValue: 'inner' });
    };
    container.on(LifecycleEvent.BeforeRegister, nested);
    expect(() => container.register(token, { useValue: 'outer' })).toThrow(DuplicateRegistrationError);
    expect(container.resolve(token)).toBe('inner');
    await container.dispose();
  });

  it('does not await its own teardown from a direct or asynchronous onDispose callback', async () => {
    const container = new Container();
    const order: string[] = [];
    container.addHook('onDispose', async () => {
      order.push('enter');
      if (order.length > 1) return;
      await container.dispose();
      order.push('resume');
      await container.dispose();
      order.push('leave');
    });
    await container.dispose();
    expect(order).toEqual(['enter', 'resume', 'leave']);
  }, 1500);

  it('disposes a nested container without waiting on an ancestor in the same chain', async () => {
    const parent = new Container();
    const child = new Container();
    const order: string[] = [];
    parent.addHook('onDispose', async () => {
      order.push('parent');
      if (order.length === 1) await child.dispose();
    });
    child.addHook('onDispose', async () => {
      order.push('child');
      await parent.dispose();
      order.push('child done');
    });
    await parent.dispose();
    expect(order).toEqual(['parent', 'child', 'child done']);
  }, 1500);

  it.each([2, 3])('breaks only the closing wait among %i independent teardowns and keeps external callers waiting', async count => {
    const containers = Array.from({ length: count }, () => new Container());
    const startWaits = Promise.withResolvers<void>();
    const cycleClosed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const resumed: number[] = [];
    const disposed: number[] = [];
    const joined = vi.fn();
    containers.forEach((container, index) => {
      container.addHook('onDispose', async () => {
        // Each root enters its own async context before the first join.
        await startWaits.promise;
        await containers[(index + 1) % count]!.dispose();
        resumed.push(index);
        if (index === count - 1) {
          cycleClosed.resolve();
          await finish.promise;
        }
      });
      container.on(LifecycleEvent.ContainerDisposed, () => { disposed.push(index); });
    });

    const roots = containers.map(container => container.dispose());
    const external = containers.map(container => container.dispose().then(joined));
    startWaits.resolve();
    await cycleClosed.promise;
    expect(resumed).toEqual([count - 1]);
    expect(disposed).toEqual([]);
    expect(joined).not.toHaveBeenCalled();
    finish.resolve();
    await Promise.all([...roots, ...external]);
    const reverse = containers.map((_, index) => index).reverse();
    expect(resumed).toEqual(reverse);
    expect(disposed).toEqual(reverse);
    expect(joined).toHaveBeenCalledTimes(count);
  }, 1500);

  it('publishes the terminal event once and keeps independent callers waiting through it', async () => {
    const container = new Container();
    const token = createToken<{ onDestroy(): void }>('resource');
    const order: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    container.register(token, {
      useValue: {
        onDestroy() {
          order.push('destroy');
        },
      },
    });
    container.resolve(token);
    container.on(LifecycleEvent.ContainerDisposed, async () => {
      order.push(container.has(token) ? 'registered' : 'cleared');
      entered.resolve();
      await container.dispose();
      await release.promise;
      order.push('finish');
    });
    const first = container.dispose();
    await entered.promise;
    expect(() => container.resolve(token)).toThrow(ContainerDisposedError);
    const second = container.dispose().then(() => order.push('joined'));
    await Promise.resolve();
    release.resolve();
    await Promise.all([first, second]);
    await container.dispose();
    expect(order).toEqual(['destroy', 'cleared', 'finish', 'joined']);
  }, 1500);
});
