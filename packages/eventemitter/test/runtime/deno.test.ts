import assert from 'node:assert/strict';

import { EnhancedEventEmitter, EventEmitter } from '../../src/index.ts';

Deno.test('EventEmitter runs under Deno', () => {
  assert.ok(Deno.version.deno);
  assert.equal(typeof Deno.readFile, 'function');
  assert.equal(typeof Deno.writeFile, 'function');
  assert.ok(Deno.env);
});

Deno.test('emit reports delivery and passes every argument to each listener', () => {
  const emitter = new EventEmitter();
  const calls: unknown[][] = [];
  assert.equal(emitter.emit('data'), false);
  emitter.on('data', (...args) => calls.push(args));
  emitter.on('data', (...args) => calls.push(args));
  assert.equal(emitter.listenerCount('data'), 2);
  assert.equal(emitter.emit('data', 'a', 2), true);
  assert.deepEqual(calls, [['a', 2], ['a', 2]]);
});

Deno.test('once consumes only the first delivery on the exact symbol', async () => {
  const emitter = new EventEmitter();
  const key = Symbol('ready');
  const first = new Promise<string>((resolve) => emitter.once(key, resolve));
  assert.equal(emitter.emit(Symbol('ready'), 'other'), false);
  assert.equal(emitter.emit(key, 'first'), true);
  assert.equal(emitter.emit(key, 'second'), false);
  assert.equal(await first, 'first');
  assert.equal(emitter.listenerCount(key), 0);
});

Deno.test('off detaches the selected listener and removeAllListeners respects its event', () => {
  const emitter = new EventEmitter();
  const calls: string[] = [];
  const removed = () => calls.push('removed');
  emitter.on('a', removed).on('a', () => calls.push('a')).on('b', () => calls.push('b'));
  emitter.off('a', removed);
  emitter.emit('a');
  emitter.removeAllListeners('a');
  assert.equal(emitter.emit('a'), false);
  emitter.emit('b');
  emitter.removeAllListeners();
  assert.equal(emitter.emit('b'), false);
  assert.deepEqual(emitter.eventNames(), []);
  assert.deepEqual(calls, ['a', 'b']);
});

Deno.test('parallel listeners start together and resolve in registration order', async () => {
  const emitter = new EventEmitter();
  const first = Promise.withResolvers<string>();
  const calls: number[] = [];
  emitter.on('work', () => {
    calls.push(1);
    return first.promise;
  });
  emitter.on('work', () => {
    calls.push(2);
    return 'second';
  });
  const pending = emitter.emitParallel('work');
  assert.deepEqual(calls, [1, 2]);
  first.resolve('first');
  assert.deepEqual(await pending, ['first', 'second']);
});

Deno.test('parallel delivery respects the configured concurrency limit', async () => {
  const emitter = new EventEmitter(1);
  const calls: string[] = [];
  emitter.on('work', async () => {
    calls.push('start');
    await Promise.resolve();
    calls.push('finish');
  });
  emitter.on('work', () => calls.push('next'));
  await emitter.emitParallel('work');
  assert.deepEqual(calls, ['start', 'finish', 'next']);
});

Deno.test('serial listeners await the preceding listener', async () => {
  const emitter = new EventEmitter();
  const calls: string[] = [];
  emitter.on('work', async () => {
    calls.push('first');
    await Promise.resolve();
    calls.push('done');
  });
  emitter.on('work', () => calls.push('second'));
  await emitter.emitSerial('work');
  assert.deepEqual(calls, ['first', 'done', 'second']);
});

Deno.test('subscriptions forward events until unsubscribed', () => {
  const emitter = new EnhancedEventEmitter();
  const target = new EventEmitter();
  const data: string[] = [];
  try {
    target.on('input', (value) => data.push(value));
    const unsubscribe = emitter.subscribe('output', (value) => target.emit('input', value));
    emitter.emit('output', 'first');
    unsubscribe();
    emitter.emit('output', 'second');
    assert.deepEqual(data, ['first']);
  } finally {
    emitter.dispose();
  }
});

Deno.test('listeners with a timeout reject stalled serial delivery', async () => {
  const emitter = new EnhancedEventEmitter();
  try {
    emitter.onEnhanced('work', () => new Promise<void>(() => {}), { timeout: 10 });
    await assert.rejects(emitter.emitSerial('work'), /Listener timeout/);
  } finally {
    emitter.dispose();
  }
});

Deno.test('synchronous interceptors transform data before delivery and observe it afterwards', () => {
  const emitter = new EnhancedEventEmitter();
  const calls: string[] = [];
  try {
    emitter.addInterceptor('message', {
      before: (_event, data) => {
        calls.push('before');
        return data.toUpperCase();
      },
      after: (_event, data) => calls.push(`after:${data}`),
    });
    emitter.on('message', (data) => calls.push(data));
    assert.equal(emitter.emitEnhanced('message', 'hello'), true);
    assert.deepEqual(calls, ['before', 'HELLO', 'after:HELLO']);
  } finally {
    emitter.dispose();
  }
});

Deno.test('acknowledged delivery awaits interceptors and rejects a missing consumer', async () => {
  const emitter = new EnhancedEventEmitter();
  const calls: string[] = [];
  try {
    emitter.addInterceptor('message', {
      before: (_event, data) => Promise.resolve(data.toUpperCase()),
      after: () => calls.push('after'),
    });
    emitter.once('message', (data) => calls.push(data));
    await emitter.emitAcknowledged('message', 'hello');
    await assert.rejects(emitter.emitAcknowledged('message', 'again'), /No consumer accepted/);
    assert.deepEqual(calls, ['HELLO', 'after']);
  } finally {
    emitter.dispose();
  }
});

Deno.test('typed events reach matching wildcard subscriptions with their original names', () => {
  type Events = { 'app:user:login': { userId: string }; 'app:user:logout': { userId: string } };
  const emitter = new EnhancedEventEmitter<Events>({ delimiter: ':' });
  const calls: string[] = [];
  const ids: string[] = [];
  try {
    emitter.on('app:user:*', (_data, metadata) => calls.push(metadata.event));
    emitter.onTyped('app:user:login', (data) => {
      ids.push(data.userId);
    });
    assert.equal(emitter.emitTyped('app:user:login', { userId: 'a' }), true);
    assert.equal(emitter.emitTyped('app:user:logout', { userId: 'b' }), true);
    assert.equal(emitter.emitEnhanced('app:other:login', {}), false);
    assert.deepEqual(calls, ['app:user:login', 'app:user:logout']);
    assert.deepEqual(ids, ['a']);
  } finally {
    emitter.dispose();
  }
});
