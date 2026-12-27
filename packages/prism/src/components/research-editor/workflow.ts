import { ReviewChannel, check, time, positive, text, operationId } from './review-channel.js';
import { verifiedSize } from './revisions.js';
import type { ResearchCollaborationState } from './collaboration.js';

export const workflowActions = ['submit', 'approve', 'requestChanges', 'reassign', 'withdraw', 'publish'] as const;
export type ResearchWorkflowAction = (typeof workflowActions)[number];
export type ResearchWorkflowStatus = 'draft' | 'submitted' | 'changesRequested' | 'approved' | 'published';
export type ResearchCapabilities = Readonly<
  Record<'edit' | 'comment' | 'suggest' | 'decide' | Exclude<ResearchWorkflowAction, 'reassign'>, boolean> & {
    reassign?: boolean;
  }
>;
export interface ResearchReviewStage {
  readonly id: string;
  readonly label: string;
  readonly reviewerId: string | null;
  readonly status: 'pending' | 'current' | 'approved' | 'changesRequested';
  readonly version: number | null;
}
export type ResearchReviewerAssignment =
  { readonly reviewerIds: readonly string[] } | { readonly stageId: string; readonly reviewerId: string };
export interface ResearchReviewers {
  readonly docId: string;
  readonly reviewPolicy?: string;
  readonly stageId: string;
  readonly version: number;
  readonly headHash: string;
  readonly headRevision: number;
  readonly targets: readonly { userId: string }[];
}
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
  readonly reviewPolicy?: string;
  readonly stages?: readonly ResearchReviewStage[];
}
export interface ResearchWorkflowEvent {
  readonly version: number;
  readonly action: ResearchWorkflowAction;
  readonly revision: number;
  readonly hash: string;
  readonly author: string;
  readonly createdAt: number;
  readonly note: string | null;
  readonly stages?: readonly ResearchReviewStage[];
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
  readonly reviewPolicy?: string;
  readonly reviewerIds?: readonly string[];
  readonly stageId?: string;
  readonly reviewerId?: string;
  readonly action: ResearchWorkflowAction;
  readonly note?: string;
}
export type ResearchWorkflowReceipt =
  | { success: true; version: number; status: ResearchWorkflowStatus }
  | { success: false; conflict: true; publicationBlocked?: true };
export interface ResearchWorkflowTransport {
  listLiveReviewers?(input: {
    docId: string;
    stageId: string;
    query?: string;
    limit?: number;
  }): Promise<ResearchReviewers>;
  getLiveWorkflow(input: { docId: string }): Promise<ResearchWorkflowState | null>;
  writeLiveWorkflow(input: ResearchWorkflowCommand & { docId: string }): Promise<ResearchWorkflowReceipt>;
  listLiveWorkflow(input: { docId: string; beforeVersion?: number; limit?: number }): Promise<ResearchWorkflowHistory>;
  getPublishedDocument(docId: string): Promise<ResearchPublication | null>;
}
const transitions: Record<ResearchWorkflowAction, ResearchWorkflowStatus> = {
  submit: 'submitted',
  reassign: 'submitted',
  withdraw: 'draft',
  approve: 'approved',
  requestChanges: 'changesRequested',
  publish: 'published',
};
const validNumber = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
export const validNote = (value: string) => text(value, 2000);
export function may(state: ResearchCollaborationState, capability: keyof ResearchCapabilities) {
  if (state.workflowError) return false;
  const flow = state.workflow;
  return (
    flow === null ||
    flow === undefined ||
    (flow.headRevision === state.revision && flow.headHash === state.hash && flow.capabilities[capability] === true)
  );
}

const clean = (value: string) => value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const identity = (value: string) => text(value, 256) && clean(value);
function stagesOf(stages: readonly ResearchReviewStage[], version: number) {
  check(Array.isArray(stages) && stages.length > 0 && stages.length <= 8);
  const ids = new Set<string>(),
    reviewers = new Set<string>();
  let decision = 0;
  let open = false;
  const rows: ResearchReviewStage[] = [];
  for (const stage of stages) {
    check(stage && operationId(stage.id) && !ids.has(stage.id) && text(stage.label, 128) && clean(stage.label));
    ids.add(stage.id);
    if (stage.reviewerId !== null) {
      check(identity(stage.reviewerId) && !reviewers.has(stage.reviewerId));
      reviewers.add(stage.reviewerId);
    }
    if (stage.status === 'approved' || stage.status === 'changesRequested') {
      check(
        !open &&
          stage.reviewerId !== null &&
          positive(stage.version) &&
          stage.version > decision &&
          stage.version <= version
      );
      decision = stage.version;
      open = stage.status === 'changesRequested';
    } else {
      check(
        stage.version === null &&
          (stage.status === 'pending' || (stage.status === 'current' && !open && stage.reviewerId !== null))
      );
      open = true;
    }
    rows.push(Object.freeze({ ...stage }));
  }
  return Object.freeze(rows);
}

function validateAssignments(
  input: Pick<ResearchWorkflowCommand, 'reviewerIds' | 'reviewPolicy' | 'stageId' | 'reviewerId' | 'action'>
) {
  const { action, reviewerIds, stageId, reviewerId } = input;
  check(reviewerIds === undefined ? input.reviewPolicy === undefined : validHash(input.reviewPolicy));
  if (action === 'reassign') {
    check(reviewerIds === undefined && stageId && operationId(stageId) && reviewerId && identity(reviewerId));
  } else {
    check(stageId === undefined && reviewerId === undefined);
    if (reviewerIds !== undefined) {
      check(
        action === 'submit' &&
          Array.isArray(reviewerIds) &&
          reviewerIds.length >= 1 &&
          reviewerIds.length <= 8 &&
          new Set(reviewerIds).size === reviewerIds.length &&
          [...reviewerIds].every(identity)
      );
    }
  }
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
        (item.reviewPolicy === undefined || validHash(item.reviewPolicy)) &&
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
          (key) =>
            (key === 'reassign' && rights.reassign === undefined) ||
            typeof rights[key as keyof ResearchCapabilities] === 'boolean'
        )
    );
    check(
      (!rights.publish || item.status === 'approved') &&
        (!rights.reassign || (item.status === 'submitted' && item.stages !== undefined)) &&
        (!(rights.approve || rights.requestChanges) || item.status === 'submitted') &&
        (!['approved', 'submitted'].includes(item.status) || !rights.edit) &&
        (item.status !== 'published' || item.publishedRevision === item.headRevision)
    );
    const stages = item.stages === undefined ? undefined : stagesOf(item.stages, item.version);
    if (stages) {
      if (item.status === 'submitted')
        check(stages.some((stage) => stage.status === 'current') && stages.every((stage) => stage.reviewerId !== null));
      if (item.status === 'approved' || item.status === 'published')
        check(stages.every((stage) => stage.status === 'approved'));
      if (rights.submit || rights.reassign) check(this.rpc.listLiveReviewers && item.reviewPolicy);
    }
    return Object.freeze({ ...item, ...(stages && { stages }), capabilities: Object.freeze({ ...rights }) });
  }
  async reviewers(stageId: string, query = '', limit = 20) {
    const state = this.current();
    const flow = state.workflow;
    const lookup = this.rpc.listLiveReviewers;
    check(
      lookup &&
        flow &&
        operationId(stageId) &&
        typeof query === 'string' &&
        query.length <= 256 &&
        !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(query) &&
        positive(limit) &&
        limit <= 50
    );
    const stage = flow.stages?.find((item) => item.id === stageId);
    check(stage && (may(state, 'submit') || (may(state, 'reassign') && stage.status !== 'approved')));
    let page: ResearchReviewers;
    try {
      page = await this.request(() =>
        lookup.call(this.rpc, { docId: this.session.docId, stageId, query: query.trim(), limit })
      );
    } catch (error) {
      // The stage may have been removed while the directory was open.
      if (error && typeof error === 'object' && 'code' in error && error.code === 404)
        await this.session.refreshWorkflow();
      throw error;
    }
    const current = this.current();
    if (current.workflow === flow && page?.docId === flow.docId && page.reviewPolicy !== flow.reviewPolicy)
      await this.session.refreshWorkflow();
    check(
      current.workflow === flow &&
        !current.workflowError &&
        page &&
        page.docId === this.session.docId &&
        page.reviewPolicy === flow.reviewPolicy &&
        page.stageId === stageId &&
        page.version === flow.version &&
        page.headRevision === flow.headRevision &&
        page.headHash === flow.headHash &&
        Array.isArray(page.targets) &&
        page.targets.length <= limit
    );
    const seen = new Set<string>();
    for (const candidate of page.targets) {
      check(candidate && identity(candidate.userId) && !seen.has(candidate.userId));
      seen.add(candidate.userId);
    }
    return [...seen];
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
      if (item.stages !== undefined) stagesOf(item.stages, item.version);
      cursor = item.version;
    }
    return page;
  }
  /** Construct once when the reviewer checks the version. Retry this object unchanged after a lost response. */
  command(
    flow: ResearchWorkflowState,
    action: ResearchWorkflowAction,
    note?: string,
    assignment?: ResearchReviewerAssignment
  ): ResearchWorkflowCommand {
    const state = this.session.getSnapshot();
    check(
      state.workflow?.version === flow.version &&
        state.workflow.reviewPolicy === flow.reviewPolicy &&
        state.workflow.headHash === flow.headHash &&
        state.workflow.headRevision === flow.headRevision &&
        flow.docId === this.session.docId &&
        state.status === 'ready' &&
        (!state.pending || action === 'withdraw') &&
        may(state, action)
    );
    const message = note?.trim();
    check((!message && action !== 'requestChanges') || validNote(message ?? ''));
    const stages = state.workflow.stages;
    if (action === 'submit' && stages) {
      check(assignment && 'reviewerIds' in assignment && assignment.reviewerIds.length === stages.length);
    } else if (action === 'reassign') {
      check(
        stages &&
          assignment &&
          'stageId' in assignment &&
          stages.some((s) => s.id === assignment.stageId && s.status !== 'approved') &&
          !stages.some((s) => s.reviewerId === assignment.reviewerId)
      );
    } else check(!assignment);
    const command = {
      version: flow.version,
      baseRevision: flow.headRevision,
      baseHash: flow.headHash,
      action,
      operationId: crypto.randomUUID(),
      ...(message && { note: message }),
      ...(assignment &&
        ('reviewerIds' in assignment
          ? { reviewerIds: Object.freeze([...assignment.reviewerIds]), reviewPolicy: flow.reviewPolicy! }
          : { stageId: assignment.stageId, reviewerId: assignment.reviewerId })),
    };
    validateAssignments(command);
    return Object.freeze(command);
  }
  async write(command: ResearchWorkflowCommand) {
    validateAssignments(command);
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
    // During a retry the original round may already have advanced or ended.
    // Only infer a handoff from the exact version that authorized this action.
    const sameRound = state.workflow.version === command.version;
    const next =
      command.action === 'approve' && state.workflow.stages?.some((stage) => stage.status === 'pending')
        ? 'submitted'
        : transitions[command.action];
    const result = await this.request(() => this.rpc.writeLiveWorkflow({ ...command, docId: this.session.docId }));
    check(
      result &&
        (result.success === true
          ? result.version === command.version + 1 &&
            (sameRound || command.action !== 'approve'
              ? result.status === next
              : result.status === 'submitted' || result.status === 'approved')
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
