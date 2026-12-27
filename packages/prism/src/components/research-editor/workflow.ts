import { ReviewChannel, check, time, positive, text, operationId } from './review-channel.js';
import { verifiedSize } from './revisions.js';
import type { ResearchCollaborationState } from './collaboration.js';

export const workflowActions = ['submit', 'approve', 'requestChanges', 'withdraw', 'publish'] as const;
export type ResearchWorkflowAction = (typeof workflowActions)[number];
export type ResearchWorkflowStatus = 'draft' | 'submitted' | 'changesRequested' | 'approved' | 'published';
export type ResearchCapabilities = Readonly<
  Record<'edit' | 'comment' | 'suggest' | 'decide' | ResearchWorkflowAction, boolean>
>;
export interface ResearchWorkflowState {
  readonly docId: string;
  readonly headRevision: number;
  readonly headHash: string;
  readonly version: number;
  readonly status: ResearchWorkflowStatus;
  readonly submittedBy: string | null;
  readonly reviewedBy: string | null;
  readonly publishedRevision: number | null;
  readonly capabilities: ResearchCapabilities;
}
export interface ResearchWorkflowEvent {
  readonly version: number;
  readonly action: ResearchWorkflowAction;
  readonly revision: number;
  readonly hash: string;
  readonly author: string;
  readonly createdAt: number;
  readonly note: string | null;
}
export interface ResearchWorkflowHistory {
  readonly docId: string;
  readonly events: readonly ResearchWorkflowEvent[];
  readonly more: boolean;
}
export interface ResearchPublication {
  readonly docId: string;
  readonly revision: number;
  readonly hash: string;
  readonly content: string;
  readonly publishedAt: number;
}
export interface ResearchWorkflowCommand {
  readonly version: number;
  readonly baseRevision: number;
  readonly baseHash: string;
  readonly operationId: string;
  readonly action: ResearchWorkflowAction;
  readonly note?: string;
}
export type ResearchWorkflowReceipt =
  | { success: true; version: number; status: ResearchWorkflowStatus }
  | { success: false; conflict: true; publicationBlocked?: true };
export interface ResearchWorkflowTransport {
  getLiveWorkflow(input: { docId: string }): Promise<ResearchWorkflowState | null>;
  writeLiveWorkflow(input: ResearchWorkflowCommand & { docId: string }): Promise<ResearchWorkflowReceipt>;
  listLiveWorkflow(input: { docId: string; beforeVersion?: number; limit?: number }): Promise<ResearchWorkflowHistory>;
  getPublishedDocument(docId: string): Promise<ResearchPublication | null>;
}
const transitions: Record<ResearchWorkflowAction, ResearchWorkflowStatus> = {
  submit: 'submitted',
  withdraw: 'draft',
  approve: 'approved',
  requestChanges: 'changesRequested',
  publish: 'published',
};
const validNumber = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validHash = (hash: string) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
export const validNote = (value: string) => text(value, 2000);
export function may(state: ResearchCollaborationState, capability: keyof ResearchCapabilities) {
  if (state.workflowError) return false;
  const flow = state.workflow;
  return (
    flow === null ||
    flow === undefined ||
    (flow.headRevision === state.revision && flow.headHash === state.hash && flow.capabilities[capability])
  );
}

export class ResearchWorkflow extends ReviewChannel<ResearchWorkflowTransport> {
  /** Null explicitly means that the host has not enabled editorial workflow. */
  async load(): Promise<ResearchWorkflowState | null> {
    const item = await this.request(() => this.rpc.getLiveWorkflow({ docId: this.session.docId }));
    if (item === null) return null;
    check(
      item &&
        item.docId === this.session.docId &&
        validNumber(item.headRevision) &&
        validHash(item.headHash) &&
        validNumber(item.version) &&
        Object.values(transitions).includes(item.status) &&
        (item.submittedBy === null || text(item.submittedBy, 256)) &&
        (item.reviewedBy === null || text(item.reviewedBy, 256)) &&
        (item.publishedRevision === null ||
          (validNumber(item.publishedRevision) && item.publishedRevision <= item.headRevision))
    );
    const rights = item.capabilities;
    check(
      rights &&
        [...workflowActions, 'edit', 'suggest', 'decide', 'comment'].every(
          (key) => typeof rights[key as keyof ResearchCapabilities] === 'boolean'
        )
    );
    check(
      (!rights.publish || item.status === 'approved') &&
        (!(rights.approve || rights.requestChanges) || item.status === 'submitted') &&
        (!['approved', 'submitted'].includes(item.status) || !rights.edit) &&
        (item.status !== 'published' || item.publishedRevision === item.headRevision)
    );
    return Object.freeze({ ...item, capabilities: Object.freeze({ ...rights }) });
  }
  async history(beforeVersion?: number, limit = 20) {
    const state = this.session.getSnapshot();
    const flow = state.workflow;
    check(
      flow &&
        !state.workflowError &&
        positive(limit) &&
        limit <= 50 &&
        (beforeVersion === undefined || positive(beforeVersion))
    );
    const page = await this.request(() =>
      this.rpc.listLiveWorkflow({
        docId: this.session.docId,
        limit,
        ...(beforeVersion !== undefined && { beforeVersion }),
      })
    );
    check(
      this.session.getSnapshot().workflow?.version === flow.version &&
        page &&
        page.docId === this.session.docId &&
        typeof page.more === 'boolean' &&
        Array.isArray(page.events) &&
        page.events.length <= limit &&
        (!page.more || page.events.length > 0)
    );
    let cursor = beforeVersion ?? Infinity;
    for (const item of page.events) {
      check(
        item &&
          positive(item.version) &&
          item.version < cursor &&
          item.version <= flow.version &&
          workflowActions.includes(item.action) &&
          validNumber(item.revision) &&
          item.revision <= flow.headRevision &&
          validHash(item.hash) &&
          text(item.author, 256) &&
          time(item.createdAt) &&
          (item.note === null || validNote(item.note))
      );
      cursor = item.version;
    }
    return page;
  }
  /** Construct once when the reviewer checks the version. Retry this object unchanged after a lost response. */
  command(flow: ResearchWorkflowState, action: ResearchWorkflowAction, note?: string): ResearchWorkflowCommand {
    const state = this.session.getSnapshot();
    check(
      state.workflow?.version === flow.version &&
        state.workflow.headHash === flow.headHash &&
        state.workflow.headRevision === flow.headRevision &&
        flow.docId === this.session.docId &&
        state.status === 'ready' &&
        (!state.pending || action === 'withdraw') &&
        may(state, action)
    );
    const message = note?.trim();
    check((!message && action !== 'requestChanges') || validNote(message ?? ''));
    return {
      version: flow.version,
      baseRevision: flow.headRevision,
      baseHash: flow.headHash,
      action,
      operationId: crypto.randomUUID(),
      ...(message && { note: message }),
    };
  }
  async write(command: ResearchWorkflowCommand) {
    const state = this.session.getSnapshot();
    check(
      state.workflow &&
        state.status === 'ready' &&
        state.connection !== 'connecting' &&
        state.connection !== 'disconnected' &&
        operationId(command.operationId) &&
        workflowActions.includes(command.action) &&
        validNumber(command.version) &&
        validNumber(command.baseRevision) &&
        validHash(command.baseHash) &&
        (command.note === undefined ? command.action !== 'requestChanges' : validNote(command.note))
    );
    const result = await this.request(() => this.rpc.writeLiveWorkflow({ ...command, docId: this.session.docId }));
    check(
      result &&
        (result.success === true
          ? result.version === command.version + 1 && result.status === transitions[command.action]
          : result.success === false &&
            result.conflict === true &&
            (result.publicationBlocked === undefined ||
              (command.action === 'publish' && result.publicationBlocked === true)))
    );
    await this.session.refreshWorkflow();
    const { status } = this.session.getSnapshot();
    check(status !== 'denied' && status !== 'missing');
    return result;
  }
  async published() {
    const current = this.session.getSnapshot().workflow;
    check(current);
    const item = await this.request(() => this.rpc.getPublishedDocument(this.session.docId));
    if (item === null) return null;
    check(
      item &&
        item.docId === this.session.docId &&
        validNumber(item.revision) &&
        current.publishedRevision === item.revision &&
        time(item.publishedAt) &&
        typeof item.content === 'string' &&
        validHash(item.hash)
    );
    check((await verifiedSize(item)) !== undefined);
    check(this.session.getSnapshot().workflow?.publishedRevision === item.revision);
    return item;
  }
}
