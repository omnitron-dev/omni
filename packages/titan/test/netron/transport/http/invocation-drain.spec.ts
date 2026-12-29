import { expect, it, vi } from 'vitest';
import { ErrorCode } from '../../../../src/errors/index.js';
import { InboundGate } from '../../../../src/netron/inbound-gate.js';
import { getCurrentInvocationContext } from '../../../../src/netron/invocation-context.js';
import { MiddlewareStage } from '../../../../src/netron/transport/http/middleware/index.js';
import { HttpServer } from '../../../../src/netron/transport/http/server.js';
import { createMockLogger } from '../../test-utils.js';

it.each(['invoke', 'batch', 'authenticate'])('refuses /netron/%s after a standalone server drain', async route => {
  const server = new HttpServer();
  const inbound = new InboundGate();
  try {
    const peer = { netron: { inbound }, logger: createMockLogger(), stubs: new Map() };
    server.setPeer(peer as unknown as Parameters<HttpServer['setPeer']>[0]);
    await server.drain();
    const response = await server.handleRequest(new Request('http://fixture.invalid/netron/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect(inbound.inflight).toBe(0);
    expect(inbound.isDraining).toBe(false);
  } finally {
    await server.close();
  }
});

it.each(['invoke', 'batch'])('holds both drains after a /netron/%s timeout until the handler actually exits', async route => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  const server = new HttpServer({ requestTimeout: 40 });
  const inbound = new InboundGate();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  const finished = vi.fn();
  const call = vi.fn(async () => {
    signal = getCurrentInvocationContext()?.signal;
    // A driver can take longer than the HTTP budget to settle after cancellation.
    await blocked;
    finished();
    return 'late success';
  });
  const stub = { instance: {}, call, definition: { id: 'probe', peerId: 'fixture',
    meta: { name: 'Drain', version: '1.0.0', methods: { read: { name: 'read' } } } } };
  const postInvoke = vi.fn();
  try {
    const peer = { netron: { inbound }, logger: createMockLogger(), stubs: new Map([['probe', stub]]) };
    server.setPeer(peer as unknown as Parameters<HttpServer['setPeer']>[0]);
    server.globalPipeline.use(postInvoke, { name: 'after-drain-probe' }, MiddlewareStage.POST_INVOKE);
    const message = { id: 'one', service: 'Drain@1.0.0', method: 'read', input: {} };
    const batch = route === 'batch';
    const request = new Request('http://fixture.invalid/netron/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch ? { id: 'group', requests: [message] } : message),
    });
    const answered = vi.fn((response: Response) => response);
    const reply = server.handleRequest(request).then(answered);
    await vi.advanceTimersByTimeAsync(39);
    expect(call).toHaveBeenCalledOnce();
    expect(inbound.inflight).toBe(1);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(answered).toHaveBeenCalledOnce();
    const response = await reply;
    expect(response.status).toBe(batch ? 200 : 408);
    const failure = { id: 'one', success: false, error: { code: String(ErrorCode.REQUEST_TIMEOUT) } };
    expect(await response.json()).toMatchObject(batch ? { responses: [failure] } : failure);

    const gateDrained = vi.fn();
    const serverDrained = vi.fn();
    const drains = Promise.all([inbound.drain(2_000).then(gateDrained), server.drain(2_000).then(serverDrained)]);
    await vi.advanceTimersByTimeAsync(300);
    expect(finished).not.toHaveBeenCalled();
    expect(inbound.inflight).toBe(1);
    expect(gateDrained).not.toHaveBeenCalled();
    expect(serverDrained).not.toHaveBeenCalled();

    release();
    await vi.advanceTimersByTimeAsync(200);
    expect(finished).toHaveBeenCalledOnce();
    expect(inbound.inflight).toBe(0);
    expect(gateDrained).toHaveBeenCalledWith({ drained: true, left: 0 });
    expect(serverDrained).toHaveBeenCalledOnce();
    await drains;
    expect(postInvoke).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
    expect(answered).toHaveBeenCalledOnce();
    expect(server.getTrafficSnapshot()).toMatchObject({ requests: 1, clientErrors: batch ? 0 : 1, serverErrors: 0, active: 0 });
  } finally {
    release();
    await server.close();
    vi.useRealTimers();
  }
});
