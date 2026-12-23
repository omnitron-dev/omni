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

## Refreshing cached data

Both providers keep cached results visible when you call `await client.invalidateQueries({ queryKey })`. The promise confirms that matching entries were marked stale. An enabled observer reads them again when it mounts or becomes enabled, even with `staleTime: Infinity`. For an immediate refresh of a mounted view, await its `refetch()` after invalidation.

`useInfiniteQuery` refreshes the retained pages in order using their saved page parameters. It commits the complete result together. A full refresh takes priority over a pending page extension. Adding a page to an invalidated window leaves that window stale. With `staleTime: 0`, each mount revalidates the retained pages once.

A later `setQueryData` or invalidation supersedes an unfinished read for the affected entry and signals cancellation. Even if the transport ignores cancellation, late responses and errors cannot replace that write or run its observer callbacks. A superseded `useQuery` or `useQueries` refetch resolves to the current snapshot for the original key and cache. If there was no data before invalidation, that snapshot can be idle. Regular and infinite queries have separate entries. A key filter matches both.

Both clients support `removeQueries(filters)` and `clear()`. Removing results resets mounted observers to idle and keeps them subscribed to later writes. An enabled Suspense query with no data can start a fresh read during render. Clearing the caches also removes mutation records. It does not disconnect the transport or roll back a mutation on the server.

### Switching accounts

Invalidation leaves the old value available. Include the account and permission scope in query keys and disable `keepPreviousData` across access boundaries. For a clean cache, supply a fresh `NetronReactClient` to `NetronProvider` or remount `MultiBackendProvider` with a new React `key`. Changing authentication on an existing transport alone does not partition the cache. Check the active session before copying a promise result into other application state.

## Documentation

Authentication uses per-client memory by default. Set `auth.storage` on `NetronReactClient` or `config.storage` on a standalone `AuthProvider` to `session` for the browser tab or `local` to persist across browser sessions. Pass the same `AuthenticationClient` to the transport and provider when they represent the same signed-in user.

[Public API](src/index.ts) · [Package exports](package.json) · [Transport client](../netron-browser/README.md) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
