'use client';

/**
 * useMutation Hook
 *
 * A hook for handling async mutations with loading, error, and success states.
 * Similar to TanStack Query's useMutation but framework-agnostic.
 *
 * @module hooks/use-mutation
 */

import { useState, useCallback, useRef } from 'react';
import { defaultRetryDelay, notify, runWithRetry } from './async-operation.js';

/**
 * State for a mutation.
 */
export interface MutationState<TData, TError> {
  /** Mutation result data */
  data: TData | undefined;
  /** Error from mutation */
  error: TError | undefined;
  /** Whether mutation is currently executing */
  isLoading: boolean;
  /** Whether mutation has succeeded at least once */
  isSuccess: boolean;
  /** Whether mutation has failed */
  isError: boolean;
  /** Whether mutation is idle (never called or reset) */
  isIdle: boolean;
  /** Current status */
  status: 'idle' | 'loading' | 'success' | 'error';
}

/**
 * Options for useMutation hook.
 */
export interface UseMutationOptions<TData, TError, TVariables> {
  /** Called when mutation starts */
  onMutate?: (variables: TVariables) => void | Promise<void>;
  /** Called on successful mutation */
  onSuccess?: (data: TData, variables: TVariables) => void | Promise<void>;
  /** Called on mutation error */
  onError?: (error: TError, variables: TVariables) => void | Promise<void>;
  /** Called after mutation settles (success or error) */
  onSettled?: (data: TData | undefined, error: TError | undefined, variables: TVariables) => void | Promise<void>;
  /** Additional attempts for a failed mutationFn only. Defaults to zero. */
  retry?: number | boolean;
  /** Delay between retries in ms */
  retryDelay?: number | ((attempt: number) => number);
}

/**
 * Return type for useMutation hook.
 */
export interface UseMutationReturn<TData, TError, TVariables> {
  /** Current mutation state */
  data: TData | undefined;
  error: TError | undefined;
  isLoading: boolean;
  isSuccess: boolean;
  isError: boolean;
  isIdle: boolean;
  status: MutationState<TData, TError>['status'];
  /** Execute the mutation */
  mutate: (
    variables: TVariables,
    options?: {
      onSuccess?: (data: TData) => void;
      onError?: (error: TError) => void;
      onSettled?: (data: TData | undefined, error: TError | undefined) => void;
    }
  ) => void;
  /** Each call settles independently. A rejected success callback rejects this
   * promise but leaves the successful write in state. */
  mutateAsync: (variables: TVariables) => Promise<TData>;
  /** Reset mutation state */
  reset: () => void;
}

/**
 * Hook for handling async mutations with loading/error states.
 *
 * @param mutationFn - Async function to execute
 * @param options - Configuration options
 * @returns Mutation state and control methods
 *
 * @example
 * ```tsx
 * function CreateUserForm() {
 *   const createUser = useMutation(
 *     async (data: { name: string; email: string }) => {
 *       const response = await fetch('/api/users', {
 *         method: 'POST',
 *         body: JSON.stringify(data),
 *       });
 *       if (!response.ok) throw new Error('Failed to create user');
 *       return response.json();
 *     },
 *     {
 *       onSuccess: (user) => {
 *         console.log('User created:', user);
 *       },
 *       onError: (error) => {
 *         console.error('Failed:', error);
 *       },
 *     }
 *   );
 *
 *   const handleSubmit = (e: FormEvent) => {
 *     e.preventDefault();
 *     createUser.mutate({ name: 'John', email: 'john@example.com' });
 *   };
 *
 *   return (
 *     <form onSubmit={handleSubmit}>
 *       <button type="submit" disabled={createUser.isLoading}>
 *         {createUser.isLoading ? 'Creating...' : 'Create User'}
 *       </button>
 *       {createUser.isError && <div>Error: {String(createUser.error)}</div>}
 *       {createUser.isSuccess && <div>User created!</div>}
 *     </form>
 *   );
 * }
 * ```
 *
 * @example
 * ```tsx
 * // With async/await
 * async function handleCreate() {
 *   try {
 *     const user = await createUser.mutateAsync({ name: 'Jane' });
 *     navigate(`/users/${user.id}`);
 *   } catch (error) {
 *     // Error already captured in state
 *   }
 * }
 * ```
 *
 * @example
 * ```tsx
 * // With retry
 * const uploadFile = useMutation(
 *   async (file: File) => {
 *     const formData = new FormData();
 *     formData.append('file', file);
 *     const response = await fetch('/api/upload', {
 *       method: 'POST',
 *       body: formData,
 *     });
 *     if (!response.ok) throw new Error('Upload failed');
 *     return response.json();
 *   },
 *   {
 *     retry: 3,
 *     retryDelay: (attempt) => attempt * 1000,
 *   }
 * );
 * ```
 */
export function useMutation<TData = unknown, TError = Error, TVariables = void>(
  mutationFn: (variables: TVariables) => Promise<TData>,
  options: UseMutationOptions<TData, TError, TVariables> = {}
): UseMutationReturn<TData, TError, TVariables> {
  const { onMutate, onSuccess, onError, onSettled, retry = 0, retryDelay = defaultRetryDelay } = options;

  const [state, setState] = useState<MutationState<TData, TError>>({
    data: undefined,
    error: undefined,
    isLoading: false,
    isSuccess: false,
    isError: false,
    isIdle: true,
    status: 'idle',
  });

  // Track mutation ID to handle race conditions
  const mutationIdRef = useRef(0);

  const execute = useCallback(
    async (variables: TVariables, callbacks?: Parameters<UseMutationReturn<TData, TError, TVariables>['mutate']>[1]): Promise<TData> => {
      const id = ++mutationIdRef.current;
      const current = () => mutationIdRef.current === id;
      setState({
        data: undefined, error: undefined, isLoading: true, isSuccess: false, isError: false, isIdle: false, status: 'loading',
      });

      let data: TData;
      try {
        await onMutate?.(variables);
        data = await runWithRetry(() => mutationFn(variables), current, retry, retryDelay);
      } catch (failure) {
        if (!current()) throw failure;
        const error = failure as TError;
        setState({
          data: undefined, error, isLoading: false, isSuccess: false, isError: true, isIdle: false, status: 'error',
        });
        // Retain the original failure even if an error observer also throws.
        await notify([
          () => onError?.(error, variables),
          () => callbacks?.onError?.(error),
          () => onSettled?.(undefined, error, variables),
          () => callbacks?.onSettled?.(undefined, error),
        ]).catch(() => undefined);
        throw failure;
      }

      if (current()) {
        setState({
          data, error: undefined, isLoading: false, isSuccess: true, isError: false, isIdle: false, status: 'success',
        });
        await notify([
          () => onSuccess?.(data, variables),
          () => callbacks?.onSuccess?.(data),
          () => onSettled?.(data, undefined, variables),
          () => callbacks?.onSettled?.(data, undefined),
        ]);
      }
      return data;
    },
    [mutationFn, onMutate, onSuccess, onError, onSettled, retry, retryDelay]
  );

  const mutate = useCallback<UseMutationReturn<TData, TError, TVariables>['mutate']>(
    (variables, callbacks) => { void execute(variables, callbacks).catch(() => undefined); },
    [execute]
  );

  // Reset mutation state
  const reset = useCallback(() => {
    mutationIdRef.current++;
    setState({
      data: undefined,
      error: undefined,
      isLoading: false,
      isSuccess: false,
      isError: false,
      isIdle: true,
      status: 'idle',
    });
  }, []);

  return {
    ...state,
    mutate,
    mutateAsync: execute,
    reset,
  };
}
