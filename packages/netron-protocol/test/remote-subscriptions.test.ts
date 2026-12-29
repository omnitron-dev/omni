import { describe, expect, it, vi } from 'vitest';
import { RemoteSubscriptions } from '../src/index.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

describe('RemoteSubscriptions', () => {
  it.each(['subscribe', 'unsubscribe'])('ignores a late %s ACK after clear and reuse', async (task) => {
    const late = deferred();
    const request = vi.fn((name: string) => name === task ? late.promise : Promise.resolve());
    const peer = new RemoteSubscriptions(request, vi.fn(), undefined, 1);
    const old = vi.fn();
    const opening = peer.subscribe('a', old);
    if (task === 'unsubscribe') await opening;
    const pending = task === 'subscribe' ? opening : peer.unsubscribe('a', old);
    peer.emit('a', ['discard']);
    peer.clear();
    await expect(pending).rejects.toThrow(/disconnect/i);

    const current = vi.fn();
    request.mockResolvedValueOnce(undefined);
    const reused = peer.subscribe('a', current);
    peer.emit('a', ['queued']);
    await reused;
    late.resolve();
    await late.promise;
    peer.emit('a', ['live']);
    expect(old).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([['queued'], ['live']]);
  });

  it.each(['accept', 'refuse'])('bounds the queue across events and releases slots on %s', async (outcome) => {
    const a = deferred();
    const b = deferred();
    const peer = new RemoteSubscriptions((_, name) => name === 'a' ? a.promise : b.promise, vi.fn(), undefined, 1);
    const first = vi.fn();
    const second = vi.fn();
    const openingA = peer.subscribe('a', first);
    const openingB = peer.subscribe('b', second);
    peer.emit('a', [1]);
    expect(() => peer.emit('b', [2])).toThrow(/queue is full/i);

    if (outcome === 'accept') {
      a.resolve();
      await openingA;
      expect(first.mock.calls).toEqual([[1]]);
    } else {
      a.reject(new Error('refused'));
      await expect(openingA).rejects.toThrow('refused');
      expect(first).not.toHaveBeenCalled();
    }
    peer.emit('b', [3]);
    b.resolve();
    await openingB;
    expect(second.mock.calls).toEqual([[3]]);
  });

  it('reports replay errors locally without rejecting acceptance or skipping other listeners', async () => {
    const ack = deferred();
    const report = vi.fn();
    const peer = new RemoteSubscriptions(() => ack.promise, report);
    const thrown = new Error('synchronous');
    const rejected = new Error('asynchronous');
    const other = vi.fn();
    const accepted = Promise.all([
      peer.subscribe('a', () => { throw thrown; }),
      peer.subscribe('a', () => Promise.reject(rejected)),
      peer.subscribe('a', other),
    ]);
    peer.emit('a', [1]);
    ack.resolve();
    await accepted;
    expect(report.mock.calls).toEqual([[thrown], [rejected]]);
    expect(other.mock.calls).toEqual([[1]]);
  });

  it('shares the result of a pending removal and permits an explicit retry after refusal', async () => {
    const ack = deferred();
    const request = vi.fn(async () => undefined as void);
    const peer = new RemoteSubscriptions(request, vi.fn());
    const handler = vi.fn();
    await peer.subscribe('a', handler);
    request.mockReturnValueOnce(ack.promise);
    const results = Promise.allSettled([peer.unsubscribe('a', handler), peer.unsubscribe('a', handler)]);
    ack.reject(new Error('refused'));
    expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(request).toHaveBeenCalledTimes(2);
    await peer.unsubscribe('a', handler);
    expect(request).toHaveBeenNthCalledWith(3, 'unsubscribe', 'a');
  });

  it('continues live delivery when the first listener unsubscribes itself', async () => {
    const request = vi.fn(async () => undefined);
    const peer = new RemoteSubscriptions(request, vi.fn());
    const first = vi.fn((): void => { void peer.unsubscribe('a', first); });
    const second = vi.fn();
    await peer.subscribe('a', first);
    await peer.subscribe('a', second);
    peer.emit('a', [1]);
    peer.emit('a', [2]);
    expect(first.mock.calls).toEqual([[1]]);
    expect(second.mock.calls).toEqual([[1], [2]]);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
