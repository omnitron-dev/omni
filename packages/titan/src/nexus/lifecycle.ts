/**
 * Lifecycle management for Nexus DI Container
 */

import { InjectionToken, ResolutionContext } from './types.js';
import { getTokenName } from './token.js';
import type { ILogger } from '../types/logger.js';

/**
 * Lifecycle constants for performance and memory management.
 * These values control history retention, performance thresholds, and GC behavior.
 */
const LIFECYCLE_CONSTANTS = {
  /** Maximum number of lifecycle events to retain in history */
  MAX_HISTORY_SIZE: 1000,
  /** Threshold in milliseconds to warn about slow resolution */
  SLOW_RESOLUTION_THRESHOLD_MS: 100,
  /** Interval in milliseconds between garbage collection checks */
  GC_INTERVAL_MS: 60000,
  /** Threshold for high instance count that triggers GC warning */
  HIGH_INSTANCE_COUNT: 1000,
} as const;

/**
 * Lifecycle events
 */
export const LifecycleEvent = {
  // Container lifecycle
  ContainerCreated: 'container:created',
  ContainerInitialized: 'container:initialized',
  ContainerDisposing: 'container:disposing',
  ContainerDisposed: 'container:disposed',

  // Registration lifecycle
  BeforeRegister: 'register:before',
  AfterRegister: 'register:after',

  // Resolution lifecycle
  BeforeResolve: 'resolve:before',
  AfterResolve: 'resolve:after',
  ResolveFailed: 'resolve:failed',

  // Instance lifecycle
  InstanceCreating: 'instance:creating',
  InstanceCreated: 'instance:created',
  InstanceInitializing: 'instance:initializing',
  InstanceInitialized: 'instance:initialized',
  InstanceDisposing: 'instance:disposing',
  InstanceDisposed: 'instance:disposed',

  // Module lifecycle
  ModuleLoading: 'module:loading',
  ModuleLoaded: 'module:loaded',
  ModuleInitializing: 'module:initializing',
  ModuleInitialized: 'module:initialized',
  ModuleDestroying: 'module:destroying',
  ModuleDestroyed: 'module:destroyed',

  // Cache lifecycle
  CacheHit: 'cache:hit',
  CacheMiss: 'cache:miss',
  CacheSet: 'cache:set',
  CacheClearing: 'cache:clearing',
  CacheCleared: 'cache:cleared',

  // Scope lifecycle
  ScopeCreated: 'scope:created',
  ScopeDisposing: 'scope:disposing',
  ScopeDisposed: 'scope:disposed',

  // Middleware lifecycle
  MiddlewareAdded: 'middleware:added',
  MiddlewareRemoved: 'middleware:removed',
  MiddlewareExecuting: 'middleware:executing',
  MiddlewareExecuted: 'middleware:executed',

  // Plugin lifecycle
  PluginInstalling: 'plugin:installing',
  PluginInstalled: 'plugin:installed',
  PluginUninstalling: 'plugin:uninstalling',
  PluginUninstalled: 'plugin:uninstalled',
} as const;
export type LifecycleEvent = (typeof LifecycleEvent)[keyof typeof LifecycleEvent];

/**
 * Lifecycle event data
 */
export interface LifecycleEventData {
  event: LifecycleEvent;
  timestamp: number;
  token?: InjectionToken<any>;
  instance?: any;
  context?: ResolutionContext;
  error?: Error;
  metadata?: Record<string, any>;
}

/**
 * Lifecycle hook handler
 */
export type LifecycleHook = (data: LifecycleEventData) => void | Promise<void>;

/**
 * Lifecycle observer interface
 */
export interface LifecycleObserver {
  /**
   * Called when an event occurs
   */
  onEvent(data: LifecycleEventData): void | Promise<void>;

  /**
   * Events to observe (if not specified, observes all)
   */
  events?: LifecycleEvent[];
}

/**
 * Lifecycle manager for managing lifecycle hooks and events
 */
export class LifecycleManager {
  private hooks = new Map<LifecycleEvent, Set<LifecycleHook>>();
  private observers = new Set<LifecycleObserver>();
  private eventHistory: LifecycleEventData[] = [];
  private maxHistorySize: number = LIFECYCLE_CONSTANTS.MAX_HISTORY_SIZE;
  private enabled = true;
  private logger?: ILogger;

  constructor(logger?: ILogger) {
    this.logger = logger;
  }

  /**
   * Set logger instance (can be set after construction when DI is ready)
   */
  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  /**
   * Register a lifecycle hook
   */
  on(event: LifecycleEvent, hook: LifecycleHook): void {
    if (!this.hooks.has(event)) {
      this.hooks.set(event, new Set());
    }
    this.hooks.get(event)!.add(hook);
  }

  /**
   * Unregister a lifecycle hook
   */
  off(event: LifecycleEvent, hook: LifecycleHook): void {
    const hooks = this.hooks.get(event);
    if (hooks) {
      hooks.delete(hook);
    }
  }

  /** Check subscriptions before constructing optional event payloads. */
  hasListeners(event: LifecycleEvent): boolean {
    if (!this.enabled) return false;
    if (this.hooks.get(event)?.size) return true;
    if (this.observers.size === 0) return false;
    for (const observer of this.observers) {
      if (!observer.events || observer.events.includes(event)) return true;
    }
    return false;
  }

  /**
   * Register a one-time lifecycle hook
   */
  once(event: LifecycleEvent, hook: LifecycleHook): void {
    const wrappedHook: LifecycleHook = async (data) => {
      // Remove the hook first to ensure it only runs once
      this.off(event, wrappedHook);
      // Then execute the original hook
      await hook(data);
    };
    this.on(event, wrappedHook);
  }

  /**
   * Emit a lifecycle event
   */
  async emit(event: LifecycleEvent, data?: Partial<LifecycleEventData>): Promise<void> {
    if (!this.enabled) return;

    const eventData: LifecycleEventData = {
      event,
      timestamp: Date.now(),
      ...data,
    };

    // Store in history
    this.addToHistory(eventData);

    // Execute hooks
    const hooks = this.hooks.get(event);
    if (hooks) {
      for (const hook of hooks) {
        try {
          await hook(eventData);
        } catch (error) {
          this.logger?.error({ err: error, event }, 'Lifecycle hook error');
        }
      }
    }

    // Notify observers
    for (const observer of this.observers) {
      if (!observer.events || observer.events.includes(event)) {
        try {
          await observer.onEvent(eventData);
        } catch (error) {
          this.logger?.error({ err: error, event }, 'Lifecycle observer error');
        }
      }
    }
  }

  /**
   * Emit a lifecycle event synchronously
   */
  emitSync(event: LifecycleEvent, data?: Partial<LifecycleEventData>): void {
    if (!this.enabled) return;

    const eventData: LifecycleEventData = {
      event,
      timestamp: Date.now(),
      ...data,
    };

    // Store in history
    this.addToHistory(eventData);

    // Execute hooks
    const hooks = this.hooks.get(event);
    if (hooks) {
      for (const hook of hooks) {
        try {
          const result = hook(eventData);
          if (result instanceof Promise) {
            result.catch((error) => {
              this.logger?.error({ err: error, event }, 'Async lifecycle hook error');
            });
          }
        } catch (error) {
          this.logger?.error({ err: error, event }, 'Lifecycle hook error');
        }
      }
    }

    // Notify observers
    for (const observer of this.observers) {
      if (!observer.events || observer.events.includes(event)) {
        try {
          const result = observer.onEvent(eventData);
          if (result instanceof Promise) {
            result.catch((error) => {
              this.logger?.error({ err: error, event }, 'Async lifecycle observer error');
            });
          }
        } catch (error) {
          this.logger?.error({ err: error, event }, 'Lifecycle observer error');
        }
      }
    }
  }

  /**
   * Add an observer
   */
  addObserver(observer: LifecycleObserver): void {
    this.observers.add(observer);
  }

  /**
   * Remove an observer
   */
  removeObserver(observer: LifecycleObserver): void {
    this.observers.delete(observer);
  }

  /**
   * Get event history
   */
  getHistory(event?: LifecycleEvent): LifecycleEventData[] {
    if (event) {
      return this.eventHistory.filter((e) => e.event === event);
    }
    return [...this.eventHistory];
  }

  /**
   * Clear event history
   */
  clearHistory(): void {
    this.eventHistory = [];
  }

  /**
   * Enable/disable lifecycle events
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /**
   * Check if enabled
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Set max history size
   */
  setMaxHistorySize(size: number): void {
    this.maxHistorySize = size;
    this.trimHistory();
  }

  /**
   * Add event to history
   */
  private addToHistory(data: LifecycleEventData): void {
    this.eventHistory.push(data);
    this.trimHistory();
  }

  /**
   * Trim history to max size
   */
  private trimHistory(): void {
    if (this.eventHistory.length > this.maxHistorySize) {
      this.eventHistory = this.eventHistory.slice(-this.maxHistorySize);
    }
  }

  /**
   * Clear all hooks and observers
   */
  clear(): void {
    this.hooks.clear();
    this.observers.clear();
    this.eventHistory = [];
  }
}

/**
 * Built-in lifecycle observers
 */

/**
 * Performance monitoring observer
 */
export class PerformanceObserver implements LifecycleObserver {
  private metrics = new Map<string, { count: number; totalTime: number; avgTime: number }>();
  private activeTimers = new Map<string, number>();
  private logger?: ILogger;

  events = [LifecycleEvent.BeforeResolve, LifecycleEvent.AfterResolve, LifecycleEvent.ResolveFailed];

  constructor(logger?: ILogger) {
    this.logger = logger;
  }

  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  onEvent(data: LifecycleEventData): void {
    const key = getTokenName(data.token);

    if (data.event === LifecycleEvent.BeforeResolve) {
      this.activeTimers.set(key, Date.now());
    } else if (data.event === LifecycleEvent.AfterResolve || data.event === LifecycleEvent.ResolveFailed) {
      const start = this.activeTimers.get(key);
      if (start) {
        const duration = Date.now() - start;
        this.updateMetrics(key, duration);
        this.activeTimers.delete(key);

        if (duration > LIFECYCLE_CONSTANTS.SLOW_RESOLUTION_THRESHOLD_MS) {
          this.logger?.warn({ token: key, durationMs: duration }, 'Slow resolution detected');
        }
      }
    }
  }

  private updateMetrics(key: string, duration: number): void {
    const current = this.metrics.get(key) || { count: 0, totalTime: 0, avgTime: 0 };
    current.count++;
    current.totalTime += duration;
    current.avgTime = current.totalTime / current.count;
    this.metrics.set(key, current);
  }

  getMetrics(): Map<string, { count: number; totalTime: number; avgTime: number }> {
    return new Map(this.metrics);
  }

  clearMetrics(): void {
    this.metrics.clear();
    this.activeTimers.clear();
  }
}

/**
 * Memory monitoring observer
 */
export class MemoryObserver implements LifecycleObserver {
  private instanceCounts = new Map<string, number>();
  private lastGC = Date.now();
  private gcInterval = LIFECYCLE_CONSTANTS.GC_INTERVAL_MS;
  private logger?: ILogger;

  events = [LifecycleEvent.InstanceCreated, LifecycleEvent.InstanceDisposed];

  constructor(logger?: ILogger) {
    this.logger = logger;
  }

  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  onEvent(data: LifecycleEventData): void {
    const key = getTokenName(data.token);

    if (data.event === LifecycleEvent.InstanceCreated) {
      const count = this.instanceCounts.get(key) || 0;
      this.instanceCounts.set(key, count + 1);
    } else if (data.event === LifecycleEvent.InstanceDisposed) {
      const count = this.instanceCounts.get(key) || 0;
      if (count > 0) {
        this.instanceCounts.set(key, count - 1);
      }
    }

    // Check if GC should be suggested
    if (Date.now() - this.lastGC > this.gcInterval) {
      const totalInstances = Array.from(this.instanceCounts.values()).reduce((a, b) => a + b, 0);
      if (totalInstances > LIFECYCLE_CONSTANTS.HIGH_INSTANCE_COUNT) {
        this.logger?.warn({ instanceCount: totalInstances }, 'High instance count detected');
        if (global.gc) {
          global.gc();
          this.lastGC = Date.now();
        }
      }
    }
  }

  getInstanceCounts(): Map<string, number> {
    return new Map(this.instanceCounts);
  }

  clearCounts(): void {
    this.instanceCounts.clear();
  }
}

/**
 * Audit logging observer
 */
export class AuditObserver implements LifecycleObserver {
  private auditLog: Array<{
    timestamp: number;
    event: string;
    token?: string;
    user?: string;
    metadata?: any;
  }> = [];

  constructor(private getUserContext?: () => { user?: string; [key: string]: any }) {}

  async onEvent(data: LifecycleEventData): Promise<void> {
    const userContext = this.getUserContext ? this.getUserContext() : {};

    const entry = {
      timestamp: data.timestamp,
      event: data.event,
      token: data.token ? getTokenName(data.token) : undefined,
      user: userContext.user,
      metadata: {
        ...data.metadata,
        ...userContext,
      },
    };

    this.auditLog.push(entry);

    // Could also send to external audit service
    // await this.sendToAuditService(entry);
  }

  getAuditLog(): typeof this.auditLog {
    return [...this.auditLog];
  }

  clearLog(): void {
    this.auditLog = [];
  }
}
