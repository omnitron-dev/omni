import { getEventListeners } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import { expect, it, vi } from 'vitest';
import type { GetObjectCommand } from '@aws-sdk/client-s3';

import { S3Adapter } from '../src/s3.adapter.js';
import { realLocalAdapter } from './real-adapters.js';

function s3(send: (command: GetObjectCommand, options?: { abortSignal: AbortSignal }) => Promise<unknown>) {
  const adapter = new S3Adapter({} as never, {} as never);
  Object.assign(adapter, { client: { send }, bucket: 'test-bucket' });
  return adapter;
}

it('rejects a pre-cancelled read without sending a request', async () => {
  const send = vi.fn();
  const reason = new Error('cancelled');
  await expect(s3(send).get('object', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  await expect(s3(send).head('object', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(send).not.toHaveBeenCalled();
});

it('rejects late metadata if cancellation wins the response race', async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<{ ContentLength: number }>();
  const adapter = s3(async (_command, options) => {
    expect(options?.abortSignal).toBe(controller.signal);
    return pending.promise;
  });
  const read = adapter.head('object', { signal: controller.signal });
  controller.abort();
  pending.resolve({ ContentLength: 5 });
  await expect(read).rejects.toBe(controller.signal.reason);
});

it('passes the same signal to the transport and does not retry an aborted request', async () => {
  const controller = new AbortController();
  const send = vi.fn((_command: GetObjectCommand, options?: { abortSignal: AbortSignal }) => {
    const signal = options?.abortSignal;
    expect(signal).toBe(controller.signal);
    return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
  });
  const read = s3(send).get('object', { signal: controller.signal });
  controller.abort();
  await expect(read).rejects.toBe(controller.signal.reason);
  expect(send).toHaveBeenCalledTimes(1);
});

it('destroys a late response when the transport ignores cancellation', async () => {
  const controller = new AbortController();
  const body = Readable.from(['late']);
  const response = Promise.withResolvers<{ Body: Readable }>();
  const read = s3(() => response.promise).get('object', { signal: controller.signal });
  controller.abort();
  response.resolve({ Body: body });
  await expect(read).rejects.toBe(controller.signal.reason);
  expect(body.destroyed).toBe(true);
});

it('stops an active S3 body and removes its cancellation listener', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const body = new Readable({ read() {} });
  const result = await s3(async () => ({ Body: body })).get('object', { signal });
  const consumed = buffer(result.body);
  body.push('partial');
  controller.abort();
  await expect(consumed).rejects.toMatchObject({ name: 'AbortError' });
  expect(body.destroyed).toBe(true);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it('keeps range and conditionals and detaches after successful consumption', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const since = new Date(0);
  const body = Readable.from(['abc']);
  const adapter = s3(async command => {
    expect(command.input).toEqual({ Bucket: 'test-bucket', Key: 'object', Range: 'bytes=2-4',
      IfNoneMatch: 'old', IfModifiedSince: since });
    return { Body: body, ContentLength: 3, ContentRange: 'bytes 2-4/7', ETag: '"current"' };
  });
  const result = await adapter.get('object', {
    signal, range: { start: 2, end: 4 }, ifNoneMatch: 'old', ifModifiedSince: since,
  });
  expect(result).toMatchObject({ contentLength: 3, contentRange: 'bytes 2-4/7', etag: 'current' });
  expect(await buffer(result.body)).toEqual(Buffer.from('abc'));
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  controller.abort();
  expect(body.errored).toBeNull();
});

it('releases the listener when the caller closes an unread stream', async () => {
  const { signal } = new AbortController();
  const adapter = s3(async () => ({ Body: Readable.from(['unused']) }));
  const { body } = await adapter.get('object', { signal });
  const closed = finished(body);
  body.destroy();
  await expect(closed).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' });
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it('preserves the original single-argument send and errors without a signal', async () => {
  const failure = new Error('read failed');
  const send = vi.fn(async () => { throw failure; });
  await expect(s3(send).get('object')).rejects.toBe(failure);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input: { Bucket: 'test-bucket', Key: 'object' } }));
});

it('honours cancellation before local initialization and during full and ranged reads', async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), 'storage-get-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const adapter = await realLocalAdapter(join(directory, 'objects'));
  const cancelled = AbortSignal.abort();
  await expect(adapter.get('object', { signal: cancelled })).rejects.toBe(cancelled.reason);
  await expect(adapter.head('object', { signal: cancelled })).rejects.toBe(cancelled.reason);
  expect(await readdir(directory)).toEqual([]);
  await adapter.put('object', Buffer.from('abcd'), { contentType: 'text/plain' });
  for (const range of [undefined, { start: 1, end: 2 }]) {
    const controller = new AbortController();
    const { body } = await adapter.get('object', { signal: controller.signal, range });
    const closed = finished(body);
    controller.abort();
    await expect(closed).rejects.toMatchObject({ name: 'AbortError' });
    expect(body.destroyed).toBe(true);
  }
});
