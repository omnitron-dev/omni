import { runWithInvocationContext, getCurrentInvocationContext } from '../../invocation-context.js';
import type { ServerResponse } from 'node:http';
import type { AuthContext } from '../../auth/types.js';
import { projectTransportDefinition } from '../../transport-surface.js';
/**
 * Native HTTP Server implementation for Netron v1.0
 *
 * This server handles native HTTP JSON messages without packet protocol,
 * providing better performance and OpenAPI compatibility.
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import type { ITransportServer, ITransportConnection, TransportOptions, ServerMetrics } from '../types.js';
import type { LocalPeer } from '../../local-peer.js';
import type { INetronInternal } from '../../interfaces/internal-types.js';
import { TitanError, ErrorCode, NetronErrors, Errors, toTitanError, mapToHttp } from '../../../errors/index.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  MiddlewarePipeline,
  MiddlewareStage,
  HttpMiddlewareAdapter,
  HttpBuiltinMiddleware,
  NetronBuiltinMiddleware,
  NetronMiddlewareContext,
  NetronAuthMiddleware,
} from './middleware/index.js';
import {
  HttpRequestMessage,
  HttpBatchResponse,
  createSuccessResponse,
  createErrorResponse,
  isHttpRequestMessage,
  describeRequestShape,
  isHttpBatchRequest,
} from './types.js';
import type { MethodContract } from '../../../validation/contract.js';
import { validateMethodInput as validateInputAgainstContract, resolveMethodContract } from '../../validate-input.js';
import type { HttpRequestContext, HttpRequestHints } from './types.js';
import { limitHttpTimeout } from './request-budget.js';
import { detectRuntime, generateRequestId, getQualifiedName } from '../../utils.js';
import { selectServiceName } from '../../service-selection.js';
import { generateUuidV7 } from '../../../utils/id.js';
import { AuthorizationManager } from '../../auth/authorization-manager.js';
import type { PolicyEngine } from '../../auth/policy-engine.js';
import { extractBearerToken } from '../../auth/utils.js';
import { AuthenticationUnavailableError } from '../../auth/authentication-manager.js';
import { TOKEN_ISSUANCE_METADATA_KEYS, runWithTokenIssuanceContext } from '../../auth/token-issuance.js';
import type { IssuedTokens, TokenIssueResponse } from '../../auth/token-transport.js';
import { isAsyncGenerator } from '@omnitron-dev/common';
import { createRateLimitHeaders } from './rate-limiter.js';
import { TransportRequestLimiter, rateLimitDetails, type RateLimitResult } from '../request-limiter.js';
import { FetchBodyBoundary, oversizedRequest } from './request-body.js';
import { LatencyWindow, type LatencySnapshot } from './latency-window.js';
import { SHUTTING_DOWN, shuttingDownError } from '../../inbound-gate.js';
import { METADATA_KEYS } from '../../../decorators/core.js';
import { createOriginMiddleware } from '../../auth/origin-middleware.js';
import { createCsrfMiddleware } from '../../auth/csrf-middleware.js';

/** What `HttpServer.getTrafficSnapshot()` answers. */
export interface HttpTrafficSnapshot {
  /** Requests answered since the server started, probes excluded. */
  requests: number;
  /** Of those, answered with a 5xx. */
  serverErrors: number;
  /** Of those, answered with a 4xx. */
  clientErrors: number;
  /** `GET /health` and `GET /metrics` — counted apart from traffic. */
  probes: number;
  /**
   * Of `requests`, those to a method that holds its caller until something
   * happens (`@Public({ holds: true })`, a long poll). Their duration is a
   * wait, and is kept out of `latency`.
   */
  held: number;
  /** In flight right now. */
  active: number;
  /** The last minute of requests that were not held. */
  latency: LatencySnapshot | null;
}

/**
 * Whether a method holds its caller — `@Public({ holds: true })`, read from
 * the instance's own decoration.
 */
function holdsItsCaller(instance: object | undefined, methodName: string): boolean {
  if (!instance) return false;
  const options = Reflect.getMetadata(METADATA_KEYS.METHOD_OPTIONS, Object.getPrototypeOf(instance), methodName) as
    { holds?: unknown } | undefined;
  return options?.holds === true;
}

/**
 * JSON replacer that safely handles BigInt values.
 * BigInt cannot be serialized by JSON.stringify — this converts them to Number.
 */
function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? Number(value) : value;
}

/** JSON.stringify with BigInt safety */
function safeStringify(value: unknown): string {
  return JSON.stringify(value, jsonReplacer);
}

// Owned by one Node listener invocation. Never attach the body to a public
// Request, Response, or middleware context, or share it between calls.
interface NodeJsonReply {
  readonly request: Request;
  response?: Response;
  json?: string;
}

function invocationResponse(
  request: Request,
  json: string,
  status: number,
  headers: Headers,
  node?: NodeJsonReply
): Response {
  // Node already has the entire small message. Avoid turning it into a
  // ReadableStream just to read it back immediately. Keep Response's status
  // and header validation, including its handling of separate Set-Cookie lines.
  if (node?.request === request && status === 200 && json.length <= 4096 &&
      headers.get('content-type') === 'application/json' && !headers.has('content-encoding')) {
    const response = new Response(null, { status, headers });
    node.response = response;
    node.json = json;
    return response;
  }
  return new Response(json, { status, headers });
}

function waitForDrain(res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.removeListener('drain', ready);
      res.removeListener('close', ready);
      res.removeListener('error', failed);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    res.once('drain', ready);
    res.once('close', ready);
    res.once('error', failed);
    if (res.destroyed) ready();
  });
}

/**
 * Context passed to method handlers
 * Provides access to request context, hints, and middleware state
 */
export interface MethodHandlerContext {
  /** Request context for tracing and multi-tenancy */
  context?: HttpRequestContext;
  /** Client hints for optimization */
  hints?: HttpRequestHints;
  /** Original HTTP request */
  request: Request;
  /** Middleware context with metadata and timing */
  middleware: NetronMiddlewareContext & { output?: unknown };
}

/**
 * Service descriptor for native HTTP handling
 */
interface ServiceDescriptor {
  name: string;
  version?: string;
  methods: Map<string, MethodDescriptor>;
  description?: string;
  metadata?: Record<string, unknown>;
  /**
   * The live service instance backing this descriptor.
   *
   * Required by `NetronAuthMiddleware`, which reads `@Public` decoration
   * metadata via `Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, proto, name)`.
   * Without exposing the instance, the middleware silently bails (every
   * `@Public({ auth: { roles: [...] } })` method becomes anonymous).
   */
  instance?: object;
  transports?: readonly string[];
}

/**
 * Method descriptor with enhanced HTTP integration
 * Generic parameters allow for type-safe input/output when known
 */
interface MethodDescriptor<TInput = unknown, TOutput = unknown> {
  transports?: readonly string[];
  name: string;
  handler: (input: TInput, context: MethodHandlerContext) => Promise<TOutput>;
  contract?: MethodContract;
  cacheable?: boolean;
  cacheMaxAge?: number;
  cacheTags?: string[];
  description?: string;
  deprecated?: boolean;
  /** The method holds its caller — see `MethodOptions.holds`. */
  holds?: boolean;
}

/**
 * Native HTTP Server implementation
 * Handles Netron v1.0 protocol with native JSON messaging
 */
/**
 * Request body ceiling in bytes.
 *
 * `TransportOptions.maxRequestSize` is the declared, documented option —
 * "Maximum request size (HTTP only). Accepts human-readable strings like
 * '10mb', '1gb'" — and nothing read it. The server read `maxBodySize` instead,
 * through `(this.options as any)`, so the knob that worked was undeclared and
 * the knob that was declared did nothing: a caller setting `maxRequestSize:
 * '50mb'` still got 413 at ten megabytes.
 *
 * Both are accepted now, `maxRequestSize` first, with `maxBodySize` kept for
 * callers already relying on it.
 */
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export function resolveMaxBodyBytes(options: unknown): number {
  const opts = (options ?? {}) as { maxRequestSize?: string | number; maxBodySize?: number };

  if (typeof opts.maxRequestSize === 'number' && opts.maxRequestSize > 0) {
    return opts.maxRequestSize;
  }
  if (typeof opts.maxRequestSize === 'string') {
    const match = opts.maxRequestSize.trim().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i);
    if (match) {
      const multiplier = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(match[2] ?? 'b').toLowerCase()]!;
      const bytes = Math.floor(parseFloat(match[1]!) * multiplier);
      if (bytes > 0) return bytes;
    }
    // An unparseable value must not silently widen the limit.
  }

  return typeof opts.maxBodySize === 'number' && opts.maxBodySize > 0 ? opts.maxBodySize : DEFAULT_MAX_BODY_BYTES;
}

/**
 * The error a `TitanError` was built from, flattened for a log line.
 *
 * Walks the `cause` chain — a driver error wrapped by a repository helper
 * wrapped by `toTitanError` is three deep — and stops at a depth that cannot
 * loop on a self-referencing cause. Returns nothing when there is no cause,
 * so the field simply does not appear rather than appearing empty.
 */
/** What a method says about caching its own answers, for the response hints. */
export interface CacheHint {
  maxAge: number;
  tags: string[];
}

/**
 * The cache hint a method's descriptor produces, or null when it makes none.
 *
 * `?? 300000`, not `|| 300000`. `cacheMaxAge: 0` is a method saying «do not
 * hold this» — the client already reads it that way, gating its store on
 * `maxAge > 0` — but the server could never SEND a zero, so that guard was
 * unreachable and the answer was cached for five minutes instead. A defence
 * the value never arrives at.
 *
 * One function because this was written twice, identically, in the two
 * places that build hints; two copies of one rule is how they come to differ.
 */
export function cacheHintFor(method: {
  cacheable?: boolean;
  cacheMaxAge?: number;
  cacheTags?: string[];
  contract?: { http?: { responseHeaders?: Record<string, unknown> } };
}): CacheHint | null {
  const asked = method.cacheable || method.contract?.http?.responseHeaders?.['Cache-Control'];
  if (!asked) return null;
  return { maxAge: method.cacheMaxAge ?? 300000, tags: method.cacheTags ?? [] };
}

export function causeFields(error: { cause?: unknown }): Record<string, unknown> {
  const chain: string[] = [];
  let current: unknown = error.cause;
  const seen = new Set<unknown>();
  let deepest: Error | undefined;

  for (let depth = 0; depth < 5 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    // `AggregateError.message` is the empty string with the real reasons in
    // `.errors` — a shape this repository has already been bitten by, where
    // 29 099 log lines named no cause at all.
    const aggregate = (current as { errors?: unknown[] }).errors;
    const text = Array.isArray(aggregate)
      ? aggregate.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
      : current.message;
    chain.push(`${current.name}: ${text}`);
    deepest = current;
    current = (current as { cause?: unknown }).cause;
  }

  if (chain.length === 0) return {};
  return {
    cause: chain.join(' ← '),
    ...(deepest?.stack && { causeStack: deepest.stack }),
  };
}

/**
 * Refusals that are recorded whether or not request logging is on.
 *
 * 401 and 403 are the security record: an authenticated platform needs to
 * know when a caller was turned away. 404 is the surface probe — a call for
 * a service or method that does not exist is how someone maps what is there.
 * 429 is the budget speaking, and a budget nobody can see engaging is
 * indistinguishable from a budget that never engages.
 *
 * Everything else below 500 stays behind `options.logging`: a validation
 * error on a form is the caller's own business and arrives in their response.
 */
const WITNESSED_REFUSALS = new Set([401, 403, 404, 429]);

/**
 * Whether a refusal is recorded without request logging: the statuses above,
 * and any refusal the DATABASE made.
 *
 * `toTitanError` maps SQLSTATE classes 22 and 23 to 400 and 409, with
 * `errorCode` `DATABASE_INPUT` and `DATABASE_CONSTRAINT`. Those statuses read
 * like the caller's mistake, and what raised them is the server's own
 * invariant: a unique index two concurrent requests of one page both tried to
 * satisfy, a value the server passed to Postgres without reading it first.
 * The caller can do nothing about either, and until now only the caller knew:
 * on sample/test (2026-09-25) a new user's first page got DATABASE_CONSTRAINT
 * from a race in messaging's identity creation, and the log had no line.
 * A 409 from a business rule («already pinned») carries its own code and
 * stays the caller's business.
 */
export function isWitnessedRefusal(status: number, errorCode: unknown): boolean {
  return WITNESSED_REFUSALS.has(status) || isDatabaseRefusal(errorCode);
}

/** A refusal the database made — `toTitanError`'s `DATABASE_*` codes. */
export function isDatabaseRefusal(errorCode: unknown): boolean {
  return typeof errorCode === 'string' && errorCode.startsWith('DATABASE_');
}

export class HttpServer extends EventEmitter implements ITransportServer {
  readonly connections = new Map<string, ITransportConnection>();

  private server: any = null;
  private services = new Map<string, ServiceDescriptor>();
  private netronPeer?: LocalPeer;
  private options: TransportOptions;
  private status: string = 'offline';
  private startTime: number = Date.now();

  /** Shared registration point for application middleware on single and batch RPCs. */
  readonly globalPipeline: MiddlewarePipeline;
  private httpSecurityInstalled = false;
  private builtinAuthenticateOrigin?: ReturnType<typeof createOriginMiddleware>;
  private middlewareAdapter?: HttpMiddlewareAdapter;

  // Enhanced metrics with optimized rolling average (avoids array operations)
  private metrics = {
    totalRequests: 0,
    activeRequests: 0,
    totalErrors: 0,
    totalBytesSent: 0,
    totalBytesReceived: 0,
    avgResponseTime: 0,
    // OPTIMIZATION: Use exponential moving average instead of array-based average
    // Avoids push/shift memory churn, O(1) instead of O(n)
    responseTimeEma: 0,
    responseTimeAlpha: 0.1, // Smoothing factor for EMA
    /** 4xx answers — the caller's mistake, counted apart from `totalErrors` (5xx, ours). */
    clientErrors: 0,
    /** `GET /health` and `GET /metrics`: a monitor polling, not traffic. */
    probeRequests: 0,
    /** Requests to a method that holds its caller — kept out of `latency`. */
    heldRequests: 0,
    statusCounts: new Map<number, number>(),
    methodCounts: new Map<string, number>(),
    startTime: Date.now(),
  };

  private readonly latency = new LatencyWindow();

  /** Requests in flight to a method that holds its caller. */
  private readonly heldRequests = new WeakSet<Request>();
  // A timeout ends the HTTP exchange. A handler may still be unwinding its
  // transaction, so shutdown must continue to count the original admission.
  private readonly interrupted = new WeakMap<Request, Promise<unknown>[]>();
  private finishing = 0;

  // OPTIMIZATION: Request timeout configuration
  private requestTimeoutMs: number;
  private readonly DEFAULT_REQUEST_TIMEOUT = 30000; // 30 seconds

  // SECURITY: Async generator collection limit to prevent memory exhaustion
  private maxAsyncGeneratorItems: number;
  private readonly DEFAULT_MAX_ASYNC_GENERATOR_ITEMS = 10000;

  // OPTIMIZATION: Pre-compiled middleware cache to avoid filtering on every request
  private middlewareCache = new Map<string, any[]>();
  private middlewareCacheVersion = 0;

  // OPTIMIZATION: Connection draining state
  private isDraining = false;
  private drainPromise: Promise<void> | null = null;

  // SECURITY: Rate limiter for DoS protection
  private readonly rateLimiter: TransportRequestLimiter;
  private readonly fetchBodyBoundary: FetchBodyBoundary;

  // Path prefix for all endpoints (for reverse proxy support)
  private pathPrefix: string;

  get address(): string | undefined {
    return this.options?.host || 'localhost';
  }

  get port(): number | undefined {
    // Once listening, report the port actually bound. With `port: 0` the OS
    // picks one, and a caller that has to reach into `(server as any).server
    // .address()` to find out — as the netron-browser fixtures did — is being
    // told the request instead of the result.
    if (this.boundPort !== undefined) return this.boundPort;
    // `||` treated `port: 0` — the standard "give me any free port" — as
    // absent and substituted 3000. Two servers both asking for an ephemeral
    // port therefore collided on a fixed well-known one, and the failure named
    // a port the caller never mentioned (EADDRINUSE ::1:3000).
    return this.options?.port ?? 3000;
  }

  /** Port assigned by the OS once listening; undefined before that. */
  private boundPort: number | undefined;

  constructor(options?: TransportOptions) {
    super();
    this.options = options || {};

    // Credentials + reflect-any is the one CORS configuration that must not
    // exist. The specification refuses to let you write
    // `Access-Control-Allow-Origin: *` beside
    // `Access-Control-Allow-Credentials: true`; reflecting the request's own
    // origin says the same thing and the browser accepts it, so any site could
    // make a credentialed request and read the response.
    //
    // Refused here rather than dropped at emit time: a deployment that asked
    // for credentials should learn that its origin list is missing, not serve
    // quietly without them and be discovered by whoever notices the session is
    // not travelling.
    //
    // `origin: '*'` counts. A reader writes it meaning "public, and browsers
    // will refuse credentials with a wildcard anyway" — and the preflight
    // handler ignored the policy entirely and reflected the request's own
    // origin, so what actually went out was `Allow-Origin: <caller>` beside
    // `Allow-Credentials: true`. The configuration a browser would have
    // rejected became the one it accepts.
    const cors = this.options.cors;
    if (typeof cors === 'object' && cors !== null) {
      const policy = cors as { origin?: unknown; credentials?: boolean };
      const reflectsAny = policy.origin === undefined || policy.origin === true || policy.origin === '*';
      if (policy.credentials === true && reflectsAny) {
        throw new Error(
          'CORS: `credentials: true` requires an explicit `origin` allow-list — ' +
            'reflecting any origin with credentials lets any site read an authenticated response.'
        );
      }
    }

    // OPTIMIZATION: Configure request timeout from options.
    // T#46: use nullish coalescing so explicit `requestTimeout: 0`
    // (operator intent: "disable the per-request timeout") is
    // honoured instead of falling through `||` to the 30s default.
    {
      const t = (options as any)?.requestTimeout;
      this.requestTimeoutMs = typeof t === 'number' ? t : this.DEFAULT_REQUEST_TIMEOUT;
    }

    // SECURITY: Configure async generator collection limit from options
    this.maxAsyncGeneratorItems = options?.maxAsyncGeneratorItems || this.DEFAULT_MAX_ASYNC_GENERATOR_ITEMS;

    // SECURITY: Initialize rate limiter for DoS protection
    this.rateLimiter = options?.requestLimiter ?? new TransportRequestLimiter(options?.rateLimit);
    this.fetchBodyBoundary = new FetchBodyBoundary(resolveMaxBodyBytes(options));

    // Initialize path prefix (normalize to canonical form without leading/trailing slashes)
    this.pathPrefix = this.normalizePathPrefix(options?.pathPrefix);

    // Initialize middleware pipeline
    this.globalPipeline = new MiddlewarePipeline();
    this.setupDefaultMiddleware();
  }

  /**
   * Normalize path prefix to canonical form (no leading/trailing slashes)
   * Handles various input formats gracefully.
   *
   * @param prefix - The path prefix to normalize
   * @returns Normalized prefix without leading/trailing slashes
   *
   * @example
   * normalizePathPrefix('api/v1')     // 'api/v1'
   * normalizePathPrefix('/api/v1/')   // 'api/v1'
   * normalizePathPrefix('//api//v1/') // 'api/v1'
   * normalizePathPrefix('')           // ''
   * normalizePathPrefix(undefined)    // ''
   */
  private normalizePathPrefix(prefix?: string): string {
    if (!prefix) {
      return '';
    }
    // Remove leading and trailing slashes, and collapse multiple slashes
    return prefix.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/');
  }

  /**
   * Strip the path prefix from an incoming request path.
   * Returns the normalized path for endpoint matching.
   *
   * @param pathname - The full request pathname
   * @returns The pathname with prefix stripped, ready for endpoint matching
   *
   * @example
   * // With pathPrefix = 'api/v1'
   * normalizePath('/api/v1/netron/invoke')  // '/netron/invoke'
   * normalizePath('/api/v1/health')         // '/health'
   * normalizePath('/other/path')            // '/other/path' (no match)
   */
  private normalizePath(pathname: string): string {
    if (!this.pathPrefix) {
      return pathname;
    }

    // Build the prefix pattern with leading slash
    const prefixPattern = `/${this.pathPrefix}`;

    // Check if pathname starts with the prefix
    if (pathname === prefixPattern) {
      return '/';
    }

    if (pathname.startsWith(`${prefixPattern}/`)) {
      return pathname.slice(prefixPattern.length);
    }

    // No match - return original path
    return pathname;
  }

  /**
   * Setup default middleware
   */
  private setupDefaultMiddleware(): void {
    // Always add request ID
    this.globalPipeline.use(
      NetronBuiltinMiddleware.requestId(),
      { name: 'request-id', priority: 1 },
      MiddlewareStage.PRE_PROCESS
    );

    // NOTE: CORS is handled directly in handleInvocationRequest via applyCorsHeaders()
    // HTTP-specific middleware like HttpBuiltinMiddleware.cors() is not compatible
    // with the Netron middleware pipeline which uses NetronMiddlewareContext

    // Add HTTP auth extraction middleware
    // This extracts auth information from HTTP headers and adds it to context
    this.globalPipeline.use(
      this.createHttpAuthMiddleware(),
      { name: 'http-auth', priority: 10 },
      MiddlewareStage.PRE_PROCESS
    );

    // NetronAuthMiddleware for policy-based authorization (PRE_INVOKE)
    // This validates auth context set by http-auth middleware
    // Note: Actual middleware will be added when peer is set and policy engine is available
    // See setPeer() method for dynamic middleware registration

    // Add compression if enabled
    if (this.options.compression) {
      const compressionOpts =
        typeof this.options.compression === 'object' ? this.options.compression : { threshold: 1024 };
      this.globalPipeline.use(
        HttpBuiltinMiddleware.compression(compressionOpts) as any,
        { name: 'compression', priority: 90 },
        MiddlewareStage.POST_PROCESS
      );
    }
  }

  /**
   * Create HTTP auth middleware
   * Extracts authentication information via the configured
   * {@link ITokenTransport} (Bearer by default; cookie / composite via
   * `configureAuth(..., { tokenTransport })`).
   *
   * The middleware no longer hard-codes Authorization-header parsing —
   * it builds a header snapshot from the request and delegates token
   * extraction to the transport strategy. This is the load-bearing
   * change for T#176 (HttpOnly-cookie auth support): swapping
   * transports does not require touching this middleware.
   */
  private createHttpAuthMiddleware(): any {
    return async (ctx: any, next: () => Promise<void>) => {
      // Authority is reconstructed only from a validated credential on this request.
      ctx.metadata.delete('authContext');
      ctx.metadata.delete('authenticated');
      // Snapshot request headers as a plain record so the transport
      // interface stays decoupled from the Web Fetch Headers object.
      // Reading from ctx.request gives us authoritative case-normalized
      // headers (the metadata Map mixes headers with framework keys
      // like requestId/serviceName, so we can't safely scan it).
      const reqObj = ctx.request as Request | undefined;
      const headers: Record<string, string> = {};
      if (reqObj?.headers) {
        reqObj.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
      } else {
        // No live Request (older test fixtures): fall back to metadata —
        // the auth path was the only header consulted historically.
        const fallback = ctx.metadata?.get('authorization');
        if (typeof fallback === 'string') headers['authorization'] = fallback;
      }
      const url: string | undefined = reqObj?.url;

      const netron = this.netronPeer?.netron as INetronInternal | undefined;
      const transport = netron?.tokenTransport;
      // Fallback only if no netron is wired up yet (test fixtures); in
      // production tokenTransport always exists (BearerTokenTransport default).
      const token = transport
        ? transport.extract({ headers, url })
        : extractBearerToken(typeof headers['authorization'] === 'string' ? headers['authorization'] : undefined);

      if (token) {
        const authManager = netron?.authenticationManager;
        if (authManager) {
          try {
            // Use the server's resolved service version, never request headers
            // or metadata, to constrain a method-scoped service credential.
            const result = await authManager.validateToken(token, {
              transport: ctx.transport, serviceName: ctx.serviceName, methodName: ctx.methodName,
            });
            if (result.success && result.context) {
              // Use 'authContext' (no hyphen) to match what auth middleware expects
              ctx.metadata.set('authContext', result.context);
              ctx.metadata.set('authenticated', true);
            }
          } catch (error) {
            if (error instanceof AuthenticationUnavailableError) throw error;
            ctx.metadata.set('authenticated', false);
          }
        } else {
          ctx.metadata.set('auth-token', token);
          ctx.metadata.set('auth-scheme', transport?.name ?? 'Bearer');
        }
      }

      await next();
    };
  }

  /**
   * Set the Netron peer for service invocation
   */
  setPeer(peer: LocalPeer): void {
    if (!peer.logger) throw new Error('HTTP service authorization requires the peer logger');
    this.netronPeer = peer;
    this.middlewareAdapter = new HttpMiddlewareAdapter({
      // `cors: true` is shorthand for "reflect any origin"; the adapter takes
      // the object form, so say it in the form it understands rather than
      // handing it a boolean it has no property in common with.
      cors: this.options.cors === true ? { origin: true } : this.options.cors || undefined,
    });

    // Store logging option for use in request handlers
    // Note: Logging is done inline in handleInvocationRequest for better timing accuracy

    // Register NetronAuthMiddleware so `@Public({ auth: { ... } })`
    // decorations on services are enforced on the HTTP transport.
    //
    // Resolution order for the two managers:
    //   1. Explicit HTTP transport options — `policyEngine` and
    //      `authorizationManager` passed to the HttpServer constructor.
    //      Power-user override for platforms that want decoupled wiring.
    //   2. Netron-level managers set via `Netron.configureAuth(authn, authz)`.
    //      This is the standard path: the same managers used by every
    //      transport (WebSocket, TCP, Unix) without each platform having
    //      to re-pass them per transport.
    //   3. Auto-instantiated AuthorizationManager when only an
    //      AuthenticationManager is configured. Mirrors how the
    //      WebSocket transport handles the same case in netron.ts.
    //
    // SECURITY (T#100): Before this change, the middleware only registered
    // when BOTH options-level managers were supplied. Platforms wiring auth
    // via `Netron.configureAuth(...)` (the documented public API) got NO
    // authz enforcement on HTTP — every `@Public({ auth: { roles: [...] } })`
    // method was effectively `allowAnonymous`. The fix is to honor the
    // Netron-level configuration as a first-class source.
    const netron = peer.netron as INetronInternal | undefined;
    if (!this.httpSecurityInstalled && netron?.httpAuthSecurity) {
      if (this.server) throw new Error('HTTP security cannot be installed after listen');
      const security = netron.httpAuthSecurity;
      if (security.origin) {
        this.builtinAuthenticateOrigin = createOriginMiddleware({
          ...security.origin,
          alwaysEnforce: true,
          exempt: [],
        });
      }
      if (security.origin)
        this.globalPipeline.use(
          createOriginMiddleware(security.origin),
          { name: 'http-origin', priority: 15 },
          MiddlewareStage.PRE_INVOKE
        );
      if (security.csrf)
        this.globalPipeline.use(
          createCsrfMiddleware(security.csrf),
          { name: 'http-csrf', priority: 18 },
          MiddlewareStage.PRE_INVOKE
        );
      this.httpSecurityInstalled = true;
    }
    const optsPolicyEngine = ((this.options as any).policyEngine ?? netron?.policyEngine) as PolicyEngine | undefined;
    const optsAuthorizationManager = (this.options as any).authorizationManager as AuthorizationManager | undefined;
    const resolvedAuthorizationManager =
      optsAuthorizationManager ||
      (netron?.authorizationManager as AuthorizationManager | undefined) ||
      (netron?.authenticationManager ? new AuthorizationManager(peer.logger) : undefined);
    // Declarations and default-deny apply even when authentication is not configured.
    this.globalPipeline.use(
      NetronAuthMiddleware.create({
        // policyEngine is optional — methods that declare `policies`
        // and have no engine wired fail closed inside the middleware.
        ...(optsPolicyEngine ? { policyEngine: optsPolicyEngine } : {}),
        authorizationManager: resolvedAuthorizationManager,
        logger: peer.logger,
        // SEC-2: mirror the wire path's opt-in default-deny on HTTP so the two
        // transports share one fail-closed posture.
        defaultDeny: netron?.options?.authDefaultDeny ?? false,
      }),
      { name: 'netron-auth', priority: 20 },
      MiddlewareStage.PRE_INVOKE
    );


    // Register services from peer
    this.registerPeerServices();
  }

  /**
   * Register services from Netron peer
   */
  private registerPeerServices(): void {
    if (!this.netronPeer) return;

    for (const stub of this.netronPeer.stubs.values()) {
      this.registerService(stub.definition.meta.name, stub.definition);
    }
  }

  /**
   * The methods a service actually publishes.
   *
   * One thing counts as an explicit declaration: a `@Public` annotation,
   * which is what `meta.methods` is built from — decorators/core.ts skips
   * every other member.
   *
   * A `@Contract` entry does NOT. It used to, and that made declaring
   * validation for a method enough to publish it: `publishedMethodNames`
   * unioned the contract's keys in, `definition.meta.methods[name]` was then
   * `{}` for a method with no annotation, and `enforceMethodAuthorization`
   * returns immediately when a method declares no `auth` — so the method went
   * on the wire, behind the public gateway, with nothing to authenticate
   * against. Adding input validation is the last act that should widen a
   * surface, and it is exactly the act a careful author performs.
   *
   * `RemotePeer` never agreed with it either: `isPublishedMember` reads the
   * prototype annotation and knows nothing about contracts, so a
   * contract-only method answered on HTTP and "not found" on WS, TCP and
   * Unix — the fourth time this file has had one door fixed and another left
   * on the old rule. A contract now supplies a method's schemas and says
   * nothing about who may reach it; `LocalPeer` logs an entry that names a
   * method the service does not publish, because silence is how the previous
   * three lived.
   *
   * Everything outside that set is an implementation detail. This path
   * used to union the declared surface with every prototype method whose
   * name did not start with `_`, under a comment reading "Skip private
   * methods" — but TypeScript's `private` leaves no runtime marker, so
   * every private helper on an @Service class was registered and
   * callable over HTTP. Verified against a live deployment: an
   * unauthenticated request reached a payments backend's
   * `recordAdminEvent` and `resyncRegistry`, and a marketplace backend's
   * `requireProductPermission` ran a database query for an anonymous
   * caller. Helpers like those carry no auth checks precisely because
   * their callers do the checking.
   *
   * `RemotePeer.enforceMethodAccess` (NET-14) has rejected undeclared
   * methods on WS/TCP/Unix since it was written. The HTTP transport —
   * the one that sits behind a public gateway — was left on the old
   * rule.
   */
  private publishedMethodNames(meta: { methods?: Record<string, unknown> }): Set<string> {
    return new Set(Object.keys(meta.methods ?? {}));
  }

  /**
   * Register a single service dynamically
   * Called by LocalPeer when a service is exposed
   */
  registerService(serviceName: string, definition: any, contract?: any): void {
    if (!this.netronPeer) return;

    const version = definition.meta.version;
    const meta = definition.meta as {
      description?: string;
      metadata?: Record<string, unknown>;
      contract?: unknown;
    };

    // Get the service stub for this definition
    const stub = this.netronPeer.stubs.get(definition.id);
    if (!stub) {
      throw new TitanError({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: `Service stub not found for ${serviceName}`,
      });
    }

    const projected = projectTransportDefinition(stub, 'http');
    if (!projected) {
      this.services.delete(getQualifiedName(serviceName, version));
      return;
    }
    definition = projected;

    // Create service descriptor
    const descriptor: ServiceDescriptor = {
      name: serviceName,
      version,
      methods: new Map(),
      description: meta.description,
      metadata: meta.metadata,
      instance: stub.instance,
      transports: stub.transports,
    };

    // Only what the service declares — see `publishedMethodNames`.
    const allMethodNames = this.publishedMethodNames(definition.meta as never);

    for (const methodName of allMethodNames) {
      const methodContract = resolveMethodContract({ contract: contract ?? meta.contract }, methodName);

      // Get method-level metadata from definition
      const methodMeta = definition.meta.methods?.[methodName] || {};

      descriptor.methods.set(methodName, {
        name: methodName,
        transports: methodMeta.transports,
        handler: async (input: unknown, context: MethodHandlerContext) => {
          // Input is already an array of arguments from HTTP peer
          const args = Array.isArray(input) ? input : [input];
          // A stateless caller keeps generators local while enforcing nested-service
          // admission with the HTTP request's already validated authority.
          return stub.call(methodName, args, {
            transportName: 'http',
            getAuthContext: () => context.middleware?.metadata.get('authContext'),
          });
        },
        contract: methodContract,
        // Pass through caching configuration from method metadata
        cacheable: methodMeta.cacheable,
        cacheMaxAge: methodMeta.cacheMaxAge,
        cacheTags: methodMeta.cacheTags,
        holds: holdsItsCaller(stub.instance, methodName),
      });
    }

    this.services.set(getQualifiedName(serviceName, version), descriptor);
  }

  /**
   * Unregister a service dynamically
   * Called by LocalPeer when a service is unexposed
   */
  unregisterService(serviceName: string): void {
    // LocalPeer removes one exact publication. Other versions remain available.
    this.services.delete(serviceName);
  }

  private findService(name: string): ServiceDescriptor | undefined {
    const exact = this.services.get(name);
    if (exact) return exact;
    const selected = selectServiceName(this.services.keys(), name);
    return selected === undefined ? undefined : this.services.get(selected);
  }

  /**
   * Start the HTTP server
   */
  async listen(): Promise<void> {
    if (this.server) {
      throw Errors.conflict('Server is already listening');
    }

    const runtime = detectRuntime();
    const port = this.options?.port ?? 3000;
    const host = this.address || 'localhost';

    this.startTime = Date.now();
    this.status = 'starting';

    if (runtime === 'bun') {
      // Use Bun's native server
      // @ts-expect-error - Bun global is not always available
      if (typeof globalThis.Bun !== 'undefined' && globalThis.Bun.serve) {
        // @ts-expect-error - Bun types may not be installed
        this.server = globalThis.Bun.serve({
          port,
          hostname: host,
          fetch: (req: Request, server: { requestIP(req: Request): { address: string } | null }) =>
            this.handleRequest(req, server.requestIP(req)?.address),
          maxRequestBodySize: resolveMaxBodyBytes(this.options),
        });
        this.boundPort = this.server.port;
      } else {
        throw Errors.notImplemented('Bun runtime detected but Bun.serve not available');
      }
    } else if (runtime === 'deno') {
      // Use Deno's native server
      const handler = (req: Request, info: { remoteAddr?: { hostname?: string } }) =>
        this.handleRequest(req, info.remoteAddr?.hostname);
      this.server = (globalThis as any).Deno.serve({ port, hostname: host }, handler);
      this.boundPort = this.server.addr.port;
    } else {
      // Node.js implementation
      // OPTIMIZATION: Configure keep-alive for connection reuse
      // Expected improvement: ~30% reduction in connection overhead
      const { createServer } = await import('node:http');
      // T#46: ensure headersTimeout is always <= requestTimeout to
      // satisfy Node.js' internal constraint, BUT when requestTimeout
      // is 0 ("disabled") the original `Math.min(60000, 0)` collapsed
      // headersTimeout to 0 as well — silently disabling the
      // slowloris defence whenever an operator turned off the
      // request-level timeout (a common choice for streaming or
      // long-running endpoints). The slowloris guard is independent
      // of the per-request timeout and must keep its value of its
      // own when no upper bound applies.
      const requestTimeout = this.requestTimeoutMs;
      const userHeadersTimeout = (this.options as any)?.headersTimeout ?? 60_000;
      const headersTimeout = requestTimeout > 0 ? Math.min(userHeadersTimeout, requestTimeout) : userHeadersTimeout;
      this.server = createServer(
        {
          // OPTIMIZATION: Longer keep-alive timeout for connection reuse
          keepAliveTimeout: (this.options as any)?.keepAliveTimeout || 65000, // 65s default (longer than most LB timeouts)
          // OPTIMIZATION: Headers timeout to prevent slowloris attacks (must be <= requestTimeout)
          headersTimeout,
          maxHeaderSize: 16384,
          // OPTIMIZATION: Enable request timeout
          requestTimeout,
        } as any,
        this.handleNodeRequest.bind(this)
      );

      // OPTIMIZATION: Enable keep-alive on the server
      this.server.keepAliveTimeout = (this.options as any)?.keepAliveTimeout || 65000;

      await new Promise<void>((resolve, reject) => {
        const errorHandler = (err: any) => {
          this.server.removeListener('error', errorHandler);
          reject(err);
        };

        this.server.once('error', errorHandler);
        this.server.listen(port, host, () => {
          this.server.removeListener('error', errorHandler);
          const address = this.server.address();
          if (address && typeof address === 'object') this.boundPort = address.port;
          resolve();
        });
      });
    }

    this.status = 'online';
    this.emit('listening', { port: this.boundPort ?? port, host });
  }

  /**
   * Handle incoming HTTP request (Web API style)
   */
  async handleRequest(request: Request, remoteAddress?: string): Promise<Response> {
    const key = this.rateLimiter.clientKey(request, remoteAddress);
    return this.dispatchRequest(request, key, this.rateLimiter.consume(key), true, remoteAddress);
  }

  private async dispatchRequest(
    request: Request, key: string, rateLimitResult: RateLimitResult, boundFetchBody = false,
    remoteAddress?: string, node?: NodeJsonReply
  ): Promise<Response> {
    const startTime = performance.now();
    this.metrics.totalRequests++;
    this.metrics.activeRequests++;

    const url = new URL(request.url);
    // Normalize pathname by stripping pathPrefix for endpoint matching
    const pathname = this.normalizePath(url.pathname);
    const probe = request.method === 'GET' && (pathname === '/health' || pathname === '/metrics');

    // SECURITY: Check rate limits before processing
    if (!rateLimitResult.allowed) {
      this.metrics.activeRequests--;
      const limited = this.createRateLimitResponse(rateLimitResult, request);
      this.updateMetrics(startTime, limited.status, probe);
      return limited;
    }

    // The handlers are AWAITED here, and the status recorded is the one the
    // response carries. The branches below used to be
    // `return this.handle…(request)` inside this try, without `await`: the
    // `finally` then ran when the promise was RETURNED, not when it settled,
    // so every duration was the time to create a promise, `activeRequests`
    // was back to zero before the work began, a rejection never reached the
    // `catch` (no error was counted for any invocation), and every status
    // was recorded as 200.
    let status = 500;
    try {
      if (boundFetchBody) request = this.fetchBodyBoundary.bound(request, detectRuntime() === 'bun');
      const response = await this.route(request, pathname, key, rateLimitResult, remoteAddress, node);
      status = response.status;
      return response;
    } catch (error: any) {
      const response = error instanceof TitanError && error.code === ErrorCode.PAYLOAD_TOO_LARGE
        ? this.createErrorResponse(error, request.headers.get('X-Request-ID') || generateRequestId(), request)
        : this.handleError(error, request);
      if (boundFetchBody && response.status === 413 && detectRuntime() === 'bun') response.headers.set('Connection', 'close');
      status = response.status;
      return response;
    } finally {
      this.rateLimiter.settle(rateLimitResult, status);
      this.metrics.activeRequests--;
      this.updateMetrics(startTime, status, probe, this.heldRequests.delete(request));
    }
  }

  /**
   * Run a request that reaches services through the inbound gate: refused with
   * 503 `SHUTTING_DOWN` once stopping has begun, and counted as running until
   * its response is built otherwise — `Application.stop()` waits for it before
   * tearing anything down (`netron/inbound-gate.ts`).
   */
  private async throughTheGate(request: Request, handle: () => Promise<Response>): Promise<Response> {
    const gate = this.netronPeer?.netron?.inbound;
    if (gate && !gate.enter()) return this.createShuttingDownResponse(request);
    try {
      if (this.isDraining) return this.createShuttingDownResponse(request);
      return await handle();
    } finally {
      const work = this.interrupted.get(request);
      if (work) {
        this.interrupted.delete(request);
        this.finishing++;
        void Promise.allSettled(work).then(() => {
          this.finishing--;
          gate?.leave();
        });
      } else {
        gate?.leave();
      }
    }
  }

  /** The answer to a call that arrived after stopping began: retry elsewhere. */
  private createShuttingDownResponse(request: Request): Response {
    const requestId = request.headers.get('X-Request-ID') || generateRequestId();
    const error = shuttingDownError();
    const headers = new Headers({ 'Content-Type': 'application/json', 'Retry-After': '1' });
    this.applyCorsHeaders(headers, request);
    const body = {
      id: requestId,
      success: false,
      error: { code: SHUTTING_DOWN, message: error.message, details: error.details },
    };
    return new Response(safeStringify(body), { status: 503, headers });
  }

  /** Say that this request waits on a method that holds its caller. */
  private noteHeld(method: MethodDescriptor, request: Request): void {
    if (method.holds) this.heldRequests.add(request);
  }

  /** Which handler answers this request — the dispatch `handleRequest` measures. */
  private async route(
    request: Request, pathname: string, key: string, admission: RateLimitResult,
    remoteAddress?: string, node?: NodeJsonReply
  ): Promise<Response> {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return this.handleCorsPreflightRequest(request);
    }

    // Handle special endpoints — the three that reach services pass the
    // inbound gate, so a process that has begun stopping takes no new work.
    if (pathname === '/netron/invoke' && request.method === 'POST') {
      return this.throughTheGate(request, () => this.handleInvocationRequest(request, node));
    }

    if (pathname === '/netron/batch' && request.method === 'POST') {
      return this.throughTheGate(request, () => this.handleBatchRequest(request, key, admission));
    }

    if (pathname === '/netron/authenticate' && request.method === 'POST') {
      return this.throughTheGate(request, () => this.handleAuthenticateRequest(request));
    }

    if (pathname === '/health' && request.method === 'GET') {
      return this.handleHealthCheck(request);
    }

    if (pathname === '/metrics' && request.method === 'GET') {
      return await this.handleMetricsRequest(request);
    }

    if (pathname === '/openapi.json' && request.method === 'GET') {
      return await this.handleOpenAPIRequest(request);
    }

    // Custom routes (file serving, webhooks, etc.)
    if (this.options.customRoutes) {
      for (const routeHandler of this.options.customRoutes) {
        const customResponse = await routeHandler(request, Object.freeze({ remoteAddress }));
        if (customResponse) return customResponse;
      }
    }

    // No matching route
    const requestId = request.headers.get('X-Request-ID') || generateRequestId();
    return this.createErrorResponse(
      new TitanError({
        code: ErrorCode.NOT_FOUND,
        message: 'Not found',
        requestId,
      }),
      requestId,
      request
    );
  }

  /**
   * Pre-parse common headers to avoid repeated parsing
   */
  private parseCommonHeaders(request: Request) {
    return {
      contentType: request.headers.get('Content-Type'),
      authorization: request.headers.get('Authorization'),
      origin: request.headers.get('Origin'),
      requestId: request.headers.get('X-Request-ID'),
      traceId: request.headers.get('X-Trace-ID'),
      correlationId: request.headers.get('X-Correlation-ID'),
      spanId: request.headers.get('X-Span-ID'),
    };
  }

  /** Invoke and consume lazy results inside the same admitted identity/wrapper. */
  private executeInvocation(
    context: NetronMiddlewareContext,
    request: Request,
    handler: () => Promise<unknown>,
    check: () => void,
  ): Promise<unknown> {
    const methodName = context.methodName;
    if (!methodName) throw Errors.internal('Invocation method is missing');
    const requestHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => { requestHeaders[key.toLowerCase()] = value; });
    return runWithInvocationContext({
      serviceName: context.serviceName,
      methodName,
      transport: 'http',
      requestId: context.metadata.get('requestId') as string | undefined,
      signal: context.signal,
      deadline: context.deadline,
      auth: context.metadata.get('authContext') as AuthContext | undefined,
    }, () => {
      const auth = getCurrentInvocationContext()?.auth;
      if (auth) context.metadata.set('authContext', auth);
      const consume = async () => {
        check();
        const result = await handler();
        check();
        return isAsyncGenerator(result) ? this.collectAsyncGeneratorValues(result, check) : result;
      };
      const invoke = () => runWithTokenIssuanceContext(context.metadata, consume, { requestHeaders }) as Promise<unknown>;
      return this.options.invocationWrapper ? this.options.invocationWrapper(context.metadata, invoke) : invoke();
    });
  }

  /**
   * Handle simple invocation without middleware (fast-path)
   * This is called when no auth, CORS, or custom middleware is needed
   */
  private async handleSimpleInvocation(request: Request, message: HttpRequestMessage, started: number, node?: NodeJsonReply): Promise<Response> {
    try {
      // Get service descriptor
      const service = this.findService(message.service);
      if (!service) {
        throw new TitanError({
          code: ErrorCode.NOT_FOUND,
          message: `Service ${message.service} not found`,
        });
      }

      // Get method descriptor
      const method = service.methods.get(message.method);
      if (!method) {
        throw new TitanError({
          code: ErrorCode.NOT_FOUND,
          message: `Method ${message.method} not found in service ${message.service}`,
        });
      }
      this.noteHeld(method, request);
      const serviceName = getQualifiedName(service.name, service.version);

      // Create minimal handler context (no middleware)
      const metadata = new Map<string, unknown>();
      metadata.set('requestId', message.id);
      metadata.set('serviceName', serviceName);
      metadata.set('methodName', message.method);
      const context: NetronMiddlewareContext = {
        peer: this.netronPeer!,
        serviceName,
        methodName: message.method,
        input: message.input,
        metadata,
        timing: { start: performance.now(), middlewareTimes: new Map() },
      };
      const result = await this.invokeMethod(request, message, context, method, started, false);
      const serverTime = metadata.get('serverTime') as number;

      // Build minimal response
      const hints: {
        metrics?: { serverTime?: number };
        streaming?: boolean;
        cache?: { maxAge: number; tags: string[] };
      } = {
        metrics: { serverTime },
      };

      // Add cache hints if applicable
      const cacheHint = cacheHintFor(method);
      if (cacheHint) hints.cache = cacheHint;

      const response = createSuccessResponse(message.id, result, hints);

      // Minimal headers
      const responseHeaders = new Headers({
        'Content-Type': method.contract?.http?.contentType || 'application/json',
      });

      // OPTIMIZATION: Add proper caching headers for fast-path responses
      if (hints.cache) {
        const maxAgeSeconds = Math.floor(hints.cache.maxAge / 1000);
        responseHeaders.set('Cache-Control', `public, max-age=${maxAgeSeconds}`);
        const responseContent = safeStringify(result);
        const etag = this.generateETag(responseContent);
        responseHeaders.set('ETag', etag);
        if (hints.cache.tags?.length) {
          responseHeaders.set('X-Cache-Tags', hints.cache.tags.join(','));
        }

        // HTTP 304 Not Modified: Check If-None-Match header for conditional request
        const ifNoneMatch = request.headers.get('If-None-Match');
        if (ifNoneMatch && this.etagMatches(ifNoneMatch, etag)) {
          this.applyCorsHeaders(responseHeaders, request);
          return new Response(null, { status: 304, headers: responseHeaders });
        }
      } else {
        responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      }

      const customResponseHeaders = method.contract?.http?.responseHeaders;
      if (customResponseHeaders) {
        for (const [key, value] of Object.entries(customResponseHeaders)) {
          responseHeaders.set(key, value as string);
        }
      }

      // Apply CORS headers if needed
      this.applyCorsHeaders(responseHeaders, request);

      return invocationResponse(request, safeStringify(response), method.contract?.http?.status || 200, responseHeaders, node);
    } catch (error) {
      // Optimized error handling without middleware
      const titanError = error instanceof TitanError ? error : toTitanError(error);
      const httpError = mapToHttp(titanError);

      // This path logged NOTHING — not a refusal, not a 500.
      //
      // `handleInvocationRequest` records a 5xx as `error` and the witnessed
      // refusals as `warn`; this one is the same operation written twice, and
      // the second copy carried none of it. So a server fault on the fast
      // path (no auth manager, no PRE_INVOKE middleware — the shape a plain
      // service runs in) answered 500 to the caller and left the log empty.
      // Found while proving a 404 goes unrecorded: the fix to the other copy
      // did not reach this one, which is the usual way a one-directional fix
      // ends.
      // Business error code when available (e.g., "SESSION_EXPIRED"), the
      // HTTP status otherwise — for the log line and the response alike.
      const errorCode = (titanError.details as any)?.errorCode ?? String(httpError.status);

      if (this.netronPeer?.logger) {
        const logFields = {
          service: message.service,
          method: message.method,
          requestId: message.id,
          status: httpError.status,
          errorCode,
          error: titanError.message,
          // The same two fields the other copy carries, and the reason this
          // block exists at all. Teaching this path to log without them
          // repeated the very defect it was written to close, one level in:
          // the line appeared, said «An unexpected error occurred», and
          // still could not say what broke. `error:` is the MASK — the
          // sentence chosen so the wire reveals nothing — so a log line
          // holding only that is a log line about nothing.
          ...(httpError.status >= 500 && titanError.stack && { stack: titanError.stack }),
          // A database refusal's cause names the constraint or the value; the
          // masked sentence in `error` names neither.
          ...((httpError.status >= 500 || isDatabaseRefusal(errorCode)) && causeFields(titanError)),
          path: 'fast',
        };
        if (httpError.status >= 500) {
          this.netronPeer.logger.error(logFields, 'Netron error');
        } else if (isWitnessedRefusal(httpError.status, errorCode) || this.options.logging) {
          this.netronPeer.logger.warn(logFields, 'Netron error');
        }
      }

      const errorResponse = createErrorResponse(message.id, {
        code: errorCode,
        message: titanError.message,
        details: titanError.details,
      });

      const errorHeaders = new Headers({
        'Content-Type': 'application/json',
      });

      // Add headers from httpError
      if (httpError.headers) {
        for (const [key, value] of Object.entries(httpError.headers)) {
          errorHeaders.set(key, value);
        }
      }

      // Apply CORS headers if needed
      this.applyCorsHeaders(errorHeaders, request);

      return new Response(JSON.stringify(errorResponse), {
        status: httpError.status,
        headers: errorHeaders,
      });
    }
  }

  /**
   * Handle service invocation request with middleware pipeline
   * OPTIMIZATION: Added request timeout handling to prevent hanging requests
   */
  private async handleInvocationRequest(request: Request, node?: NodeJsonReply): Promise<Response> {
    const requestStartTime = performance.now();
    let message: HttpRequestMessage;

    try {
      message = await request.json();
    } catch (error) {
      if (error instanceof TitanError && error.code === ErrorCode.PAYLOAD_TOO_LARGE) throw error;
      // Log error if logger is available
      if (this.netronPeer?.logger) {
        this.netronPeer.logger.error({ error }, 'Failed to parse JSON request body');
      }
      const requestId = request.headers.get('X-Request-ID') || generateRequestId();
      return this.createErrorResponse(
        new TitanError({
          code: ErrorCode.BAD_REQUEST,
          message: 'Invalid JSON',
          requestId,
        }),
        requestId,
        request
      );
    }

    if (!isHttpRequestMessage(message)) {
      // Log error if logger is available
      if (this.netronPeer?.logger) {
        // The SHAPE, never the body — `input` is where a signin's password
        // is, and this is the branch a client with a wrong field name takes.
        this.netronPeer.logger.error(describeRequestShape(message), 'Invalid request format');
      }
      const requestId = request.headers.get('X-Request-ID') || generateRequestId();
      return this.createErrorResponse(
        new TitanError({
          code: ErrorCode.BAD_REQUEST,
          message: 'Invalid request format',
          requestId,
        }),
        requestId,
        request
      );
    }

    // Log incoming request if logging enabled
    if (this.options.logging && this.netronPeer?.logger) {
      this.netronPeer.logger.info(
        { service: message.service, method: message.method, requestId: message.id },
        'Netron request'
      );
    }

    // SECURITY (T#35): The fast-path skips the entire middleware
    // pipeline — including `NetronAuthMiddleware` and any other custom
    // middleware registered at PRE_INVOKE / POST_INVOKE. The old
    // predicate relied on three signals that all turned out to be
    // dangerously weak:
    //
    //   1. `hasAuth = headers.has('Authorization')`. Anonymous clients
    //      omit the header by definition — yet anonymous access is
    //      exactly what authn middleware is supposed to reject. Trusting
    //      the absence of a header as proof that auth isn't needed
    //      inverts the threat model.
    //   2. `hasCustomMiddleware = getMetrics().executions > 0`. This
    //      counter only increments AFTER the slow path has executed at
    //      least once, so the very first request a fresh server sees
    //      always took the fast path — bypassing every middleware
    //      including the one that's supposed to gate the request.
    //   3. The check looked at the pipeline counter rather than what's
    //      registered, so registering middleware but never running it
    //      (because every request bypassed it) created a stable steady
    //      state of "no auth ever runs."
    //
    // New rule: take the fast path ONLY when we can prove the pipeline
    // has nothing meaningful to do. That requires (a) no authentication
    // or authorization manager wired on the netron, and (b) no
    // middleware registered at the PRE_INVOKE or POST_INVOKE stages.
    // Stages PRE_PROCESS / POST_PROCESS host the trivial built-ins
    // (request-id, http-auth header extraction, compression) which are
    // safe to skip when there's no auth context to extract or response
    // to compress.
    const hasAuth = request.headers.has('Authorization');
    const hasOrigin = request.headers.has('Origin');
    const needsCors = this.options.cors && hasOrigin;
    const netron = this.netronPeer?.netron as INetronInternal | undefined;
    const hasNetronAuth = !!netron?.authenticationManager || !!netron?.authorizationManager;
    const hasInvocationMiddleware =
      this.globalPipeline.hasMiddleware(MiddlewareStage.PRE_INVOKE) ||
      this.globalPipeline.hasMiddleware(MiddlewareStage.POST_INVOKE);

    if (!hasAuth && !needsCors && !hasNetronAuth && !hasInvocationMiddleware) {
      const response = await this.handleSimpleInvocation(request, message, requestStartTime, node);
      // Log response if logging enabled
      if (this.options.logging && this.netronPeer?.logger) {
        const duration = Math.round(performance.now() - requestStartTime);
        this.netronPeer.logger.info(
          { service: message.service, method: message.method, duration, status: response.status },
          'Netron response'
        );
      }
      return response;
    }

    // Create middleware context - optimized: use for...in loop instead of Object.entries
    const requestContext = message.context || {};
    const metadata = new Map<string, unknown>();
    // Use for...in loop for better performance
    // Context is untrusted tracing data, never an extensible authority map.
    // Identity/tenant hints stay under requestContext; only credential validation
    // can create the native authContext consumed by authorization and RLS.
    const untrustedContext: HttpRequestContext = {};
    for (const key of ['traceId', 'spanId', 'userId', 'tenantId', 'metadata'] as const) {
      if (Object.prototype.hasOwnProperty.call(requestContext, key)) {
        Object.assign(untrustedContext, { [key]: requestContext[key] });
        if (key === 'traceId' || key === 'spanId') metadata.set(key, requestContext[key]);
      }
    }
    metadata.set('requestContext', untrustedContext);
    metadata.set('requestId', message.id);
    metadata.set('serviceName', message.service);
    metadata.set('methodName', message.method);

    // Add HTTP headers to metadata for HTTP middleware (e.g., CORS)
    request.headers.forEach((value, key) => {
      metadata.set(key.toLowerCase(), value);
    });

    const context: NetronMiddlewareContext & { output?: unknown; request?: Request } = {
      peer: this.netronPeer!,
      serviceName: message.service,
      methodName: message.method,
      input: message.input,
      metadata,
      timing: {
        start: performance.now(),
        middlewareTimes: new Map(),
      },
      request, // Add HTTP request for HTTP middleware
    };

    try {
      // Get service descriptor
      const service = this.findService(message.service);
      if (!service) {
        throw new TitanError({
          code: ErrorCode.NOT_FOUND,
          message: `Service ${message.service} not found`,
        });
      }

      Object.defineProperties(context, {
        transport: { value: 'http', enumerable: true },
        serviceTransports: { value: service.transports },
      });
      context.serviceName = getQualifiedName(service.name, service.version);
      metadata.set('serviceName', context.serviceName);

      // Get method descriptor
      const method = service.methods.get(message.method);
      if (!method) {
        throw new TitanError({
          code: ErrorCode.NOT_FOUND,
          message: `Method ${message.method} not found in service ${message.service}`,
        });
      }
      this.noteHeld(method, request);
      Object.defineProperty(context, 'memberTransports', { value: method.transports });

      // Surface the live service instance to PRE_INVOKE middleware.
      // NetronAuthMiddleware reads `@Public` decoration metadata via
      // `Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, proto, name)` —
      // without the instance, every protected method silently degrades
      // to anonymous because the middleware bails out at its "no service
      // instance in context" guard.
      if (service.instance) {
        context.metadata.set('serviceInstance', service.instance);
      }

      await this.invokeMethod(request, message, context, method, requestStartTime, true);

      // T#176 — Apply the configured token transport to any tokens the
      // handler issued/cleared via auth/token-issuance helpers. Cookie
      // mode emits Set-Cookie headers (queued in metadata, flushed to
      // responseHeaders below) and strips token fields from context.output;
      // bearer mode is a no-op and the body keeps its tokens.
      this.applyTokenTransport(context, request);

      // Build response with hints
      const hints: {
        metrics?: { serverTime?: number };
        streaming?: boolean;
        cache?: { maxAge: number; tags: string[] };
      } = {
        metrics: { serverTime: context.metadata.get('serverTime') as number | undefined },
      };

      // Add cache hints based on method contract
      if (method.contract?.http?.streaming) {
        hints.streaming = true;
      }

      const cacheHint = cacheHintFor(method);
      if (cacheHint) hints.cache = cacheHint;

      const response = createSuccessResponse(message.id, context.output, hints);

      // Apply response headers from contract
      const responseHeaders = new Headers({
        'Content-Type': method.contract?.http?.contentType || 'application/json',
      });

      // OPTIMIZATION: Add proper caching headers for cacheable responses
      // Expected improvement: 50-90% reduction in repeated requests for cached content
      if (hints.cache) {
        const maxAgeSeconds = Math.floor(hints.cache.maxAge / 1000);
        responseHeaders.set('Cache-Control', `public, max-age=${maxAgeSeconds}`);

        // Add ETag based on response content hash for cache validation
        const responseContent = safeStringify(context.output);
        const etag = this.generateETag(responseContent);
        responseHeaders.set('ETag', etag);

        // Add cache tags for targeted invalidation
        if (hints.cache.tags && hints.cache.tags.length > 0) {
          responseHeaders.set('X-Cache-Tags', hints.cache.tags.join(','));
        }

        // HTTP 304 Not Modified: Check If-None-Match header for conditional request
        const ifNoneMatch = request.headers.get('If-None-Match');
        if (ifNoneMatch && this.etagMatches(ifNoneMatch, etag)) {
          // Execute POST_PROCESS for any final header modifications
          await this.globalPipeline.execute(context, MiddlewareStage.POST_PROCESS);
          this.applyCorsHeaders(responseHeaders, request);

          // Log 304 response if logging enabled
          if (this.options.logging && this.netronPeer?.logger) {
            const duration = Math.round(performance.now() - requestStartTime);
            this.netronPeer.logger.info(
              { service: message.service, method: message.method, duration, status: 304 },
              'Netron 304 Not Modified'
            );
          }

          return new Response(null, { status: 304, headers: responseHeaders });
        }
      } else {
        // Default: no caching for dynamic responses
        responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      }

      const contractResponseHeaders = method.contract?.http?.responseHeaders;
      if (contractResponseHeaders) {
        for (const [key, value] of Object.entries(contractResponseHeaders)) {
          responseHeaders.set(key, value as string);
        }
      }

      // Execute POST_PROCESS middleware (final header injection, compression)
      await this.globalPipeline.execute(context, MiddlewareStage.POST_PROCESS);

      // T#176 — Flush queued Set-Cookie values from token-transport into
      // the live responseHeaders. Done AFTER POST_PROCESS so any custom
      // middleware ordering can still observe / amend the queue.
      this.flushIssuedSetCookies(context, responseHeaders);

      // Apply CORS headers if needed
      this.applyCorsHeaders(responseHeaders, request);

      // Log success response if logging enabled
      if (this.options.logging && this.netronPeer?.logger) {
        const duration = Math.round(performance.now() - requestStartTime);
        this.netronPeer.logger.info(
          { service: message.service, method: message.method, duration, status: method.contract?.http?.status || 200 },
          'Netron response'
        );
      }

      return invocationResponse(request, safeStringify(response), method.contract?.http?.status || 200, responseHeaders, node);
    } catch (error) {
      // Error handling through middleware
      // Optimization: fast-path for TitanError instances - avoid double conversion
      const titanError = error instanceof TitanError ? error : toTitanError(error);

      context.error = titanError;

      await this.globalPipeline.execute(context, MiddlewareStage.ERROR);

      // Map error to HTTP response format
      const httpError = mapToHttp(titanError);

      // Create error response payload
      // Use business error code when available, fall back to HTTP status
      const errorCode = (titanError.details as any)?.errorCode ?? String(httpError.status);
      const errorResponse = createErrorResponse(message.id, {
        code: errorCode,
        message: titanError.message,
        details: titanError.details,
      });

      // Build response headers with context information
      const errorHeaders = new Headers({
        'Content-Type': 'application/json',
      });

      // Add headers from httpError
      if (httpError.headers) {
        for (const [key, value] of Object.entries(httpError.headers)) {
          errorHeaders.set(key, value);
        }
      }

      // Apply CORS headers if needed
      this.applyCorsHeaders(errorHeaders, request);

      // T#70: server-side error logging policy.
      //
      // 5xx responses are ALWAYS logged at error level — they represent
      // server-side failures that operators MUST see. Pre-T#70 a stale
      // DI dep, an unhandled DB driver throw, or any other unexpected
      // crash returned a 500 to the client but left ZERO trace in
      // app.log / error.log unless the operator had opted in via
      // `options.logging`. Today's incident: user hit a 500 at
      // /shops/fitoshop, cascaded into forceLogout, and the daemon
      // logs had no record of what failed.
      //
      // 4xx responses stay opt-in via `options.logging` — they're
      // client errors (validation, auth, missing methods) and a chatty
      // production system can generate thousands per second, drowning
      // out the actually-actionable 5xx signal.
      if (this.netronPeer?.logger) {
        const duration = Math.round(performance.now() - requestStartTime);
        const logFields = {
          service: message.service,
          method: message.method,
          duration,
          status: httpError.status,
          errorCode,
          error: titanError.message,
          // Include stack on 5xx for post-incident triage. Pino's
          // serializer truncates safely at the default level.
          ...(httpError.status >= 500 && titanError.stack && { stack: titanError.stack }),
          // And the CAUSE, which is the only part that says what happened.
          //
          // `toTitanError` deliberately masks a driver or programming fault
          // behind a generic sentence — "An unexpected error occurred", "A
          // database error occurred" — so the wire does not carry schema
          // names, file paths or internal fields. It says three separate
          // times that this is safe because "the full error still travels as
          // `cause`, so server-side logs lose nothing".
          //
          // Server-side logs lost everything. This line took
          // `titanError.stack`, which is the stack of the WRAPPER: every 5xx
          // in the log read
          //
          //     error: An unexpected error occurred
          //     stack: TitanError: An unexpected error occurred
          //         at toTitanError (…/errors/factories.js:257)
          //         at HttpServer.handleInvocationRequest (…)
          //
          // — the masked sentence, then the masking function, and nothing
          // about the fault. Measured on the dev stand 2026-09-16 against a
          // `sendMessage` that answered 500: the log named the service, the
          // method and the duration, and could not say why.
          //
          // The masking is right and stays. What changes is that the thing
          // it promised to keep is now actually written down — for a database
          // refusal below 500 too, whose cause names the constraint.
          ...((httpError.status >= 500 || isDatabaseRefusal(errorCode)) && causeFields(titanError)),
        };
        if (httpError.status >= 500) {
          this.netronPeer.logger.error(logFields, 'Netron error');
        } else if (isWitnessedRefusal(httpError.status, errorCode) || this.options.logging) {
          // A refusal is not traffic tracing, and gating it on `logging`
          // (default false) meant nothing recorded it. Measured on the dev
          // stand 2026-09-22: `POST /netron/invoke` for a method that does
          // not exist answered 404 with `Method zzz_nonexistent not found in
          // service Auth`, and the app's log grew by ZERO bytes — no entry,
          // no mention of the probe's id. On a platform where every viewer
          // is authenticated, «who was refused, and for what» is the part
          // worth keeping; «who was served» is the part that would drown it.
          this.netronPeer.logger.warn(logFields, 'Netron error');
        }
      }

      return new Response(JSON.stringify(errorResponse), {
        status: httpError.status,
        headers: errorHeaders,
      });
    }
  }

  /**
   * Handle batch request
   */
  /**
   * Run ONE batched sub-request the way `/netron/invoke` runs a single
   * call: the same middleware context, the same PRE_PROCESS/PRE_INVOKE
   * stages, the same token-issuance frame and `invocationWrapper`.
   *
   * `/netron/batch` used to call `method.handler(...)` directly. No
   * pipeline meant no `NetronAuthMiddleware`, so a decorator-gated
   * method — which is every admin endpoint on this platform — executed
   * for anyone who could reach the port. Verified against a live
   * deployment before this change: an unauthenticated POST to
   * `/api/main/netron/batch`, through the public gateway, returned a
   * marketplace backend's full admin shop listing, while the identical
   * call to `/netron/invoke` answered 401. Both the parallel and the
   * sequential branch had it.
   *
   * The single-invoke path had already been fixed once for this class of
   * bug (T#35, a fast-path predicate that skipped the pipeline); the
   * batch path was never brought along.
   */
  private async invokeBatched(
    req: HttpRequestMessage,
    request: Request,
    fallbackContext: HttpRequestContext | undefined,
    setCookies: string[],
    started: number,
    previous?: Promise<unknown>,
  ): Promise<unknown> {
    const service = this.findService(req.service);
    const method = service?.methods.get(req.method);
    if (!service || !method) {
      throw NetronErrors.methodNotFound(req.service, req.method);
    }
    this.noteHeld(method, request);

    const requestContext = req.context || fallbackContext || {};
    const metadata = new Map<string, unknown>();
    // Context is untrusted tracing data, never an extensible authority map.
    // Identity/tenant hints stay under requestContext; only credential validation
    // can create the native authContext consumed by authorization and RLS.
    const untrustedContext: HttpRequestContext = {};
    for (const key of ['traceId', 'spanId', 'userId', 'tenantId', 'metadata'] as const) {
      if (Object.prototype.hasOwnProperty.call(requestContext, key)) {
        Object.assign(untrustedContext, { [key]: requestContext[key] });
        if (key === 'traceId' || key === 'spanId') metadata.set(key, requestContext[key]);
      }
    }
    metadata.set('requestContext', untrustedContext);
    metadata.set('requestId', req.id);
    metadata.set('serviceName', getQualifiedName(service.name, service.version));
    metadata.set('methodName', req.method);
    request.headers.forEach((value, key) => {
      metadata.set(key.toLowerCase(), value);
    });

    const context: NetronMiddlewareContext & { output?: unknown; request?: Request } = {
      peer: this.netronPeer!,
      serviceName: getQualifiedName(service.name, service.version),
      methodName: req.method,
      input: req.input,
      metadata,
      timing: { start: performance.now(), middlewareTimes: new Map() },
      request,
    };

    Object.defineProperties(context, {
      transport: { value: 'http', enumerable: true },
      serviceTransports: { value: service.transports },
      memberTransports: { value: method.transports },
    });

    // The auth middleware reads `@Public` metadata off the live instance;
    // without it every protected method degrades to anonymous.
    if (service.instance) {
      context.metadata.set('serviceInstance', service.instance);
    }

    await this.invokeMethod(request, req, context, method, started, true, previous);

    // The token transport, as on a single invoke. It was never applied here:
    // a handler that called `issueTokens()` inside a batch set no cookie and
    // had nothing stripped, under ANY transport. Measured on the sample dev
    // stand (2026-09-27): a cookie-mode `refreshAccessToken` sent through
    // `/netron/batch` answered 200 with the access and refresh tokens in the
    // body and no Set-Cookie. The server had already rotated, so the
    // browser kept a spent refresh cookie, and its next renewal would read as
    // reuse and burn the session.
    this.applyTokenTransport(context, request);
    const queued = context.metadata.get(TOKEN_ISSUANCE_METADATA_KEYS.setCookies) as string[] | undefined;
    if (queued) setCookies.push(...queued);

    return context.output;
  }

  private async handleBatchRequest(request: Request, key: string, receipt: RateLimitResult): Promise<Response> {
    const started = performance.now();
    let payload: unknown;
    let invalid = 'Invalid batch request format';
    try {
      payload = await request.json();
    } catch (error) {
      if (error instanceof TitanError && error.code === ErrorCode.PAYLOAD_TOO_LARGE) throw error;
      invalid = 'Invalid JSON';
    }
    const batchRequest = isHttpBatchRequest(payload) ? payload : undefined;
    if (!batchRequest) {
      const requestId = request.headers.get('X-Request-ID') || generateRequestId();
      return this.createErrorResponse(new TitanError({ code: ErrorCode.BAD_REQUEST, message: invalid, requestId }), requestId, request);
    }

    // One unit admitted the HTTP request before its body was read. Reserve
    // all remaining items before the first handler, including sequential
    // batches. A refused batch still paid for that single inbound request.
    if (batchRequest.requests.length > 1) {
      const admission = this.rateLimiter.consume(key, batchRequest.requests.length - 1, receipt);
      if (!admission.allowed) return this.createRateLimitResponse(admission, request);
    }

    // Initialize hints object separately to ensure TypeScript knows it's defined
    const batchHints = {
      successCount: 0,
      failureCount: 0,
      totalTime: 0,
    };

    const batchResponse: HttpBatchResponse = {
      id: batchRequest.id,
      responses: [],
      hints: batchHints,
    };

    const startTime = performance.now();
    // Set-Cookie values the items' token transport queued: a batch is one
    // response, so they travel on its headers, in the order the items
    // finished.
    const batchSetCookies: string[] = [];
    const parallel = batchRequest.options?.parallel !== false;
    const stopOnError = batchRequest.options?.stopOnError === true;

    if (parallel) {
      // Process in parallel
      const promises = batchRequest.requests.map(async (req) => {
        try {
          // Same execution path as a single invoke — see `invokeBatched`.
          const result = await this.invokeBatched(req, request, batchRequest.context, batchSetCookies, started);

          batchHints.successCount++;
          return {
            id: req.id,
            success: true,
            data: result,
          };
        } catch (error) {
          const titanError = error instanceof TitanError ? error : toTitanError(error);
          const errorMessage = titanError.message;
          const code = titanError.details?.errorCode ?? String(mapToHttp(titanError).status);

          // T#70: unconditional 5xx logging (parallel batch branch).
          // A batched 500 was previously silently returned — same
          // diagnostic blackhole as the single-invoke path.
          if (this.netronPeer?.logger && this.isServerError(code, titanError)) {
            this.netronPeer.logger.error(
              {
                service: req.service,
                method: req.method,
                errorCode: code,
                error: errorMessage,
                ...(error instanceof Error && error.stack && { stack: error.stack }),
                batchMode: 'parallel',
              },
              'Netron batch error'
            );
          }

          batchHints.failureCount++;
          return {
            id: req.id,
            success: false,
            error: { code, message: errorMessage, details: titanError.details },
          };
        }
      });

      batchResponse.responses = await Promise.all(promises);
    } else {
      // Process sequentially
      for (const req of batchRequest.requests) {
        try {
          // A timed-out handler can still be unwinding a transaction. Keep
          // the next item's own timer running while it waits for that work.
          const previous = this.interrupted.get(request)?.at(-1);
          const result = await this.invokeBatched(req, request, batchRequest.context, batchSetCookies, started, previous);

          batchHints.successCount++;
          batchResponse.responses.push({
            id: req.id,
            success: true,
            data: result,
          });
        } catch (error) {
          const titanError = error instanceof TitanError ? error : toTitanError(error);
          const errorMessage = titanError.message;
          const code = titanError.details?.errorCode ?? String(mapToHttp(titanError).status);

          // T#70: unconditional 5xx logging (sequential batch branch).
          if (this.netronPeer?.logger && this.isServerError(code, titanError)) {
            this.netronPeer.logger.error(
              {
                service: req.service,
                method: req.method,
                errorCode: code,
                error: errorMessage,
                ...(error instanceof Error && error.stack && { stack: error.stack }),
                batchMode: 'sequential',
              },
              'Netron batch error'
            );
          }

          batchHints.failureCount++;
          batchResponse.responses.push({
            id: req.id,
            success: false,
            error: { code, message: errorMessage, details: titanError.details },
          });

          if (stopOnError) {
            break;
          }
        }
      }
    }

    batchHints.totalTime = Math.round(performance.now() - startTime);

    const responseHeaders = new Headers({ 'Content-Type': 'application/json' });
    for (const value of batchSetCookies) responseHeaders.append('Set-Cookie', value);
    return new Response(safeStringify(batchResponse), { status: 200, headers: responseHeaders });
  }

  /**
   * Handle authenticate request
   */
  private async handleAuthenticateRequest(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-ID') || generateRequestId();

    try {
      const netron = this.netronPeer?.netron as INetronInternal | undefined;
      if (netron?.httpAuthSecurity?.authenticateEndpoint === 'disabled') {
        throw new TitanError({ code: ErrorCode.NOT_FOUND, message: 'Not found', requestId });
      }
      if (this.builtinAuthenticateOrigin) {
        const context: NetronMiddlewareContext & { request: Request } = {
          peer: this.netronPeer!,
          serviceName: 'Netron',
          methodName: 'authenticate',
          metadata: new Map(),
          timing: { start: performance.now(), middlewareTimes: new Map() },
          request,
        };
        await this.builtinAuthenticateOrigin(context, async () => {});
      }
      // Parse request body
      const body = await request.json();
      const credentials = body.credentials || body.params?.[0];

      if (!credentials) {
        return this.createErrorResponse(
          new TitanError({
            code: ErrorCode.BAD_REQUEST,
            message: 'Missing credentials parameter',
            requestId,
          }),
          requestId,
          request
        );
      }

      // Get authentication manager
      const authManager = netron?.authenticationManager;
      if (!authManager) {
        return this.createErrorResponse(
          new TitanError({
            code: ErrorCode.SERVICE_UNAVAILABLE,
            message: 'Authentication not configured',
            requestId,
          }),
          requestId,
          request
        );
      }

      // Perform authentication
      let result;
      if (credentials.token) {
        result = await authManager.validateToken(credentials.token);
      } else {
        result = await authManager.authenticate(credentials);
      }

      return new Response(
        JSON.stringify({
          id: body.id || generateUuidV7(),
          result,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        }
      );
    } catch (error: any) {
      const titanError = error instanceof TitanError ? error : toTitanError(error);
      // Create a new TitanError with requestId if it doesn't already have one
      const errorWithRequestId = titanError.requestId
        ? titanError
        : new TitanError({
            code: titanError.code,
            message: titanError.message,
            details: titanError.details,
            requestId,
            correlationId: titanError.correlationId,
            traceId: titanError.traceId,
            spanId: titanError.spanId,
          });
      return this.createErrorResponse(errorWithRequestId, requestId, request);
    }
  }

  /**
   * Handle health check.
   *
   * T#50 (security): the health endpoint is the ONE public surface
   * that must remain unauthenticated (Kubernetes liveness probes,
   * external monitoring). Therefore it MUST NOT reveal anything that
   * helps an attacker fingerprint the service. The pre-T#50 payload
   * shipped `version` AND `uptime` — both leak: `version` lets an
   * attacker pivot to known-vulnerable releases without probing
   * /openapi.json; `uptime` shows whether the server was recently
   * restarted (potentially after a deploy or under attack).
   *
   * The fix returns only `{ status }` — enough for a probe to
   * decide ready/not-ready, nothing more.
   */
  private handleHealthCheck(_request: Request): Response {
    const status = this.status === 'online' ? 200 : 503;
    return new Response(JSON.stringify({ status: this.status }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Validate a Bearer token via the wired AuthenticationManager.
   *
   * T#50 (security): the pre-T#50 `/metrics` and `/openapi.json`
   * handlers gated on `if (!authHeader)` — meaning ANY non-empty
   * Authorization header passed. `Authorization: anything` returned
   * a full service list + OpenAPI spec to unauthenticated callers.
   * This centralised helper actually invokes the AuthenticationManager
   * to verify the token. If no AuthenticationManager is wired the
   * endpoint denies by default — fail-closed.
   */
  private async validateBearerAuth(request: Request): Promise<boolean> {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader) return false;
    const token = extractBearerToken(authHeader);
    if (!token) return false;

    const netron = this.netronPeer?.netron as INetronInternal | undefined;
    const authManager = netron?.authenticationManager;
    if (!authManager) return false; // fail-closed: no validator wired

    try {
      const result = await authManager.validateToken(token);
      return !!(result && result.success && result.context);
    } catch {
      return false;
    }
  }

  /**
   * Standard 401 envelope used by introspection endpoints. The
   * response carries no internal detail beyond the `WWW-Authenticate`
   * challenge header — same body shape regardless of whether the
   * header was missing, malformed, or rejected by the validator.
   */
  private unauthorizedResponse(): Response {
    return new Response(
      JSON.stringify({
        error: { code: '401', message: 'Authentication required' },
      }),
      {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer',
        },
      }
    );
  }

  /**
   * Handle metrics request.
   *
   * T#50 (security): the endpoint exposes a service list, request
   * counters, and middleware metrics — all infrastructure-revealing
   * data. The pre-T#50 check `if (!authHeader)` was a no-op (any
   * header value passed). Now goes through `validateBearerAuth`
   * which actually verifies the token. Fail-closed when no
   * AuthenticationManager is wired.
   */
  private async handleMetricsRequest(request: Request): Promise<Response> {
    if (!(await this.validateBearerAuth(request))) {
      return this.unauthorizedResponse();
    }

    return new Response(
      JSON.stringify({
        server: {
          status: this.status,
          uptime: Date.now() - this.startTime,
          connections: this.connections.size,
        },
        requests: {
          total: this.metrics.totalRequests,
          active: this.metrics.activeRequests,
          errors: this.metrics.totalErrors,
          avgResponseTime: this.metrics.avgResponseTime,
        },
        services: Array.from(this.services.keys()),
        middleware: this.globalPipeline.getMetrics(),
        rateLimit: this.rateLimiter.getStats(),
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  /**
   * Handle OpenAPI specification request.
   *
   * T#50 (security): the spec describes every public method on every
   * service — a complete attack-surface map. Same pre-T#50 bug as
   * `/metrics`: any Authorization header value passed. Now requires
   * a validated Bearer token via `validateBearerAuth`.
   */
  private async handleOpenAPIRequest(request: Request): Promise<Response> {
    if (!(await this.validateBearerAuth(request))) {
      return this.unauthorizedResponse();
    }

    const spec: any = {
      openapi: '3.0.3',
      info: {
        title: 'Netron HTTP Services',
        version: '1.0.0',
        description: 'Auto-generated OpenAPI specification for Netron services',
      },
      servers: [
        {
          url: `http://${this.address}:${this.port}`,
          description: 'Current server',
        },
      ],
      paths: {},
      components: {
        schemas: {},
        securitySchemes: {},
      },
    };

    // Generate paths from service methods (RPC-style POST only)
    for (const [serviceName, service] of this.services) {
      for (const [methodName, method] of service.methods) {
        const httpConfig = method.contract?.http;
        const basePath = `/rpc/${serviceName}/${methodName}`;

        if (!spec.paths[basePath]) {
          spec.paths[basePath] = {};
        }

        const operation: any = {
          operationId: `${serviceName}_${methodName}`,
          summary: httpConfig?.openapi?.summary || method.description || `Invoke ${serviceName}.${methodName}`,
          description: httpConfig?.openapi?.description,
          tags: httpConfig?.openapi?.tags || [serviceName],
          deprecated: httpConfig?.openapi?.deprecated || method.deprecated,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  $ref: `#/components/schemas/${serviceName}_${methodName}_Input`,
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Successful response',
              content: {
                'application/json': {
                  schema: {
                    $ref: `#/components/schemas/${serviceName}_${methodName}_Output`,
                  },
                },
              },
            },
            '400': {
              description: 'Bad request - Invalid input or validation failed',
            },
            '404': {
              description: 'Service or method not found',
            },
            '500': {
              description: 'Internal server error',
            },
          },
        };

        // Store input schema
        if (method.contract?.input) {
          spec.components.schemas[`${serviceName}_${methodName}_Input`] = {
            ...this.zodSchemaToJsonSchema(method.contract.input),
            description: `Input for ${serviceName}.${methodName}`,
          };
        }

        // Store output schema
        if (method.contract?.output) {
          spec.components.schemas[`${serviceName}_${methodName}_Output`] = {
            ...this.zodSchemaToJsonSchema(method.contract.output),
            description: `Output for ${serviceName}.${methodName}`,
          };
        }

        // Add error schemas
        if (method.contract?.errors) {
          for (const [statusCode, errorSchema] of Object.entries(method.contract.errors)) {
            operation.responses[String(statusCode)] = {
              description: 'Error response',
              content: {
                'application/json': {
                  schema: {
                    $ref: `#/components/schemas/${serviceName}_${methodName}_Error${statusCode}`,
                  },
                },
              },
            };

            spec.components.schemas[`${serviceName}_${methodName}_Error${statusCode}`] = {
              ...this.zodSchemaToJsonSchema(errorSchema),
              description: `Error ${statusCode} for ${serviceName}.${methodName}`,
            };
          }
        }

        // RPC-style always uses POST
        spec.paths[basePath].post = operation;
      }
    }

    return new Response(JSON.stringify(spec, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  /**
   * Handle Node.js style request
   */
  private async handleNodeRequest(req: any, res: any): Promise<void> {
    // IncomingMessage.close also fires after a complete request. Only the
    // response distinguishes a vanished peer from a normal keep-alive read.
    const controller = new AbortController();
    const finish = () => res.removeListener('close', close);
    const close = () => {
      res.removeListener('finish', finish);
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', close);
    res.once('finish', finish);

    let request: Request | undefined;
    let node: NodeJsonReply | undefined;
    let admission: RateLimitResult | undefined;
    let response: Response;
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(', '));
      }
      const url = `http://${req.headers.host || 'localhost'}${req.url}`;
      // Retain headers for a correlated refusal even when the body cannot be read.
      let malformed = false;
      try {
        request = new Request(url, { method: req.method, headers, signal: controller.signal });
      } catch {
        // Invalid Host, target or method still spends ingress capacity.
        malformed = true;
        request = new Request('http://localhost/', { headers });
      }
      const key = this.rateLimiter.clientKey(request, req.socket.remoteAddress);
      admission = this.rateLimiter.consume(key);
      if (admission.allowed) {
        if (malformed) throw Errors.badRequest('Invalid HTTP request target or method');
        const body = await this.readNodeBody(req);
        if (res.destroyed || req.aborted || controller.signal.aborted) {
          this.rateLimiter.settle(admission, 499);
          return;
        }
        if (body && ['POST', 'PUT', 'PATCH'].includes(req.method)) {
          request = new Request(request, { body, signal: controller.signal });
        }
      } else {
        // Release incoming chunks without buffering or parsing a refused upload.
        req.resume();
      }
      node = { request };
      response = await this.dispatchRequest(request, key, admission, false, req.socket.remoteAddress, node);
    } catch (error) {
      // Node's HTTP listener does not await an async callback. A rejected body
      // read must become a transport refusal, never an unhandled rejection that
      // terminates the process. Do not destroy the socket before flushing 413.
      if (res.destroyed || req.aborted) {
        if (admission) this.rateLimiter.settle(admission, 499);
        res.destroy();
        return;
      }
      const titanError = error instanceof TitanError ? error : toTitanError(error);
      const errorRequest = request ?? new Request('http://localhost');
      response = this.createErrorResponse(
        titanError,
        errorRequest.headers.get('X-Request-ID') || generateRequestId(),
        errorRequest
      );
      if (admission) this.rateLimiter.settle(admission, response.status);
      // Closing the response while the sender is still uploading resets the
      // socket: fetch reports EPIPE/ECONNRESET instead of the 413 we just sent.
      // Discard the remainder without retaining chunks. Send the refusal now,
      // but defer a requested close until both HTTP directions have finished.
      const closeAfterDrain = !res.shouldKeepAlive;
      res.shouldKeepAlive = true;
      const drainTimeout = this.requestTimeoutMs > 0 ? this.requestTimeoutMs : this.DEFAULT_REQUEST_TIMEOUT;
      const deadline = setTimeout(() => req.destroy(), drainTimeout);
      deadline.unref();
      const drained = () => {
        clearTimeout(deadline);
        req.removeListener('end', drained);
        req.removeListener('close', drained);
        if (closeAfterDrain && req.complete && res.writableFinished) req.socket.end();
      };
      req.once('end', drained);
      req.once('close', drained);
      if (closeAfterDrain)
        res.once('finish', () => {
          if (req.complete) req.socket.end();
        });
      if (req.complete) drained();
      req.resume();
    }

    try {
      if (res.destroyed) {
        // A route may finish after its caller disconnected; no close event is
        // left to observe, so release its response producer immediately.
        void response.body?.cancel().catch(() => {});
        return;
      }
      // Convert Web API Response to Node.js response
      res.statusCode = response.status;
      // Set-Cookie requires special handling: a single response can carry
      // multiple Set-Cookie headers, but `res.setHeader('set-cookie', x)`
      // REPLACES rather than appends. And Headers.forEach() yields a
      // comma-joined string for Set-Cookie on some implementations, which
      // is wrong (commas are valid inside cookie values). Use the
      // standardized getSetCookie() accessor (Node 20+/undici) to fetch
      // the array form, then pass it to setHeader (Node's http server
      // expands array values into N separate header lines).
      const setCookies = (response.headers as any).getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }
      response.headers.forEach((value: string, key: string) => {
        if (key.toLowerCase() === 'set-cookie') return; // already emitted above
        res.setHeader(key, value);
      });

      if (node?.response === response && node.request === request && node.json !== undefined) {
        if (!res.write(Buffer.from(node.json))) await waitForDrain(res);
        if (!res.destroyed) res.end();
      } else if (response.body) {
        // Stream the response body to avoid buffering and preserve binary data
        const reader = response.body.getReader();
        let consumed = false;
        const cancel = () => {
          void reader.cancel().catch(() => {});
        };
        res.once('close', cancel);
        try {
          while (!res.destroyed) {
            const { done, value } = await reader.read();
            if (done) {
              consumed = true;
              if (!res.destroyed) res.end();
              break;
            }
            if (res.destroyed) break;
            if (!res.write(Buffer.from(value))) await waitForDrain(res);
          }
        } finally {
          res.removeListener('close', cancel);
          if (!consumed) cancel();
          reader.releaseLock();
        }
      } else {
        res.end();
      }
    } catch {
      // A client may disappear during response delivery. The listener still
      // must settle, and a partially written response cannot be replaced.
      res.destroy();
    }
  }

  /**
   * Read body from Node.js request
   * OPTIMIZATION: Uses Buffer.concat for better memory efficiency
   * Expected improvement: ~20% less memory allocations for large requests
   */
  private readNodeBody(req: any): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const maxSize = resolveMaxBodyBytes(this.options);
      let totalLength = 0;
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        reject(error);
      };
      const tooLarge = () => fail(oversizedRequest(maxSize));
      // Keep error/aborted listeners until this request is collected: draining
      // an over-limit body can itself be interrupted by the sender.
      req.on('error', fail);
      req.on('aborted', () => fail(new Error('Request body was interrupted')));
      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        totalLength += chunk.length;
        this.metrics.totalBytesReceived += chunk.length;
        if (totalLength > maxSize) {
          tooLarge();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, totalLength).toString('utf8'));
        chunks.length = 0;
      });
      // Refuse a declared oversize without allocating its payload. The catch
      // in handleNodeRequest drains input and flushes the refusal before close.
      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxSize) tooLarge();
    });
  }

  /**
   * Handle CORS preflight
   */
  private handleCorsPreflightRequest(request: Request): Response {
    const headers = new Headers();
    // Through the same matcher as every other response. This used to answer
    // `if (origin)` alone — so a server with no `cors` option at all told any
    // caller its origin was allowed, and only the absence of the actual
    // response headers stopped the browser acting on it.
    const origin = this.allowedOrigin(request);

    if (origin) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.append('Vary', 'Origin');
      headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
      const extra =
        typeof this.options.cors === 'object' && this.options.cors !== null
          ? ((this.options.cors as { allowedHeaders?: readonly string[] }).allowedHeaders ?? [])
          : [];
      headers.set('Access-Control-Allow-Headers', ['Content-Type', 'Authorization', ...extra].join(', '));
      headers.set('Access-Control-Max-Age', '86400');

      if (this.corsCredentials) {
        headers.set('Access-Control-Allow-Credentials', 'true');
      }
    }

    return new Response(null, { status: 204, headers });
  }

  /**
   * Create error response using consistent mapToHttp() helper
   */
  private createErrorResponse(error: TitanError, requestId: string, request: Request): Response {
    // Use consistent error mapping
    const httpError = mapToHttp(error);

    // Use business error code (e.g., "SESSION_EXPIRED", "TOKEN_EXPIRED") when available,
    // falling back to HTTP status. This allows clients to distinguish between different
    // auth failure scenarios (expired token vs revoked session) for correct recovery flow.
    const errorCode = (error.details as any)?.errorCode ?? String(httpError.status);

    const errorResponse = createErrorResponse(requestId, {
      code: errorCode,
      message: error.message,
      details: error.details,
    });

    const headers = new Headers({
      'Content-Type': 'application/json',
    });

    // Add headers from httpError
    if (httpError.headers) {
      for (const [key, value] of Object.entries(httpError.headers)) {
        headers.set(key, value);
      }
    }

    this.applyCorsHeaders(headers, request);

    return new Response(JSON.stringify(errorResponse), { status: httpError.status, headers });
  }

  /**
   * Create rate limit response with appropriate headers
   * SECURITY: Returns 429 Too Many Requests with standard rate limit headers
   */
  private createRateLimitResponse(result: RateLimitResult, request: Request): Response {
    const requestId = request.headers.get('X-Request-ID') || generateRequestId();

    const headers = new Headers({
      'Content-Type': 'application/json',
    });

    // Add rate limit headers
    const rateLimitHeaders = createRateLimitHeaders(result);
    rateLimitHeaders.forEach((value, key) => {
      headers.set(key, value);
    });

    // Apply CORS headers if needed
    this.applyCorsHeaders(headers, request);

    const response = {
      id: requestId,
      success: false,
      error: {
        code: '429',
        message: this.rateLimiter.message,
        details: rateLimitDetails(result),
      },
    };

    // Log rate limit if logging enabled
    if (this.options.logging && this.netronPeer?.logger) {
      this.netronPeer.logger.warn(
        { requestId, remaining: result.remaining, resetAt: result.resetAt },
        'Rate limit exceeded'
      );
    }

    return new Response(safeStringify(response), {
      status: 429,
      headers,
    });
  }

  /**
   * Handle errors that happened BEFORE a request became an RPC call — a
   * malformed body, an unknown route, a rejected origin.
   *
   * The shape here is deliberately NOT the RPC envelope, and the difference
   * matters to every client:
   *
   *   transport-level (this method): `{ error: true, message, code, timestamp }`
   *   RPC-level (`createErrorResponse`): `{ id, success: false, error: { code, message, details } }`
   *
   * So `body.error` is a BOOLEAN here and an OBJECT there, and a client reading
   * `body.error.code` gets `undefined` from this path. There are three
   * different defences against that in netron-browser alone — one parses
   * `code` when it is a string, one when it is a number, one takes it raw.
   *
   * `code` here is the HTTP status as a STRING, which is what a numeric
   * comparison downstream fails to match (omnitron's console hit exactly that:
   * one client path coerced it, another did not, and the un-coerced path
   * silently skipped its redirect on 401). The RPC path above prefers the
   * business code (`SESSION_EXPIRED`) and falls back to the same stringified
   * status.
   *
   * Left as it is on purpose: consumers have been written against both shapes,
   * and changing either is a wire-compatibility decision rather than a fix.
   */
  private handleError(error: any, request: Request): Response {
    // Optimization: fast-path for TitanError instances - avoid double conversion
    const titanError = error instanceof TitanError ? error : toTitanError(error);

    // Map error to HTTP response format
    const httpError = mapToHttp(titanError);

    // Build headers with CORS support
    const headers = new Headers({
      'Content-Type': 'application/json',
    });

    // Add headers from httpError
    if (httpError.headers) {
      for (const [key, value] of Object.entries(httpError.headers)) {
        headers.set(key, value);
      }
    }

    // Apply CORS headers using consolidated helper
    this.applyCorsHeaders(headers, request);

    return new Response(
      JSON.stringify({
        error: true,
        message: titanError.message,
        code: String(httpError.status),
        timestamp: Date.now(),
      }),
      { status: httpError.status, headers }
    );
  }

  /**
   * Update metrics using Exponential Moving Average (EMA)
   * OPTIMIZATION: O(1) time complexity vs O(n) for array-based averaging
   * Expected improvement: ~95% reduction in metrics overhead for high-traffic servers
   */
  private updateMetrics(startTime: number, status: number, probe: boolean, held = false): void {
    const duration = performance.now() - startTime;

    this.metrics.statusCounts.set(status, (this.metrics.statusCounts.get(status) || 0) + 1);
    if (probe) {
      this.metrics.probeRequests++;
      return;
    }
    if (status >= 500) this.metrics.totalErrors++;
    else if (status >= 400) this.metrics.clientErrors++;
    // A long poll's duration is how long nothing happened. In the window it
    // was the p95 of a whole application: 25 s, one per connected client.
    if (held) {
      this.metrics.heldRequests++;
      return;
    }
    this.latency.record(duration);

    // OPTIMIZATION: Use EMA instead of array-based average
    // EMA formula: new_avg = alpha * new_value + (1 - alpha) * old_avg
    // This gives more weight to recent values while being O(1) time/space
    if (this.metrics.responseTimeEma === 0) {
      // First sample - use as initial value
      this.metrics.responseTimeEma = duration;
    } else {
      this.metrics.responseTimeEma =
        this.metrics.responseTimeAlpha * duration + (1 - this.metrics.responseTimeAlpha) * this.metrics.responseTimeEma;
    }
    this.metrics.avgResponseTime = this.metrics.responseTimeEma;
  }

  /**
   * The traffic this server answered — what omnitron's daemon reads through
   * the process channel for `omnitron metrics` and the console.
   *
   * `requests` excludes probes, so a monitor polling `/health` every few
   * seconds is not reported as traffic; `latency` is the last minute's
   * (`LatencyWindow`), `null` when nothing finished in it.
   */
  getTrafficSnapshot(): HttpTrafficSnapshot {
    return {
      requests: this.metrics.totalRequests - this.metrics.probeRequests,
      serverErrors: this.metrics.totalErrors,
      clientErrors: this.metrics.clientErrors,
      probes: this.metrics.probeRequests,
      held: this.metrics.heldRequests,
      active: this.metrics.activeRequests,
      latency: this.latency.snapshot(),
    };
  }

  /**
   * Initiate graceful shutdown with connection draining
   * OPTIMIZATION: Allows in-flight requests to complete before closing
   * Expected improvement: Zero dropped requests during graceful shutdown
   */
  async drain(timeoutMs: number = 30000): Promise<void> {
    if (this.isDraining) {
      return this.drainPromise!;
    }

    this.isDraining = true;
    this.status = 'draining';

    this.drainPromise = (async () => {
      const startTime = Date.now();
      const checkInterval = 100;

      // Wait for active requests to complete
      while (this.metrics.activeRequests + this.finishing > 0 && Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, checkInterval));
      }

      if (this.metrics.activeRequests + this.finishing > 0 && this.netronPeer?.logger) {
        this.netronPeer.logger.warn(
          { activeRequests: this.metrics.activeRequests, finishing: this.finishing, elapsed: Date.now() - startTime },
          'Drain timeout reached with active requests still pending'
        );
      }
    })();

    return this.drainPromise;
  }

  /**
   * Close the server with graceful shutdown
   * OPTIMIZATION: Implements connection draining for zero-downtime deployments
   * and adds runtime-specific port release delays to prevent EADDRINUSE errors
   */
  async close(): Promise<void> {
    if (this.server) {
      const runtime = detectRuntime();

      // OPTIMIZATION: Initiate graceful drain before closing
      // This allows in-flight requests to complete — unless the application
      // already drained the inbound gate up to its own ceiling: waiting again
      // here added five seconds to every stop that had a call hanging.
      if (!this.netronPeer?.netron?.inbound?.isDraining) await this.drain(5000);

      // Log warning if we're forcing close with active requests
      if (this.metrics.activeRequests > 0 && this.netronPeer?.logger) {
        this.netronPeer.logger.warn(
          { activeRequests: this.metrics.activeRequests },
          'Forcing server close with active requests still pending'
        );
      }

      if (runtime === 'bun') {
        this.server.stop();
        // CRITICAL FIX: Add delay for Bun to release port (100ms)
        await new Promise((resolve) => setTimeout(resolve, 100));
      } else if (runtime === 'deno') {
        await this.server.shutdown();
        // CRITICAL FIX: Add delay for Deno to release port (100ms)
        await new Promise((resolve) => setTimeout(resolve, 100));
      } else {
        // Node.js
        await new Promise<void>((resolve) => {
          this.server.close(() => resolve());
          // `close()` alone waits for every open socket — a hung request's
          // included, forever — which held the whole stop past any drain
          // ceiling. What the drain did not finish is cut here.
          this.server.closeAllConnections?.();
        });
        // CRITICAL FIX: Add delay for Node.js to release port (200ms)
        // Node.js needs more time to properly release the port
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      this.server = null;
    }

    // A closed server holds no port. Keeping the last bound one would make
    // `port` report an address nothing is listening on, and a restart with
    // `port: 0` would report the previous run's port instead of the new one.
    this.boundPort = undefined;

    this.connections.clear();
    this.isDraining = false;
    this.drainPromise = null;
    this.status = 'offline';

    // SECURITY: Clean up rate limiter resources
    if (!this.options.requestLimiter) this.rateLimiter.destroy();

    this.emit('close');
  }

  /**
   * Broadcast to all connections (not applicable for HTTP)
   */
  async broadcast(data: Buffer | ArrayBuffer): Promise<void> {
    // Broadcast is not supported in HTTP transport - silently ignore
    // HTTP is request-response based, not connection-oriented
    if (this.netronPeer?.logger) {
      this.netronPeer.logger.debug('Broadcast attempted on HTTP transport - ignored (not supported)');
    }
  }

  /**
   * Get server metrics
   */
  getMetrics(): ServerMetrics & any {
    const uptime = Date.now() - this.metrics.startTime;
    const errorRate = this.metrics.totalRequests > 0 ? this.metrics.totalErrors / this.metrics.totalRequests : 0;

    return {
      activeConnections: this.connections.size,
      totalConnections: this.metrics.totalRequests,
      totalBytesSent: this.metrics.totalBytesSent,
      totalBytesReceived: this.metrics.totalBytesReceived,
      uptime,
      // Extended metrics
      totalRequests: this.metrics.totalRequests,
      activeRequests: this.metrics.activeRequests,
      totalErrors: this.metrics.totalErrors,
      errorRate,
      avgResponseTime: this.metrics.avgResponseTime,
      statusCounts: Object.fromEntries(this.metrics.statusCounts),
      // Rate limiter stats
      rateLimit: this.rateLimiter.getStats(),
    };
  }

  /**
   * T#176 — Apply the configured ITokenTransport to any tokens the
   * service handler issued or cleared. Mutates `context.output` (strips
   * sensitive token fields in cookie mode) and queues Set-Cookie values
   * in metadata for later flush into responseHeaders.
   *
   * This is a no-op when:
   *  - the netron has no token transport (anonymous-only deployments);
   *  - the handler didn't call issueTokens()/clearTokens();
   *  - or the transport is bearer (bearer.issue() returns no Set-Cookie
   *    and no stripFromBody, so nothing happens).
   *
   * `request` is handed to the transport: a composite answers a browser by
   * cookie and everyone else by body, and only the request says which.
   */
  private applyTokenTransport(context: NetronMiddlewareContext & { output?: unknown }, request: Request): void {
    const issued = context.metadata.get(TOKEN_ISSUANCE_METADATA_KEYS.issued) as IssuedTokens | undefined;
    const cleared = context.metadata.get(TOKEN_ISSUANCE_METADATA_KEYS.cleared) === true;
    if (!issued && !cleared) return;

    const netron = this.netronPeer?.netron as INetronInternal | undefined;
    const transport = netron?.tokenTransport;
    if (!transport) return;

    // Collect Set-Cookie strings — they're applied to the live
    // responseHeaders in flushIssuedSetCookies() AFTER all POST_PROCESS
    // middleware (compression, custom headers) has run.
    const existing = context.metadata.get(TOKEN_ISSUANCE_METADATA_KEYS.setCookies) as string[] | undefined;
    const collected: string[] = existing ? [...existing] : [];

    const adapter: TokenIssueResponse = {
      appendHeader(name, value) {
        // We only care about Set-Cookie here; any other header a custom
        // transport wants to set could be supported by extending this
        // shim later, but the public ITokenTransport contract today
        // only emits Set-Cookie.
        if (name.toLowerCase() === 'set-cookie') collected.push(value);
      },
    };

    if (issued) {
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const result = transport.issue(adapter, issued, { headers, url: request.url });
      if (result.stripFromBody && context.output && typeof context.output === 'object' && context.output !== null) {
        // Strip the listed fields from the response body BEFORE
        // createSuccessResponse wraps it. We mutate in-place because
        // POST_INVOKE may have stored aliases elsewhere; deleting on
        // the same reference ensures every alias sees the strip.
        for (const field of result.stripFromBody) {
          delete (context.output as Record<string, unknown>)[field];
        }
      }
    }
    if (cleared) {
      transport.clear(adapter);
    }

    if (collected.length > 0) {
      context.metadata.set(TOKEN_ISSUANCE_METADATA_KEYS.setCookies, collected);
    }
  }

  /**
   * T#176 — Append queued Set-Cookie values from token-transport into the
   * live Headers object before the Response is constructed. Headers.append
   * preserves multi-value semantics (Set-Cookie is the canonical example).
   */
  private flushIssuedSetCookies(context: NetronMiddlewareContext, responseHeaders: Headers): void {
    const queued = context.metadata.get(TOKEN_ISSUANCE_METADATA_KEYS.setCookies) as string[] | undefined;
    if (!queued || queued.length === 0) return;
    for (const value of queued) {
      responseHeaders.append('Set-Cookie', value);
    }
  }

  /**
   * Generate ETag for response content
   * OPTIMIZATION: Uses fast FNV-1a hash for cache validation
   * Expected improvement: Enables 304 Not Modified responses, reducing bandwidth
   */
  private generateETag(content: string): string {
    // FNV-1a hash - fast and good distribution for ETag purposes
    let hash = 2166136261; // FNV offset basis
    for (let i = 0; i < content.length; i++) {
      hash ^= content.charCodeAt(i);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    // Return as weak ETag (W/ prefix) since JSON serialization may vary
    return `W/"${(hash >>> 0).toString(16)}"`;
  }

  /**
   * Compare If-None-Match header with server ETag
   * Supports HTTP ETag matching semantics:
   * - "*" matches any ETag
   * - Comma-separated list of ETags
   * - Weak ETag comparison (ignores W/ prefix)
   *
   * @param ifNoneMatch - Value from If-None-Match header
   * @param serverETag - Server-generated ETag
   * @returns true if ETags match (client cache is valid)
   */
  private etagMatches(ifNoneMatch: string, serverETag: string): boolean {
    // "*" matches any ETag
    if (ifNoneMatch === '*') {
      return true;
    }

    // Normalize ETags for comparison (strip W/ prefix for weak comparison)
    const normalizeETag = (etag: string): string => {
      const trimmed = etag.trim();
      // Remove W/ prefix if present (weak comparison)
      if (trimmed.startsWith('W/')) {
        return trimmed.slice(2);
      }
      return trimmed;
    };

    const normalizedServer = normalizeETag(serverETag);

    // Parse comma-separated list of ETags
    const clientETags = ifNoneMatch.split(',').map(normalizeETag);

    return clientETags.some((clientETag) => clientETag === normalizedServer);
  }

  /** Each batch member owns its timer. Waiting in a sequential batch counts
   * against the original request budget, just like parsing and middleware. */
  private async invokeMethod(
    request: Request,
    message: HttpRequestMessage,
    context: NetronMiddlewareContext & { output?: unknown },
    method: MethodDescriptor,
    started: number,
    middleware: boolean,
    previous?: Promise<unknown>,
  ): Promise<unknown> {
    const timeout = Math.min(limitHttpTimeout(this.requestTimeoutMs, message.hints?.timeout), 2_147_483_647);
    const deadline = timeout > 0 ? started + timeout : undefined;
    const controller = new AbortController();
    const signal = controller.signal;
    Object.defineProperties(context, { signal: { value: signal }, deadline: { value: deadline } });

    let rejectCancellation!: (error: TitanError) => void;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const interrupt = () => {
      if (signal.aborted) return;
      const error = new TitanError({
        code: ErrorCode.REQUEST_TIMEOUT,
        message: request.signal.aborted ? 'Request interrupted' : `Request timed out after ${timeout}ms`,
        requestId: message.id,
      });
      // An abort listener can synchronously resolve or reject the handler.
      // Settle the transport first so it cannot publish that late response.
      rejectCancellation(error);
      controller.abort(error);
    };
    const check = () => {
      if (request.signal.aborted || (deadline !== undefined && performance.now() >= deadline)) interrupt();
      signal.throwIfAborted();
    };
    const run = async () => {
      if (previous) await Promise.allSettled([previous]);
      check();
      if (middleware) {
        await this.globalPipeline.execute(context, MiddlewareStage.PRE_PROCESS);
        check();
        await this.globalPipeline.execute(context, MiddlewareStage.PRE_INVOKE);
        check();
      }
      const input = this.validateMethodInput(message.input, method.contract);
      context.input = input;
      const handlerContext: MethodHandlerContext = {
        context: message.context, hints: message.hints, request, middleware: context,
      };
      const methodStart = performance.now();
      const result = await this.executeInvocation(context, request, () => method.handler(input, handlerContext), check);
      check();
      context.output = result;
      context.result = result;
      context.metadata.set('serverTime', Math.round(performance.now() - methodStart));
      if (middleware) {
        await this.globalPipeline.execute(context, MiddlewareStage.POST_INVOKE);
        check();
      }
      return context.output;
    };
    request.signal.addEventListener('abort', interrupt, { once: true });
    if (request.signal.aborted) interrupt();
    const timer = deadline === undefined ? undefined : setTimeout(interrupt, Math.ceil(deadline - performance.now()));
    const work = run();
    try {
      return await Promise.race([cancellation, work]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      request.signal.removeEventListener('abort', interrupt);
      if (signal.aborted) {
        const pending = this.interrupted.get(request);
        if (pending) pending.push(work);
        else this.interrupted.set(request, [work]);
      }
    }
  }

  /**
   * The origin this request may be answered as, or `null`.
   *
   * `cors: true` reflects whatever arrived — the behaviour every caller has
   * today, and only safe where something in front already refuses foreign
   * origins. `{ origin }` restricts it.
   *
   * Both emitters go through here. They did not before: `applyCorsHeaders`
   * checked `options.cors` and the preflight handler did not, so a server with
   * CORS off still answered `OPTIONS` with
   * `Access-Control-Allow-Origin: <whatever you sent>`.
   */
  private allowedOrigin(request: Request): string | null {
    const origin = request.headers.get('Origin');
    if (!origin || !this.options.cors) return null;

    const policy = this.options.cors;
    if (policy === true) return origin;

    const allow = (policy as { origin?: unknown }).origin ?? true;
    // `'*'` is how CORS spells reflect-any, and it is a third spelling the
    // matcher has to know: compared as a literal it matches no real origin, so
    // a server configured `origin: '*'` would have answered nobody.
    if (allow === true || allow === '*') return origin;
    if (allow === false) return null;
    if (typeof allow === 'string') return allow === origin ? origin : null;
    if (Array.isArray(allow)) return allow.includes(origin) ? origin : null;
    if (allow instanceof RegExp) return allow.test(origin) ? origin : null;
    // `CorsOptions.origin` also allows a predicate — `true` means "this one is
    // allowed", a string means "answer as this origin instead". Both forms are
    // in the type, so both are handled; a matcher that quietly returned null
    // for a shape its own type permits is a gate that refuses what the
    // deployment configured.
    if (typeof allow === 'function') {
      const verdict = (allow as (o: string | undefined) => boolean | string)(origin);
      if (verdict === true) return origin;
      if (typeof verdict === 'string') return verdict;
      return null;
    }
    return null;
  }

  /** Whether this server may answer with credentials. */
  private get corsCredentials(): boolean {
    const policy = this.options.cors;
    return typeof policy === 'object' && policy !== null && (policy as { credentials?: boolean }).credentials === true;
  }

  /**
   * Apply CORS headers to response headers
   * Consolidated from 4 duplicate implementations
   */
  private applyCorsHeaders(headers: Headers, request: Request): void {
    const origin = this.allowedOrigin(request);
    if (!origin) return;
    headers.set('Access-Control-Allow-Origin', origin);
    // `Vary`, because the answer depends on the request's Origin — without it
    // a shared cache can serve one origin's response to another.
    headers.append('Vary', 'Origin');
    if (this.corsCredentials) {
      headers.set('Access-Control-Allow-Credentials', 'true');
    }
  }

  /**
   * T#70: classifier for "this error is a server fault, log it
   * unconditionally". The catch sites in the batch handler don't
   * compute httpError.status (mapToHttp is single-invoke-only), so
   * we infer 5xx from the code string + the underlying TitanError.
   *
   * Conservative: anything that looks like a 5xx status code OR a
   * TitanError with a 5xx-typed `code` field counts. We err on the
   * side of MORE logging — a stray warn-level event is far cheaper
   * than a silent 500 that costs an operator an hour of triage.
   */
  private isServerError(code: string, titanError: TitanError | null): boolean {
    // Numeric HTTP code form ("500", "502", "503", "504", "507"…).
    if (/^5\d{2}$/.test(code)) return true;
    // String error code forms emitted by the typed error library.
    if (
      code === 'INTERNAL_SERVER_ERROR' ||
      code === 'BAD_GATEWAY' ||
      code === 'SERVICE_UNAVAILABLE' ||
      code === 'GATEWAY_TIMEOUT' ||
      code === 'INTERNAL' ||
      code === 'UNKNOWN'
    ) {
      return true;
    }
    // TitanError carries its own typed code that might already be a
    // 5xx — check that as the final fallback.
    if (titanError) {
      const tcode = String((titanError as { code?: unknown }).code ?? '');
      if (/^5\d{2}$/.test(tcode)) return true;
    }
    return false;
  }

  /**
   * Create method handler context
   * Consolidated from 4 duplicate implementations in batch and invocation handlers
   */
  private createMethodHandlerContext(
    message: {
      id: string;
      service: string;
      method: string;
      input: unknown;
      context?: HttpRequestContext;
      hints?: HttpRequestHints;
    },
    request: Request,
    options?: { batchRequest?: boolean }
  ): MethodHandlerContext {
    const metadata = new Map<string, unknown>();
    metadata.set('requestId', message.id);

    if (options?.batchRequest) {
      metadata.set('batchRequest', true);
    }

    return {
      context: message.context,
      hints: message.hints,
      request,
      middleware: {
        peer: this.netronPeer!,
        serviceName: message.service,
        methodName: message.method,
        input: message.input,
        metadata,
        timing: { start: performance.now(), middlewareTimes: new Map() },
      },
    };
  }

  /**
   * Collect all values from an async generator into an array with size limit protection.
   *
   * HTTP transport doesn't support true streaming, so async generators are collected
   * into arrays before being sent in the response. This method enforces a configurable
   * size limit to prevent memory exhaustion attacks from unbounded generators.
   *
   * @param generator - The async generator to collect from
   * @returns Array of all values from the generator
   * @throws TitanError with code PAYLOAD_TOO_LARGE when the limit is exceeded
   *
   * @example
   * ```typescript
   * // Configure limit via server options
   * const server = new HttpServer({
   *   maxAsyncGeneratorItems: 5000  // Default: 10000
   * });
   *
   * // Generator that exceeds limit will throw
   * async function* infiniteGenerator() {
   *   let i = 0;
   *   while (true) yield i++;
   * }
   * // Throws: "Async generator exceeded maximum item limit (10000 items)"
   * ```
   */
  private async collectAsyncGeneratorValues(generator: AsyncGenerator<unknown>, check: () => void): Promise<unknown[]> {
    // DEFENSIVE: Validate generator exists and is an async generator
    if (!generator || !isAsyncGenerator(generator)) {
      this.netronPeer?.logger?.warn(
        { generatorType: typeof generator },
        'Invalid async generator - returning empty array'
      );
      return [];
    }

    const values: unknown[] = [];
    const limit = this.maxAsyncGeneratorItems;

    try {
      // Collect values from the generator with size limit enforcement
      for await (const value of generator) {
        check();
        // SECURITY: Check limit before adding to prevent memory exhaustion attacks
        if (values.length >= limit) {
          // Log the security event
          this.netronPeer?.logger?.warn(
            { limit, collectedSoFar: values.length },
            'Async generator exceeded maximum item limit - aborting collection'
          );

          // Throw TitanError to provide clear feedback about the limit
          throw new TitanError({
            code: ErrorCode.PAYLOAD_TOO_LARGE,
            message: `Async generator exceeded maximum item limit (${limit} items). Configure 'maxAsyncGeneratorItems' option to increase the limit if needed.`,
            details: {
              limit,
              collected: values.length,
              hint: 'Consider using pagination, streaming over WebSocket, or increasing maxAsyncGeneratorItems',
            },
          });
        }
        values.push(value);
      }
      return values;
    } catch (error) {
      // Re-throw TitanErrors (including our limit exceeded error)
      if (error instanceof TitanError) {
        throw error;
      }

      // Log other errors but return partial results rather than failing the entire request
      this.netronPeer?.logger?.error(
        { error, collectedSoFar: values.length },
        'Error iterating async generator - returning partial results'
      );
      return values;
    }
  }

  /**
   * Validate method input against contract
   * Consolidated from 2 duplicate implementations
   * @returns The validated and transformed input (with defaults applied), or original input if no validation
   */
  /**
   * Validate method input against contract.
   *
   * Delegates to the shared helper. This was a forty-line private copy of it,
   * and the copy is what every dispatch path actually called while the shared
   * one sat exported and unused — so a fix applied to either was invisible to
   * the other.
   */
  private validateMethodInput(input: unknown, contract?: MethodContract): unknown {
    return validateInputAgainstContract(input, contract, this.netronPeer?.logger);
  }

  /**
   * Convert Zod schema to JSON Schema for OpenAPI
   */
  private zodSchemaToJsonSchema(schema: unknown): Record<string, unknown> {
    try {
      // Use zod-to-json-schema library to convert
      const jsonSchema = zodToJsonSchema(schema as any, {
        target: 'openApi3',
        $refStrategy: 'none', // Inline all definitions
      });

      // Return the schema without the $schema property
      const { $schema: _$schema, ...rest } = jsonSchema as any;
      return rest;
    } catch (_error) {
      // If conversion fails, return a generic object schema
      return {
        type: 'object',
        description: 'Schema conversion failed',
      };
    }
  }
}
