/**
 * Omnitron Configuration Types
 *
 * Declarative configuration for Titan application supervision.
 */

import type { ModuleConstructor } from '@omnitron-dev/titan';
import type { IRestartPolicy, IBackoffOptions } from '@omnitron-dev/titan-pm';
import type { CorsOptions, TransportRateLimitConfig } from '@omnitron-dev/titan/netron';
import type { DiagnosticEvent } from '@omnitron-dev/titan/diagnostics';
import type { PreparedOperation } from '@omnitron-dev/titan/lifecycle';

// ============================================================================
// App Definition (per-app declarative config)
// ============================================================================

/**
 * What an app says about its own health, through the daemon's channel to it.
 *
 * `checks` names what was measured, so a verdict other than `healthy` says
 * WHAT is wrong; the process manager carries them through unchanged
 * (`classifyWorkerHealth`), and `omnitron health <app>` prints them.
 */
export interface AppHealthAnswer {
  status: 'healthy' | 'degraded' | 'unhealthy';
  checks?: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; message?: string }>;
}

/**
 * The app's readiness hook. It is handed the running Application, so it can
 * ask the app's own health indicators (database, redis, the services it
 * cannot serve without) — it was called with no arguments, which left a
 * hook nothing to ask, and every sample app answered a literal
 * `{ status: 'healthy' }`.
 */
export type AppHealthHook = (app: any) => Promise<AppHealthAnswer>;

/** The exact worker constructor passed to Application.create, absent for a factory or namespace. */
type AfterCreateHook = (app: any, RootModule?: ModuleConstructor) => Promise<void>;

export interface IAppDefinition {
  name: string;
  version: string;

  /**
   * Process topology — REQUIRED. Every app declares its processes explicitly.
   * Each process is a Titan @Module running in its own OS process.
   */
  processes: IProcessEntry[];

  /**
   * Infrastructure dependencies — declares what this app needs.
   * Omnitron reads these declarations and:
   * 1. Provisions required infrastructure (Docker/bare-metal)
   * 2. Resolves connection parameters (host/port/credentials)
   * 3. Injects resolved config into the app at startup
   *
   * The app never hardcodes infrastructure addresses — omnitron handles all resolution
   * based on the active environment (dev/test/prod).
   */
  requires?: IAppRequirements;

  /** App-level auth config — inherited by processes that don't specify their own */
  auth?: {
    manager?: any;
    jwt?: { enabled: boolean; tokenCacheTtl?: number };
    rls?: (authCtx: any) => any;
    invocationWrapper?: (meta: Map<string, unknown>, fn: () => Promise<unknown>) => Promise<unknown>;
  };

  config?: {
    sources?: Array<string | { type: 'file' | 'env'; path?: string; prefix?: string; optional?: boolean }>;
    envPrefix?: string;
  };

  shutdown?: {
    timeout?: number;
    priority?: number;
    drainConnections?: boolean;
  };

  /** App-level lifecycle hooks — inherited by processes that don't specify their own */
  hooks?: {
    beforeCreate?: () => Promise<void>;
    afterCreate?: AfterCreateHook;
    beforeStart?: (app: any) => Promise<void>;
    afterStart?: (app: any) => Promise<void>;
    beforeStop?: (app: any) => Promise<void>;
    afterStop?: () => Promise<void>;
    onHealthCheck?: AppHealthHook;
  };

  /** Infrastructure config read from app's config/default.json omnitron section */
  omnitronConfig?: OmnitronAppConfig;

  env?: Record<string, string>;
  cwd?: string;

  observability?: {
    metrics?: boolean | { export?: 'prometheus' | 'statsd'; interval?: number };
    tracing?: boolean | { sampler?: number; propagator?: 'w3c' | 'jaeger' };
    logging?: {
      level?: string;
      /** Per-app max log file size before rotation (e.g., '100mb'). Overrides global default. */
      maxSize?: string;
      /** Per-app max number of rotated log files to keep. Overrides global default. */
      maxFiles?: number;
      /** Per-app gzip compression for rotated logs. Overrides global default. */
      compress?: boolean;
    };
  };

}

// =============================================================================
// Declarative App Infrastructure Config (new)
// =============================================================================

/**
 * Declarative infrastructure needs — declared in app's config/default.json
 * under the "omnitron" key. Omnitron reads this, provisions infrastructure,
 * and injects standardized env vars (DATABASE_URL, REDIS_URL, etc.).
 */
export interface OmnitronAppConfig {
  /** PostgreSQL database. true = shared instance, object = extended config. */
  database?: boolean | {
    dialect?: 'postgres' | 'mysql' | 'sqlite';
    pool?: { min?: number; max?: number };
    extensions?: string[];
    /**
     * NOT READ. Every app shares one PostgreSQL container with a database
     * per app; nothing provisions a dedicated instance. Same for `redis`
     * below.
     */
    dedicated?: boolean;
  };

  /** Redis. true = shared instance with auto-assigned DB index. */
  redis?: boolean | {
    prefix?: string;
    dedicated?: boolean;
  };

  /** S3-compatible object storage. */
  s3?: boolean | {
    bucket?: string;
    quota?: string;
  };

  /** Titan service modules and cross-app dependencies. */
  services?: {
    discovery?: boolean;
    notifications?: boolean;
    /** Cross-app: read pricing price data from its Redis DB */
    pricing?: boolean;
  };

  /**
   * Custom infrastructure services this app requires.
   *
   * Each key is a logical service name (e.g., 'bitcoin', 'monero-daemon').
   * Omnitron provisions these services (Docker for dev/test, bare-metal for prod)
   * and injects resolved connection parameters as env vars.
   *
   * @example
   * infrastructure: {
   *   bitcoin: {
   *     type: 'daemon',
   *     networkMode: 'regtest',
   *     ports: { rpc: 18443 },
   *     env: { BITCOIN_RPC_URL: 'http://${host}:${port:rpc}' },
   *     docker: { image: 'lncm/bitcoind:v28.0' }
   *   }
   * }
   */
  infrastructure?: Record<string, import('../infrastructure/types.js').IServiceRequirement>;
}

// Zod schema factory exported from ./index.ts (not here — export type * skips runtime values)

// =============================================================================
// App Infrastructure Requirements (deprecated)
// =============================================================================

/**
 * @deprecated Use OmnitronAppConfig in config/default.json instead.
 */
export interface IAppRequirements {
  /** PostgreSQL database */
  postgres?: {
    database: string;
    pool?: { min?: number; max?: number };
    extensions?: string[];
    migrations?: string; // Relative path to migrations directory
  };
  /** Redis connection */
  redis?: {
    db?: number; // Preferred DB index (omnitron allocates if not specified)
    prefix?: string;
    purpose?: Array<'sessions' | 'cache' | 'ratelimit' | 'notifications' | 'realtime' | 'discovery' | 'streams'>;
  };
  /** S3-compatible object storage */
  s3?: {
    buckets?: string[];
    maxFileSize?: string;
  };
  /** Titan Discovery service (requires Redis) */
  discovery?: boolean;
  /** Titan Notifications (requires Redis) */
  notifications?: boolean;
  /** Custom infrastructure services */
  custom?: Record<string, { image: string; port?: number; env?: Record<string, string> }>;
}

/** Resolved infrastructure config injected into an app at startup */
export interface IResolvedAppConfig {
  database?: { dialect: string; host: string; port: number; database: string; user: string; password: string; pool?: { min: number; max: number } | undefined; ssl?: boolean | undefined } | undefined;
  redis?: { host: string; port: number; db: number; password?: string | undefined; prefix?: string | undefined } | undefined;
  s3?: { endpoint: string; accessKey: string; secretKey: string; bucket: string; forcePathStyle: boolean } | undefined;
  [key: string]: unknown;
}

// =============================================================================
// Stacks (replaces Environments — unified deployment targets)
// =============================================================================

export type StackName = 'dev' | 'test' | 'staging' | 'prod' | string;

/**
 * Stack configuration — defines WHERE and HOW apps run.
 *
 * Stack types:
 * - `local`: Runs on this machine via PM child processes. Daemon directly supervises.
 * - `remote`: Runs on SSH-accessible server. Daemon deploys and monitors via SSH + follower daemon.
 *   The remote machine runs its own slave omnitron daemon that collects metrics locally
 *   and syncs to master when connectivity is available.
 * - `cluster`: Runs on multiple nodes. Each node runs a slave omnitron daemon.
 *   Slaves are fully autonomous — they collect all metrics, logs, and events locally.
 *   When connection to master is available, accumulated data syncs to master's PostgreSQL.
 */
export interface IStackConfig {
  /** Opt-in shared traffic budget for a co-located group of interchangeable replicas. */
  capacity?: import('../shared/dto/topology.js').StackCapacity;
  /** Generated node allocation binding. Never inferred from a project basename. */
  managedOrigin?: { project: string; stack: string };
  /** Only the service names and private groups selected by the controller for this allocation. */
  managedServiceGroups?: ReadonlyArray<{ app: string; service: string; group: string }>;
  /** Recipient-local, verified installations. Never supplied by a handoff RPC. */
  installedHandoff?: import('./managed-handoff.js').ManagedHandoff;
  /** Who provisions infrastructure and owns its migrations. Non-owning stacks use explicit app connection settings. */
  infrastructureOwnership?: 'stack' | 'controller' | 'external';
  /** Stack deployment type */
  type: 'local' | 'remote' | 'cluster';
  /** Enable file watching (default: true for every managed app) */
  watch?: boolean;
  /** Nodes for remote/cluster stacks */
  nodes?: IStackNode[];
  /** Infrastructure overrides for this stack */
  infrastructure?: Partial<import('../infrastructure/types.js').InfrastructureConfig>;
  /** Stack-specific settings */
  settings?: IStackSettings;
  /** Which apps to run in this stack ('all' or explicit list). Default: 'all' */
  apps?: string[] | 'all';
  /** Auto-allocated port range for this stack's services */
  portRange?: { start: number; end: number };

  /**
   * Per-service overrides for app-declared infrastructure.
   *
   * Keys: `{serviceName}` (global) or `{appName}/{serviceName}` (app-specific).
   * Values: override Docker config, point to external service, or disable.
   *
   * @example
   * serviceOverrides: {
   *   // All apps using 'bitcoin' connect to this bare-metal node:
   *   bitcoin: { external: { host: '10.0.1.5', ports: { rpc: 8332 } } },
   *   // Only payments's monero uses a custom image:
   *   'payments/monero-daemon': { docker: { image: 'custom-monerod:latest' } },
   * }
   */
  serviceOverrides?: Record<string, import('../infrastructure/types.js').IServiceOverride>;

  /**
   * What this stack demands of what reaches it. `mode: 'required'` — the
   * stack takes releases only (`omnitron release build`, then `stack start
   * --release <id>`); absent — it deploys the working tree, as a development
   * stack does. See `StackReleaseRequirements`.
   */
  release?: import('../release/manifest.js').StackReleaseRequirements;
}

/**
 * Stack node — a machine participating in a remote or cluster stack.
 *
 * Every node runs its own omnitron daemon (slave) that:
 * 1. Collects ALL metrics, logs, events locally (autonomous operation)
 * 2. Buffers data in local storage when master is unreachable
 * 3. Syncs accumulated data to master when connectivity is restored
 * 4. Continues normal app supervision regardless of master connectivity
 */
export interface IStackNode {
  /** Node hostname or IP */
  host: string;
  /** Stable fleet identity of this recipient. Required for clustered lifecycle effects. */
  nodeId?: string;
  /** Omnitron daemon port on this node (default: 9700) */
  port?: number;
  /** Node role in the stack */
  role: 'app' | 'database' | 'cache' | 'gateway' | 'worker' | 'master';
  /** Explicit application placement. Defaults to all, except cluster database/cache nodes (none). */
  apps?: string[];
  /** SSH connection config for remote access */
  ssh?: ISSHConfig;
  /** Human-readable label */
  label?: string;
}

export interface ISSHConfig {
  user?: string;
  privateKey?: string;
  /** SSH port (default: 22) */
  port?: number;
}

/**
 * A stack-given environment value: written, or the name of a key in the
 * daemon's vault, resolved when the stack starts.
 */
export type StackEnvValue = string | { readonly secret: string };

export interface IStackSettings {
  /** Maximum wait for another identified deployment on the same host. Defaults to 300 seconds for releases, otherwise 0. */
  deploymentLeaseWaitSeconds?: number;
  /** Redis DB offset for this stack (stacks get non-overlapping DB ranges) */
  redisDbOffset?: number;
  /** Docker container name prefix (default: `${project}-${stack}`) */
  containerPrefix?: string;
  /**
   * Environment variables every app in this stack is given, local or remote.
   * A value is written, or names a key in the daemon's vault. See
   * `project/stack-env.ts`.
   */
  env?: Record<string, StackEnvValue>;
  /**
   * Environment variables ONE app is given, by its name — a secret only that
   * app should hold (a KMS master key) goes here, not in `env`. Wins over
   * `env`. Naming an app the stack does not run refuses the start.
   */
  appEnv?: Record<string, Record<string, StackEnvValue>>;
  /** Override log level for all apps in this stack */
  logLevel?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  /**
   * The maintenance lock a remote deployment holds at the stack's gateway
   * (`services/maintenance-lock.ts`): open pages are warned `noticeSeconds`
   * ahead (default 60), then everyone is held until the deployed platform
   * answers through the gateway; `etaSeconds` (default 180) is what callers
   * are told to wait. `disabled` deploys unheld — for an emergency, where a
   * minute of warning costs more than a restart under the users.
   */
  maintenance?: {
    noticeSeconds?: number;
    etaSeconds?: number;
    disabled?: boolean;
  };
  /** Override infrastructure ports for this stack (avoids port conflicts between stacks) */
  portOffsets?: {
    /** Offset added to postgres port (default: 0 for first stack) */
    postgres?: number;
    /** Offset added to redis port (default: 0 for first stack) */
    redis?: number;
    /** Offset added to minio API port (default: 0 for first stack) */
    minio?: number;
  };
}

/**
 * Daemon role in the fleet topology.
 *
 * - `master` (default): Control plane. Manages projects, stacks, deploys.
 *   Aggregates data from slaves. Serves webapp. When running alone on a
 *   single machine — still master, just without slaves.
 * - `slave`: Runs on remote/cluster nodes. Fully autonomous — collects all
 *   metrics and operational data locally. Syncs to master when connectivity
 *   is available. Never depends on master for app supervision.
 */
export type DaemonRole = 'master' | 'slave';

/**
 * Sync configuration for slave→master data replication.
 *
 * Designed for ultra-reliable eventual consistency:
 * - Workers retain configured data categories in the SQLite outbox
 * - The controller pulls over its authenticated mesh connection
 * - Idempotent sync batches (safe to retry)
 * - Conflict resolution: master timestamp wins for config, slave data is append-only
 */
export interface ISyncConfig {
  /** Interval for worker outbox maintenance (ms). Default: 30_000 */
  interval?: number;
  /** Maximum batch size per sync operation. Default: 1000 */
  batchSize?: number;
  /** @deprecated Legacy reverse-push option. The controller manages retries on its mesh connection. */
  backoff?: { initial?: number; max?: number; factor?: number };
  /** Data categories to sync (default: all) */
  categories?: Array<'metrics' | 'logs' | 'events' | 'alerts' | 'traces' | 'state'>;
  /** @deprecated The worker uses the SQLite outbox in its daemon data directory. */
  bufferPath?: string;
  /** Maximum local buffer size before oldest entries are evicted (bytes). Default: 500MB */
  maxBufferSize?: number;
}

// =============================================================================
// Seed Project
// =============================================================================

export interface ISeedProject {
  /** Project name (e.g., 'omni') */
  name: string;
  /** Absolute path to monorepo root containing omnitron.config.ts */
  path: string;
  /** Registered at */
  registeredAt: string;
  /** Stacks that are currently enabled (running or should auto-start) */
  enabledStacks?: string[];
  /** Imported stack configuration. Its name remains a stable runtime namespace, not another project. */
  configuration?: {
    project: string;
    name: string;
    stacks: Record<string, string>;
  };
}

export interface IProjectRegistry {
  projects: ISeedProject[];
}

// =============================================================================
// Process Entry — Unified process definition (new topology model)
// =============================================================================

/** The bootstrap reader transports policy data. Listener callbacks stay private to Titan. */
export type ProcessRateLimit = Omit<TransportRateLimitConfig, 'keyGenerator'>;

/**
 * Unified process entry — every process in a topology is equal.
 * Each is a Titan @Module running in its own OS process.
 *
 * A process's role is determined by its declarations:
 * - Has `transports`? → It listens on network ports (HTTP, WS, TCP, Unix)
 * - Has `connects`? → It gets topology proxies for calling sibling processes
 * - Has `instances > 1`? → It runs as a PM pool with load balancing
 * - Has `critical`? → App is unhealthy when this process is down
 */
export interface IProcessEntry {
  /** Unique name within the app (e.g., 'api', 'collector', 'aggregator') */
  name: string;

  /**
   * Path to the @Module file (relative to bootstrap.ts).
   * Each process gets its own Application.create(module).
   * The child process imports ONLY this file — no bootstrap.ts reload.
   */
  module: string;

  /** If true, app is considered unhealthy when this process is down */
  critical?: boolean;

  /** Number of instances. >1 creates a PM pool with load balancing. Default: 1 */
  instances?: number;

  /**
   * Topology — controls this process's participation in cross-process
   * Netron service mesh. Without topology, the process runs isolated.
   *
   * - `expose: true` — omnitron auto-discovers @Service metadata from this process
   *   and registers a load-balanced proxy on daemon Netron (pool processes only).
   * - `access: [...]` — list of Netron service names this process needs.
   *   Bootstrap-process connects to daemon and injects Netron proxies into DI
   *   under `createToken('topology:{ServiceName}')`.
   *
   * Note: `access` is a DI convenience, not a security boundary. All processes
   * managed by omnitron share the daemon's Unix socket (mode 0o600, owner-only).
   * Process-level trust is assumed.
   *
   * @example
   * // Pool worker — allow omnitron to expose its @Service on daemon Netron:
   * topology: { expose: true }
   *
   * // Consumer — inject proxies to specific sibling services:
   * topology: { access: ['OhlcvAggregatorWorker'] }
   */
  topology?: {
    /** Auto-expose this process's @Service on daemon Netron (opt-in) */
    expose?: boolean;
    /** Netron service names to inject into DI as topology proxies */
    access?: string[];
  };

  /**
   * One budget per worker shared by HTTP and WebSocket, enabled when supplied.
   * Leave trustProxy off unless a trusted proxy replaces forwarded addresses.
   * The supervisor's health channel is independent of these public listeners.
   */
  rateLimit?: ProcessRateLimit;

  /** Transport listeners for this process */
  transports?: {
    http?: IHttpTransportConfig;
    websocket?: IWebSocketTransportConfig;
  };

  /**
   * Auth config for this process's transports.
   * Inherits from app-level auth if not specified.
   * Set to false to explicitly disable auth.
   */
  auth?: IAppDefinition['auth'] | false;

  /** Health check config */
  health?: {
    enabled?: boolean;
    interval?: number;
    timeout?: number;
    retries?: number;
  };

  /** Startup timeout in ms. @default 30000 */
  startupTimeout?: number;

  /** Auto-scaling (when instances > 1) */
  scaling?: {
    strategy?: 'auto' | 'fixed';
    maxInstances?: number;
    targetCPU?: number;
    targetMemory?: number;
    queueThreshold?: number;
    cooldownPeriod?: number;
  };

  /** Process-specific restart policy */
  restartPolicy?: IRestartPolicy;

  /** Environment variables specific to this process */
  env?: Record<string, string>;

  /** Custom HTTP routes after reserved Netron endpoints (only with transports.http). */
  customRoutes?: Array<{
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
    /** Literal pathname with optional * wildcards; query strings are excluded. */
    pattern: string;
    handler: (req: Request) => Promise<Response | null>;
  }>;

  /** Defer external work until all declared processes and readiness probes pass.
   * Use hooks.prepare instead of afterStart. Startup and preparation must be passive. */
  activation?: 'after-ready';

  /** Lifecycle hooks for this process */
  hooks?: {
    prepare?: (app: any, signal: AbortSignal) => Promise<PreparedOperation>;
    beforeCreate?: () => Promise<void>;
    afterCreate?: AfterCreateHook;
    beforeStart?: (app: any) => Promise<void>;
    afterStart?: (app: any) => Promise<void>;
    beforeStop?: (app: any) => Promise<void>;
    afterStop?: () => Promise<void>;
    onHealthCheck?: AppHealthHook;
  };

  /** Observability config for this process */
  observability?: {
    metrics?: boolean;
    logging?: { level?: string };
  };

}

// =============================================================================
// Process Topology Entry (DEPRECATED — use IProcessEntry)
// =============================================================================

/**
 * @deprecated Use {@link IProcessEntry} instead. This interface is kept for backward
 * compatibility during migration and will be removed in a future release.
 *
 * Internal process topology entry — describes a single process within an app.
 */
export interface IProcessTopologyEntry {
  /** Unique process name within the app (e.g., 'http', 'aggregator', 'ws') */
  name: string;
  /** @deprecated Process type — no longer used in IProcessEntry. Role is determined by declarations. */
  type: 'server' | 'worker' | 'scheduler' | 'custom';
  /** Module class for this process (Titan @Module) */
  module?: any;
  /** @deprecated Script path — use module instead */
  script?: string;
  /** If true, app is considered unhealthy when this process is down */
  critical?: boolean;
  /** Start after these sibling processes are ready */
  dependsOn?: string[];
  /** Scaling: number of instances of this process */
  instances?: number;
  /** Process-specific restart policy */
  restartPolicy?: IRestartPolicy;
  /** @deprecated Use transports instead */
  transport?: IHttpTransportConfig | IWebSocketTransportConfig;
  /** @deprecated PM isolation mode — no longer configurable per-process */
  isolation?: 'worker' | 'child';
  /** @deprecated PM IPC transport — no longer configurable per-process */
  ipcTransport?: 'ipc' | 'tcp';
  /** Environment variables specific to this process */
  env?: Record<string, string>;
  /** Health check config */
  health?: {
    enabled?: boolean;
    interval?: number;
    timeout?: number;
    retries?: number;
  };

  /** Startup timeout in milliseconds. How long to wait for the process to become ready. @default 30000 */
  startupTimeout?: number;

  /** Auto-scaling configuration for worker pools */
  scaling?: {
    /** Scaling strategy: 'auto' for CPU/queue-based, 'fixed' for static pool size */
    strategy?: 'auto' | 'fixed';
    /** Maximum instances (auto-scale up limit) */
    maxInstances?: number;
  };
}

export interface IHttpTransportConfig {
  port: number;
  host?: string;
  /**
   * `true` reflects whatever `Origin` arrived; an object restricts it. Widened
   * from `boolean` so a deployment can pass the allow-list it already has —
   * the transport has taken `boolean | CorsOptions` since 46af7aba, and this
   * type was the narrower of the two saying different things about one field.
   */
  cors?: boolean | CorsOptions;
  requestTimeout?: number;
  keepAliveTimeout?: number;
  headersTimeout?: number;
  maxRequestSize?: string;
  appVersion?: string;
}

export interface IWebSocketTransportConfig {
  port: number;
  host?: string;
  path?: string;
  keepAlive?: { interval: number; timeout: number };
}

// ============================================================================
// Ecosystem Configuration (cluster-wide)
// ============================================================================

export interface IEcosystemAppEntry {
  name: string;
  /** Generated by the infrastructure owner for an installed application. Forbidden in project input. */
  internalServices?: import('../orchestrator/internal-service-observer.js').InternalServicePlan;
  /** Import one independently built application; cannot be combined with a source entry path. */
  releaseFrom?: import('../release/manifest.js').ReleaseArtifactReference;
  /** Explicit installed artifact boundary; never inferred from the process cwd or a release-like directory name. */
  releaseRoot?: string;
  /** Optional package-relative compiled entry in a frozen release (for example dist/server.js). */
  releaseEntry?: string;
  /** Separately sealed request-only bootstrap in the same frozen payload. */
  requestOnlyEntry?: string;
  /** External readiness, independent of process liveness. Re-read applies probes without restarting the app. */
  readiness?: import('../health/contracts.js').AppReadinessConfig;
  /** Bootstrap mode: app exports defineSystem() */
  bootstrap?: string;
  /** Classic mode: fork existing main.ts */
  script?: string;
  /** Set to false to skip this app during startAll (default: true) */
  enabled?: boolean;
  /** If true, daemon shuts down when this app crashes beyond maxRestarts */
  critical?: boolean;
  /** Start after these apps are healthy */
  dependsOn?: string[];
  /** Per-app environment variables */
  env?: Record<string, string>;
  /**
   * Working directory for this app — the **base for all relative paths**
   * (bootstrap, script, watch.directory, watch.include, etc.).
   *
   * Stamped automatically by the config loader to the directory of the
   * `omnitron.config.ts` that declared this app, so relative paths resolve
   * against the project root instead of the daemon's cwd. A relative override
   * is resolved from the config directory. An absolute override is preserved.
   *
   * Without this, file watching breaks whenever the daemon is launched
   * from a directory other than the project root.
   */
  cwd?: string;
  /** Application launch failures and classic process exits. Child process
   * supervision inside a running bootstrap application has its own policy. */
  restartPolicy?: IRestartPolicy & {
    /** After exhausting the restart window, retry after cooldown (default)
     * or leave the application crashed until explicitly started. */
    afterExhaustion?: 'retry' | 'manual';
  };
  /** Startup timeout in ms (overrides global resources.timeout). Useful for apps with slow init (e.g. blockchain wallet connections) */
  startupTimeout?: number;
  /**
   * Watch configuration. Watching is on for every managed app by default —
   * there is no stack-based gating; `omnitron up --no-watch` (or
   * `OMNITRON_NO_WATCH=1`) turns it off daemon-wide, `watch: false` per app.
   *
   * Bootstrap-mode apps are watched through esbuild's import graph instead of
   * `fs.watch`. `false` disables both engines; directory/ignore/debounce
   * settings configure only fs.watch. Disabling cancels pending automatic
   * restarts and waits for watchers to stop; manual restarts still work.
   *
   * - `string`: directory to watch (relative to cwd or absolute)
   * - `IWatchConfig`: full watch configuration
   * - `false`: disable watching for this app
   *
   * If not specified, auto-detected from bootstrap/script path
   * (walks up to nearest package.json).
   */
  watch?: string | IWatchConfig | false;
  /**
   * Exact cwd-relative browser assets served directly by this application.
   * With watch:false the operator attests that no managed process loads these
   * files as launch, build or configuration inputs. No directories or globs.
   * Only a previously accepted launch can authorize a checkout-only SDK review.
   */
  staticCheckoutFiles?: string[];
}

export interface IWatchConfig {
  /** Directory to watch (relative to cwd or absolute) */
  directory: string;
  /** Additional directories to watch */
  include?: string[];
  /**
   * Path SEGMENTS to ignore, added to the defaults (node_modules, dist, .git,
   * test, __tests__ and the rest — see `IGNORE_PATTERNS` in `file-watcher.ts`).
   *
   * Whole segments, compared for equality — NOT globs. `['test']` works;
   * `['test/**']` matches nothing. This said "glob patterns" while the
   * implementation compared segments, so the one form an operator would
   * reach for first was the one that silently did nothing.
   */
  ignore?: string[];
  /** Debounce interval in ms (default: 300) */
  debounce?: number;
}

// =============================================================================
// Daemon Config — Internal omnitron daemon configuration
// NOT part of project config (omnitron.config.ts). Managed by omnitron itself.
// =============================================================================

export interface IDaemonConfig {
  /** Absolute path to operator-commissioned recovery authority policy. Enabled on a controller only. */
  ownerRecovery?: { authorityFile: string };
  /** Concurrent release builds on this controller. Further independent projects wait in submission order. */
  releaseBuildConcurrency?: number;
  /** Keep supervised applications in a resident owner while backend processes are replaced. */
  executionHost?: { enabled: boolean; directory?: string };
  /** Operator-owned HTTP readiness for immutable classic releases lacking an app declaration. Exact qualified app names only. */
  applicationReadiness?: Record<string, import('../health/contracts.js').AppReadinessConfig>;
  /** Administrator file access. Defaults to / within daemon OS permissions; explicit roots replace it. */
  files?: { enabled?: boolean; roots?: import('../shared/dto/files.js').FileRootConfig[] };
  /** Interactive SSH: admin-only, pinned host keys, server-enforced session limits. */
  terminal?: Partial<import('../shared/dto/terminal.js').TerminalPolicy>;
  /** Unix socket path for local CLI ↔ daemon RPC (high-performance, secure) */
  socketPath: string;
  /** TCP port for remote omnitron ↔ omnitron fleet RPC */
  port: number;
  /**
   * Bind address for the daemon's TCP (fleet), HTTP and WebSocket servers.
   * Default `127.0.0.1`. Set `'0.0.0.0'` — or a specific interface — to
   * accept connections from other hosts; the value is used literally.
   */
  host: string;

  /**
   * The address slaves should dial to reach this master.
   *
   * Only consulted when provisioning a slave, and only needed when `host`
   * cannot answer the question — which is whenever it is `0.0.0.0`, and
   * always when the master is behind NAT or a load balancer. Nothing else
   * can know that address: the daemon sees its own bind, not the path back
   * to it.
   */
  advertiseHost?: string;
  /** HTTP port for webapp portal ↔ daemon Netron RPC */
  httpPort: number;
  pidFile: string;
  stateFile: string;
  /** Base log directory — omnitron auto-creates per-project/per-app subdirectories */
  logDir: string;

  /** Database dump/restore policy, persisted in the daemon's config.json. */
  backups?: {
    /** Per PostgreSQL transfer, including compression and publication. Default: 30 min; maximum: 24 h. */
    databaseTimeoutMs?: number;
    /** Exact project/stack or project/stack/database targets to omit from scheduled PostgreSQL dumps on this host. */
    scheduledDatabaseExclusions?: string[];
  };

  /**
   * Daemon role in the fleet topology.
   * - `master` (default): Control plane, aggregates data from slaves, serves webapp
   * - `slave`: Autonomous node on remote/cluster, syncs to master when available
   */
  role: DaemonRole;

  /** Master daemon address (required when role = 'slave'). */
  master?: { host: string; port: number };

  /** Sync configuration for slave→master data replication. */
  sync?: ISyncConfig;

  /**
   * Optional PostgreSQL-authoritative coordination. Leadership observations do
   * not authorize external effects: recipient-side fencing is required.
   */
  cluster?: {
    enabled: boolean;
    discovery?: 'postgres' | 'redis' | 'static';
    clusterId?: string;
    /** This installation's enrolled recipient identity, independent of its address. */
    recipientId?: string;
    leaseTtlMs?: number;
    /** @deprecated Rejected when enabled; legacy peer voting was unsafe. */
    peers?: string[];
    /** @deprecated Rejected when enabled; configure leaseTtlMs instead. */
    electionTimeout?: { min: number; max: number };
    heartbeatInterval?: number;
  };

  /**
   * Encrypted secrets management — stores sensitive values
   * (API keys, DB passwords, signing keys) encrypted at rest.
   */
  secrets?: {
    provider: 'file' | 'env';
    path?: string;
    passphrase?: string;
  };

  /** Authentication for the Omnitron portal. */
  auth?: {
    jwtSecret?: string;
  };

  /** Largest accepted WebSocket message in bytes. Default: 8 MiB. */
  wsMaxPayload?: number;
  /**
   * Interface the console's nginx publishes on. Default: '127.0.0.1'.
   *
   * The daemon binds its own HTTP transport to loopback, but the console
   * container published on every interface and proxies `/netron/` straight
   * to it — so the RPC surface was reachable from the network, and the
   * `allowAnonymous` methods on it were reachable without credentials.
   *
   * Set to '0.0.0.0' only where something else authenticates the traffic.
   */
  consoleBindHost?: string;
  /** Shared network admission budget for Console HTTP and WebSocket listeners. */
  requestRateLimit?: {
    /** Default: true. */
    enabled?: boolean;
    /** Window length in ms. Default: 60_000. */
    windowMs?: number;
    /** Requests per client key per window. Default: 3_000. */
    maxRequests?: number;
    /** Requests across all clients per window. Default: 6_000. */
    globalMaxRequests?: number;
    /** Trust X-Forwarded-For / X-Real-IP for the client key. Default: false. */
    trustProxy?: boolean;
    /** Client keys exempt from limiting. */
    whitelist?: string[];
  };

  /** @deprecated Use requestRateLimit. The legacy setting now covers both transports. */
  httpRateLimit?: IDaemonConfig['requestRateLimit'];

  /** Health monitor worker configuration */
  healthMonitor?: {
    /** Check interval in ms (default: 30_000) */
    intervalMs?: number;
    /** Max concurrent node checks (default: 20) */
    concurrency?: number;
    /** Default offline timeout in ms (default: 90_000) */
    offlineTimeoutMs?: number;
    /** Whether to enable ICMP ping (default: true) */
    pingEnabled?: boolean;
    /** Ping timeout ms (default: 5_000) */
    pingTimeout?: number;
    /** SSH timeout ms (default: 10_000) */
    sshTimeout?: number;
    /** Omnitron check timeout ms (default: 15_000) */
    omnitronCheckTimeout?: number;
    /** Check history retention in days (default: 90) */
    retentionDays?: number;
    /** Uptime bar bucket interval in ms (default: 86_400_000 = 24h) */
    uptimeIntervalMs?: number;
    /**
     * How long the worker gets to boot before the daemon gives up, ms
     * (default: 120_000).
     *
     * The unit of work is a whole Titan application: a DI container, a module
     * graph and a PG pool. Managed applications are given two to five minutes
     * for the same thing; this was 30 seconds, and on a loaded host it expired
     * on every attempt — so the fleet ran on the daemon's fallback checks
     * indefinitely while the worker was restarted and killed, over and over.
     */
    startupTimeoutMs?: number;
  };
}

// =============================================================================
// Ecosystem Config — Project configuration (omnitron.config.ts)
// =============================================================================

/** A platform's receiver of omnitron's critical alerts — see `IEcosystemConfig.monitoring.alertSink`. */
export interface IAlertSink {
  /** The app, by its name within a stack: `main` for `sample/dev/main`. */
  app: string;
  service: string;
  method: string;
  /**
   * How the alert names where it came from — `<project>/<stack>`. Absent, the
   * daemon says the stack it runs the sink in. A node runs its apps in a stack
   * of its own (`deployed`), so its deployment writes the master's name for
   * it: the bell says `sample/test`, not `sample/deployed`.
   */
  host?: string;
}

export interface IEcosystemConfig {
  /** Project display name (shown in webapp, CLI) */
  project?: string;

  apps: IEcosystemAppEntry[];

  /**
   * Stack definitions — deployment targets that run simultaneously.
   * Each stack specifies WHERE apps run and HOW infrastructure is configured.
   */
  stacks?: Record<StackName, IStackConfig>;

  /**
   * Infrastructure services managed by Omnitron via Docker.
   * Replaces docker-compose.yml + .env files — everything declared here.
   * Omnitron provisions, monitors, and self-heals these services.
   */
  infrastructure?: import('../infrastructure/types.js').InfrastructureConfig;

  /**
   * API Gateway configuration (OpenResty + Lua).
   * Omnitron provisions a gateway container per stack, mounting configs from configDir.
   * Gateway handles: reverse proxy, maintenance mode (Redis), rate limiting, future PoW captcha.
   */
  gateway?: {
    port?: number;       // Default: 8080
    configDir?: string;  // Path to nginx configs (default: 'infra/nginx')
    image?: string;      // Default: 'openresty/openresty:alpine'
  };

  supervision: {
    strategy: 'one_for_one' | 'one_for_all' | 'rest_for_one';
    maxRestarts: number;
    window: number;
    backoff: IBackoffOptions;
  };

  monitoring: {
    healthCheck: { interval: number; timeout: number };
    metrics: {
      interval: number;
      /** @deprecated Legacy in-memory setting; persistent history uses historyMaxAge. */
      retention: number;
      /** Persistent metric history duration. Default: '7d'. Validated by Titan Metrics. */
      historyMaxAge?: string;
    };
    /**
     * Where this project's platform takes omnitron's critical alerts: a
     * service method in one of its apps, which each daemon calls — through
     * the same path as `omnitron exec`, its own socket into the app's
     * process — on the stacks of this project it runs, and repeats until the
     * call lands. Only an app in bootstrap mode: the HTTP branch of `exec`
     * is never used for this.
     *
     *   alertSink: { app: 'main', service: 'OpsAlerts', method: 'raise' }
     */
    alertSink?: IAlertSink;
  };

  logging: {
    level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
    /** Rotated log FILES on disk. Says nothing about the database table. */
    maxSize: string;
    /** Rotated log FILES on disk. Says nothing about the database table. */
    maxFiles: number;
    compress: boolean;
    /**
     * Days of log history kept in the `logs` table. 0 disables pruning.
     *
     * Distinct from `maxSize`/`maxFiles`, which govern the rotated files and
     * read like retention without being it. The table had none: 22.5 million
     * rows and 13 GB on the development host, growing at whatever rate the
     * platform logs, on a machine that has already lost its database and its
     * containers to a full disk once.
     */
    databaseRetentionDays: number;
  };
}

// ============================================================================
// Runtime DTOs
// ============================================================================

export type AppStatus = 'stopped' | 'starting' | 'online' | 'stopping' | 'errored' | 'crashed';

/** Evidence captured by the process owner, never inferred from deployment history. */
export type RuntimeReleaseEvidence = {
  state: 'confirmed';
  releaseId: string;
  manifestSha256: string;
  artifactSha256: string;
  /** Selected consumer release, verified in the same receipt; producer fields above remain unchanged. */
  consumer?: { releaseId: string; manifestSha256: string; app: string };
  /** Installed application and dependency content. Older owner observations do not provide this digest. */
  treeSha256?: string;
  observedAt: string;
  launchId: string;
  /** Verifies the installed tree at launch, not continuous in-memory integrity. */
  basis: 'verified-launch';
} | { state: 'unreported' | 'modified'; reason: string; releaseId?: string };

export interface ProcessInfoDto {
  /** Last source observation for this development process and generation. */
  watch?: import('../shared/dto/services.js').SourceWatchReading;
  /** Public ownership on a workspace-aware controller read. Null identifies an unassigned process. */
  workspace?: import('../shared/dto/project.js').RuntimeStackScope | null;
  release?: RuntimeReleaseEvidence;
  /** Owner's application launch generation; absent on older owners. Not an OS PID. */
  generation?: string;
  /** App name (e.g., 'main', 'storage') */
  name: string;
  /** Main PID, or null when stopped or no single process represents the application. */
  pid: number | null;
  status: AppStatus;
  cpu: number;
  memory: number;
  uptime: number;
  restarts: number;
  instances: number;
  port: number | null;
  mode: 'classic' | 'bootstrap';
  /** If true, daemon shuts down when this app crashes */
  critical: boolean;
  /** Sub-processes within this app (from process topology) */
  processes?: SubProcessInfoDto[];
}

export interface SubProcessInfoDto {
  /** Process name within the app (e.g., 'http', 'aggregator') */
  name: string;
  type: 'server' | 'worker' | 'scheduler' | 'custom';
  pid: number | null;
  status: AppStatus;
  cpu: number;
  memory: number;
  /** Uptime of the process whose pid this row prints — not the app's. */
  uptime: number;
  /**
   * Restarts of this child, or `null` when nothing counts them.
   *
   * The supervisor maintains a count per child name. A pool is not a
   * supervisor child, so for a pool row the honest answer is "unknown" —
   * reporting `0` would leave "never restarted" indistinguishable from "not
   * tracked", which is the shape of defect this field used to have for every
   * child: it was the literal `0`.
   */
  restarts: number | null;
  /**
   * Live worker count. 1 for a supervisor-managed child; the pool's actual
   * size for an entry declaring `instances > 1`.
   */
  instances: number;
  /**
   * What the topology asked for. Reported alongside `instances` so a pool
   * that has drifted from its declaration is visible without going and
   * reading the bootstrap file — a pool grown past its configuration still
   * reports itself as healthy, since it does have workers.
   */
  declaredInstances: number;
}

export interface DaemonStatusDto {
  execution?: import('../shared/dto/backend.js').BackendRuntimeStatus;
  version: string;
  /**
   * What this daemon's `dist` was compiled from (`dist/BUILD.json`); `null`
   * when it runs from source or from a build nobody stamped. Absent from
   * daemons on older builds. `version` is the package's and names no commit.
   */
  build?: import('../shared/build-stamp.js').BuildStamp | null;
  pid: number;
  uptime: number;
  apps: ProcessInfoDto[];
  totalCpu: number;
  /** Apps and daemon together — `appsMemory + daemonMemory`. */
  totalMemory: number;
  /** The daemon process's own RSS, bytes. Absent from daemons on older builds. */
  daemonMemory?: number;
  /** Every managed app's memory, summed, bytes. Absent from daemons on older builds. */
  appsMemory?: number;
}

export interface AggregatedMetricsDto {
  timestamp: number;
  apps: Record<
    string,
    {
      cpu: number;
      memory: number;
      /**
       * Whether the app's processes reported what their transports answered.
       * `not-reported` — no server process, or a runtime that does not say —
       * is not zero traffic, and the fields below are then absent.
       */
      traffic: 'measured' | 'not-reported';
      /** Requests answered since the process started, monitor probes excluded. */
      requests?: number;
      /** Of those, 5xx. */
      errors?: number;
      /** Of those, 4xx — the caller's. */
      clientErrors?: number;
      /** `/health` and `/metrics` polls. */
      probes?: number;
      /**
       * Of `requests`, those to a method that holds its caller (a long poll):
       * their duration is a wait, and is not in `latency`. Absent when the
       * app's runtime does not count them.
       */
      held?: number;
      /** Over the last `windowMs`, held requests excluded; `null` when nothing finished in it. */
      latency?: { p50: number; p95: number; p99: number; mean: number; max: number; count: number; windowMs: number } | null;
    }
  >;
  totals: {
    cpu: number;
    memory: number;
  };
}

export interface AggregatedHealthDto {
  timestamp: number;
  /** The worst of the daemon's own verdict and every app's. */
  overall: 'healthy' | 'degraded' | 'unhealthy';
  /**
   * The daemon's own indicators — memory, docker, apps, event-loop stalls.
   *
   * These were returned AS `apps`, one «app» per indicator, and the apps
   * themselves were never asked: `omnitron health` printed «Apps: 5 healthy»
   * beside six apps, and `omnitron health main` printed the daemon's memory.
   * Absent when the question named one app.
   */
  daemon?: {
    status: 'healthy' | 'degraded' | 'unhealthy';
    indicators: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; message?: string }>;
    diagnostics?: Array<{ event: DiagnosticEvent; occurrences: number }>;
  };
  /** Each managed app, as the app itself answered — every child process, not the first. */
  apps: Record<
    string,
    {
      /** Owner launch generation captured before probing. Older owners omit it. */
      generation?: string;
      /** Timestamp of the owner's reading, which can predate a cached reply. */
      observedAt?: number;
      /** Distinct owner probe times survive cached remote reads. */
      failedProbes?: import('../shared/dto/project.js').FailedReadinessProbe[];
      status: 'healthy' | 'degraded' | 'unhealthy';
      checks: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; message?: string }>;
    }
  >;
}

export interface LogEntryDto {
  timestamp: number;
  app: string;
  level: string;
  message: string;
  data?: Record<string, unknown>;
}

/**
 * Crash diagnostic context attached to `AppDiagnosticsDto` when
 * the app died. Mirrors `LastExitInfo` on the orchestrator side
 * — exposed verbatim so the CLI (and future Console UI) can
 * render it without re-modelling the shape.
 */
export interface LastExitDto {
  /** ISO timestamp of the exit. */
  atIso: string;
  /** Exit code (null when killed by a signal). */
  code: number | null;
  /** POSIX signal name when killed by signal (e.g. 'SIGKILL'). */
  signal: string | null;
  /** True for deliberate terminate() calls, false for crashes. */
  expected: boolean;
  /**
   * Last N stderr lines captured before exit — the single most
   * useful diagnostic when an app dies mid-bootstrap.
   */
  stderrTail: string[];
  /** Supervisor-provided summary (typically the underlying Error). */
  message?: string;
}

/**
 * Per-child diagnostic surface — T#66. A bootstrap-mode app can
 * spawn multiple children (http, workers, schedulers); operators
 * need to see each child's identity, OS pid, uptime, listen port,
 * and the service it exposes. Pre-T#66 `services: string[]`
 * collapsed all children to a single "name@version" string,
 * indistinguishable when several children expose `BootstrapApp`
 * (the default Titan Application service name). The flat list
 * also hid which child crashed inside a multi-child app.
 */
export interface ChildDiagnosticsDto {
  /** Supervisor name (e.g. "http", "captcha-generator"). */
  name: string;
  /** OS process id (or null if the child hasn't started / has exited). */
  pid: number | null;
  /** Service the child exposes via Netron, e.g. "BootstrapApp". */
  serviceName?: string;
  /** Semantic version reported by the service. */
  serviceVersion?: string;
  /** Seconds since the child's last successful start. */
  uptimeSeconds?: number;
  /** Titan-PM internal processId — useful for cross-referencing daemon logs. */
  processId?: string;
  /** Resident memory in bytes, from the sample the app's total is summed from; absent when not sampled. */
  rss?: number;
}

/**
 * A topology entry that runs as a pool (`instances > 1`), and its workers.
 *
 * Pool workers are not supervisor children, so `children` never had them:
 * `omnitron inspect storage` listed the http process and neither of the two
 * transform workers.
 */
export interface PoolDiagnosticsDto {
  /** Topology entry name, e.g. "transform". */
  name: string;
  /** Workers the topology declares. */
  declaredInstances: number;
  /** Resident memory of all the pool's workers together, bytes; absent when not sampled. */
  rss?: number;
  workers: Array<{ pid: number | null; processId: string; uptimeSeconds?: number }>;
}

/**
 * Where to find on-disk diagnostics for this app. Surfaced by
 * `omnitron inspect` so an operator landing on a hot incident
 * doesn't need to grep the source tree to learn the log layout.
 * Project-mode apps live at
 * `~/.omnitron/projects/{project}/{stack}/logs/{app}/`; standalone
 * apps live at `~/.omnitron/logs/{app}/`. The exact paths are
 * resolved by `LogManager.getLogFilePath`.
 */
export interface LogPathsDto {
  /** Absolute path to app.log (stdout + non-error stderr lines). */
  app: string;
  /** Absolute path to error.log (level≥50 lines). */
  error: string;
}

export interface AppDiagnosticsDto {
  name: string;
  pid: number | null;
  status: AppStatus;
  memory: {
    heapUsed: number;
    heapTotal: number;
    external: number;
    arrayBuffers: number;
    /** The app's: every process it runs, children and pool workers, as `list` sums it. */
    rss: number;
  };
  uptime: number;
  restarts: number;
  /**
   * @deprecated T#66 — use `children[].serviceName` for the
   *   per-child breakdown. This flat list is kept for backwards
   *   compatibility with older webapp builds; new consumers
   *   should read `children`.
   */
  services: string[];
  /**
   * Per-child diagnostic surface (T#66). Empty for non-bootstrap
   * apps; populated for bootstrap-mode apps with one entry per
   * supervisor child.
   */
  children: ChildDiagnosticsDto[];
  /** The app's worker pools; absent from daemons that predate the field. */
  pools?: PoolDiagnosticsDto[];
  /**
   * Absolute log paths (T#66). Surfaces the on-disk diagnostic
   * layout so operators don't need to memorise the project-mode
   * vs standalone path conventions.
   */
  logPaths: LogPathsDto;
  config: Record<string, unknown>;
  /**
   * Populated when the app's last lifecycle event was a death
   * (status='errored' or 'crashed'). Cleared the moment a fresh
   * start brings the app back online — see
   * `AppHandle.clearLastExit`.
   */
  lastExit?: LastExitDto;
}
