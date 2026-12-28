import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthenticationClient } from '../../../src/auth/client.js';
import { MemoryTokenStorage } from '../../../src/auth/storage.js';
import { HttpClient } from '../../../src/client/http-client.js';
import { createAuthErrorMiddleware } from '../../../src/middleware/built-in/auth-error-handler.js';
import { MiddlewareStage, type ClientMiddlewareContext } from '../../../src/middleware/types.js';

function session(userId: string) {
  return {
    success: true,
    context: { userId, roles: ['member'], permissions: [] },
    metadata: { accessToken: userId, refreshToken: userId + '-refresh' },
  };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const syncKey = 'refresh-session-change';
const request = vi.fn<typeof fetch>();
let storage: MemoryTokenStorage;
let client: AuthenticationClient;
let other: AuthenticationClient;

function sync(type: 'authenticated' | 'unauthenticated') {
  window.dispatchEvent(new StorageEvent('storage', { key: syncKey, newValue: JSON.stringify({ type }) }));
}

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset());
  storage = new MemoryTokenStorage();
  other = new AuthenticationClient({ storage, crossTabSync: { enabled: false } });
  client = new AuthenticationClient({
    storage, crossTabSync: { enabled: true, syncKey }, refreshConfig: { endpoint: '/refresh' },
  });
  client.setAuth(session('first'));
});

afterEach(() => {
  client.destroy();
  other.destroy();
  vi.unstubAllGlobals();
});

it('discards a successful body that finishes decoding after cross-tab logout', async () => {
  const body = pending<ReturnType<typeof session>>();
  const reading = pending<void>();
  const response = new Response();
  vi.spyOn(response, 'json').mockImplementation(() => { reading.resolve(); return body.promise; });
  request.mockResolvedValueOnce(response);
  const refreshed = vi.fn();
  client.on('token-refreshed', refreshed);

  const old = client.refreshToken();
  await reading.promise;
  other.clearAuth();
  sync('unauthenticated');
  body.resolve(session('stale'));

  expect(await old).toEqual({ success: false, error: expect.any(String) });
  expect(client.getState()).toEqual({ authenticated: false });
  expect(storage.hasToken()).toBe(false);
  expect(refreshed).not.toHaveBeenCalled();
});

it('replaces session metadata across subjects and never transfers refresh state to an opaque login', () => {
  const original = client.getSessionMetadata()?.sessionId;
  client.setAuth(session('second'));
  expect(client.getSessionMetadata()?.sessionId).not.toBe(original);
  expect(client.getRefreshToken()).toBe('second-refresh');
  client.setToken('opaque');
  expect(client.getRefreshToken()).toBeUndefined();
  client.setRefreshToken('new-refresh');
  client.setToken('another-opaque');
  expect(client.getRefreshToken()).toBeUndefined();
});

it('does not transfer an old refresh credential to a replacement user set directly', async () => {
  const previous = client.getSessionMetadata();
  client.setToken('rotated', session('first').context);
  expect(client.getRefreshToken()).toBe('first-refresh');
  client.setToken('new', session('second').context);
  expect(client.getSessionMetadata()).not.toBe(previous);
  expect(client.getRefreshToken()).toBeUndefined();
  expect((await client.refreshToken()).success).toBe(false);
  expect(request).not.toHaveBeenCalled();
  expect(client.getToken()).toBe('new');
});

it.each(['http', 'network', 'success'])('isolates a new refresh from a late %s response in the previous session', async (outcome) => {
  const first = pending<Response>();
  const second = pending<Response>();
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const error = vi.fn();
  client.on('error', error);
  const old = client.refreshToken();
  other.setAuth(session('second'));
  sync('authenticated');
  const current = client.refreshToken();

  if (outcome === 'network') first.reject(new Error('offline'));
  else if (outcome === 'http') first.resolve(new Response(null, { status: 401 }));
  else first.resolve(Response.json(session('stale')));

  expect((await old).success).toBe(false);
  expect(client.getToken()).toBe('second');
  expect(storage.getToken()).toBe('second');
  expect(error).not.toHaveBeenCalled();
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

  const joined = client.refreshToken();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ refreshToken: 'second-refresh' }));
  second.resolve(Response.json(session('new')));
  expect(await current).toEqual(session('new'));
  expect(await joined).toEqual(session('new'));
  expect(client.getToken()).toBe('new');
  expect(storage.getToken()).toBe('new');
});

it.each(['pending', 'refreshed', 'failed'])('does not expire or retry a replacement session during a 401 refresh (%s)', async (stage) => {
  const first = pending<Response>();
  request.mockReturnValueOnce(first.promise);
  const onSessionExpired = vi.fn();
  const middleware = createAuthErrorMiddleware({ authClient: client, onSessionExpired });
  const error = Object.assign(new Error('expired'), { status: 401 });
  const ctx: ClientMiddlewareContext = {
    service: 'example', method: 'read', args: [], metadata: new Map(), transport: 'http',
    timing: { start: 0, middlewareTimes: new Map() },
  };
  const old = middleware(ctx, async () => { throw error; });
  await Promise.resolve();
  expect(request).toHaveBeenCalledOnce();
  const replace = () => client.setAuth(session('second'));
  if (stage === 'pending') replace();
  else client.on(stage === 'refreshed' ? 'token-refreshed' : 'error', replace);
  first.resolve(stage === 'refreshed' ? Response.json(session('renewed')) : new Response(null, { status: 401 }));

  await expect(old).rejects.toBe(error);
  expect(ctx.metadata.has('auth:retry')).toBe(false);
  expect(client.getToken()).toBe('second');
  expect(onSessionExpired).not.toHaveBeenCalled();
});

it.each([false, true])('refuses a late HTTP 401 before refreshing the replacement session (auth on transport: %s)', async (transportAuth) => {
  const sent = pending<void>();
  const first = pending<Response>();
  request.mockImplementationOnce(() => { sent.resolve(); return first.promise; });
  const http = new HttpClient({ url: 'https://example.test', auth: transportAuth ? client : undefined });
  http.use(createAuthErrorMiddleware({ authClient: client }), {}, MiddlewareStage.ERROR);

  const old = http.invoke('example', 'read', []);
  await sent.promise;
  client.setAuth(session('second'));
  first.resolve(new Response(null, { status: 401 }));

  await expect(old).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledOnce();
  expect(client.getToken()).toBe('second');
});

it.each(['observer', 'rpc', 'empty', 'truncated', 'conflicting'])('does not replay a command after a %s failure', async kind => {
  const http = new HttpClient({ url: 'https://example.test', auth: client, retry: false });
  http.use(createAuthErrorMiddleware({ authClient: client }), {}, MiddlewareStage.ERROR);
  if (kind === 'observer') {
    http.use(async () => { throw Object.assign(new Error('observer'), { status: 401 }); }, {}, MiddlewareStage.POST_RESPONSE);
  }
  request.mockImplementationOnce(async (_url, init) => {
    const { id } = JSON.parse(String(init?.body));
    if (kind === 'observer') return Response.json({ id, success: true, data: 'committed' });
    if (kind === 'rpc') return Response.json({ id, success: false, error: { code: 'UNAUTHORIZED', message: 'in handler' } });
    if (kind === 'conflicting') return Response.json({ error: true, code: 500, message: 'unknown' }, { status: 401 });
    return new Response(kind === 'empty' ? null : '{"id":', { status: 401 });
  }).mockResolvedValueOnce(Response.json(session('first')));
  await expect(http.invoke('example', 'append', [])).rejects.toThrow();
  // An independent refresh still runs. No second invocation may follow it.
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[1]?.[0])).toContain('/refresh');
});

it('permits one retry on an explicit pre-admission authentication refusal', async () => {
  const http = new HttpClient({ url: 'https://example.test', auth: client });
  http.use(createAuthErrorMiddleware({ authClient: client }), {}, MiddlewareStage.ERROR);
  request.mockResolvedValueOnce(Response.json({ error: true, code: 401, message: 'refused' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(session('first')))
    .mockImplementationOnce(async (_url, init) =>
      Response.json({ id: JSON.parse(String(init?.body)).id, success: true, data: 'ok' }));
  await expect(http.invoke('example', 'append', [])).resolves.toBe('ok');
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([false, true])('rechecks the session at the HTTP retry boundary (changed: %s)', async (changed) => {
  const http = new HttpClient({ url: 'https://example.test', auth: client });
  const guard = createAuthErrorMiddleware({ authClient: client });
  http.use(async (ctx, next) => {
    await guard(ctx, next);
    if (changed) client.setAuth(session('second'));
  }, {}, MiddlewareStage.ERROR);
  request
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ ...session('first'), metadata: { accessToken: 'rotated' } }))
    .mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ id, success: true, data: 'ok' });
    });

  const call = http.invoke('example', 'read', [], { idempotent: true });
  if (changed) {
    await expect(call).rejects.toMatchObject({ status: 401 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(client.getToken()).toBe('second');
  } else {
    await expect(call).resolves.toBe('ok');
    expect(request).toHaveBeenCalledTimes(3);
    expect(new Headers(request.mock.calls[2]?.[1]?.headers).get('Authorization')).toBe('Bearer rotated');
  }
});
