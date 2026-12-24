import { selectServiceName } from './service-selection.js';

// Use type-only imports from interfaces to break circular dependencies
import type { INetron, IPeer, EventSubscriber } from './interfaces/core-types.js';
import { Interface } from './interface.js';
import { Definition } from './definition.js';
import { NetronErrors, Errors } from '../errors/index.js';
import { LRUCache, type LRUCacheOptions } from '../utils/lru-cache.js';

/**
 * Default cache configuration for definition caching.
 * These values can be overridden via AbstractPeerOptions.
 */
export const DEFAULT_DEFINITION_CACHE_OPTIONS = {
  /** Maximum number of cached definitions (default: 500) */
  maxSize: 500,
  /** TTL in milliseconds (default: 5 minutes) */
  ttl: 5 * 60 * 1000,
  /** Cleanup interval in milliseconds (default: 1 minute) */
  cleanupInterval: 60 * 1000,
} as const;

/**
 * Configuration options for AbstractPeer definition cache.
 */
export interface DefinitionCacheOptions {
  /**
   * Maximum number of definitions to cache.
   * When exceeded, least recently used definitions are evicted.
   * @default 500
   */
  maxSize?: number;

  /**
   * Time-to-live in milliseconds for cached definitions.
   * Definitions older than this are automatically evicted.
   * Set to 0 to disable TTL-based expiration.
   * @default 300000 (5 minutes)
   */
  ttl?: number;

  /**
   * Interval in milliseconds for TTL cleanup sweep.
   * @default 60000 (1 minute)
   */
  cleanupInterval?: number;

  /**
   * Disable caching entirely. Useful for testing or when
   * definitions change frequently.
   * @default false
   */
  disabled?: boolean;
}

/**
 * Abstract base class representing a peer in the Netron network.
 * Provides core functionality for service discovery, interface management,
 * and communication between peers.
 *
 * @abstract
 */
export abstract class AbstractPeer implements IPeer {
  /**
   * Internal map storing interface instances and their reference counts.
   * Key is the definition ID, value contains the interface instance and its reference count.
   * Used for managing interface lifecycle and preventing memory leaks.
   */
  protected interfaces = new Map<string, { instance: Interface; refCount: number }>();

  /**
   * LRU cache of service definitions indexed by qualified service name (name@version).
   * This cache reduces network overhead by storing previously fetched definitions.
   *
   * Features:
   * - LRU eviction when maxSize is reached (prevents unbounded memory growth)
   * - TTL-based expiration (ensures stale definitions are refreshed)
   * - Automatic cleanup on background timer
   *
   * The cache can be manually invalidated using invalidateDefinitionCache().
   * Cache statistics can be retrieved via getDefinitionCacheStats().
   */
  protected definitionCache: LRUCache<string, Definition>;

  /**
   * Whether definition caching is disabled.
   */
  protected definitionCacheDisabled: boolean;

  // Only the definition lookup is shared. Each waiter must acquire its own
  // reference to the interface, including when the lookup was already pending.
  private readonly pendingDefinitions = new Map<string, { promise: Promise<Definition>; invalidated: boolean }>();

  /**
   * Cache for compiled regex patterns used in wildcard matching.
   * Key is the pattern string, value is the compiled RegExp.
   * This avoids recompiling the same pattern on every match check.
   */
  private patternRegexCache = new Map<string, RegExp>();

  /**
   * Maximum number of patterns to cache to prevent unbounded memory growth.
   */
  private static readonly MAX_PATTERN_CACHE_SIZE = 100;

  /**
   * Constructs a new AbstractPeer instance.
   *
   * @param {INetron} netron - The Netron instance this peer belongs to
   * @param {string} id - Unique identifier for this peer
   * @param {DefinitionCacheOptions} [cacheOptions] - Optional cache configuration
   */
  constructor(
    public netron: INetron,
    public id: string,
    cacheOptions?: DefinitionCacheOptions
  ) {
    this.definitionCacheDisabled = cacheOptions?.disabled ?? false;

    // Initialize LRU cache with TTL support
    const options: LRUCacheOptions<string, Definition> = {
      maxSize: cacheOptions?.maxSize ?? DEFAULT_DEFINITION_CACHE_OPTIONS.maxSize,
      ttl: cacheOptions?.ttl ?? DEFAULT_DEFINITION_CACHE_OPTIONS.ttl,
      cleanupInterval: cacheOptions?.cleanupInterval ?? DEFAULT_DEFINITION_CACHE_OPTIONS.cleanupInterval,
      updateOnGet: true, // Mark definitions as recently used on access
    };

    this.definitionCache = new LRUCache<string, Definition>(options);
  }

  /**
   * Sets a property value or calls a method on the remote peer.
   *
   * @param {string} defId - Unique identifier of the definition context
   * @param {string} name - Name of the property or method
   * @param {any} value - Value to set or arguments for method call
   * @returns {Promise<void>} Resolves when operation completes
   * @abstract
   */
  abstract set(defId: string, name: string, value: any): Promise<void>;

  /**
   * Retrieves a property value or calls a method on the remote peer.
   *
   * @param {string} defId - Unique identifier of the definition context
   * @param {string} name - Name of the property or method
   * @returns {Promise<any>} Resolves with the property value or method result
   * @abstract
   */
  abstract get(defId: string, name: string): Promise<any>;

  /**
   * Invokes a method on the remote peer with specified arguments.
   *
   * @param {string} defId - Unique identifier of the definition context
   * @param {string} method - Name of the method to invoke
   * @param {any[]} args - Array of arguments to pass to the method
   * @returns {Promise<any>} Resolves with the method's return value
   * @abstract
   */
  abstract call(defId: string, method: string, args: any[]): Promise<any>;

  /**
   * Subscribes to an event emitted by the remote peer.
   *
   * @param {string} eventName - Name of the event to subscribe to
   * @param {EventSubscriber} handler - Function to handle event notifications
   * @returns {Promise<void> | void} Resolves when subscription is complete
   * @abstract
   */
  abstract subscribe(eventName: string, handler: EventSubscriber): Promise<void> | void;

  /**
   * Unsubscribes from a previously subscribed event.
   *
   * @param {string} eventName - Name of the event to unsubscribe from
   * @param {EventSubscriber} handler - Handler function to remove
   * @returns {Promise<void> | void} Resolves when unsubscription is complete
   * @abstract
   */
  abstract unsubscribe(eventName: string, handler: EventSubscriber): Promise<void> | void;

  /**
   * Exposes a service instance to be accessible by other peers.
   *
   * @param {any} instance - The service instance to expose
   * @returns {Promise<Definition>} Resolves with the service definition
   * @abstract
   */
  abstract exposeService(instance: any): Promise<Definition>;

  /**
   * Removes a previously exposed service from accessibility.
   *
   * @param {string} ctxId - Context identifier of the service to unexpose
   * @param {boolean} [releaseOriginated] - Whether to release originated services
   * @returns {Promise<void>} Resolves when service is unexposed
   * @abstract
   */
  abstract unexposeService(ctxId: string, releaseOriginated?: boolean): Promise<void>;

  /**
   * Removes all services exposed by this peer.
   * Iterates through all service names and unexposes each one.
   *
   * NET-11: `unexposeService` is async — it awaits a child-interface
   * release cascade and map deletions. Each call is now awaited
   * sequentially, so this method resolves only once every service is
   * fully torn down, and a rejection surfaces to the caller instead of
   * escaping as an unhandled promise. Sequential (not Promise.all)
   * because the cascade mutates shared per-peer state. Service names are
   * snapshotted (getServiceNames() returns a fresh array), so deleting
   * from the underlying map as we iterate is safe.
   */
  async unexposeAllServices(): Promise<void> {
    for (const ctxId of this.getServiceNames()) {
      await this.unexposeService(ctxId);
    }
  }

  /**
   * Retrieves names of all services currently exposed by this peer.
   *
   * @returns {string[]} Array of service names
   * @abstract
   */
  abstract getServiceNames(): string[];

  /**
   * Queries the remote peer for a service definition.
   * This method must be implemented by subclasses to handle the actual
   * communication with the remote peer (e.g., via WebSocket task or HTTP request).
   *
   * @param {string} qualifiedName - Service name with version (name@version)
   * @returns {Promise<Definition>} Resolves with the service definition
   * @abstract
   * @protected
   */
  protected abstract queryInterfaceRemote(qualifiedName: string): Promise<Definition>;

  /** Only transports with a peer-wide request deadline may opt in. */
  protected canShareDiscovery(): boolean {
    return false;
  }

  /** Publish a remote definition only after the lookup is still known to be current. */
  protected registerDiscoveredDefinition?(definition: Definition): void;

  /**
   * Queries and retrieves an interface for a specified service.
   * Handles version resolution, caching, and interface creation.
   *
   * Flow:
   * 1. Parse service name and version
   * 2. Check definition cache (LRU with TTL)
   * 3. If not cached, query remote peer via queryInterfaceRemote()
   * 4. Cache the definition (with automatic LRU eviction and TTL expiration)
   * 5. Create and return interface
   *
   * @template T - Type of the interface to return
   * @param {string} qualifiedName - Service name with optional version (name@version)
   * @returns {Promise<T>} Resolves with the requested interface instance
   */
  async queryInterface<T>(qualifiedName: string): Promise<T> {
    let name: string;
    let version: string | undefined;

    // Parse service name and version
    if (qualifiedName.includes('@')) {
      [name, version] = qualifiedName.split('@') as [string, string | undefined];
    } else {
      name = qualifiedName;
      version = '*';
    }

    // Normalize the qualified name for caching
    const normalizedName = version === '*' || !version ? name : `${name}@${version}`;

    // Check definition cache first (unless caching is disabled)
    let def: Definition | undefined;
    if (!this.definitionCacheDisabled) {
      def = this.definitionCache.get(normalizedName);

      // Verify cached definition still exists (could be deleted after releaseInterface)
      if (def) {
        try {
          this.getDefinitionById(def.id);
        } catch {
          // Definition was deleted, invalidate cache entry
          this.definitionCache.delete(normalizedName);
          def = undefined;
        }
      }
    }

    if (!def) {
      try {
        def = normalizedName === name
          ? this.findLatestServiceVersion(name)
          : this.getDefinitionByServiceName(normalizedName);
      } catch {
        const share = !this.definitionCacheDisabled && this.canShareDiscovery();
        const pending = share ? this.pendingDefinitions.get(normalizedName) : undefined;
        const lookup = pending ?? { promise: this.queryInterfaceRemote(normalizedName), invalidated: false };
        if (share && !pending) this.pendingDefinitions.set(normalizedName, lookup);
        try {
          def = await lookup.promise;
          if (lookup.invalidated || (share && !this.canShareDiscovery())) {
            throw Errors.conflict('Service discovery was invalidated');
          }
          if (pending) return this.queryInterfaceByDefId(def.id, def);
          this.registerDiscoveredDefinition?.(def);
        } finally {
          // A retry or an invalidation may have installed a newer lookup.
          if (share && this.pendingDefinitions.get(normalizedName) === lookup) {
            this.pendingDefinitions.delete(normalizedName);
          }
        }
      }

      // Cache the definition (LRU cache handles eviction automatically)
      if (!this.definitionCacheDisabled) {
        this.definitionCache.set(normalizedName, def);
      }
    }

    // Create and return interface
    return this.queryInterfaceByDefId(def.id, def);
  }

  /**
   * Retrieves an interface instance by its definition ID.
   * Manages interface caching and reference counting.
   *
   * @template T - Type of the interface to return
   * @param {string} defId - Definition ID of the interface
   * @param {Definition} [def] - Optional pre-fetched definition
   * @returns {T} The interface instance
   */
  queryInterfaceByDefId<T>(defId: string, def?: Definition): T {
    if (!def) {
      def = this.getDefinitionById(defId);
    }

    let iInfo = this.interfaces.get(defId);
    if (iInfo !== void 0) {
      iInfo.refCount++;
      return iInfo.instance as T;
    }

    const instance = Interface.create(def, this);
    iInfo = { instance, refCount: 1 };
    this.interfaces.set(def.id, iInfo);
    return instance as T;
  }

  /**
   * Releases a previously queried interface.
   * Handles reference counting and cleanup of dependent interfaces.
   *
   * @template T - Type of the interface to release
   * @param {T} iInstance - Interface instance to release
   * @param {Set<string>} [released] - Set of already released definition IDs
   * @returns {Promise<void>} Resolves when interface is released
   * @throws {Error} If interface is invalid or not found
   */
  async releaseInterface<T>(iInstance: T, released = new Set<string>()) {
    // Duck-type check: any object with $def property is considered an interface
    // This supports both Interface and HttpInterface instances
    const hasDefProperty = iInstance && typeof iInstance === 'object' && '$def' in iInstance;
    if (!hasDefProperty || !(iInstance as any).$def) {
      throw Errors.badRequest('Invalid interface');
    }

    const defId = (iInstance as any).$def.id;
    if (released.has(defId)) return;
    released.add(defId);

    const iInfo = this.interfaces.get(defId);
    if (!iInfo) {
      throw Errors.badRequest('Invalid interface');
    }

    iInfo.refCount--;
    if (iInfo.refCount === 0) {
      this.interfaces.delete(defId);

      // NET-2: snapshot the child interfaces BEFORE recursing. Each recursive
      // release mutates `this.interfaces` (deletes entries), so iterating the
      // live map would skip entries / behave unpredictably. Thread the shared
      // `released` set so a cyclic parentId can't recurse forever, and AWAIT
      // each child release so failures surface instead of becoming
      // fire-and-forget unhandled rejections.
      const children: any[] = [];
      for (const i of this.interfaces.values()) {
        if ((i.instance as any).$def?.parentId === defId) {
          children.push(i.instance);
        }
      }
      for (const child of children) {
        await this.releaseInterface(child, released);
      }

      await this.releaseInterfaceInternal(iInstance);
      (iInstance as any).$def = undefined;
      (iInstance as any).$peer = undefined;
    }
  }

  /**
   * Internal method to handle interface release.
   *
   * @param {any} iInstance - Interface instance to release
   * @returns {Promise<void>} Resolves when internal release is complete
   * @abstract
   */
  protected abstract releaseInterfaceInternal(iInstance: any): Promise<void>;

  /**
   * Retrieves a definition by its unique identifier.
   *
   * @param {string} defId - Definition ID to look up
   * @returns {Definition} The definition object
   * @abstract
   */
  protected abstract getDefinitionById(defId: string): Definition;

  /**
   * Retrieves a definition by its service name.
   *
   * @param {string} name - Service name to look up
   * @returns {Definition} The definition object
   * @abstract
   */
  protected abstract getDefinitionByServiceName(name: string): Definition;

  /**
   * Finds the latest version of a service by its name.
   * This method implements a sophisticated version resolution strategy that:
   * 1. First attempts to find an exact match without version specification
   * 2. If that fails, searches for all versions of the service and returns the latest one
   *
   * @param {string} serviceName - The name of the service to find. Can be either:
   *                              - A simple name (e.g., 'auth')
   *                              - A name with version (e.g., 'auth@1.0.0')
   * @returns {Definition} The Definition object representing the latest version of the service
   * @throws {Error} If no matching service is found
   *
   * @example
   * // Returns the latest version of the 'auth' service
   * const latestAuth = findLatestServiceVersion('auth');
   *
   * @example
   * // Returns the latest version of the 'auth' service
   * const latestAuth = findLatestServiceVersion('auth@1.0.0');
   */
  protected findLatestServiceVersion(serviceName: string): Definition {
    const selected = selectServiceName(this.getServiceNames(), serviceName);
    if (!selected) throw NetronErrors.serviceNotFound(serviceName);
    return this.getDefinitionByServiceName(selected);
  }

  /**
   * Invalidates cached definitions matching the given pattern.
   * Supports wildcard patterns using * for matching multiple services.
   *
   * @param {string} [pattern] - Optional pattern to match service names.
   *                            If not provided, all cached definitions are invalidated.
   *                            Supports wildcard (*) for pattern matching.
   * @returns {number} The number of cache entries invalidated
   *
   * @example
   * // Invalidate specific service
   * peer.invalidateDefinitionCache('userService@1.0.0');
   *
   * @example
   * // Invalidate all services starting with "user"
   * peer.invalidateDefinitionCache('user*');
   *
   * @example
   * // Invalidate all cached definitions
   * peer.invalidateDefinitionCache();
   */
  invalidateDefinitionCache(pattern?: string): number {
    this.invalidatePendingDefinitions(pattern);
    let invalidatedCount = 0;

    // If no pattern, clear entire cache
    if (pattern === undefined) {
      invalidatedCount = this.definitionCache.size;
      this.definitionCache.clear();
      return invalidatedCount;
    }

    // Pattern matching
    const keysToDelete: string[] = [];

    for (const key of this.definitionCache.keys()) {
      if (this.matchesPattern(key, pattern)) {
        keysToDelete.push(key);
      }
    }

    // Delete matched keys
    for (const key of keysToDelete) {
      this.definitionCache.delete(key);
      invalidatedCount++;
    }

    return invalidatedCount;
  }

  /**
   * Clears all cached service definitions.
   * This is equivalent to calling invalidateDefinitionCache() with no arguments.
   *
   * @returns {number} The number of cache entries cleared
   */
  clearDefinitionCache(): number {
    this.invalidatePendingDefinitions();
    const count = this.definitionCache.size;
    this.definitionCache.clear();
    return count;
  }

  /** @internal Discard late replies without unregistering live interfaces. */
  invalidatePendingDefinitions(pattern?: string): void {
    for (const [name, lookup] of this.pendingDefinitions) {
      // A version-specific invalidation can also change the result of a
      // pending "latest" lookup whose concrete version is not known yet.
      if (pattern !== undefined && !this.matchesPattern(name, pattern) &&
          (name.includes('@') || !pattern.includes('@') || !this.matchesPattern(name, pattern.split('@')[0]!))) continue;
      lookup.invalidated = true;
      this.pendingDefinitions.delete(name);
    }
  }

  /**
   * Gets statistics about the definition cache.
   * Useful for monitoring cache performance and tuning cache parameters.
   *
   * @returns {Object} Cache statistics including size, hits, misses, and hit rate
   *
   * @example
   * const stats = peer.getDefinitionCacheStats();
   * console.log(`Cache hit rate: ${stats.hitRate.toFixed(2)}%`);
   * console.log(`Entries: ${stats.size}/${stats.maxSize}`);
   */
  getDefinitionCacheStats() {
    return this.definitionCache.getStats();
  }

  /**
   * Manually triggers cleanup of expired cache entries.
   * This is called automatically on a timer, but can be invoked manually
   * if immediate cleanup is desired.
   *
   * @returns {number} Number of expired entries removed
   */
  cleanupDefinitionCache(): number {
    return this.definitionCache.cleanupExpired();
  }

  /**
   * Disposes of the definition cache, stopping the background cleanup timer.
   * Should be called when the peer is being destroyed to prevent memory leaks.
   * This method is idempotent and safe to call multiple times.
   */
  disposeDefinitionCache(): void {
    this.invalidatePendingDefinitions();
    this.definitionCache.dispose();
  }

  /**
   * Checks if a service name matches a pattern with wildcard support.
   *
   * @param {string} serviceName - The service name to check
   * @param {string} pattern - The pattern to match against (supports * wildcard)
   * @returns {boolean} True if the service name matches the pattern
   * @private
   */
  private matchesPattern(serviceName: string, pattern: string): boolean {
    // Exact match
    if (serviceName === pattern) {
      return true;
    }

    // No wildcards - no match
    if (!pattern.includes('*')) {
      return false;
    }

    // Check cache first (with LRU promotion on hit)
    let regex = this.patternRegexCache.get(pattern);
    if (regex) {
      // LRU: Move to end by deleting and re-inserting (promotes recently used entries)
      this.patternRegexCache.delete(pattern);
      this.patternRegexCache.set(pattern, regex);
    } else {
      // Convert pattern to regex
      const regexPattern = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape regex special chars
        .replace(/\*/g, '.*'); // Replace * with .*

      regex = new RegExp(`^${regexPattern}$`);

      // Cache the compiled regex (with LRU eviction)
      if (this.patternRegexCache.size >= AbstractPeer.MAX_PATTERN_CACHE_SIZE) {
        // Remove least recently used entry (first key in Map iteration order)
        const firstKey = this.patternRegexCache.keys().next().value;
        if (firstKey !== undefined) {
          this.patternRegexCache.delete(firstKey);
        }
      }
      this.patternRegexCache.set(pattern, regex);
    }

    return regex.test(serviceName);
  }
}

/**
 * Checks if the given object is an instance of the AbstractPeer class.
 * This predicate is fundamental for peer type validation in the Netron
 * peer-to-peer communication system.
 *
 * @param {any} obj - The object to be checked for AbstractPeer instance membership
 * @returns {boolean} Returns true if the object is an AbstractPeer instance, false otherwise
 * @see AbstractPeer
 */
