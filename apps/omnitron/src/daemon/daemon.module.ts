import { startupFailureDirectory } from './startup-failure-journal.js';
import { OutputCapture } from '@omnitron-dev/titan-pm';
import { PassThrough } from 'node:stream';
import { LogJournal } from '../monitoring/log-journal.js';
import { LineAssembler } from '../monitoring/log-line.js';
import { logEntryOf } from '../monitoring/log-entry.js';
import type { LogEntry } from '../shared/dto/logs.js';
/**
 * DaemonModule — Nexus DI module for the Omnitron daemon
 *
 * The daemon is a Titan Application that uses PM module for supervision.
 */

import fs from 'node:fs';
import os from 'node:os';
import { Module } from '@omnitron-dev/titan/decorators';
import { Scope } from '@omnitron-dev/titan/nexus';
import { ConfigModule } from '@omnitron-dev/titan/module/config';
import { LoggerModule, LOGGER_SERVICE_TOKEN, type ILoggerModule } from '@omnitron-dev/titan/module/logger';
import { ProcessManagerModule, PM_MANAGER_TOKEN, type ProcessManager } from '@omnitron-dev/titan-pm';
import { TitanAuthModule } from '@omnitron-dev/titan-auth';
import { SchedulerModule } from '@omnitron-dev/titan-scheduler';
import { CONTROL_PLANE_READ_ROLES } from '../shared/roles.js';
import { TitanHealthModule } from '@omnitron-dev/titan-health';
import { CONTROLLER_PAGE_ROWS } from '../services/sync-policy.js';
import { TitanMetricsModule, METRICS_STORAGE_TOKEN, PostgresMetricsStorage, SQLiteMetricsStorage, type MetricsDatabase } from '@omnitron-dev/titan-metrics';

import { OrchestratorService } from '../orchestrator/orchestrator.service.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { executionProcessConfig, executionLogConfig } from './execution-config.js';
import { LogManager } from '../monitoring/log-manager.js';
import { StateStore } from './state-store.js';
import { DaemonStateStore } from './daemon-state-store.service.js';
import { InfrastructureGate } from '../infrastructure/infrastructure-gate.js';
import { reservedHostBytes } from '../infrastructure/storage-admission.js';
import { ControllerMetricsStorage } from '../monitoring/controller-metrics-storage.js';
import { storageRootReader } from '../config/storage-roots.js';
import { readSavedDaemonConfig } from '../config/saved.js';
import {
  ORCHESTRATOR_TOKEN,
  LOG_MANAGER_TOKEN,
  STATE_STORE_TOKEN,
  DAEMON_STATE_STORE_TOKEN,
  EXECUTION_SERVICE_TOKEN,
  ECOSYSTEM_CONFIG_TOKEN,
  OMNITRON_DB_TOKEN,
  AUTH_SERVICE_TOKEN,
  LOG_COLLECTOR_TOKEN,
  FLEET_SERVICE_TOKEN,
  ALERT_SERVICE_TOKEN,
  DEPLOY_SERVICE_TOKEN,
  HEALTH_CHECK_SERVICE_TOKEN,
  DISCOVERY_SERVICE_TOKEN,
  KUBERNETES_SERVICE_TOKEN,
  PIPELINE_SERVICE_TOKEN,
  TRACE_COLLECTOR_TOKEN,
  BACKUP_SERVICE_TOKEN,
  SECRETS_SERVICE_TOKEN,
  AUDIT_SERVICE_TOKEN,
  TELEMETRY_RELAY_TOKEN,
  INFRASTRUCTURE_GATE_TOKEN,
  PROJECT_SERVICE_TOKEN,
  SLAVE_STORAGE_TOKEN,
  SYNC_SERVICE_TOKEN,
  JWT_SECRET_TOKEN,
  FLEET_SELF_NODE_ID_TOKEN,
  SECRETS_PASSPHRASE_TOKEN,
  SECRETS_LEGACY_PATH_TOKEN,
} from '../shared/tokens.js';
import { DEFAULT_SECRETS_PASSPHRASE, DEFAULT_SECRETS_PATH } from '../config/defaults.js';
import { AuthService } from '../services/auth.service.js';
import { LogCollectorService } from '../services/log-collector.service.js';
import { FleetService } from '../services/fleet.service.js';
import { AlertService } from '../services/alert.service.js';
import { DeployService } from '../services/deploy.service.js';
import { HealthCheckService } from '../services/health-check.service.js';
import { DiscoveryService } from '../services/discovery.service.js';
import { KubernetesService } from '../services/kubernetes.service.js';
import { PipelineService } from '../services/pipeline.service.js';
import { ExecutionService } from '../execution/execution.service.js';
import { TraceCollectorService } from '../services/trace-collector.service.js';
import { BackupService } from '../services/backup.service.js';
import { SecretsService } from '../services/secrets.service.js';
import { AuditService } from '../services/audit.service.js';
import { createTelemetryRelay } from '../services/telemetry.service.js';
import { ProjectService, MASTER_PROJECT_SERVICE_PROVIDER, SLAVE_PROJECT_SERVICE_PROVIDER } from '../services/project.service.js';
import { SlaveStorageService } from '../services/slave-storage.service.js';
import { SyncService } from '../services/sync.service.js';
import { Writable } from 'node:stream';
import type { Kysely, Transaction } from 'kysely';
import type { OmnitronDatabase } from '../database/schema.js';
import type { IEcosystemConfig, IDaemonConfig } from '../config/types.js';
import { expandPath } from '../shared/paths.js';
import { isProduction } from '../shared/env-config.js';

/**
 * Writable stream that can reopen its underlying file descriptor.
 *
 * After log rotation renames the current file, `reopen()` closes the old fd
 * and opens a new one at the same path. This ensures pino writes to the new
 * file rather than the old (renamed) inode.
 */
export class ReopenableFileStream extends Writable {
  private fd: number;
  private readonly rotations = new WeakMap<Buffer, number>();

  constructor(private readonly filePath: string) {
    super();
    this.fd = fs.openSync(filePath, 'a', 0o600);
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    // LoggerService.flush writes an empty barrier after all queued records.
    if (!chunk.length) {
      const next = this.rotations.get(chunk);
      if (next === undefined) { fs.fsync(this.fd, callback); return; }
      const previous = this.fd;
      fs.fsync(previous, error => {
        // Destruction already closed the old descriptor. Reusing its
        // number here could close a different file.
        if (error || this.destroyed) { callback(error ?? new Error('Log writer closed during rotation')); return; }
        this.rotations.delete(chunk);
        this.fd = next;
        fs.close(previous, callback);
      });
      return;
    }
    let offset = 0;
    const write = () => fs.write(this.fd, chunk, offset, chunk.length - offset, null, (error, bytes) => {
      if (error) { callback(error); return; }
      if (bytes === 0) { callback(new Error('Log write made no progress')); return; }
      offset += bytes;
      if (this.destroyed) { callback(new Error('Log writer closed during write')); return; }
      if (offset < chunk.length) write();
      else callback();
    });
    write();
  }

  /** Place the descriptor switch in the same FIFO as writes and flushes. */
  async reopen(): Promise<void> {
    const marker = Buffer.alloc(0);
    const next = fs.openSync(this.filePath, 'a', 0o600);
    this.rotations.set(marker, next);
    try {
      await new Promise<void>((resolve, reject) => {
        this.write(marker, error => error ? reject(error) : resolve());
      });
    } finally {
      // A destroyed stream can reject before the marker runs.
      if (this.rotations.delete(marker)) fs.closeSync(next);
    }
  }

  override _destroy(_error: Error | null, callback: (error?: Error | null) => void): void {
    try {
      fs.closeSync(this.fd);
    } catch {
      // already closed
    }
    callback();
  }
}

/** Module-scoped reference to the daemon's log file stream — used for rotation reopen */
let daemonLogStream: ReopenableFileStream | null = null;
/** Daemon's error-only log stream (error + fatal) */
let daemonErrorStream: ReopenableFileStream | null = null;

/** Get the daemon's log stream for rotation-triggered reopening */
export function getDaemonLogStream(): ReopenableFileStream | null {
  return daemonLogStream;
}

/** Get the daemon's error log stream for rotation-triggered reopening */
export function getDaemonErrorStream(): ReopenableFileStream | null {
  return daemonErrorStream;
}

/**
 * Writable stream that forwards pino JSON lines to LogCollectorService.
 * Buffers lines until setCollector() is called (LogCollector initializes after Logger).
 */
class LogCollectorStream extends Writable {
  private readonly input = new PassThrough();
  private readonly journal: LogJournal<LogEntry>;
  private readonly assembler: LineAssembler;
  constructor(filename: string) {
    super();
    this.journal = new LogJournal(filename);
    this.assembler = new LineAssembler((app, record) => this.journal.put(record.id!, logEntryOf(app, record)), {
      onPending: (app, record) => this.journal.put(record.id!, logEntryOf(app, record), false),
    });
    const capture = new OutputCapture(`daemon:${process.pid}`, (line, _stream, context) => this.assembler.push('omnitron', line, context));
    capture.attach(this.input, 'stdout');
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    if (this.input.write(chunk)) callback();
    else this.input.once('drain', callback);
  }

  setCollector(collector: LogCollectorService): void { collector.useJournal(this.journal, false); collector.setStartupDirectory(startupFailureDirectory()); }

  seal(): void { this.assembler.sealAll(); }

  override _final(callback: (error?: Error | null) => void): void {
    this.input.end();
    try { this.assembler.sealAll(); callback(); } catch (error) { callback(error as Error); }
  }
}

/** Module-scoped reference for wiring in daemon.ts */
let daemonLogCollectorStream: LogCollectorStream | null = null;

/** Get the LogCollector stream for wiring */
export function getDaemonLogCollectorStream(): LogCollectorStream | null {
  return daemonLogCollectorStream;
}

/**
 * Creates the DaemonModule with injected ecosystem config.
 * The daemon itself runs ProcessManagerModule in 'child' isolation
 * with IPC transport — matching how PM manages child processes.
 */
export function createDaemonModule(ecosystemConfig: IEcosystemConfig, dc: IDaemonConfig, execution?: OrchestratorControl) {
  const isSlave = dc.role === 'slave';
  let metricsLogger: ILoggerModule | undefined;
  let lastMetricsErrorAt = 0;

  // Single source of truth for the JWT secret. AuthService (mint) and
  // TitanAuthModule (verify) MUST use the same key or every locally-
  // minted token is rejected by the daemon's own validator. Pre-fix
  // these had two unrelated default strings — sign-in returned a
  // valid-looking token that every subsequent RPC immediately
  // rejected with "Authentication required". Production callers were
  // forced to set `auth.jwtSecret` explicitly to avoid the mismatch;
  // dev mode (which uses the default) was silently broken.
  const resolvedJwtSecret: string = (() => {
    const jwtSecret = dc.auth?.jwtSecret;
    if (!jwtSecret && isProduction()) {
      throw new Error('auth.jwtSecret must be configured in production mode');
    }
    return jwtSecret ?? 'omnitron-dev-jwt-secret';
  })();

  @Module({
    imports: [
      ConfigModule.forRoot({
        sources: [{ type: 'env', prefix: 'OMNITRON_' }],
      }),

      LoggerModule.forRoot({
        level: (ecosystemConfig.logging as any)?.level || 'info',
        base: { app: 'omnitron', role: 'daemon' },
        redact: ['password', 'secret', 'token', 'authorization', 'cookie'],
        destinations: (() => {
          // Write daemon's own logs to ~/.omnitron/logs/omnitron.log (alongside stdout).
          // Uses ReopenableFileStream so LogManager can reopen after rotation.
          const logDir = expandPath(dc.logDir);
          fs.mkdirSync(logDir, { recursive: true });
          daemonLogStream = new ReopenableFileStream(`${logDir}/omnitron.log`);

          // Error-only stream — captures error+fatal to separate file for quick triage
          daemonErrorStream = new ReopenableFileStream(`${logDir}/omnitron.error.log`);

          // Feed daemon logs into LogCollector for webapp /logs page
          daemonLogCollectorStream = new LogCollectorStream(`${logDir}/../data/backend-logs.sqlite`);

          return [
            { stream: daemonLogStream },
            { stream: daemonErrorStream, level: 'error' as any },
            { stream: daemonLogCollectorStream, delivery: 'sync' as const },
          ];
        })(),
      }),

      // PM Module — child process isolation with Unix socket transport for Netron RPC.
      // IPC channel (process.send) remains for PM control plane (ready/error/shutdown).
      // Unix sockets provide the Netron data plane (service calls, health, metrics).
      ProcessManagerModule.forRoot(executionProcessConfig(ecosystemConfig)),

      // Auth — JWT verification + caching via titan-auth (same as main/storage/messaging/payments)
      TitanAuthModule.forRoot({
        algorithm: 'HS256',
        jwtSecret: resolvedJwtSecret,
        issuer: 'omnitron',
        cacheEnabled: true,
        cacheTTL: 10_000,
        cacheMaxSize: 10_000,
        isGlobal: true,
      }),

      // Scheduler — replaces bare setInterval calls in daemon.ts
      SchedulerModule.forRoot({
        enabled: true,
        timezone: 'UTC',
        maxConcurrent: 10,
      }),

      // Metrics — unified collection, storage, query (replaces OmnitronMetricsService + MetricsCollectorService)
      TitanMetricsModule.forRoot({
        appName: 'omnitron',
        collection: {
          enabled: true,
          interval: ecosystemConfig.monitoring.metrics.interval,
          process: true,
          system: true,
          rpc: true,
        },
        storage: {
          type: isSlave ? 'sqlite' : 'postgres',
          // Drain a controller backlog with one durable commit per page. Titan
          // still adapts statement size independently inside that transaction.
          ...(!isSlave && { batchSize: CONTROLLER_PAGE_ROWS }),
          flushInterval: 5_000,
        },
        retention: {
          maxAge: ecosystemConfig.monitoring.metrics.historyMaxAge ?? '7d',
        },
        isGlobal: true,
        onError: (error, operation) => {
          // One failed storage should not generate a second unbounded telemetry stream.
          if (Date.now() - lastMetricsErrorAt < 30_000) return;
          lastMetricsErrorAt = Date.now();
          metricsLogger?.logger.error({ operation, error: error.message }, 'Metrics persistence failed; inspect metrics storage diagnostics');
        },
      }),

      // Health — built-in memory indicator + custom indicators
      TitanHealthModule.forRoot({
        detailRpcRoles: CONTROL_PLANE_READ_ROLES,
        enableMemoryIndicator: true,
        // Not titan-health's `event-loop`: the daemon has `event-loop-stalls`
        // (monitoring/event-loop-watch.ts), which reads the same histogram and
        // also logs each stall with its phase and CPU. Both on one page are one
        // concept said twice — and until 2026-09-23 they disagreed, «lag:
        // 0.00ms» beside a measured p99 of 20.9 ms.
        enableEventLoopIndicator: false,
        enableCaching: true,
        cacheTtl: 5_000,
        isGlobal: true,
      }),
    ],
    providers: [
      [SYNC_SERVICE_TOKEN, {
        useFactory: async (database: Kysely<OmnitronDatabase> | SlaveStorageService, logger: ILoggerModule) => {
          const db = isSlave ? await (database as SlaveStorageService).getDb() : database;
          return new SyncService(db as Kysely<OmnitronDatabase>, logger.logger.child({ component: 'sync' }), `${os.hostname()}-${dc.port}`, dc.role, dc.sync);
        },
        inject: [isSlave ? SLAVE_STORAGE_TOKEN : OMNITRON_DB_TOKEN, LOGGER_SERVICE_TOKEN],
        scope: Scope.Singleton,
      }],
      [METRICS_STORAGE_TOKEN, {
        useFactory: async (database: Kysely<OmnitronDatabase> | SlaveStorageService, logger: ILoggerModule, sync: SyncService, state: DaemonStateStore) => {
          metricsLogger = logger;
          if (!isSlave) {
            const db = database as Kysely<OmnitronDatabase>;
            const managed = !process.env['OMNITRON_DATABASE_URL'] && process.env['OMNITRON_NO_INFRA'] !== '1';
            const saved = managed && readSavedDaemonConfig()?.storageRoots;
            if (managed && (saved ? saved.mode === 'virtual' : process.env['OMNITRON_STORAGE_VM_ROOT'] || process.env['OMNITRON_STORAGE_BACKING_ROOT'])) {
              return new ControllerMetricsStorage(db, storageRootReader(), start => reservedHostBytes(state, start));
            }
            return new PostgresMetricsStorage(db);
          }
          const db = await (database as SlaveStorageService).getDb();
          const storage = new SQLiteMetricsStorage(db as unknown as Kysely<MetricsDatabase>, {
            afterWrite: (trx, samples) => sync.bufferBatch(samples.map(sample => ({ category: 'metrics',
              payload: { name: sample.name, app: sample.labels['app'], labels: sample.labels, timestamp: sample.timestamp, value: sample.value },
            })), trx as unknown as Transaction<OmnitronDatabase>),
          });
          await storage.initialize();
          return storage;
        },
        inject: [isSlave ? SLAVE_STORAGE_TOKEN : OMNITRON_DB_TOKEN, LOGGER_SERVICE_TOKEN, SYNC_SERVICE_TOKEN, DAEMON_STATE_STORE_TOKEN],
        scope: Scope.Singleton,
      }],
      // Ecosystem config
      [ECOSYSTEM_CONFIG_TOKEN, { useValue: ecosystemConfig }],

      // =====================================================================
      // Core providers (both master and slave)
      // =====================================================================

      // Slave SQLite storage (only active on slave daemons — no Docker/PG needed)
      ...(isSlave ? [[
        SLAVE_STORAGE_TOKEN,
        {
          useFactory: (loggerModule: ILoggerModule) =>
            new SlaveStorageService(loggerModule.logger),
          inject: [LOGGER_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Infrastructure readiness gate (Scope.Singleton — shared by daemon + orchestrator)
      [
        INFRASTRUCTURE_GATE_TOKEN,
        {
          useFactory: () => new InfrastructureGate(),
          scope: Scope.Singleton,
        },
      ],

      // Unified daemon state store — SQLite-backed, transactional,
      // co-located persistence for everything that must survive a
      // daemon restart without depending on PostgreSQL being up
      // (T-7 in the audit). State-store, pid-lock, project /node
      // /backup registries all back onto this via typed kysera
      // queries.
      [
        DAEMON_STATE_STORE_TOKEN,
        {
          useFactory: (loggerModule: ILoggerModule) =>
            new DaemonStateStore(loggerModule.logger),
          inject: [LOGGER_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ],
      [
        EXECUTION_SERVICE_TOKEN,
        {
          useFactory: (loggerModule: ILoggerModule) => new ExecutionService(loggerModule.logger),
          inject: [LOGGER_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ],

      // State persistence — thin wrapper that hands writes to the
      // DaemonStateStore. The legacy JSON path is passed through
      // for one-shot migration of pre-T-7 deployments; after the
      // first boot the file is removed and the SQLite row is the
      // source of truth.
      [
        STATE_STORE_TOKEN,
        {
          useFactory: (store: DaemonStateStore) =>
            new StateStore(store, expandPath(dc.stateFile)),
          inject: [DAEMON_STATE_STORE_TOKEN],
          scope: Scope.Singleton,
        },
      ],

      // Orchestrator (core logic, uses PM ProcessManager)
      [
        ORCHESTRATOR_TOKEN,
        {
          useFactory: (loggerModule: ILoggerModule, pm: ProcessManager, stateStore: StateStore) =>
            execution ?? new OrchestratorService(loggerModule.logger, pm, stateStore),
          inject: [LOGGER_SERVICE_TOKEN, PM_MANAGER_TOKEN, STATE_STORE_TOKEN],
          scope: Scope.Singleton,
        },
      ],

      // Log manager — project-scoped directories, error.log separation, per-app rotation
      [
        LOG_MANAGER_TOKEN,
        {
          useFactory: (orchestrator: OrchestratorControl) => new LogManager(executionLogConfig(ecosystemConfig, dc, !execution), orchestrator),
          inject: [ORCHESTRATOR_TOKEN],
          scope: Scope.Singleton,
        },
      ],

      // Health check service (apps + the stacks' containers, knocked on).
      // It reads the containers through the project service; the accessor
      // it used to take here answered `null` on every call.
      [
        HEALTH_CHECK_SERVICE_TOKEN,
        {
          useClass: HealthCheckService,
          scope: Scope.Singleton,
        },
      ],

      // Kubernetes management (no DB dependency).
      // T-2 — @Injectable + @Inject ctor decorators on the service
      // class; Nexus reads the metadata directly so no parallel
      // inject:[] array can drift out of sync with the ctor.
      [
        KUBERNETES_SERVICE_TOKEN,
        {
          useClass: KubernetesService,
          scope: Scope.Singleton,
        },
      ],

      // Backup/restore automation. T-7 — backup INDEX persisted in
      // SQLite via DaemonStateStore. T-2 — @Injectable + @Inject
      // ctor decorators replace the prior useFactory/inject array.
      [
        BACKUP_SERVICE_TOKEN,
        {
          useClass: BackupService,
          scope: Scope.Singleton,
        },
      ],

      // Secrets management. T-7 + T-2 part 2 —
      // - encrypted envelope persisted as a state_kv row in
      //   DaemonStateStore (T-7), same AES-256-GCM crypto;
      // - service constructed via @Injectable + @Inject + useClass
      //   (T-2 part 2), with passphrase/legacy-path arriving through
      //   dedicated useValue tokens registered below.
      [
        SECRETS_SERVICE_TOKEN,
        {
          useClass: SecretsService,
          scope: Scope.Singleton,
        },
      ],
      [
        SECRETS_PASSPHRASE_TOKEN,
        {
          useValue: (() => {
            const pass = dc.secrets?.passphrase;
            if (!pass && isProduction()) {
              throw new Error('secrets.passphrase must be configured in production mode');
            }
            return pass ?? DEFAULT_SECRETS_PASSPHRASE;
          })(),
        },
      ],
      [
        SECRETS_LEGACY_PATH_TOKEN,
        {
          useValue: dc.secrets?.path
            ? expandPath(dc.secrets.path)
            : DEFAULT_SECRETS_PATH,
        },
      ],

      // =====================================================================
      // Master-only providers (require PostgreSQL via OMNITRON_DB_TOKEN)
      // =====================================================================

      // Omnitron-PG Kysely connection (master only — slave uses SQLite)
      ...(!isSlave ? [[
        OMNITRON_DB_TOKEN,
        {
          // Connection parameters (and the ResilientPgClient wiring that
          // closes the mid-handshake 'error'-listener race) come from
          // `database/connection.ts` — the same resolution the migration
          // runner and the migrate CLI use, so `OMNITRON_DATABASE_URL`
          // moves every consumer at once instead of only some of them.
          useFactory: async () => {
            const { createOmnitronDb } = await import('../database/connection.js');
            return createOmnitronDb({ max: 10 });
          },
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Auth service (master only — requires PG for sessions/users).
      // Receives the SAME `resolvedJwtSecret` that TitanAuthModule uses
      // for verification. Two different defaults here previously meant
      // AuthService minted tokens with secret A while TitanAuthModule
      // verified with secret B — every locally-issued token was
      // rejected by the daemon's own auth middleware as "Authentication
      // required". The factory-level secret resolution is the single
      // source of truth.
      // T-2 part 2 — AuthService becomes useClass; jwtSecret is
      // routed through the JWT_SECRET_TOKEN useValue (same resolved
      // value `resolvedJwtSecret` the TitanAuthModule consumes, so
      // mint + verify keep using the identical key).
      ...(!isSlave ? [[
        AUTH_SERVICE_TOKEN,
        {
          useClass: AuthService,
          scope: Scope.Singleton,
        },
      ] as any] : []),
      ...(!isSlave ? [[
        JWT_SECRET_TOKEN,
        { useValue: resolvedJwtSecret },
      ] as any] : []),

      // Log collector — master: PG, slave: SQLite (same column schema).
      // Master uses useClass via @Injectable + @Inject(OMNITRON_DB_TOKEN);
      // slave needs the async SlaveStorageService.getDb() call so the
      // factory pattern remains.
      ...(!isSlave ? [[
        LOG_COLLECTOR_TOKEN,
        {
          useClass: LogCollectorService,
          scope: Scope.Singleton,
        },
      ] as any] : [[
        LOG_COLLECTOR_TOKEN,
        {
          useFactory: async (_loggerModule: ILoggerModule, slaveStorage: SlaveStorageService) => {
            // On slave, reuse the singleton SlaveStorageService's SQLite — logs table has same columns
            const db = await slaveStorage.getDb();
            return new LogCollectorService(db as any);
          },
          inject: [LOGGER_SERVICE_TOKEN, SLAVE_STORAGE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any]),

      // Fleet management (master only — requires PG for node registry).
      // T-2 part 2 — useClass; selfNodeId arrives via the
      // FLEET_SELF_NODE_ID_TOKEN useValue (undefined here for the
      // default daemon path — set by tests / multi-master deployments
      // that need an explicit ID).
      ...(!isSlave ? [[
        FLEET_SERVICE_TOKEN,
        {
          useClass: FleetService,
          scope: Scope.Singleton,
        },
      ] as any] : []),
      ...(!isSlave ? [[
        FLEET_SELF_NODE_ID_TOKEN,
        { useValue: undefined },
      ] as any] : []),

      // Project + Stack management
      // Both roles receive their own local vault. Only the master has an audit database.
      // T-7 — registry persistence routes through DaemonStateStore
      ...(!isSlave ? [[
        PROJECT_SERVICE_TOKEN,
        {
          // The tokens and the factory live beside the class, where their
          // order is held to account — see MASTER_PROJECT_SERVICE_PROVIDER.
          ...MASTER_PROJECT_SERVICE_PROVIDER,
          scope: Scope.Singleton,
        },
      ] as any] : [[
        PROJECT_SERVICE_TOKEN,
        {
          ...SLAVE_PROJECT_SERVICE_PROVIDER,
          scope: Scope.Singleton,
        },
      ] as any]),

      // Both roles evaluate local rules. The source node owns its sink and replicates storage transitions for the Console.
      ...(!isSlave ? [[
        ALERT_SERVICE_TOKEN,
        {
          useClass: AlertService,
          scope: Scope.Singleton,
        },
      ] as any] : [[
        // A node counts its own alarms, in its SQLite, with the critical
        // defaults (SlaveStorageService.createAlertTables) — the owner's choice
        // of 2026-09-30. It was master-only, and the test stack's alerts were
        // evaluated by nobody. The rules' RPC stays on the master: the console
        // talks to the master alone.
        ALERT_SERVICE_TOKEN,
        {
          useFactory: async (
            loggerModule: ILoggerModule,
            slaveStorage: SlaveStorageService,
            orchestrator: OrchestratorService,
            projects: ProjectService,
            sync: SyncService,
          ) => new AlertService(loggerModule, (await slaveStorage.getDb()) as any, orchestrator, projects, sync),
          inject: [LOGGER_SERVICE_TOKEN, SLAVE_STORAGE_TOKEN, ORCHESTRATOR_TOKEN, PROJECT_SERVICE_TOKEN, SYNC_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any]),

      // The audit trail (master only — the table is in the omnitron
      // database). Registration order does not bind resolution — the
      // factories above resolve their tokens lazily — but note that
      // ProjectService, registered earlier, now records into this; it was
      // moved there because the RPC layer was only one of its three
      // callers.
      ...(!isSlave ? [[
        AUDIT_SERVICE_TOKEN,
        {
          useFactory: (db: Kysely<OmnitronDatabase>, loggerModule: ILoggerModule) =>
            new AuditService(loggerModule.logger, db),
          inject: [OMNITRON_DB_TOKEN, LOGGER_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Deploy service (master only). T-2 part 2 — useClass; the
      // optional HealthCheckService dep is wired via @Inject +
      // @Optional on the constructor.
      ...(!isSlave ? [[
        DEPLOY_SERVICE_TOKEN,
        {
          useClass: DeployService,
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Discovery service (master only — depends on Fleet).
      // T-2 — useClass via @Injectable + @Inject(FLEET_SERVICE_TOKEN).
      ...(!isSlave ? [[
        DISCOVERY_SERVICE_TOKEN,
        {
          useClass: DiscoveryService,
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // CI/CD Pipeline execution (master only)
      ...(!isSlave ? [[
        PIPELINE_SERVICE_TOKEN,
        {
          useFactory: (db: Kysely<OmnitronDatabase>, loggerModule: ILoggerModule, executor: ExecutionService) =>
            new PipelineService(db, loggerModule.logger, executor),
          inject: [OMNITRON_DB_TOKEN, LOGGER_SERVICE_TOKEN, EXECUTION_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Distributed trace collector (master only)
      ...(!isSlave ? [[
        TRACE_COLLECTOR_TOKEN,
        {
          useFactory: (db: Kysely<OmnitronDatabase>, loggerModule: ILoggerModule) =>
            new TraceCollectorService(db, loggerModule.logger),
          inject: [OMNITRON_DB_TOKEN, LOGGER_SERVICE_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any] : []),

      // Telemetry relay (master only — store-and-forward pipeline)
      ...(!isSlave ? [[
        TELEMETRY_RELAY_TOKEN,
        {
          useFactory: (logCollector: LogCollectorService) => createTelemetryRelay(logCollector),
          inject: [LOG_COLLECTOR_TOKEN],
          scope: Scope.Singleton,
        },
      ] as any] : []),
    ],
  })
  class DaemonModule {}

  return DaemonModule;
}
