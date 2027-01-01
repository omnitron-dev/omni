import { Readable } from 'node:stream';
import { HttpRequest, HttpResponse } from '@smithy/core/protocols';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { S3Adapter, S3DeleteVersionOutcomeUnknownError, type S3Destination } from '../src/index.js';
import { ReadHttpHandler } from '../src/s3-read-metrics.js';

const key = 'test/a%2Fb/файл 1';
const version = 'id+/=42';
const response = (statusCode = 204, headers: Record<string, string> = { 'x-amz-version-id': version }) => ({
  response: new HttpResponse({ statusCode, headers, body: Readable.from([]) }),
});

// Use real S3 serialization, signing, retries and response parsing. Stop at the handler.
async function fixture(forcePathStyle = true) {
  vi.stubEnv('AWS_MAX_ATTEMPTS', '5');
  const pin: S3Destination = { endpoint: 'https://objects.invalid:9443', region: 'us-east-1', bucket: 'test-data', forcePathStyle };
  const source = { ...pin, accessKeyId: 'test', secretAccessKey: 'test' };
  const transport = vi.spyOn(ReadHttpHandler.prototype, 'handle').mockImplementation(async () => response());
  const adapter = await S3Adapter.createVerified({ get: () => source } as never, { logger: { info() {} } } as never, pin);
  onTestFinished(() => adapter.onDestroy());
  return { adapter, source, pin, transport };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each([true, false])('deletes only the specified version via the pinned route, path style %s', async pathStyle => {
  const { adapter, pin, transport } = await fixture(pathStyle);
  const mutable = { ...pin };
  const result = adapter.deleteVersionOnce(mutable, key, version);
  mutable.bucket = 'other';
  await expect(result).resolves.toEqual({ versionId: version });
  expect(transport).toHaveBeenCalledOnce();
  const [req] = transport.mock.calls[0]!;
  expect(req.hostname).toBe(pathStyle ? 'objects.invalid' : 'test-data.objects.invalid');
  expect(req.port).toBe(9443);
  expect(req.method).toBe('DELETE');
  expect(req.path).toBe((pathStyle ? '/test-data' : '') + '/test/a%252Fb/%D1%84%D0%B0%D0%B9%D0%BB%201');
  expect(req.query?.['versionId']).toBe(version);
});

it('refuses missing, null, ambiguous and overlong identities before dispatch', async () => {
  const { adapter, pin, transport } = await fixture();
  for (const invalid of [undefined, null, 42, '', ' ', 'null', 'NULL', '*', ' v1', 'v1\n', 'a'.repeat(1025)]) {
    await expect(adapter.deleteVersionOnce(pin, key, invalid as string)).rejects.toThrow(/Invalid S3 version/);
  }
  for (const invalid of ['', 'a/../b', './a', 'a\\b', 'a\u0000b', '\ud800', 'я'.repeat(513)]) {
    await expect(adapter.deleteVersionOnce(pin, invalid, version)).rejects.toThrow(/Invalid S3 version/);
  }
  expect(transport).not.toHaveBeenCalled();
});

it('refuses a changed approval, active settings and a destroyed client', async () => {
  const { adapter, pin, source, transport } = await fixture();
  for (const change of [{ bucket: 'other' }, { region: 'eu-west-1' }, { endpoint: 'https://other.invalid' }, { forcePathStyle: false }]) {
    await expect(adapter.deleteVersionOnce({ ...pin, ...change }, key, version)).rejects.toThrow(/destination/);
  }
  const pending = adapter.deleteVersionOnce(pin, key, version);
  source.bucket = 'other';
  await expect(pending).rejects.toThrow(/destination/);
  source.bucket = pin.bucket;
  adapter.onDestroy();
  await expect(adapter.deleteVersionOnce(pin, key, version)).rejects.toThrow(/destination/);
  expect(transport).not.toHaveBeenCalled();
});

it.each(['path', 'host', 'authority', 'version', 'query', 'method'])('rechecks the serialized %s before deletion', async field => {
  const { adapter, pin, transport } = await fixture();
  const { singleAttemptClient } = adapter as unknown as { singleAttemptClient: S3Client };
  singleAttemptClient.middlewareStack.add(next => async args => {
    const request = args.request;
    if (!HttpRequest.isInstance(request)) throw Error('No S3 request');
    if (field === 'host') request.hostname = 'other.invalid';
    if (field === 'authority') request.headers['host'] = 'other.invalid';
    if (field === 'path') request.path = '/test-data/other';
    if (field === 'method') request.method = 'PUT';
    if (field === 'version') request.query['versionId'] = 'other';
    if (field === 'query') request.query['uploadId'] = 'other';
    return next(args);
  }, { name: 'simulateChangedRequest', step: 'deserialize', priority: 'normal' });
  await expect(adapter.deleteVersionOnce(pin, key, version)).rejects.toThrow(/destination/);
  expect(transport).not.toHaveBeenCalled();
});

it('keeps a lost DELETE response uncertain without another network attempt or key-only fallback', async () => {
  const { adapter, pin, transport } = await fixture();
  const versions = new Set([version, 'older']);
  transport.mockImplementation(async req => {
    versions.delete(String(req.query?.['versionId']));
    throw Object.assign(Error('disconnected'), { name: 'TimeoutError', code: 'ECONNRESET' });
  });
  await expect(adapter.deleteVersionOnce(pin, key, version)).rejects.toMatchObject({
    name: 'S3DeleteVersionOutcomeUnknownError', code: 'S3_DELETE_VERSION_OUTCOME_UNKNOWN',
  });
  expect(versions).toEqual(new Set(['older']));
  expect(transport).toHaveBeenCalledOnce();
});

it.each([204, 200, 301, 307, 404, 503])('refuses an unproven HTTP %i result', async status => {
  const { adapter, pin, transport } = await fixture();
  transport.mockImplementation(async () => response(status, {
    ...(status !== 204 && { 'x-amz-version-id': version }),
    location: 'https://other.invalid/different', 'x-amz-bucket-region': 'eu-west-1',
  }));
  await expect(adapter.deleteVersionOnce(pin, key, version)).rejects.toBeInstanceOf(S3DeleteVersionOutcomeUnknownError);
  expect(transport).toHaveBeenCalledOnce();
});

it.each(['wrong-version', 'marker', 'changed-route'])('requires the exact object receipt on the same route: %s', async reason => {
  const { adapter, pin, source, transport } = await fixture();
  transport.mockImplementation(async () => {
    if (reason === 'changed-route') source.bucket = 'other';
    return response(204, {
      'x-amz-version-id': reason === 'wrong-version' ? 'different' : version,
      ...(reason === 'marker' && { 'x-amz-delete-marker': 'true' }),
    });
  });
  await expect(adapter.deleteVersionOnce(pin, key, version)).rejects.toBeInstanceOf(S3DeleteVersionOutcomeUnknownError);
  expect(transport).toHaveBeenCalledOnce();
});

it('keeps ordinary key deletion independent', async () => {
  const { adapter, pin, transport } = await fixture();
  await adapter.deleteVersionOnce(pin, key, version);
  await adapter.delete('ordinary');
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls[1]![0].query?.['versionId']).toBeUndefined();
});
