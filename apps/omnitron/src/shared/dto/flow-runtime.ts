import type { FlowDefinition, FlowEffect, FlowEvent, FlowNodeDescriptor, FlowPreview, FlowState } from './flows.js';
import type { StudioProposalRef } from './studio.js';

/** Placement on the owning controller. The RPC principal supplies the operator or administrator role. */
export interface FlowWorkspace {
  project: string | null;
  stack?: string;
}
export interface FlowRef {
  workspace: FlowWorkspace;
  id: string;
}
export interface FlowSubmissionReceipt extends FlowRef {
  revision: string;
}
export interface FlowListCursor {
  updatedAt: number;
  id: string;
}
export interface FlowSummary extends FlowRef {
  name: string;
  active: boolean;
  updatedAt: number;
}
export interface FlowList {
  workspace: FlowWorkspace;
  limit?: number;
  before?: FlowListCursor;
}
export interface FlowPage {
  items: FlowSummary[];
  next: FlowListCursor | null;
}
export interface FlowActivation {
  id: string;
  revision: string;
  definition: FlowDefinition;
  actor: string;
  startedAt: number;
}
export interface SavedFlow extends FlowRef {
  revision: string;
  definition: FlowDefinition;
  submission?: { actor: string; revision: string };
  active: FlowActivation | null;
  updatedAt: number;
  sources: { nodeId: string; dueAt: number; error: string | null }[];
}
export interface FlowDelivery {
  id: string;
  nodeId: string;
  kind: FlowEffect['kind'];
  title: string;
  status: 'delivered' | 'pending' | 'needs-review' | 'unconfirmed';
  result: string | null;
  error: string | null;
}
export interface FlowReceipt {
  event: FlowEvent;
  activation: string;
  revision: string;
  at: number;
  visited: string[];
  traversed: FlowDefinition['edges'];
  state: FlowState;
  deliveries: FlowDelivery[];
}
export interface FlowNotificationPage {
  cursor: number;
  items: { sequence: number; id: string; flowId: string; title: string; at: number; inboxRead?: boolean }[];
}
export interface FlowSave extends FlowRef {
  definition: FlowDefinition;
  expectedRevision: string | null;
}
export interface FlowChange extends FlowRef {
  revision: string;
  activation: string | null;
}
export interface IOmnitronFlowsService {
  catalog(): Promise<{ nodes: FlowNodeDescriptor[]; diagnostics: readonly string[] }>;
  preview(data: { definition: FlowDefinition; event: FlowEvent; state?: FlowState }): Promise<FlowPreview>;
  submitProposal(data: StudioProposalRef): Promise<FlowSubmissionReceipt>;
  list(data: FlowList): Promise<FlowPage>;
  get(data: FlowRef): Promise<SavedFlow>;
  save(data: FlowSave): Promise<SavedFlow>;
  activate(data: FlowChange): Promise<SavedFlow>;
  deactivate(data: FlowChange): Promise<SavedFlow>;
  submit(data: FlowRef & { activation: string; event: FlowEvent }): Promise<FlowReceipt>;
  history(data: FlowRef & { limit?: number }): Promise<FlowReceipt[]>;
  notifications(data: { workspace: FlowWorkspace; after?: number; limit?: number; inboxFor?: string }): Promise<FlowNotificationPage>;
  markNotificationsRead(data: { workspace: FlowWorkspace; inboxFor: string; ids: string[] }): Promise<{ ids: string[] }>;
  retryDelivery(data: FlowRef & { activation: string; delivery: string }): Promise<FlowDelivery>;
}
