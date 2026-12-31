/**
 * defineSystem() — Declarative system configuration
 *
 * Every system (app) declares its processes explicitly via IProcessEntry[].
 * Each process is a Titan @Module running in its own OS process.
 */

import { z } from 'zod';
import type { IAppDefinition, IHttpTransportConfig, IProcessEntry, IWebSocketTransportConfig, ProcessRateLimit } from './types.js';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

class DefineSystemError extends Error {
  constructor(appName: string, message: string) {
    super(`defineSystem('${appName}'): ${message}`);
    this.name = 'DefineSystemError';
  }
}

const rateLimitPolicy = z.strictObject({
  enabled: z.boolean().optional(),
  windowMs: z.int().positive().optional(),
  maxRequests: z.int().nonnegative().optional(),
  globalMaxRequests: z.int().nonnegative().optional(),
  trustProxy: z.boolean().optional(),
  whitelist: z.array(z.string().min(1)).optional(),
  message: z.string().optional(),
  skipSuccessfulRequests: z.boolean().optional(),
  skipFailedRequests: z.boolean().optional(),
} satisfies Record<keyof ProcessRateLimit, z.ZodType>);

function misplacedPolicy(value: unknown): boolean {
  return value !== null && typeof value === 'object' && ('rateLimit' in value || 'requestLimiter' in value);
}

function isPolicyData(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  // A hidden field or accessor could give the worker a different budget from the reader.
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !field?.enumerable || !('value' in field)) return false;
  }
  return rateLimitPolicy.safeParse(value).success;
}

/** Check raw bootstrap exports too, before the metadata reader drops executable values. */
export function validateRateLimits(definition: Pick<IAppDefinition, 'name' | 'processes'>): void {
  const { name, processes } = definition;
  if (misplacedPolicy(definition)) throw new DefineSystemError(name, 'Declare rateLimit on each listening process');
  for (const proc of processes) {
    const { transports } = proc;
    if ('requestLimiter' in proc || [transports, transports?.http, transports?.websocket].some(misplacedPolicy)) {
      throw new DefineSystemError(name, `Declare rateLimit on process '${proc.name}'`);
    }
    if (!('rateLimit' in proc)) continue;
    const field = Object.getOwnPropertyDescriptor(proc, 'rateLimit');
    if (!field?.enumerable || !('value' in field) || !isPolicyData(field.value)) {
      throw new DefineSystemError(name, `Process '${proc.name}' has an invalid rateLimit. Supply a serializable transport policy`);
    }
    if (!transports?.http && !transports?.websocket) {
      throw new DefineSystemError(name, `Process '${proc.name}' rateLimit requires HTTP or WebSocket`);
    }
  }
}

// Bootstrap metadata is copied as enumerable data. Hidden or computed fields
// must not turn a listener or a pool into a different topology in the owner.
function topologyData(name: string, value: object, fields: string[]): void {
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto !== null && proto !== Object.prototype)
    throw new DefineSystemError(name, 'Process topology requires plain data');
  for (const key of fields) {
    if (!(key in value)) continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !('value' in field))
      throw new DefineSystemError(name, `Process topology requires enumerable data for ${key}`);
  }
}

const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function bindAddress(host = '0.0.0.0'): string {
  // Canonicalize IPv6 literals only. A host name may resolve to either family.
  return host.includes(':') && !host.includes('%') ? new URL(`http://[${host}]/`).hostname : host.toLowerCase();
}

function overlaps(a: string, b: string): boolean {
  return a === b || (a === '0.0.0.0' && ipv4.test(b)) || (b === '0.0.0.0' && ipv4.test(a)) ||
    (a === '[::]' && (b.includes(':') || ipv4.test(b))) || (b === '[::]' && (a.includes(':') || ipv4.test(a)));
}

/** Preflight managed listeners without opening sockets, resolving DNS or loading application modules.
 * The low-level bootstrap reader can also accept port zero (one ephemeral socket per worker). */
export function validateProcessTopology(
  { name, processes }: Pick<IAppDefinition, 'name' | 'processes'>,
  { allowEphemeral = false, occupied = [] }: {
    allowEphemeral?: boolean;
    /** Other applications' effective live or starting listeners, after any standby shift. */
    occupied?: readonly Pick<IProcessEntry, 'name' | 'transports'>[];
  } = {},
): void {
  if (!name || typeof name !== 'string') {
    throw new DefineSystemError(name ?? '?', 'name is required');
  }

  if (!Array.isArray(processes) || processes.length === 0) {
    throw new DefineSystemError(name, 'At least one process must be defined');
  }

  const names = new Set<string>();
  const listeners = new Map<number, Map<string, string>>();
  function bindings(port: number) {
    if (!listeners.has(port)) listeners.set(port, new Map());
    return listeners.get(port)!;
  }
  for (const other of occupied) {
    for (const socket of [other.transports?.http, other.transports?.websocket]) {
      if (socket?.port) bindings(socket.port).set(bindAddress(socket.host), other.name);
    }
  }
  for (const proc of processes) {
    topologyData(name, proc, ['name', 'instances', 'scaling', 'transports', 'activation']);
    if (proc.activation !== undefined && proc.activation !== 'after-ready')
      throw new DefineSystemError(name, 'Unknown activation policy');
    if (!proc.name || typeof proc.name !== 'string') {
      throw new DefineSystemError(name, 'Every process must have a name');
    }
    if (names.has(proc.name)) {
      throw new DefineSystemError(name, `Duplicate process name '${proc.name}'`);
    }
    names.add(proc.name);

    const { instances = 1, transports, scaling } = proc;
    if (!Number.isSafeInteger(instances) || instances < 1)
      throw new DefineSystemError(name, `Process '${proc.name}' instances must be a positive safe integer`);
    if (scaling !== undefined) topologyData(name, scaling, ['strategy', 'maxInstances']);
    if (scaling?.strategy === 'auto') {
      const { maxInstances = instances * 4 } = scaling;
      if (instances < 2 || !Number.isSafeInteger(maxInstances) || maxInstances < instances)
        throw new DefineSystemError(name, `Process '${proc.name}' auto scaling requires 2 <= instances <= maxInstances`);
    }

    if (transports === undefined) continue;
    topologyData(name, transports, ['http', 'websocket']);
    for (const [protocol, listener] of [['HTTP', transports.http], ['WebSocket', transports.websocket]] as const) {
      if (listener === undefined) continue;
      topologyData(name, listener, ['host', 'port']);
      const { port, host = '0.0.0.0' } = listener;
      if (typeof host !== 'string' || !host || host.trim() !== host)
        throw new DefineSystemError(name, `Process '${proc.name}' has invalid ${protocol} host`);
      if (allowEphemeral && port === 0) continue;
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new DefineSystemError(name, `Process '${proc.name}' has invalid ${protocol} port ${port}`);
      // Every worker opens its own listener. Gateway handoff shifts one
      // generation's port, it does not share a socket among pool members.
      if (instances > 1)
        throw new DefineSystemError(name, `Process '${proc.name}' fixed ${protocol} port ${port} requires instances: 1`);
      const address = bindAddress(host);
      const reserved = bindings(port);
      for (const [other, owner] of reserved) {
        if (overlaps(address, other))
          throw new DefineSystemError(name, `Process '${proc.name}' has duplicate ${protocol} port ${port} with '${owner}'`);
      }
      reserved.set(address, proc.name);
    }
  }
  if (processes.some(p => p.activation === 'after-ready') && processes.some(p => (p.instances ?? 1) > 1))
    throw new DefineSystemError(name, 'After-ready activation requires single-instance processes');
}

// ---------------------------------------------------------------------------
// Transport defaults
// ---------------------------------------------------------------------------

function applyHttpDefaults(config: IHttpTransportConfig): IHttpTransportConfig {
  return {
    host: '0.0.0.0',
    cors: true,
    requestTimeout: 120_000,
    keepAliveTimeout: 65_000,
    headersTimeout: 60_000,
    ...config,
  };
}

function applyWsDefaults(config: IWebSocketTransportConfig): IWebSocketTransportConfig {
  return {
    host: '0.0.0.0',
    path: '/ws',
    ...config,
  };
}

// ---------------------------------------------------------------------------
// defineSystem()
// ---------------------------------------------------------------------------

// The supervisor splits this budget between graceful shutdown, SIGTERM and exit confirmation.
export const PREPARED_SHUTDOWN_MS = 15_000;

export function defineSystem(definition: IAppDefinition): IAppDefinition {
  validateProcessTopology(definition);
  for (const proc of definition.processes) {
    if (!proc.module) throw new DefineSystemError(definition.name, `Process '${proc.name}' must have a module path`);
    const deferred = proc.activation === 'after-ready';
    if (deferred !== (typeof proc.hooks?.prepare === 'function') || (deferred && proc.hooks?.afterStart))
      throw new DefineSystemError(definition.name, `Process '${proc.name}' after-ready requires prepare instead of afterStart`);
  }
  validateRateLimits(definition);
  // Apply top-level defaults
  const result: IAppDefinition = {
    ...definition,
    shutdown: {
      timeout: definition.processes.some(p => p.activation) ? PREPARED_SHUTDOWN_MS : 10_000,
      priority: 0,
      drainConnections: true,
      ...definition.shutdown,
    },
  };

  // Apply transport defaults to each process
  result.processes = result.processes.map((proc) => {
    if (!proc.transports) return proc;
    const patched = { ...proc, transports: { ...proc.transports } };
    if (patched.transports!.http) {
      patched.transports!.http = applyHttpDefaults(patched.transports!.http);
    }
    if (patched.transports!.websocket) {
      patched.transports!.websocket = applyWsDefaults(patched.transports!.websocket);
    }
    return patched;
  });

  return result;
}
