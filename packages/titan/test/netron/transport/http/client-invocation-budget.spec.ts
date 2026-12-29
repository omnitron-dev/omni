import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithInvocationContext } from '../../../../src/netron/invocation-context.js';
import { HttpTransportClient } from '../../../../src/netron/transport/http/client.js';
import { HttpConnection } from '../../../../src/netron/transport/http/connection.js';
import { HttpRemotePeer } from '../../../../src/netron/transport/http/peer.js';
import { limitHttpTimeout } from '../../../../src/netron/transport/http/request-budget.js';
import type { INetron } from '../../../../src/netron/types.js';
import { createMockLogger } from '../../test-utils.js';

const url = 'https://fixture.invalid';
const netron = () => ({ logger: createMockLogger() } as INetron);
const success = () => Response.json({ id: 'reply', success: true, data: 42 });
const send = vi.fn(async (_url: string, _init: RequestInit) => success());

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', send);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  send.mockReset();
});

describe.each(['direct', 'connection', 'peer'])('Node HTTP %s invocation', path => {
  let client: HttpTransportClient;
  const call = (input = {}) => client.invoke('Probe', 'read', [input], path === 'direct'
    ? { hints: Object.freeze({ timeout: 5000, priority: 'high' }) } : undefined);

  beforeEach(() => {
    client = new HttpTransportClient(url, path === 'peer' ? netron() : undefined, { requestTimeout: 3000 });
  });

  afterEach(async () => { await client.close(); });

  it('forwards only the remaining milliseconds and terminates stalled response bodies', async () => {
    const scope = { methodName: 'parent', deadline: performance.now() + 1500 };
    await vi.advanceTimersByTimeAsync(250);
    send.mockImplementationOnce(async (_url, { signal }) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))),
    } as Response));
    const result = expect(runWithInvocationContext(scope, call)).rejects.toMatchObject({ code: 408 });
    await vi.advanceTimersByTimeAsync(1249);
    const [, init] = send.mock.calls[0]!;
    expect(JSON.parse(String(init.body)).hints).toEqual(path === 'direct'
      ? { timeout: 1250, priority: 'high' } : { timeout: 1250 });
    expect(init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(init.signal?.aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never sends expired, already cancelled or synchronously cancelled calls', async () => {
    const parent = new AbortController();
    const scope = { methodName: 'parent', signal: parent.signal };
    await expect(runWithInvocationContext({ ...scope, deadline: performance.now() }, call))
      .rejects.toMatchObject({ code: 408 });
    await expect(runWithInvocationContext(scope, () => call({ toJSON: () => parent.abort() })))
      .rejects.toMatchObject({ code: 408 });
    await expect(runWithInvocationContext(scope, call)).rejects.toMatchObject({ code: 408 });
    expect(send).not.toHaveBeenCalled();
  });

  it('isolates simultaneous calls and discards late successes even with custom abort reasons', async () => {
    const parent = new AbortController();
    const scope = { methodName: 'parent', signal: parent.signal };
    let finish!: (response: Response) => void;
    send.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const result = expect(runWithInvocationContext(scope, call)).rejects.toMatchObject({ code: 408 });
    await vi.advanceTimersByTimeAsync(0);
    const pending = send.mock.calls[0]![1];
    expect(JSON.parse(String(pending.body)).hints.timeout).toBe(3000);
    await expect(call()).resolves.toBe(42);
    expect(JSON.parse(String(send.mock.calls[1]![1].body)).hints.timeout).toBe(3000);
    parent.abort(new Error('parent cancelled'));
    expect(pending.signal?.aborted).toBe(true);
    expect(send.mock.calls[1]![1].signal?.aborted).toBe(false);
    finish(success());
    await result;
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it('propagates the shorter cap on packet and byte sends and blocks a cancelled discovery ping', async () => {
  const connection = new HttpConnection(url, { timeout: 500 });
  const data = { service: 'Probe', method: 'read', hints: { timeout: 150 } };
  try {
    await connection.sendPacket({ data });
    await runWithInvocationContext({ methodName: 'outer', deadline: performance.now() + 75 },
      () => connection.send(Buffer.from(JSON.stringify(data))));
    expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).hints.timeout)).toEqual([150, 75]);
    await expect(runWithInvocationContext({ methodName: 'outer', signal: AbortSignal.abort() },
      () => connection.ping())).rejects.toMatchObject({ code: 408 });
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await connection.close();
  }
});

it('keeps the stricter hint and excludes local metadata without mutating any hints', async () => {
  const client = new HttpTransportClient(url, undefined, { timeout: 300 });
  const hints = Object.freeze({ priority: 'low' as const, timeout: 75, signal: new AbortController().signal, deadline: 42 });
  try {
    await runWithInvocationContext({ methodName: 'outer', deadline: performance.now() + 200 },
      () => client.invoke('Probe', 'read', [], { hints }));
    expect(JSON.parse(String(send.mock.calls[0]![1].body)).hints).toEqual({ priority: 'low', timeout: 75 });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await client.close();
  }
});

it('recomputes the cap after async peer interceptors', async () => {
  const peer = new HttpRemotePeer(new HttpConnection(url), netron(), url);
  const hints = Object.freeze({ timeout: 5000 });
  peer.addRequestInterceptor(async message => {
    await vi.advanceTimersByTimeAsync(100);
    return { ...message, hints };
  });
  try {
    const scope = { methodName: 'outer', deadline: performance.now() + 120 };
    await runWithInvocationContext(scope, () => peer.call('Probe', 'read', []));
    expect(JSON.parse(String(send.mock.calls[0]![1].body)).hints.timeout).toBe(20);
    expect(hints.timeout).toBe(5000);
    await expect(runWithInvocationContext(scope, () => peer.call('Probe', 'read', [])))
      .rejects.toMatchObject({ code: 408 });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await peer.close();
  }
});

it('honors only finite positive hints even when the local timer is disabled', () => {
  expect(limitHttpTimeout(0, 125)).toBe(125);
  expect(limitHttpTimeout(0)).toBe(0);
  for (const hint of [0, -1, Infinity, NaN, 600]) expect(limitHttpTimeout(300, hint)).toBe(300);
});
