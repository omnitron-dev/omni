/**
 * Controller membership lives in PostgreSQL. Project recipients are enrolled
 * separately, so a Fleet drain is a placement hold on an exact endpoint.
 */
import { sql, type Kysely, type Selectable } from 'kysely';
import { Errors } from '@omnitron-dev/titan/errors';
import { Injectable, Inject } from '@omnitron-dev/titan/decorators';
import { LOGGER_SERVICE_TOKEN, type ILoggerModule, type ILogger } from '@omnitron-dev/titan/module/logger';
import { OMNITRON_DB_TOKEN, FLEET_SELF_NODE_ID_TOKEN } from '../shared/tokens.js';
import type { NodesTable, OmnitronDatabase } from '../database/schema.js';
import type { NodeRole, FleetNode, FleetSummary, NodeRegistration } from '../shared/dto/fleet.js';

// =============================================================================
// Types
// =============================================================================

export type { NodeRole, NodeStatus, FleetNode, FleetSummary, NodeRegistration } from '../shared/dto/fleet.js';

// =============================================================================
// Service
// =============================================================================

const heartbeatLifetimeMs = 30_000;
const heartbeatCutoff = (ms: number) => sql<Date>`clock_timestamp() - ${ms}::double precision * interval '1 millisecond'`;

// During a drain, updatedAt identifies the operator's decision. Heartbeats
// only advance lastHeartbeat. Keep successive decisions distinct even when
// the driver rounds both database timestamps to the same millisecond.
const nextRevision = sql<Date>`greatest(clock_timestamp(), "updatedAt" + interval '1 millisecond')`;

@Injectable()
export class FleetService {
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly logger: ILogger;
  /** This daemon's own row in `nodes`, once it has registered itself. See `registerSelf`. */
  private ownNodeId: string | undefined;

  // T-2 part 2 — @Inject + useClass; an explicit id arrives via the
  // FLEET_SELF_NODE_ID_TOKEN useValue provider (string | undefined).
  constructor(
    @Inject(OMNITRON_DB_TOKEN) private readonly db: Kysely<OmnitronDatabase>,
    @Inject(LOGGER_SERVICE_TOKEN) loggerModule: ILoggerModule,
    @Inject(FLEET_SELF_NODE_ID_TOKEN) private readonly configuredSelfNodeId?: string,
  ) {
    this.logger = loggerModule.logger;
  }

  /**
   * Which row of `nodes` is this daemon: the id it was configured with, or
   * the one its own registration created.
   *
   * It was the configured value alone, which the daemon provides as
   * `undefined` — so the scheduler's heartbeat sent the literal `'self'`,
   * and `UPDATE nodes … WHERE id = 'self'` failed on the uuid column every
   * interval (119 times in 30 minutes on the master, 2026-09-22), under a
   * `catch` that called it non-critical. The master's row kept the
   * `lastHeartbeat` of the moment it registered.
   */
  get selfNodeId(): string | undefined {
    return this.configuredSelfNodeId ?? this.ownNodeId;
  }

  // ===========================================================================
  // Node Registration
  // ===========================================================================

  /**
   * Register THIS daemon, and remember which row it is — the id the
   * heartbeat keeps current. `registerNode` returned it, and its caller
   * dropped it.
   */
  async registerSelf(registration: NodeRegistration): Promise<FleetNode> {
    const node = await this.registerNode(registration);
    this.ownNodeId = node.id;
    return node;
  }

  /**
   * Register a new node in the fleet.
   */
  async registerNode(registration: NodeRegistration): Promise<FleetNode> {
    // No unique endpoint index on legacy installations. Serialize first
    // registration as well as updates and refuse ambiguous historical rows.
    const row = await this.db.transaction().execute(async (trx) => {
      const endpoint = `fleet:${registration.address}:${registration.port}`;
      await sql`select pg_advisory_xact_lock(hashtextextended(${endpoint}, 0))`.execute(trx);
      const matches = await trx.selectFrom('nodes').selectAll()
        .where('address', '=', registration.address)
        .where('port', '=', registration.port)
        .limit(2).forUpdate().execute();
      if (matches.length > 1) throw Errors.conflict('Multiple Fleet members share this endpoint');
      const existing = matches[0];
      const metadata = registration.metadata ? { metadata: JSON.stringify(registration.metadata) } : {};
      if (existing) {
        // Re-registration refreshes the description, never the heartbeat
        // evidence of a held endpoint. The row lock serializes concurrent drains.
        return trx.updateTable('nodes').set({
          hostname: registration.hostname,
          role: registration.role ?? existing.role,
          ...metadata,
          ...(existing.status === 'draining' ? {} : {
            status: 'online', lastHeartbeat: sql<Date>`clock_timestamp()`,
          }),
          updatedAt: nextRevision,
        }).where('id', '=', existing.id).returningAll().executeTakeFirstOrThrow();
      }
      return trx.insertInto('nodes').values({
        hostname: registration.hostname,
        address: registration.address,
        port: registration.port,
        role: registration.role ?? 'follower',
        status: 'online',
        lastHeartbeat: sql<Date>`clock_timestamp()`,
        ...metadata,
      }).returningAll().executeTakeFirstOrThrow();
    });
    this.logger.info({ nodeId: row.id }, 'Node registered');
    return mapNode(row);
  }

  /**
   * Remove a node from the fleet.
   */
  async removeNode(nodeId: string): Promise<void> {
    const removed = await this.db.deleteFrom('nodes').where('id', '=', nodeId)
      .where('status', '!=', 'draining').returning('id').executeTakeFirst();
    if (!removed) throw Errors.conflict('Fleet member is absent or draining. Resume a held member before removal.');
    this.logger.info({ nodeId }, 'Node removed from fleet');
  }

  /**
   * Get a specific node.
   */
  async getNode(nodeId: string): Promise<FleetNode | null> {
    const node = await this.db
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirst();
    return node ? mapNode(node) : null;
  }

  /**
   * Find node by address.
   */
  async findByAddress(address: string, port: number): Promise<FleetNode | null> {
    const node = await this.db
      .selectFrom('nodes')
      .selectAll()
      .where('address', '=', address)
      .where('port', '=', port)
      .executeTakeFirst();
    return node ? mapNode(node) : null;
  }

  // ===========================================================================
  // Fleet Queries
  // ===========================================================================

  /**
   * Get all nodes in the fleet.
   */
  async listNodes(): Promise<FleetNode[]> {
    const nodes = await this.db
      .selectFrom('nodes')
      .selectAll()
      .orderBy('createdAt', 'asc')
      .execute();
    return nodes.map(mapNode);
  }

  /** Admission only needs exclusions. Keep metadata off the rollout path. */
  async listDrainingEndpoints() {
    return this.db.selectFrom('nodes').select(['address', 'port']).where('status', '=', 'draining').execute();
  }

  /**
   * Get fleet summary.
   */
  async getSummary(): Promise<FleetSummary> {
    const nodes = await this.listNodes();
    const online = nodes.filter((n) => n.status === 'online');
    const leader = nodes.find((n) => n.role === 'leader') ?? null;

    return {
      totalNodes: nodes.length,
      onlineNodes: online.length,
      offlineNodes: nodes.filter((n) => n.status === 'offline').length,
      drainingNodes: nodes.filter((n) => n.status === 'draining').length,
      leader,
      nodes,
    };
  }

  /**
   * Get nodes by role.
   */
  async getNodesByRole(role: NodeRole): Promise<FleetNode[]> {
    const nodes = await this.db
      .selectFrom('nodes')
      .selectAll()
      .where('role', '=', role)
      .execute();
    return nodes.map(mapNode);
  }

  // ===========================================================================
  // Heartbeat
  // ===========================================================================

  /**
   * Record a heartbeat from a node; returns how many rows it reached.
   *
   * The count, because an UPDATE that matches nothing is not an error: a
   * heartbeat for a row that is not there reads as success unless somebody
   * asks how many rows it touched.
   */
  async heartbeat(nodeId: string): Promise<number> {
    const result = await this.db
      .updateTable('nodes')
      .set({
        lastHeartbeat: sql<Date>`clock_timestamp()`,
        status: sql<string>`case when status = 'draining' then status else 'online' end`,
        updatedAt: sql<Date>`case when status = 'draining' then "updatedAt" else ${nextRevision} end`,
      })
      .where('id', '=', nodeId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  /**
   * Start heartbeat sweep — marks nodes offline if no heartbeat in 30s.
   */
  startHeartbeatSweep(intervalMs = 15_000, staleThresholdMs = heartbeatLifetimeMs): void {
    if (this.heartbeatTimer) return;

    this.heartbeatTimer = setInterval(async () => {
      try {
        const affected = await this.sweepHeartbeats(staleThresholdMs);
        if (affected > 0) {
          this.logger.warn({ count: affected }, 'Marked stale nodes as offline');
        }
      } catch {
        // Non-critical
      }
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  async sweepHeartbeats(staleThresholdMs = heartbeatLifetimeMs): Promise<number> {
    const result = await this.db.updateTable('nodes')
      .set({ status: 'offline', updatedAt: nextRevision })
      .where('status', '=', 'online')
      .where(eb => eb.or([
        eb('lastHeartbeat', 'is', null),
        eb('lastHeartbeat', '<', heartbeatCutoff(staleThresholdMs)),
      ]))
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  /**
   * Stop heartbeat sweep.
   */
  stopHeartbeatSweep(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ===========================================================================
  // Node Role Management
  // ===========================================================================

  /**
   * Update node role.
   */
  async setRole(nodeId: string, role: NodeRole): Promise<FleetNode> {
    const updated = await this.db
      .updateTable('nodes')
      .set({ role, updatedAt: nextRevision })
      .where('id', '=', nodeId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return mapNode(updated);
  }

  /** A repeated drain returns the current decision without renewing it. */
  async drainNode(nodeId: string): Promise<string> {
    const row = await this.db.updateTable('nodes')
      .set({
        status: 'draining',
        updatedAt: sql<Date>`case when status = 'draining' then "updatedAt" else ${nextRevision} end`,
      })
      .where('id', '=', nodeId)
      .returning('updatedAt').executeTakeFirst();
    if (!row) throw Errors.notFound('Fleet member');
    this.logger.info({ nodeId }, 'Node set to draining');
    return new Date(row.updatedAt).toISOString();
  }

  /** Only a fresh heartbeat can return the member to active service. */
  async resumeNode(nodeId: string, drainRevision: string): Promise<void> {
    await this.releaseHold(nodeId, drainRevision, 'online');
  }

  /** Allow decommissioning a member that can no longer send a heartbeat. */
  async releaseOfflineNode(nodeId: string, drainRevision: string): Promise<void> {
    await this.releaseHold(nodeId, drainRevision, 'offline');
  }

  /** Test the reviewed decision and liveness together in the write. */
  private async releaseHold(nodeId: string, drainRevision: string, status: 'online' | 'offline'): Promise<void> {
    const revision = new Date(drainRevision);
    if (!Number.isFinite(revision.getTime()) || revision.toISOString() !== drainRevision)
      throw Errors.conflict('A valid Fleet drain revision is required');
    const cutoff = heartbeatCutoff(heartbeatLifetimeMs);
    const row = await this.db.updateTable('nodes')
      .set({ status, updatedAt: nextRevision })
      .where('id', '=', nodeId)
      .where('status', '=', 'draining')
      .where(sql<Date>`date_trunc('milliseconds', "updatedAt")`, '=', revision)
      .where(eb => status === 'online'
        ? eb.and([eb('lastHeartbeat', '>=', cutoff), eb('lastHeartbeat', '<=', sql<Date>`clock_timestamp()`)])
        : eb.or([eb('lastHeartbeat', 'is', null), eb('lastHeartbeat', '<', cutoff)]))
      .returning('id').executeTakeFirst();
    if (!row) throw Errors.conflict(status === 'online'
      ? 'Resume requires the current Fleet drain revision and a fresh heartbeat'
      : 'Offline release requires the current Fleet drain revision and a missing or expired heartbeat');
    this.logger.info({ nodeId, status }, 'Fleet placement hold cleared');
  }
}

function mapNode(row: Selectable<NodesTable>): FleetNode {
  const lastHeartbeat = row.lastHeartbeat == null ? null : new Date(row.lastHeartbeat);
  const age = lastHeartbeat ? Date.now() - lastHeartbeat.getTime() : Infinity;
  return {
    id: row.id,
    hostname: row.hostname,
    address: row.address,
    port: row.port,
    role: row.role as NodeRole,
    status: row.status as FleetNode['status'],
    lastHeartbeat: lastHeartbeat?.toISOString() ?? null,
    heartbeatFresh: age >= 0 && age <= heartbeatLifetimeMs,
    drainRevision: row.status === 'draining' ? new Date(row.updatedAt).toISOString() : null,
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}
