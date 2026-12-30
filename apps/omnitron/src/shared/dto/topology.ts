import type { IStackInfo, ProjectDependency, ProjectTopology } from './project.js';

/** Portable desired placement. Application definitions, credentials and service bindings remain in project config. */
export interface TopologySpec {
  version: 1;
  type: 'local' | 'remote' | 'cluster';
  apps: string[];
  nodes: Array<{
    nodeId?: string;
    host: string;
    port: number;
    role: 'app' | 'database' | 'cache' | 'gateway' | 'worker' | 'master';
    label?: string;
    apps: string[];
  }>;
}
export interface TopologyScope {
  project: string;
  stack: string;
}
/** Peak demand and simultaneous, measured per-machine limits. */
export interface StackCapacity {
  apps: string[];
  peakConnections: number;
  peakRequestsPerSecond: number;
  connectionsPerNode: number;
  requestsPerSecondPerNode: number;
  headroomPercent: number;
  reserveNodes: number;
  /** Optional nominal homogeneous application-host price in major currency units. */
  monthlyCostPerHost?: { amount: number; currency: string };
}

export interface CapacityReport {
  apps: string[];
  /** Minimum serving machines, including the declared headroom. */
  serving: number;
  /** Minimum placement including the failure reserve. */
  required: number;
  byConnections: number;
  byRequests: number;
  /** Minimum pool cost. Excludes data services, network, tax and provisioning. */
  monthlyCost?: { minimum: number; currency: string };
  planned: number;
  configured: number;
  ready: number;
  /** Only existing app nodes explicitly included in the operator's draft. */
  suggested?: TopologySpec;
  remaining: number;
}
export interface TopologyDraft {
  revision: number;
  baseRevision: string;
  spec: TopologySpec;
  updatedAt: string;
}
export interface TopologyChange {
  action: 'add' | 'remove' | 'update';
  resource: 'application' | 'node';
  name: string;
  node: string;
  fields?: Array<{ field: 'role' | 'label' | 'nodeId'; before: string | null; after: string | null }>;
}
export interface TopologyIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}
export interface TopologyPlan extends TopologyScope {
  id: string;
  baseRevision: string;
  draftRevision: number;
  createdAt: string;
  expiresAt: string;
  spec: TopologySpec;
  changes: TopologyChange[];
  issues: TopologyIssue[];
  /** Persisting a target does not admit it for deployment, auto-resume or restart. */
  effect: 'configuration';
  status: 'planned' | 'applied';
  appliedAt?: string;
}
export interface TopologyWorkspace extends TopologyScope {
  capacity?: CapacityReport;
  coverage?: ProjectTopology['coverage'];
  revision: string;
  /** Executable project configuration, independent of accepted target intent. */
  configured: TopologySpec;
  desired: TopologySpec;
  draft: TopologyDraft | null;
  plans: TopologyPlan[];
  applications: Array<{ name: string; runtime: 'process'; dependsOn: string[] }>;
  services: Array<{
    name: string;
    runtime: 'docker' | 'host' | 'external' | 'configured';
    stateful: boolean | 'unknown';
  }>;
  availableNodes: Array<{ id: string; name: string; host: string; port: number; draining?: boolean }>;
  observed: IStackInfo;
  dependencies: ProjectDependency[];
  warnings: string[];
}

export interface TopologyInventory {
  generatedAt: string;
  deployments: Array<{ project: string; stack: IStackInfo }>;
  errors: Array<{ project: string; stack?: string; reason: string }>;
}
