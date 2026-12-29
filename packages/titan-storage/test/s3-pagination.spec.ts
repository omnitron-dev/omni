import { describe, expect, it, vi } from 'vitest';

import { S3Adapter } from '../src/s3.adapter.js';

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
    const end = await adapter.list({ continuationToken: page.continuationToken });
    expect(end.isTruncated).toBe(false);
    expect(end).not.toHaveProperty('continuationToken');
    expect(calls.map(row => row.ContinuationToken)).toEqual([undefined, token]);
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
