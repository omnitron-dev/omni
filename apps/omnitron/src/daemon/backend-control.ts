import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Netron } from '@omnitron-dev/titan/netron';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { ADMIN_ROLES } from '../shared/roles.js';
import type { OmnitronDaemon } from './daemon.js';
import { backendSnapshot, backendConfigurationDigest, assertBackendHandoffAdmission,
  type BackendBootRecord, type BackendHandoffAdmission } from './backend-handoff-types.js';
import { isDeepStrictEqual } from 'node:util';
import { executionDirectory } from './execution-launcher.js';
import { ExecutionJournal, writePrivateRecord } from './execution-journal.js';
import { PidManager } from './pid-manager.js';
import { OWN_BUILD } from '../shared/build-stamp.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import { backendSchemaScope } from './backend-candidate.js';
import type { RuntimeRestartPrepareRequest, RuntimeRestartReleaseRequest } from '../shared/dto/runtime-update.js';
import type { OperationReceipt } from '../shared/dto/execution-operations.js';
import { expandPath } from '../shared/paths.js';

/** Kept separate from public ingress: it must answer while that ingress is drained. */
@Service({ name: 'OmnitronBackendControl' })
export class BackendControlService {
  private prepared: BackendBootRecord | null = null;
  private preparing = false;
  private retired = false;
  private retirement: Promise<void> | null = null;

  constructor(private readonly daemon: OmnitronDaemon, private readonly finish: () => void) {}

  @Public({ auth: { roles: ADMIN_ROLES } })
  async status() {
    return { pid: process.pid, runtime: this.daemon.backendRuntimeStatus(), retired: this.retired,
      runtimeRestartProtocol: 1,
      runtimeRestartAdmissionProtocol: 1,
      runtimeRollbackAdmissionProtocol: 1,
      applicationStopBackupWindowProtocol: 1,
      backupHandoffProtocol: 1,
      backendHandoffReviewProtocol: 1,
      daemonSocket: expandPath(this.daemon.daemonConfig.socketPath),
      instanceHome: OMNITRON_HOME, schemaScope: backendSchemaScope(this.daemon.daemonConfig),
      ticketId: this.prepared?.state.ticket.id ?? null, build: OWN_BUILD,
      entry: fileURLToPath(new URL('./daemon-entry.js', import.meta.url)) };
  }

  /** Private next-start review; unlike prepare(), this does not drain or freeze ownership. */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRestart(data: { stacks: Array<{ project: string; stack: string }> }) {
    this.assertRestartReview(data.stacks);
    return this.daemon.captureRuntimeRestart(data.stacks);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRestartReview(data: { stacks: Array<{ project: string; stack: string }> }) {
    this.assertRestartReview(data.stacks);
    return this.daemon.reviewRuntimeRestart(data.stacks);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async resumeRuntimeApplications(request: import('../project/deferred-runtime-apps.js').RuntimeApplicationResumeRequest) {
    this.assertRestartReview([]);
    return this.daemon.resumeRuntimeApplications(request);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRestartPrepare(data: RuntimeRestartPrepareRequest) {
    this.assertRestartReview(data.stacks);
    return this.daemon.prepareRuntimeRestart(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRestartRelease(data: RuntimeRestartReleaseRequest): Promise<void> {
    await this.daemon.releaseRuntimeRestart(data.planDigest);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRollbackHold(data: { digest: string; callerPid: number; attempt: string }): Promise<void> {
    this.assertRestartReview([]);
    await this.daemon.holdRuntimeRollback(data.digest, data.callerPid, data.attempt);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async runtimeRollbackRelease(data: { digest: string; attempt: string }): Promise<void> {
    this.daemon.releaseRuntimeRollback(data.digest, data.attempt);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async backupWindowAcquire(data: import('./runtime-backup-window.js').BackupWindowRequest): Promise<void> {
    this.assertRestartReview([]);
    await this.daemon.acquireBackupWindow(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async backupWindowWait(data: { id: string }) { return this.daemon.maintenanceBackupWindow().wait(data.id); }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async backupWindowRelease(data: { id: string }): Promise<void> { await this.daemon.maintenanceBackupWindow().release(data.id); }

  private assertRestartReview(stacks: unknown): void {
    if (this.preparing || this.prepared || this.retired || !Array.isArray(stacks) || stacks.length > 1000)
      throw Error('A stable local stack inventory is required for runtime restart review');
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async handoffReview() {
    this.assertRestartReview([]);
    return this.daemon.reviewBackendHandoff();
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async prepare(data: { candidateId: string; backups?: OperationReceipt[]; admission?: BackendHandoffAdmission }): Promise<{ file: string; ticketId: string }> {
    if (!/^[0-9a-f-]{36}$/i.test(data.candidateId)) throw new Error('A candidate UUID is required');
    if (data.backups !== undefined && (!Array.isArray(data.backups) || data.backups.length > 1000))
      throw Error('Invalid reviewed backup operations');
    if (data.admission) {
      assertBackendHandoffAdmission(data.admission);
      if (data.backups !== undefined || data.admission.backend.pid !== process.pid)
        throw Error('Reviewed admission targets another backend or duplicates backup authority');
    }
    if (this.preparing || this.prepared || this.retired) throw new Error('A backend transfer already exists');
    this.preparing = true;
    try {
      const admission = data.admission && structuredClone(data.admission);
      const state = await this.daemon.prepareBackendHandoff(data.candidateId, admission?.backups ?? data.backups, admission);
      try {
        this.prepared = backendSnapshot(state, this.daemon.daemonConfig, fileURLToPath(new URL('./daemon-entry.js', import.meta.url)));
        const file = path.join(executionDirectory(this.daemon.daemonConfig), `handoff-${state.ticket.id}.json`);
        if (admission) {
          if (!isDeepStrictEqual(state.ticket.from, admission.backend.controller) ||
              backendConfigurationDigest(this.prepared, admission.configuration.registryDigest) !== admission.configuration.sha256)
            throw Error('Frozen backend configuration differs from its reviewed admission');
          this.prepared.configuration = structuredClone(admission.configuration);
        }
        await writePrivateRecord(file, this.prepared);
        return { file, ticketId: state.ticket.id };
      }
      catch (error) { await this.daemon.abortBackendHandoff(state); this.prepared = null; throw error; }
    } finally { this.preparing = false; }
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async abort(data: { ticketId: string }): Promise<void> {
    this.match(data.ticketId);
    if (this.retirement) throw new Error('Retirement has begun; restore a fresh backend from the checkpoint');
    await this.daemon.abortBackendHandoff(this.prepared!.state);
    this.prepared = null;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async retire(data: { ticketId: string }): Promise<void> {
    this.match(data.ticketId);
    this.retirement ??= this.daemon.retireBackend().then(() => { this.retired = true; });
    await this.retirement;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async complete(data: { ticketId: string }): Promise<void> {
    this.match(data.ticketId);
    if (!this.retired) throw new Error('Backend has not retired');
    const record = this.prepared!;
    const durable = await new ExecutionJournal(path.join(executionDirectory(record.daemonConfig), 'controller.json')).read();
    const successor = new PidManager(record.daemonConfig.pidFile).getPid();
    if (!successor || successor === process.pid || durable?.owner.id !== record.state.ticket.ownerId ||
        durable.grant.epoch <= record.state.ticket.from.epoch) {
      throw new Error('A live successor and a newer durable controller grant are required before retirement can complete');
    }
    // The command waits for the replacement's own readiness before asking
    // the old controller to exit. Only this isolated owner-user channel can
    // call it; the public web/API listeners never expose this service.
    setTimeout(this.finish, 100);
  }

  private match(ticketId: string): void {
    if (!this.prepared || this.prepared.state.ticket.id !== ticketId) throw new Error('Unknown backend transfer');
  }
}

export async function startBackendControl(daemon: OmnitronDaemon, controllerId: string, logger: ILogger): Promise<{ socket: string; stop(): Promise<void> }> {
  const socket = path.join(executionDirectory(daemon.daemonConfig), `c-${controllerId}.sock`);
  if (Buffer.byteLength(socket) > 100) throw new Error('Execution directory is too long for a private control socket; configure a shorter executionHost.directory');
  const netron = new Netron(logger, { id: `backend-control-${controllerId}` });
  netron.registerTransport('unix', () => new UnixSocketTransport());
  netron.registerTransportServer('unix', { name: 'backend-control', options: { path: socket, mode: 0o600, force: false, requestTimeout: 120_000 } });
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: async () => { throw new Error('Backend replacement requires the private Unix socket'); },
    validateToken: async () => { throw new Error('Backend replacement does not accept bearer tokens'); },
    tokenCache: { enabled: false },
  }), new AuthorizationManager(logger));
  netron.setTransportAuthContext('unix', { userId: 'backend-local', roles: [...ADMIN_ROLES], permissions: [] });
  const service = new BackendControlService(daemon, () => { void netron.stop().finally(() => process.exit(0)); });
  await netron.peer.exposeService(service);
  await netron.start();
  return { socket, stop: () => netron.stop() };
}
