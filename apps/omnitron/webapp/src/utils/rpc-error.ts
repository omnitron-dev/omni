import { errorStatus } from '@omnitron-dev/prism/netron';

export { errorStatus, isAuthError as isAccessDenied } from '@omnitron-dev/prism/netron';

/** A transport deadline is not evidence that the remote operation failed. */
export function isRpcTimeout(err: unknown): boolean {
  const status = errorStatus(err);
  if (status === 408 || status === 504 || (err as { code?: unknown } | null)?.code === 'TIMEOUT') return true;
  return /\bRequest timeout after \d+ms\b|^HTTP (?:408|504)\b|^Gateway Time-?out\b/i.test((err as Error | null)?.message ?? '');
}
