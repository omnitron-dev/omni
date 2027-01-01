import { Injectable, Inject } from '@omnitron-dev/titan/decorators';
import { CONFIG_SERVICE_TOKEN, type ConfigService } from '@omnitron-dev/titan/module/config';
import { LOGGER_SERVICE_TOKEN, type ILoggerModule } from '@omnitron-dev/titan/module/logger';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
  type GetObjectCommandInput,
  type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { escapeUriPath } from '@smithy/core/protocols';
import { ReadHttpHandler, type S3ReadMetrics } from './s3-read-metrics.js';
import { Agent as HttpAgent } from 'http';
import { Agent as HttpsAgent } from 'https';
import { addAbortSignal, type Readable } from 'node:stream';
import type {
  StorageAdapter,
  StorageInfo,
  GetResult,
  ListResult,
  StorageObject,
  PutOptions,
  GetOptions,
  HeadOptions,
  ListOptions,
  CopyOptions,
  MultipartUploadInit,
  UploadPart,
  CompletedPart,
  UploadedPart,
} from './adapter.interface.js';

interface S3Config {
  endpoint?: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  maxSockets?: number;
  connectionTimeout?: number;
  socketTimeout?: number;
}

const STORAGE_INFO_CACHE_TTL = 60_000; // 60 seconds

// Keep opaque tokens intact. A single list() can detect a stalled page,
// while a complete bucket scan can also reject cycles across several pages.
function nextObjectToken(page: ListObjectsV2CommandOutput, previous?: string, seen?: ReadonlySet<string>): string | undefined {
  if (!page.IsTruncated) return undefined;
  const next = page.NextContinuationToken;
  if (typeof next !== 'string' || !next.trim() || next === previous || seen?.has(next)) {
    throw new Error('ListObjectsV2 returned an invalid or repeated continuation token');
  }
  return next;
}

/**
 * Keys per `DeleteObjects` request. The S3 API's own ceiling — a longer list
 * is rejected as `MalformedXML`, and the request fails whole.
 */
const S3_DELETE_BATCH = 1_000;

/** A single-attempt PUT may have committed. Reconcile the original key before taking further action. */
export class S3PutOutcomeUnknownError extends Error {
  override readonly name = 'S3PutOutcomeUnknownError';
  readonly code = 'S3_PUT_OUTCOME_UNKNOWN';
  readonly #key: string;

  constructor(key: string, cause: unknown) {
    super('S3 PUT outcome unknown. Verify the original object before retrying.', { cause });
    this.#key = key;
  }

  // Keep object identifiers out of the error message and enumerable fields.
  get key(): string { return this.#key; }
}

@Injectable()
export class S3Adapter implements StorageAdapter {
  private client!: S3Client;
  private singleAttemptClient!: S3Client;
  private transport?: ReadHttpHandler;
  private bucket!: string;
  private storageInfoCache: { data: StorageInfo; expiresAt: number } | null = null;
  private storageInfoRead: { controller: AbortController; result: Promise<StorageInfo> } | null = null;

  constructor(
    @Inject(CONFIG_SERVICE_TOKEN) private readonly config: ConfigService,
    @Inject(LOGGER_SERVICE_TOKEN) private readonly loggerModule: ILoggerModule
  ) {}

  async onInit() {
    // Try config first, fall back to orchestrator-injected generic env vars
    let s3Config = this.config.get('storage.s3') as S3Config | undefined;

    if (!s3Config) {
      // Orchestrator injects S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET
      // when the default.json file can't be loaded (CWD mismatch in bootstrap mode)
      const endpoint = process.env['S3_ENDPOINT'];
      const accessKeyId = process.env['S3_ACCESS_KEY'];
      const secretAccessKey = process.env['S3_SECRET_KEY'];
      const bucket = process.env['S3_BUCKET'];

      if (endpoint && accessKeyId && secretAccessKey && bucket) {
        s3Config = { endpoint, accessKeyId, secretAccessKey, bucket };
      } else {
        throw new Error(
          'S3 configuration missing: storage.s3 is undefined and S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY/S3_BUCKET env vars are not set. ' +
          'Check that config/default.json is loadable or that the orchestrator injects S3 env vars.'
        );
      }
    }

    // Configure connection pooling
    const maxSockets = s3Config.maxSockets || 200;
    const httpAgent = new HttpAgent({ keepAlive: true, maxSockets });
    const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets });

    this.clearStorageInfo();
    const transport = new ReadHttpHandler([httpAgent, httpsAgent], {
      httpAgent,
      httpsAgent,
      connectionTimeout: s3Config.connectionTimeout || 5000,
      socketTimeout: s3Config.socketTimeout || 30000,
    });
    const clientConfig = {
      ...(s3Config.endpoint !== undefined && { endpoint: s3Config.endpoint }),
      region: s3Config.region || 'us-east-1',
      forcePathStyle: s3Config.forcePathStyle ?? true,
      credentials: {
        accessKeyId: s3Config.accessKeyId,
        secretAccessKey: s3Config.secretAccessKey,
      },
      requestHandler: transport,
    };
    this.client = new S3Client(clientConfig);
    // Share the socket pool, but never mutate retry settings on a client serving other requests.
    this.singleAttemptClient = new S3Client({ ...clientConfig, maxAttempts: 1, followRegionRedirects: false });
    this.transport = transport;

    this.bucket = s3Config.bucket;

    this.loggerModule.logger.info({ bucket: this.bucket, endpoint: s3Config.endpoint }, 'S3 adapter initialized');
  }

  onDestroy(): void {
    this.clearStorageInfo();
    this.client?.destroy();
    this.singleAttemptClient?.destroy();
  }

  getReadMetrics(): S3ReadMetrics {
    if (!this.transport) throw new Error('S3 adapter is not initialized');
    return this.transport.snapshot();
  }

  private async observeRead<T>(operation: 'GET' | 'HEAD' | 'LIST', request: Promise<T>): Promise<T> {
    const transport = this.transport;
    try {
      const result = await request;
      transport?.recordRetries(operation, result);
      return result;
    } catch (error) {
      transport?.recordRetries(operation, error);
      throw error;
    }
  }

  private clearStorageInfo(): void {
    this.storageInfoCache = null;
    this.storageInfoRead?.controller.abort();
    this.storageInfoRead = null;
  }

  async put(key: string, body: Readable | Buffer, options: PutOptions): Promise<{ etag: string; versionId?: string }> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: body,
      ContentType: options.contentType,
      ContentLength: options.contentLength,
      Metadata: options.metadata,
      CacheControl: options.cacheControl,
      ContentDisposition: options.contentDisposition,
      ContentEncoding: options.contentEncoding,
      ChecksumSHA256: options.checksumSHA256,
    });

    const result = options.singleAttempt
      ? await this.putOnce(key, command)
      : await this.client.send(command);

    return {
      etag: result.ETag?.replace(/"/g, '') || '',
      ...(result.VersionId !== undefined && { versionId: result.VersionId }),
    };
  }

  private async putOnce(key: string, command: PutObjectCommand) {
    // The last middleware stage wraps the HTTP handler. Preserve validation and
    // signing errors raised before a request could have reached the store.
    let dispatched = false;
    command.middlewareStack.add(next => async args => {
      dispatched = true;
      return next(args);
    }, { name: 'observePutDispatch', step: 'deserialize', priority: 'low' });
    try {
      return await this.singleAttemptClient.send(command);
    } catch (error) {
      const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
      const status = failure?.$metadata?.httpStatusCode;
      if (!dispatched || failure?.name === 'XMinioStorageFull' || status === 507 ||
          (status !== undefined && status >= 300 && status < 500 && status !== 408)) throw error;
      throw new S3PutOutcomeUnknownError(key, error);
    }
  }

  async get(key: string, options?: GetOptions): Promise<GetResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const input: GetObjectCommandInput = {
      Bucket: this.bucket,
      Key: key,
    };

    if (options?.range) {
      input.Range = `bytes=${options.range.start}-${options.range.end}`;
    }
    if (options?.ifNoneMatch) {
      input.IfNoneMatch = options.ifNoneMatch;
    }
    if (options?.ifModifiedSince) {
      input.IfModifiedSince = options.ifModifiedSince;
    }

    const command = new GetObjectCommand(input);
    const result = await this.observeRead('GET', signal ? this.client.send(command, { abortSignal: signal }) : this.client.send(command));
    const body = result.Body as Readable;
    // The transport can finish with headers while cancellation is in flight.
    // Release an unclaimed response before rejecting the read.
    if (signal?.aborted) {
      body?.destroy();
      signal.throwIfAborted();
    }
    if (signal) addAbortSignal(signal, body);

    return {
      body,
      contentType: result.ContentType || 'application/octet-stream',
      contentLength: result.ContentLength || 0,
      ...(result.ContentRange !== undefined && { contentRange: result.ContentRange }),
      etag: result.ETag?.replace(/"/g, '') || '',
      lastModified: result.LastModified || new Date(),
      ...(result.Metadata !== undefined && { metadata: result.Metadata }),
      ...(result.CacheControl !== undefined && { cacheControl: result.CacheControl }),
    };
  }

  async head(key: string, options?: HeadOptions): Promise<StorageObject> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const command = new HeadObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    const result = await this.observeRead('HEAD', signal ? this.client.send(command, { abortSignal: signal }) : this.client.send(command));
    signal?.throwIfAborted();

    return {
      key,
      size: result.ContentLength || 0,
      etag: result.ETag?.replace(/"/g, '') || '',
      contentType: result.ContentType || 'application/octet-stream',
      lastModified: result.LastModified || new Date(),
      ...(result.Metadata !== undefined && { metadata: result.Metadata }),
    };
  }

  async delete(key: string): Promise<void> {
    const command = new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    await this.client.send(command);
  }

  /**
   * Delete many keys, in requests S3 will accept.
   *
   * `DeleteObjects` takes at most 1 000 keys and answers a longer list with
   * `MalformedXML` — the whole call fails, not the surplus. This used to send
   * every key in one command, and its callers are folder deletes and folder
   * renames, where the key count is the number of files a person put in a
   * folder. Above a thousand, cleanup failed entirely; below it, it worked;
   * nothing in between warned.
   *
   * The limit is a fact about the S3 API, so it is answered here rather than
   * in each of the seven call sites — none of which knew about it.
   *
   * Errors accumulate rather than throw: a chunk that reports per-key errors
   * is the documented shape, and the caller is told which keys failed across
   * the whole request.
   */
  async deleteMany(keys: string[]): Promise<{ deleted: string[]; errors: Array<{ key: string; error: string }> }> {
    const deleted: string[] = [];
    const errors: Array<{ key: string; error: string }> = [];

    for (let i = 0; i < keys.length; i += S3_DELETE_BATCH) {
      const chunk = keys.slice(i, i + S3_DELETE_BATCH);
      const command = new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: {
          Objects: chunk.map((key) => ({ Key: key })),
          Quiet: false,
        },
      });

      const result = await this.client.send(command);
      for (const d of result.Deleted ?? []) deleted.push(d.Key || '');
      for (const e of result.Errors ?? []) errors.push({ key: e.Key || '', error: e.Message || '' });
    }

    return { deleted, errors };
  }

  async copy(options: CopyOptions): Promise<{ etag: string; versionId?: string }> {
    const command = new CopyObjectCommand({
      Bucket: this.bucket,
      CopySource: escapeUriPath(`${this.bucket}/${options.sourceKey}`),
      Key: options.destinationKey,
      Metadata: options.metadata,
      MetadataDirective: options.metadataDirective || 'COPY',
    });

    const result = await this.client.send(command);

    return {
      etag: result.CopyObjectResult?.ETag?.replace(/"/g, '') || '',
      ...(result.VersionId !== undefined && { versionId: result.VersionId }),
    };
  }

  async list(options?: ListOptions): Promise<ListResult> {
    const command = new ListObjectsV2Command({
      Bucket: this.bucket,
      Prefix: options?.prefix,
      Delimiter: options?.delimiter,
      MaxKeys: options?.maxKeys || 1000,
      ContinuationToken: options?.continuationToken,
    });

    const result = await this.observeRead('LIST', this.client.send(command));
    const next = nextObjectToken(result, options?.continuationToken);

    return {
      objects:
        result.Contents?.map((obj) => ({
          key: obj.Key || '',
          size: obj.Size || 0,
          etag: obj.ETag?.replace(/"/g, '') || '',
          contentType: '', // Not available in list
          lastModified: obj.LastModified || new Date(),
        })) || [],
      prefixes: result.CommonPrefixes?.map((p) => p.Prefix || '') || [],
      isTruncated: next !== undefined,
      ...(next !== undefined && { continuationToken: next }),
    };
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.head(key);
      return true;
    } catch (error) {
      const cause = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
      if (cause?.$metadata?.httpStatusCode === 404 && (cause.name === 'NotFound' || cause.name === 'NoSuchKey')) return false;
      throw error;
    }
  }

  async getSignedUrl(key: string, expiresIn: number): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    return getSignedUrl(this.client, command, { expiresIn });
  }

  // Multipart upload methods
  async createMultipartUpload(options: MultipartUploadInit): Promise<{ uploadId: string }> {
    const command = new CreateMultipartUploadCommand({
      Bucket: this.bucket,
      Key: options.key,
      ContentType: options.contentType,
      Metadata: options.metadata,
    });

    const result = await this.client.send(command);

    return { uploadId: result.UploadId || '' };
  }

  async uploadPart(options: UploadPart & { key: string }): Promise<CompletedPart> {
    const command = new UploadPartCommand({
      Bucket: this.bucket,
      Key: options.key,
      UploadId: options.uploadId,
      PartNumber: options.partNumber,
      Body: options.body,
      ContentLength: options.contentLength,
    });

    const result = await this.client.send(command);

    return {
      partNumber: options.partNumber,
      etag: result.ETag?.replace(/"/g, '') || '',
    };
  }

  async listParts(uploadId: string, key: string): Promise<UploadedPart[]> {
    // Paged: S3 returns at most 1000 parts per call and an upload may hold up
    // to 10 000, so a single call silently truncates a large upload and the
    // completion then fails for the parts it did not mention.
    const out: UploadedPart[] = [];
    let marker: string | undefined;
    for (;;) {
      const result = await this.client.send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          ...(marker !== undefined && { PartNumberMarker: marker }),
        })
      );
      for (const part of result.Parts ?? []) {
        if (part.PartNumber == null) continue;
        out.push({
          partNumber: part.PartNumber,
          // S3 quotes ETags; `completeMultipartUpload` is given them the same
          // way `uploadPart` returns them, unquoted.
          etag: (part.ETag ?? '').replace(/"/g, ''),
          size: Number(part.Size ?? 0),
          lastModified: part.LastModified ?? new Date(0),
        });
      }
      if (!result.IsTruncated) break;
      // The marker is the last part number on this page. A truncated page
      // must leave room for at least one more part in the same upload.
      const next = result.NextPartNumberMarker;
      if (typeof next !== 'string' || !/^[1-9]\d{0,3}$/.test(next) || Number(next) <= Number(marker ?? 0)) {
        throw new Error('ListParts returned an invalid or non-advancing part number marker');
      }
      marker = next;
    }

    out.sort((a, b) => a.partNumber - b.partNumber);
    return out;
  }

  async completeMultipartUpload(
    uploadId: string,
    key: string,
    parts: CompletedPart[]
  ): Promise<{ etag: string; versionId?: string }> {
    const command = new CompleteMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts.map((p) => ({
          PartNumber: p.partNumber,
          ETag: p.etag,
        })),
      },
    });

    const result = await this.client.send(command);

    return {
      etag: result.ETag?.replace(/"/g, '') || '',
      ...(result.VersionId !== undefined && { versionId: result.VersionId }),
    };
  }

  async abortMultipartUpload(uploadId: string, key: string): Promise<void> {
    const command = new AbortMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
    });

    await this.client.send(command);
  }

  async getStorageInfo(): Promise<StorageInfo> {
    if (this.storageInfoCache && Date.now() < this.storageInfoCache.expiresAt) {
      return { ...this.storageInfoCache.data };
    }
    if (this.storageInfoRead) return { ...await this.storageInfoRead.result };

    // Publish the shared read before sending the first request. Only its
    // owner can fill the cache, and only after a complete traversal.
    const controller = new AbortController();
    const result = Promise.resolve().then(() => this.scanStorageInfo(controller.signal));
    this.storageInfoRead = { controller, result };
    try {
      const data = await result;
      if (this.storageInfoRead?.result === result) {
        this.storageInfoCache = { data, expiresAt: Date.now() + STORAGE_INFO_CACHE_TTL };
      }
      return { ...data };
    } finally {
      if (this.storageInfoRead?.result === result) this.storageInfoRead = null;
    }
  }

  private async scanStorageInfo(signal: AbortSignal): Promise<StorageInfo> {
    signal.throwIfAborted();
    let usedBytes = 0;
    let objectCount = 0;
    let continuationToken: string | undefined;
    const seen = new Set<string>();

    for (;;) {
      const command = new ListObjectsV2Command({
        Bucket: this.bucket,
        MaxKeys: 1000,
        ContinuationToken: continuationToken,
      });

      const result = await this.observeRead('LIST', this.client.send(command, { abortSignal: signal }));
      signal.throwIfAborted();

      if (result.Contents) {
        for (const obj of result.Contents) {
          usedBytes += obj.Size ?? 0;
          objectCount++;
        }
      }

      const next = nextObjectToken(result, continuationToken, seen);
      if (next === undefined) return { usedBytes, objectCount };
      seen.add(next);
      continuationToken = next;
    }
  }
}
