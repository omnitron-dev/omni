---
module: netron-react
title: "React Hooks for Netron RPC"
tags: [react, hooks, rpc, state, cache]
summary: "Production React library: useQuery/useMutation/useSubscription for Netron RPC with caching and auth"
depends_on: [netron-browser]
---

## Architecture

```
NetronProvider (context)
  └── NetronReactClient (manages connections)
       ├── useQuery()        — declarative data fetching
       ├── useMutation()     — imperative RPC calls
       ├── useSubscription() — real-time WebSocket events
       └── Cache layer       — stale-while-revalidate
```

## Sharing requests

Inside `NetronProvider`, call `useQuery({ queryKey, queryFn })`. The client
shares an outstanding request for the same key. Include every input affecting
the result, such as backend, account and page. Forward the query signal to
transports that support cancellation. Keep credentials out of cache keys.

```typescript
import { useQuery, useMutation } from '@omnitron-dev/netron-react';

function useItems(scope: string, api: {
  list(): Promise<string[]>;
  rename(input: { id: string; name: string }): Promise<void>;
}) {
  const queryKey = ['items', scope] as const;
  const items = useQuery({ queryKey, queryFn: () => api.list() });
  const rename = useMutation({
    mutationFn: (input: { id: string; name: string }) => api.rename(input),
    invalidateQueries: [queryKey],
  });
  return { items, rename };
}
```

## Writes and notifications

Call `rename.mutate(input)` for fire-and-forget or await
`rename.mutateAsync(input)` to observe that call's result. Every invocation
has its own cache entry. Only the latest invocation updates the hook's view.
`reset()` clears that view. In-flight writes can still commit and invalidate queries.

Write retries default to zero and apply only to `mutationFn`. A failure in
invalidation, `onSuccess` or `onSettled` can reject the promise after a
successful server response. The write stays successful in the cache.
Reconcile the affected data before repeating a write.

## Events and connection state

Use `useSubscription({ event, onData })` for live events and
`useNetronConnection()` for connection state. The provider exposes its
client through `useNetronClient()`. Prism re-exports the data hooks as
`useNetronQuery`, `useNetronMutation` and `useNetronSubscription` from
`@omnitron-dev/prism/netron`.
