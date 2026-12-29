import { afterEach, expect, it, vi } from 'vitest';
import { createHttpClient } from './client.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['cancel', 'timeout'])('keeps %s active until the response body is consumed', async (cause) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onError = vi.fn(error => error);
  let reading = false;
  const fetch = vi.fn((_url: string, init: RequestInit) => {
    const response = new Response();
    response.text = () => new Promise((_, reject) => {
      reading = true;
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
    return response;
  });
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({ timeout: 10, retry: { maxRetries: 1 }, errorInterceptors: [onError] });
  const result = client.get('/read', { signal: controller.signal }).catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  expect(reading).toBe(true);
  if (cause === 'cancel') controller.abort();
  await vi.advanceTimersByTimeAsync(12);
  expect(await Promise.race([result, 'pending'])).toMatchObject({
    name: 'HttpError', cancelled: cause === 'cancel', timeout: cause === 'timeout',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['http', 'network'])('cancels %s backoff without issuing another request', async (cause) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fetch = vi.fn(async () => {
    if (cause === 'network') throw new TypeError('offline');
    return new Response('busy', { status: 503 });
  });
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({ retry: { maxRetries: 1, retryDelay: 10000 } });
  const result = client.get('/read', { signal: controller.signal }).catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  await vi.advanceTimersByTimeAsync(1);
  expect(await Promise.race([result, 'pending'])).toMatchObject({ cancelled: true, timeout: false });
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('never replays an accepted write when a response interceptor fails', async () => {
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({
    retry: { maxRetries: 1, retryDelay: 0, retryCondition: () => true },
    responseInterceptors: [() => { throw new Error('invalid application result'); }],
  });
  await expect(client.post('/create', {})).rejects.toMatchObject({
    name: 'HttpError', status: 200, message: 'invalid application result',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('preserves an unreadable success as an error and keeps the HTTP status', async () => {
  vi.stubGlobal('fetch', async () => new Response('broken'));
  await expect(createHttpClient().get('/read')).rejects.toMatchObject({ name: 'HttpError', status: 200 });
});

it('decides whether to retry a failed response exactly once', async () => {
  const retryCondition = vi.fn(() => false);
  vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
  const client = createHttpClient({ retry: { maxRetries: 1, retryCondition } });
  await expect(client.get('/read')).rejects.toMatchObject({ status: 503 });
  expect(retryCondition).toHaveBeenCalledTimes(1);
});

it('does not retry writes by default and still retries transient read failures', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({ retry: { maxRetries: 1, retryDelay: 0 } });
  await expect(client.post('/create', {})).rejects.toMatchObject({ status: 503 });
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(new Response('42'));
  await expect(client.get('/read')).resolves.toMatchObject({ data: 42 });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('allows explicitly replayable writes while keeping a previously cancelled request local', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('true'));
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({
    retry: { maxRetries: 1, retryDelay: 0, retryCondition: error => error.status === 503 },
  });
  const controller = new AbortController();
  controller.abort();
  await expect(client.get('/read', { signal: controller.signal })).rejects.toMatchObject({ cancelled: true });
  expect(fetch).not.toHaveBeenCalled();
  await expect(client.post('/replayable', false)).resolves.toMatchObject({ data: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.map(([, init]) => init.body)).toEqual(['false', 'false']);
});

it('does not retry a local serialization failure even with a permissive policy', async () => {
  const fetch = vi.fn();
  const retryCondition = vi.fn(() => true);
  vi.stubGlobal('fetch', fetch);
  const client = createHttpClient({ retry: { maxRetries: 1, retryDelay: 0, retryCondition } });
  await expect(client.post('/create', { invalid: 1n })).rejects.toMatchObject({ name: 'HttpError' });
  expect(fetch).not.toHaveBeenCalled();
  expect(retryCondition).not.toHaveBeenCalled();
});
