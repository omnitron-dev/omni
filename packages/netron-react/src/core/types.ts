/**
 * Core type definitions for @omnitron-dev/netron-react
 */

import type { AuthenticationClient, NetronError } from '@omnitron-dev/netron-browser';
import type { QueryLimits } from '../cache/query-scheduler.js';

// ============================================================================
// Query Types
// ============================================================================

/**
 * Unique identifier for a query
 */
export type QueryKey = readonly unknown[];

/**
 * Query status
 */
export type QueryStatus = 'idle' | 'loading' | 'success' | 'error';

/**
 * Mutation status
 */
export type MutationStatus = 'idle' | 'loading' | 'success' | 'error';

/**
 * Retry configuration
 */
export interface RetryConfig {
  /** Number of retry attempts */
  attempts: number;
  /** Initial delay in ms */
  initialDelay?: number;
  /** Maximum delay in ms */
  maxDelay?: number;
  /** Backoff multiplier */
  backoff?: 'exponential' | 'linear' | 'constant';
  /** Custom retry condition */
  retryCondition?: (error: Error, attempt: number) => boolean;
}

/**
 * Query options
 */
export interface QueryOptions<TData = unknown, TError = NetronError> {
  /** Unique query key */
  queryKey: QueryKey;
  /** Function to fetch data */
  queryFn: (context: QueryFunctionContext) => Promise<TData>;
  /** Time in ms before data is considered stale */
  staleTime?: number;
  /** Time in ms to keep unused data in cache */
  cacheTime?: number;
  /** Enable/disable the query */
  enabled?: boolean;
  /** Refetch on window focus */
  refetchOnWindowFocus?: boolean;
  /** Refetch on reconnect */
  refetchOnReconnect?: boolean;
  /** Refetch interval in ms */
  refetchInterval?: number | false;
  /** Keep interval refetches running while the document is hidden. Defaults to false. */
  refetchIntervalInBackground?: boolean;
  /** Retry configuration */
  retry?: number | boolean | RetryConfig;
  /** Retry delay function */
  retryDelay?: number | ((attempt: number, error: TError) => number);
  /** Success callback */
  onSuccess?: (data: TData) => void;
  /** Error callback */
  onError?: (error: TError) => void;
  /** Settled callback */
  onSettled?: (data: TData | undefined, error: TError | null) => void;
  /** Data selector/transformer */
  select?: (data: TData) => unknown;
  /** Placeholder data while loading */
  placeholderData?: TData | (() => TData | undefined);
  /** Initial data */
  initialData?: TData | (() => TData);
  /** Initial data updated timestamp */
  initialDataUpdatedAt?: number;
  /** Use React Suspense */
  suspense?: boolean;
  /** Use Error Boundary */
  useErrorBoundary?: boolean | ((error: TError) => boolean);
  /** Keep showing the previous key's data while a new queryKey loads (instead
   *  of blanking to the loading state). The result's `isPreviousData` is true
   *  while the carried-over data is displayed. */
  keepPreviousData?: boolean;
}

/** Only disabled observers can subscribe without providing a reader. */
export type QueryObserverOptions<TData = unknown, TError = NetronError> =
  | QueryOptions<TData, TError>
  | (Omit<QueryOptions<TData, TError>, 'queryFn'> & { enabled: false; queryFn?: never });

/**
 * Query function context
 */
export interface QueryFunctionContext {
  queryKey: QueryKey;
  signal: AbortSignal;
  pageParam?: unknown;
}

/** Evidence of a shared read, local to this client, query scope and cache key. */
export interface QueryRead {
  /** Last accepted read, or zero before the first. A local write never advances it. */
  lastReadRevision: number;
  /** The current value still comes from a successful read. Never an authorization grant. */
  isReadConfirmed: boolean;
}

export interface QueryResult<TData = unknown, TError = NetronError> extends QueryRead {
  /** The query data */
  data: TData | undefined;
  /** Error if query failed */
  error: TError | null;
  /** Query status */
  status: QueryStatus;
  /** Is initial loading */
  isLoading: boolean;
  /** Is error state */
  isError: boolean;
  /** Is success state */
  isSuccess: boolean;
  /** Is idle state */
  isIdle: boolean;
  /** Is currently fetching (including background) */
  isFetching: boolean;
  /** Is refetching */
  isRefetching: boolean;
  /** Is data stale */
  isStale: boolean;
  /** True when `keepPreviousData` is carrying over a prior key's data while the
   *  current queryKey is still loading. */
  isPreviousData: boolean;
  /** Last data update timestamp */
  dataUpdatedAt: number;
  /** Last error update timestamp */
  errorUpdatedAt: number;
  /** Refetch function */
  refetch: () => Promise<QueryResult<TData, TError>>;
  /** Remove query from cache */
  remove: () => void;
}

// ============================================================================
// Mutation Types
// ============================================================================

/**
 * Mutation options
 */
export interface MutationOptions<TData = unknown, TError = NetronError, TVariables = unknown, TContext = unknown> {
  /** Mutation function */
  mutationFn: (variables: TVariables) => Promise<TData>;
  /** Mutation key for tracking */
  mutationKey?: QueryKey;
  /** Called before mutation */
  onMutate?: (variables: TVariables) => Promise<TContext> | TContext;
  /** Called on success */
  onSuccess?: (data: TData, variables: TVariables, context: TContext) => void | Promise<void>;
  /** Called on error */
  onError?: (error: TError, variables: TVariables, context: TContext | undefined) => void | Promise<void>;
  /** Called when settled (success or error) */
  onSettled?: (
    data: TData | undefined,
    error: TError | null,
    variables: TVariables,
    context: TContext | undefined
  ) => void | Promise<void>;
  /** Retry configuration */
  retry?: number | boolean | RetryConfig;
  /** Retry delay */
  retryDelay?: number | ((attempt: number, error: TError) => number);
  /** Query keys to invalidate on success */
  invalidateQueries?: QueryKey[];
}

/**
 * Mutation result
 */
export interface MutationResult<TData = unknown, TError = NetronError, TVariables = unknown, TContext = unknown> {
  /** Mutation data */
  data: TData | undefined;
  /** Error if mutation failed */
  error: TError | null;
  /** Variables passed to mutate */
  variables: TVariables | undefined;
  /** Mutation status */
  status: MutationStatus;
  /** Is idle */
  isIdle: boolean;
  /** Is loading */
  isLoading: boolean;
  /** Is success */
  isSuccess: boolean;
  /** Is error */
  isError: boolean;
  /** Trigger mutation (fire and forget) */
  mutate: (variables: TVariables) => void;
  /** Trigger mutation (returns promise) */
  mutateAsync: (variables: TVariables) => Promise<TData>;
  /** Reset mutation state */
  reset: () => void;
  /** Context from onMutate */
  context: TContext | undefined;
}

// ============================================================================
// Subscription Types
// ============================================================================

export type SubscriptionStatus = 'idle' | 'disconnected' | 'pending' | 'accepted' | 'refused' | 'unconfirmed';
export type SubscriptionGap = 'disconnect' | 'buffer' | 'unconfirmed';

/**
 * Subscription options
 */
export interface SubscriptionOptions<TData = unknown> {
  /** Required under MultiBackendProvider. Selects exactly one WebSocket backend. */
  backend?: string;
  /** Event name to subscribe to */
  event: string;
  /** Filter incoming data */
  filter?: (data: TData) => boolean;
  /** Transform incoming data */
  transform?: (data: unknown) => TData;
  /** Buffer configuration for high-frequency updates */
  buffer?: {
    size: number;
    timeout: number;
    strategy: 'latest' | 'all' | 'first';
  };
  /** Enable/disable subscription */
  enabled?: boolean;
  /** Data callback */
  onData?: (data: TData) => void;
  /** Error callback */
  onError?: (error: Error) => void;
  /** Called once the server acknowledges this event on the current connection. */
  onConnect?: () => void;
  /** Invalidate the application's cursor or reconcile against its own source of truth. */
  onGap?: (reason: SubscriptionGap) => void;
  /** Disconnect callback */
  onDisconnect?: () => void;
}

/**
 * Subscription result
 */
export interface SubscriptionResult<TData = unknown> {
  /** Latest data received */
  data: TData | undefined;
  /** History of received data */
  history: TData[];
  /** Is connected */
  isConnected: boolean;
  /** True only for an acknowledged subscription on the current connection. */
  isSubscribed: boolean;
  status: SubscriptionStatus;
  /** Connection generation, scoped to this backend and subscription lifetime. */
  generation: number;
  /** Monotonic discontinuity count. Reconnecting cannot restore lost events. */
  gap: number;
  /** Error if any */
  error: Error | null;
  /** Unsubscribe function */
  unsubscribe: () => void;
  /** Resubscribe function */
  resubscribe: () => void;
  /** Clear history */
  clearHistory: () => void;
}

// ============================================================================
// Stream Types
// ============================================================================

/**
 * Stream options
 *
 * NOT IMPLEMENTED — there is no streaming hook. This type and `StreamResult`
 * below are exported from the package root, `core/index.ts` and
 * `hooks/index.ts`, but no `useStream` exists and nothing consumes either
 * shape: `streamFn`, `accumulator`, `onChunk`, `onComplete` and
 * `highWaterMark` are read by nothing.
 *
 * Kept rather than removed because they are part of the published surface, and
 * marked because a consumer importing `StreamOptions` from a package that
 * exports it three times over would reasonably conclude a streaming hook
 * exists. The DevTools module next door is the pattern to follow — it says
 * "placeholder for future implementation" and logs as much in development.
 */
/**
 * NOT IMPLEMENTED — there is no streaming hook in this package.
 *
 * `StreamOptions` and `StreamResult` are exported from the package root,
 * `core/index` and `hooks/index`, and no hook accepts either: `hooks/` contains
 * useQuery, useQueries, useInfiniteQuery, useMutation, useService and
 * useSubscription, and nothing else. A consumer reading the exports would
 * reasonably conclude that chunk callbacks, an accumulator and a backpressure
 * high-water mark are available here; none of it exists.
 *
 * For server-push, `useSubscription` is the hook that does exist.
 */
export interface StreamOptions<TChunk = unknown, TResult = TChunk[]> {
  /** Function returning a ReadableStream */
  streamFn: () => Promise<ReadableStream<TChunk>>;
  /** Accumulate chunks into result */
  accumulator?: (chunks: TChunk[]) => TResult;
  /** Called on each chunk */
  onChunk?: (chunk: TChunk) => void;
  /** Enable/disable stream */
  enabled?: boolean;
  /** Called when stream completes */
  onComplete?: (result: TResult) => void;
  /** Called on error */
  onError?: (error: Error) => void;
  /** High water mark for backpressure */
  highWaterMark?: number;
}

/**
 * Stream result
 */
/** NOT IMPLEMENTED — see `StreamOptions`; nothing produces one of these. */
export interface StreamResult<TChunk = unknown, TResult = TChunk[]> {
  /** All received chunks */
  chunks: TChunk[];
  /** Accumulated result */
  result: TResult | undefined;
  /** Progress (0-1 if known) */
  progress: number;
  /** Bytes received */
  bytesReceived: number;
  /** Is streaming */
  isStreaming: boolean;
  /** Is complete */
  isComplete: boolean;
  /** Error if any */
  error: Error | null;
  /** Pause stream */
  pause: () => void;
  /** Resume stream */
  resume: () => void;
  /** Cancel stream */
  cancel: () => void;
}

// ============================================================================
// Infinite Query Types
// ============================================================================

/**
 * Context passed to an infinite query function — the standard query context
 * with a typed `pageParam`.
 */
export interface InfiniteQueryFunctionContext<TPageParam = unknown>
  extends Omit<QueryFunctionContext, 'pageParam'> {
  pageParam: TPageParam;
}

/**
 * Paginated data structure for infinite queries.
 */
export interface InfiniteData<TData = unknown> {
  pages: TData[];
  pageParams: unknown[];
}

/**
 * Infinite query options. Standalone (not extending QueryOptions) because the
 * infinite hook overrides queryFn/onSuccess and supports a deliberate subset of
 * the regular query options.
 */
export interface InfiniteQueryOptions<TData = unknown, TError = NetronError, TPageParam = unknown> {
  /** Unique query key */
  queryKey: QueryKey;
  /** Query function with a typed page param */
  queryFn: (context: InfiniteQueryFunctionContext<TPageParam>) => Promise<TData>;
  /** Get the next page param from the last page (undefined = no more pages) */
  getNextPageParam: (lastPage: TData, allPages: TData[]) => TPageParam | undefined;
  /** Get the previous page param from the first page */
  getPreviousPageParam?: (firstPage: TData, allPages: TData[]) => TPageParam | undefined;
  /** Initial page param for the first page */
  initialPageParam: TPageParam;
  /** Maximum pages to keep in memory */
  maxPages?: number;
  /** Time in ms before data is considered stale */
  staleTime?: number;
  /** Time in ms to keep unused data in cache */
  cacheTime?: number;
  /** Enable/disable the query */
  enabled?: boolean;
  /** Retry configuration */
  retry?: number | boolean | RetryConfig;
  /** Success callback (receives the full paginated data) */
  onSuccess?: (data: InfiniteData<TData>) => void;
  /** Error callback */
  onError?: (error: TError) => void;
  /** Use React Suspense — throw the initial fetch so a <Suspense> boundary shows
   *  its fallback until the first page resolves. */
  suspense?: boolean;
  /** Re-throw a query error to the nearest React error boundary (boolean or predicate). */
  useErrorBoundary?: boolean | ((error: TError) => boolean);
  /** Keep showing the previous key's pages while a new queryKey loads
   *  (isPreviousData=true) instead of blanking. */
  keepPreviousData?: boolean;
}

/**
 * Infinite query result
 */
export interface InfiniteQueryResult<TData = unknown, TError = NetronError> extends QueryRead {
  /** Paginated data */
  data: InfiniteData<TData> | undefined;
  /** Error if any */
  error: TError | null;
  /** Query status */
  status: QueryStatus;
  /** Is initial loading */
  isLoading: boolean;
  /** Is currently fetching any page */
  isFetching: boolean;
  /** Is fetching the next page */
  isFetchingNextPage: boolean;
  /** Is fetching the previous page */
  isFetchingPreviousPage: boolean;
  /** Is error state */
  isError: boolean;
  /** Is success state */
  isSuccess: boolean;
  /** True while keepPreviousData carries a prior key's pages over a key change */
  isPreviousData: boolean;
  /** Has a next page available */
  hasNextPage: boolean;
  /** Has a previous page available */
  hasPreviousPage: boolean;
  /** Fetch the next page */
  fetchNextPage: () => Promise<void>;
  /** Fetch the previous page */
  fetchPreviousPage: () => Promise<void>;
  /** Refetch all pages */
  refetch: () => Promise<void>;
}

// ============================================================================
// Client Types
// ============================================================================

/**
 * Transport type
 */
export type TransportType = 'auto' | 'http' | 'websocket';

/**
 * Cache configuration
 */
export interface CacheConfig extends QueryLimits {
  /** Default stale time in ms */
  staleTime?: number;
  /** Default cache time in ms */
  cacheTime?: number;
  /** Maximum cache entries */
  maxEntries?: number;
  /**
   * Enable cache persistence
   *
   * NOT IMPLEMENTED — read by nothing. The cache lives for the lifetime of the
   * page: setting a `key` and a `storage` here does not write to
   * localStorage, sessionStorage or IndexedDB, and nothing is restored on
   * reload. (Mutation dehydration exists for offline replay, which is a
   * different mechanism and not driven by this field.)
   */
  persistence?:
    | boolean
    | {
        key: string;
        storage: 'localStorage' | 'sessionStorage' | 'indexedDB';
      };
}

/**
 * DevTools configuration
 *
 * Mirrors the type in `devtools/index.ts`, which documents itself as a
 * placeholder ("DevTools not yet implemented"). Nothing here is read; the
 * honest note lives with the component.
 */
/**
 * NOT IMPLEMENTED — and declared twice.
 *
 * A second `DevToolsConfig` lives in `devtools/index.ts`; this one is read by
 * nothing. `position`, `initialIsOpen` and `panels` describe a panel this
 * package does not render, so importing THIS type (the obvious one, from
 * `core/types`) and configuring it changes nothing at all.
 */
export interface DevToolsConfig {
  /** Position on screen */
  position?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
  /** Initial open state */
  initialIsOpen?: boolean;
  /** Panels to show */
  panels?: ('queries' | 'mutations' | 'cache' | 'subscriptions' | 'network')[];
  /** Button position offset */
  buttonPosition?: { bottom: number; right: number };
}

/**
 * SSR configuration
 */
export interface SSRConfig {
  /** Enable SSR mode */
  enabled: boolean;
  /**
   * Dehydrate timeout.
   *
   * NOT IMPLEMENTED — dehydration itself works (see `client.ts`), but this
   * bound on it is read by nothing, so a dehydrate that hangs is not cut off.
   */
  dehydrateTimeout?: number;
}

/**
 * Default options for queries/mutations
 */
export interface DefaultOptions {
  /** Default query options */
  queries?: Partial<QueryOptions>;
  /** Default mutation options */
  mutations?: Partial<MutationOptions>;
}

/**
 * Auth configuration
 */
export interface AuthConfig {
  /** Use external auth client */
  client?: AuthenticationClient;
  /** Or configure built-in */
  refreshEndpoint?: string;
  /** Logout endpoint */
  logoutEndpoint?: string;
  /** Storage type */
  storage?: 'local' | 'session' | 'memory';
  /** Auto refresh tokens */
  autoRefresh?: boolean;
  /** Refresh threshold in ms */
  refreshThreshold?: number;
}

/**
 * Client configuration
 */
export interface NetronReactClientConfig {
  /** Server URL */
  url: string;
  /** Transport type */
  transport?: TransportType;
  /** Authentication config */
  auth?: AuthConfig;
  /** Cache config */
  cache?: CacheConfig;
  /** Default options */
  defaults?: {
    staleTime?: number;
    cacheTime?: number;
    retry?: number | RetryConfig;
    refetchOnWindowFocus?: boolean;
    refetchOnReconnect?: boolean;
  };
  /** DevTools config */
  devTools?: boolean | DevToolsConfig;
  /** SSR config */
  ssr?: SSRConfig;
  /** Request timeout in ms */
  timeout?: number;
  /** WebSocket protocols */
  protocols?: string | string[];
}

// ============================================================================
// Service Types
// ============================================================================

/**
 * Service options
 */
export interface ServiceOptions {
  /** Service version */
  version?: string;
  /** Request timeout */
  timeout?: number;
  /** Retry config */
  retry?: RetryConfig;
  /** Middleware */
  middleware?: Middleware[];
}

/**
 * Middleware function type
 */
export type Middleware = (context: MiddlewareContext, next: () => Promise<unknown>) => Promise<unknown>;

/**
 * Middleware context
 */
export interface MiddlewareContext {
  /** Service name */
  service: string;
  /** Method name */
  method: string;
  /** Arguments */
  args: unknown[];
  /** Request metadata */
  metadata: Map<string, unknown>;
  /** Timing info */
  timing: {
    start: number;
    end?: number;
  };
}

/**
 * Service method hook binding
 */
export interface ServiceMethodHooks<TArgs extends unknown[], TResult> {
  /** Direct call */
  call: (...args: TArgs) => Promise<TResult>;
  /** As query hook */
  useQuery: (args: TArgs, options?: Omit<QueryOptions<TResult>, 'queryFn' | 'queryKey'>) => QueryResult<TResult>;
  /** As mutation hook */
  useMutation: (
    options?: Omit<MutationOptions<TResult, NetronError, TArgs>, 'mutationFn'>
  ) => MutationResult<TResult, NetronError, TArgs>;
}

/**
 * Typed service proxy
 */
export type TypedServiceProxy<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? ServiceMethodHooks<A extends unknown[] ? A : never[], R>
    : never;
};

// ============================================================================
// Query Filters
// ============================================================================

/**
 * Query filters for invalidation/removal
 */
export interface QueryFilters {
  /** Filter by query key */
  queryKey?: QueryKey;
  /** Exact match */
  exact?: boolean;
  /** Filter by status */
  status?: QueryStatus;
  /** Filter by stale state */
  stale?: boolean;
  /** Filter by fetch state */
  fetching?: boolean;
  /** Custom predicate */
  predicate?: (query: Query) => boolean;
}

/**
 * Query state in cache
 */
export interface Query<TData = unknown, TError = NetronError> {
  queryKey: QueryKey;
  queryHash: string;
  state: QueryRead & {
    data: TData | undefined;
    error: TError | null;
    status: QueryStatus;
    dataUpdatedAt: number;
    errorUpdatedAt: number;
    /** No placeholder or previous data until a new read or write succeeds. */
    readDenied?: boolean;
    isInvalidated: boolean;
    /** NR-13: effective staleTime (ms) used by `matchQueryFilters({ stale })`.
     *  `0` ⇒ immediately stale, `Infinity` ⇒ never, undefined ⇒ treated as 0. */
    staleTime?: number;
  };
}

// ============================================================================
// Event Types
// ============================================================================

/**
 * Unsubscribe function
 */
export type Unsubscribe = () => void;

/**
 * Event handler type
 */
export type EventHandler<T = unknown> = (data: T) => void;

// ============================================================================
// Utility Types
// ============================================================================

/**
 * Dehydrated state for SSR
 */
export interface DehydratedState {
  queries: Array<{
    queryKey: QueryKey;
    queryHash: string;
    state: Omit<Query['state'], keyof QueryRead>;
  }>;
  mutations: Array<{
    mutationKey?: QueryKey;
    state: unknown;
  }>;
}

/**
 * NoInfer helper type
 */
export type NoInfer<T> = [T][T extends unknown ? 0 : never];
