# @omnitron-dev/netron-react

React providers and hooks for Netron services. Queries, mutations and subscriptions share the connection and cache owned by the provider.

## Capabilities

- Typed service hooks, queries, infinite queries and mutations.
- Cache invalidation, prefetching, hydration and optimistic updates.
- Connection-aware components and routing across multiple backends.
- Authentication bindings through the dedicated `auth` entry.

## Quick start

```sh
pnpm add @omnitron-dev/netron-react @omnitron-dev/netron-browser react react-dom
```

```tsx
'use client';

import { NetronProvider, NetronReactClient, useService } from '@omnitron-dev/netron-react';

interface Users {
  getUser(id: string): Promise<{ name: string }>;
}

const client = new NetronReactClient({
  url: 'https://api.example.com',
  transport: 'http',
});

function UserName() {
  const users = useService<Users>('Users');
  const { data, error, isLoading } = users.getUser.useQuery(['123']);
  if (isLoading) return <p>Loading…</p>;
  if (error) return <p>Could not load this user.</p>;
  return <p>{data?.name ?? 'No user'}</p>;
}

export function App() {
  return <NetronProvider client={client}><UserName /></NetronProvider>;
}
```

The endpoint must publish the `Users` service. Keep the client stable across renders. In a React Server Component application, create the client and render the provider within a client component; use `@omnitron-dev/netron-react/cache` for server-side cache operations.

`MultiBackendProvider` shares a query and mutation cache across routes that use the same client. React Strict Mode reuses the current connection attempt and cache when it replays effects. Replacing the `client` prop starts a fresh cache and binds connection state and reconnect listeners to the new backend pool. The caller owns the supplied client and can dispose of it with `client.destroy()` when finished.

Query callbacks run for the mounted observer and its current request. Pass query cancellation signals to RPC calls. Mutations are not automatically cancelled on unmount, and local cancellation does not roll back server work.

## Reads that must disappear when the page is hidden

Use `useSensitiveQuery` for client-only reads such as an account summary. It is available from both the package root and `@omnitron-dev/netron-react/hooks`. Under `MultiBackendProvider`, use the pool's `invoke` and forward the abort signal.

```tsx
import { useMultiBackend, useSensitiveQuery } from '@omnitron-dev/netron-react';

function Summary({ account, sessionActive }: { account: string; sessionActive: () => boolean }) {
  const { client } = useMultiBackend();
  const summary = useSensitiveQuery<{ label: string }>({
    queryKey: ['accounts', 'summary', account],
    queryFn: ({ signal }) => client.invoke('core', 'Accounts', 'summary', [account], { signal }),
    isSessionActive: sessionActive,
    staleTime: Infinity,
  });
  return <output>{summary.data?.label ?? '—'}</output>;
}
```

The hook returns an idle result during server rendering, while disabled and while the page is hidden. On `pagehide` or a hidden `visibilitychange` it clears the mounted view synchronously, removes its private cache entries and signals cancellation. A late reply cannot repopulate them. After `pagehide`, reads wait for `pageshow` even if a focus event arrives first. Once the first reader has subscribed, the document remembers this pause across unmounts, new visits and changes of focus policy.

Set `clearOnWindowBlur: true` to require window focus as well as visibility. This also clears a visible window when someone switches to another window. The default policy keeps visible data on blur. Each policy has its own private entry. Use the same policy for all views of one resource. When a view becomes eligible again, the first event starts one fresh read per cache, policy and key regardless of `staleTime`. Additional focus and visibility events in the same return share it.

Keep browser lifecycle events available to the hook. If an earlier listener intercepts `blur`, strict readers also check `document.hasFocus()` when rendering, resuming and handling replies. A reader that commits while unfocused clears its siblings before paint. If an application suppresses all relevant events, the hook cannot detect the loss immediately. A complete loss and return of focus between checks may go unnoticed.

Call `refetch()` from a refresh action or an access-change event to withdraw the current private result from all its observers and cancel the previous request before reading again. Synchronous calls for the same entry in one notification share the replacement while retaining each observer's own `select` projection. A failed refresh leaves the result empty. To remove every variant of a key without starting a read, use `client.getQueryCache().remove(queryKey)`.

When the last observer leaves, its completed result expires immediately. A new sensitive observer starts empty. It may reuse a live sibling's fresh data after subscribing. Pending reads have one microtask of grace so React StrictMode can reconnect the same observers.

For a new visit that must never join an earlier pending read, pass a new `visitKey` (a non-secret string or number) on every opening. This also works when the screen stays mounted. Allocate the ID at the navigation or open action and share it across the visit's readers. A resource ID alone repeats across visits. Keep the public `queryKey` stable for the same resource so one access revocation still reaches every visit.

Observers share the provider's concurrency budget. Sensitive results stay separate from ordinary entries with the same public key and are excluded from dehydration. This hook has no polling, automatic query retries, placeholder data or mutation replay.

Use a synchronous, side-effect-free `isSessionActive` guard to check current access before dispatch and at completion. Pass `enabled={false}` through the options when a view loses access. On a session or permission change, also rotate `cacheScope` or call `resetQueryScope()` as described below. Keep the key specific to the resource and all result-affecting arguments. Forward `signal` to the transport and keep sensitive values out of other state and server snapshots.

## Refreshing cached data

Both providers keep cached results visible when you call `await client.invalidateQueries({ queryKey })`. The promise confirms that matching entries were marked stale. An enabled observer reads them again when it mounts or becomes enabled, even with `staleTime: Infinity`. For an immediate refresh of a mounted view, await its `refetch()` after invalidation.

`useInfiniteQuery` refreshes the retained pages in order using their saved page parameters. It commits the complete result together. A full refresh takes priority over a pending page extension. Adding a page to an invalidated window leaves that window stale. With `staleTime: 0`, each mount revalidates the retained pages once.

A later `setQueryData` or invalidation supersedes an unfinished read for the affected entry and signals cancellation. Even if the transport ignores cancellation, late responses and errors cannot replace that write or run its observer callbacks. A superseded `useQuery` or `useQueries` refetch resolves to the current snapshot for the original key and cache. If there was no data before invalidation, that snapshot can be idle. Regular and infinite queries have separate entries. A key filter matches both.

### Observing an accepted read

`useQuery`, each `useQueries` result and `useInfiniteQuery` expose the same `QueryRead` fields as the cache snapshot. A passively mounted observer can join a read without supplying a second query function.

```tsx
const key = ['documents', workspaceId, documentId] as const;
const view = useQuery<DocumentInfo>({ queryKey: key, enabled: false });
if (view.isError) return <p>Read failed.</p>;
if (!view.isReadConfirmed) return <p>Waiting for a confirmed read.</p>;
return <p>{view.data?.title}</p>;
```

With no `queryFn`, `refetch()` returns the current snapshot and never dispatches work. Retry from the observer that owns the query function. Disabled observers that supply their own function can still refetch explicitly.

- `lastReadRevision` starts at zero. Each accepted read advances it once for all observers of that cache entry, even with identical data and timestamps. Compare revisions only for the same client, `client.getQueryScopeRevision()`, key and query variant. Revisions can have gaps. Removal or a new scope starts a new history. Never persist a revision as proof of access.
- `isReadConfirmed` means the current result comes from an accepted read. It stays true during an ordinary background refresh until the first failure. A failed attempt clears it even during retry backoff. An ordinary 503 can leave historical data visible. A final 401 or 403 also withdraws the data. A pending retry cannot restore confirmation. Only a successful read can.
- Local writes, invalidation and errors preserve the last revision but clear confirmation. Seeds, previous-key data and hydrated snapshots cannot supply confirmation. A selection error clears confirmation for that observer. Appending a page cannot confirm an invalidated page window.

Use `isStale` for time-based freshness and `isFetching` to defer an action while a refresh runs. Authorization remains the server's responsibility.

### Access changes during a read

After the transport finishes any token refresh, a final 401 or 403 clears all forms of the exact query key, including retained pages and cursors. Observers also drop any copy they were showing through `keepPreviousData`. A transient outage can leave the last successful ordinary response visible. If access was already refused, a later outage keeps the result empty.

When the server sends an access-revoked event before the next read, mark the affected key immediately.

```ts
const key = ['documents', workspaceId, documentId] as const;
client.getQueryCache().setError(key, { code: 'FORBIDDEN' });
```

The cache cancels pending reads for this key. A late response cannot repopulate it. While the refusal is cached, observers ignore `initialData` and `placeholderData` until a successful read or an explicit data write for that shape. Refetch after access is granted again. Include the workspace and user scope in query keys, handle related keys such as listings separately and replace the provider on a session change. Keep private data out of placeholders and server snapshots from older sessions.

With the same public key, `cache.remove(key)` clears regular, infinite and sensitive entries together. `cache.invalidate(key)` keeps their last results visible and marks them stale. Both operations detach every old request for that key before invoking abort listeners, so an immediate replacement starts fresh. An explicit access refusal through `cache.setError(key, error)` or a final 401/403 from any variant withdraws all three. For other failures, including 404, only the failed sensitive read drops its previous value. Hiding a sensitive view leaves ordinary reads alone.

Both clients support `removeQueries(filters)` and `clear()`. Removing results resets mounted observers to idle and keeps them subscribed to later writes. An enabled Suspense query with no data can start a fresh read during render. Clearing the caches also removes mutation records. It does not disconnect the transport or roll back a mutation on the server.

### Switching accounts

Netron observes authentication, logout and cross-tab changes reported by its authentication client. A change of session, subject or known grants clears old reads, including queued requests and retained pages. A refresh with the same verified session and grants can keep cached data. Opaque credentials or custom claims cause a conservative reset.

Supply an application-owned revision for cookie sessions, the active organization and permission changes that the transport cannot observe. Change it together with the active access context. Never pass a token. For a single backend, call `client.resetQueryScope()` before exposing the new context. This remounts observers under `NetronProvider`. Keep server snapshots and initial data scoped to the current session.

```tsx
<MultiBackendProvider
  client={client}
  cacheScope={accessRevision}
  cacheOptions={{ maxConcurrent: 8, maxQueued: 64 }}
>
  <Workspace />
</MultiBackendProvider>
```

### Confirmed WebSocket subscriptions

Under `MultiBackendProvider`, name the WebSocket backend explicitly. Omit
`backend` under `NetronProvider`. Listeners for one event on the same backend
share one server registration.

```tsx
const feed = useSubscription<[Change]>({
  backend: 'feed',
  event: 'changes',
  onData: ([change]) => applyChange(change),
  onGap: reason => markForReconciliation(reason),
});
```

`isConnected` describes the transport. `isSubscribed` becomes true and
`onConnect` fires only on an `accepted` server reply. A subscription can
also be `idle`, `disconnected`, `pending`, `refused` or `unconfirmed`.
The last two report an error. Use `resubscribe()` to retry explicitly.
After reconnect the client requests a fresh acknowledgement with a new
`generation`. A late reply from a previous connection cannot confirm it.

`gap` counts possible discontinuities during this observation. `onGap`
reports `disconnect`, `unconfirmed` (including events before acknowledgement)
or `buffer` when `first` or `latest` discards events. A new acknowledgement
does not replay missed data. Complete an authoritative read for the current
backend, event, access scope, generation and gap count before suspending
HTTP reconciliation. The application owns permissions and cursor checks.
Changing backend, event or access scope starts a fresh observation.

### Bounded reads

Use a common provider and a stable query key that identifies the resource and all result-affecting arguments. Observers of an identical in-flight query share one request and retry budget. Mutations and direct RPC calls operate independently. With one backend, configure `cache: { maxConcurrent, maxQueued }` on `NetronReactClient`. Set multi-backend limits when mounting the provider.

Each cache defaults to 16 active reads and 256 additional distinct reads in FIFO order. A full queue rejects excess work with `QueryCapacityError`. Set `maxQueued: 0` for immediate refusal when all slots are busy. Retries occupy the same slot, default to three and stop at ten. The server's retry window takes precedence over a shorter delay. An invalid or out-of-budget delay ends the read.

Pass the query function's `signal` through to the transport. The final enabled observer leaving cancels a background read. An explicit refetch or prefetch can keep it alive. A transport ignoring cancellation holds its slot until completion.

Within one client and access scope, `useQuery` and `useQueries` share a timer for the same query key and `refetchInterval`. Each tick starts at most one read, using the first eligible observer. All subscribers receive its cached result. Ticks skip pending reads. In hidden tabs only observers with `refetchIntervalInBackground: true` can start a read.

`client.prefetchQuery(key, signal => load(signal))` can join a pending read even when the queue is full. Excess speculative reads resolve without allocating cache entries. The rejection counter includes this skipped work.

`useNetronClient().getQueryCache().getReadStats()` returns current and peak occupancy (`active`, `queued`, `peak`, `peakQueued`) and aggregate counts (`started`, `joined`, `retries`, `cancelled`, `rejected`). These are local to the cache and contain no keys, user identifiers or request bodies.

### Reproducing the scoped read load test

The [integration test](test/integration/scoped-read-load.test.ts) exercises 64 synthetic users by default. Run this command in `packages/netron-react` to exercise a million distinct identities in cohorts of 128. Set `NETRON_LOAD_BATCH` between 1 and 1024 to compare different levels of concurrency.

```sh
NETRON_LOAD_USERS=1000000 NETRON_LOAD_BATCH=128 NODE_OPTIONS=--max-old-space-size=512 \
  pnpm exec vitest run test/integration/scoped-read-load.test.ts \
  --pool=threads --maxWorkers=1 --no-file-parallelism --no-cache --no-silent --disableConsoleIntercept
```

Every user has a separate `AuthenticationClient` and `NetronReactClient`. All clients use the same three keys. Six concurrent read intents share three loads, with two running and one waiting per client. A seventh speculative read must be rejected before allocating a cache entry. Every tenth user changes permissions or switches the application scope with two reads active and one queued. All three old promises must reject, even if the old source replies after the new one.

The JSON summary separates the initial reads from all starts, including those cancelled during access changes. Session percentiles cover client creation through disposal. Heap samples are taken after each cohort. Peak RSS includes the test process. This measures the client and cache exported through Prism with asynchronous in-memory responses. Network latency, React rendering, server throughput and a million simultaneous connections are outside the measurement.

## Documentation

Authentication uses per-client memory by default. Set `auth.storage` on `NetronReactClient` or `config.storage` on a standalone `AuthProvider` to `session` for the browser tab or `local` to persist across browser sessions. Pass the same `AuthenticationClient` to the transport and provider when they represent the same signed-in user.

[Public API](src/index.ts) · [Package exports](package.json) · [Transport client](../netron-browser/README.md) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
