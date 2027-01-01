import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { HttpRequest, HttpResponse } from '@smithy/core/protocols';
import { describe, expect, it, onTestFinished as afterCase, vi } from 'vitest';

import { S3Adapter } from '../src/s3.adapter.js';
import { ReadHttpHandler } from '../src/s3-read-metrics.js';

// Bound every fixture so a pagination regression cannot hang the suite.
function fixture(...pages: unknown[]) {
  const adapter = new S3Adapter({} as never, {} as never);
  const calls: Array<{ PartNumberMarker?: string; ContinuationToken?: string }> = [];
  const client = {
    async send({ input }: { input: typeof calls[number] }) {
      calls.push(input);
      if (calls.length > pages.length) throw new Error('Unexpected extra S3 request');
      const page = pages[calls.length - 1];
      if (page instanceof Error) throw page;
      return page;
    },
    destroy() {},
  };
  Object.assign(adapter, { bucket: 'fixture', client });
  return { adapter, calls, client };
}

const prefix = (token: unknown) => ({
  IsTruncated: true, NextContinuationToken: token, Contents: [{ Size: 1 }],
});
const last = (size: number) => ({ IsTruncated: false, Contents: [{ Size: size }] });
const readTogether = (adapter: S3Adapter) => Array.from({ length: 32 }, () => adapter.getStorageInfo());

describe('S3 object pages', () => {
  it.each([undefined, '', '  ', 1, 'cursor'])('rejects a truncated page with no progress (%j)', async next => {
    const { adapter, calls } = fixture(prefix(next));
    await expect(adapter.list({ continuationToken: 'cursor' })).rejects.toThrow(/continuation token/);
    expect(calls).toHaveLength(1);
  });

  it('returns opaque continuation tokens unchanged and stops at a final page', async () => {
    const token = 'opaque/+==';
    const { adapter, calls } = fixture(prefix(token), { ...last(2), NextContinuationToken: token });
    const page = await adapter.list();
    expect(page).toMatchObject({ isTruncated: true, continuationToken: token });
    if (page.continuationToken === undefined) throw Error('Missing continuation token');
    const end = await adapter.list({ continuationToken: page.continuationToken });
    expect(end.isTruncated).toBe(false);
    expect(end).not.toHaveProperty('continuationToken');
    expect(calls.map(row => row.ContinuationToken)).toEqual([undefined, token]);
  });
});

describe('S3 fresh prefix usage', () => {
  const pin = { endpoint: 'http://localhost:9000', bucket: 'fixture', region: 'us-east-1', forcePathStyle: true };
  const item = (key = 'data/a', size = 1) => ({ Key: key, Size: size });
  const page = (key: string, token: string) => ({ IsTruncated: true, NextContinuationToken: token, Contents: [item(key)] });
  async function reader(...pages: unknown[]) {
    const source = { ...pin, accessKeyId: 'test', secretAccessKey: 'test' };
    const adapter = await S3Adapter.createVerified({ get: () => source } as never, { logger: { info: vi.fn() } } as never, pin);
    const controller = new AbortController();
    const send = vi.fn(async () => Object.assign({ $metadata: { httpStatusCode: 200 } }, await pages.shift()));
    vi.spyOn((adapter as unknown as { client: { send: typeof send } }).client, 'send').mockImplementation(send);
    const scan = (maxPages = 4) => adapter.scanPrefix(pin, 'data/', { signal: controller.signal, maxPages });
    return { scan, send, source, controller, adapter };
  }

  // Exercise the AWS request serializer. A valid response may legally omit
  // the echoed Prefix, so reject a rewritten request before dispatch.
  async function serialized(forcePathStyle = true) {
    const route = { ...pin, endpoint: 'https://store.invalid:9443', forcePathStyle };
    const source = { ...route, accessKeyId: 'test', secretAccessKey: 'test' };
    const transport = vi.spyOn(ReadHttpHandler.prototype, 'handle').mockImplementation(async () => ({
      response: new HttpResponse({ statusCode: 200, headers: { 'content-type': 'application/xml' },
        body: Readable.from([Buffer.from('<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>')]) }),
    }));
    afterCase(() => transport.mockRestore());
    const adapter = await S3Adapter.createVerified({ get: () => source } as never, { logger: { info() {} } } as never, route);
    afterCase(() => adapter.onDestroy());
    const scan = () => adapter.scanPrefix(route, 'data/тест +/', { signal: new AbortController().signal, maxPages: 2 });
    return { transport, scan, client: (adapter as unknown as { client: S3Client }).client };
  }

  it.each([
    [206, ''],
    [200, '<StartAfter>data/тест +/skipped</StartAfter>'],
    [200, '<Delimiter>/</Delimiter>'],
  ] as const)('does not accept a partial prefix as empty quota usage (%i %s)', async (statusCode, extra) => {
    const { transport, scan } = await serialized();
    transport.mockImplementationOnce(async () => ({
      response: new HttpResponse({ statusCode, headers: { 'content-type': 'application/xml' },
        body: Readable.from([Buffer.from('<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated>' +
          extra + '</ListBucketResult>')]) }),
    }));
    await expect(scan()).rejects.toThrow(/prefix/);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([true, false])('pins the serialized prefix and endpoint across pages, path style %s', async style => {
    const { transport, scan } = await serialized(style);
    transport.mockImplementationOnce(async () => ({
      response: new HttpResponse({ statusCode: 200, headers: { 'content-type': 'application/xml' },
        body: Readable.from([Buffer.from('<ListBucketResult><KeyCount>1</KeyCount><IsTruncated>true</IsTruncated>' +
          '<NextContinuationToken>cursor/+==</NextContinuationToken><Contents><Key>data/тест +/a</Key>' +
          '<Size>7</Size></Contents></ListBucketResult>')]) }),
    }));
    await expect(scan()).resolves.toEqual({ objectCount: 1, usedBytes: 7 });
    expect(transport).toHaveBeenCalledTimes(2);
    const [req] = transport.mock.calls[1]!;
    expect(req.query).toMatchObject({ 'list-type': '2', 'max-keys': '1000', prefix: 'data/тест +/', 'continuation-token': 'cursor/+==' });
    expect(req.path).toBe(style ? '/fixture/' : '/');
  });

  it.each(['prefix', 'start-after', 'delimiter', 'continuation-token', 'max-keys', 'method', 'path', 'host'])(
    'rejects a changed serialized %s before reading a partial prefix', async field => {
      const { transport, scan, client } = await serialized();
      client.middlewareStack.add(next => async args => {
        const req = args.request;
        if (!HttpRequest.isInstance(req)) throw Error('Missing S3 request');
        if (field === 'method') req.method = 'POST';
        else if (field === 'path') req.path = '/fixture/other';
        else if (field === 'host') req.headers['host'] = 'other.invalid';
        else req.query[field] = 'changed';
        return next(args);
      }, { name: 'rewriteInventory', step: 'deserialize', priority: 'normal' });
      await expect(scan()).rejects.toThrow(/destination/);
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it.each([
    {}, { Contents: [] }, { IsTruncated: false }, { IsTruncated: 'false', Contents: [item()] },
    ...[{}, { Key: 'data/a' }, { Size: 0 }, item('x'), item('data/a', -1), item('data/a', 1.5),
      item('data/a', Number.NaN), item('data/a', Number.MAX_SAFE_INTEGER + 1)]
      .map(obj => ({ IsTruncated: false, Contents: [obj] })),
    { IsTruncated: false, KeyCount: 2, Contents: [item()] },
    { IsTruncated: false, Contents: [item()], CommonPrefixes: [{ Prefix: 'data/b/' }] },
    { IsTruncated: false, Contents: [item()], NextContinuationToken: 'X' },
    { IsTruncated: false, Contents: [item(), item()] },
    { IsTruncated: false, Contents: [item(), item('data/b', Number.MAX_SAFE_INTEGER)] },
  ])('rejects incomplete or inconsistent usage %#', async reply => {
    const { scan, adapter } = await reader(reply);
    afterCase(() => adapter.onDestroy());
    await expect(scan()).rejects.toThrow(/prefix/);
  });

  it('detects long token cycles and duplicate keys across pages', async ({ onTestFinished }) => {
    const { scan, send, adapter } = await reader(page('data/a', 'A'), page('data/b', 'B'), page('data/c', 'A'),
      page('data/a', 'A'), page('data/a', 'B'), page('data/a', 'A'), { KeyCount: 0, IsTruncated: false });
    onTestFinished(() => adapter.onDestroy());
    await expect(scan()).rejects.toThrow(/continuation token/);
    await expect(scan()).rejects.toThrow(/Unordered/);
    await expect(scan(1)).rejects.toThrow(/page limit/);
    await expect(scan()).resolves.toEqual({ usedBytes: 0, objectCount: 0 });
    expect(send).toHaveBeenCalledTimes(7);
  });

  it('checks cancellation and the approved route even after the last response', async ({ onTestFinished }) => {
    const pending = Promise.withResolvers<unknown>();
    const { scan, adapter, source, controller, send } = await reader(pending.promise);
    onTestFinished(() => adapter.onDestroy());
    await expect(scan(0)).rejects.toThrow(/bounds/);
    const active = scan();
    source.bucket = 'other';
    pending.resolve({ Contents: [item()], IsTruncated: false });
    await expect(active).rejects.toThrow(/destination/);
    await expect(scan()).rejects.toThrow(/destination/);
    controller.abort();
    await expect(scan()).rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('S3 bucket usage', () => {
  it('shares a complete two-page read among 32 callers and starts the TTL at completion', async ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    onTestFinished(() => { clock.mockRestore(); });
    const token = 'opaque/+==';
    const pending = Promise.withResolvers<ReturnType<typeof last>>();
    const { adapter, calls } = fixture(prefix(token), pending.promise, last(7));
    const readers = readTogether(adapter);
    await Promise.resolve();
    clock.mockReturnValue(62_000);
    pending.resolve(last(2));
    const totals = await Promise.all(readers);
    for (const info of totals) expect(info).toEqual({ usedBytes: 3, objectCount: 2 });
    expect(calls.map(row => row.ContinuationToken)).toEqual([undefined, token]);
    totals[0]!.usedBytes = 9;
    expect(totals[1]!.usedBytes).toBe(3);
    clock.mockReturnValue(121_999);
    expect(await adapter.getStorageInfo()).toEqual({ usedBytes: 3, objectCount: 2 });
    expect(calls).toHaveLength(2);
    clock.mockReturnValue(122_000);
    expect(await adapter.getStorageInfo()).toEqual({ usedBytes: 7, objectCount: 1 });
    expect(calls).toHaveLength(3);
  });

  it.each([
    { tokens: [undefined] }, { tokens: [''] }, { tokens: ['  '] }, { tokens: [12] },
    { tokens: ['A', 'A'] }, { tokens: ['A', 'B', 'A'] },
  ])('rejects a broken continuation $tokens without caching a partial total', async ({ tokens }) => {
    const { adapter, calls } = fixture(...tokens.map(prefix), last(5));
    await expect(adapter.getStorageInfo()).rejects.toThrow(/continuation token/);
    expect(calls).toHaveLength(tokens.length);
    expect(await adapter.getStorageInfo()).toEqual({ usedBytes: 5, objectCount: 1 });
    expect(calls.at(-1)?.ContinuationToken).toBeUndefined();
  });

  it('shares a second-page failure and releases the read for a clean retry', async () => {
    const failure = new Error('fixture page failed');
    const { adapter, calls } = fixture(prefix('A'), failure, last(4));
    const results = await Promise.allSettled(readTogether(adapter));
    for (const result of results) expect(result).toEqual({ status: 'rejected', reason: failure });
    expect(calls).toHaveLength(2);
    expect(await adapter.getStorageInfo()).toEqual({ usedBytes: 4, objectCount: 1 });
    expect(calls.map(row => row.ContinuationToken)).toEqual([undefined, 'A', undefined]);
  });

  it('prevents a destroyed read from publishing results or clearing a new read', async () => {
    const stale = Promise.withResolvers<ReturnType<typeof last>>();
    const fresh = Promise.withResolvers<ReturnType<typeof last>>();
    const { adapter, calls } = fixture(stale.promise);
    const replacement = fixture(fresh.promise);
    const old = adapter.getStorageInfo();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    adapter.onDestroy();
    Object.assign(adapter, { client: replacement.client, bucket: 'replacement' });
    const current = adapter.getStorageInfo();
    stale.resolve(last(12));
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    const concurrent = adapter.getStorageInfo();
    fresh.resolve(last(3));
    for (const info of await Promise.all([current, concurrent, adapter.getStorageInfo()])) {
      expect(info).toEqual({ usedBytes: 3, objectCount: 1 });
    }
    expect(replacement.calls).toHaveLength(1);
    expect(await adapter.getStorageInfo()).toEqual({ usedBytes: 3, objectCount: 1 });
  });
});

describe('S3 multipart pagination', () => {
  it.each([
    { markers: [undefined] }, { markers: [''] }, { markers: ['  '] }, { markers: ['0'] },
    { markers: ['1x'] }, { markers: ['1.2'] }, { markers: ['1e2'] }, { markers: ['10000'] },
    { markers: ['2', '2'] }, { markers: ['10', '9'] },
  ])('rejects an invalid or stalled next part marker $markers', async ({ markers }) => {
    const { adapter, calls } = fixture(...markers.map(marker => ({
      IsTruncated: true, NextPartNumberMarker: marker, Parts: [{ PartNumber: 1, ETag: '"first"' }],
    })));
    await expect(adapter.listParts('upload', 'key')).rejects.toThrow(/part number marker/);
    expect(calls).toHaveLength(markers.length);
  });

  it('follows increasing numeric markers through the last possible part and preserves ordering and ETags', async () => {
    const part = (n: number) => ({ PartNumber: n, ETag: '"' + n + '"', Size: n });
    const { adapter, calls } = fixture(
      { IsTruncated: true, NextPartNumberMarker: '9', Parts: [part(9), part(2)] },
      { IsTruncated: true, NextPartNumberMarker: '9999', Parts: [part(9999)] },
      { IsTruncated: false, Parts: [part(10_000)] },
    );
    const parts = await adapter.listParts('upload', 'key');
    expect(parts.map(p => p.partNumber)).toEqual([2, 9, 9999, 10_000]);
    expect(parts.map(p => p.etag)).toEqual(['2', '9', '9999', '10000']);
    expect(calls.map(row => row.PartNumberMarker)).toEqual([undefined, '9', '9999']);
  });
});
