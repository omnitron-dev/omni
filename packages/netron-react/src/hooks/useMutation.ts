/**
 * useMutation - Hook for data mutations
 */

import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { useNetronClient } from '../core/context.js';
import type { MutationOptions, MutationResult, MutationStatus, RetryConfig } from '../core/types.js';
import { calculateRetryDelay } from '../cache/utils.js';

/**
 * Default retry configuration for mutations
 */
const DEFAULT_RETRY: RetryConfig = {
  attempts: 0, // No retry by default for mutations
  initialDelay: 1000,
  maxDelay: 30000,
  backoff: 'exponential',
};

/**
 * useMutation hook
 *
 * Handles data mutations with optimistic updates and error handling.
 *
 * @example
 * ```tsx
 * const mutation = useMutation({
 *   mutationFn: (user: UpdateUserInput) => userService.updateUser(user),
 *   onSuccess: () => {
 *     toast.success('User updated');
 *   },
 *   invalidateQueries: [['users']],
 * });
 *
 * // Use it
 * mutation.mutate({ id: '1', name: 'New Name' });
 * ```
 */
export function useMutation<TData = unknown, TError = NetronError, TVariables = void, TContext = unknown>(
  options: MutationOptions<TData, TError, TVariables, TContext>
): MutationResult<TData, TError, TVariables, TContext> {
  const client = useNetronClient();

  const {
    mutationFn,
    mutationKey,
    onMutate,
    onSuccess,
    onError,
    onSettled,
    retry = false,
    retryDelay,
    invalidateQueries,
  } = options;

  // State
  const [data, setData] = useState<TData | undefined>(undefined);
  const [error, setError] = useState<TError | null>(null);
  const [variables, setVariables] = useState<TVariables | undefined>(undefined);
  const [context, setContext] = useState<TContext | undefined>(undefined);
  const [status, setStatus] = useState<MutationStatus>('idle');

  // Only the latest invocation owns the UI. Each write still owns its own
  // cache record, callbacks and query invalidations, even after another starts.
  const latest = useRef<{ id: string; reset: boolean } | null>(null);
  const isMounted = useRef(true);

  // Mount/unmount tracking — required so `setState` calls inside
  // the async mutation pipeline are silently dropped after unmount
  // instead of triggering React's "update on unmounted component"
  // warning, and so the ref is reset on StrictMode remounts (it
  // would otherwise stay `false` after the first cleanup). Mirrors
  // the pattern in useQuery/useInfiniteQuery.
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Execute mutation
  const executeMutation = useCallback(
    async (vars: TVariables): Promise<TData> => {
      const mutationCache = client.getMutationCache();

      const id = mutationCache.create({ mutationKey, variables: vars });
      const invocation = { id, reset: false };
      latest.current = invocation;
      const isCurrent = () => isMounted.current && latest.current === invocation;

      setVariables(() => vars);
      setContext(undefined);
      setStatus('loading');
      setError(null);

      let mutationContext: TContext | undefined;
      let result: TData;
      // Finish all notifications in order. A callback cannot roll back a
      // successful write or replace a rejection from the write itself.
      const callbackErrors: unknown[] = [];
      const notify = async (action: () => void | Promise<void>) => {
        try {
          await action();
        } catch (observerError) {
          callbackErrors.push(observerError);
        }
      };

      try {
        // Call onMutate for optimistic updates
        if (onMutate) {
          mutationContext = await onMutate(vars);
          if (isCurrent()) setContext(() => mutationContext);
        }

        // Start mutation in cache
        if (!invocation.reset) mutationCache.start(id, vars);

        // Execute with retry
        const retryConfig =
          typeof retry === 'number'
            ? { ...DEFAULT_RETRY, attempts: retry }
            : typeof retry === 'boolean'
              ? retry
                ? { ...DEFAULT_RETRY, attempts: 3 }
                : { attempts: 0 }
              : { ...DEFAULT_RETRY, ...retry };

        for (let attempt = 0; ; attempt++) {
          try {
            result = await mutationFn(vars);
            break;
          } catch (err) {
            // Check if should retry
            const shouldRetry =
              attempt < retryConfig.attempts && (retryConfig.retryCondition?.(err as Error, attempt) ?? true);

            if (!shouldRetry) throw err;

            // Calculate delay
            const delay =
              typeof retryDelay === 'function'
                ? retryDelay(attempt, err as TError)
                : typeof retryDelay === 'number'
                  ? retryDelay
                  : calculateRetryDelay(attempt, retryConfig);

            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      } catch (err) {
        const typedError = err as TError;
        if (isCurrent()) {
          setError(() => typedError);
          setStatus('error');
        }
        if (!invocation.reset) mutationCache.failure(id, typedError);

        await notify(() => onError?.(typedError, vars, mutationContext));
        await notify(() => onSettled?.(undefined, typedError, vars, mutationContext));
        throw typedError;
      }

      if (isCurrent()) {
        setData(() => result);
        setStatus('success');
      }
      if (!invocation.reset) mutationCache.success(id, result, mutationContext);

      for (const queryKey of invalidateQueries ?? []) {
        await notify(() => client.invalidateQueries({ queryKey }));
      }
      await notify(() => onSuccess?.(result, vars, mutationContext as TContext));
      await notify(() => onSettled?.(result, null, vars, mutationContext));
      if (callbackErrors.length) throw callbackErrors[0];
      return result;
    },
    [mutationFn, mutationKey, onMutate, onSuccess, onError, onSettled, retry, retryDelay, invalidateQueries, client]
  );

  // Mutate (fire and forget)
  const mutate = useCallback(
    (vars: TVariables) => {
      executeMutation(vars).catch(() => {
        // Error already handled
      });
    },
    [executeMutation]
  );

  // Mutate async (returns promise)
  const mutateAsync = useCallback((vars: TVariables): Promise<TData> => executeMutation(vars), [executeMutation]);

  // Reset mutation state
  const reset = useCallback(() => {
    const invocation = latest.current;
    latest.current = null;

    setData(undefined);
    setError(null);
    setVariables(undefined);
    setContext(undefined);
    setStatus('idle');
    if (invocation) {
      invocation.reset = true;
      client.getMutationCache().reset(invocation.id);
    }
  }, [client]);

  // Cleanup
  // Note: We don't add cleanup effect here as mutations may need to complete after unmount

  // Return result
  return useMemo(
    () => ({
      data,
      error,
      variables,
      context,
      status,
      isIdle: status === 'idle',
      isLoading: status === 'loading',
      isSuccess: status === 'success',
      isError: status === 'error',
      mutate,
      mutateAsync,
      reset,
    }),
    [data, error, variables, context, status, mutate, mutateAsync, reset]
  );
}

export default useMutation;
