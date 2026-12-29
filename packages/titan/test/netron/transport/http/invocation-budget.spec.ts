import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../../../../src/errors/index.js';
import { getCurrentInvocationContext, type NetronInvocationContext } from '../../../../src/netron/invocation-context.js';
import { HttpTransportClient } from '../../../../src/netron/transport/http/client.js';
import { MiddlewareStage } from '../../../../src/netron/transport/http/middleware/index.js';
import { FetchBodyBoundary } from '../../../../src/netron/transport/http/request-body.js';
import { HttpServer } from '../../../../src/netron/transport/http/server.js';
import { createMockLogger } from '../../test-utils.js';

type Route = 'direct' | 'middleware' | 'batch';
const message = (id: string, timeout?: number) => ({
  id, service: 'Budget@1.0.0', method: 'read', input: {}, ...(timeout === undefined ? {} : { hints: { timeout } }),
});
const servers: HttpServer[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.advanceTimersByTime(1000); // deadlines use a monotonic origin, not a duration or Date.now()
});
afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) await server.close();
});

function fixture(route: Route, requestTimeout: number, handler: (context: NetronInvocationContext) => Promise<string>,
  before?: () => Promise<void>) {
  const server = new HttpServer({ requestTimeout });
  servers.push(server);
  const call = vi.fn(async () => handler(getCurrentInvocationContext()!));
  const stub = { instance: {}, call, definition: { id: 'probe', peerId: 'fixture',
    meta: { name: 'Budget', version: '1.0.0', methods: { read: { name: 'read' } } } } };
  server.setPeer({ logger: createMockLogger(), stubs: new Map([['probe', stub]]) } as unknown as Parameters<HttpServer['setPeer']>[0]);
  // setPeer always installs PRE_INVOKE authorization, even for this public
  // fixture. Only the direct case needs a pipeline with no middleware.
  if (route === 'direct') server.globalPipeline.clear();
  if (route === 'middleware' || before) {
    server.globalPipeline.use(async (_context, next) => {
      await before?.();
      await next();
    }, { name: 'budget-probe' }, MiddlewareStage.PRE_INVOKE);
  }
  const controller = new AbortController();
  const send = (timeout?: number, sibling?: { timeout: number; parallel: boolean }) => {
    const first = message('first', timeout);
    const payload = route === 'batch' ? { id: 'group', options: { parallel: sibling?.parallel ?? true },
      requests: sibling ? [first, message('second', sibling.timeout)] : [first] } : first;
    const request = new Request('http://fixture.invalid/netron/' + (route === 'batch' ? 'batch' : 'invoke'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal,
    });
    // The Fetch boundary derives a new Request. Inspect the signal actually
    // handed to invocation dispatch, not the parent signal followed by Fetch.
    const simple = vi.spyOn(server as unknown as { handleSimpleInvocation(): Promise<Response> }, 'handleSimpleInvocation');
    const bound = vi.spyOn(FetchBodyBoundary.prototype, 'bound');
    const timers = vi.getTimerCount();
    const done = server.handleRequest(request);
    const result = bound.mock.results[0];
    bound.mockRestore();
    if (result?.type !== 'return') throw new Error('Expected a bounded HTTP request');
    const checkCleanup = () => {
      expect(simple).toHaveBeenCalledTimes(route === 'direct' ? 1 : 0);
      simple.mockRestore();
      expect(getEventListeners(result.value.signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(timers);
      expect(getCurrentInvocationContext()).toBeUndefined();
    };
    return { done, checkCleanup };
  };
  return { send, call, controller, server };
}

const timedOut = { id: 'first', success: false, error: { code: String(ErrorCode.REQUEST_TIMEOUT) } };
async function expectTimeout(response: Response, route: Route) {
  expect(response.status).toBe(route === 'batch' ? 200 : ErrorCode.REQUEST_TIMEOUT);
  expect(await response.json()).toMatchObject(route === 'batch' ? { responses: [timedOut] } : timedOut);
}

describe.each(['direct', 'middleware', 'batch'] as const)('%s HTTP invocation budget', route => {
  it.each([[40, 400], [400, 40], [0, 40], [40, undefined]] as const)(
    'limits server %i and hint %s to 40 ms and releases the timer and listener on success',
    async (serverLimit, hint) => {
      let frame: NetronInvocationContext | undefined;
      const { send, controller } = fixture(route, serverLimit, async context => { frame = context; return 'ok'; });
      const start = performance.now();
      const { done, checkCleanup } = send(hint);
      const response = await done;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject(route === 'batch' ? { responses: [{ success: true }] } : { success: true });
      expect(frame?.deadline).toBe(start + 40);
      expect(frame?.signal).toBeInstanceOf(AbortSignal);
      checkCleanup();
      controller.abort();
      await vi.advanceTimersByTimeAsync(41);
      expect(frame!.signal!.aborted).toBe(false);
    });

  it.each([0, 90_000])('honours client cancellation with server limit %i', async serverLimit => {
    let frame: NetronInvocationContext | undefined;
    const { send, controller } = fixture(route, serverLimit, async context => {
      frame = context;
      return new Promise<string>(resolve => context.signal?.addEventListener('abort', () => resolve('stopped'), { once: true }));
    });
    const start = performance.now();
    const { done, checkCleanup } = send();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(frame?.deadline).toBe(serverLimit === 0 ? undefined : start + serverLimit);
    expect(frame?.signal?.aborted).toBe(false);
    controller.abort();
    expect(frame!.signal!.aborted).toBe(true);
    await expectTimeout(await done, route);
    checkCleanup();
  });

  it('aborts the active handler at the deadline and reports REQUEST_TIMEOUT even if it resolves on abort', async () => {
    let signal: AbortSignal | undefined;
    const { send } = fixture(route, 40, async context => {
      signal = context.signal;
      return new Promise<string>(resolve => signal?.addEventListener('abort', () => resolve('too late'), { once: true }));
    });
    const { done, checkCleanup } = send(400);
    await vi.advanceTimersByTimeAsync(39);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal!.aborted).toBe(true);
    await expectTimeout(await done, route);
    checkCleanup();
  });
});

it.each(['middleware', 'batch'] as const)('never dispatches after PRE_INVOKE spends the %s budget', async route => {
  const gate = Promise.withResolvers<void>();
  const before = vi.fn(() => gate.promise);
  const { send, call } = fixture(route, 200, async () => 'unexpected', before);
  const { done, checkCleanup } = send(10);
  await vi.advanceTimersByTimeAsync(11);
  expect(before).toHaveBeenCalledOnce();
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(call).not.toHaveBeenCalled();
  await expectTimeout(await done, route);
  checkCleanup();
});

it('times out just one parallel batch item and preserves its sibling’s deadline', async () => {
  const frames = new Map<string, NetronInvocationContext>();
  const finish = Promise.withResolvers<string>();
  const { send } = fixture('batch', 100, async context => {
    frames.set(context.requestId!, context);
    if (context.requestId === 'second') return finish.promise;
    return new Promise<string>(resolve => context.signal?.addEventListener('abort', () => resolve('late'), { once: true }));
  });
  const start = performance.now();
  const { done, checkCleanup } = send(10, { timeout: 90, parallel: true });
  await vi.advanceTimersByTimeAsync(11);
  expect(frames.get('first')?.signal?.aborted).toBe(true);
  expect(frames.get('second')?.signal?.aborted).toBe(false);
  expect(frames.get('second')?.deadline).toBe(start + 90);
  finish.resolve('second result');
  expect(await (await done).json()).toMatchObject({ responses: [
    timedOut, { id: 'second', success: true, data: 'second result' },
  ] });
  checkCleanup();
});

it('charges a queued sequential item for time spent waiting for the first item', async () => {
  const finish = Promise.withResolvers<string>();
  const { send, call } = fixture('batch', 100, async context =>
    context.requestId === 'first' ? finish.promise : 'unexpected');
  const { done, checkCleanup } = send(90, { timeout: 10, parallel: false });
  await vi.advanceTimersByTimeAsync(11);
  expect(call).toHaveBeenCalledOnce();
  finish.resolve('first result');
  expect(await (await done).json()).toMatchObject({ responses: [
    { id: 'first', success: true, data: 'first result' }, { ...timedOut, id: 'second' },
  ] });
  expect(call).toHaveBeenCalledOnce();
  checkCleanup();
});

it.each(['finished', 'expired', 'disconnected'])('preserves sequential execution after timeout when %s', async state => {
  const first = Promise.withResolvers<string>();
  const { send, call, controller } = fixture('batch', 100, async context =>
    context.requestId === 'first' ? first.promise : 'second result');
  const { done, checkCleanup } = send(10, { timeout: 90, parallel: false });
  await vi.advanceTimersByTimeAsync(50);
  expect(call).toHaveBeenCalledOnce();
  if (state === 'finished') first.resolve('late');
  if (state === 'disconnected') controller.abort();
  await vi.advanceTimersByTimeAsync(state === 'expired' ? 40 : 0);
  const expected = state === 'finished'
    ? { id: 'second', success: true, data: 'second result' }
    : { ...timedOut, id: 'second' };
  expect(await (await done).json()).toMatchObject({ responses: [timedOut, expected] });
  first.resolve('late');
  await vi.advanceTimersByTimeAsync(0);
  expect(call).toHaveBeenCalledTimes(state === 'finished' ? 2 : 1);
  checkCleanup();
});

it.each(['timeout', 'disconnect'])('propagates %s from a handler to all three downstream HTTP reads', async cause => {
  const client = new HttpTransportClient('http://inner.invalid', undefined, { requestTimeout: 5000 });
  const limits: number[] = [];
  const cancelled: AbortSignal[] = [];
  const { server: inner, call } = fixture('middleware', 5000, async context => {
    cancelled.push(context.signal!);
    return new Promise(resolve => context.signal!.addEventListener('abort', () => resolve('late'), { once: true }));
  });
  // Bridge only the network. Use the real codec, HTTP dispatchers and invocation contexts at both ends.
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    limits.push(JSON.parse(String(init.body)).hints.timeout);
    return inner.handleRequest(new Request(url, init));
  });
  const finished = Promise.withResolvers<PromiseSettledResult<unknown>[]>();
  const { send, controller } = fixture('middleware', 1500, async () => {
    await new Promise(resolve => setTimeout(resolve, 250));
    const results = await Promise.allSettled(Array.from({ length: 3 }, () =>
      client.invoke('Budget@1.0.0', 'read', [{}], { hints: { timeout: 5000 } })));
    finished.resolve(results);
    return 'late';
  });
  try {
    const { done, checkCleanup } = send(5000);
    await vi.advanceTimersByTimeAsync(250);
    expect(limits).toEqual([1250, 1250, 1250]);
    expect(cancelled.map(signal => signal.aborted)).toEqual([false, false, false]);
    if (cause === 'disconnect') controller.abort();
    await vi.advanceTimersByTimeAsync(cause === 'disconnect' ? 0 : 1250);
    await expectTimeout(await done, 'middleware');
    expect(await finished.promise).toMatchObject(Array.from({ length: 3 }, () => ({
      status: 'rejected', reason: { code: ErrorCode.REQUEST_TIMEOUT },
    })));
    expect(cancelled.map(signal => signal.aborted)).toEqual([true, true, true]);
    expect(call).toHaveBeenCalledTimes(3);
    checkCleanup();
  } finally {
    vi.unstubAllGlobals();
    await client.close();
  }
});
