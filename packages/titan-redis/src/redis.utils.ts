import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Redis, Cluster, type RedisOptions } from 'ioredis';
import { Errors } from '@omnitron-dev/titan/errors';

import { type InternalRedisClient, type InternalRedisClientOptions, isClientReady } from './redis.types.js';

export function isCluster(client: InternalRedisClient): client is Cluster {
  return client instanceof Cluster;
}

/**
 * Extract the namespace from Redis client options.
 * Works with both IRedisClientOptions (public) and InternalRedisClientOptions.
 * @param options - Options object containing an optional namespace property
 * @returns The namespace string or 'default' if not specified
 */
export function getClientNamespace(options: { namespace?: string } | undefined | null): string {
  if (!options || !options.namespace) {
    return 'default';
  }

  // Convert to string if not already
  const namespace = String(options.namespace);

  // Return default if empty or whitespace
  if (namespace.trim() === '') {
    return 'default';
  }

  return namespace;
}

/**
 * Titan's reconnect policy. Default only missing or undefined fields so
 * an explicit false, zero or null still reaches the driver.
 *
 *   - autoResubscribe: re-issue SUBSCRIBE/PSUBSCRIBE for every channel
 *     and pattern that was active before the disconnect. Without this,
 *     any pub/sub-based event bus goes silent after the first hiccup.
 *   - autoResendUnfulfilledCommands: re-send commands that were in
 *     flight when the connection dropped. Without this, callers see
 *     spurious failures even though the server eventually came back.
 *   - enableReadyCheck: emit `'ready'` only after `INFO` confirms the
 *     server is past loading, not just TCP-connected.
 *   - maxRetriesPerRequest: bound the per-command retry loop so that
 *     unreachable Redis surfaces as an error in finite time instead of
 *     hanging forever.
 *   - showFriendlyErrorStack: keep the originating call site in error
 *     stacks (small per-error allocation cost, large debugging win).
 */
function driverOptions<T extends RedisOptions>(options: T, defaults?: InternalRedisClientOptions) {
  const {
    replyMapping,
    enableReadyCheck = defaults?.enableReadyCheck ?? true,
    maxRetriesPerRequest = defaults?.maxRetriesPerRequest === undefined ? 3 : defaults.maxRetriesPerRequest,
    showFriendlyErrorStack = defaults?.showFriendlyErrorStack ?? true,
    autoResubscribe = defaults?.autoResubscribe ?? true,
    autoResendUnfulfilledCommands = defaults?.autoResendUnfulfilledCommands ?? true,
    ...rest
  } = options;
  // ioredis constructors infer reply types from the mapping when present.
  return {
    ...rest,
    ...(replyMapping !== undefined && { replyMapping }),
    enableReadyCheck, maxRetriesPerRequest, showFriendlyErrorStack, autoResubscribe, autoResendUnfulfilledCommands,
  };
}

export function createRedisClient(options: InternalRedisClientOptions = {}): InternalRedisClient {
  if (options.cluster) {
    if (!options.cluster.nodes || options.cluster.nodes.length === 0) {
      throw Errors.badRequest('Cluster configuration requires nodes');
    }
    // Cluster routes commands through its node clients. Their Redis
    // options live under redisOptions, separate from cluster settings.
    const cluster = options.cluster.options;
    const nodeOptions = cluster?.redisOptions ?? {};
    return new Cluster(options.cluster.nodes, {
      ...options,
      ...cluster,
      enableReadyCheck: cluster?.enableReadyCheck ?? options.enableReadyCheck ?? true,
      redisOptions: driverOptions(nodeOptions, options),
      lazyConnect: options.lazyConnect ?? true,
    });
  }

  const redisOptions = {
    host: options.host || 'localhost',
    port: options.port || 6379,
    ...driverOptions(options),
    lazyConnect: options.lazyConnect ?? true,
  };

  // `url` is documented as overriding the other connection options, and was
  // read by nothing: a client configured with a connection string quietly
  // connected to localhost:6379 instead, and succeeded whenever a local Redis
  // happened to be running. ioredis takes the string as its first argument and
  // lets the options object supply everything the URL does not carry.
  if (options.url) {
    const { host: _host, port: _port, ...rest } = redisOptions;
    return new Redis(options.url, rest);
  }

  return new Redis(redisOptions);
}

export function generateScriptSha(content: string): string {
  return createHash('sha1').update(content).digest('hex');
}

export function loadScriptContent(path: string, encoding: BufferEncoding = 'utf-8'): string {
  return readFileSync(path, encoding).trim();
}

export interface RetryStrategyOptions {
  retries?: number;
  minDelay?: number;
  maxDelay?: number;
  factor?: number;
}

export function createRetryStrategy(options: RetryStrategyOptions | number = {}, maxDelay?: number) {
  // Handle legacy calling pattern (maxRetries, maxDelay)
  if (typeof options === 'number') {
    const maxRetries = options;
    const max = maxDelay ?? 5000;
    return (times: number) => {
      if (times <= 0 || times > maxRetries) {
        return undefined;
      }
      const baseDelay = 100;
      const jitter = Math.random() * 100;
      const delay = Math.min(baseDelay * Math.pow(2, times - 1) + jitter, max);
      return delay;
    };
  }

  // New options-based pattern
  const { retries = 10, minDelay = 100, maxDelay: max = 10000, factor = 2 } = options;

  return (times: number) => {
    if (times <= 0 || times > retries) {
      return null;
    }

    const baseDelay = minDelay;
    const delay = Math.min(baseDelay * Math.pow(factor, times - 1), max);

    return delay;
  };
}

export function mergeOptions(
  commonOptions?: Partial<InternalRedisClientOptions>,
  clientOptions?: InternalRedisClientOptions
): InternalRedisClientOptions {
  if (!commonOptions) {
    return clientOptions || {};
  }

  if (!clientOptions) {
    return { ...commonOptions };
  }

  const merged: any = { ...commonOptions };

  const processKey = (key: string | symbol) => {
    const baseValue = (commonOptions as any)[key];
    const overrideValue = (clientOptions as any)[key];

    if (overrideValue === undefined) {
      // Keep base value if override is undefined
      return;
    }

    if (overrideValue === null) {
      // Null explicitly overrides
      merged[key] = null;
    } else if (Array.isArray(overrideValue)) {
      // Arrays are replaced, not merged
      merged[key] = overrideValue;
    } else if (
      typeof overrideValue === 'object' &&
      !Array.isArray(overrideValue) &&
      typeof baseValue === 'object' &&
      !Array.isArray(baseValue) &&
      baseValue !== null
    ) {
      // Deep merge objects
      merged[key] = { ...baseValue, ...overrideValue };
    } else {
      // Primitive values or non-matching types - override
      merged[key] = overrideValue;
    }
  };

  // Process regular keys
  Object.keys(clientOptions).forEach(processKey);

  // Process symbol keys
  Object.getOwnPropertySymbols(clientOptions).forEach(processKey);

  return merged;
}

export async function waitForConnection(client: InternalRedisClient, timeout = 5000): Promise<boolean> {
  // Handle invalid timeouts
  if (timeout <= 0) {
    return Promise.resolve(false);
  }

  // If already ready, return immediately
  if (isClientReady(client)) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let resolved = false;

    const cleanup = () => {
      if (resolved) return;
      resolved = true;
      client.removeListener('ready', onReady);
      client.removeListener('error', onError);
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeout);

    const onReady = () => {
      cleanup();
      clearTimeout(timer);
      resolve(true);
    };

    const onError = () => {
      cleanup();
      clearTimeout(timer);
      resolve(false);
    };

    // Set up listeners first, then check status again
    client.once('ready', onReady);
    client.once('error', onError);

    // Double-check status after setting up listeners (race condition fix)
    if (client.status === 'ready') {
      cleanup();
      clearTimeout(timer);
      resolve(true);
      return;
    }
  });
}
