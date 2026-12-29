/**
 * Notification Worker Service
 *
 * Core consumer that processes notification events from Rotif (Redis Streams).
 * Orchestrates app-provided implementations:
 * - INotificationTargetResolver: resolves target user IDs
 * - INotificationPersister: persists notification records to DB
 * - INotificationRealtimeSignaler: signals real-time clients
 *
 * Handles: consumer group creation, XREADGROUP loop, XAUTOCLAIM for dead
 * consumer recovery, XACK on success, error handling with logging.
 */

import type { Redis } from 'ioredis';
import { Injectable } from '@omnitron-dev/titan/decorators';
import { Inject, Optional } from '@omnitron-dev/titan/decorators';
import { PeriodicProbe, withTimeout } from '@omnitron-dev/titan/utils';
import type { ILogger } from '@omnitron-dev/titan/types';
import { LOGGER_SERVICE_TOKEN } from '@omnitron-dev/titan/module/logger';
import type { ILoggerModule } from '@omnitron-dev/titan/module/logger';
import { delay as delayMs } from '@omnitron-dev/common';
import type { NotificationEvent } from '../publisher.js';
import type {
  INotificationTargetResolver,
  INotificationPersister,
  INotificationRealtimeSignaler,
  NotificationRecord,
} from './worker.interfaces.js';
import {
  NOTIFICATION_TARGET_RESOLVER,
  NOTIFICATION_PERSISTER,
  NOTIFICATION_REALTIME_SIGNALER,
  NOTIFICATION_WORKER_OPTIONS,
} from './worker.tokens.js';

/** Default stream channel pattern for notification events */
const DEFAULT_STREAM_PATTERN = 'notify.*';

/** Default consumer group name */
const DEFAULT_GROUP_NAME = 'notification-workers';

/**
 * How many recipients one insert, one signal and one record array may cover.
 *
 * Five hundred rows is a comfortable statement for Postgres — a record binds
 * around twenty parameters, so a batch sits near ten thousand of the 65 535
 * the wire protocol allows — and a comfortable payload for a fan-out signal.
 * A broadcast to a hundred thousand accounts becomes two hundred statements
 * instead of one that cannot be sent.
 */
const FANOUT_BATCH_SIZE = 500;

/**
 * `XINFO CONSUMERS` answers as a flat `[key, value, key, value, …]` array on
 * ioredis and as an object on some clients. One shape in, one shape out.
 */
function arrayToRecord(flat: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    out[String(flat[i])] = flat[i + 1];
  }
  return out;
}

/** Default block timeout for XREADGROUP in milliseconds */
const DEFAULT_BLOCK_TIMEOUT_MS = 5000;

/** Default batch size for XREADGROUP COUNT */
const DEFAULT_READ_COUNT = 100;

/**
 * Deliveries after which a message is given up on.
 *
 * At the default 5-minute idle threshold, twenty attempts is roughly 100
 * minutes of retrying — long enough to outlast a restart or a database blip,
 * short enough that a message which can never succeed stops holding the trim
 * floor.
 */
const DEFAULT_MAX_DELIVERIES = 20;

/** Default idle threshold for XAUTOCLAIM in milliseconds (5 minutes) */
const DEFAULT_AUTOCLAIM_IDLE_MS = 5 * 60 * 1000;

/** Default interval for XAUTOCLAIM checks in milliseconds (60 seconds) */
const DEFAULT_AUTOCLAIM_INTERVAL_MS = 60 * 1000;

/**
 * How long a delivered event stays in the stream (24 hours).
 *
 * Nothing trimmed it before. Measured on a running deployment: 45,603 entries,
 * `lag 0` — every one already consumed — spanning 73 days and occupying 22.8
 * MB of Redis. A stream that is only ever appended to is a slow memory leak
 * with no upper bound, and the payloads are notification bodies.
 *
 * Trimming is by AGE rather than count, because the useful question after an
 * incident is "what happened in the last day", not "what were the last N".
 */
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * How idle a consumer must be before its registration is removed (1 hour).
 *
 * The consumer name is `worker-<pid>-<timestamp>`, so every restart registers
 * a new one and nothing ever removed the old. Measured on the same
 * deployment: 429 consumers in one group, the sampled one idle for 1.6 days.
 * They cost memory and they are walked by XAUTOCLAIM and XINFO.
 *
 * Well above `autoclaimIdleMs` on purpose: a consumer that still holds pending
 * messages is never removed regardless, but the gap keeps a briefly-stalled
 * live worker from being deregistered underneath itself.
 */
const DEFAULT_CONSUMER_IDLE_MS = 60 * 60 * 1000;

export interface NotificationWorkerOptions {
  /** Rotif stream pattern (default: 'notify.*') */
  streamPattern?: string;
  /** Consumer group name (default: 'notification-workers') */
  groupName?: string;
  /** Unique consumer name (default: hostname + pid) */
  consumerName?: string;
  /** Block timeout for XREADGROUP in ms (default: 5000) */
  blockTimeoutMs?: number;
  /** Max messages per XREADGROUP batch (default: 100) */
  readCount?: number;
  /** Idle threshold for XAUTOCLAIM in ms (default: 300000 = 5 min) */
  autoclaimIdleMs?: number;
  /** Interval for XAUTOCLAIM checks in ms (default: 60000 = 1 min) */
  autoclaimIntervalMs?: number;
  /** How long a delivered event stays in the stream (default: 24h). 0 disables trimming. */
  retentionMs?: number;
  /**
   * Deliveries after which a message is given up on and ACKed (default: 20).
   *
   * A processing failure does not ACK, so the message returns through
   * XAUTOCLAIM. For a transient fault — a closed database connection during a
   * restart, measured as five bursts of exactly that on one stand — that is
   * right. For a message that can never succeed it is a retry forever, and it
   * also pins `trimDeliveredEvents`: the trim floor is clamped to the oldest
   * PENDING id, so one poisoned message stops the stream being trimmed at all
   * and it grows without bound again — the very thing the janitor exists to
   * prevent.
   */
  maxDeliveries?: number;
  /** How idle a consumer must be before deregistration (default: 1h). 0 disables. */
  consumerIdleMs?: number;
}

@Injectable()
export class NotificationWorkerService {
  private redis!: Redis;
  private active = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private loopPromise: Promise<void> | null = null;
  private autoclaimProbe?: PeriodicProbe;
  private sweep?: Promise<void>;

  private streamKey!: string;
  private groupName!: string;
  private consumerName!: string;
  private blockTimeoutMs!: number;
  private readCount!: number;
  private autoclaimIdleMs!: number;
  private autoclaimIntervalMs!: number;
  private retentionMs!: number;
  private maxDeliveries!: number;
  private consumerIdleMs!: number;

  constructor(
    @Inject(NOTIFICATION_TARGET_RESOLVER) private readonly targetResolver: INotificationTargetResolver,
    @Inject(NOTIFICATION_PERSISTER) private readonly persister: INotificationPersister,
    @Inject(NOTIFICATION_REALTIME_SIGNALER) private readonly signaler: INotificationRealtimeSignaler,
    @Inject(LOGGER_SERVICE_TOKEN) private readonly loggerService: ILoggerModule,
    @Optional()
    @Inject(NOTIFICATION_WORKER_OPTIONS)
    private readonly moduleOptions?: NotificationWorkerOptions
  ) {}

  private get logger(): ILogger {
    return this.loggerService.logger;
  }

  /**
   * Start the notification worker consumer loop.
   *
   * @param redis - ioredis client instance (caller owns the connection)
   * @param options - Worker configuration overrides
   */
  async start(redis: Redis, startOptions: NotificationWorkerOptions = {}): Promise<void> {
    if (this.stopping) throw new Error('NotificationWorkerService is stopping');
    if (this.starting) {
      await this.starting;
      return;
    }
    if (this.active) {
      this.logger.warn('NotificationWorkerService is already running');
      return;
    }

    this.redis = redis;
    this.active = true;

    // Module-level tuning underneath, the call's own arguments on top. The
    // module declared `workerOptions` and had nowhere to deliver it, since it
    // does not call start() itself.
    const options: NotificationWorkerOptions = { ...this.moduleOptions, ...startOptions };

    const pattern = options.streamPattern ?? DEFAULT_STREAM_PATTERN;
    this.streamKey = `rotif:stream:${pattern}`;
    this.groupName = options.groupName ?? DEFAULT_GROUP_NAME;
    this.consumerName = options.consumerName ?? `worker-${process.pid}-${Date.now()}`;
    this.blockTimeoutMs = options.blockTimeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS;
    this.readCount = options.readCount ?? DEFAULT_READ_COUNT;
    this.autoclaimIdleMs = options.autoclaimIdleMs ?? DEFAULT_AUTOCLAIM_IDLE_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxDeliveries = options.maxDeliveries ?? DEFAULT_MAX_DELIVERIES;
    this.consumerIdleMs = options.consumerIdleMs ?? DEFAULT_CONSUMER_IDLE_MS;
    this.autoclaimIntervalMs = options.autoclaimIntervalMs ?? DEFAULT_AUTOCLAIM_INTERVAL_MS;

    try {
      this.starting = this.startLoop();
      await this.starting;
    } catch (error) {
      this.active = false;
      this.autoclaimProbe?.stop();
      throw error;
    } finally {
      this.starting = undefined;
    }
  }

  private async startLoop(): Promise<void> {
    // Ensure consumer group exists (MKSTREAM creates the stream if absent)
    await this.ensureConsumerGroup();
    if (!this.active) return;

    // Recover dead consumer messages on startup
    await this.runAutoclaim();
    if (!this.active) return;

    // A trim relies on the oldest pending ID. Keep the claim and the janitor
    // in a single round, including when the round lasts longer than a tick.
    this.autoclaimProbe = new PeriodicProbe({
      intervalMs: this.autoclaimIntervalMs,
      task: () => {
        this.sweep = this.runAutoclaim().then(() => this.active ? this.runJanitor() : undefined);
        return this.sweep;
      },
      onError: err => this.logger.error({ err }, 'XAUTOCLAIM periodic check failed'),
    });
    this.autoclaimProbe.start();

    // Start the main consume loop
    this.loopPromise = this.consumeLoop();

    this.logger.info(
      {
        streamKey: this.streamKey,
        groupName: this.groupName,
        consumerName: this.consumerName,
      },
      'NotificationWorkerService started'
    );
  }

  /**
   * Stop taking messages and drain admitted work. A timeout rejects stop()
   * and keeps start() unavailable until the pending Redis calls finish.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (!this.active) return Promise.resolve();

    this.active = false;
    this.autoclaimProbe?.stop();
    this.autoclaimProbe = undefined;

    // The caller owns Redis. A timeout cannot cancel a blocking read, so
    // keep the old client and group fenced until all work actually settles.
    const drained = Promise.allSettled([this.starting, this.sweep, this.loopPromise]).then(() => {
      this.loopPromise = null;
      this.sweep = undefined;
      this.stopping = undefined;
      this.logger.info('NotificationWorkerService stopped');
    });
    this.stopping = withTimeout(drained, 10_000, 'NotificationWorkerService stop timed out');
    return this.stopping;
  }

  onDestroy(): Promise<void> {
    return this.stop();
  }

  // ---------------------------------------------------------------------------
  // Consumer group management
  // ---------------------------------------------------------------------------

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', this.streamKey, this.groupName, '0', 'MKSTREAM');
      this.logger.debug({ streamKey: this.streamKey, groupName: this.groupName }, 'Consumer group created');
    } catch (err: any) {
      // BUSYGROUP means the group already exists — safe to ignore
      if (!err?.message?.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Main consume loop
  // ---------------------------------------------------------------------------

  private async consumeLoop(): Promise<void> {
    while (this.active) {
      try {
        const entries = (await this.redis.xreadgroup(
          'GROUP',
          this.groupName,
          this.consumerName,
          'COUNT',
          this.readCount,
          'BLOCK',
          this.blockTimeoutMs,
          'STREAMS',
          this.streamKey,
          '>'
        )) as [string, [string, string[]][]][] | null;

        // A late BLOCK result stays pending for recovery by the next consumer.
        if (!this.active) return;
        if (!entries || entries.length === 0) {
          continue;
        }

        for (const [, messages] of entries) {
          for (const [messageId, fields] of messages) {
            await this.handleMessage(messageId, fields);
          }
        }
      } catch (err: any) {
        if (!this.active) break;

        // If consumer group was destroyed externally, re-create it
        if (err?.message?.includes('NOGROUP')) {
          this.logger.warn('Consumer group not found, re-creating');
          await this.ensureConsumerGroup();
          await delayMs(100);
          continue;
        }

        this.logger.error({ err }, 'Error in notification worker consume loop');
        await delayMs(1000);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Message handling
  // ---------------------------------------------------------------------------

  private async handleMessage(messageId: string, rawFields: string[]): Promise<void> {
    let event: NotificationEvent;

    try {
      event = this.parseFields(rawFields);
    } catch (err) {
      this.logger.error({ err, messageId }, 'Failed to parse notification event, ACKing to prevent redelivery');
      await this.ack(messageId);
      return;
    }

    try {
      await this.processEvent(event);
      await this.ack(messageId);
    } catch (err) {
      // Do NOT ack — the message stays in the PEL and is picked up by
      // XAUTOCLAIM after the idle threshold expires. That is right for a
      // TRANSIENT fault, which is what these mostly are: on one stand, five
      // instantaneous bursts of `Database connection with id default not
      // found` around restarts, all recovered on the next pass.
      //
      // It is wrong forever. A message that can never succeed would be
      // redelivered for the life of the deployment, and — because
      // `trimDeliveredEvents` clamps its cutoff to the oldest PENDING id —
      // would stop the stream being trimmed AT ALL, which is the unbounded
      // growth the janitor was added to stop.
      const deliveries = await this.deliveryCount(messageId);
      if (deliveries >= this.maxDeliveries) {
        this.logger.error(
          { err, messageId, deliveries, channel: event.channel, type: event.type, event },
          'Giving up on a notification event after repeated failures — ACKed and dropped'
        );
        await this.ack(messageId);
        return;
      }

      this.logger.error(
        { err, messageId, deliveries, channel: event.channel, type: event.type },
        'Failed to process notification event'
      );
    }
  }

  /**
   * How many times this message has been delivered.
   *
   * `XPENDING <key> <group> <id> <id> 1` returns the single entry as
   * `[id, consumer, idleMs, deliveryCount]`. Answers 0 when it cannot tell —
   * an unreadable count must not cause a message to be dropped, so the
   * fallback keeps it pending.
   */
  private async deliveryCount(messageId: string): Promise<number> {
    try {
      const rows = (await this.redis.xpending(
        this.streamKey,
        this.groupName,
        messageId,
        messageId,
        1
      )) as unknown as Array<[string, string, number, number]>;
      const row = Array.isArray(rows) ? rows[0] : undefined;
      const count = Array.isArray(row) ? Number(row[3]) : NaN;
      return Number.isFinite(count) ? count : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Parse raw XREADGROUP field array into a NotificationEvent.
   *
   * Rotif stores messages as flat key-value pairs:
   *   ['channel', '...', 'payload', '...', 'timestamp', '...', 'attempt', '...']
   *
   * The actual NotificationEvent is JSON-encoded inside the 'payload' field.
   */
  private parseFields(rawFields: string[]): NotificationEvent {
    const map: Record<string, string> = {};
    for (let i = 0; i < rawFields.length; i += 2) {
      map[rawFields[i]!] = rawFields[i + 1]!;
    }

    const payloadStr = map['payload'];
    if (!payloadStr) {
      throw new Error('Missing payload field in stream message');
    }

    return JSON.parse(payloadStr) as NotificationEvent;
  }

  /**
   * Core processing pipeline for a notification event.
   *
   * 1. Resolve target users via app-provided INotificationTargetResolver
   * 2. Build NotificationRecord objects
   * 3. Persist to DB via app-provided INotificationPersister
   * 4. Signal real-time clients via app-provided INotificationRealtimeSignaler
   */
  private async processEvent(event: NotificationEvent): Promise<void> {
    // 1. Resolve target users, in batches.
    //
    // Every step below is the size of the audience: the record array, the
    // insert, and the real-time signal. A broadcast's audience is every
    // active account, so one event used to mean one array of N ids, N
    // records in memory, ONE insert of N rows and one signal over N
    // channels. Postgres also binds a parameter per value, and a bulk
    // insert of a few tens of thousands of rows is past the 65 535 the
    // protocol allows: the fan-out did not degrade, it failed.
    //
    // A resolver that can page its own user table says so by implementing
    // `resolveUserBatches`; one that cannot still returns an array, and the
    // chunking below bounds everything except that array.
    let total = 0;
    let persistedCount = 0;

    // No emptiness guard here on purpose: `audienceBatches` yields slices,
    // and a slice is never empty. A guard on a condition that cannot occur
    // reads as caution and is a branch nothing can test.
    for await (const batch of this.audienceBatches(event)) {
      total += batch.length;
      persistedCount += await this.deliverBatch(event, batch);
    }

    if (total === 0) {
      this.logger.debug({ channel: event.channel, type: event.type }, 'No target users resolved, skipping');
      return;
    }

    this.logger.debug(
      { channel: event.channel, type: event.type, userCount: total, persistedCount },
      'Notification records persisted'
    );
  }

  /**
   * The audience, in pieces of at most `FANOUT_BATCH_SIZE`.
   *
   * Prefers the resolver's own paging when it has any; otherwise takes the
   * one array it can produce and cuts it up. The second case still holds the
   * whole audience in memory once — that is the resolver's to fix — but the
   * writes and the signals downstream are bounded either way.
   */
  private async *audienceBatches(event: NotificationEvent): AsyncGenerator<string[]> {
    if (this.targetResolver.resolveUserBatches) {
      for await (const batch of this.targetResolver.resolveUserBatches(event, FANOUT_BATCH_SIZE)) {
        for (let i = 0; i < batch.length; i += FANOUT_BATCH_SIZE) {
          yield batch.slice(i, i + FANOUT_BATCH_SIZE);
        }
      }
      return;
    }

    const userIds = await this.targetResolver.resolveUsers(event);
    for (let i = 0; i < userIds.length; i += FANOUT_BATCH_SIZE) {
      yield userIds.slice(i, i + FANOUT_BATCH_SIZE);
    }
  }

  /** Build, persist and signal one batch. Returns how many rows were written. */
  private async deliverBatch(event: NotificationEvent, userIds: string[]): Promise<number> {
    // 2. Build notification records
    const now = new Date();
    const records: NotificationRecord[] = userIds.map((userId) => ({
      userId,
      type: event.type,
      category: event.category,
      title: event.title,
      body: event.body,
      icon: event.icon,
      image: event.image,
      actionType: event.action?.type,
      actionUrl: event.action?.url,
      actionData: event.action?.data,
      channelsInApp: true,
      channelsPush: false,
      channelsEmail: false,
      status: 'delivered',
      priority: event.priority ?? 'normal',
      sourceApp: event.sourceApp,
      sourceEventId: event.sourceEventId,
      groupKey: event.groupKey,
      data: event.data,
      dedupKey: event.deduplicationKey ? `${event.deduplicationKey}:${userId}` : undefined,
      expiresAt: event.ttlMs ? new Date(now.getTime() + event.ttlMs) : undefined,
      createdAt: now,
    }));

    // 3. Persist to DB
    const persisted = await this.persister.persistBatch(records);

    // 4. Signal real-time clients
    //
    // The event travels with the signal: the row is already written, so this
    // call decides only whether to interrupt someone, and that decision needs
    // to know what it would be interrupting them for.
    if (userIds.length === 1) {
      await this.signaler.signal(userIds[0]!, event);
    } else {
      await this.signaler.signalBatch(userIds, event);
    }

    return persisted.length;
  }

  // ---------------------------------------------------------------------------
  // XAUTOCLAIM — recover messages from dead/stalled consumers
  // ---------------------------------------------------------------------------

  /**
   * Trim delivered events past the retention window, and deregister consumers
   * that have been idle long enough to be gone.
   *
   * Neither existed. The stream was append-only — 45,603 entries, all
   * consumed, 73 days, 22.8 MB on a measured deployment — and the consumer
   * registry grew by one entry per worker start, reaching 429.
   *
   * Never throws: this is housekeeping running beside message delivery, and a
   * Redis hiccup here must not stop the loop that delivers notifications.
   */
  private async runJanitor(): Promise<void> {
    try {
      await this.trimDeliveredEvents();
    } catch (err) {
      this.logger.warn({ err, streamKey: this.streamKey }, 'Stream trim failed');
    }
    if (this.stopping) return;
    try {
      await this.removeIdleConsumers();
    } catch (err) {
      this.logger.warn({ err, groupName: this.groupName }, 'Idle-consumer sweep failed');
    }
  }

  /**
   * Drop entries older than the retention window — but never past anything
   * still pending.
   *
   * `XTRIM MINID` removes by id, and a stream id begins with a millisecond
   * timestamp, so the cutoff is expressible directly. The clamp is the part
   * that matters: a message whose processing failed sits in the PEL waiting
   * for XAUTOCLAIM, and trimming past it would delete a notification that is
   * still owed to someone. `XPENDING` in its summary form answers "oldest
   * pending id" in one call.
   *
   * `~` lets Redis trim at node boundaries, which costs nothing here and
   * avoids rewriting a radix node per call.
   */
  private async trimDeliveredEvents(): Promise<void> {
    if (this.retentionMs <= 0) return;

    let cutoff = Date.now() - this.retentionMs;

    const pending = (await this.redis.xpending(this.streamKey, this.groupName)) as
      | [number, string | null, string | null, unknown]
      | null;
    if (this.stopping) return;
    const oldestPendingId = Array.isArray(pending) ? pending[1] : null;
    if (typeof oldestPendingId === 'string') {
      const oldestPendingMs = Number(oldestPendingId.split('-')[0]);
      if (Number.isFinite(oldestPendingMs)) cutoff = Math.min(cutoff, oldestPendingMs);
    }

    const removed = (await this.redis.xtrim(
      this.streamKey,
      'MINID',
      '~',
      `${cutoff}-0`
    )) as number;

    if (removed > 0) {
      this.logger.info(
        { streamKey: this.streamKey, removed, retentionMs: this.retentionMs },
        'Trimmed delivered notification events',
      );
    }
  }

  /**
   * Deregister consumers that hold nothing and have been idle past the
   * threshold.
   *
   * `pending > 0` is never removed, whatever the idle time: those messages are
   * waiting for XAUTOCLAIM to reclaim them, and deleting the consumer would
   * delete its PEL entries with it. The live consumer excludes itself by the
   * same rule most of the time, and by name always.
   */
  private async removeIdleConsumers(): Promise<void> {
    if (this.consumerIdleMs <= 0) return;

    const consumers = (await this.redis.xinfo(
      'CONSUMERS',
      this.streamKey,
      this.groupName
    )) as Array<Record<string, unknown> | unknown[]>;

    let removed = 0;
    for (const entry of consumers) {
      if (this.stopping) return;
      const info = Array.isArray(entry) ? arrayToRecord(entry) : entry;
      const name = String(info['name'] ?? '');
      const pendingCount = Number(info['pending'] ?? 0);
      const idle = Number(info['idle'] ?? 0);

      if (!name || name === this.consumerName) continue;
      if (pendingCount > 0) continue;
      if (!Number.isFinite(idle) || idle < this.consumerIdleMs) continue;

      await this.redis.xgroup('DELCONSUMER', this.streamKey, this.groupName, name);
      removed++;
    }

    if (removed > 0) {
      this.logger.info(
        { groupName: this.groupName, removed, idleThresholdMs: this.consumerIdleMs },
        'Removed idle notification consumers',
      );
    }
  }

  private async runAutoclaim(): Promise<void> {
    let startId = '0-0';
    let totalClaimed = 0;

    try {
      // XAUTOCLAIM loops until the returned cursor is '0-0'
      while (this.active) {
        const result = (await this.redis.xautoclaim(
          this.streamKey,
          this.groupName,
          this.consumerName,
          this.autoclaimIdleMs,
          startId,
          'COUNT',
          this.readCount
        )) as [string, [string, string[]][], string[]];

        if (!this.active) return;
        const [nextStartId, messages, _deletedIds] = result;

        if (messages.length === 0) {
          break;
        }

        for (const [messageId, fields] of messages) {
          await this.handleMessage(messageId, fields);
        }

        totalClaimed += messages.length;

        // '0-0' means we've scanned the entire PEL
        if (nextStartId === '0-0') {
          break;
        }

        startId = nextStartId;
      }

      if (totalClaimed > 0) {
        this.logger.info({ totalClaimed }, 'XAUTOCLAIM recovered dead consumer messages');
      }
    } catch (err: any) {
      // NOGROUP is possible if the stream/group was just created
      if (!err?.message?.includes('NOGROUP')) {
        this.logger.error({ err }, 'XAUTOCLAIM failed');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async ack(messageId: string): Promise<void> {
    await this.redis.xack(this.streamKey, this.groupName, messageId);
  }
}
