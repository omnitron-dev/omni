import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import type { S3Client } from '@aws-sdk/client-s3';
import { HttpRequest, HttpResponse } from '@smithy/core/protocols';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { S3Adapter, S3PutAcknowledgementError, S3PutOutcomeUnknownError, type PutOptions, type S3Destination } from '../src/index.js';
import { ReadHttpHandler } from '../src/s3-read-metrics.js';
import { realS3Adapter } from './real-adapters.js';

const onceOnly: PutOptions = { contentType: 'text/plain', singleAttempt: true };

async function listen(serve: RequestListener) {
  vi.stubEnv('AWS_MAX_ATTEMPTS', '2');
  vi.stubEnv('AWS_RETRY_MODE', 'standard');
  const server = createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => server[Symbol.asyncDispose]());
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback HTTP listener');
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(serve: RequestListener) {
  const adapter = await realS3Adapter(await listen(serve), 'test', 'test', 'put-test');
  onTestFinished(() => adapter.onDestroy());
  return adapter;
}

afterEach(() => { vi.unstubAllEnvs(); });

it('accounts for each literal key in a real DeleteObjects reply and rejects a conflicting receipt', async () => {
  const bodies: string[] = [];
  const adapter = await fixture(async (req, res) => {
    bodies.push(await text(req));
    const denied = bodies.length === 1 ? 'a/b' : 'a%2Fb';
    res.writeHead(200, { 'Content-Type': 'application/xml' }).end(
      '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Deleted><Key>a%2Fb</Key></Deleted>' +
      `<Error><Key>${denied}</Key><Code>AccessDenied</Code><Message>denied</Message></Error></DeleteResult>`,
    );
  });
  const keys = ['a/b', 'a%2Fb'];
  expect(await adapter.deleteMany(keys)).toEqual({ deleted: ['a%2Fb'], errors: [{ key: 'a/b', error: 'denied' }] });
  await expect(adapter.deleteMany(keys)).rejects.toThrow(/S3 deletion result/);
  expect(bodies).toHaveLength(2);
  for (const body of bodies) for (const key of keys) expect(body).toContain(`<Key>${key}</Key>`);
});

it.each([301, 307])('never follows an HTTP %i Location or region change with singleAttempt', async status => {
  const requests: string[] = [];
  const endpoint = await listen(async (req, res) => {
    requests.push(req.method + ' ' + req.url!.split('?')[0]);
    await text(req);
    res.writeHead(status, {
      Location: endpoint + '/other-bucket/object', 'x-amz-bucket-region': 'eu-west-1',
      'Content-Type': 'application/xml',
    }).end(`<Error><Code>${status === 301 ? 'PermanentRedirect' : 'TemporaryRedirect'}</Code></Error>`);
  });
  vi.stubEnv('AWS_MAX_ATTEMPTS', '5');
  const adapter = await realS3Adapter(endpoint, 'test', 'test', 'put-test');
  onTestFinished(() => adapter.onDestroy());
  await expect(adapter.put('object', Buffer.from('body'), onceOnly)).rejects.toMatchObject({
    $metadata: { httpStatusCode: status, attempts: 1 },
  });
  expect(requests).toEqual(['PUT /put-test/object']);
});

const destination = (endpoint: string): S3Destination => ({
  endpoint, region: 'us-east-1', bucket: 'test-storage', forcePathStyle: true,
});

function settings(pin: S3Destination) {
  const source = { ...pin, accessKeyId: 'test-access', secretAccessKey: 'test-secret' };
  const get = vi.fn(() => source);
  const info = vi.fn();
  return { source, get, info, config: { get } as never, logger: { logger: { info } } as never };
}

// Exercise the complete AWS serializer and retry stack without opening a socket.
async function verifiedObject(forcePathStyle = true) {
  const pin = { ...destination('https://objects.invalid:9443'), forcePathStyle };
  const { config, logger, source } = settings(pin);
  const adapter = await S3Adapter.createVerified(config, logger, pin);
  const transport = vi.spyOn(ReadHttpHandler.prototype, 'handle').mockImplementation(async () => ({
    response: new HttpResponse({ statusCode: 200, headers: { etag: '"saved"' }, body: Readable.from([]) }),
  }));
  onTestFinished(() => { transport.mockRestore(); adapter.onDestroy(); });
  const { singleAttemptClient, client } = adapter as unknown as { singleAttemptClient: S3Client; client: S3Client };
  const key = 'data/a%2Fb/тест +';
  const run = {
    PUT: () => adapter.put(key, Buffer.from('body'), onceOnly),
    HEAD: () => adapter.head(key),
    GET: () => adapter.get(key),
  };
  return { run, singleAttemptClient, client, source, transport };
}

it.each([true, false])('keeps the exact verified object through PUT, HEAD and GET, path style %s', async style => {
  const { run, transport } = await verifiedObject(style);
  await expect(run.PUT()).resolves.toMatchObject({ etag: 'saved' });
  await expect(run.HEAD()).resolves.toMatchObject({ etag: 'saved' });
  (await run.GET()).body.destroy();
  expect(transport.mock.calls.map(([req]) => req.method)).toEqual(['PUT', 'HEAD', 'GET']);
  for (const [req] of transport.mock.calls) {
    expect(req.path).toBe((style ? '/test-storage' : '') + '/data/a%252Fb/%D1%82%D0%B5%D1%81%D1%82%20%2B');
  }
});

it.each(['PUT', 'HEAD', 'GET'] as const)('refuses a changed serialized %s before sending it', async method => {
  const { run, transport, singleAttemptClient, client } = await verifiedObject();
  let field: string;
  (method === 'PUT' ? singleAttemptClient : client).middlewareStack.add(next => async args => {
    const req = args.request;
    if (!HttpRequest.isInstance(req)) throw Error('Missing S3 request');
    if (field === 'key') req.path = '/test-storage/other';
    if (field === 'host') req.headers['host'] = 'other.invalid';
    if (field === 'method') req.method = 'DELETE';
    if (field === 'version') req.query['versionId'] = 'other';
    return next(args);
  }, { name: 'changedObjectRequest', step: 'deserialize', priority: 'normal' });
  for (field of ['key', 'host', 'method', 'version']) await expect(run[method]()).rejects.toThrow(/destination/);
  expect(transport).not.toHaveBeenCalled();
});

it.each(['PUT', 'HEAD', 'GET'] as const)('refuses a %s receipt that skipped dispatch', async method => {
  const { run, transport, singleAttemptClient, client } = await verifiedObject();
  (method === 'PUT' ? singleAttemptClient : client).middlewareStack.add(() => async () => ({
    response: new HttpResponse({ statusCode: 200, headers: { etag: '"cached"' }, body: Readable.from([]) }),
    output: { $metadata: { httpStatusCode: 200 } },
  }), { name: 'cachedReceipt', step: 'deserialize', priority: 'normal' });
  await expect(run[method]()).rejects.toThrow(/destination/);
  expect(transport).not.toHaveBeenCalled();
});

it('retains an uncertain outcome when the route changes before a PUT receipt arrives', async () => {
  const { run, transport, source } = await verifiedObject();
  transport.mockImplementationOnce(async () => {
    source.bucket = 'changed';
    return { response: new HttpResponse({ statusCode: 200, headers: { etag: '"saved"' }, body: Readable.from([]) }) };
  });
  await expect(run.PUT()).rejects.toBeInstanceOf(S3PutOutcomeUnknownError);
  expect(transport).toHaveBeenCalledOnce();
});

it.each(['HEAD', 'GET'] as const)('discards a late %s receipt when the destination changed', async method => {
  const { run, transport, source } = await verifiedObject();
  const body = Readable.from([]);
  transport.mockImplementationOnce(async () => {
    source.bucket = 'changed';
    return { response: new HttpResponse({ statusCode: 200, headers: { etag: '"saved"' }, body }) };
  });
  await expect(run[method]()).rejects.toThrow(/destination/);
  if (method === 'GET') expect(body.destroyed).toBe(true);
});

it('prevents a duplicate dispatch even if middleware tries the PUT twice', async () => {
  const { run, transport, singleAttemptClient } = await verifiedObject();
  singleAttemptClient.middlewareStack.add(next => async args => {
    await next(args);
    return next(args);
  }, { name: 'duplicatePut', step: 'deserialize', priority: 'normal' });
  await expect(run.PUT()).rejects.toBeInstanceOf(S3PutOutcomeUnknownError);
  expect(transport).toHaveBeenCalledOnce();
});

it('counts only complete fresh prefix scans over the actual S3 transport', async () => {
  const queries: URLSearchParams[] = [];
  const pin = destination(await listen((req, res) => {
    queries.push(new URL(req.url!, 'http://localhost').searchParams);
    const first = queries.length === 1;
    const missing = queries.length === 4;
    res.writeHead(200, { 'Content-Type': 'application/xml' }).end(
      '<ListBucketResult><Prefix>data/</Prefix><KeyCount>1</KeyCount>' +
      '<IsTruncated>' + first + '</IsTruncated>' +
      (first ? '<NextContinuationToken>opaque/+==</NextContinuationToken>' : '') +
      '<Contents><Key>data/' + queries.length + '</Key>' +
      (missing ? '' : '<Size>' + (first ? 0 : 5) + '</Size>') + '</Contents></ListBucketResult>');
  }));
  const { config, logger } = settings(pin);
  const adapter = await S3Adapter.createVerified(config, logger, pin);
  onTestFinished(() => adapter.onDestroy());
  const scan = () => adapter.scanPrefix(pin, 'data/', { signal: AbortSignal.timeout(5000), maxPages: 2 });
  await expect(scan()).resolves.toEqual({ usedBytes: 5, objectCount: 2 });
  await expect(scan()).resolves.toEqual({ usedBytes: 5, objectCount: 1 });
  await expect(scan()).rejects.toThrow(/prefix/);
  expect(queries.map(q => q.get('continuation-token'))).toEqual([null, 'opaque/+==', null, null]);
  expect(queries.every(q => q.get('prefix') === 'data/' && !q.has('delimiter'))).toBe(true);
});

it('uses one pinned adapter to write once and verify a lost response, then refuses configuration drift', async () => {
  const requests: string[] = [];
  const pin = destination(await listen(async (req, res) => {
    requests.push(req.method + ' ' + req.url!.split('?')[0]);
    if (req.method === 'PUT') {
      await text(req);
      req.socket.destroy();
    } else res.writeHead(200, { 'Content-Length': 4, ETag: '"opaque"' }).end('body');
  }));
  const { source, get, info, config, logger } = settings(pin);
  const adapter = await S3Adapter.createVerified(config, logger, pin);
  onTestFinished(() => adapter.onDestroy());
  expect(adapter.assertDestination(pin)).toBeUndefined();
  expect(requests).toEqual([]);
  await expect(adapter.put('object', Buffer.from('body'), onceOnly)).rejects.toBeInstanceOf(S3PutOutcomeUnknownError);
  expect((await adapter.head('object')).size).toBe(4);
  expect(await text((await adapter.get('object')).body)).toBe('body');
  source.endpoint = await listen((req, res) => { requests.push(req.method + ' other'); res.end(); });
  // Neither the stale approval nor a pin matching just the new config is sufficient.
  expect(() => adapter.assertDestination(pin)).toThrow(/destination/);
  expect(() => adapter.assertDestination({ ...pin, endpoint: source.endpoint })).toThrow(/destination/);
  await expect(adapter.put('object', Buffer.from('body'), onceOnly)).rejects.toThrow(/destination/);
  await expect(adapter.head('object')).rejects.toThrow(/destination/);
  await expect(adapter.get('object')).rejects.toThrow(/destination/);
  await expect(adapter.deleteMany(['object'])).rejects.toThrow(/destination/);
  await expect(adapter.onInit()).rejects.toThrow(/destination/);
  get.mockImplementation(() => { throw new Error('test-secret'); });
  expect(() => adapter.assertDestination(pin)).toThrow(/^S3 destination is unavailable or has changed$/);
  expect(JSON.stringify([adapter, info.mock.calls])).not.toMatch(/test-access|test-secret|test-storage|127\.0\.0\.1/);
  expect(requests).toEqual(['PUT', 'HEAD', 'GET'].map(m => `${m} /test-storage/object`));
});

it('rechecks the destination on retry and after destruction of an injected adapter', async () => {
  let attempts = 0;
  const pin = destination(await listen((_req, res) => {
    attempts++;
    source.bucket = 'other';
    res.writeHead(503).end();
  }));
  const { source, config, logger } = settings(pin);
  const adapter = new S3Adapter(config, logger);
  expect(() => adapter.assertDestination(pin)).toThrow(/destination/);
  await adapter.onInit();
  onTestFinished(() => adapter.onDestroy());
  adapter.assertDestination(pin);
  await expect(adapter.get('object')).rejects.toThrow(/destination/);
  source.bucket = pin.bucket;
  adapter.onDestroy();
  expect(() => adapter.assertDestination(pin)).toThrow(/destination/);
  await expect(adapter.head('object')).rejects.toThrow(/destination/);
  expect(attempts).toBe(1);
});

it.each([{ endpoint: 'http://other' }, { bucket: 'other' }, { region: 'eu-west-1' }, { forcePathStyle: false }])(
  'rejects an unapproved S3 target before dispatch %j', async change => {
    const pin = destination('http://localhost:9000');
    const { config, logger } = settings(pin);
    await expect(S3Adapter.createVerified(config, logger, { ...pin, ...change })).rejects.toThrow(/destination/);
  },
);

it.each(['http://test-access:test-secret@localhost:9000', 'http://localhost:9000/?key=test-secret', 'http://localhost/prefix'])(
  'requires a bare, credential-free origin even when the inputs agree', async endpoint => {
    const pin = destination(endpoint);
    const { config, logger, info } = settings(pin);
    await expect(S3Adapter.createVerified(config, logger, pin)).rejects.toThrow(/^S3 destination is unavailable or has changed$/);
    expect(JSON.stringify(info.mock.calls)).not.toContain('test-secret');
  },
);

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

it.each([[403, 'AccessDenied'], [507, 'XMinioStorageFull'], [503, 'XMinioStorageFull']] as const)(
  'preserves the explicit HTTP %i rejection and S3 error code', async (status, code) => {
    let calls = 0;
    const adapter = await fixture((_req, res) => {
      calls++;
      res.writeHead(status, { 'Content-Type': 'application/xml' }).end(`<Error><Code>${code}</Code></Error>`);
    });
    await expect(adapter.put('object', Buffer.from('content'), onceOnly)).rejects.toMatchObject({
      name: code, $metadata: { httpStatusCode: status, attempts: 1 },
    });
    expect(calls).toBe(1);
  },
);

it('preserves a bare 507 without inferring a provider code, retrying or reporting a lost response', async () => {
  let calls = 0;
  const adapter = await fixture((_req, res) => { calls++; res.writeHead(507).end(); });
  const error = await adapter.put('object', Buffer.from('body'), onceOnly).catch(failure => failure);
  expect(error).toMatchObject({ $metadata: { httpStatusCode: 507, attempts: 1 } });
  expect(error).not.toBeInstanceOf(S3PutOutcomeUnknownError);
  expect(error.name).not.toBe('XMinioStorageFull');
  expect(calls).toBe(1);
});

it.each([undefined, '""', '"  "'])('never accepts a missing or blank success ETag (%j) for singleAttempt', async etag => {
  let calls = 0;
  const adapter = await fixture(async (req, res) => {
    await text(req);
    calls++;
    res.writeHead(200, etag ? { ETag: etag } : {}).end();
  });
  const error = await adapter.put('object', Buffer.from('body'), onceOnly).catch(failure => failure);
  expect(error).toBeInstanceOf(S3PutAcknowledgementError);
  expect(error).not.toBeInstanceOf(S3PutOutcomeUnknownError);
  expect(error.code).toBe('S3_PUT_ACKNOWLEDGEMENT_MISSING');
  expect(calls).toBe(1);
  expect(await adapter.put('ordinary', Buffer.from('body'), { contentType: 'text/plain' })).toEqual({
    etag: etag?.replace(/"/g, '') ?? '',
  });
  expect(calls).toBe(2);
});
