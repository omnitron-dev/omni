import type { StackExecutionPlan } from '../shared/dto/stack-execution.js';

// Data only. These declarations are also resolved by the browser's configuration reader.
export interface HandoffSource { release: string; manifestSha256: string; prepared: string }

export interface StandbyTask {
  label: string;
  order: 'service' | 'scheduler';
}

export interface StandbyProcess {
  name: string;
  module: string;
  instances: number;
  provides: string[];
  sideEffects: 'none' | 'deferred';
  tasks: StandbyTask[];
}

export interface RequestOnlySpec {
  portOffset: number;
  processes: Omit<StandbyProcess, 'sideEffects'>[];
}

/** Reviewed by the receiver together with both manifests and the standby topology. */
export interface GatewaySocketBinding {
  container: string;
  volume: string;
  offset: number;
  ports: Record<string, number>;
}

/** One socket in the incumbent's attested process table. Only the first
 * adoption can observe an existing IPv4 wildcard. Future listeners must
 * use the private loopback address. */
export interface InitialListenerBinding {
  app: string;
  process: string;
  pid: number;
  transport: 'http' | 'websocket';
  host: '127.0.0.1' | '0.0.0.0';
  port: number;
}

export type Slot = 'a' | 'b';
interface Installation {
  artifactSha256: string;
  processes: StandbyProcess[];
  operations: Readonly<Record<string, readonly string[]>>;
  name: string;
  directory: string;
  file: string;
  requestOnly?: {
    directory: string;
    file: string;
    adapterSha256: string;
    profile: RequestOnlySpec;
  };
}

export interface SlotReview {
  identity: HandoffSource;
  build: string;
  tree: string;
  apps: readonly Installation[];
}

/** Local to the generated application allocation. The source and destination
 * are independent installations, never an override of the selected executable.
 * No environment, credentials or launch arguments in either review. */
export interface ManagedHandoff {
  protocol: 1;
  nodeId: string;
  owner: string;
  inventory: string;
  sockets: GatewaySocketBinding;
  slots: Record<Slot, SlotReview>;
  /** One locally admitted first entry only. No remote launch parameters. */
  initial?: {
    operationId: string;
    expiresAt: number;
    route: string;
    source: StackExecutionPlan;
    listeners?: readonly InitialListenerBinding[];
    rollback?: import('./managed-rollback-compatibility.js').ManagedRollbackCompatibility;
  };
}
