/** Scope on the process owner; a deployed allocation may have a different public stack name. */
export interface StackExecutionScope { project: string; stack: string }
/** A child scope never grants authority over the other applications of its stack. */
export interface ExecutionScope extends StackExecutionScope { application?: string }
export type InstalledStack = 'deployed' | 'deployed-b';
export function oppositeInstalledStack(stack: string): InstalledStack {
  if (stack === 'deployed') return 'deployed-b';
  if (stack === 'deployed-b') return 'deployed';
  throw Error('Invalid delegation scope');
}
export interface StackExecutionIntent {
  revision: number;
  phase: 'running' | 'stopping' | 'stopped' | 'starting';
  /** Persist before delegating any background work. Only a later, durable
   * whole-stack stop of the successor can release the old application set. */
  delegated?: { stack: InstalledStack; revision: number; fingerprint: string; requiredStop: string; pids: number[] };
  remaining?: string[];
  pendingApp?: string;
  operationId?: string;
  fingerprint?: string;
}
export interface InstalledAppBinding {
  entrySha256: string;
  releaseId: string;
  manifestSha256: string;
  consumer?: { releaseId: string; manifestSha256: string; app: string };
  artifactSha256: string;
  treeSha256: string;
}
export interface StackExecutionPlan extends StackExecutionScope {
  revision: number;
  /** Passive listeners may be observed while their durable intent remains stopped. */
  phase: StackExecutionIntent['phase'] | 'standby';
  apps: Array<{ name: string; generation: string; installed?: InstalledAppBinding }>;
}
export interface InstalledStackExecutionPlan extends StackExecutionPlan {
  apps: Array<{ name: string; generation: string; installed: InstalledAppBinding;
    /** Optional fresh observation of the consuming release, including a locally produced app. */
    selectedRelease?: { id: string; manifestSha256: string } }>;
}
export interface StackExecutionStop {
  operationId: string;
  plan: StackExecutionPlan;
}
export interface StackExecutionReceipt extends StackExecutionScope {
  operationId: string;
  revision: number;
  stopped: string[];
  observedAt: string;
}
export interface ExecutionPlan extends StackExecutionPlan, ExecutionScope {
  /** Bind a child operation to the reviewed parent intent, including deliberate stops. */
  parentRevision?: number;
}
export interface ExecutionStop { operationId: string; plan: ExecutionPlan }
export interface ExecutionReceipt extends StackExecutionReceipt, ExecutionScope {}
export function stackExecutionKey(scope: StackExecutionScope): string {
  if (!scope || ![scope.project, scope.stack].every(value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))) {
    throw new Error('A canonical project and stack identity is required');
  }
  return `${scope.project}/${scope.stack}`;
}
export function executionScopeKey(scope: ExecutionScope): string {
  const stack = stackExecutionKey(scope);
  if (scope.application === undefined) return stack;
  if (typeof scope.application !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(scope.application)) {
    throw new Error('A canonical application identity is required');
  }
  return `${stack}/${scope.application}`;
}
export function executionScopeOwns(scope: ExecutionScope, name: string): boolean {
  const key = executionScopeKey(scope);
  return scope.application === undefined ? name.startsWith(`${key}/`) : name === key;
}
export function validateStackExecutionIntent(value: StackExecutionIntent | null, scope: ExecutionScope): StackExecutionIntent {
  if (value === null) return { revision: 0, phase: 'running' };
  if (value.delegated !== undefined &&
      (scope.application !== undefined || value.delegated?.stack !== oppositeInstalledStack(scope.stack)))
    throw Error('Invalid delegation scope');
  if (!Number.isSafeInteger(value.revision) || value.revision < 0 ||
      (value.delegated !== undefined && (value.phase !== 'stopped' ||
        !Number.isSafeInteger(value.delegated.revision) || value.delegated.revision < 0 ||
        !Array.isArray(value.delegated.pids) || value.delegated.pids.length === 0 ||
        !value.delegated.pids.every(pid => Number.isSafeInteger(pid) && pid > 0) ||
        new Set(value.delegated.pids).size !== value.delegated.pids.length ||
        typeof value.delegated.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.delegated.fingerprint) ||
        typeof value.delegated.requiredStop !== 'string' || !/^[a-f0-9]{64}$/.test(value.delegated.requiredStop))) ||
      !['running', 'stopping', 'stopped', 'starting'].includes(value.phase) ||
      (value.phase === 'starting' && (!Array.isArray(value.remaining) || !value.remaining.length ||
        !value.remaining.every(name => typeof name === 'string') || new Set(value.remaining).size !== value.remaining.length ||
        (value.pendingApp !== undefined && !value.remaining.includes(value.pendingApp)))) ||
      (value.phase !== 'running' && (typeof value.operationId !== 'string' || typeof value.fingerprint !== 'string'))) {
    throw new Error('Corrupt stack execution intent; automatic mutation is refused');
  }
  return value;
}
