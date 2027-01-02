import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { bindInternalObserver } from '../../src/internal-services-ipc.js';
import type { IProcessOptions } from '../../src/types.js';

const ask = { type: 'omnitron:observe-internal-services', requestId: 'a'.repeat(32) };
const again = { ...ask, requestId: 'b'.repeat(32) };
const response = { type: 'omnitron:internal-services', requestId: ask.requestId, ok: false };
afterEach(() => { vi.useRealTimers(); });

function fixture(read?: IProcessOptions['observeInternalServices']) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42, connected: true, exitCode: null, signalCode: null, send: vi.fn(),
  });
  const detach = bindInternalObserver(child as unknown as ChildProcess, 'fork1', read);
  return { child, detach, replies: () => child.send.mock.calls.map(([message]) => message) };
}

it('accepts only the exact parameterless request and derives the identity from the fork', async () => {
  const read = vi.fn(async () => ({ available: true }));
  const { child, replies } = fixture(read);
  for (const invalid of [null, false, ask.type, {}, Object.create(ask), response, { ...ask, group: 'elsewhere' },
    { ...ask, pid: 900 }, { ...ask, method: 'prepare' }, { ...ask, requestId: 'A'.repeat(32) },
    { ...ask, requestId: 'a'.repeat(31) }, { ...ask, requestId: 'a'.repeat(33) }]) child.emit('message', invalid);
  expect(read).not.toHaveBeenCalled();
  expect(replies()).toEqual([]);
  child.emit('message', ask);
  await Promise.resolve();
  expect(read).toHaveBeenCalledWith({ processId: 'fork1', pid: 42, signal: expect.any(AbortSignal) });
  expect(replies()).toEqual([{ ...response, ok: true, observation: { available: true } }]);
});

it('denies missing and failed readers without disclosing details or borrowing another process', async () => {
  const absent = fixture();
  const read = vi.fn(async () => { throw Error('private details'); });
  const failed = fixture(read);
  absent.child.emit('message', ask);
  failed.child.emit('message', ask);
  await Promise.resolve();
  expect(absent.replies()).toEqual([response]);
  expect(failed.replies()).toEqual([response]);
  expect(read).toHaveBeenCalledOnce();
});

it.each(['throw', 'callback'])('stops listening on a send failure (%s) without resending', async mode => {
  const read = vi.fn(async () => ({ available: true }));
  const { child } = fixture(read);
  child.send.mockImplementationOnce((_message, callback) => {
    if (mode === 'throw') throw Error('closed');
    callback(Error('closed'));
  });
  child.emit('message', ask);
  await Promise.resolve();
  child.emit('message', again);
  expect(child.listenerCount('message')).toBe(0);
  expect(child.send).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
});

it.each(['exit', 'disconnect', 'close', 'startup failure'])('aborts and discards late data on %s', async event => {
  const gate = Promise.withResolvers<unknown>();
  let signal!: AbortSignal;
  const { child, detach, replies } = fixture(input => { signal = input.signal; return gate.promise; });
  child.emit('message', ask);
  if (event === 'startup failure') detach();
  else child.emit(event);
  expect(signal.aborted).toBe(true);
  for (const name of ['message', 'exit', 'disconnect', 'close']) expect(child.listenerCount(name)).toBe(0);
  gate.resolve({ available: true });
  await Promise.resolve();
  child.emit('message', again);
  expect(replies()).toEqual([]);
});

it('refuses overlap, expires once and never accepts a late success as the next observation', async () => {
  vi.useFakeTimers();
  const gate = Promise.withResolvers<unknown>();
  const read = vi.fn<NonNullable<IProcessOptions['observeInternalServices']>>()
    .mockReturnValueOnce(gate.promise).mockResolvedValue({ serial: 2 });
  const { child, replies } = fixture(read);
  child.emit('message', ask);
  child.emit('message', ask);
  child.emit('message', again);
  const busy = { ...response, requestId: again.requestId };
  expect(replies()).toEqual([busy]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read.mock.calls[0]![0].signal.aborted).toBe(true);
  child.emit('message', again);
  expect(read).toHaveBeenCalledOnce();
  gate.resolve({ serial: 1 });
  await Promise.resolve();
  expect(replies()).toEqual([busy, response, busy]);
  child.emit('message', again);
  await Promise.resolve();
  expect(replies().at(-1)).toEqual({ ...busy, ok: true, observation: { serial: 2 } });
  expect(vi.getTimerCount()).toBe(0);
});
