import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForEvents } from './index.js';
import { TimeoutError } from '../errors.js';

describe('waitForEvents', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('removes outstanding listeners and timers after the first timeout, preserving unrelated listeners', async () => {
    const emitter = new EventEmitter();
    const other = vi.fn();
    emitter.on('missing', other);
    for (let i = 0; i < 3; i++) {
      const pending = waitForEvents(emitter, ['ready', 'missing', 'later'], 10);
      const rejected = expect(pending).rejects.toThrow(TimeoutError);
      emitter.emit('ready', 1);
      await vi.advanceTimersToNextTimerAsync();
      await rejected;
      expect(emitter.listeners('missing')).toEqual([other]);
      expect(emitter.listenerCount('later')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
    emitter.emit('missing');
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('keeps event order on success and does not disturb a concurrent wait', async () => {
    const emitter = new EventEmitter();
    const early = waitForEvents(emitter, ['first'], 10);
    const late = waitForEvents(emitter, ['first', 'second'], 50);
    const rejected = expect(early).rejects.toThrow(TimeoutError);
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(emitter.listenerCount('first')).toBe(1);
    emitter.emit('second', 2);
    emitter.emit('first', 1);
    await expect(late).resolves.toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
    expect(emitter.eventNames()).toEqual([]);
  });

  it('cleans up registrations and timers when attaching a listener throws', async () => {
    const emitter = new EventEmitter();
    const failure = new Error('registration failed');
    emitter.on('newListener', name => {
      if (name === 'second') throw failure;
    });
    await expect(waitForEvents(emitter, ['first', 'second'])).rejects.toBe(failure);
    expect(emitter.listenerCount('first')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
