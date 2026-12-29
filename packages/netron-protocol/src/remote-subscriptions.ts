import { CORE_TASK_SUBSCRIBE, CORE_TASK_UNSUBSCRIBE } from './constants.js';

type Subscriber = (...args: unknown[]) => void;
type Request = (task: typeof CORE_TASK_SUBSCRIBE | typeof CORE_TASK_UNSUBSCRIBE, name: string) => Promise<unknown>;

// Publish the operation before invoking the transport, even for synchronous
// loopback transports. A disconnect can reject it independently of the RPC.
class Operation {
  resolve!: () => void;
  reject!: (error: unknown) => void;
  readonly ready = new Promise<void>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

class Opening extends Operation {
  // The cursor excludes events received before a listener joined. Removing
  // and re-adding the same function also starts a new interval.
  readonly listeners = new Map<Subscriber, number>();
  readonly queue: unknown[][] = [];
  forwarding = false;
}

/**
 * One remote subscription per peer and event. The remote may already be
 * forwarding events while the subscribe reply is in flight. Acknowledge those
 * emits immediately (the sender may be waiting for them), but only dispatch
 * their payloads after the remote has accepted the subscription.
 */
export class RemoteSubscriptions {
  private readonly opening = new Map<string, Opening>();
  private readonly closing = new Map<string, Operation>();
  private queued = 0;

  constructor(
    private readonly request: Request,
    private readonly onReplayError: (error: unknown) => void,
    private readonly active = new Map<string, Subscriber[]>(),
    private readonly maxQueued = 1000,
  ) {}

  async subscribe(name: string, handler: Subscriber): Promise<void> {
    const joining = this.opening.get(name);
    if (joining) {
      if (!joining.listeners.has(handler)) joining.listeners.set(handler, joining.queue.length);
      await joining.ready;
      return;
    }
    const handlers = this.active.get(name);
    if (handlers?.length) {
      // Copy on membership changes so that a handler can unsubscribe itself
      // without skipping the next listener or allocating on every emit.
      if (!handlers.includes(handler)) this.active.set(name, [...handlers, handler]);
      return;
    }

    const attempt = new Opening();
    attempt.listeners.set(handler, 0);
    this.opening.set(name, attempt);
    this.open(name, attempt).then(attempt.resolve, attempt.reject);
    await attempt.ready;
  }

  private async open(name: string, attempt: Opening): Promise<void> {
    try {
      const closing = this.closing.get(name);
      if (closing) {
        await closing.ready;
        if (this.opening.get(name) !== attempt) return;
      }
      attempt.forwarding = true;
      await this.request(CORE_TASK_SUBSCRIBE, name);
      if (this.opening.get(name) !== attempt) return;
      this.replay(attempt);
      if (this.opening.get(name) === attempt) this.active.set(name, [...attempt.listeners.keys()]);
    } finally {
      if (this.opening.get(name) === attempt) {
        this.opening.delete(name);
        this.queued -= attempt.queue.length;
      }
    }
  }

  private replay(attempt: Opening): void {
    // Keep the cursors live through synchronous callbacks. A listener may
    // leave, rejoin or trigger another event before the queue is drained.
    for (const [index, args] of attempt.queue.entries()) {
      for (const [handler, joined] of attempt.listeners) {
        if (joined > index) continue;
        // The emit reply has already gone out. A local handler exception
        // must not look like a remote refusal or suppress another listener.
        try {
          const result: unknown = handler(...args);
          if (result && typeof result === 'object') Promise.resolve(result).catch(this.onReplayError);
        } catch (error) {
          this.onReplayError(error);
        }
      }
    }
  }

  async unsubscribe(name: string, handler: Subscriber): Promise<void> {
    const joining = this.opening.get(name);
    if (joining) {
      if (!joining.listeners.delete(handler) || joining.listeners.size) return;
      await joining.ready;
      if (this.active.get(name)?.length !== 0 || this.opening.has(name)) return;
    } else {
      const handlers = this.active.get(name);
      if (!handlers) return;
      if (handlers.length) {
        const index = handlers.indexOf(handler);
        if (index < 0) return;
        this.active.set(name, handlers.filter((_, i) => i !== index));
        if (handlers.length > 1) return;
      }
    }
    // An empty entry denotes a pending or previously refused removal.
    // A caller must observe the same result or explicitly retry the removal.
    const inFlight = this.closing.get(name);
    if (inFlight) {
      await inFlight.ready;
      return;
    }
    const operation = new Operation();
    this.closing.set(name, operation);
    this.close(name, operation).then(operation.resolve, operation.reject);
    await operation.ready;
  }

  private async close(name: string, operation: Operation): Promise<void> {
    try {
      await this.request(CORE_TASK_UNSUBSCRIBE, name);
      // Keep the empty record on refusal. The next subscriber rechecks the
      // remote's idempotent subscription instead of assuming it is active.
      if (this.closing.get(name) === operation) this.active.delete(name);
    } finally {
      if (this.closing.get(name) === operation) this.closing.delete(name);
    }
  }

  emit(name: string, args: unknown[]): void {
    const attempt = this.opening.get(name);
    if (attempt) {
      if (!attempt.forwarding || !attempt.listeners.size) return;
      if (this.queued >= this.maxQueued) throw new Error('Netron pending event queue is full');
      attempt.queue.push(args);
      this.queued++;
      return;
    }
    const handlers = this.active.get(name);
    if (handlers) {
      for (const handler of handlers) handler(...args);
    }
  }

  clear(error: Error = new Error('Netron peer disconnected during subscription change')): void {
    for (const attempt of this.opening.values()) {
      attempt.queue.length = 0;
      attempt.listeners.clear();
      attempt.reject(error);
    }
    for (const operation of this.closing.values()) operation.reject(error);
    this.opening.clear();
    this.closing.clear();
    this.active.clear();
    this.queued = 0;
  }
}
