import { once } from 'node:events';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { text } from 'node:stream/consumers';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { S3Adapter } from '../src/s3.adapter.js';

// Exercise the SDK's HTTP queue, response streams and retry middleware together.
async function fixture(serve: RequestListener, socketTimeout = 5000) {
  vi.stubEnv('AWS_MAX_ATTEMPTS', '2');
  vi.stubEnv('AWS_RETRY_MODE', 'standard');
  vi.stubEnv('AWS_DEFAULTS_MODE', 'standard');
  const server = createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback HTTP listener');
  const config = {
    endpoint: 'http://127.0.0.1:' + address.port, region: 'us-east-1', forcePathStyle: true,
    bucket: 'fixture-bucket', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret',
    maxSockets: 1, socketTimeout,
  };
  const adapter = new S3Adapter({ get: () => config } as never, { logger: { info() {} } } as never);
  onTestFinished(async () => {
    adapter.onDestroy();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  await adapter.onInit();
  return adapter;
}

afterEach(() => { vi.unstubAllEnvs(); });

const completed = {
  attempts: 1, pending: 0, headers: 1, headersMs: expect.any(Number), closed: 1,
  closeMs: expect.any(Number), failed: 0, aborted: 0, retries: 0,
};
const idle = { active: 0, idle: 1, queued: 0 };

it('measures queued LIST separately from a held GET and reuses the sole socket for HEAD', async () => {
  const calls: string[] = [];
  const ports = new Set<number | undefined>();
  let held!: ServerResponse;
  const s3 = await fixture((req, res) => {
    ports.add(req.socket.remotePort);
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.searchParams.get('list-type') === '2') {
      calls.push('LIST');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    } else if (req.method === 'HEAD') {
      calls.push('HEAD');
      res.writeHead(200, { 'Content-Length': 2 }).end();
    } else {
      calls.push('GET');
      held = res;
      res.writeHead(200, { 'Content-Length': 2 });
      res.write('a');
    }
  });

  const { body } = await s3.get('private/key');
  const listing = s3.list({ prefix: 'private/prefix' });
  await vi.waitFor(() => expect(s3.getReadMetrics().pool).toEqual({ active: 1, idle: 0, queued: 1 }));
  const during = s3.getReadMetrics();
  expect(during.GET).toMatchObject({ attempts: 1, pending: 0, headers: 1, closed: 0 });
  expect(during.LIST).toMatchObject({ attempts: 1, pending: 1, headers: 0, closed: 0 });
  expect(calls).toEqual(['GET']);
  held.end('b');
  expect(await text(body)).toBe('ab');
  expect((await listing).objects).toEqual([]);
  expect((await s3.head('private/key')).size).toBe(2);
  expect(calls).toEqual(['GET', 'LIST', 'HEAD']);
  expect(ports.size).toBe(1);
  await vi.waitFor(() => expect(s3.getReadMetrics()).toStrictEqual({
    GET: completed, HEAD: completed, LIST: completed, pool: idle,
  }));
  const after = s3.getReadMetrics();
  expect(after.GET.closeMs).toBeGreaterThan(after.GET.headersMs);
  expect(after.LIST.headersMs).toBeGreaterThan(0);
  for (const item of [after.GET, after.LIST, after.HEAD]) {
    expect(item.headersMs).toBeGreaterThanOrEqual(0);
    expect(item.closeMs).toBeGreaterThanOrEqual(item.headersMs);
  }
  expect(JSON.stringify(after)).not.toMatch(/private|fixture|127\.0\.0\.1/);
  expect(during.LIST.pending).toBe(1);
  expect(during.pool.queued).toBe(1);
  expect(after.GET).not.toBe(s3.getReadMetrics().GET);
  expect(after.pool).not.toBe(s3.getReadMetrics().pool);
});

it('accounts for cancellation after headers and frees the socket for a later read', async () => {
  const s3 = await fixture((req, res) => {
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Length': 8 });
    res.write('part');
  });
  const controller = new AbortController();
  const { body } = await s3.get('partial', { signal: controller.signal });
  const consumed = text(body);
  controller.abort();
  await expect(consumed).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(s3.getReadMetrics()).toMatchObject({
    GET: { ...completed, aborted: 1 }, pool: { active: 0, queued: 0 },
  }));
  expect(await s3.exists('next')).toBe(true);
  await vi.waitFor(() => expect(s3.getReadMetrics().HEAD).toEqual(completed));
});

it('counts both HTTP attempts when the SDK recovers from a 503', async () => {
  let calls = 0;
  const s3 = await fixture((_, res) => { res.writeHead(++calls === 1 ? 503 : 200).end(); });
  expect(await s3.exists('transient')).toBe(true);
  expect(calls).toBe(2);
  await vi.waitFor(() => expect(s3.getReadMetrics().HEAD).toEqual({
    ...completed, attempts: 2, headers: 2, closed: 2, failed: 1, retries: 1,
  }));
});

it('records timeouts before headers and releases pending attempts after retry exhaustion', async () => {
  let calls = 0;
  const s3 = await fixture(() => { calls++; }, 100);
  await expect(s3.head('timeout')).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(calls).toBe(2);
  await vi.waitFor(() => expect(s3.getReadMetrics()).toMatchObject({
    HEAD: { attempts: 2, pending: 0, headers: 0, headersMs: 0, closed: 0, closeMs: 0, failed: 2, aborted: 0, retries: 1 },
    pool: { active: 0, queued: 0 },
  }));
});

it('returns false only for a missing object and propagates denial and broken connections', async () => {
  const s3 = await fixture((req, res) => {
    if (req.url?.includes('/missing')) res.writeHead(404).end();
    else if (req.url?.includes('/denied')) res.writeHead(403).end();
    else req.socket.destroy();
  });
  await expect(s3.exists('missing')).resolves.toBe(false);
  await expect(s3.exists('denied')).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
  await expect(s3.exists('disconnected')).rejects.toMatchObject({ code: 'ECONNRESET' });
  await vi.waitFor(() => expect(s3.getReadMetrics()).toMatchObject({
    HEAD: { attempts: 4, pending: 0, headers: 2, failed: 4, retries: 1 },
    pool: { active: 0, queued: 0 },
  }));
});
