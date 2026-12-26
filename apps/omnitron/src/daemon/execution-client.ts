import { registeredAppName } from '../orchestrator/app-name.js';
import { residentApplicationRuntime } from './resident-application-runtime.js';
import { parsePoolScaleRequest } from '../shared/pool-scale.js';
import type { LogCollectorService } from '../services/log-collector.service.js';
import { logEntryOf } from '../monitoring/log-entry.js';
import type { ProcessOutputContext } from '@omnitron-dev/titan-pm';
import { createHash, randomUUID } from 'node:crypto';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { EventEmitter } from '@omnitron-dev/eventemitter';
import type { ControllerGrant, HandoffTicket } from '@omnitron-dev/titan-pm';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { EXECUTION_INVENTORY, type OrchestratorControl, type AppExecutionView } from '../orchestrator/execution-contract.js';
import type { OrchestratorService } from '../orchestrator/orchestrator.service.js';
import type { ExecutionHostService, ExecutionSnapshot, ExecutionMutation, ExecutionRead } from './execution-host.js';
import { EXECUTION_MUTATIONS, EXECUTION_READS, EXECUTION_METRICS } from './execution-host.js';
import type { ExecutionMetricsSink } from '../observability/metrics-bridge.js';
import { withControlDeadline, assertPrivateControlSocket } from './private-control-client.js';
import { runtimeDiagnostics } from '../monitoring/runtime-diagnostics.js';
import { RpcConnection } from './rpc-connection.js';
import { recoveryState } from './recovery-state.js';
import { LONG_REQUEST_TIMEOUT } from '../shared/dto/services.js';
import { assertExecutionCapabilities, readExecutionCapabilities, STANDBY_OWNER_CAPABILITIES, type ExecutionCapabilities } from './execution-capabilities.js';
import type { BuildStamp } from '../shared/build-stamp.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { observeInstalledFailures } from './installed-probe-evidence.js';

/** One controller's connection to a resident process owner. Disconnect never stops applications. */
export class ExecutionClient {
  readonly orchestrator: OrchestratorControl;
  private readonly connection: RpcConnection;
  private readonly observations: RpcConnection;
  private readonly logConnection: RpcConnection;
  private remote: ExecutionHostService | null = null;
  private inventory: ExecutionSnapshot | null = null;
  private observedAt = 0;
  private lastObservedAt: string | null = null;
  private observationError: string | null = null;
  private ownerChanged = false;
  private grant: ControllerGrant | null = null;
  private sequence = 0;
  private eventCursor = 0;
  private deliverEvents = false;
  private metrics: ExecutionMetricsSink | null = null;
  private readonly emitter = new EventEmitter();
  private logHandlers: Array<(name: string, line: string, context?: ProcessOutputContext) => void> = [];
  private poll: NodeJS.Timeout | null = null;
  private observation: Promise<void> | null = null;
  private logDelivery: Promise<void> | null = null;
  private eventAcknowledgment: Promise<void> | null = null;
  private setup: Promise<void> = Promise.resolve();
  private setupFailure: unknown;
  private closed = false;
  private logs: LogCollectorService | null = null;
  setLogCollector(logs: LogCollectorService): void { this.logs = logs; }

  constructor(readonly socketPath: string, logger: ILogger, readonly controllerId: string = randomUUID()) {
    const channel = (requestTimeout: number) => new RpcConnection(`unix://${socketPath}`, netron => {
      netron.registerTransport('unix', () => new UnixSocketTransport());
      netron.setTransportOptions('unix', { requestTimeout });
    }, {
      logger, peerName: 'execution owner',
      beforeConnect: () => assertPrivateControlSocket(socketPath),
      afterConnect: async peer => {
        const owner = await peer.queryInterface<ExecutionHostService>('OmnitronExecution');
        // Check identity before sending a cursor, acknowledgment or mutation
        // retained from an earlier connection. A different owner is not adopted.
        this.validateOwner(await owner.snapshot(EXECUTION_INVENTORY));
      },
    });
    this.connection = channel(LONG_REQUEST_TIMEOUT);
    // Monitoring has a transport-level deadline of its own. A silent owner
    // cannot accumulate ten minutes of abandoned polls, and a monitoring
    // timeout must not tear down an application mutation still in progress.
    this.observations = channel(4000);
    this.logConnection = channel(LONG_REQUEST_TIMEOUT);
    this.orchestrator = this.facade();
  }

  setLogger(logger: ILogger): void { runtimeDiagnostics.setLogger(logger); }

  async connect(): Promise<ExecutionSnapshot> {
    if (this.closed) throw new Error('Execution client has been closed');
    this.remote = await this.connection.service<ExecutionHostService>('OmnitronExecution');
    const snapshot = await withControlDeadline(this.remote.snapshot(EXECUTION_INVENTORY), 4000, 'Execution owner observation timed out');
    this.apply(snapshot);
    this.eventCursor = snapshot.acknowledgedEvent;
    return snapshot;
  }

  /** Start replay only after log, event and metrics consumers have all been installed. */
  async activateObservations(): Promise<void> {
    this.deliverEvents = true;
    await this.refresh();
    // Admit the controller once event replay is active. The durable journal
    // retains its own cursor if its destination is busy during a handoff.
    await this.eventAcknowledgment;
  }

  /** An authoritative, bounded observation for recovery certification. */
  async recoverySnapshot(): Promise<ExecutionSnapshot> {
    if (this.closed || this.ownerChanged) throw new Error('Execution observation is unavailable');
    const remote = await this.observations.service<ExecutionHostService>('OmnitronExecution');
    const snapshot = await remote.snapshot({ ...EXECUTION_INVENTORY, afterEvent: this.eventCursor });
    this.apply(snapshot);
    return snapshot;
  }

  /** Fresh observation can authorize local effects only while this backend still
   * holds the exact active grant. An observer connection alone has no authority. */
  async controlledOwnerSnapshot(expected?: ControllerGrant): Promise<ExecutionSnapshot> {
    const grant = { ...(expected ?? this.currentGrant()) };
    const same = (actual: ControllerGrant) => actual.ownerId === grant.ownerId &&
      actual.controllerId === grant.controllerId && actual.epoch === grant.epoch;
    if (grant.controllerId !== this.controllerId || !same(this.currentGrant()))
      throw Error('Application owner or controller changed during admission');
    const snapshot = await this.recoverySnapshot();
    const live = this.state();
    const retained = this.inventory?.status;
    if (!same(this.currentGrant()) || !same(snapshot.status.controller) || snapshot.status.owner.id !== grant.ownerId ||
        !retained || !same(retained.controller) || retained.owner.id !== grant.ownerId ||
        snapshot.status.phase !== 'active' || live?.phase !== 'active' || live.connection.status !== 'connected')
      throw Error('Application owner or controller changed during admission');
    return snapshot;
  }

  /** A private-socket administrator explicitly replaces a dead or retiring controller. */
  async acquire(): Promise<ControllerGrant> {
    const snapshot = await this.rpc().snapshot(EXECUTION_INVENTORY);
    const prepared = await this.rpc().prepare({ ...EXECUTION_INVENTORY, grant: snapshot.status.controller, candidateId: this.controllerId });
    this.apply(prepared.snapshot);
    return this.accept(prepared.ticket, prepared.snapshot.inventoryDigest);
  }

  async prepare(candidateId: string): Promise<{ ticket: HandoffTicket; snapshot: ExecutionSnapshot }> {
    await this.flushSetup();
    return this.rpc().prepare({ ...EXECUTION_INVENTORY, grant: this.currentGrant(), candidateId });
  }

  async accept(ticket: HandoffTicket, inventoryDigest: string): Promise<ControllerGrant> {
    if (ticket.to.controllerId !== this.controllerId) throw new Error('Handoff ticket belongs to another backend');
    this.grant = await this.rpc().commit({ ticket, inventoryDigest });
    this.sequence = 0;
    if (!this.poll) {
      this.poll = setInterval(() => { void this.refresh(); }, 1000);
      this.poll.unref();
    }
    return { ...this.grant };
  }

  async abort(ticket: HandoffTicket): Promise<void> {
    await this.rpc().abort({ grant: this.currentGrant(), ticket });
  }

  async abortCandidate(candidateId: string): Promise<void> {
    const state = (await this.rpc().snapshot(EXECUTION_INVENTORY)).status;
    if (state.pending?.to.controllerId === candidateId && (state.phase === 'draining' || state.phase === 'prepared')) {
      await this.abort(state.pending);
    }
  }

  async shutdownOwner(): Promise<void> {
    await this.mutate('shutdownOwner', []);
  }

  /** Local administrator recovery, used only after the failed controller is confirmed dead. */
  async prepareReplacement(expectedOwnerId: string, candidateId: string): Promise<HandoffTicket> {
    let snapshot = await this.rpc().snapshot(EXECUTION_INVENTORY);
    if (snapshot.status.owner.id !== expectedOwnerId) throw new Error('Execution owner changed; recovery is refused');
    if (snapshot.status.phase === 'uncertain') {
      await this.rpc().reconcileCommit();
      snapshot = await this.rpc().snapshot(EXECUTION_INVENTORY);
    }
    if (snapshot.status.pending && ['draining', 'prepared'].includes(snapshot.status.phase)) {
      await this.rpc().abort({ grant: snapshot.status.controller, ticket: snapshot.status.pending });
      snapshot = await this.rpc().snapshot(EXECUTION_INVENTORY);
    }
    return (await this.rpc().prepare({ ...EXECUTION_INVENTORY, grant: snapshot.status.controller, candidateId })).ticket;
  }

  /** Reviewed recovery submits exactly the approved grant. Never repairs a
   * pending handoff or substitutes a newer grant observed after approval. */
  async prepareReviewedReplacement(expectedGrant: ControllerGrant, candidateId: string): Promise<{ ticket: HandoffTicket; snapshot: ExecutionSnapshot }> {
    return this.rpc().prepare({ ...EXECUTION_INVENTORY, grant: expectedGrant, candidateId });
  }

  /** Undo an uncommitted local recovery when its journal could not be persisted. */
  async cancelReplacement(ticket: HandoffTicket): Promise<void> {
    await this.rpc().abort({ grant: ticket.from, ticket });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    await Promise.all([this.connection.disconnect(), this.observations.disconnect(), this.logConnection.disconnect()]);
    this.remote = null;
  }

  state(): { owner: ExecutionSnapshot['status']['owner']; ownerVersion?: string; ownerBuild?: BuildStamp | null; ownerRuntime?: NonNullable<ExecutionSnapshot['runtime']>; ownerCapabilities: ExecutionCapabilities; phase: string; epoch: number; observedAgeMs: number;
    connection: { status: 'connected' | 'unavailable' | 'owner-changed'; observedAt: string | null; error: string | null } } | null {
    if (!this.inventory) return null;
    const age = performance.now() - this.observedAt;
    const error = this.observationError ?? (this.closed ? 'Execution client is closed'
      : age > 5000 ? 'No execution owner observation within 5 seconds' : null);
    return { owner: this.inventory.status.owner, ownerCapabilities: readExecutionCapabilities(this.inventory.capabilities), phase: this.inventory.status.phase,
      ...(this.inventory.ownerVersion !== undefined && { ownerVersion: this.inventory.ownerVersion }),
      ...(this.inventory.ownerBuild !== undefined && { ownerBuild: this.inventory.ownerBuild }),
      ...(this.inventory.runtime !== undefined && { ownerRuntime: this.inventory.runtime }),
      epoch: this.inventory.status.controller.epoch, observedAgeMs: age,
      connection: { status: this.ownerChanged ? 'owner-changed' : error ? 'unavailable' : 'connected',
        observedAt: this.lastObservedAt, error } };
  }

  private rpc(): ExecutionHostService {
    if (this.ownerChanged) throw new Error('Execution owner identity changed; automatic process adoption is refused');
    if (!this.remote || this.closed) throw new Error('Execution owner connection is closed; application state is unknown');
    return this.remote;
  }

  private currentGrant(): ControllerGrant {
    if (!this.grant) throw new Error('This backend has not acquired execution control');
    return this.grant;
  }

  private view(): ExecutionSnapshot {
    if (this.closed || this.ownerChanged || !this.inventory || performance.now() - this.observedAt > 5000) {
      throw new Error('Execution owner inventory is stale; applications may still be running. Restore the owner connection before controlling them.');
    }
    return this.inventory;
  }

  private refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    // Share only the inventory request. A stalled journal must not age out a live owner.
    this.observation ??= this.observe().finally(() => { this.observation = null; });
    return this.observation;
  }

  private async observe(): Promise<void> {
    try {
      if (this.ownerChanged) throw new Error('Execution owner identity changed; automatic process adoption is refused');
      const remote = await this.observations.service<ExecutionHostService>('OmnitronExecution');
      this.apply(await remote.snapshot({ ...EXECUTION_INVENTORY, afterEvent: this.eventCursor }));
      runtimeDiagnostics.resolve('execution.observation-unavailable');
      const persistence = this.inventory?.statePersistence;
      if (persistence?.error) runtimeDiagnostics.record({ id: 'execution.state-persistence', severity: 'error',
        title: 'Execution state is not durably saved', evidence: [persistence.error, `Failed writes: ${persistence.failedWrites}; pending: ${persistence.pending}`],
        remedy: 'Repair storage capacity or permissions. A subsequent successful full snapshot must be confirmed before clean shutdown or recovery.' });
      else if (persistence) runtimeDiagnostics.resolve('execution.state-persistence');
      const logSinks = this.inventory?.logSinks;
      const failedSinks = logSinks?.filter(sink => sink.error || sink.unconfirmedBytes || sink.droppedBytes) ?? [];
      if (failedSinks.length) runtimeDiagnostics.record({ id: 'execution.log-sinks', severity: 'error',
        title: 'Execution owner log output has unconfirmed delivery',
        evidence: failedSinks.map(sink => `${sink.name}: ${sink.unconfirmedBytes} unconfirmed bytes; ${sink.droppedBytes} dropped bytes`),
        remedy: 'Repair the owner output destination and inspect capture gaps. Successful later writes do not prove missing historical records were delivered.' });
      else if (logSinks) runtimeDiagnostics.resolve('execution.log-sinks');
      if (this.deliverEvents && this.grant && !this.closed) {
        const journal = this.inventory?.logs?.journal;
        if (journal) {
          this.logs?.setCaptureStatus('durable-owner', journal.pending, journal.error);
          this.logDelivery ??= this.deliverLogs(this.grant).catch(error => {
            if (!this.closed) runtimeDiagnostics.failure('logs.owner-delivery', 'Captured log delivery is delayed', error,
              'Inspect the owner journal and controller log database. Unacknowledged records remain on the owner.');
          }).finally(() => { this.logDelivery = null; });
        }
        this.eventAcknowledgment ??= this.acknowledgeEvents(remote, this.grant, this.eventCursor, !!journal).catch(error => {
          if (!this.closed) runtimeDiagnostics.failure('execution.acknowledgment-unavailable',
            'Execution observations are readable, but their acknowledgment failed', error,
            'Inspect the execution-owner log, controller grant and socket.');
        }).finally(() => { this.eventAcknowledgment = null; });
      }
    }
    catch (error) {
      if (!this.closed) {
        this.observationError = error instanceof Error ? error.message : String(error);
        runtimeDiagnostics.failure('execution.observation-unavailable', 'Execution owner observation is unavailable; application state is unknown', error,
          'Inspect the private execution-owner log, controller grant and socket. Do not restart applications merely because the backend lost its observation channel.');
      }
    }
  }

  private async deliverLogs(grant: ControllerGrant): Promise<void> {
    if (!this.logs) throw new Error('Durable log consumer is unavailable; owner journal retained');
    const remote = await this.logConnection.service<ExecutionHostService>('OmnitronExecution');
    const batch = await remote.readLogs();
    if (batch.length) {
      await this.logs.persistCaptured(batch.map(item => logEntryOf(item.value.app, item.value.record)));
      if (this.closed || this.ownerChanged) return;
      await remote.acknowledgeLogs({ grant, records: batch.map(({ id, digest }) => ({ id, digest })) });
    }
    runtimeDiagnostics.resolve('logs.owner-delivery');
    runtimeDiagnostics.resolve('logs.legacy-owner');
  }

  private async acknowledgeEvents(remote: ExecutionHostService, grant: ControllerGrant, cursor: number, durable: boolean): Promise<void> {
    if (!durable) {
      this.logs?.setCaptureStatus('legacy-owner');
      runtimeDiagnostics.record({ id: 'logs.legacy-owner', severity: 'warning', title: 'Execution owner uses legacy log delivery',
        evidence: ['The owner has no durable log journal; raw event delivery may truncate output and cannot prove capture time.'],
        remedy: 'Activate an owner with durable capture during an approved application maintenance window.' });
      if (!this.logs) throw new Error('Log collector is not ready; event acknowledgment withheld');
      await this.logs.confirmPending();
    }
    if (this.closed || this.ownerChanged) return;
    await remote.acknowledge({ grant, cursor });
    runtimeDiagnostics.resolve('execution.acknowledgment-unavailable');
  }

  private validateOwner(snapshot: ExecutionSnapshot): void {
    if (snapshot?.protocol !== 1 || !snapshot.status?.owner?.id || (this.inventory && snapshot.status.owner.id !== this.inventory.status.owner.id)) {
      if (this.inventory) this.ownerChanged = true;
      throw new Error('Execution owner identity or protocol changed; automatic process adoption is refused');
    }
  }

  private apply(snapshot: ExecutionSnapshot): void {
    this.validateOwner(snapshot);
    if (this.inventory && snapshot.revision < this.inventory.revision) return;
    this.inventory = snapshot;
    this.observedAt = performance.now();
    this.lastObservedAt = new Date().toISOString();
    this.observationError = null;
    if (!this.deliverEvents) return;
    if (snapshot.droppedEvents) runtimeDiagnostics.record({ id: 'execution.live-event-gap', severity: 'warning',
      title: 'Execution live-event backlog exceeded capacity', evidence: [`${snapshot.droppedEvents} live observations were evicted`],
      remedy: 'Inspect the execution-owner disk logs for the complete application log. Historical metrics in this interval may be incomplete.' });
    for (const event of snapshot.events) {
      if (event.sequence <= this.eventCursor) continue;
      if (event.kind === 'log') {
        const hex = createHash('sha256').update(`${snapshot.status.owner.id}:${event.sequence}`).digest('hex');
        const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
        const context: ProcessOutputContext = { id, processId: snapshot.status.owner.id, stream: 'stdout',
          sequence: event.sequence, capturedAt: new Date().toISOString(), timeBasis: 'observed' };
        for (const handler of this.logHandlers) handler(event.app, String(event.detail), context);
      } else if (event.kind === 'metric') {
        const metric = event.detail;
        if (this.metrics && metric && typeof metric === 'object' && EXECUTION_METRICS.includes(metric.method)) {
          const invoke = this.metrics[metric.method] as (...args: unknown[]) => void;
          invoke.apply(this.metrics, metric.args);
        }
      } else if (event.kind === 'crash') this.emitter.emit('app:crash', event.app, new Error(String(event.detail)));
      else if (event.kind === 'restart') this.emitter.emit('app:restart', event.app, event.detail);
      else this.emitter.emit('app:online', event.app);
      this.eventCursor = event.sequence;
    }
  }

  private async flushSetup(): Promise<void> {
    await this.setup;
    if (this.setupFailure) throw this.setupFailure;
  }

  private async mutate(method: ExecutionMutation, args: unknown[]): Promise<unknown> {
    await this.flushSetup();
    return this.submit(method, args);
  }

  private async submit(method: ExecutionMutation, args: unknown[]): Promise<unknown> {
    if (method === 'startInstalledStandby' || method === 'retireInstalledPredecessor')
      assertExecutionCapabilities(this.view().capabilities, STANDBY_OWNER_CAPABILITIES, 'Installed standby');
    if (method === 'suspendSourceWatch' || method === 'resumeSourceWatch') this.requireSourceWatchControl();
    if (method === 'restartAfterChange' && args[1] !== undefined && this.view().capabilities?.['sourceRefresh'] !== 1)
      throw new Error('Execution owner does not support confirmed source refresh; prepare an owner transition before refreshing the development SDK. Backend updates remain available.');
    if (method === 'reconcileStoppedStack' && this.view().capabilities?.['stoppedStackReconciliation'] !== 1)
      throw new Error('Execution owner does not support stopped stack reconciliation; prepare an owner upgrade with an application restart plan. Backend updates remain available.');
    if (method === 'stopExecution' || method === 'enableExecution') this.requireExecutionScopes();
    if (method === 'openInstalledStack' || method === 'resumeInstalledApp') this.requireInstalledStart();
    if (method === 'scaleApp' && this.view().capabilities?.['processPoolResize'] !== 1)
      throw new Error('Execution owner does not support declared process pool resizing; prepare an owner upgrade with an application restart plan. Backend updates remain available.');
    if (method === 'scaleApp') parsePoolScaleRequest({ name: args[0], instances: args[1], process: args[2] });
    // Sampling drains are not lifecycle changes and run every tick. All
    // other control mutations invalidate recovery before reaching the owner.
    return method === 'drainChildSamples' ? this.submitMutation(method, args)
      : recoveryState.run(`execution.${method}`, () => this.submitMutation(method, args));
  }

  private async submitMutation(method: ExecutionMutation, args: unknown[]): Promise<unknown> {
    const reply = await this.rpc().mutate({ ...EXECUTION_INVENTORY, grant: this.currentGrant(), sequence: ++this.sequence, method, args });
    this.apply(reply.snapshot);
    if (method === 'startInstalledStandby') {
      const entry = args[0], receipt = reply.value;
      if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string' ||
          !receipt || typeof receipt !== 'object' || !('appName' in receipt) || receipt.appName !== entry.name ||
          !('generation' in receipt) || typeof receipt.generation !== 'string' || !receipt.generation ||
          this.registeredApp(entry.name)?.info.generation !== receipt.generation)
        throw Error('Standby receipt does not match the observed generation');
      const handle = this.handle(entry.name);
      if (handle?.status !== 'online') throw Error('Standby application is no longer online');
      return handle;
    }
    if (method === 'retireInstalledPredecessor') {
      const receipt = reply.value;
      if (!receipt || typeof receipt !== 'object' || !('fingerprint' in receipt) ||
          typeof receipt.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.fingerprint) ||
          !('processes' in receipt) || typeof receipt.processes !== 'number' ||
          !Number.isSafeInteger(receipt.processes) || receipt.processes < 0)
        throw Error('Invalid standby retirement receipt');
      return { fingerprint: receipt.fingerprint, processes: receipt.processes };
    }
    if (['startApp', 'startKnownApp', 'restartApp', 'reloadApp', 'scaleApp'].includes(method)) {
      return reply.value ? this.handle((reply.value as { appName: string }).appName) : undefined;
    }
    return reply.value;
  }

  private requireInstalledStart(): void {
    if (this.view().capabilities?.['installedStackStart'] !== 1) {
      throw new Error('Execution owner does not support installed stack start; an owner upgrade is required');
    }
  }

  private requireExecutionScopes(): void {
    if (this.view().capabilities?.['executionScopes'] !== 1) {
      throw new Error('Execution owner does not support durable application scopes; an owner upgrade is required');
    }
  }

  private async read(method: ExecutionRead, args: unknown[]): Promise<unknown> {
    if (method === 'inspectRollbackFacts')
      assertExecutionCapabilities(this.view().capabilities, { rollbackFacts: 1 }, 'Rollback observation');
    if (method === 'inspectSourceWatch') this.requireSourceWatchControl();
    if (method === 'inspectExecution') this.requireExecutionScopes();
    if (method === 'inspectInstalledStack') {
      this.requireInstalledStart();
      return this.rpc().read({ method, args });
    }
    const answer = await withControlDeadline(this.rpc().read({ method, args }), 15_000, `Execution read ${method} timed out; application state is unknown`);
    if (method !== 'getHealth' || process.platform !== 'linux' ||
        this.inventory?.capabilities?.['readinessFailureSamples'] !== undefined) return answer;
    const health = answer as Awaited<ReturnType<OrchestratorService['getHealth']>>;
    return withControlDeadline(observeInstalledFailures(this, health), 5000, 'No independent readiness observation')
      .catch(() => answer);
  }

  private requireSourceWatchControl(): void {
    if (this.view().capabilities?.['sourceWatchSuspension'] !== 1)
      throw new Error('The execution owner does not support individual source watch suspension. A reviewed owner transition is required.');
  }

  private registeredApp(name: string) {
    const apps = this.view().apps;
    const exact = apps.find(app => app.info.name === name);
    if (exact || name.includes('/')) return exact;
    const canonical = registeredAppName(name, apps.map(app => app.info.name));
    return canonical === undefined ? undefined : apps.find(app => app.info.name === canonical);
  }

  private handle(name: string): AppExecutionView | undefined {
    const snapshot = this.registeredApp(name);
    if (!snapshot) return undefined;
    const canonical = snapshot.info.name;
    return {
      ...snapshot.info, entry: snapshot.entry, startedAt: snapshot.startedAt,
      instanceCount: snapshot.instanceCount, lastMetrics: snapshot.lastMetrics, lastExit: snapshot.lastExit,
      childMetrics: new Map(snapshot.childMetrics), topologyProcesses: snapshot.topology,
      bootstrapMetadata: snapshot.bootstrapMetadata ?? null,
      topologyPools: new Map(snapshot.pools.map(pool => [pool.name, { getWorkerIds: () => [...pool.workerIds] }])),
      supervisor: snapshot.children ? {
        getChildNames: () => snapshot.children!.map(child => child.name),
        getChildProcessId: child => snapshot.children!.find(item => item.name === child)?.processId,
        restartChild: async child => { await this.mutate('restartChild', [canonical, child]); },
        getChildProxy: async child => ({
          getExposedServices: () => this.read('getExposedServices', [canonical, child]),
          callExposedService: (service: string, method: string, args: unknown[]) => this.mutate('callService', [canonical, service, method, args]),
        }),
      } : null,
    };
  }

  private facade(): OrchestratorControl {
    const local: Record<string, unknown> = {
      getExecutionCapabilities: () => this.view().capabilities ?? {},
      getExecutionOwnerPid: () => this.view().status.owner.pid,
      getExecutionOwnerRuntime: async () => {
        const before = await this.controlledOwnerSnapshot();
        const { attestManagedOwnerRuntime } = await import('./managed-owner-build.js');
        const proof = await attestManagedOwnerRuntime(OMNITRON_HOME, before.status.owner);
        const after = await this.controlledOwnerSnapshot(before.status.controller);
        if (JSON.stringify(before.status.owner) !== JSON.stringify(after.status.owner) ||
            before.status.controller.epoch !== after.status.controller.epoch)
          throw Error('Execution owner changed during installed-origin admission');
        return residentApplicationRuntime(proof.packageRoot, proof.executable, proof.build.commit, proof.target,
          after.status.owner, after.status.controller.epoch, proof.lifetime);
      },
      refreshObservation: async () => { await withControlDeadline(this.recoverySnapshot(), 4000, 'Execution owner observation timed out'); },
      list: (filter?: { prefix?: string }) => this.view().apps.filter(app => !filter?.prefix || app.info.name.startsWith(filter.prefix)).map(app => app.info),
      getApp: (name: string) => this.registeredApp(name)?.info ?? null,
      getHandle: (name: string) => this.handle(name),
      resolveAppName: (name: string) => this.registeredApp(name)?.info.name,
      listHandleNames: (prefix?: string) => this.view().apps.map(app => app.info.name).filter(name => !prefix || name.startsWith(prefix)),
      getWorkerHandle: (id: string) => this.view().workers.find(worker => worker.info.id === id),
      getChildProcessInfo: (id: string) => this.view().workers.find(worker => worker.info.id === id)?.info,
      getAppStatus: (name: string) => this.registeredApp(name)?.info.status,
      getWatchedApps: () => this.view().watchedApps,
      getLogs: (name?: string, lines = 100) => {
        const inventory = this.view();
        const canonical = name === undefined ? undefined : this.registeredApp(name)?.info.name;
        if (name !== undefined && canonical === undefined) return [];
        if (inventory.appLogTails === 'on-demand') return this.read('getLogs', [canonical, lines]);
        // A legacy owner already returned its rings. Keep that synchronous
        // contract and never ask it for a read method it does not support.
        return inventory.apps.filter(app => canonical === undefined || app.info.name === canonical).map(app => {
          if (!Array.isArray(app.logs)) throw Error('The execution owner omitted the requested log tail for ' + app.info.name);
          return { app: app.info.name, lines: app.logs.slice(-lines) };
        });
      },
      hasDeclaredReadiness: (name: string) => this.registeredApp(name)?.declaredReadiness ?? false,
      onAppLog: (handler: (name: string, line: string, context?: ProcessOutputContext) => void) => { this.logHandlers.push(handler); },
      // The resident owner owns application listeners; backend handoff cannot replace them.
      setTopologyDirectory: () => {},
      setMetricsBridge: (bridge: Parameters<OrchestratorService['setMetricsBridge']>[0]) => {
        this.metrics = bridge;
        bridge.attachOrchestrator(this.orchestrator);
      },
    };
    for (const method of EXECUTION_READS) if (method !== 'getLogs') local[method] = (...args: unknown[]) => this.read(method, args);
    for (const method of EXECUTION_MUTATIONS) local[method] = (...args: unknown[]) => this.mutate(method, args);
    Object.defineProperty(local, 'devMode', {
      get: () => this.view().devMode,
      set: (value: boolean) => {
        this.setup = this.setup.then(async () => { await this.submit('setDevMode', [value]); })
          .catch((error: unknown) => { this.setupFailure = error; });
      },
    });
    // The compatibility seam is deliberately finite: no arbitrary remote
    // property access, native handles, or executable callback serialization.
    return new Proxy(local, {
      get: (target, property) => {
        if (Object.hasOwn(target, property)) return Reflect.get(target, property);
        const value: unknown = Reflect.get(this.emitter, property);
        return typeof value === 'function' ? value.bind(this.emitter) : value;
      },
    }) as unknown as OrchestratorControl;
  }
}
