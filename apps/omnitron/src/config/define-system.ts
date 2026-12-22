/**
 * defineSystem() — Declarative system configuration
 *
 * Every system (app) declares its processes explicitly via IProcessEntry[].
 * Each process is a Titan @Module running in its own OS process.
 */

import { z } from 'zod';
import type { IAppDefinition, IHttpTransportConfig, IWebSocketTransportConfig, ProcessRateLimit } from './types.js';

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

function validate(definition: IAppDefinition): void {
  const { name, processes } = definition;

  if (!name || typeof name !== 'string') {
    throw new DefineSystemError(name ?? '?', 'name is required');
  }

  if (!processes || processes.length === 0) {
    throw new DefineSystemError(name, 'At least one process must be defined');
  }

  const names = new Set<string>();
  for (const proc of processes) {
    if (!proc.name) {
      throw new DefineSystemError(name, 'Every process must have a name');
    }
    if (!proc.module) {
      throw new DefineSystemError(name, `Process '${proc.name}' must have a module path`);
    }
    if (names.has(proc.name)) {
      throw new DefineSystemError(name, `Duplicate process name '${proc.name}'`);
    }
    names.add(proc.name);
  }

  // Startup ordering is determined by topology graph (providers before consumers).
  // topology.access validation is deferred to runtime — service names are resolved
  // from @Service metadata via auto-discovery, not from process topology config.
  for (const proc of processes) {

    if (proc.transports?.http?.port != null) {
      const port = proc.transports.http.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new DefineSystemError(name, `Process '${proc.name}' has invalid HTTP port ${port}`);
      }
    }
    if (proc.transports?.websocket?.port != null) {
      const port = proc.transports.websocket.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new DefineSystemError(name, `Process '${proc.name}' has invalid WebSocket port ${port}`);
      }
    }
  }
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

export function defineSystem(definition: IAppDefinition): IAppDefinition {
  validate(definition);
  validateRateLimits(definition);
  // Apply top-level defaults
  const result: IAppDefinition = {
    ...definition,
    shutdown: {
      timeout: 10_000,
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
