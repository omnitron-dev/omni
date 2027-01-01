import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { text } from 'node:stream/consumers';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { S3PutOutcomeUnknownError, type PutOptions } from '../src/index.js';
import { realS3Adapter } from './real-adapters.js';

const onceOnly: PutOptions = { contentType: 'text/plain', singleAttempt: true };

async function fixture(serve: RequestListener) {
  vi.stubEnv('AWS_MAX_ATTEMPTS', '2');
  vi.stubEnv('AWS_RETRY_MODE', 'standard');
  const server = createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => server[Symbol.asyncDispose]());
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback HTTP listener');
  const adapter = await realS3Adapter(`http://127.0.0.1:${address.port}`, 'test', 'test', 'put-test');
  onTestFinished(() => adapter.onDestroy());
  return adapter;
}

afterEach(() => { vi.unstubAllEnvs(); });

it('reconciles a lost acknowledgement by key after one accepted PUT while GET still retries', async () => {
  const requests: string[] = [];
  const key = 'objects/private-key';
  let stored = '';
  let reads = 0;
  const adapter = await fixture(async (req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname;
    requests.push(`${req.method} ${path}`);
    if (req.method === 'PUT') {
      stored = await text(req);
      req.socket.destroy();
      return;
    }
    if (req.method === 'GET' && ++reads === 1) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(stored), ETag: '"saved"' }).end(stored);
  });

  const failure = await adapter.put(key, Buffer.from('content'), onceOnly).catch(error => error);
  expect(failure).toBeInstanceOf(S3PutOutcomeUnknownError);
  expect(failure).toMatchObject({
    code: 'S3_PUT_OUTCOME_UNKNOWN', key, cause: { code: 'ECONNRESET', $metadata: { attempts: 1 } },
  });
  expect(failure.message + JSON.stringify(failure)).not.toContain(key);
  expect(stored).toBe('content');
  expect(await adapter.head(failure.key)).toMatchObject({ key, size: 7, etag: 'saved' });
  expect(await text((await adapter.get(failure.key)).body)).toBe('content');
  expect(requests).toEqual(['PUT', 'HEAD', 'GET', 'GET'].map(method => `${method} /put-test/${key}`));
  expect(adapter.getReadMetrics().GET).toMatchObject({ attempts: 2, retries: 1 });
});

it('keeps ordinary PUT retries and successful version receipts independent of a concurrent single attempt', async () => {
  const counts = { single: 0, ordinary: 0 };
  const adapter = await fixture(async (req, res) => {
    await text(req);
    const key = req.url!.includes('/ordinary') ? 'ordinary' : 'single';
    counts[key]++;
    if (key === 'ordinary' && counts[key] === 1) res.writeHead(503).end();
    else res.writeHead(200, { ETag: '"saved"', 'x-amz-version-id': key }).end();
  });
  const [single, ordinary] = await Promise.all([
    adapter.put('single', Buffer.from('first'), onceOnly),
    adapter.put('ordinary', Buffer.from('second'), { contentType: 'text/plain' }),
  ]);
  expect(single).toEqual({ etag: 'saved', versionId: 'single' });
  expect(ordinary).toEqual({ etag: 'saved', versionId: 'ordinary' });
  expect(counts).toEqual({ single: 1, ordinary: 2 });
});

it.each([408, 503])('reports an uncertain HTTP %i without repeating the PUT', async status => {
  let calls = 0;
  const adapter = await fixture((_req, res) => { calls++; res.writeHead(status).end(); });
  await expect(adapter.put('object', Buffer.from('content'), onceOnly)).rejects.toMatchObject({
    code: 'S3_PUT_OUTCOME_UNKNOWN', key: 'object', cause: { $metadata: { httpStatusCode: status } },
  });
  expect(calls).toBe(1);
});

it.each([[403, 'AccessDenied'], [507, 'XMinioStorageFull']] as const)(
  'preserves the explicit HTTP %i rejection and S3 error code', async (status, code) => {
    let calls = 0;
    const adapter = await fixture((_req, res) => {
      calls++;
      res.writeHead(status, { 'Content-Type': 'application/xml' }).end(`<Error><Code>${code}</Code></Error>`);
    });
    await expect(adapter.put('object', Buffer.from('content'), onceOnly)).rejects.toMatchObject({
      name: code, $metadata: { httpStatusCode: status },
    });
    expect(calls).toBe(1);
  },
);
