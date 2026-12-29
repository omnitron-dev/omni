/**
 * Discovery Service Implementation for Titan Framework
 *
 * Provides distributed service discovery capabilities using Redis as a coordination backend.
 * Features include:
 * - Automatic node registration and heartbeat management
 * - Service discovery and lookup across the network
 * - Event-driven notifications for node state changes
 * - Automatic cleanup of inactive nodes
 */

import { Redis } from 'ioredis';
import { EventEmitter } from '@omnitron-dev/eventemitter';
import os from 'node:os';
import { Injectable, Inject, Optional } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';
import { PeriodicProbe, safeJsonParseWithFallback } from '@omnitron-dev/titan/utils';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import {
  type NodeInfo,
  type ServiceInfo,
  type DiscoveryEvent,
  type DiscoveryOptions,
  type IDiscoveryService,
  REDIS_TOKEN,
  LOGGER_TOKEN,
  DISCOVERY_OPTIONS_TOKEN,
} from './types.js';
import type { ILifecycle } from '@omnitron-dev/titan/types';

// Default configuration values
const DEFAULT_HEARTBEAT_INTERVAL = 5000;
const DEFAULT_HEARTBEAT_TTL = 15000;
const DEFAULT_REDIS_PREFIX = 'titan:discovery';
const DEFAULT_PUBSUB_CHANNEL = 'titan:discovery:events';

// Each heartbeat writes the node, its lease and its index entry in one Redis EVAL.
const REGISTER_HEARTBEAT_SCRIPT = `
-- Redis Lua script for atomic heartbeat registration
-- KEYS: nodeKey, heartbeatKey, nodesIndexKey
-- ARGV: nodeId, address, services, timestamp, ttlSeconds, ttlMs
local nodeKey = KEYS[1]
local heartbeatKey = KEYS[2]
local nodesIndexKey = KEYS[3]

local nodeId = ARGV[1]
local address = ARGV[2]
local services = ARGV[3]
local timestamp = ARGV[4]
local ttlSeconds = tonumber(ARGV[5])
local ttlMs = tonumber(ARGV[6])

-- Store node information
redis.call('hset', nodeKey, 'address', address, 'services', services, 'timestamp', timestamp)
redis.call('expire', nodeKey, ttlSeconds)

-- Update heartbeat timestamp
redis.call('set', heartbeatKey, timestamp, 'PX', ttlMs)

-- Add to index if new
redis.call('sadd', nodesIndexKey, nodeId)

return 1
`;

/**
 * Service Discovery implementation for Titan framework.
 * Manages node registration, heartbeat, and service discovery in a distributed environment.
 */
@Injectable()
export class DiscoveryService implements IDiscoveryService, ILifecycle {
  private redis: Redis;
  private logger: ILogger;
  private nodeId: string;
  private address: string;
  private services: ServiceInfo[];
  private startup?: Promise<void>;
  private heartbeatProbe?: PeriodicProbe;
  private heartbeat?: Promise<void>;
  private heartbeatRevision = 0;
  private pendingRegistration?: string;
  private wakeRetry?: () => void;
  private options: Required<DiscoveryOptions>;
  private subscriber?: Redis;
  private messageHandler?: (channel: string, message: string) => void;
  private eventEmitter = new EventEmitter();
  private stopped = false;
  private registered = false;
  private shutdownPromise?: Promise<void>;

  constructor(
    @Inject(REDIS_TOKEN) redis: Redis,
    @Inject(LOGGER_TOKEN) logger: ILogger,
    @Optional() @Inject(DISCOVERY_OPTIONS_TOKEN) options?: DiscoveryOptions
  ) {
    if (!redis) {
      throw Errors.badRequest('Redis instance must be provided for DiscoveryService');
    }

    this.redis = redis;
    this.logger = logger;

    // Generate unique node ID
    this.nodeId = this.generateNodeId();
    this.address = this.detectAddress();
    this.services = [];

    // Merge with default options
    this.options = {
      heartbeatInterval: options?.heartbeatInterval ?? DEFAULT_HEARTBEAT_INTERVAL,
      heartbeatTTL: options?.heartbeatTTL ?? DEFAULT_HEARTBEAT_TTL,
      pubSubEnabled: options?.pubSubEnabled ?? false,
      pubSubChannel: options?.pubSubChannel ?? DEFAULT_PUBSUB_CHANNEL,
      clientMode: options?.clientMode ?? false,
      redisPrefix: options?.redisPrefix ?? DEFAULT_REDIS_PREFIX,
      maxRetries: options?.maxRetries ?? 3,
      retryDelay: options?.retryDelay ?? 1000,
      // Consumed by the Netron integration (not DiscoveryService itself).
      registerExisting: options?.registerExisting ?? true,
    };

    if (this.options.clientMode) {
      this.logger.info('DiscoveryService started in client mode (no heartbeat or node registration)');
    } else {
      this.logger.info(
        {
          nodeId: this.nodeId,
          address: this.address,
          services: this.services,
        },
        'DiscoveryService initialized'
      );
    }
  }

  /**
   * Initialize the discovery service (ILifecycle)
   */
  async onInit(): Promise<void> {
    // Initialization is done in constructor
    this.logger.debug('DiscoveryService initialized');
  }

  /**
   * Start the discovery service (ILifecycle)
   */
  async onStart(): Promise<void> {
    if (this.stopped) {
      throw Errors.conflict('Cannot start a stopped DiscoveryService');
    }
    this.startup ??= this.startDiscovery().catch(error => {
      this.startup = undefined;
      throw error;
    });
    return this.startup;
  }

  private async startDiscovery(): Promise<void> {
    // Set up PubSub if enabled
    if (this.options.pubSubEnabled) {
      await this.setupPubSub();
    }

    // Start heartbeat if not in client mode
    if (!this.options.clientMode && !this.stopped) {
      await this.publishHeartbeat();
      if (this.stopped) return;
      this.heartbeatProbe = new PeriodicProbe({
        intervalMs: this.options.heartbeatInterval,
        task: () => this.publishHeartbeat(),
        onError: error => this.logger.error({ error }, 'Heartbeat failed'),
        unref: true,
      });
      this.heartbeatProbe.start();
      this.logger.info('DiscoveryService started');
    }
  }

  /**
   * Stop the discovery service (ILifecycle)
   */
  async onStop(): Promise<void> {
    if (this.stopped) {
      return this.shutdownPromise;
    }

    this.stopped = true;
    this.heartbeatProbe?.stop();
    this.wakeRetry?.();

    this.shutdownPromise = (async () => {
      this.logger.info(`Initiating graceful shutdown for node '${this.nodeId}'`);

      // Deregister node
      try {
        if (this.registered && !this.options.clientMode) {
          await this.deregisterNode(this.nodeId);
          this.registered = false;
          this.logger.info(`Node '${this.nodeId}' deregistered successfully`);
        } else if (this.pendingRegistration) {
          // Queue cleanup behind the first EVAL on the same connection now.
          // Its late reply must never delete a replacement or publish an event.
          await this.removeNode(this.pendingRegistration);
        }
      } catch (error) {
        this.logger.error({ error }, `Error deregistering node '${this.nodeId}'`);
      }

      // Unsubscribe from PubSub
      try {
        if (this.subscriber) {
          await this.unsubscribeFromEvents();
        }
      } catch (error) {
        this.logger.error({ error }, 'Error during PubSub unsubscribe');
      }

      this.logger.info('DiscoveryService shutdown completed');
    })();

    return this.shutdownPromise;
  }

  /**
   * Destroy the discovery service (ILifecycle)
   */
  async onDestroy(): Promise<void> {
    await this.onStop();
  }

  /**
   * Register a node with given services
   */
  async registerNode(nodeId: string, address: string, services: ServiceInfo[]): Promise<void> {
    if (nodeId && nodeId !== this.nodeId) this.registered = false;
    this.nodeId = nodeId || this.nodeId;
    this.address = address || this.address;
    this.services = services || this.services;

    if (!this.options.clientMode) {
      await this.publishHeartbeat(true);
    }
  }

  /**
   * Deregister a node
   */
  async deregisterNode(nodeId: string): Promise<void> {
    await this.removeNode(nodeId);
    if (this.options.pubSubEnabled) {
      await this.publishEvent('NODE_DEREGISTERED', nodeId);
    }
  }

  private async removeNode(nodeId: string): Promise<void> {
    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${nodeId}`;
    const heartbeatKey = `${prefix}:heartbeat:${nodeId}`;
    const nodesIndexKey = `${prefix}:index:nodes`;

    const pipeline = this.redis.pipeline();
    pipeline.del(nodeKey);
    pipeline.del(heartbeatKey);
    pipeline.srem(nodesIndexKey, nodeId);

    await pipeline.exec();
  }

  /**
   * Get all active nodes
   */
  async getActiveNodes(): Promise<NodeInfo[]> {
    try {
      const prefix = this.options.redisPrefix;
      const nodesIndexKey = `${prefix}:index:nodes`;
      const nodeIds = await this.redis.smembers(nodesIndexKey);

      if (!nodeIds.length) return [];

      const pipeline = this.redis.pipeline();

      nodeIds.forEach((id) => {
        pipeline.hgetall(`${prefix}:nodes:${id}`);
        pipeline.exists(`${prefix}:heartbeat:${id}`);
      });

      const results = await pipeline.exec();

      const activeNodes: NodeInfo[] = [];
      const nodesToDeregister: string[] = [];

      if (!results) return activeNodes;

      for (let i = 0; i < nodeIds.length; i++) {
        const nodeId = nodeIds[i];
        if (!nodeId) continue;

        const nodeDataResult = results[i * 2];
        const heartbeatResult = results[i * 2 + 1];

        if (!nodeDataResult || !heartbeatResult) {
          nodesToDeregister.push(nodeId);
          continue;
        }

        const [nodeDataErr, nodeData] = nodeDataResult;
        const [heartbeatErr, heartbeatExists] = heartbeatResult;

        if (nodeDataErr || heartbeatErr || !heartbeatExists || !nodeData || typeof nodeData !== 'object') {
          nodesToDeregister.push(nodeId);
          continue;
        }

        // Type assertion for Redis hash result
        const nodeDataTyped = nodeData as Record<string, unknown>;
        const address = typeof nodeDataTyped['address'] === 'string' ? nodeDataTyped['address'] : null;
        const servicesRaw = typeof nodeDataTyped['services'] === 'string' ? nodeDataTyped['services'] : null;
        const timestampRaw = typeof nodeDataTyped['timestamp'] === 'string' ? nodeDataTyped['timestamp'] : null;

        if (!address || !servicesRaw || !timestampRaw) {
          nodesToDeregister.push(nodeId);
          continue;
        }

        let services: ServiceInfo[];
        try {
          services = JSON.parse(servicesRaw);
        } catch {
          nodesToDeregister.push(nodeId);
          continue;
        }

        activeNodes.push({
          nodeId,
          address,
          services,
          timestamp: Number(timestampRaw),
        });
      }

      // Clean up inactive nodes
      if (nodesToDeregister.length > 0) {
        await this.cleanupInactiveNodes(nodesToDeregister);
      }

      return activeNodes;
    } catch (error) {
      this.logger.error({ error }, 'Error fetching active nodes');
      throw error;
    }
  }

  /**
   * Find nodes by service name
   */
  async findNodesByService(serviceName: string, version?: string): Promise<NodeInfo[]> {
    try {
      const activeNodes = await this.getActiveNodes();

      return activeNodes.filter((node) =>
        node.services.some((service) => service.name === serviceName && (!version || service.version === version))
      );
    } catch (error) {
      this.logger.error({ error, serviceName, version }, 'Error finding nodes by service');
      throw error;
    }
  }

  /**
   * Check if a node is active
   */
  async isNodeActive(nodeId: string): Promise<boolean> {
    const prefix = this.options.redisPrefix;
    const heartbeatKey = `${prefix}:heartbeat:${nodeId}`;
    const exists = await this.redis.exists(heartbeatKey);
    return exists === 1;
  }

  /**
   * Update node address
   */
  async updateNodeAddress(nodeId: string, address: string): Promise<void> {
    if (nodeId === this.nodeId) {
      this.address = address;
    }

    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${nodeId}`;

    await this.redis.hset(nodeKey, 'address', address);

    if (this.options.pubSubEnabled) {
      await this.publishEvent('NODE_UPDATED', nodeId);
    }
  }

  /**
   * Update node services
   */
  async updateNodeServices(nodeId: string, services: ServiceInfo[]): Promise<void> {
    if (nodeId === this.nodeId) {
      this.services = services;
    }

    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${nodeId}`;

    await this.redis.hset(nodeKey, 'services', JSON.stringify(services));

    if (this.options.pubSubEnabled) {
      await this.publishEvent('NODE_UPDATED', nodeId);
    }
  }

  /**
   * Subscribe to discovery events
   */
  onEvent(handler: (event: DiscoveryEvent) => void): void {
    this.eventEmitter.on('discovery:event', handler);
  }

  /**
   * Unsubscribe from discovery events
   */
  offEvent(handler: (event: DiscoveryEvent) => void): void {
    this.eventEmitter.off('discovery:event', handler);
  }

  // PeriodicProbe drops overlapping ticks. Explicit registration changes must
  // also join an outstanding write, but need a follow-up with the latest data.
  private publishHeartbeat(changed = false): Promise<void> {
    if (this.stopped || this.options.clientMode) return Promise.resolve();
    if (changed) {
      this.heartbeatRevision++;
      this.wakeRetry?.();
    }
    this.heartbeat ??= this.drainHeartbeats();
    return this.heartbeat;
  }

  private async drainHeartbeats(): Promise<void> {
    try {
      while (!this.stopped) {
        const revision = this.heartbeatRevision;
        await this.writeHeartbeat(revision);
        if (revision === this.heartbeatRevision) return;
      }
    } finally {
      this.heartbeat = undefined;
      this.pendingRegistration = undefined;
    }
  }

  private async writeHeartbeat(revision: number): Promise<void> {
    const current = () => !this.stopped && revision === this.heartbeatRevision;
    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${this.nodeId}`;
    const heartbeatKey = `${prefix}:heartbeat:${this.nodeId}`;
    const nodesIndexKey = `${prefix}:index:nodes`;

    // Retry logic with exponential backoff
    const maxRetries = this.options.maxRetries;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxRetries && current(); attempt++) {
      try {
        // The command may already have taken effect before the reply arrives.
        if (!this.registered) this.pendingRegistration = this.nodeId;
        await this.redis.eval(
          REGISTER_HEARTBEAT_SCRIPT,
          3,
          nodeKey,
          heartbeatKey,
          nodesIndexKey,
          this.nodeId,
          this.address,
          JSON.stringify(this.services),
          Date.now().toString(),
          Math.ceil(this.options.heartbeatTTL / 1000).toString(),
          this.options.heartbeatTTL.toString()
        );

        // An old acknowledgement cannot register a replacement node or
        // announce newer services which this write did not contain.
        if (!current()) return;
        const eventType = this.registered ? 'NODE_UPDATED' : 'NODE_REGISTERED';

        // Update registration status
        if (!this.registered) {
          this.registered = true;
        }

        // Log retry success
        if (attempt > 1) {
          this.logger.info(`Heartbeat succeeded after ${attempt} attempts`);
        }

        // Publish event
        if (this.options.pubSubEnabled) {
          await this.publishEvent(eventType);
        }

        return;
      } catch (error) {
        if (!current()) return;
        lastError = error as Error;
        this.logger.warn({ error, attempt }, 'Heartbeat attempt failed');

        if (attempt < maxRetries) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, this.options.retryDelay * Math.pow(2, attempt - 1));
            this.wakeRetry = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          this.wakeRetry = undefined;
        }
      }
    }

    // All retries failed
    if (current()) this.logger.error({ error: lastError }, `All ${maxRetries} heartbeat attempts failed`);
  }

  /**
   * Clean up inactive nodes from Redis
   */
  private async cleanupInactiveNodes(nodeIds: string[]): Promise<void> {
    const prefix = this.options.redisPrefix;
    const pipeline = this.redis.pipeline();

    nodeIds.forEach((id) => {
      pipeline.del(`${prefix}:nodes:${id}`);
      pipeline.del(`${prefix}:heartbeat:${id}`);
      pipeline.srem(`${prefix}:index:nodes`, id);
    });

    await pipeline.exec();
    this.logger.debug({ nodeIds }, 'Cleaned up inactive nodes');
  }

  /**
   * Set up Redis PubSub for event propagation
   */
  private async setupPubSub(): Promise<void> {
    // Clone Redis connection for subscriber
    const subscriber = this.redis.duplicate();
    this.subscriber = subscriber;

    try {
      await subscriber.subscribe(this.options.pubSubChannel);
    } catch (error) {
      // A concurrent stop may already own cleanup of this subscription.
      if (this.subscriber === subscriber) {
        this.subscriber = undefined;
        subscriber.disconnect();
      }
      throw error;
    }
    if (this.stopped) return;

    // Store message handler reference for proper cleanup
    this.messageHandler = (channel: string, message: string) => {
      if (channel === this.options.pubSubChannel) {
        try {
          const event = JSON.parse(message) as DiscoveryEvent;

          // Don't process our own events
          if (event.nodeId !== this.nodeId) {
            this.eventEmitter.emit('discovery:event', event);
            this.logger.debug({ event }, 'Received discovery event');
          }
        } catch (error) {
          this.logger.error({ error, message }, 'Failed to parse discovery event');
        }
      }
    };

    // Attach message handler
    subscriber.on('message', this.messageHandler);

    this.logger.debug('PubSub setup completed');
  }

  /**
   * Unsubscribe from Redis PubSub events
   */
  private async unsubscribeFromEvents(): Promise<void> {
    const subscriber = this.subscriber;
    if (!subscriber) return;
    this.subscriber = undefined;
    try {
      if (this.messageHandler) {
        subscriber.off('message', this.messageHandler);
        this.messageHandler = undefined;
      }
      await subscriber.unsubscribe(this.options.pubSubChannel);
      this.logger.debug('Unsubscribed from PubSub events');
    } finally {
      subscriber.disconnect();
    }
  }

  /**
   * Publish an event to the PubSub channel
   */
  private async publishEvent(type: DiscoveryEvent['type'], nodeId?: string): Promise<void> {
    if (!this.options.pubSubEnabled || !this.redis) {
      return;
    }

    const event: DiscoveryEvent = {
      type,
      nodeId: nodeId || this.nodeId,
      address: this.address,
      services: this.services,
      timestamp: Date.now(),
    };

    try {
      await this.redis.publish(this.options.pubSubChannel, JSON.stringify(event));
      this.logger.debug({ event }, 'Published discovery event');
    } catch (error) {
      this.logger.error({ error, event }, 'Failed to publish discovery event');
    }
  }

  /**
   * Get the current node ID
   */
  getNodeId(): string {
    return this.nodeId;
  }

  /**
   * Get the current node address
   */
  getAddress(): string {
    return this.address;
  }

  /**
   * Get the current node's services
   */
  getServices(): ServiceInfo[] {
    return [...this.services];
  }

  /**
   * Check if the service is registered
   */
  isRegistered(): boolean {
    return this.registered;
  }

  /**
   * Find all active nodes
   */
  async findNodes(): Promise<NodeInfo[]> {
    const prefix = this.options.redisPrefix;
    const nodesIndexKey = `${prefix}:index:nodes`;

    try {
      const nodeIds = await this.redis.smembers(nodesIndexKey);
      if (nodeIds.length === 0) return [];

      // Use Redis pipeline for batch operations - 90% latency reduction
      const pipeline = this.redis.pipeline();
      for (const nodeId of nodeIds) {
        pipeline.hgetall(`${prefix}:nodes:${nodeId}`);
        pipeline.exists(`${prefix}:heartbeat:${nodeId}`);
      }

      const results = await pipeline.exec();
      if (!results) return [];

      const nodes: NodeInfo[] = [];
      for (let i = 0; i < nodeIds.length; i++) {
        const nodeDataResult = results[i * 2];
        const heartbeatResult = results[i * 2 + 1];

        if (!nodeDataResult || !heartbeatResult) continue;

        const [nodeErr, nodeData] = nodeDataResult as [Error | null, Record<string, string> | null];
        const [hbErr, isActive] = heartbeatResult as [Error | null, number];

        if (nodeErr || hbErr) continue;

        if (nodeData && nodeData['address'] && isActive === 1) {
          nodes.push({
            nodeId: nodeIds[i]!,
            address: nodeData['address'],
            services: safeJsonParseWithFallback<ServiceInfo[]>(nodeData['services'] || '[]', []),
            timestamp: parseInt(nodeData['timestamp'] || '0'),
          });
        }
      }

      return nodes;
    } catch (error) {
      this.logger.error({ error }, 'Failed to find nodes');
      return [];
    }
  }

  /**
   * Get all nodes (active and inactive)
   */
  async getAllNodes(): Promise<NodeInfo[]> {
    const prefix = this.options.redisPrefix;
    const nodesIndexKey = `${prefix}:index:nodes`;

    try {
      const nodeIds = await this.redis.smembers(nodesIndexKey);
      if (nodeIds.length === 0) return [];

      // Use Redis pipeline for batch operations - 90% latency reduction
      const pipeline = this.redis.pipeline();
      for (const nodeId of nodeIds) {
        pipeline.hgetall(`${prefix}:nodes:${nodeId}`);
      }

      const results = await pipeline.exec();
      if (!results) return [];

      const nodes: NodeInfo[] = [];
      for (let i = 0; i < nodeIds.length; i++) {
        const result = results[i];
        if (!result) continue;

        const [err, nodeData] = result as [Error | null, Record<string, string> | null];
        if (err) continue;

        if (nodeData && nodeData['address']) {
          nodes.push({
            nodeId: nodeIds[i]!,
            address: nodeData['address'],
            services: safeJsonParseWithFallback<ServiceInfo[]>(nodeData['services'] || '[]', []),
            timestamp: parseInt(nodeData['timestamp'] || '0'),
          });
        }
      }

      return nodes;
    } catch (error) {
      this.logger.error({ error }, 'Failed to get all nodes');
      return [];
    }
  }

  /**
   * Get information about a specific node
   */
  async getNodeInfo(nodeId: string): Promise<NodeInfo | null> {
    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${nodeId}`;

    try {
      const nodeData = await this.redis.hgetall(nodeKey);

      if (!nodeData || !nodeData['address']) {
        return null;
      }

      return {
        nodeId,
        address: nodeData['address'],
        services: safeJsonParseWithFallback<ServiceInfo[]>(nodeData['services'] || '[]', []),
        timestamp: parseInt(nodeData['timestamp'] || '0'),
      };
    } catch (error) {
      this.logger.error({ error, nodeId }, 'Failed to get node info');
      return null;
    }
  }

  /**
   * Check if a node exists
   */
  async nodeExists(nodeId: string): Promise<boolean> {
    const prefix = this.options.redisPrefix;
    const nodeKey = `${prefix}:nodes:${nodeId}`;

    try {
      const exists = await this.redis.exists(nodeKey);
      return exists === 1;
    } catch (error) {
      this.logger.error({ error, nodeId }, 'Failed to check node existence');
      return false;
    }
  }

  /**
   * Register a service
   */
  async registerService(service: ServiceInfo): Promise<void> {
    // Check if service already exists
    const exists = this.services.some((s) => s.name === service.name && s.version === service.version);

    if (!exists) {
      this.services.push(service);

      // Trigger immediate heartbeat to update Redis
      if (this.registered || this.heartbeat) {
        await this.publishHeartbeat(true);
      }
    }
  }

  /**
   * Unregister a service by name
   */
  async unregisterService(serviceName: string): Promise<void> {
    this.services = this.services.filter((s) => s.name !== serviceName);

    // Trigger immediate heartbeat to update Redis
    if (this.registered || this.heartbeat) {
      await this.publishHeartbeat(true);
    }
  }

  /**
   * Update services (replace all)
   */
  async updateServices(services: ServiceInfo[]): Promise<void> {
    this.services = [...services];

    // Trigger immediate heartbeat to update Redis
    if (this.registered || this.heartbeat) {
      await this.publishHeartbeat(true);
    }
  }

  /**
   * Update the node's address
   */
  async updateAddress(address: string): Promise<void> {
    this.address = address;

    // Trigger immediate heartbeat to update Redis
    if (this.registered || this.heartbeat) {
      await this.publishHeartbeat(true);
    }
  }

  /**
   * Generate a unique node ID
   */
  private generateNodeId(): string {
    return `titan-${process.pid}-${Date.now()}-${Math.random().toString(36).substring(7)}`;
  }

  /**
   * Detect the node's address automatically
   * Tries multiple strategies in order:
   * 1. Environment variables (HOST:PORT)
   * 2. Network interface detection (prefers non-internal IPv4)
   * 3. Fallback to localhost
   */
  private detectAddress(): string {
    // Strategy 1: Check environment variables
    const envHost = process.env['HOST'] || process.env['TITAN_HOST'];
    const envPort = process.env['PORT'] || process.env['TITAN_PORT'] || '3000';

    if (envHost) {
      return `${envHost}:${envPort}`;
    }

    // Strategy 2: Detect from network interfaces
    try {
      const interfaces = os.networkInterfaces();

      // Collect all addresses
      const addresses: Array<{ address: string; internal: boolean; family: string }> = [];

      for (const name of Object.keys(interfaces)) {
        const iface = interfaces[name];
        if (!iface) continue;

        for (const addr of iface) {
          // Only consider IPv4 addresses
          if (addr.family === 'IPv4') {
            addresses.push({
              address: addr.address,
              internal: addr.internal,
              family: addr.family,
            });
          }
        }
      }

      // Prefer external (non-internal) addresses
      const externalAddr = addresses.find((a) => !a.internal);
      if (externalAddr) {
        return `${externalAddr.address}:${envPort}`;
      }

      // Fallback to first non-loopback internal address
      const nonLoopback = addresses.find((a) => a.address !== '127.0.0.1');
      if (nonLoopback) {
        return `${nonLoopback.address}:${envPort}`;
      }
    } catch (err: any) {
      this.logger.warn({ error: err.message }, 'Failed to detect network address from interfaces');
    }

    // Strategy 3: Fallback to localhost
    return `localhost:${envPort}`;
  }
}
