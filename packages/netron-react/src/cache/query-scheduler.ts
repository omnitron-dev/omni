/** Admission is per cache, after query-key coalescing and before any RPC. */
export interface QueryLimits {
  /** Concurrent distinct reads, including retry delays. Default 16. */
  maxConcurrent?: number;
  /** Extra FIFO slots for distinct reads. Zero rejects excess work immediately. Default 256. */
  maxQueued?: number;
}

export class QueryCapacityError extends Error {
  readonly retryable = false;
  constructor() {
    super('Query capacity exhausted');
    this.name = 'QueryCapacityError';
  }
}

interface WaitingRead {
  start(): void;
}

export class QueryScheduler {
  private readonly concurrency: number;
  private readonly capacity: number;
  private readonly waiting = new Set<WaitingRead>();
  private active = 0;
  private peak = 0;
  private peakQueued = 0;
  private started = 0;
  private joined = 0;
  private rejected = 0;
  private cancelled = 0;
  private retries = 0;

  constructor({ maxConcurrent = 16, maxQueued = 256 }: QueryLimits = {}) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError('Invalid maxConcurrent');
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) throw new RangeError('Invalid maxQueued');
    this.concurrency = maxConcurrent;
    this.capacity = maxQueued;
  }

  join() { this.joined++; }
  readonly onRetry = () => { this.retries++; };

  /** Refuse speculative work before allocating any state for its key. */
  rejectIfFull(): boolean {
    if (this.active < this.concurrency || this.waiting.size < this.capacity) return false;
    this.rejected++;
    return true;
  }

  stats() {
    // No keys, labels, payloads, transport errors, identities or timestamps.
    return { active: this.active, queued: this.waiting.size, peak: this.peak, peakQueued: this.peakQueued,
      started: this.started, joined: this.joined, rejected: this.rejected, cancelled: this.cancelled, retries: this.retries };
  }

  run<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        this.cancelled++;
        if (this.waiting.delete(entry)) reject(signal.reason);
        // An active transport may ignore abort. Keep its slot until it really settles.
      };
      const settle = () => {
        signal.removeEventListener('abort', cancel);
        this.active--;
        const next = this.waiting.values().next().value;
        if (next) {
          this.waiting.delete(next);
          next.start();
        }
      };
      const entry = { start: () => {
        this.started++;
        this.peak = Math.max(this.peak, ++this.active);
        // A synchronous exception must release exactly the same slot as an async rejection.
        const invoke = async () => read();
        invoke().then(value => { settle(); resolve(value); }, error => { settle(); reject(error); });
      } };
      if (signal.aborted) { this.cancelled++; reject(signal.reason); return; }
      if (this.rejectIfFull()) {
        reject(new QueryCapacityError());
        return;
      }
      signal.addEventListener('abort', cancel, { once: true });
      if (this.active < this.concurrency) entry.start();
      else {
        this.waiting.add(entry);
        this.peakQueued = Math.max(this.peakQueued, this.waiting.size);
      }
    });
  }
}
