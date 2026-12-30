import type { BuildStamp } from '../build-stamp.js';
import type { TargetRuntime } from '../../release/target-runtime.js';
import type { DaemonStatusDto } from '../../config/types.js';

/** Counters all resident backends must report before transferring control. */
export const BACKEND_ACTIVITY_COUNTERS = ['terminalSessions', 'fileTransfers', 'pipelineRuns', 'releaseBuilds'] as const;

export interface BackendRuntimeStatus {
  mode: 'coupled' | 'resident';
  handoffSupported: boolean;
  reason?: string;
  owner?: { id: string; pid: number; startedAt: string };
  /** Package version reported by the running owner, independently of the backend. */
  ownerVersion?: string;
  /** The build loaded by the process running applications. Older owners omit it. */
  ownerBuild?: BuildStamp | null;
  /** Actual process supervising source applications; omitted when not observed. */
  ownerRuntime?: Pick<TargetRuntime, 'node' | 'abi' | 'platform' | 'arch'>;
  /** Absent on older backends; an empty map means the owner advertised none. */
  ownerCapabilities?: Readonly<Record<string, number>>;
  epoch?: number;
  phase?: string;
  observedAgeMs?: number;
  connection?: {
    status: 'connected' | 'unavailable' | 'owner-changed';
    observedAt: string | null;
    error: string | null;
  };
  recovery?: { status: 'pending' | 'ready' | 'unavailable'; at: string | null; reason: string | null; code?: 'execution-busy' };
  /** Control-plane recovery readiness is independent of a Console boot attempt.
   * An unconfirmed attempt never grants permission to repeat publication. */
  consoleStartup?: {
    state: 'pending' | 'ready' | 'unconfirmed';
    required: boolean;
    review?: { digest: string; direction: 'target' | 'previous' };
    reason: string | null;
  };
  supervision?: {
    type: 'independent'; guardianPid: number; ownerUnit: string; backendUnit: string;
    guardianVersion?: string;
    guardianBuild?: BuildStamp | null;
  };
  blockers: Record<typeof BACKEND_ACTIVITY_COUNTERS[number], number> & {
    kernelRollouts?: number; backupOperations?: number; releasePreparations?: number;
  };
}

/** An absent report differs from a process explicitly reporting an unstamped build. */
export function processVersion(pid: number, version: string | undefined, build: BuildStamp | null | undefined) {
  return {
    pid, version: version ?? null, commit: build?.commit ?? null, dirty: build?.dirty ?? null,
    ...(build === null && { unstamped: true }),
    ...(build && { builtAt: build.builtAt, timeBasis: build.timeBasis ?? 'build' }),
  };
}

/** Present exactly the roles observed in this node's response, including older protocols. */
export function runtimeRoleVersions(status: Pick<DaemonStatusDto, 'pid' | 'version' | 'build' | 'execution'>) {
  const execution = status.execution;
  return {
    backend: processVersion(status.pid, status.version, status.build),
    owner: execution?.owner ? processVersion(execution.owner.pid, execution.ownerVersion, execution.ownerBuild) : null,
    guardian: execution?.supervision ? processVersion(execution.supervision.guardianPid,
      execution.supervision.guardianVersion, execution.supervision.guardianBuild) : null,
  };
}

/** Binds admission to the resident observed by authenticated daemon status. */
export interface ApplicationOwnerObservation {
  owner: NonNullable<BackendRuntimeStatus['owner']>;
  epoch: number;
}

/** Readable even when application inventory cannot be observed. */
export interface IOmnitronBackendService {
  status(): Promise<BackendRuntimeStatus>;
}

