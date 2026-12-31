import { ErrorCode, TitanError } from '../../../errors/index.js';
import { getCurrentInvocationContext } from '../../invocation-context.js';
import type { TransportOptions } from '../types.js';
import type { HttpRequestMessage } from './types.js';

function positive(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** A caller can shorten a local timeout. Zero leaves that limit disabled. */
export function limitHttpTimeout(local: number, hint?: number): number {
  if (!positive(local)) return positive(hint) ? hint : 0;
  return positive(hint) ? Math.min(local, hint) : local;
}

/** Same local and caller limits for a logical RPC and its individual requests. */
export function requestDuration(configured?: number, hint?: number): number {
  return Math.min(limitHttpTimeout(positive(configured) ? configured : 30_000, hint), 2_147_483_647);
}

/** Capture the current invocation at dispatch, even when the client is shared. */
export function beginHttpRequest(
  message: HttpRequestMessage | undefined,
  options?: Pick<TransportOptions, 'requestTimeout' | 'timeout'>,
  lifetime?: AbortSignal,
) {
  const parent = getCurrentInvocationContext();
  const configured = positive(options?.requestTimeout) ? options.requestTimeout : options?.timeout;
  const now = performance.now();
  const remaining = parent?.deadline === undefined ? Infinity : parent.deadline - now;
  // Do not round an expired or sub-millisecond budget back up to a fresh timer.
  const timeout = Math.floor(Math.min(requestDuration(configured, message?.hints?.timeout), remaining));
  if (!(timeout > 0) || parent?.signal?.aborted || lifetime?.aborted) {
    throw new TitanError({ code: ErrorCode.REQUEST_TIMEOUT, message: 'Request cancelled or deadline exceeded' });
  }

  const controller = new AbortController();
  const signals = [controller.signal];
  if (parent?.signal) signals.push(parent.signal);
  if (lifetime) signals.push(lifetime);
  const signal = signals.length === 1 ? controller.signal : AbortSignal.any(signals);
  const timer = setTimeout(() => controller.abort(), timeout);
  const assertActive = () => {
    if (signal.aborted || performance.now() >= now + timeout) {
      throw new TitanError({ code: ErrorCode.REQUEST_TIMEOUT, message: `Request timeout after ${timeout}ms` });
    }
  };
  return {
    controller, signal, timeout, assertActive,
    encode() {
      if (!message) return undefined;
      // Never transmit a process-local clock value or an AbortSignal.
      const hints = { ...message.hints } as NonNullable<HttpRequestMessage['hints']> & {
        signal?: unknown;
        deadline?: unknown;
      };
      delete hints.signal;
      delete hints.deadline;
      if (positive(configured) || parent?.deadline !== undefined || parent?.signal || hints.timeout !== undefined) {
        hints.timeout = timeout;
      }
      const body = JSON.stringify({ ...message, hints: message.hints || hints.timeout ? hints : undefined });
      // Synchronous serialization can consume the remaining budget before the timer runs.
      assertActive();
      return body;
    },
    dispose: () => clearTimeout(timer),
  };
}
