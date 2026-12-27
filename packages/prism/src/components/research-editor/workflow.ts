import { ReviewChannel, check, time, positive, text, operationId } from './review-channel.js';
import {
  type ResearchReviewStage,
  type ResearchReviewTemplate,
  approvals,
  threshold,
  slotsOf,
  sameDecision,
  validHash,
  identity,
  stageLabel,
  stagesOf,
  templatesOf,
  templateOf,
} from './review-route.js';
export type { ResearchReviewStage, ResearchReviewSlot, ResearchReviewTemplate } from './review-route.js';
import { verifiedSize } from './revisions.js';
import { validateReport, type ResearchReviewAnalytics } from './review-analytics.js';
import {
  validateOverview,
  overviewRequest,
  type ResearchReviewOverview,
  type ResearchReviewOverviewRequest,
} from './review-overview.js';
import type { ResearchSignal, ResearchSubscription } from './live-transport.js';
import { branchOf, type ResearchReviewBranch, type ResearchWorkflowBranch } from './review-branch.js';
import type { ResearchCollaborationState } from './collaboration.js';

export const workflowActions = [
  'submit',
  'approve',
  'requestChanges',
  'delegate',
  'reassign',
  'withdraw',
  'publish',
] as const;
export type ResearchWorkflowAction = (typeof workflowActions)[number];
export type ResearchWorkflowStatus = 'draft' | 'submitted' | 'changesRequested' | 'approved' | 'published';
export type ResearchCapabilities = Readonly<
  Record<
    'edit' | 'comment' | 'suggest' | 'decide' | Exclude<ResearchWorkflowAction, 'reassign' | 'delegate'>,
    boolean
  > & {
    reassign?: boolean;
    delegate?: boolean;
  }
>;
export type ResearchReviewerAssignment =
  | { readonly reviewerIds: readonly string[]; readonly templateId?: string }
  | { readonly stageId: string; readonly reviewerId: string; readonly previousReviewerId?: string };
interface NamedRoute {
  readonly branch?: ResearchWorkflowBranch;
  readonly templateId?: string;
  readonly templateLabel?: string;
}
export interface ResearchReviewers {
  readonly purpose?: 'delegate';
  readonly templateId?: string;
  readonly docId: string;
  readonly reviewPolicy?: string;
  readonly stageId: string;
  readonly version: number;
  readonly headHash: string;
  readonly headRevision: number;
  readonly targets: readonly { userId: string }[];
}
export interface ResearchRouteDesigner {
  readonly full?: true;
  readonly version: string;
  readonly reviewerRoles: readonly string[];
  readonly scheduling: boolean;
  readonly escalations: boolean;
}
export interface ResearchRouteStage {
  readonly id: string;
  readonly label: string;
  readonly roles: readonly string[];
  readonly reviewers?: number;
  readonly quorum?: number;
  readonly dueInMs?: number;
  readonly remindBeforeMs?: number;
  readonly escalateAfterMs?: number;
}
export interface ResearchRouteDefinition {
  readonly branch?: ResearchReviewBranch;
  readonly id: string;
  readonly label: string;
  readonly stages: readonly ResearchRouteStage[];
}
export type ResearchRouteReceipt = { success: true; templateId: string } | { success: false; conflict: true };
export interface ResearchWorkflowState extends NamedRoute {
  readonly reviewTools?: {
    readonly analytics: true;
    readonly autoAssign?: true;
    readonly branching?: true;
    readonly nestedBranching?: true;
    readonly overview?: true;
  };
  readonly designer?: ResearchRouteDesigner;
  readonly templates?: readonly ResearchReviewTemplate[];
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
export interface ResearchWorkflowEvent extends NamedRoute {
  readonly stageId?: string;
  readonly reviewerId?: string;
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
  readonly templateId?: string;
  readonly previousReviewerId?: string;
  readonly reviewerIds?: readonly string[];
  readonly stageId?: string;
  readonly reviewerId?: string;
  readonly action: ResearchWorkflowAction;
  readonly note?: string;
}
export type ResearchWorkflowReceipt =
  | { success: true; version: number; status: ResearchWorkflowStatus }
  | { success: false; conflict: true; publicationBlocked?: true };
export type ResearchReviewerProposal =
  | { success: true; reviewerIds: readonly string[] }
  | { success: false; conflict: true }
  | { success: false; unavailable: true };
export interface ResearchWorkflowTransport {
  getLiveReviewOverview?(
    input: ResearchReviewOverviewRequest & { subscriptionId?: string }
  ): Promise<ResearchReviewOverview>;
  watchReviewOverview?(signal: (event: ResearchSignal, subscriptionId?: string) => void): ResearchSubscription;
  getLiveReviewAnalytics?(input: { docId: string; beforeVersion?: number }): Promise<ResearchReviewAnalytics>;
  suggestLiveReviewers?(input: {
    docId: string;
    templateId?: string;
    baseRevision: number;
    baseHash: string;
    version: number;
    reviewPolicy: string;
  }): Promise<ResearchReviewerProposal>;
  createLiveReviewTemplate?(input: {
    docId: string;
    expectedVersion: string;
    template: ResearchRouteDefinition;
  }): Promise<ResearchRouteReceipt>;
  listLiveReviewers?(input: {
    purpose?: 'delegate';
    docId: string;
    stageId: string;
    templateId?: string;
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
  delegate: 'submitted',
  withdraw: 'draft',
  approve: 'approved',
  requestChanges: 'changesRequested',
  publish: 'published',
};
const validNumber = (n: number) => Number.isSafeInteger(n) && n >= 0;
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

function checkTemplateLabel({ templateId, templateLabel }: NamedRoute) {
  check(
    templateId === undefined
      ? templateLabel === undefined
      : operationId(templateId) && templateLabel && stageLabel(templateLabel)
  );
}

function validateAssignments(
  input: Pick<
    ResearchWorkflowCommand,
    'templateId' | 'previousReviewerId' | 'reviewerIds' | 'reviewPolicy' | 'stageId' | 'reviewerId' | 'action'
  >
) {
  const { action, reviewerIds, stageId, reviewerId } = input;
  check(input.templateId === undefined || (reviewerIds !== undefined && operationId(input.templateId)));
  check(
    input.previousReviewerId === undefined ||
      (action === 'reassign' && identity(input.previousReviewerId) && input.previousReviewerId !== reviewerId)
  );
  check(reviewerIds === undefined ? input.reviewPolicy === undefined : validHash(input.reviewPolicy));
  if (action === 'reassign' || action === 'delegate') {
    check(reviewerIds === undefined && stageId && operationId(stageId) && reviewerId && identity(reviewerId));
  } else {
    check(stageId === undefined && reviewerId === undefined);
    if (reviewerIds !== undefined) {
      check(
        action === 'submit' &&
          Array.isArray(reviewerIds) &&
          reviewerIds.length >= 1 &&
          reviewerIds.length <= 16 &&
          new Set(reviewerIds).size === reviewerIds.length &&
          [...reviewerIds].every(identity)
      );
    }
  }
}

// On a retry the route can already be closed. When we still have the
// reviewed version, validate the exact number of votes up to quorum.
function validateDecision(
  result: ResearchWorkflowReceipt,
  command: ResearchWorkflowCommand,
  flow: ResearchWorkflowState
) {
  check(result);
  const { action, version } = command;
  if (result.success !== true) {
    check(
      result.success === false &&
        result.conflict === true &&
        (result.publicationBlocked === undefined || (action === 'publish' && result.publicationBlocked === true))
    );
    return;
  }
  const delta = result.version - version;
  check(positive(result.version) && positive(delta));
  if (action !== 'approve' && action !== 'requestChanges') {
    check(delta === 1 && result.status === transitions[action]);
    return;
  }
  if (flow.version !== version) {
    check(
      delta <= 8 &&
        (action === 'requestChanges'
          ? result.status === 'changesRequested'
          : result.status === 'submitted' || result.status === 'approved')
    );
    return;
  }
  const stage = flow.stages?.find((s) => s.status === 'current');
  const remaining = stage ? threshold(stage) - approvals(stage) : 1;
  check(delta <= remaining);
  const intermediate = delta < remaining || flow.stages?.some((s) => s.status === 'pending');
  check(result.status === (action === 'requestChanges' ? 'changesRequested' : intermediate ? 'submitted' : 'approved'));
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
            ((key === 'reassign' || key === 'delegate') && rights[key] === undefined) ||
            typeof rights[key as keyof ResearchCapabilities] === 'boolean'
        )
    );
    check(
      (!rights.publish || item.status === 'approved') &&
        (!(rights.reassign || rights.delegate) || (item.status === 'submitted' && item.stages !== undefined)) &&
        (!(rights.approve || rights.requestChanges) || item.status === 'submitted') &&
        (!['approved', 'submitted'].includes(item.status) || !rights.edit) &&
        (item.status !== 'published' || item.publishedRevision === item.headRevision)
    );
    checkTemplateLabel(item);
    const branch = branchOf(item.branch);
    const tools = item.reviewTools;
    if (tools !== undefined)
      check(
        tools &&
          tools.analytics === true &&
          (tools.autoAssign === undefined || tools.autoAssign === true) &&
          (tools.branching === undefined || tools.branching === true) &&
          (tools.nestedBranching === undefined || (tools.nestedBranching === true && tools.branching === true)) &&
          (tools.overview === undefined || tools.overview === true)
      );
    if (branch) check(item.templateId && item.stages);
    const templates = item.templates === undefined ? undefined : templatesOf(item.templates);
    const { designer } = item;
    if (designer !== undefined)
      check(
        designer &&
          templates &&
          validHash(designer.version) &&
          (designer.full === undefined || designer.full === true) &&
          Array.isArray(designer.reviewerRoles) &&
          designer.reviewerRoles.length > 0 &&
          designer.reviewerRoles.every(identity) &&
          typeof designer.scheduling === 'boolean' &&
          typeof designer.escalations === 'boolean' &&
          (!designer.escalations || designer.scheduling)
      );
    if (templates)
      check(
        rights.submit &&
          item.stages &&
          templates.some(
            (t) => t.id === item.templateId && t.label === item.templateLabel && t.reviewPolicy === item.reviewPolicy
          )
      );
    if (item.templateId) check(item.stages && (!rights.submit || templates));
    const stages = item.stages === undefined ? undefined : stagesOf(item.stages, item.version);
    if (stages) {
      if (item.status === 'submitted')
        check(
          stages.some((stage) => stage.status === 'current') &&
            stages.every((stage) => slotsOf(stage).every((s) => s.reviewerId !== null))
        );
      if (item.status === 'approved' || item.status === 'published')
        check(stages.every((stage) => stage.status === 'approved'));
      if (rights.submit || rights.reassign || rights.delegate) check(this.rpc.listLiveReviewers && item.reviewPolicy);
    }
    return Object.freeze({
      ...item,
      ...(branch && { branch }),
      ...(tools && { reviewTools: Object.freeze({ ...tools }) }),
      ...(designer && {
        designer: Object.freeze({ ...designer, reviewerRoles: Object.freeze([...designer.reviewerRoles]) }),
      }),
      ...(stages && { stages }),
      ...(templates && { templates }),
      capabilities: Object.freeze({ ...rights }),
    });
  }
  get supportsDesigner() {
    return typeof this.rpc.createLiveReviewTemplate === 'function';
  }
  get supportsAnalytics() {
    return typeof this.rpc.getLiveReviewAnalytics === 'function';
  }
  get supportsOverview() {
    return typeof this.rpc.getLiveReviewOverview === 'function';
  }
  watchOverview(signal: (event: ResearchSignal, subscriptionId?: string) => void) {
    return this.rpc.watchReviewOverview?.(signal);
  }
  async overview(filter: ResearchReviewOverviewRequest = {}, subscriptionId?: string): Promise<ResearchReviewOverview> {
    const { workflow: flow, workflowError } = this.current();
    const load = this.rpc.getLiveReviewOverview;
    check(flow?.reviewTools?.overview && !workflowError && load);
    const query = overviewRequest(filter);
    // Losing report access alone must not revoke the editing session. A
    // different article's submission can also race this document's refresh.
    const result = await load.call(this.rpc, { ...query, ...(subscriptionId !== undefined && { subscriptionId }) });
    const next = this.current();
    check(next.workflow?.reviewTools?.overview && !next.workflowError);
    return validateOverview(result, query);
  }
  get supportsAutoAssign() {
    return typeof this.rpc.suggestLiveReviewers === 'function';
  }
  async analytics(beforeVersion?: number): Promise<ResearchReviewAnalytics> {
    const { workflow: flow } = this.current();
    const load = this.rpc.getLiveReviewAnalytics;
    check(flow && load && (beforeVersion === undefined || (positive(beforeVersion) && beforeVersion <= flow.version)));
    const result = await this.request(() =>
      load.call(this.rpc, {
        docId: this.session.docId,
        ...(beforeVersion !== undefined && { beforeVersion }),
      })
    );
    const next = this.current();
    check(next.workflow === flow && !next.workflowError);
    return validateReport(result, flow, beforeVersion);
  }
  async suggestReviewers(flow: ResearchWorkflowState, templateId?: string): Promise<ResearchReviewerProposal> {
    const state = this.current();
    const select = this.rpc.suggestLiveReviewers;
    const route = flow.templates ? templateOf(flow, templateId) : templateId === undefined ? flow : undefined;
    check(
      select &&
        may(state, 'submit') &&
        state.workflow &&
        sameDecision(flow, state.workflow, 'submit') &&
        route?.stages &&
        route.reviewPolicy &&
        route.reviewPolicy === (templateId ? templateOf(state.workflow, templateId) : state.workflow)?.reviewPolicy
    );
    const reviewPolicy = route.reviewPolicy;
    const result = await this.request(() =>
      select.call(this.rpc, {
        docId: this.session.docId,
        version: flow.version,
        baseRevision: flow.headRevision,
        baseHash: flow.headHash,
        reviewPolicy,
        ...(templateId && { templateId }),
      })
    );
    const current = this.current();
    check(current.workflow === state.workflow && !current.workflowError && may(current, 'submit') && result);
    if (result.success === true) {
      check(
        Array.isArray(result.reviewerIds) &&
          result.reviewerIds.length === route.stages.flatMap(slotsOf).length &&
          result.reviewerIds.every(identity) &&
          new Set(result.reviewerIds).size === result.reviewerIds.length
      );
      return { success: true, reviewerIds: Object.freeze([...result.reviewerIds]) };
    }
    check(result.success === false);
    if ('conflict' in result && result.conflict === true) {
      await this.session.refreshWorkflow();
      return { success: false, conflict: true };
    }
    check('unavailable' in result && result.unavailable === true);
    return { success: false, unavailable: true };
  }
  async createTemplate(expectedVersion: string, template: ResearchRouteDefinition) {
    const state = this.current();
    const create = this.rpc.createLiveReviewTemplate;
    check(
      create &&
        state.workflow?.designer &&
        may(state, 'submit') &&
        validHash(expectedVersion) &&
        operationId(template.id)
    );
    const result = await this.request(() =>
      create.call(this.rpc, { docId: this.session.docId, expectedVersion, template })
    );
    check(
      result &&
        (result.success === true
          ? result.templateId === template.id
          : result.success === false && result.conflict === true)
    );
    await this.session.refreshWorkflow();
    return result;
  }
  async reviewers(stageId: string, query = '', limit = 20, templateId?: string, purpose?: 'delegate') {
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
    const route = templateOf(flow, templateId);
    check(flow.templates ? route : flow.templateId === templateId);
    const policy = route?.reviewPolicy ?? flow.reviewPolicy;
    const stage = (route ?? flow).stages?.find((item) => item.id === stageId);
    check(
      stage &&
        (purpose === 'delegate'
          ? may(state, 'delegate') && stage.status === 'current'
          : purpose === undefined && (may(state, 'submit') || (may(state, 'reassign') && stage.status !== 'approved')))
    );
    let page: ResearchReviewers;
    try {
      page = await this.request(() =>
        lookup.call(this.rpc, {
          docId: this.session.docId,
          stageId,
          query: query.trim(),
          ...(purpose && { purpose }),
          limit,
          ...(templateId && { templateId }),
        })
      );
    } catch (error) {
      // The stage may have been removed while the directory was open.
      if (error && typeof error === 'object' && 'code' in error && error.code === 404)
        await this.session.refreshWorkflow();
      throw error;
    }
    const current = this.current();
    if (current.workflow === flow && page?.docId === flow.docId && page.reviewPolicy !== policy)
      await this.session.refreshWorkflow();
    check(
      current.workflow === flow &&
        !current.workflowError &&
        page &&
        page.docId === this.session.docId &&
        page.templateId === templateId &&
        page.purpose === purpose &&
        page.reviewPolicy === policy &&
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
      checkTemplateLabel(item);
      if (branchOf(item.branch)) check(item.templateId && item.stages);
      if (item.action === 'delegate')
        check(
          item.stageId &&
            operationId(item.stageId) &&
            item.reviewerId &&
            identity(item.reviewerId) &&
            item.author !== item.reviewerId &&
            item.note &&
            item.stages?.some(
              (stage: ResearchReviewStage) =>
                stage.id === item.stageId &&
                slotsOf(stage).some((slot) => slot.status === 'current' && slot.reviewerId === item.reviewerId)
            )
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
      state.workflow &&
        sameDecision(flow, state.workflow, action) &&
        flow.docId === this.session.docId &&
        state.status === 'ready' &&
        (!state.pending || action === 'withdraw') &&
        may(state, action)
    );
    const message = note?.trim();
    check((!message && action !== 'requestChanges' && action !== 'delegate') || validNote(message ?? ''));
    const stages = state.workflow.stages;
    let plan: Partial<ResearchWorkflowCommand> = {};
    if (action === 'submit' && stages) {
      check(assignment && 'reviewerIds' in assignment);
      const { templateId, reviewerIds } = assignment;
      const chosen = templateOf(flow, templateId);
      const now = templateOf(state.workflow, templateId);
      check(
        state.workflow.templates
          ? now && chosen && now.reviewPolicy === chosen.reviewPolicy
          : !chosen && templateId === undefined
      );
      check(reviewerIds.length === (now?.stages ?? stages).flatMap(slotsOf).length);
      plan = {
        reviewerIds: Object.freeze([...reviewerIds]),
        reviewPolicy: (now?.reviewPolicy ?? flow.reviewPolicy)!,
        ...(templateId && { templateId }),
      };
    } else if (action === 'delegate') {
      check(
        stages &&
          assignment &&
          'stageId' in assignment &&
          assignment.previousReviewerId === undefined &&
          stages.some((s) => s.id === assignment.stageId && s.status === 'current') &&
          !stages.flatMap(slotsOf).some((s) => s.reviewerId === assignment.reviewerId)
      );
      plan = { stageId: assignment.stageId, reviewerId: assignment.reviewerId };
    } else if (action === 'reassign') {
      check(stages && assignment && 'stageId' in assignment);
      const { stageId, reviewerId, previousReviewerId } = assignment;
      const stage = stages.find((s) => s.id === stageId);
      check(
        stage &&
          (stage.status === 'pending' || stage.status === 'current') &&
          (stage.reviewers
            ? previousReviewerId &&
              stage.reviewers.some((s) => s.reviewerId === previousReviewerId && s.version === null)
            : previousReviewerId === undefined) &&
          !stages.flatMap(slotsOf).some((s) => s.reviewerId === reviewerId)
      );
      plan = { stageId, reviewerId, ...(previousReviewerId && { previousReviewerId }) };
    } else check(!assignment);
    const command = {
      version: flow.version,
      baseRevision: flow.headRevision,
      baseHash: flow.headHash,
      action,
      operationId: crypto.randomUUID(),
      ...(message && { note: message }),
      ...plan,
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
        (command.note === undefined
          ? command.action !== 'requestChanges' && command.action !== 'delegate'
          : validNote(command.note))
    );
    const result = await this.request(() => this.rpc.writeLiveWorkflow({ ...command, docId: this.session.docId }));
    validateDecision(result, command, state.workflow);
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
