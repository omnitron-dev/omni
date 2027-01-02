/**
 * Bootstrap Process — @Process-compatible class for PM worker-runtime
 *
 * Wraps a full Titan Application bootstrap inside a PM-managed process.
 * Worker-runtime creates an instance, calls init(bootstrapPath, portOffset),
 * and this class internally creates and starts the Titan Application.
 *
 * Two Netron instances coexist:
 *   1. PM worker-runtime's Netron — management plane (health, metrics, shutdown)
 *   2. Application's own Netron — data plane (HTTP API serving)
 *
 * Topology: Children connect to the application's private Netron Unix socket and use
 * queryInterface() to get transparent proxies to sibling services.
 */

import 'reflect-metadata';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Application, ApplicationState } from '@omnitron-dev/titan';
import type { PreparedWork } from '@omnitron-dev/titan/lifecycle';
import { createToken } from '@omnitron-dev/titan/nexus';
import { Errors } from '@omnitron-dev/titan/errors';
import { TransportRequestLimiter } from '@omnitron-dev/titan/netron';
import { HttpTransport, type HttpTrafficSnapshot } from '@omnitron-dev/titan/netron/transport/http';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { bootstrapDefinitionSource, loadBootstrapConfig } from './bootstrap-loader.js';
import { storageAttachment } from './storage-attachment.js';
import { listenerPorts, standbyTopology, type StandbyPermit } from './standby-topology.js';
import { activationVerifier, StandbyActivation } from './standby-activation.js';
import { openRequestOnly, type RequestOnlyRuntime } from './request-only.js';
import { compileCustomRoutes } from './http-routes.js';
import type { AppHealthAnswer, IAppDefinition, IProcessEntry } from '../config/types.js';
import type { IProcessTraffic } from '@omnitron-dev/titan-pm';
import { pathToFileURL } from 'node:url';
import { RUNTIME_CONTEXT, verifyInstalledRuntime, importRuntimeModule, type InstalledRuntimeContext } from '../runtime/context.js';
import { RollbackFacts, type RollbackProbe } from '../runtime/rollback.js';
import { internalGroupObserver } from '../runtime/internal-group-observer.js';
import { queryTopologyService } from './topology-query.js';

/**
 * Convert an absolute filesystem path to a file:// URL string suitable as
 * the anchor argument for `createRequire(...)`. Trailing slash on `p` is
 * preserved so directory-anchored resolution behaves like `cd <p> && require`.
 */
function pathToFileUrl(p: string): string {
  return pathToFileURL(p).href;
}

// Inline PM decorator metadata — avoids importing the full PM module which
// deadlocks when loaded from source (.ts) alongside the dist-loaded worker-runtime.
const PROCESS_METADATA_KEY = Symbol.for('process:metadata');
// These decorators are declared locally rather than imported from
// `@omnitron-dev/titan-pm` on purpose: this file is a worker ENTRY POINT, and
// pulling the package in would load it into every child process. They
// interoperate through `Symbol.for`, which is realm-wide, so the metadata they
// write is the same metadata `titan-pm`'s `worker-runtime` scans for.
//
// That agreement is the whole contract, and it is not enforced by the type
// system — `a-local-decorator-still-agrees-with-the-runtime.test.ts` pins it.
// Note the direction of the last divergence: titan-pm's exported `@OnShutdown`
// wrote a prototype key nothing reads, and THESE copies were the correct ones.
const PROCESS_METHOD_METADATA_KEY = Symbol.for('process:method:metadata');

function Process(options: { name?: string; allMethodsPublic?: boolean } = {}): ClassDecorator {
  return (target: any) => {
    const metadata = { ...options, target, isProcess: true, methods: new Map() };
    Reflect.defineMetadata(PROCESS_METADATA_KEY, metadata, target);
    const prototype = target.prototype;
    for (const prop of Object.getOwnPropertyNames(prototype)) {
      if (prop === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(prototype, prop);
      if (!desc || typeof desc.value !== 'function') continue;
      let m = Reflect.getMetadata(PROCESS_METHOD_METADATA_KEY, prototype, prop);
      if (options.allMethodsPublic && !m) {
        m = { public: true };
        Reflect.defineMetadata(PROCESS_METHOD_METADATA_KEY, m, prototype, prop);
      }
      if (m) {
        if (options.allMethodsPublic) m.public = true;
        metadata.methods.set(prop, m);
      }
    }
    return target;
  };
}

function HealthCheck(): MethodDecorator {
  return (target: any, propertyKey: string | symbol, _descriptor: PropertyDescriptor) => {
    const m = Reflect.getMetadata(PROCESS_METHOD_METADATA_KEY, target, propertyKey) || {};
    m.healthCheck = true;
    m.public = true;
    Reflect.defineMetadata(PROCESS_METHOD_METADATA_KEY, m, target, propertyKey);
  };
}

function OnShutdown(): MethodDecorator {
  return (target: any, propertyKey: string | symbol, _descriptor: PropertyDescriptor) => {
    const m = Reflect.getMetadata(PROCESS_METHOD_METADATA_KEY, target, propertyKey) || {};
    m.onShutdown = true;
    m.public = true;
    Reflect.defineMetadata(PROCESS_METHOD_METADATA_KEY, m, target, propertyKey);
  };
}

// Topology DI token prefix — apps use createToken('topology:{processName}')
const TOPOLOGY_TOKEN_PREFIX = 'topology:';

/**
 * Deadline for a topology RPC.
 *
 * A topology call is a worker-pool JOB — aggregate five minutes of candles,
 * transform an upload — not a wire request, and netron's 5 s default is a
 * deadline for the latter. `connect()` reads `requestTimeout` back out of the
 * transport registry, and this path registered the unix transport without
 * options, so every topology call inherited the 5 s.
 *
 * Measured on the stand over two days: 97 `OHLCV … aggregation failed` lines,
 * 70 of them `RPC request timed out after 5000ms` — and scattered THROUGH
 * healthy runs, minutes after `topology proxy became available`, between ticks
 * that succeeded. Not a dead peer: a job that occasionally takes longer than
 * five seconds. The timeout abandons the caller's wait without stopping the
 * work, so the aggregation ran on and the operator got an error for it.
 *
 * 60 s is what `DaemonClient` already uses over this same socket, and it is
 * still well inside the 5-minute aggregation interval, so a genuine hang
 * surfaces within one tick rather than being hidden.
 *
 * MEASURED AFTER, because "it is fixed" is a different claim from "it is
 * better": 2.39 failures/hour before, 0.55 after — a 4.3x reduction, not an
 * elimination. The survivors still say `after 5000ms`, which means their
 * `RemotePeer` was built with `requestTimeout` undefined, so some path reaches
 * the daemon without the options set two lines below. The obvious candidates
 * are ruled out by reading: `getTransportForAddress` resolves `unix://` to the
 * transport named `unix`, `getOptions` is keyed by that same name, the
 * reconnect path uses this same Netron, and the pool leg is 120 s. Finding the
 * rest needs instrumentation on a live process, not more reading.
 */
const TOPOLOGY_REQUEST_TIMEOUT = 60_000;

/**
 * Announce which stage of start-up we reached.
 *
 * Start-up runs config load → module import → `Application.create` →
 * hooks → transports → `start()`, and until now it reported nothing until it
 * was finished. When an app hung — `acme/dev/main` did, repeatedly — the only
 * artefact was `Worker startup timed out after 30000ms` with
 * `stderrBytes: 0`: the supervisor knew the child never answered and nothing
 * knew how far it had got.
 *
 * Each stage is written to stderr as a single line. stderr specifically,
 * because the spawner already captures the last 64 KiB of it into the crash
 * record — so a timeout now carries a trail ending at the stage that hung,
 * with no new plumbing between the child and the daemon.
 *
 * The prefix is machine-greppable on purpose; `omnitron doctor` reads the
 * last one to name the stalled stage.
 */
function reportStage(stage: string, detail?: string): void {
  const suffix = detail ? ` ${detail}` : '';
  process.stderr.write(`[omnitron:boot] ${stage}${suffix}\n`);
}

/**
 * A topology proxy for a service that was not there yet.
 *
 * When the first `queryInterface` fails, this process used to register a
 * proxy that THROWS on every call for the life of the process — so a service
 * that appeared a second later was never seen. For a pool that is rare: pools
 * register in step 1, before any consumer starts. For a sibling child it is
 * the normal case, because provider and consumer are children of one
 * supervisor and the provider can only be asked for its services after they
 * have all started.
 *
 * Measured on quotes: `CollectorWorker` registered on the daemon 7
 * seconds after the server process asked for it, and the server's health
 * check answered
 *
 *     Topology service 'CollectorWorker' unavailable: Service 'CollectorWorker' not found
 *
 * to every call for the rest of that process's life — while the same service,
 * queried from a fresh client, answered `6 exchanges, 6 connected`.
 *
 * So: ask again on use. Once the query succeeds, hand over to the
 * reconnecting proxy, which is what keeps it alive afterwards. A call made
 * while it is still absent raises the same sentence as before, naming the
 * service and the reason it could not be had THIS time — not the one from
 * start-up.
 *
 * @internal exported for tests
 */
export function createDeferredTopologyProxy(
  netron: { connect(url: string): Promise<{ queryInterface(name: string): Promise<unknown> }> },
  serviceName: string,
  topologySocketUrl: string,
): unknown {
  let live: Record<string, unknown> | null = null;
  let resolving: Promise<void> | null = null;

  const resolve = async (): Promise<void> => {
    resolving ??= (async () => {
      try {
        const peer = await netron.connect(topologySocketUrl);
        const handle = await peer.queryInterface(serviceName);
        live = createReconnectingTopologyProxy(
          netron,
          serviceName,
          topologySocketUrl,
          handle,
        ) as Record<string, unknown>;
      } finally {
        resolving = null;
      }
    })();
    return resolving;
  };

  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        return async (...args: unknown[]) => {
          if (!live) {
            try {
              await resolve();
            } catch (err) {
              throw new Error(
                `Topology service '${serviceName}' unavailable: ${(err as Error).message}`,
                { cause: err },
              );
            }
          }
          return (live![prop as string] as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    },
  );
}

/**
 * A topology proxy that survives losing its connection.
 *
 * The interface `queryInterface` returns is bound to one socket. When that
 * socket goes — a daemon restart, a transport hiccup, anything — every later
 * call rejects with "Socket closed during RPC", forever, because nothing
 * reconnects and the consumer is holding the same dead object. Consumers
 * resolve this token once at construction, so the feature stays broken until
 * the process is restarted.
 *
 * Observed exactly that way: pricing's OHLCV aggregation failed on every
 * five-minute tick with that message while the service on the daemon was
 * healthy and answering a freshly connected client immediately, and the app
 * process held zero open connections to the daemon socket.
 *
 * So: on a call that fails because the connection is gone, reconnect, ask for
 * the interface again, and retry once. One reconnect at a time, and a failure
 * to reconnect surfaces the ORIGINAL error rather than a second one about the
 * reconnect — the caller asked about their call.
 *
 * @internal exported for tests
 */
export function createReconnectingTopologyProxy(
  netron: { connect(url: string): Promise<{ queryInterface(name: string): Promise<unknown> }> },
  serviceName: string,
  topologySocketUrl: string,
  initial: unknown
): unknown {
  let current = initial as Record<string, unknown>;
  let reconnecting: Promise<void> | null = null;

  /**
   * Errors that mean "this handle is no longer the service", i.e. re-query and
   * try once more.
   *
   * The socket patterns are the obvious half. The other half is `Unknown
   * member: 'x' is not defined in the service interface`, which is what a
   * reconnect leaves behind when it lands while the worker's service is not
   * yet registered on the daemon: `queryInterface` returns a definition
   * without the methods, `current` is replaced by it, and every later call
   * fails on a NAME rather than on a socket. That error matched nothing here,
   * so the proxy stayed wrong until the app restarted — two of them on the
   * stand, and no path back.
   *
   * Retrying a genuinely absent method costs one re-query and then raises the
   * same error, so widening this cannot turn a real mistake into silence.
   */
  const needsFreshHandle = (error: unknown): boolean => {
    const message = String((error as { message?: unknown })?.message ?? '');
    return (
      /socket closed|connection closed|transport lost|not connected|socket is not open/i.test(message) ||
      /unknown member|not defined in the service interface/i.test(message)
    );
  };

  const reconnect = async (): Promise<void> => {
    reconnecting ??= (async () => {
      try {
        const peer = await netron.connect(topologySocketUrl);
        current = (await peer.queryInterface(serviceName)) as Record<string, unknown>;
      } finally {
        reconnecting = null;
      }
    })();
    return reconnecting;
  };

  const invoke = (prop: string, args: unknown[]): Promise<unknown> =>
    (current[prop] as (...a: unknown[]) => Promise<unknown>)(...args);

  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        return async (...args: unknown[]) => {
          try {
            return await invoke(prop as string, args);
          } catch (error) {
            if (!needsFreshHandle(error)) throw error;
            try {
              await reconnect();
            } catch {
              throw error;
            }
            return await invoke(prop as string, args);
          }
        };
      },
    }
  );
}

@Process({ name: 'BootstrapApp', allMethodsPublic: true })
class BootstrapProcess {
  private definition: IAppDefinition | null = null;
  private entry: IProcessEntry | null = null;
  private app: Application | null = null;
  private port: number | null = null;
  #requestLimiter?: TransportRequestLimiter;
  #standby?: StandbyActivation;
  #prepared?: { work: PreparedWork; verify: (capability: unknown) => void };
  #rollback?: RollbackFacts;
  readonly #lifetime = new AbortController();
  #initialized = false;
  #closing?: Promise<void>;

  /**
   * Initialize the bootstrap process by loading config and starting the Application.
   *
   * Called by worker-runtime: processInstance.init(config.dependencies)
   *
   * @param deps - Structured dependencies from orchestrator
   */
  async init(deps: {
    bootstrapPath: string;
    processName?: string;
    __preparedProof?: string;
    __requireHealth?: boolean;
    portOffset?: number;
    __standby?: {
      source?: string;
      replaces?: string;
      processes: StandbyPermit['processes'];
      ports: number[];
      capabilitySha256?: string;
    };
    bundledModulePath?: string;
    __daemonSocketUrl?: string;
    __topologyConnects?: string[];
  }): Promise<void> {
    if (this.#initialized || this.#closing) throw Error('Bootstrap process cannot be initialized twice');
    this.#initialized = true;
    const {
      bootstrapPath,
      processName: resolvedProcessName,
      portOffset: resolvedPortOffset,
      bundledModulePath,
    } = deps;

    // Prefer bundled module path (esbuild pre-built) over tsx runtime
    const hasTsx = !bundledModulePath && (process.execArgv ?? []).some((a) => a.includes('tsx'));
    const bootstrapUrl = pathToFileURL(bootstrapPath);
    const installedContext = await verifyInstalledRuntime(bootstrapUrl);
    const attachment = storageAttachment(this);
    if (attachment) {
      if (deps.__standby !== undefined || deps.__preparedProof !== undefined ||
          resolvedPortOffset !== undefined || bundledModulePath !== undefined ||
          bootstrapDefinitionSource(bootstrapPath) !== bootstrapPath)
        throw Error('Storage attachment requires the original active entry');
      await attachment.verify(installedContext);
    }
    if (deps.__standby && (installedContext.state !== 'verified' || !resolvedProcessName || bundledModulePath !== undefined))
      throw Error('Standby requires an installed bootstrap and declared process');
    reportStage('config:loading', bootstrapPath);
    this.definition = await loadBootstrapConfig(bootstrapPath, { devMode: hasTsx || !!bundledModulePath });
    reportStage('config:loaded', this.definition.name);
    if (attachment && ('requestOnly' in this.definition || installedContext.state !== 'verified' ||
        attachment.definitionName !== this.definition.name || !resolvedProcessName ||
        this.definition.processes.filter(p => p.name === resolvedProcessName).length !== 1))
      throw Error('Storage application or process changed');

    if ('requestOnly' in this.definition) {
      if (deps.__standby !== undefined || deps.__preparedProof !== undefined || resolvedPortOffset !== undefined || bundledModulePath !== undefined)
        throw Error('Request-only bootstrap must own its entire installed listener declaration');
      const passive = openRequestOnly(this.definition, installedContext, resolvedProcessName);
      this.definition = passive.definition;
      this.entry = passive.entry;
      try {
        await this.#startApplication({ bootstrapPath, bundledModulePath, resolvedPortOffset, standby: true,
          topologySocketUrl: deps.__daemonSocketUrl, topologyAccess: deps.__topologyConnects, passive }, installedContext);
        passive.ready();
      } catch (error) {
        await this.shutdown().catch(() => undefined);
        throw error;
      }
      reportStage('ready');
      return;
    }

    if (deps.__standby) {
      if (resolvedPortOffset === undefined) throw Error('Missing standby listener offset');
      const { source, replaces, processes, ports } = deps.__standby;
      const shifted = standbyTopology(this.definition.processes, {
        portOffset: resolvedPortOffset, processes,
        ...(source !== undefined && { source }),
        ...(replaces !== undefined && { replaces }),
      });
      if (!isDeepStrictEqual(listenerPorts(shifted), ports))
        throw Error('Standby runtime or listener declaration changed');
    }

    // Find this process's entry in the topology.
    if (resolvedProcessName) {
      this.entry = this.definition.processes.find((p) => p.name === resolvedProcessName) ?? null;
      if (!this.entry) {
        throw new Error(
          `Process '${resolvedProcessName}' not found in bootstrap topology: ${bootstrapPath}`
        );
      }
    } else {
      this.entry = this.definition.processes[0] ?? null;
      if (!this.entry) {
        throw new Error(`No processes defined in bootstrap: ${bootstrapPath}`);
      }
    }

    const prepare = this.entry.hooks?.prepare;
    const deferred = this.entry.activation === 'after-ready';
    if (attachment && (deferred || (this.entry.instances ?? 1) !== 1 ||
        typeof (this.entry.hooks ?? this.definition.hooks)?.afterCreate !== 'function'))
      throw Error('Storage attachment requires one active process with an afterCreate hook');
    if (deferred !== (deps.__preparedProof !== undefined) || deferred !== (typeof prepare === 'function') ||
        (deferred && (deps.__standby || this.entry.hooks?.afterStart || (this.entry.instances ?? 1) !== 1)))
      throw Error('After-ready activation requires a matching owner, prepare hook and no eager afterStart');
    if (deps.__requireHealth && typeof (this.entry.hooks ?? this.definition.hooks)?.onHealthCheck !== 'function')
      throw Error('After-ready activation requires listener health or declared readiness probes');
    const verify = deferred ? activationVerifier(deps.__preparedProof) : undefined;

    // Retain only launch options. The owner capability never goes into
    // application DI, startup stage details or a second bootstrap call.
    const options = { bootstrapPath, bundledModulePath, resolvedPortOffset, standby: Boolean(deps.__standby),
      topologySocketUrl: deps.__daemonSocketUrl, topologyAccess: deps.__topologyConnects };
    const review = deps.__standby?.processes.find(p => p.name === resolvedProcessName);
    if (review?.sideEffects === 'deferred' && installedContext.state === 'verified') {
      const gate = new StandbyActivation(deps.__standby?.capabilitySha256, review.tasks);
      this.#standby = gate;
      if (!listenerPorts([this.entry]).length && !this.entry.topology?.expose) {
        // Do not even import a worker's application module while the
        // predecessor can still consume jobs. Reopen its installed proof
        // at activation because the worker may have waited for some time.
        gate.ready(async () => {
          const current = await verifyInstalledRuntime(bootstrapUrl);
          if (current.state !== 'verified' || !isDeepStrictEqual(installedContext, { ...current, observedAt: installedContext.observedAt }))
            throw Error('Standby installed runtime changed before activation');
          await this.#startApplication(options, current);
        });
      } else {
        try {
          await this.#startApplication(options, installedContext);
          gate.ready();
        } catch (error) {
          await this.shutdown().catch(() => undefined);
          throw error;
        }
      }
      reportStage('standby:ready');
      return;
    }
    if (deps.__standby && (review?.sideEffects !== 'none' || deps.__standby.capabilitySha256 !== undefined))
      throw Error('Unexpected standby capability or process');
    // PM registers @OnShutdown only after init resolves. In particular, an
    // afterStart failure still leaves a running application owned by us.
    try {
      await this.#startApplication(options, installedContext);
      if (verify && prepare) {
        const { PreparedWork } = await import('@omnitron-dev/titan/lifecycle');
        const work = await PreparedWork.prepare(signal => prepare(this.app, signal));
        if (this.#closing) {
          await work.drain();
          throw Error('Process closed during preparation');
        }
        this.#prepared = { work, verify };
      }
    } catch (error) {
      if (this.app) await this.shutdown().catch(() => undefined);
      throw error;
    }
    reportStage('ready');
  }

  async __preparedWork(phase: 'claim' | 'activate', capability: unknown) {
    if (this.#closing || !this.#prepared || !this.entry || (phase !== 'claim' && phase !== 'activate'))
      throw Error('No prepared work in this process');
    this.#prepared.verify(capability);
    await this.#prepared.work[phase]();
    if (this.#closing) throw Error('Process is closing');
    return { phase, process: this.entry.name };
  }

  async __activateStandby(capability: unknown): Promise<{ state: 'active'; process: string }> {
    if (this.#closing || !this.#standby || !this.entry) throw Error('No deferred standby in this process');
    await this.#standby.activate(capability);
    if (this.#closing || !this.#standby.context.active) throw Error('Standby process is closing');
    return { state: 'active', process: this.entry.name };
  }

  async #startApplication(options: {
    bootstrapPath: string;
    bundledModulePath: string | undefined;
    resolvedPortOffset: number | undefined;
    topologySocketUrl: string | undefined;
    topologyAccess: string[] | undefined;
    standby: boolean;
    passive?: RequestOnlyRuntime;
  }, installedContext: InstalledRuntimeContext): Promise<void> {
    if (!this.entry || !this.definition || this.#closing) throw Error('Bootstrap process is not available');
    const { bootstrapPath, bundledModulePath, resolvedPortOffset, topologySocketUrl, topologyAccess, standby } = options;
    const bootstrapUrl = pathToFileURL(bootstrapPath);
    // Resolve hooks: process-level overrides app-level
    const hooks = this.entry.hooks ?? this.definition.hooks;

    // beforeCreate hook
    if (hooks?.beforeCreate) {
      reportStage('hook:beforeCreate');
      await hooks.beforeCreate();
    }

    const modulePath = bundledModulePath ?? path.resolve(path.dirname(bootstrapPath), this.entry.module);
    reportStage('module:importing', modulePath);
    const { moduleFile, runtimeContext: identity } = await importRuntimeModule(
      installedContext, bootstrapUrl, pathToFileURL(modulePath), bundledModulePath ? this.entry.name : undefined
    );
    // Routing applies to every process, including read-only providers and
    // workers imported at activation. Keep both local fields out of receipts.
    const rollback = identity.state === 'verified' && identity.entry.mode === 'bootstrap'
      ? new RollbackFacts(identity.consumer.app, identity.consumer.manifestSha256) : undefined;
    const runtimeContext: InstalledRuntimeContext = (standby || rollback) && identity.state === 'verified'
      ? Object.freeze(Object.defineProperties({ ...identity }, {
        // The owner has already seen the shifted ports in a request-only
        // definition. Only internal clients still need its offset.
        ...(standby && { portOffset: { value: options.passive?.offset ?? resolvedPortOffset } }),
        ...(rollback && {
          rollback: { value: rollback.context },
          observeInternalGroup: { value: internalGroupObserver(identity.consumer, this.#lifetime.signal) },
        }),
        ...(options.passive && { standby: { value: options.passive.context } }),
        ...(this.#standby && { standby: { value: this.#standby.context } }),
      })) : identity;
    reportStage('module:imported');

    // ────────────────────────────────────────────────────────────────────
    // Container identity guard.
    //
    // Daemon imports `@omnitron-dev/titan` from its own pnpm peer-dep tree.
    // App's bundled module imports `@omnitron-dev/titan-scheduler` etc. that
    // transitively import `@omnitron-dev/titan/nexus` from the **app's**
    // pnpm tree. If those resolve to different physical files (e.g. demon
    // running from local omni source while app uses npm-published 0.1.3),
    // the `Container` class identity differs → `Inject(Container)` cannot
    // find the auto-registered token and module init fails with the cryptic
    // "Dependency 'Container' not found".
    //
    // Detect this BEFORE Application.create() to surface a clear, actionable
    // error instead of letting Application.start() blow up on every module
    // that injects Container.
    // ────────────────────────────────────────────────────────────────────
    const moduleResolveDir = path.dirname(modulePath);
    await this.assertContainerIdentity(moduleResolveDir);
    // Resolve module class: prefer default export, then first named export (class),
    // then the module namespace itself (for compatibility with non-standard modules).
    let ModuleClass = moduleFile.default;
    if (!ModuleClass) {
      // Find the first exported class (e.g., `export class AppModule {}`)
      for (const key of Object.keys(moduleFile)) {
        if (typeof moduleFile[key] === 'function') {
          ModuleClass = moduleFile[key];
          break;
        }
      }
    }
    if (!ModuleClass) {
      ModuleClass = moduleFile;
    }
    const attachment = storageAttachment(this);
    if (attachment && (standby || identity !== installedContext || ModuleClass !== attachment.root))
      throw Error('Storage module or runtime changed');

    // Create Titan Application
    reportStage('application:creating');
    const applicationOptions = {
      name: this.definition.name,
      version: this.definition.version,
      // The worker handles signals and fatal errors. Its @OnShutdown hook stops this app.
      processHandlers: false,
      providers: [[RUNTIME_CONTEXT, { useValue: runtimeContext }]],
    };
    this.app = await Application.create(ModuleClass, applicationOptions);
    reportStage('application:created');

    // An explicit local launch can stage this exact pair. Hooks still receive
    // only the normal application and constructor, even in a trusted worker.
    const afterCreate = hooks?.afterCreate;
    if (attachment || afterCreate) {
      reportStage('hook:afterCreate');
      if (!afterCreate) throw Error('Storage hook changed');
      const app = this.app;
      const isConstructor = typeof ModuleClass === 'function' && ModuleClass.prototype?.constructor === ModuleClass;
      if (attachment) {
        if (!isConstructor) throw Error('Storage constructor changed');
        await attachment.run(app, () => afterCreate.call(hooks, app, ModuleClass));
      } else if (isConstructor) await afterCreate.call(hooks, app, ModuleClass);
      else await afterCreate.call(hooks, app);
      reportStage('hook:afterCreate:done');
    }

    // Inject topology proxies via Netron-native connection to daemon.
    // topology.access contains Netron service names (e.g., 'OhlcvAggregatorWorker')
    // that this process is permitted to query from the application's private Netron.
    if (topologySocketUrl && topologyAccess && topologyAccess.length > 0) {
      await this.injectTopologyProxies(topologyAccess, topologySocketUrl);
    }

    // Resolve auth: process-level overrides app-level (false = explicitly disabled)
    const auth = this.entry.auth !== undefined
      ? (this.entry.auth === false ? undefined : this.entry.auth)
      : this.definition.auth;

    // Both listeners must debit the same worker budget. Supervisor health uses its own channel.
    const policy = this.entry.rateLimit;
    if (policy) {
      this.#requestLimiter = new TransportRequestLimiter({ ...policy, enabled: policy.enabled ?? true });
    }

    // Register HTTP transport if configured on this process entry
    if (this.entry.transports?.http && this.app.netron) {
      this.app.netron.registerTransport('http', () => new HttpTransport());

      const httpConfig = this.entry.transports.http;
      const basePort = httpConfig.port;
      this.port = resolvedPortOffset ? basePort + resolvedPortOffset : basePort;

      const transportOptions: Record<string, unknown> = {
        ...(this.#requestLimiter && { requestLimiter: this.#requestLimiter }),
        port: this.port,
        host: standby ? '127.0.0.1' : httpConfig.host ?? '0.0.0.0',
        cors: httpConfig.cors ?? true,
        requestTimeout: httpConfig.requestTimeout ?? 120_000,
        keepAliveTimeout: httpConfig.keepAliveTimeout ?? 65_000,
        headersTimeout: httpConfig.headersTimeout ?? 60_000,
      };

      if (httpConfig.maxRequestSize) {
        transportOptions['maxRequestSize'] = httpConfig.maxRequestSize;
      }

      // Wire auth invocationWrapper
      if (auth?.invocationWrapper) {
        transportOptions['invocationWrapper'] = auth.invocationWrapper;
      }

      // Wire custom routes from process entry
      if (this.entry.customRoutes && this.entry.customRoutes.length > 0) {
        transportOptions['customRoutes'] = compileCustomRoutes(this.entry.customRoutes);
      }

      this.app.netron.registerTransportServer('http', {
        name: 'http',
        options: transportOptions,
      });
    }

    // Register WebSocket transport if configured on this process entry
    if (this.entry.transports?.websocket && this.app.netron) {
      this.app.netron.registerTransport('websocket', () => new WebSocketTransport());

      const wsConfig = this.entry.transports.websocket;
      const wsPort = resolvedPortOffset ? wsConfig.port + resolvedPortOffset : wsConfig.port;

      const wsOptions: Record<string, unknown> = {
        ...(this.#requestLimiter && { requestLimiter: this.#requestLimiter }),
        port: wsPort,
        host: standby ? '127.0.0.1' : wsConfig.host ?? '0.0.0.0',
        ...(wsConfig.path && { pathPrefix: wsConfig.path }),
        ...(wsConfig.keepAlive && { keepAlive: { enabled: true, ...wsConfig.keepAlive } }),
      };

      // Applied per invocation by `remote-peer.ts`, so an app that
      // establishes its RLS scope in this wrapper gets that scope on
      // WebSocket calls too. It did not until recently: only the HTTP server
      // read the option, and a WS call ran with no scope at all — kysera
      // fails closed, so the symptom was empty results, not leaked rows.
      if (auth?.invocationWrapper) {
        wsOptions['invocationWrapper'] = auth.invocationWrapper;
      }

      this.app.netron.registerTransportServer('websocket', {
        name: 'websocket',
        options: wsOptions,
      });
    }

    // beforeStart hook
    if (hooks?.beforeStart) {
      reportStage('hook:beforeStart');
      await hooks.beforeStart(this.app);
      reportStage('hook:beforeStart:done');
    }

    // Start the application
    if (attachment) await attachment.confirm();
    reportStage('application:starting');
    await this.app.start();
    reportStage('application:started');

    // afterStart hook
    if (hooks?.afterStart) {
      reportStage('hook:afterStart');
      await hooks.afterStart(this.app);
      reportStage('hook:afterStart:done');
    }
    if (attachment) await attachment.confirm();
    if (rollback && !this.#closing) {
      rollback.ready();
      this.#rollback = rollback;
    }
  }

  async __inspectRollback(input: RollbackProbe) {
    if (!this.#rollback || this.#closing || !this.app) throw Error('Unconfirmed rollback facts');
    return this.#rollback.inspect(input);
  }

  /**
   * Health check — the app's own hook, handed the running Application so it
   * has something to ask. Without an Application there is nothing to be
   * healthy: the hook is not called, and the answer says why.
   */
  @HealthCheck()
  async checkHealth(): Promise<AppHealthAnswer> {
    if (!this.app) {
      if (this.#standby) return this.#standby.health();
      return {
        status: 'unhealthy',
        checks: [{ name: 'application', status: 'fail', message: 'the application has not started in this process' }],
      };
    }

    const hooks = this.entry?.hooks ?? this.definition?.hooks;
    const answer: AppHealthAnswer = hooks?.onHealthCheck ? await hooks.onHealthCheck(this.app) : { status: 'healthy' };
    return this.#standby?.health(answer) ?? answer;
  }

  /**
   * Graceful shutdown — runs lifecycle hooks and stops the Application.
   */
  @OnShutdown()
  shutdown(): Promise<void> {
    return this.#closing ??= this.#dispose();
  }

  async #dispose(): Promise<void> {
    this.#lifetime.abort();
    await this.#prepared?.work.drain();
    await this.#standby?.close();
    if (this.#standby && !this.app) return;
    const hooks = this.entry?.hooks ?? this.definition?.hooks;

    if (hooks?.beforeStop && this.app) {
      try {
        await hooks.beforeStop(this.app);
      } catch {
        /* ignore hook errors during shutdown */
      }
    }

    if (this.app) {
      try {
        // Created applications have eager providers, but stop() is a no-op.
        // A rejected Titan start already rolled back its modules and DI.
        if (this.app.state === ApplicationState.Created) await this.app.container.dispose();
        else if (this.app.state !== ApplicationState.Failed) await this.app.stop();
      } catch {
        /* ignore stop errors */
      }
      this.app = null;
    }

    this.#requestLimiter?.destroy();
    if (hooks?.afterStop) {
      try {
        await hooks.afterStop();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * What this process's own transports answered — the app's traffic.
   *
   * The process manager asks this inside `__getProcessMetrics`
   * (`IProcessTrafficReporter`). Before, it reported the call counters of
   * THIS wrapper's methods, which the supervisor calls for health and
   * metrics: `omnitron metrics` counted its own questions as the app's
   * requests and never saw one real one.
   *
   * HTTP servers answer a traffic snapshot; a process with several sums the
   * counts and reports the latency of its busiest server. A process with no
   * HTTP server (a queue worker) has no traffic to report: `null`, which the
   * daemon shows as «not reported», not as zero.
   */
  reportTraffic(): IProcessTraffic | null {
    const servers = this.app?.netron?.transportServers;
    if (!servers) return null;

    let traffic: IProcessTraffic | null = null;
    for (const server of servers.values()) {
      const snapshot = (server as { getTrafficSnapshot?: () => HttpTrafficSnapshot }).getTrafficSnapshot?.();
      if (!snapshot) continue;
      if (!traffic) {
        traffic = { ...snapshot };
        continue;
      }
      traffic.requests += snapshot.requests;
      traffic.serverErrors += snapshot.serverErrors;
      traffic.clientErrors += snapshot.clientErrors;
      traffic.probes += snapshot.probes;
      traffic.held = (traffic.held ?? 0) + (snapshot.held ?? 0);
      traffic.active += snapshot.active;
      if ((snapshot.latency?.count ?? 0) > (traffic.latency?.count ?? 0)) traffic.latency = snapshot.latency;
    }
    return traffic;
  }

  /**
   * Returns the resolved HTTP port (useful for pool instances on offset ports).
   */
  getPort(): number | null {
    return this.port;
  }

  /**
   * Returns the app name from the loaded definition.
   */
  getName(): string | null {
    return this.definition?.name ?? null;
  }

  /**
   * Returns metadata of all @Service-exposed services on this process's Netron.
   * Used by orchestrator to auto-discover pool service methods for ServiceRouter.
   */
  getExposedServices(): Array<{ name: string; version?: string; methods: string[] }> {
    if (!this.app?.netron) return [];
    return this.app.netron.getServiceMetadata();
  }

  /**
   * Invoke a method on one of the Application's own Netron services.
   *
   * The pool's PM service is THIS class — `BootstrapApp` — so `pool.execute(m)`
   * can only reach the methods listed on it. `topology.expose` builds a daemon
   * proxy out of the method names an app service reports through
   * `getExposedServices()` above and used to route them straight into
   * `pool.execute(name)`, which meant every such call asked `BootstrapApp` for
   * a method it has never had. The daemon exposed the service, the consumer's
   * `queryInterface` succeeded, and the first call came back "Unknown member" —
   * from inside the pool, about a different service than the one the caller
   * named. Nothing in the chain connects the two names, which is why the whole
   * feature could be wired end to end and still never work.
   *
   * This is the hop that was missing: name the service, and the call lands on
   * the Application's own stub for it.
   */
  async callExposedService(serviceName: string, method: string, args: unknown[] = []): Promise<unknown> {
    if (!this.app?.netron) {
      throw Errors.internal(`Cannot call ${serviceName}.${method}: the application has no Netron`);
    }
    const iface = (await this.app.netron.peer.queryInterface(serviceName)) as Record<
      string,
      (...callArgs: unknown[]) => Promise<unknown>
    >;
    const fn = iface[method];
    if (typeof fn !== 'function') {
      throw Errors.badRequest(
        `Service '${serviceName}' has no method '${method}'. Methods reachable over the topology ` +
          'proxy are those marked @Public — an undecorated method is absent from the service metadata.'
      );
    }
    return fn.call(iface, ...args);
  }

  /**
   * Returns the DI dependency graph of the running Application's
   * container — nodes per registered token, edges per declared
   * dependency. Used by `omnitron inspect <app> --graph`.
   *
   * The graph is computed lazily from the live container state so it
   * reflects whatever was actually wired up (post-`@Module`-imports,
   * post-`registerProviders`). It does NOT include the parent
   * container's registrations by default — the local module surface
   * is what triage cares about.
   */
  getDependencyGraph(options: { includeParent?: boolean } = {}): {
    nodes: Array<{ id: string; label?: string; type?: string }>;
    edges: Array<{ from: string; to: string; type?: 'dependency' | 'parent' }>;
  } {
    if (!this.app) {
      return { nodes: [], edges: [] };
    }
    const container = this.app.container as { exportGraph?: (o: unknown) => unknown };
    if (typeof container.exportGraph !== 'function') {
      return { nodes: [], edges: [] };
    }
    return container.exportGraph(options) as ReturnType<BootstrapProcess['getDependencyGraph']>;
  }

  /**
   * Connect to application's private Netron and queryInterface() for sibling services.
   *
   * Uses the Application's own Netron instance (this.app.netron) to connect
   * to the application's private Unix socket — no separate Netron instance needed.
   * Application.stop() handles disconnection automatically.
   */
  private async injectTopologyProxies(
    serviceNames: string[],
    topologySocketUrl: string
  ): Promise<void> {
    if (!this.app?.netron) return;

    const { UnixSocketTransport } = await import('@omnitron-dev/titan/netron/transport/unix');

    // Register Unix transport on the app's Netron for outgoing client connections
    this.app.netron.registerTransport('unix', () => new UnixSocketTransport());
    this.app.netron.setTransportOptions('unix', { requestTimeout: TOPOLOGY_REQUEST_TIMEOUT });

    // Connect with timeout — fail fast if application topology socket is unavailable
    const connectTimeout = 10_000;
    const topologyPeer = await Promise.race([
      this.app.netron.connect(topologySocketUrl),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Application topology connection timeout (${connectTimeout}ms): ${topologySocketUrl}`)), connectTimeout)
      ),
    ]);

    for (const serviceName of serviceNames) {
      // Asking once turned a half-second of startup order into a logged
      // failure: this process connects as soon as it is up, and the pool
      // that provides the service registers a beat later. Six such lines a
      // day on the stand, none of them an outcome. `queryTopologyService`
      // covers the window; a service that is genuinely absent still lands in
      // the catch below, where the warning means what it says.
      const queried = await queryTopologyService(topologyPeer, serviceName);
      try {
        if (!queried.ok) throw queried.error;
        const proxy = queried.proxy;
        // Register under topology:{ServiceName} — consumers inject via
        // createToken('topology:OhlcvAggregatorWorker')
        const token = createToken(`${TOPOLOGY_TOKEN_PREFIX}${serviceName}`);
        this.app.container.register(token, {
          useValue: createReconnectingTopologyProxy(
            this.app.netron as never,
            serviceName,
            topologySocketUrl,
            proxy
          ),
        } as any);
      } catch (err) {
        const entry = JSON.stringify({
          level: 40,
          time: new Date().toISOString(),
          pid: process.pid,
          msg: `[topology] Failed to query service '${serviceName}' from application topology: ${(err as Error).message}`,
        });
        process.stderr.write(entry + '\n');

        // Register a proxy that asks AGAIN on use, rather than one that
        // throws for the life of the process. A sibling child registers its
        // services only after every child has started, so "not found" here is
        // the ordinary case, not a verdict — see
        // `createDeferredTopologyProxy`.
        const token = createToken(`${TOPOLOGY_TOKEN_PREFIX}${serviceName}`);
        this.app!.container.register(token, {
          useValue: createDeferredTopologyProxy(
            this.app!.netron as never,
            serviceName,
            topologySocketUrl,
          ),
        } as any);
      }
    }
  }

  /**
   * Verify that `Container` class imported by Titan modules in the app's
   * dependency tree (titan-scheduler, titan-events, etc.) has the same
   * physical identity as the daemon's `Container` class.
   *
   * The daemon resolves `@omnitron-dev/titan` from its own pnpm tree and
   * uses that to construct `Application` (which auto-registers itself as
   * the `Container` token). The app's bundled module imports titan-scheduler
   * (etc.), which transitively imports `@omnitron-dev/titan/nexus`. If those
   * two paths resolve to different physical files (e.g. monorepo dev vs
   * published version), `Container` becomes two distinct classes —
   * `Inject(Container)` then cannot find the auto-registered token and
   * every consumer fails with the misleading "Dependency 'Container' not
   * found" during module initialization.
   *
   * We detect this **before** Application.create() by resolving titan from
   * both contexts (daemon-side via static import, app-side via dynamic
   * import using the module's directory as the resolution base) and
   * comparing the realpath. On mismatch we throw a self-explanatory error.
   *
   * Resolution is best-effort: if the app does not depend on titan
   * transitively (rare for a Titan @Module bundle), we skip silently.
   */
  private async assertContainerIdentity(moduleResolveDir: string): Promise<void> {
    const { realpathSync, existsSync, readFileSync } = await import('node:fs');
    const { createRequire } = await import('node:module');

    /**
     * Resolve the **package root directory** of `pkgName` from `fromUrl`.
     *
     * `require.resolve('foo/package.json')` does NOT work universally because
     * `package.json` may be hidden behind a strict `"exports"` field
     * (titan does this) and triggers ERR_PACKAGE_PATH_NOT_EXPORTED. Instead
     * we resolve the package's MAIN entry — which IS guaranteed to be in
     * "exports" — and walk up to the nearest directory containing a
     * `package.json` whose `name` matches.
     */
    const resolvePackageRoot = (fromUrl: string, pkgName: string): string | null => {
      try {
        const req = createRequire(fromUrl);
        // Resolve any subpath that's guaranteed to exist — the bare specifier
        // returns the package's main entry per Node's exports algorithm.
        const entry = req.resolve(pkgName);
        let dir = path.dirname(realpathSync(entry));
        const root = path.parse(dir).root;
        while (dir !== root) {
          const pkgPath = path.join(dir, 'package.json');
          if (existsSync(pkgPath)) {
            try {
              const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
              if (pkg.name === pkgName) return realpathSync(dir);
            } catch {
              // Malformed package.json — keep walking up.
            }
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        // package not resolvable → caller decides what to do
      }
      return null;
    };

    // Daemon-side titan root — anchored to bootstrap-process's own URL so
    // we always probe omnitron's *own* dependency tree.
    const daemonTitanRoot = resolvePackageRoot(import.meta.url, '@omnitron-dev/titan');
    if (!daemonTitanRoot) {
      // Daemon's own titan is unreachable — guard cannot meaningfully
      // compare identities. This should not happen in practice.
      return;
    }

    // App-side titan root — anchored to the app module's directory so Node's
    // resolution algorithm walks the **app's** node_modules tree.
    const moduleAnchor = pathToFileUrl(`${moduleResolveDir}/`);
    let appTitanRoot = resolvePackageRoot(moduleAnchor, '@omnitron-dev/titan');
    if (!appTitanRoot) {
      // App may declare titan only transitively (via titan-scheduler,
      // titan-events, …). Hop through the transitive package that's most
      // likely present.
      const transitive = resolvePackageRoot(moduleAnchor, '@omnitron-dev/titan-scheduler')
        ?? resolvePackageRoot(moduleAnchor, '@omnitron-dev/titan-events');
      if (!transitive) {
        // App genuinely has no titan in its closure — nothing to compare.
        return;
      }
      appTitanRoot = resolvePackageRoot(pathToFileUrl(`${transitive}/`), '@omnitron-dev/titan');
      if (!appTitanRoot) return;
    }

    if (appTitanRoot === daemonTitanRoot) {
      return; // identities match — happy path
    }

    // Mismatch — produce a high-signal error.
    const msg =
      `Titan package identity mismatch detected between the bootstrap adapter and app '${this.definition?.name ?? '<unknown>'}'.\n\n` +
      `  Bootstrap adapter resolves @omnitron-dev/titan from:\n    ${daemonTitanRoot}\n\n` +
      `  App   resolves @omnitron-dev/titan from:\n    ${appTitanRoot}\n\n` +
      `These are different physical installations, so the 'Container' class identity differs.\n` +
      `Provider injections like @Inject(Container) (used internally by titan-scheduler, titan-events,\n` +
      `etc.) will fail with the cryptic message "Dependency 'Container' not found".\n\n` +
      `How to fix:\n` +
      `  1. Restore a coherent application dependency installation: its Omnitron adapter and\n` +
      `     Titan must come from the same aligned SDK. Use the project's frozen lockfile.\n` +
      `  2. Restart the application through Omnitron so development entry points are rebuilt.\n` +
      `  3. If the SDK changed under a resident owner, that owner must support fresh runtime\n` +
      `     resolution. Otherwise restore the previous SDK or schedule an owner update.\n` +
      `The controller and other applications can keep their own isolated SDK installations.`;
    throw new Error(msg);
  }
}

export default BootstrapProcess;
