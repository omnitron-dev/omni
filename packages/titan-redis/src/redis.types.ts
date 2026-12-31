import type { Constructor, AbstractConstructor, ModuleMetadata, Token } from '@omnitron-dev/titan/nexus';
import type { Redis, Cluster, ClusterNode, RedisOptions, ClusterOptions, ChainableCommander } from 'ioredis';
import type { ILogger } from '@omnitron-dev/titan/module/logger';

// Re-export public interfaces
export type {
  IRedisClient,
  IRedisClientStatus,
  IRedisClientOptions,
  IRedisClusterNode,
  IRedisClusterOptions,
  IRedisTlsOptions,
  IRedisPipeline,
  IRedisPipelineResult,
  IRedisScanResult,
  IRedisClientEvents,
} from './redis.interfaces.js';

export { isRedisClientReady, isRedisClientAlive, isRedisClientConnecting } from './redis.interfaces.js';

// ═══════════════════════════════════════════════════════════════════════════
// INTERNAL TYPES - Not exported from module index
// These types are for internal use within the redis module implementation
// ═══════════════════════════════════════════════════════════════════════════

/**
 * @internal
 * Internal Redis client type that directly exposes ioredis types.
 * Use IRedisClient for public API.
 */
export type InternalRedisClient = Redis | Cluster;

/**
 * @internal
 * Internal Redis pipeline type from ioredis.
 * Use IRedisPipeline for public API.
 */
export type InternalRedisPipeline = ChainableCommander;

/**
 * @internal
 * Redis client connection status (matches ioredis status).
 */
export type RedisClientStatus =
  | 'wait' // Not connected, waiting to connect
  | 'reconnecting' // Reconnecting after disconnect
  | 'connecting' // Currently connecting
  | 'connect' // Connected but not ready
  | 'ready' // Connected and ready for commands
  | 'close' // Connection closed normally
  | 'end'; // Connection ended (will not reconnect)

/**
 * @internal
 * Extended Redis client type with status property.
 * ioredis clients have a status property that isn't in the type definitions.
 */
export interface RedisClientWithStatus extends Redis {
  readonly status: RedisClientStatus;
}

/**
 * @internal
 * Extended Cluster client type with status property.
 */
export interface ClusterWithStatus extends Cluster {
  readonly status: RedisClientStatus;
}

/**
 * @internal
 * Helper to get status from any Redis client type
 */
export function getClientStatus(client: InternalRedisClient): RedisClientStatus {
  return (client as RedisClientWithStatus).status;
}

/**
 * @internal
 * Check if client is ready for commands
 */
export function isClientReady(client: InternalRedisClient): boolean {
  return getClientStatus(client) === 'ready';
}

/**
 * @internal
 * Check if client is still alive (not ended)
 */
export function isClientAlive(client: InternalRedisClient): boolean {
  const status = getClientStatus(client);
  return status !== 'end' && status !== 'close';
}

/**
 * @internal
 * Check if client is connecting or connected
 */
export function isClientConnecting(client: InternalRedisClient): boolean {
  const status = getClientStatus(client);
  return status === 'connecting' || status === 'connect' || status === 'ready';
}

/**
 * @internal
 * Internal client options that extend ioredis RedisOptions.
 * Use IRedisClientOptions for public API.
 */
export interface InternalRedisClientOptions extends RedisOptions {
  namespace?: string;
  /** Shared scripts must also satisfy the cluster driver's exact optional fields. */
  scripts?: ClusterOptions['scripts'];
  /** Connection string; when present it decides host/port/db/credentials. */
  url?: string;
  cluster?: {
    nodes: ClusterNode[];
    options?: ClusterOptions;
  };
  onClientCreated?: (client: InternalRedisClient) => void;
}

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC TYPES - These use abstraction interfaces
// ═══════════════════════════════════════════════════════════════════════════

import type { IRedisClient, IRedisClientOptions, IRedisPipeline } from './redis.interfaces.js';

/**
 * Public RedisClient type alias using the abstraction interface.
 * @public
 */
export type RedisClient = IRedisClient;

/**
 * Public RedisClientOptions type alias using the abstraction interface.
 * @public
 */
export type RedisClientOptions = IRedisClientOptions;

/**
 * Public RedisPipeline type alias using the abstraction interface.
 * @public
 */
export type RedisPipeline = IRedisPipeline;

/**
 * Redis module configuration options.
 * Uses abstraction interfaces for client-related types.
 */
export interface RedisModuleOptions {
  config?: IRedisClientOptions;
  clients?: IRedisClientOptions[];
  commonOptions?: Partial<IRedisClientOptions>;
  isGlobal?: boolean;
  closeClient?: boolean;
  /** Maximum wait for QUIT in milliseconds. Defaults to 5000; 0 disconnects immediately. */
  shutdownTimeout?: number;
  readyLog?: boolean;
  errorLog?: boolean;
  /** Logger instance for RedisManager. Required for proper logging integration */
  logger?: ILogger;
  onError?: (error: Error, client: IRedisClient) => void;
  onClientCreated?: (client: IRedisClient) => void;
  onClientDestroyed?: (namespace: string) => void;
  healthCheck?: {
    enabled?: boolean;
    timeout?: number;
    interval?: number;
  };
  scripts?: Array<{
    name: string;
    path?: string;
    content?: string;
  }>;
  pool?: {
    min?: number;
    max?: number;
    acquireTimeoutMillis?: number;
    idleTimeoutMillis?: number;
  };
}

/**
 * @internal
 * Internal module options that use ioredis types directly.
 * Used within the module implementation.
 */
export interface InternalRedisModuleOptions {
  config?: InternalRedisClientOptions;
  clients?: InternalRedisClientOptions[];
  commonOptions?: Partial<InternalRedisClientOptions>;
  isGlobal?: boolean;
  closeClient?: boolean;
  shutdownTimeout?: number;
  readyLog?: boolean;
  errorLog?: boolean;
  logger?: ILogger;
  onError?: (error: Error, client: InternalRedisClient) => void;
  onClientCreated?: (client: InternalRedisClient) => void;
  onClientDestroyed?: (namespace: string) => void;
  healthCheck?: {
    enabled?: boolean;
    timeout?: number;
    interval?: number;
  };
  scripts?: Array<{
    name: string;
    path?: string;
    content?: string;
  }>;
  pool?: {
    min?: number;
    max?: number;
    acquireTimeoutMillis?: number;
    idleTimeoutMillis?: number;
  };
}

export interface RedisModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  isGlobal?: boolean;
  useExisting?: Constructor<RedisOptionsFactory>;
  useClass?: Constructor<RedisOptionsFactory>;
  useFactory?: (...args: any[]) => Promise<RedisModuleOptions> | RedisModuleOptions;
  inject?: (Constructor<any> | AbstractConstructor<any> | Token<any> | string | symbol)[];
}

export interface RedisOptionsFactory {
  createRedisOptions(): Promise<RedisModuleOptions> | RedisModuleOptions;
}

export interface CacheOptions {
  ttl?: number;
  namespace?: string;
  key?: string | ((...args: any[]) => string);
  keyFn?: (...args: any[]) => string; // Alias for key function
  condition?: (...args: any[]) => boolean;
  refresh?: boolean;
}

export interface LockOptions {
  ttl?: number;
  namespace?: string;
  key?: string | ((...args: any[]) => string);
  keyFn?: (...args: any[]) => string; // Alias for key function
  retries?: number;
  retryDelay?: number;
}

export interface RateLimitOptions {
  points: number;
  duration: number;
  namespace?: string;
  keyPrefix?: string;
  blockDuration?: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// TYPE CONVERSION UTILITIES
// ═══════════════════════════════════════════════════════════════════════════

// Only forward supported fields that were actually supplied. In particular,
// omitted client options must not replace shared options or driver defaults.
function pickDefined<T, K extends keyof T>(source: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const result: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * @internal
 * Convert public IRedisClientOptions to internal ioredis options
 */
export function toInternalClientOptions(options: IRedisClientOptions): InternalRedisClientOptions {
  const internal: InternalRedisClientOptions = pickDefined(options, [
    'namespace', 'host', 'port', 'password', 'username', 'db', 'name', 'lazyConnect',
    'enableReadyCheck', 'enableOfflineQueue', 'connectTimeout', 'commandTimeout',
    'keepAlive', 'maxRetriesPerRequest', 'retryStrategy', 'autoResendUnfulfilledCommands',
    'autoResubscribe', 'showFriendlyErrorStack', 'path', 'url',
  ]);

  // Handle TLS options
  if (options.tls) {
    internal.tls = pickDefined(options.tls, ['rejectUnauthorized', 'ca', 'cert', 'key']);
  }

  // Handle cluster options
  if (options.cluster) {
    internal.cluster = {
      nodes: options.cluster.nodes.map((n) => ({ host: n.host, port: n.port })),
      options: pickDefined(options.cluster, [
        'enableReadyCheck', 'maxRedirections', 'retryDelayOnClusterDown', 'retryDelayOnFailover',
        'retryDelayOnTryAgain', 'scaleReads', 'lazyConnect', 'clusterRetryStrategy',
      ]),
    };
  }

  // Handle sentinel options
  if (options.sentinels) {
    internal.sentinels = options.sentinels;
    if (options.sentinelName) {
      internal.name = options.sentinelName;
    }
  }

  // Convert onClientCreated callback (internal type to public)
  if (options.onClientCreated) {
    const publicCallback = options.onClientCreated;
    internal.onClientCreated = (client: InternalRedisClient) => {
      // Cast internal client to public interface
      publicCallback(client as unknown as IRedisClient);
    };
  }

  return internal;
}

/**
 * @internal
 * Convert public RedisModuleOptions to internal options
 */
export function toInternalModuleOptions(options: RedisModuleOptions): InternalRedisModuleOptions {
  const internal: InternalRedisModuleOptions = pickDefined(options, [
    'isGlobal', 'closeClient', 'shutdownTimeout', 'readyLog', 'errorLog', 'logger', 'healthCheck', 'scripts', 'pool',
  ]);

  if (options.config) {
    internal.config = toInternalClientOptions(options.config);
  }

  if (options.clients) {
    internal.clients = options.clients.map(toInternalClientOptions);
  }

  if (options.commonOptions) {
    internal.commonOptions = toInternalClientOptions(options.commonOptions);
  }

  // Convert callbacks
  if (options.onError) {
    const publicCallback = options.onError;
    internal.onError = (error: Error, client: InternalRedisClient) => {
      publicCallback(error, client as unknown as IRedisClient);
    };
  }

  if (options.onClientCreated) {
    const publicCallback = options.onClientCreated;
    internal.onClientCreated = (client: InternalRedisClient) => {
      publicCallback(client as unknown as IRedisClient);
    };
  }

  if (options.onClientDestroyed) {
    internal.onClientDestroyed = options.onClientDestroyed;
  }

  return internal;
}
