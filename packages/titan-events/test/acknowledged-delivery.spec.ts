import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Container } from '@omnitron-dev/titan/nexus';
import { EnhancedEventEmitter } from '@omnitron-dev/eventemitter';
import { EventsService } from '../src/events.service.js';
import { OnEvent, OnceEvent } from '../src/events.decorators.js';
import { EventDiscoveryService } from '../src/event-discovery.service.js';
import { EventMetadataService } from '../src/event-metadata.service.js';

describe('buffered local delivery', () => {
  function setup() {
    return new EventsService(new EnhancedEventEmitter(), new EventMetadataService());
  }

  it('treats fail as payload data and awaits real listeners in event order', async () => {
    const events = setup();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const seen = vi.fn();
    const transaction = events.beginTransaction();
    events.subscribe('job.first', async (value, meta) => {
      seen(value, meta?.id);
      entered.resolve();
      await release.promise;
    });
    events.subscribe('job.*', (value) => { seen(value); });
    try {
      await transaction.emit('job.first', { fail: true }, { metadata: { id: 'stable' } });
      await transaction.emit('job.next', 2);
      expect(seen).not.toHaveBeenCalled();
      const pending = transaction.commit();
      await entered.promise;
      expect(seen).toHaveBeenCalledWith({ fail: true }, 'stable');
      expect(seen).not.toHaveBeenCalledWith(2);
      await expect(transaction.commit()).rejects.toThrow(/closed/);
      await expect(transaction.rollback()).rejects.toThrow(/closed/);
      await expect(transaction.emit('job.late', 3)).rejects.toThrow(/closed/);
      release.resolve();
      await pending;
      await expect(transaction.commit()).rejects.toThrow(/closed/);
      expect(seen).toHaveBeenCalledTimes(3);
      expect(seen).toHaveBeenLastCalledWith(2);
    } finally {
      release.resolve();
      await events.onDestroy();
    }
  });

  it('rejects a repeated commit without delivering twice', async () => {
    const events = setup();
    const seen = vi.fn();
    events.subscribe('job', seen);
    try {
      const transaction = events.beginTransaction();
      await transaction.emit('job', 1);
      await transaction.commit();
      const repeated = transaction.commit();
      await expect(repeated).rejects.toThrow(/closed/);
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      await events.onDestroy();
    }
  });

  it('seals the buffer before dispatch and never replays a partially delivered batch', async () => {
    const events = setup();
    const seen = vi.fn();
    const transaction = events.beginTransaction();
    events.subscribe('job', async value => {
      seen(value);
      if (value === 1) await expect(transaction.commit()).rejects.toThrow(/closed/);
      if (value === 2) throw new Error('write refused');
    });
    try {
      for (const value of [1, 2, 3]) await transaction.emit('job', value);
      await expect(transaction.commit()).rejects.toThrow('write refused');
      await expect(transaction.commit()).rejects.toThrow(/closed/);
      expect(seen.mock.calls).toEqual([[1], [2]]);
    } finally {
      await events.onDestroy();
    }
  });

  it('discards a rolled back buffer and rejects a missing consumer at commit', async () => {
    const events = setup();
    const seen = vi.fn();
    events.subscribe('job', seen);
    try {
      const cancelled = events.beginTransaction();
      const timed = { timeout: 100, metadata: { id: 'unsupported' } };
      await expect(cancelled.emit('job', 0, timed)).rejects.toThrow(/metadata/);
      await cancelled.emit('job', 1);
      await cancelled.rollback();
      await expect(cancelled.commit()).rejects.toThrow(/closed/);
      expect(seen).not.toHaveBeenCalled();
      const missing = events.beginTransaction();
      await missing.emit('unhandled', 2);
      await expect(missing.commit()).rejects.toThrow();
    } finally {
      await events.onDestroy();
    }
  });
});

describe('acknowledged local delivery', () => {
  it('uses the injected emitter copy for retries, filters, observers and discovered handlers', async () => {
    vi.resetModules();
    const { EnhancedEventEmitter: OtherEmitter } = await import('@omnitron-dev/eventemitter');
    expect(OtherEmitter).not.toBe(EnhancedEventEmitter);
    const emitter = new OtherEmitter();
    const metadata = new EventMetadataService();
    const events = new EventsService(emitter, metadata);
    const discovery = new EventDiscoveryService(null, emitter, metadata);
    class Consumer {
      @OnEvent({ event: 'filtered', filter: () => false })
      filtered() { throw new Error('unexpected delivery'); }

      @OnEvent({ event: 'failed' })
      failed() { throw new Error('discovered failure'); }
    }
    await discovery.registerAllHandlers(discovery.discoverHandlers(new Consumer()));
    const write = vi.fn().mockRejectedValueOnce(new Error('write failed'));
    events.subscribe('write', write, { retry: { attempts: 2, delay: 1 } });
    events.subscribe('filtered', vi.fn(), { filter: () => false });
    const observed = events.waitFor('notice', 1000);
    try {
      await expect(events.emitAcknowledged('filtered', 1)).rejects.toThrow('No consumer');
      await expect(events.emitAcknowledged('failed', 1)).rejects.toThrow('discovered failure');
      await expect(events.emitAcknowledged('write', 1)).rejects.toThrow('write failed');
      expect(write).toHaveBeenCalledOnce();
      await expect(events.emitAcknowledged('notice', 1)).rejects.toThrow('No consumer');
      events.emit('notice', 2);
      await expect(observed).resolves.toBe(2);
    } finally {
      await discovery.onDestroy();
      await events.onDestroy();
    }
  });

  it('refuses a mismatched delivery implementation before any interceptor or writer runs', async () => {
    const metadata = new EventMetadataService();
    const emitter = new EnhancedEventEmitter();
    const events = new EventsService(emitter, metadata);
    const writer = vi.fn();
    const before = vi.fn();
    emitter.addInterceptor({ before });
    events.subscribe('item', writer);
    emitter.emitAcknowledged = vi.fn(async () => {});
    expect(() => new EventsService(emitter, metadata)).toThrow('Incompatible EventEmitter');
    expect(() => new EventDiscoveryService(null, emitter, metadata)).toThrow('Incompatible EventEmitter');
    await expect(events.emitAcknowledged('item', 1)).rejects.toThrow('Incompatible EventEmitter');
    expect(emitter.emitAcknowledged).not.toHaveBeenCalled();
    expect(before).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    await events.onDestroy();
  });

  it('awaits the entire interceptor chain and protects the id across listeners', async () => {
    const emitter = new EnhancedEventEmitter().enableHistory();
    const gate = Promise.withResolvers<number>();
    const second = vi.fn((_event: string, value: number) => value * 2);
    const seen = vi.fn();
    emitter.addInterceptor({ before: () => gate.promise });
    emitter.addInterceptor('item.*', { before: second });
    emitter.on('item.saved', (_, metadata) => {
      expect(Reflect.set(metadata, 'id', 'other')).toBe(false);
    });
    emitter.on('item.saved', seen);
    const pending = emitter.emitAcknowledged('item.saved', 0, { id: 'stable' });
    expect(second).not.toHaveBeenCalled();
    expect(seen).not.toHaveBeenCalled();
    gate.resolve(3);
    await pending;
    expect(seen).toHaveBeenCalledWith(6, expect.objectContaining({ id: 'stable' }));
    expect(await emitter.getHistory()).toMatchObject([{ metadata: { id: 'stable' } }]);
    emitter.addInterceptor('item.saved', { before: async () => { throw new Error('refused'); } });
    await expect(emitter.emitAcknowledged('item.saved', 0)).rejects.toThrow('refused');
    expect(seen).toHaveBeenCalledOnce();
  });

  it('does not acknowledge a batch installed during an async interceptor', async () => {
    const emitter = new EnhancedEventEmitter();
    const gate = Promise.withResolvers<void>();
    emitter.addInterceptor({ before: () => gate.promise });
    const pending = emitter.emitAcknowledged('sample', 1);
    const detach = emitter.subscribeBatch('sample', { maxSize: 3 }, vi.fn());
    gate.resolve();
    await expect(pending).rejects.toThrow('deferred delivery');
    detach();
  });

  it('takes one subscription snapshot after the last before hook, including a reinstalled writer', async () => {
    const emitter = new EnhancedEventEmitter();
    const events = new EventsService(emitter, new EventMetadataService());
    const gate = Promise.withResolvers<number>();
    const entered = Promise.withResolvers<void>();
    emitter.addInterceptor({ before: async () => 1 });
    emitter.addInterceptor('item.saved', { before: () => { entered.resolve(); return gate.promise; } });
    const calls: string[] = [];
    const writer = (value: number, metadata: { id: string }) => calls.push(`writer:${metadata.id}:${value}`);
    const old = events.subscribe('item.saved', writer);
    const pending = events.emitAcknowledged('item.saved', 0, { metadata: { id: 'one' } });
    await entered.promise;
    old.unsubscribe();
    const replacement = events.subscribe('item.saved', writer);
    events.subscribe('item.*', () => {
      calls.push('wildcard');
      // Delivery has started. This removal is for the next event.
      replacement.unsubscribe();
    }, { priority: 1 });
    gate.resolve(2);
    await pending;
    expect(calls).toEqual(['wildcard', 'writer:one:2']);
    await events.emitAcknowledged('item.saved', 3);
    expect(calls).toEqual(['wildcard', 'writer:one:2', 'wildcard']);
    await events.onDestroy();
  });

  it.each(['unsubscribe', 'destroy'])('rejects a removed writer after %s during a before hook', async action => {
    const emitter = new EnhancedEventEmitter();
    const events = new EventsService(emitter, new EventMetadataService());
    const gate = Promise.withResolvers<number>();
    emitter.addInterceptor({ before: () => gate.promise });
    const writer = vi.fn();
    const active = events.subscribe('item', writer);
    const prioritized = events.subscribe('item', writer, { priority: 1 });
    const pending = events.emitAcknowledged('item', 1);
    if (action === 'destroy') await events.onDestroy();
    else {
      active.unsubscribe();
      prioritized.unsubscribe();
    }
    gate.resolve(1);
    await expect(pending).rejects.toThrow('No consumer');
    expect(writer).not.toHaveBeenCalled();
    await events.onDestroy();
  });

  it('awaits every wildcard, discovered and priority subscriber once with a stable id', async () => {
    const container = new Container();
    const emitter = new EnhancedEventEmitter().enableHistory().enableMetrics();
    const metadata = new EventMetadataService();
    const discovery = new EventDiscoveryService(container, emitter, metadata);
    const events = new EventsService(emitter, metadata);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const observed = vi.fn();
    class Consumer {
      @OnEvent({ event: 'item.*', async: true })
      async onItem(value: unknown, meta: unknown) {
        observed(value, meta);
        entered.resolve();
        await release.promise;
      }
    }
    try {
      container.register(Consumer, { useClass: Consumer, scope: 'singleton' });
      container.resolve(Consumer);
      await discovery.onInit();
      const exact = vi.fn();
      const first = vi.fn();
      const wild = vi.fn();
      events.subscribe('item.saved', exact);
      events.once('item.saved', first, { priority: 3 });
      events.subscribe('item.*', wild);
      events.subscribe('item.*', wild);
      const pending = events.emitAcknowledged('item.saved', 1, { metadata: { id: 'stable' } });
      await entered.promise;
      expect(await events.getHistory()).toHaveLength(0);
      release.resolve();
      await pending;
      expect(first).toHaveBeenCalledBefore(exact);
      expect(exact).toHaveBeenCalledOnce();
      expect(wild).toHaveBeenCalledTimes(2);
      expect(observed).toHaveBeenCalledWith(1, expect.objectContaining({ event: 'item.saved', id: 'stable' }));
      expect(await events.getHistory()).toMatchObject([{ event: 'item.saved', metadata: { id: 'stable' } }]);
      await events.emitAcknowledged('item.saved', 2);
      expect(first).toHaveBeenCalledOnce();
      expect(exact).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await discovery.onDestroy();
      await events.onDestroy();
    }
  });

  it('propagates discovered rejections even with errorBoundary and drains siblings before retry', async () => {
    const emitter = new EnhancedEventEmitter().enableHistory();
    const metadata = new EventMetadataService();
    const events = new EventsService(emitter, metadata);
    const discovery = new EventDiscoveryService(null, emitter, metadata);
    const failure = new Error('observer rejected');
    const onError = vi.fn();
    class Consumer {
      @OnEvent({ event: 'item.saved', errorBoundary: true, onError })
      async consume() { throw failure; }
    }
    await discovery.registerAllHandlers(discovery.discoverHandlers(new Consumer()));
    const gate = Promise.withResolvers<void>();
    events.subscribe('item.*', () => gate.promise);
    const pending = events.emitAcknowledged('item.saved', 2);
    const rejected = expect(pending).rejects.toBe(failure);
    await new Promise(resolve => setImmediate(resolve));
    expect(await events.getHistory()).toHaveLength(0);
    gate.resolve();
    await rejected;
    expect(onError).toHaveBeenCalledOnce();
    expect(await events.getHistory()).toMatchObject([{ error: failure }]);
    expect(events.getStatistics('item.saved')).toMatchObject({ emitCount: 1, errorCount: 1 });
    await discovery.onDestroy();
    await events.onDestroy();
  });

  it('rejects absence, filtered-only, deferred work and rejected programmatic boundaries', async () => {
    const emitter = new EnhancedEventEmitter().enableHistory();
    const events = new EventsService(emitter, new EventMetadataService());
    const listener = vi.fn();
    events.subscribe('skip', listener, { filter: () => false });
    events.subscribe('broken', () => { throw new Error('failed'); }, { errorBoundary: true });
    emitter.subscribeBatch('batch.*', { maxSize: 1 }, listener);
    await expect(events.emitAcknowledged('missing', 1)).rejects.toThrow(/No consumer/);
    await expect(events.emitAcknowledged('skip', 1)).rejects.toThrow(/No consumer/);
    await expect(events.emitAcknowledged('batch.ready', 1)).rejects.toThrow(/deferred/);
    await expect(events.emitAcknowledged('broken', 1)).rejects.toThrow('failed');
    expect(listener).not.toHaveBeenCalled();
    expect(await events.getHistory()).toHaveLength(4);
    await expect(events.emitAsync('broken', 1)).resolves.toEqual([undefined]);
    await events.onDestroy();
  });

  it('refuses timed one-shot handlers before consuming their ordinary registration', async () => {
    const emitter = new EnhancedEventEmitter();
    const metadata = new EventMetadataService();
    const events = new EventsService(emitter, metadata);
    const discovery = new EventDiscoveryService(null, emitter, metadata);
    const consume = vi.fn();
    class Consumer {
      @OnceEvent({ event: 'timed', timeout: 10 })
      handle() { consume(); }
    }
    await discovery.registerAllHandlers(discovery.discoverHandlers(new Consumer()));
    await expect(events.emitAcknowledged('timed', 1)).rejects.toThrow('timed listeners');
    expect(consume).not.toHaveBeenCalled();
    events.emit('timed', 2);
    events.emit('timed', 3);
    expect(consume).toHaveBeenCalledOnce();
    await discovery.onDestroy();
    await events.onDestroy();
  });

  it('does not treat waitFor observers as consumers, with or without a filter', async () => {
    const events = new EventsService(new EnhancedEventEmitter(), new EventMetadataService());
    const filtered = events.waitFor<number>('notice', 1000, value => value === 3);
    const observer = events.waitFor<number>('notice', 1000);
    await expect(events.emitAcknowledged('notice', 1)).rejects.toThrow(/No consumer/);
    events.emit('notice', 3);
    await expect(Promise.all([filtered, observer])).resolves.toEqual([3, 3]);
    await events.onDestroy();
  });

  it('drains in order and leaves retries to the transaction owner', async () => {
    const events = new EventsService(new EnhancedEventEmitter(), new EventMetadataService());
    const calls: string[] = [];
    const gate = Promise.withResolvers<void>();
    events.subscribe('item', async () => {
      calls.push('first');
      await gate.promise;
      calls.push('rejected');
      throw new Error('declined');
    }, { retry: { attempts: 3, delay: 1 } });
    events.subscribe('item', () => { calls.push('second'); });
    const pending = events.emitAcknowledged('item', 1);
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual(['first']);
    gate.resolve();
    await expect(pending).rejects.toThrow('declined');
    expect(calls).toEqual(['first', 'rejected', 'second']);
    await events.onDestroy();
  });

  it('never acknowledges a one-shot already consumed by concurrent delivery', async () => {
    const emitter = new EnhancedEventEmitter();
    const events = new EventsService(emitter, new EventMetadataService());
    const one = vi.fn();
    const other = vi.fn();
    const gate = Promise.withResolvers<void>();
    events.subscribe('single', async (value) => {
      if (value === 1) await gate.promise;
      return EnhancedEventEmitter.filtered;
    });
    events.once('single', one);
    emitter.once('single', other);
    const pending = events.emitAcknowledged('single', 1);
    await events.emitAcknowledged('single', 2);
    gate.resolve();
    await expect(pending).rejects.toThrow('No consumer');
    expect(one).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    await events.onDestroy();
  });

  it('retains only safe identifiers and failure status in metadata-only history', async () => {
    const emitter = new EnhancedEventEmitter().enableHistory({ metadataOnly: true });
    const events = new EventsService(emitter, new EventMetadataService());
    events.subscribe('sample', () => { throw new Error('private'); });
    await expect(events.emitAcknowledged('sample', 'private', {
      metadata: { id: 'stable', userId: 'private' },
    })).rejects.toThrow('private');
    const records = await events.getHistory();
    expect(records[0]?.error?.message).toBe('Delivery failed');
    expect(records[0]?.metadata).toEqual({ id: 'stable' });
    expect(records[0]?.data).toBeUndefined();
    await expect(events.replayEvents()).rejects.toThrow('metadata-only');
    await events.onDestroy();
  });

  it('awaits a custom history store and never retries a rejected save internally', async () => {
    const save = vi.fn(async () => { throw new Error('storage failure'); });
    const emitter = new EnhancedEventEmitter().enableHistory({ storage: { save, load: async () => [], clear: async () => {} } });
    const events = new EventsService(emitter, new EventMetadataService());
    const handler = vi.fn();
    events.subscribe('stored', handler);
    await expect(events.emitAcknowledged('stored', 2)).rejects.toThrow('storage failure');
    expect(save).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
    await events.onDestroy();
  });
});
