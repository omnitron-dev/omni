/**
 * SubscriptionManager - Manages WebSocket event subscriptions
 */

import {
  CORE_TASK_EMIT,
  CORE_TASK_SUBSCRIBE,
  CORE_TASK_UNSUBSCRIBE,
  type WebSocketClient,
} from '@omnitron-dev/netron-browser';
import type { Unsubscribe, EventHandler } from '../core/types.js';

/**
 * Subscription entry
 */
interface Subscription {
  event: string;
  handlers: Set<EventHandler>;
  status: 'pending' | 'subscribing' | 'subscribed';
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
  private generation = 0;

  constructor(private readonly wsClient: WebSocketClient) {}

  private readonly onConnect = () => {
    for (const sub of this.subscriptions.values()) {
      if (sub.status === 'pending') void this.subscribeOnServer(sub);
    }
  };

  private readonly onDisconnect = () => {
    this.generation++;
    for (const sub of this.subscriptions.values()) sub.status = 'pending';
    for (const discard of this.discardBuffers) discard();
  };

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
    if (!subscription) return;

    for (const handler of [...subscription.handlers]) {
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
  subscribe<T = unknown>(event: string, handler: EventHandler<T>): Unsubscribe {
    let subscription = this.subscriptions.get(event);

    if (!subscription) {
      if (this.subscriptions.size === 0) {
        this.wsClient.on('connect', this.onConnect);
        this.wsClient.on('disconnect', this.onDisconnect);
        this.wsClient.on('task', this.onTask);
      }
      subscription = {
        event,
        handlers: new Set(),
        status: 'pending',
      };
      this.subscriptions.set(event, subscription);
    }

    subscription.handlers.add(handler as EventHandler);

    // Subscribe on server if this is the first handler
    if (subscription.handlers.size === 1 && subscription.status === 'pending') {
      void this.subscribeOnServer(subscription);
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
    sub.status = 'subscribing';

    try {
      await this.wsClient.runTask(CORE_TASK_SUBSCRIBE, event);
      if (current()) sub.status = 'subscribed';
    } catch (error) {
      if (!current()) return;
      sub.status = 'pending';
      console.error(`Failed to subscribe to "${event}" — queued for the next reconnect:`, error);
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
   * Check if subscribed to event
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
    for (const discard of this.discardBuffers) discard();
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
      if (sub.status === 'subscribed') serverSubscribed++;
      if (sub.status === 'pending') pendingSubscriptions++;
    }

    return {
      totalSubscriptions: this.subscriptions.size,
      totalHandlers,
      pendingSubscriptions,
      serverSubscribed,
    };
  }
}
