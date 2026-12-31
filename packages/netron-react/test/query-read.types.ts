import { expectTypeOf } from 'vitest';
import { useQueries, useQuery, type QueryObserverOptions, type QueryRead } from '../src/index.js';
import type { QueryRead as HookRead } from '../src/hooks/index.js';

export function useQueryReadTypes() {
  const queryKey = ['catalog', 'entry'];
  const passive = { queryKey, enabled: false } satisfies QueryObserverOptions<string>;
  const view = useQuery<string>(passive);
  expectTypeOf(view.lastReadRevision).toEqualTypeOf<number>();
  expectTypeOf(view.isReadConfirmed).toEqualTypeOf<boolean>();
  expectTypeOf(view.data).toEqualTypeOf<string | undefined>();
  expectTypeOf<QueryRead>().toEqualTypeOf<HookRead>();
  const group = useQueries({ queries: [passive, { queryKey, queryFn: async () => 'entry' }] });
  expectTypeOf(group[0]!.lastReadRevision).toEqualTypeOf<number>();
  // @ts-expect-error An active observer must supply the query function.
  useQuery({ queryKey });
  // @ts-expect-error A grouped observer has the same requirement.
  useQueries({ queries: [{ queryKey, enabled: true }] });
}
