/**
 * Exponential backoff with optional jitter.
 *
 * Pre-fix this same `Math.min(base * pow(factor, attempt), max)`
 * shape appeared in three places across titan-* with slightly
 * different jitter handling and attempt-numbering conventions:
 *
 *   - titan-pm process-health.ts (delay between health-check
 *     retries, 30 % jitter)
 *   - titan-pm process-pool.ts (per-worker backoff multiplier
 *     before re-checking a failing worker, no jitter)
 *   - titan-scheduler scheduler.executor.ts (delay between job
 *     retries, configurable factor, no jitter)
 *
 * Consolidating into one helper eliminates the chance that a
 * future fix to one site (e.g., "cap jitter at 100 ms to keep
 * retries bounded") silently misses the other two.
 *
 * Semantic
 * --------
 *   delay = min(baseMs * factor^attempt, maxMs) + jitter
 *
 * where `jitter` is uniformly distributed in
 * `[0, jitter * exponentialDelay)`. `attempt` is 0-indexed
 * (attempt=0 → base delay). `factor` defaults to 2 (classic
 * exponential), `jitter` defaults to 0 (no jitter).
 *
 * Inputs are validated — negative attempts treated as 0,
 * non-finite factors fall back to 2, jitter clamped to [0, 1].
 * These guards make the helper safe to call from a retry loop
 * that might receive corrupted state.
 */
export interface IBackoffOptions {
  /** Retry attempt number (0-indexed). */
  attempt: number;
  /** Delay for attempt 0, in milliseconds. */
  baseMs: number;
  /** Maximum delay before jitter, in milliseconds. */
  maxMs: number;
  /** Exponential growth factor. Default 2. */
  factor?: number;
  /**
   * Jitter fraction (0..1). When > 0, jitter is applied per `jitterMode`.
   * Default 0 (no jitter). Common choice: 0.3 to prevent thundering herds
   * across N parallel retriers.
   */
  jitter?: number;
  /**
   * Jitter distribution:
   *   - `'additive'` (default): a value from `[0, jitter * delay)` is ADDED,
   *     so the delay only ever grows. Result is NOT clamped to `maxMs`
   *     post-jitter (preserves the original behaviour of the titan-pm /
   *     scheduler callers).
   *   - `'centered'`: a value from `[-0.5, +0.5) * jitter * delay` is added,
   *     keeping the mean at the exponential value. The result IS clamped to
   *     `[minMs, maxMs]` (centered jitter can push below/above). This is the
   *     reconnect-backoff shape used by the netron transports (WIRE-4).
   */
  jitterMode?: 'additive' | 'centered';
  /**
   * Lower bound applied AFTER centered jitter (ignored for `'additive'`).
   * Default 0. The netron reconnect path uses `minMs = baseMs` so a downward
   * jitter never schedules a reconnect sooner than the base delay.
   */
  minMs?: number;
  /**
   * RNG override — defaults to `Math.random`. Lets tests
   * deterministically check the jitter envelope.
   */
  random?: () => number;
}

export type BackoffType = 'fixed' | 'linear' | 'exponential';

export interface BackoffConfig {
  /** Strategy. `exponential` by default — `initial × factor^n`. */
  type?: BackoffType;
  /** Base delay in ms. Default 300. */
  initial?: number;
  /** Multiplier (exponential) or step (linear). Default 2 for exp, 1 for linear. */
  factor?: number;
  /** Hard ceiling in ms. Default 30_000. */
  max?: number;
  /**
   * Optional jitter as a fraction of the computed delay (0..1).
   * `jitter: 0.25` adds up to ±25% random offset — prevents
   * thundering-herd on mass restart. Default 0 (deterministic).
   */
  jitter?: number;
}

/** Retry options use a zero-based attempt and may return a fractional delay. */
export function computeBackoff(options: IBackoffOptions): number;
/** Restarts use a one-based attempt, whole milliseconds and symmetric jitter. */
export function computeBackoff(attempt: number, config?: BackoffConfig): number;
export function computeBackoff(input: IBackoffOptions | number, config: BackoffConfig = {}): number {
  if (typeof input === 'number') {
    if (input <= 0) return 0;
    const { type = 'exponential', initial = 300, max = 30_000, factor = type === 'linear' ? 1 : 2, jitter = 0 } = config;
    return Math.round(delayFor({ attempt: input - 1, strategy: type, baseMs: initial, maxMs: max, factor, jitter, jitterMode: 'symmetric' }));
  }
  return delayFor(input);
}

type Schedule = Omit<IBackoffOptions, 'jitterMode'> & {
  strategy?: BackoffType;
  jitterMode?: 'symmetric' | 'centered' | 'additive';
};

function delayFor(options: Schedule): number {
  const { attempt: step, baseMs: base, maxMs: max, factor: value, jitter: fraction,
    strategy, jitterMode: mode = 'additive', minMs: min = 0, random = Math.random } = options;
  if (!(base > 0 && max > 0)) return 0;
  const attempt = Number.isFinite(step) ? Math.max(0, Math.floor(step)) : 0;
  const factor = value !== undefined && Number.isFinite(value) && (strategy ? value >= 0 : value > 0)
    ? value : strategy === 'linear' ? 1 : 2;
  const raw = strategy === 'fixed' ? base : strategy === 'linear'
    ? base + factor * attempt * base : base * Math.pow(factor, attempt);
  const delay = Math.min(raw, max);
  const jitter = fraction !== undefined && Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  if (jitter === 0) return delay;
  if (mode === 'additive') return delay + random() * delay * jitter;
  const adjustment = mode === 'symmetric' ? (random() * 2 - 1) * (delay * jitter) : (random() - 0.5) * delay * jitter;
  return Math.min(Math.max(delay + adjustment, min, 0), max);
}
