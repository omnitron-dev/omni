/**
 * SubscriptionManager - Manages WebSocket event subscriptions
 */

import {
  CORE_TASK_EMIT,
  CORE_TASK_SUBSCRIBE,
  CORE_TASK_UNSUBSCRIBE,
  isSubscribeResponse,
  type WebSocketClient,
} from '@omnitron-dev/netron-browser';
import type { Unsubscribe, EventHandler, SubscriptionStatus } from '../core/types.js';

export interface SubscriptionReading {
  status: Exclude<SubscriptionStatus, 'idle'>;
  generation: number;
  error?: Error;
}

export interface SubscriptionObserver {
  backend?: string;
  onStatus?: (reading: SubscriptionReading) => void;
  retry?: boolean;
}

/**
 * Subscription entry
 */
interface Subscription {
  event: string;
  handlers: Map<EventHandler, SubscriptionObserver['onStatus']>;
  reading: SubscriptionReading;
}

/**
 * SubscriptionManager
 *
 * Manages event subscriptions over WebSocket, handling
 * subscription lifecycle and message routing.
 */
export class SubscriptionManager {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly discardBuffers = new Set<() => void>();
  // Explicit reconnect may replace the entire manager, not just its socket.
  private static nextGeneration = 0;
  private generation = ++SubscriptionManager.nextGeneration;

  constructor(private readonly wsClient: WebSocketClient) {}

  private readonly onConnect = () => {
    for (const sub of this.subscriptions.values()) {
      if (sub.reading.status !== 'pending' && sub.reading.status !== 'accepted') void this.subscribeOnServer(sub);
    }
  };

  private readonly onDisconnect = () => {
    this.generation = ++SubscriptionManager.nextGeneration;
    for (const discard of this.discardBuffers) discard();
    for (const sub of [...this.subscriptions.values()]) this.update(sub, 'disconnected');
  };

  private update(sub: Subscription, status: SubscriptionReading['status'], error?: Error): void {
    const reading = Object.freeze({ status, generation: this.generation, error });
    sub.reading = reading;
    for (const [handler, notify] of [...sub.handlers]) {
      if (notify && sub.handlers.get(handler) === notify && sub.reading === reading) this.notify(notify, reading);
    }
  }

  private notify(listener: NonNullable<SubscriptionObserver['onStatus']>, reading: SubscriptionReading): void {
    try { listener(reading); }
    catch (error) { console.error('Error in subscription status listener:', error); }
  }

  // Netron forwards subscribed events as runTask('emit', name, ...args).
  // WebSocketClient routes incoming tasks and acknowledges them on the wire.
  private readonly onTask = (task: string, event: unknown, ...args: unknown[]) => {
    if (task === CORE_TASK_EMIT && typeof event === 'string') this.dispatchEvent(event, args);
  };

  private detach(): void {
    this.wsClient.off('connect', this.onConnect);
    this.wsClient.off('disconnect', this.onDisconnect);
    this.wsClient.off('task', this.onTask);
  }

  /**
   * Dispatch event to handlers
   */
  private dispatchEvent(event: string, data: unknown): void {
    const subscription = this.subscriptions.get(event);
    if (!subscription || (subscription.reading.status !== 'pending' && subscription.reading.status !== 'accepted')) return;

    for (const handler of [...subscription.handlers.keys()]) {
      if (!subscription.handlers.has(handler)) continue;
      try {
        handler(data);
      } catch (error) {
        console.error(`Error in subscription handler for "${event}":`, error);
      }
    }
  }

  // ============================================================================
  // Subscription Management
  // ============================================================================

  /**
   * Subscribe to an event
   */
  subscribe<T = unknown>(event: string, handler: EventHandler<T>, observer: SubscriptionObserver = {}): Unsubscribe {
    let subscription = this.subscriptions.get(event);

    if (!subscription) {
      if (this.subscriptions.size === 0) {
        this.wsClient.on('connect', this.onConnect);
        this.wsClient.on('disconnect', this.onDisconnect);
        this.wsClient.on('task', this.onTask);
      }
      subscription = {
        event,
        handlers: new Map(),
        reading: { status: 'disconnected', generation: this.generation },
      };
      this.subscriptions.set(event, subscription);
    }

    subscription.handlers.set(handler as EventHandler, observer.onStatus);
    const { status } = subscription.reading;
    if (this.wsClient.isConnected() && (status === 'disconnected' ||
        (observer.retry && (status === 'refused' || status === 'unconfirmed')))) {
      void this.subscribeOnServer(subscription);
    } else if (observer.onStatus) {
      this.notify(observer.onStatus, subscription.reading);
    }

    return () => {
      if (this.subscriptions.get(event) === subscription) this.unsubscribe(event, handler as EventHandler);
    };
  }

  /**
   * Unsubscribe a handler from an event
   */
  private unsubscribe(event: string, handler: EventHandler): void {
    const subscription = this.subscriptions.get(event);
    if (!subscription) return;

    subscription.handlers.delete(handler);

    // Unsubscribe from server if no more handlers
    if (subscription.handlers.size === 0) {
      this.subscriptions.delete(event);
      if (this.subscriptions.size === 0) this.detach();
      void this.unsubscribeOnServer(event);
    }
  }

  /**
   * Subscribe to event on server
   */
  private async subscribeOnServer(sub: Subscription): Promise<void> {
    // NetronReactClient may attach us after the initial handshake.
    if (!this.wsClient.isConnected()) return;
    const generation = this.generation;
    const { event } = sub;
    const current = () => generation === this.generation && this.subscriptions.get(event) === sub;
    this.update(sub, 'pending');
    if (!current()) return;

    try {
      const response = await this.wsClient.runTask(CORE_TASK_SUBSCRIBE, event);
      if (!current()) return;
      // Titan returns void (null on the wire). Also accept the explicit
      // SubscribeResponse, but never infer acceptance from an arbitrary payload.
      if (response == null || (isSubscribeResponse(response) && response.success)) this.update(sub, 'accepted');
      else if (response === false || isSubscribeResponse(response)) {
        this.update(sub, 'refused', Error('The server refused this subscription'));
      } else this.update(sub, 'unconfirmed', Error('Invalid subscription acknowledgement'));
    } catch (error) {
      if (!current()) return;
      // runTask rejects a negative reply with the decoded wire payload.
      // Local errors (send, transport, timeout) provide no remote decision.
      if (error instanceof Error) this.update(sub, 'unconfirmed', error);
      else this.update(sub, 'refused', Error('The server refused this subscription'));
    }
  }

  /**
   * Unsubscribe from event on server
   */
  private async unsubscribeOnServer(event: string): Promise<void> {
    if (!this.wsClient.isConnected()) return;

    try {
      await this.wsClient.runTask(CORE_TASK_UNSUBSCRIBE, event);
    } catch (error) {
      if (!this.wsClient.isConnected()) return; // Disconnect already releases the peer's subscriptions.
      console.error(`Failed to unsubscribe from "${event}":`, error);
    }
  }

  // ============================================================================
  // Buffer Support
  // ============================================================================

  /**
   * Create a buffered subscription
   */
  subscribeBuffered<T = unknown>(
    event: string,
    handler: EventHandler<T[]>,
    options: {
      size: number;
      timeout: number;
      strategy: 'latest' | 'all' | 'first';
    }
  ): Unsubscribe {
    const buffer: T[] = [];
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const discard = () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      timeoutId = undefined;
      buffer.length = 0;
    };
    this.discardBuffers.add(discard);

    const flush = () => {
      if (buffer.length === 0) return;

      let data: T[];
      switch (options.strategy) {
        case 'latest':
          data = [buffer[buffer.length - 1]!];
          break;
        case 'first':
          data = [buffer[0]!];
          break;
        case 'all':
        default:
          data = [...buffer];
      }

      discard();
      handler(data);
    };

    const scheduleFlush = () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      timeoutId = setTimeout(flush, options.timeout);
    };

    const bufferedHandler: EventHandler<T> = (data) => {
      buffer.push(data);

      if (buffer.length >= options.size) {
        flush();
      } else {
        scheduleFlush();
      }
    };

    const unsubscribe = this.subscribe(event, bufferedHandler);

    return () => {
      if (!this.discardBuffers.delete(discard)) return;
      unsubscribe();
      flush(); // Explicit buffered unsubscribe still delivers the remaining batch synchronously.
    };
  }

  // ============================================================================
  // Utility Methods
  // ============================================================================

  /**
   * Get list of active subscriptions
   */
  getActiveSubscriptions(): string[] {
    return Array.from(this.subscriptions.keys());
  }

  /**
   * Get subscription handler count
   */
  getHandlerCount(event: string): number {
    return this.subscriptions.get(event)?.handlers.size ?? 0;
  }

  /**
   * Check local listener ownership. Remote acknowledgement is reported through onStatus.
   */
  isSubscribed(event: string): boolean {
    const subscription = this.subscriptions.get(event);
    return subscription !== undefined && subscription.handlers.size > 0;
  }

  /**
   * Cleanup all subscriptions
   */
  cleanup(): void {
    this.detach();
    this.onDisconnect();
    this.discardBuffers.clear();
    for (const sub of this.subscriptions.values()) {
      sub.handlers.clear();
      void this.unsubscribeOnServer(sub.event);
    }
    this.subscriptions.clear();
  }

  /**
   * Get statistics
   */
  getStats(): {
    totalSubscriptions: number;
    totalHandlers: number;
    pendingSubscriptions: number;
    serverSubscribed: number;
  } {
    let totalHandlers = 0;
    let serverSubscribed = 0;
    let pendingSubscriptions = 0;

    for (const sub of this.subscriptions.values()) {
      totalHandlers += sub.handlers.size;
      if (sub.reading.status === 'accepted') serverSubscribed++;
      else if (sub.reading.status !== 'pending') pendingSubscriptions++;
    }

    return {
      totalSubscriptions: this.subscriptions.size,
      totalHandlers,
      pendingSubscriptions,
      serverSubscribed,
    };
  }
}
