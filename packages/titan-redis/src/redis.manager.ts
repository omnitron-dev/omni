import { Redis, Cluster } from 'ioredis';
import { Errors } from '@omnitron-dev/titan/errors';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type { IRedisClient, IRedisClientOptions } from './redis.interfaces.js';

import {
  type InternalRedisClient,
  type InternalRedisClientOptions,
  type InternalRedisModuleOptions,
  type RedisModuleOptions,
  isClientReady,
  isClientConnecting,
  toInternalClientOptions,
  toInternalModuleOptions,
} from './redis.types.js';
import {
  mergeOptions,
  createRedisClient,
  waitForConnection,
  generateScriptSha,
  loadScriptContent,
  getClientNamespace,
  createRetryStrategy,
} from './redis.utils.js';

export class RedisManager {
  private readonly logger: ILogger;
  private readonly clients = new Map<string, InternalRedisClient>();
  private readonly scripts = new Map<string, Map<string, string>>();
  private readonly options: InternalRedisModuleOptions;
  private readonly connectionPromises = new Map<string, Promise<void>>();

  constructor(options: RedisModuleOptions, logger: ILogger) {
    if (options.shutdownTimeout !== undefined && (
      !Number.isInteger(options.shutdownTimeout) || options.shutdownTimeout < 0 || options.shutdownTimeout > 2_147_483_647
    )) {
      throw Errors.badRequest('shutdownTimeout must be an integer between 0 and 2147483647 milliseconds');
    }
    this.options = toInternalModuleOptions(options);
    this.logger = logger.child({ module: 'RedisManager' });
  }

  async init(): Promise<void> {
    await this.initializeClients();
    await this.loadScripts();
  }

  async destroy(): Promise<void> {
    await this.closeAllClients();
  }

  // NestJS lifecycle methods
  async onModuleInit(): Promise<void> {
    await this.init();
  }

  async onModuleDestroy(): Promise<void> {
    await this.destroy();
  }

  private async initializeClients(): Promise<void> {
    const clientConfigs: InternalRedisClientOptions[] = [];

    if (this.options.config) {
      clientConfigs.push(this.options.config);
    }

    if (this.options.clients) {
      clientConfigs.push(...this.options.clients);
    }

    if (clientConfigs.length === 0) {
      clientConfigs.push({});
    }

    const initPromises = clientConfigs.map(async (config) => {
      const mergedOptions = mergeOptions(this.options.commonOptions, config);
      await this.createAndRegisterClient(mergedOptions);
    });

    await Promise.all(initPromises);
  }

  private async createAndRegisterClient(options: InternalRedisClientOptions): Promise<InternalRedisClient> {
    const namespace = getClientNamespace(options);

    // If client already exists, destroy it first (last one wins)
    if (this.clients.has(namespace)) {
      await this.destroyClient(namespace);
    }

    if (!options.retryStrategy && !options.cluster?.options?.clusterRetryStrategy) {
      // Retry for as long as the process lives, with the delay capped.
      //
      // The default used to be `createRetryStrategy()`, which is `retries: 10`
      // — and ioredis treats a non-number from a retry strategy as "never
      // reconnect": its event handler calls close(), the status becomes 'end',
      // and every later command rejects with "Connection is closed." forever.
      // The ten delays add up to about 43 seconds, so any Redis outage longer
      // than that permanently killed every client this manager owns, in a
      // process that then kept running. Nothing recreated them.
      //
      // A long-lived server has no better answer to "Redis is away" than to
      // keep asking. Giving up is a decision only a short-lived caller can
      // make, and one is still free to pass an explicit strategy.
      options.retryStrategy = createRetryStrategy({ retries: Infinity });
    }

    // Whatever strategy is in effect — ours or the caller's — a decision to
    // stop reconnecting must not be silent. This is the last moment anything
    // knows the client is about to become permanently unusable; afterwards
    // there is only "Connection is closed." from whatever command runs next,
    // which names neither Redis nor the policy that gave up.
    const configured = options.retryStrategy;
    if (typeof configured === 'function') {
      options.retryStrategy = (times: number) => {
        const delay = configured(times);
        if (typeof delay !== 'number') {
          this.logger.error(
            { namespace, attempts: times },
            `Redis client "${namespace}" has stopped reconnecting after ${times} attempts. ` +
              'It will not recover on its own: every command from now on fails with ' +
              '"Connection is closed." Configure a retryStrategy that keeps returning a delay ' +
              'if this client is meant to outlive a Redis restart.'
          );
        }
        return delay;
      };
    }

    const client = createRedisClient(options);

    this.setupEventListeners(client, namespace);
    this.clients.set(namespace, client);

    const connectionPromise = this.connectClient(client, namespace, options);
    this.connectionPromises.set(namespace, connectionPromise);

    await connectionPromise;

    return client;
  }

  private async connectClient(
    client: InternalRedisClient,
    namespace: string,
    options: InternalRedisClientOptions
  ): Promise<void> {
    try {
      // Only connect if lazyConnect is false (not lazy) and client is not already connected
      // When lazyConnect is true, we should NOT connect immediately
      const isLazyConnect = (client as Redis).options?.lazyConnect ?? (client as Cluster).options?.lazyConnect ?? true;
      if (!isLazyConnect) {
        // How long a client gets to become ready at startup.
        //
        // This used to read `healthCheck.timeout` and nothing else, so the
        // deadline that decides whether an APPLICATION BOOTS was keyed on a
        // liveness-probe setting — tighten the probe and you shorten boot,
        // with nothing saying so. Meanwhile `connectTimeout`, the option whose
        // name says exactly this, reached ioredis and had no say in the wait,
        // so an operator who raised it to survive a slow start still got the
        // 5s default.
        //
        // Order: the option that says what it does, then the old coupling for
        // anyone who tuned it deliberately, then a default with room for a
        // cold start. 5s is not that — every restart of this platform's
        // six-backend stack cost at least one failed start where Redis was up
        // but not yet answering, and the supervisor's retry hid it until boot
        // logs became readable.
        const timeout =
          options.connectTimeout ??
          this.options.healthCheck?.timeout ??
          (process.env['NODE_ENV'] === 'test' ? 10000 : 15000);

        // If already ready, skip connection wait
        if (isClientReady(client)) {
          this.logger.debug(`Redis client "${namespace}" already ready`);
        } else {
          // Check if already connected/connecting
          if (!isClientConnecting(client)) {
            // Bounded by the same budget as the wait below. `connect()` is
            // NOT bounded on its own: against a server that accepts the TCP
            // connection and never completes the Redis handshake — a
            // container that is up but not yet serving, a port forwarded to
            // nothing, a TLS mismatch — ioredis keeps retrying and this
            // promise never settles. The timeout beneath it then never gets a
            // chance to run, so a startup that looked bounded hung forever
            // with no error anywhere. An application that hangs during boot is
            // the hardest failure this platform has to diagnose; it must at
            // least fail.
            await Promise.race([
              client.connect().catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, timeout)),
            ]);
          }

          const connected = await waitForConnection(client, timeout);
          if (!connected) {
            throw Errors.timeout(`Redis client "${namespace}" connection`, timeout);
          }
        }

        if (this.options.readyLog !== false) {
          this.logger.info(`Redis client "${namespace}" connected successfully`);
        }
      } else {
        this.logger.debug(`Redis client "${namespace}" initialized with lazy connect`);
      }

      if (options.onClientCreated) {
        options.onClientCreated(client);
      }

      if (this.options.onClientCreated) {
        this.options.onClientCreated(client);
      }
    } catch (error) {
      // A client whose startup connect failed must not be left retrying.
      // `createClient` registers it before connecting and then rethrows, so
      // without this the caller sees a failure while an ioredis instance goes
      // on reconnecting for the life of the process — against a host that is
      // usually the reason startup failed in the first place. `disconnect`
      // rather than `quit`: there is no server to say goodbye to.
      try {
        client.disconnect();
      } catch {
        // Already down.
      }
      this.logger.error({ error }, `Failed to connect Redis client "${namespace}"`);
      throw error;
    }
  }

  private setupEventListeners(client: InternalRedisClient, namespace: string): void {
    client.on('error', (error) => {
      if (this.options.errorLog !== false) {
        this.logger.error({ error }, `Redis client "${namespace}" error`);
      }

      if (this.options.onError) {
        this.options.onError(error, client);
      }
    });

    client.on('connect', () => {
      this.logger.debug(`Redis client "${namespace}" connecting`);
    });

    client.on('ready', () => {
      this.logger.debug(`Redis client "${namespace}" ready`);
    });

    client.on('reconnecting', (delay: number) => {
      this.logger.warn(`Redis client "${namespace}" reconnecting in ${delay}ms`);
    });

    client.on('close', () => {
      this.logger.debug(`Redis client "${namespace}" connection closed`);
    });

    client.on('end', () => {
      this.logger.debug(`Redis client "${namespace}" connection ended`);
    });
  }

  private async loadScripts(): Promise<void> {
    if (!this.options.scripts || this.options.scripts.length === 0) {
      return;
    }

    const loadPromises = this.options.scripts.map(async (script) => {
      const content = script.content || loadScriptContent(script.path!);
      const sha = generateScriptSha(content);

      for (const [namespace, client] of this.clients) {
        if (!this.scripts.has(namespace)) {
          this.scripts.set(namespace, new Map());
        }

        const scriptMap = this.scripts.get(namespace)!;

        try {
          // For lazy-connected clients, force connection to load scripts
          // This ensures scripts are validated even with lazyConnect
          const [exists] = (await client.script('EXISTS', sha)) as [number];

          if (!exists) {
            const loadedSha = (await client.script('LOAD', content)) as string;
            scriptMap.set(script.name, loadedSha);
          } else {
            scriptMap.set(script.name, sha);
          }

          this.logger.debug(`Loaded script "${script.name}" for client "${namespace}"`);
        } catch (error) {
          this.logger.error({ error }, `Failed to load script "${script.name}" for client "${namespace}"`);
          throw error;
        }
      }
    });

    await Promise.all(loadPromises);
  }

  /**
   * Get a Redis client for the specified namespace.
   * Returns the public IRedisClient interface type.
   * @param namespace - Optional namespace for the Redis client
   * @returns The Redis client instance
   */
  getClient(namespace?: string): IRedisClient {
    const ns = namespace || 'default';
    const client = this.clients.get(ns);

    if (!client) {
      throw Errors.notFound(`Redis client with namespace "${ns}"`);
    }

    // Cast internal client to public interface
    return client as unknown as IRedisClient;
  }

  /**
   * @internal
   * Get the internal Redis client for operations that need direct ioredis access.
   * This should only be used within the redis module implementation.
   * @param namespace - Optional namespace for the Redis client
   * @returns The internal Redis client instance
   */
  getInternalClient(namespace?: string): InternalRedisClient {
    const ns = namespace || 'default';
    const client = this.clients.get(ns);

    if (!client) {
      throw Errors.notFound(`Redis client with namespace "${ns}"`);
    }

    return client;
  }

  /**
   * Get all registered Redis clients.
   * @returns Map of namespace to client instances
   */
  getClients(): Map<string, IRedisClient> {
    const result = new Map<string, IRedisClient>();
    for (const [ns, client] of this.clients) {
      result.set(ns, client as unknown as IRedisClient);
    }
    return result;
  }

  hasClient(namespace?: string): boolean {
    return this.clients.has(namespace || 'default');
  }

  /**
   * Create a new Redis client with the specified options.
   * @param options - Client configuration options
   * @returns The created Redis client instance
   */
  async createClient(options: IRedisClientOptions): Promise<IRedisClient> {
    const internalOptions = toInternalClientOptions(options);
    const namespace = getClientNamespace(internalOptions);

    if (this.clients.has(namespace)) {
      throw Errors.conflict(`Redis client with namespace "${namespace}" already exists`);
    }

    const mergedOptions = mergeOptions(this.options.commonOptions, internalOptions);
    const client = await this.createAndRegisterClient(mergedOptions);
    return client as unknown as IRedisClient;
  }

  async destroyClient(namespace: string): Promise<void> {
    const client = this.clients.get(namespace);

    if (!client) {
      return;
    }

    try {
      await this.closeConnection(client, namespace);

      if (this.options.onClientDestroyed) {
        this.options.onClientDestroyed(namespace);
      }

      this.logger.info(`Redis client "${namespace}" destroyed`);
    } catch (error) {
      this.logger.error({ error }, `Error destroying Redis client "${namespace}"`);
      throw error;
    } finally {
      this.clients.delete(namespace);
      this.scripts.delete(namespace);
      this.connectionPromises.delete(namespace);
    }
  }

  /**
   * Default ceiling for a health probe when `healthCheck.timeout` is not set.
   *
   * Deliberately NOT the same number as the connect wait in `connectClient`:
   * a probe against a live server answers in milliseconds, while a first
   * connect may be waiting for a container to finish starting.
   */
  private get healthProbeTimeout(): number {
    return this.options.healthCheck?.timeout ?? (process.env['NODE_ENV'] === 'test' ? 10000 : 5000);
  }

  async isHealthy(namespace?: string): Promise<boolean> {
    // Bounded on purpose. `ping()` on a client that cannot reach its server
    // does not always reject: an ioredis Cluster pointed at an unresolvable
    // host leaves the command pending indefinitely, so this used to hang
    // forever — and `healthCheck()` awaits every namespace, so one wedged
    // client froze the health of all of them. A health probe that never
    // answers is worse than one that answers "unhealthy": the caller cannot
    // even tell that something is wrong.
    //
    // `healthCheck.timeout` was already a declared option; it just never
    // reached the health check it is named for, only the connect wait.
    const timeout = this.healthProbeTimeout;
    let timer: NodeJS.Timeout | undefined;

    try {
      const client = this.getInternalClient(namespace);

      // For lazy-connected clients, try to ping (which will trigger connection)
      // If not ready and not connecting, the ping will handle connection
      const ping = client.ping();
      // The losing promise is still live; swallow its eventual rejection so a
      // timed-out probe cannot surface as an unhandled rejection later.
      void Promise.resolve(ping).catch(() => {});

      const result = await Promise.race([
        ping,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeout);
        }),
      ]);

      if (result === null) {
        this.logger.warn({ namespace: namespace ?? 'default', timeout }, 'Redis health probe timed out');
        return false;
      }

      return result === 'PONG';
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async ping(namespace?: string): Promise<string> {
    const client = this.getInternalClient(namespace);
    return client.ping();
  }

  async healthCheck(): Promise<Record<string, { healthy: boolean; latency: number }>> {
    const results: Record<string, { healthy: boolean; latency: number }> = {};

    const checks = Array.from(this.clients.keys()).map(async (namespace) => {
      const start = Date.now();
      const healthy = await this.isHealthy(namespace);
      const latency = Date.now() - start;
      results[namespace] = { healthy, latency };
    });

    await Promise.all(checks);
    return results;
  }

  getScriptSha(scriptName: string, namespace?: string): string | undefined {
    const ns = namespace || 'default';
    return this.scripts.get(ns)?.get(scriptName);
  }

  async runScript<T = any>(
    scriptName: string,
    keys: string[],
    args: (string | number)[],
    namespace?: string
  ): Promise<T> {
    const ns = namespace || 'default';
    const client = this.getInternalClient(ns);
    const sha = this.getScriptSha(scriptName, ns);

    if (!sha) {
      throw Errors.notFound(`Script "${scriptName}" for client`, ns);
    }

    try {
      return (await client.evalsha(sha, keys.length, ...keys, ...args)) as T;
    } catch (error: any) {
      if (error.message?.includes('NOSCRIPT')) {
        const script = this.options.scripts?.find((s) => s.name === scriptName);
        if (!script) {
          throw Errors.notFound(`Script "${scriptName}" in configuration`, '');
        }

        const content = script.content || loadScriptContent(script.path!);
        const result = (await client.eval(content, keys.length, ...keys, ...args)) as T;

        const newSha = (await client.script('LOAD', content)) as string;
        this.scripts.get(ns)?.set(scriptName, newSha);

        return result;
      }
      throw error;
    }
  }

  private async closeConnection(client: InternalRedisClient, namespace: string): Promise<void> {
    const timeout = this.options.shutdownTimeout ?? 5000;
    // QUIT is a command: on a lazy or reconnecting client it can open a new
    // connection or wait indefinitely in the offline queue during shutdown.
    if (!isClientReady(client) || timeout === 0) {
      client.disconnect();
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.quit(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(Errors.timeout(`Redis shutdown "${namespace}"`, timeout)), timeout);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      // Also stops reconnects after QUIT rejects or its acknowledgement is lost.
      client.disconnect();
    }
  }

  private async closeAllClients(): Promise<void> {
    if (this.options.closeClient === false) {
      return;
    }

    const closePromises = Array.from(this.clients.entries()).map(async ([namespace, client]) => {
      try {
        await this.closeConnection(client, namespace);
        this.logger.info(`Redis client "${namespace}" closed`);
      } catch (error) {
        this.logger.error({ error }, `Error closing Redis client "${namespace}"`);
      }
    });

    await Promise.all(closePromises);

    this.clients.clear();
    this.scripts.clear();
    this.connectionPromises.clear();
  }
}
