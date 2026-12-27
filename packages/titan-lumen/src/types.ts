import type { KnowledgeBase } from '@omnitron-dev/kb';
import type { DocumentAccessOptions } from '@omnitron-dev/lumen-ast';
import type { DynamicModule, InjectionToken } from '@omnitron-dev/titan/nexus';

export interface SearchOptions {
  limit?: number;
  locale?: string;
}

export interface SearchResult {
  documentId: string;
  title: string;
  path: string;
  snippet: string;
  score: number;
}

export interface PlaygroundResult {
  code: string;
  result: unknown;
  error?: string;
}

export interface SymbolContract {
  name: string;
  kind?: string;
  filePath?: string;
  signatures?: string[];
  methods?: Record<string, unknown>;
}

export interface TheoremGraphNode {
  id: string;
  type:
    'axiom' | 'theorem' | 'definition' | 'lemma' | 'proposition' | 'corollary' | 'hypothesis' | 'remark' | 'example';
  title: string;
  status?: string;
  path?: string;
}

export interface TheoremGraphEdge {
  source: string;
  target: string;
  relation: 'dependsOn' | 'proves' | 'references';
}

export interface TheoremGraphData {
  nodes: TheoremGraphNode[];
  edges: TheoremGraphEdge[];
}

export type LiveEditMode = 'append' | 'replace' | 'line-range' | 'range';

interface LiveEditBase {
  docId: string;
  patch: string;
  baseRevision: number;
  /** SHA-256 of the exact revision read by the editor, including a revision-zero disk seed. */
  baseHash: string;
}

/** Zero-based UTF-16 offsets into the exact editor revision, with an exclusive end. */
export interface LiveRangeEdit extends LiveEditBase {
  mode: 'range';
  from: number;
  to: number;
  operationId: string;
}

export type LiveEditPayload = LiveRangeEdit | LiveEditBase & {
  mode?: Exclude<LiveEditMode, 'range'>;
  startLine?: number;
  endLine?: number;
};

export interface LiveEditCursor {
  docId: string;
  afterRevision: number;
  afterHash: string;
  limit?: number;
}

export interface LiveEditChange {
  revision: number;
  hash: string;
  from: number;
  to: number;
  patch: string;
  /** Only the author can match this operation to their pending write. */
  operationId: string | null;
}

export interface LiveEditPage {
  docId: string;
  changes: LiveEditChange[];
  more: boolean;
  /** No exact mapping is available. Read a fresh snapshot before reconciling. */
  reset?: true;
}

export interface LiveRevisionCursor {
  docId: string;
  /** Exclusive upper bound. Omit for the newest page. */
  beforeRevision?: number;
  limit?: number;
}

export interface LiveRevisionSummary {
  revision: number;
  hash: string;
  updatedAt: number;
  /** Revision zero is the initial source, with no attributed edit. */
  author: string | null;
  byteLength: number;
  restoredFrom: number | null;
}

export interface LiveRevisionPage {
  docId: string;
  headRevision: number;
  headHash: string;
  revisions: LiveRevisionSummary[];
  more: boolean;
}

export interface LiveRevisionKey {
  docId: string;
  revision: number;
}

export interface LiveRevision extends LiveRevisionKey, LiveRevisionSummary {
  content: string;
}

export interface LiveRevisionRestore extends LiveRevisionKey {
  /** Exact historical hash the user reviewed. */
  hash: string;
  baseRevision: number;
  baseHash: string;
  operationId: string;
}

export type LiveWorkflowAction = 'submit' | 'approve' | 'requestChanges' | 'withdraw' | 'publish' | 'reassign' | 'delegate';
export type LiveWorkflowStatus = 'draft' | 'submitted' | 'approved' | 'changesRequested' | 'published';
export interface LiveReviewStage {
  id: string;
  label: string;
  roles: readonly string[];
  reviewers?: number;
  quorum?: number;
  dueInMs?: number;
  remindBeforeMs?: number;
  escalateAfterMs?: number;
}
/** Compare an exact, server-measured property of the submitted source. */
export interface LiveReviewCondition {
  metric: 'sourceLength' | 'tableCount' | 'formulaCount';
  atLeast: number;
}
export interface LiveReviewBranch {
  when: LiveReviewCondition;
  otherwise: readonly LiveReviewStage[];
  /** Refine a match, inheriting this node's primary stages. */
  matchedBranch?: LiveReviewBranch;
  /** Refine a miss, inheriting this node's otherwise stages. */
  otherwiseBranch?: LiveReviewBranch;
}
export interface LiveWorkflowBranch {
  when: LiveReviewCondition;
  actual: number;
  selected: 'primary' | 'otherwise';
  /** Only the condition reached on the selected path. */
  next?: LiveWorkflowBranch;
}
export interface LiveReviewTemplate {
  id: string;
  label: string;
  stages: readonly LiveReviewStage[];
  /** Use stages when the threshold is met. Otherwise use the alternate route. */
  branch?: LiveReviewBranch;
}
/** Returned only to authors with corpus-wide template design rights. */
export interface LiveRouteDesigner {
  version: string;
  /** Includes saved definitions currently suspended by host policy. */
  full?: true;
  reviewerRoles: readonly string[];
  scheduling: boolean;
  escalations: boolean;
}
export interface LiveRouteCreate {
  docId: string;
  expectedVersion: string;
  template: LiveReviewTemplate;
}
export type LiveRouteReceipt = { success: true; templateId: string } | { success: false; conflict: true };
export interface LiveWorkflowReviewer {
  reviewerId: string | null;
  status: 'pending' | 'current' | 'approved' | 'changesRequested';
  version: number | null;
  /** Version that activated this particular slot in a parallel group. */
  activeSince?: number;
}
export interface LiveWorkflowStage extends LiveWorkflowReviewer {
  id: string;
  label: string;
  reviewers?: readonly LiveWorkflowReviewer[];
  quorum?: number;
  dueInMs?: number;
  remindBeforeMs?: number;
  escalateAfterMs?: number;
  dueAt?: number;
  remindAt?: number;
  escalateAt?: number;
}
export interface LiveWorkflowTemplate {
  id: string;
  label: string;
  reviewPolicy: string;
  stages: readonly LiveWorkflowStage[];
  branch?: LiveWorkflowBranch;
}
export interface LiveReviewerQuery {
  docId: string;
  stageId: string;
  purpose?: 'delegate';
  templateId?: string;
  query?: string;
  limit?: number;
}
export interface LiveReviewerPage {
  docId: string;
  stageId: string;
  purpose?: 'delegate';
  templateId?: string;
  reviewPolicy?: string;
  headRevision: number;
  headHash: string;
  version: number;
  targets: { userId: string }[];
}
/** A proposal never reserves seats. Submit the reviewed IDs against this same snapshot. */
export interface LiveReviewerSelection {
  docId: string;
  templateId?: string;
  baseRevision: number;
  baseHash: string;
  version: number;
  reviewPolicy: string;
}
export type LiveReviewerProposal =
  | { success: true; reviewerIds: string[] }
  | { success: false; conflict: true }
  | { success: false; unavailable: true };
/** Server-only admission data. Supply limits on both searches and exact userIds lookups. */
export interface LiveReviewerCandidate extends LiveEditActor {
  available?: boolean;
  maxOpenReviews?: number;
}
export type LiveReviewerResolver = (input: {
  corpusId: string; docId: string; stageId: string; author: string; templateId?: string;
  purpose?: 'delegate' | 'auto';
  query: string; limit: number; userIds?: readonly string[];
}) => readonly LiveReviewerCandidate[] | Promise<readonly LiveReviewerCandidate[]>;
/** A server directory must supply current roles even for the submitter. */
export type LiveEscalationResolver = (input: {
  corpusId: string; docId: string; stageId: string; templateId?: string;
  submittedBy: string; version: number; revision: number; hash: string; dueAt: number; limit: number;
}) => readonly LiveEditActor[] | Promise<readonly LiveEditActor[]>;
/** A dedicated server identity with current document and reassign grants. */
export interface LiveReviewRebalance {
  actorId: string;
  resolveActor: (input: { corpusId: string; docId: string; actorId: string }) =>
    LiveEditActor | null | Promise<LiveEditActor | null>;
  intervalMs?: number;
  batchSize?: number;
  minLoadGap?: number;
}
export interface LiveWorkflowOptions {
  rebalance?: LiveReviewRebalance;
  allowDelegation?: boolean;
  routeDesigner?: { roles: readonly string[]; scheduling?: boolean };
  stages?: readonly LiveReviewStage[];
  templates?: readonly LiveReviewTemplate[];
  reminderIntervalMs?: number;
  resolveEscalations?: LiveEscalationResolver;
  resolveReviewers?: LiveReviewerResolver;
  authorRoles: readonly string[];
  reviewerRoles: readonly string[];
  publisherRoles: readonly string[];
  publicRead?: boolean;
  resolveRecipients?: (event: {
    corpusId: string; docId: string; action: LiveWorkflowAction; author: string;
    revision: number; hash: string; version: number; limit: number;
  }) => readonly LiveEditActor[] | Promise<readonly LiveEditActor[]>;
}
export interface LiveWorkflowKey { docId: string }
export interface LiveReviewStageTiming {
  id: string;
  label: string;
  openedAt: number;
  dueAt?: number;
  closedAt?: number;
  approvals: number;
  quorum: number;
  outcome: 'active' | 'approved' | 'changesRequested' | 'withdrawn';
}
export interface LiveReviewRound {
  clockSkew?: true;
  first: number;
  last: number;
  revision: number;
  templateLabel?: string;
  branch?: LiveWorkflowBranch;
  startedAt: number;
  decisionAt?: number;
  publishedAt?: number;
  outcome: 'active' | 'approved' | 'changesRequested' | 'withdrawn' | 'published';
  reassignments: number;
  delegations: number;
  stages: LiveReviewStageTiming[];
}
export interface LiveReviewAnalytics extends LiveWorkflowKey {
  observedAt: number;
  rounds: LiveReviewRound[];
  more: boolean;
}
/** Submission window in Unix milliseconds. Null selects unnamed routes. */
export interface LiveReviewOverviewFilter {
  from?: number;
  until?: number;
  templateId?: string | null;
  /** Two to 367 increasing Unix instants, e.g. the start of each local day and the exclusive end. */
  boundaries?: readonly number[];
  /** Another submission window on the same route, with its own optional series. */
  compare?: { from: number; until: number; boundaries?: readonly number[] };
}
export interface LiveReviewOverviewRequest extends LiveReviewOverviewFilter {
  details?: LiveReviewDetailsRequest;
}
/** Counts visible rounds once, independently of the number of votes. */
export interface LiveReviewTotals {
  reviewedDocuments: number;
  rounds: number;
  active: number;
  awaitingPublication: number;
  published: number;
  changesRequested: number;
  withdrawn: number;
  overdue: number;
  pendingVotes: number;
  delegations: number;
  reassignments: number;
  onTime: number;
  deadlines: number;
  clockSkew: number;
  averageDecisionMs: number | null;
  averagePublicationDelayMs: number | null;
}
export interface LiveReviewBucket extends LiveReviewTotals {
  from: number;
  until: number;
}
export interface LiveReviewOverview extends LiveReviewTotals {
  observedAt: number;
  filter: LiveReviewOverviewFilter;
  /** Bounded choices from visible submissions, independently of the current filter. */
  templates: { id: string; label: string }[];
  fixed: boolean;
  moreTemplates: boolean;
  documents: number;
  comparison?: LiveReviewTotals;
  trend?: LiveReviewBucket[];
  comparisonTrend?: LiveReviewBucket[];
  details?: LiveReviewDetails;
  /** Stage labels with the largest open queues, then longest decision time. */
  stages: {
    label: string;
    active: number;
    overdue: number;
    decisions: number;
    averageDecisionMs: number | null;
  }[];
}
export interface LiveReviewDetailsRequest {
  after?: string;
  limit?: number;
  period?: 'primary' | 'comparison';
  /** Zero-based index of the interval between two successive boundaries. */
  bucket?: number;
  metric?: 'active' | 'overdue' | 'awaitingPublication' | 'approved' | 'published' | 'changesRequested' | 'withdrawn';
}
/** Counts cover the chosen time window. The link targets its newest matching decision. */
export interface LiveReviewDetail extends LiveWorkflowKey {
  headRevision: number;
  rounds: number;
  active: number;
  overdue: number;
  awaitingPublication: number;
  published: number;
  changesRequested: number;
  withdrawn: number;
  pendingVotes: number;
  latest: Pick<LiveReviewRound, 'revision' | 'outcome' | 'startedAt' | 'templateLabel'> & {
    version: number;
    action: LiveWorkflowAction;
  };
}
export interface LiveReviewDetails {
  total: number;
  items: LiveReviewDetail[];
  next?: string;
}
export interface LiveWorkflow extends LiveWorkflowKey {
  reviewTools?: { analytics: true; autoAssign?: true; branching?: true; nestedBranching?: true; overview?: true };
  branch?: LiveWorkflowBranch;
  designer?: LiveRouteDesigner;
  stages?: readonly LiveWorkflowStage[];
  templates?: readonly LiveWorkflowTemplate[];
  templateId?: string;
  templateLabel?: string;
  /** Opaque digest of the ordered stages and role policy represented by this snapshot. */
  reviewPolicy?: string;
  headRevision: number;
  headHash: string;
  version: number;
  status: LiveWorkflowStatus;
  submittedBy: string | null;
  reviewedBy: string | null;
  publishedRevision: number | null;
  capabilities: Record<Exclude<LiveWorkflowAction, 'reassign' | 'delegate'> | 'edit' | 'suggest' | 'decide' | 'comment', boolean>
    & { reassign?: boolean; delegate?: boolean };
}
export interface LiveWorkflowCursor extends LiveWorkflowKey { beforeVersion?: number; limit?: number }
export interface LiveWorkflowEvent {
  branch?: LiveWorkflowBranch;
  stages?: readonly LiveWorkflowStage[];
  /** For a delegation the event author held this seat, reviewerId takes over. */
  stageId?: string;
  reviewerId?: string;
  templateId?: string;
  templateLabel?: string;
  version: number;
  action: LiveWorkflowAction;
  revision: number;
  hash: string;
  author: string;
  createdAt: number;
  note: string | null;
}
export interface LiveWorkflowPage extends LiveWorkflowKey { events: LiveWorkflowEvent[]; more: boolean }
export interface LiveWorkflowWrite extends LiveWorkflowKey {
  reviewerIds?: readonly string[];
  templateId?: string;
  previousReviewerId?: string;
  /** Required alongside reviewerIds on submission only. */
  reviewPolicy?: string;
  stageId?: string;
  reviewerId?: string;
  baseRevision: number;
  baseHash: string;
  version: number;
  operationId: string;
  action: LiveWorkflowAction;
  note?: string;
}
export type LiveWorkflowResult =
  | { success: true; version: number; status: LiveWorkflowStatus }
  | { success: false; conflict: true; publicationBlocked?: true };
export interface PublishedDocument extends LiveWorkflowKey { revision: number; hash: string; content: string; publishedAt: number }

export type LiveSuggestionStatus = 'open' | 'accepted' | 'rejected' | 'detached';

export interface LiveSuggestionCursor {
  docId: string;
  beforeId?: number;
  limit?: number;
  status?: LiveSuggestionStatus;
}

export interface LiveSuggestion {
  id: number;
  author: string;
  createdAt: number;
  status: LiveSuggestionStatus;
  quote: string;
  patch: string;
  /** Only open proposals have coordinates in the current document. */
  from: number | null;
  to: number | null;
  anchorRevision: number;
  reviewer: string | null;
  reviewedAt: number | null;
  acceptedRevision: number | null;
}

export interface LiveSuggestionPage {
  docId: string;
  headRevision: number;
  headHash: string;
  suggestions: LiveSuggestion[];
  more: boolean;
}

export type LiveSuggestionWrite = {
  docId: string;
  operationId: string;
  baseRevision: number;
  baseHash: string;
} & (
  | { action: 'propose'; from: number; to: number; quote: string; patch: string }
  | { action: 'accept' | 'reject'; id: number }
);

export type LiveSuggestionResult =
  | { success: true; id: number; status: Exclude<LiveSuggestionStatus, 'detached'>; revision: number; hash: string }
  | { success: false; conflict: true };

export interface LiveDiscussionCursor {
  docId: string;
  status?: 'open' | 'resolved';
  beforeId?: number;
  limit?: number;
}

export interface LiveDiscussionKey {
  docId: string;
  id: number;
  afterId?: number;
  limit?: number;
}

export interface LiveReply {
  id: number;
  author: string;
  createdAt: number;
  body: string;
  mentions?: readonly LiveMention[];
}

export interface LiveThread extends LiveReply {
  version: number;
  updatedAt: number;
  resolved: boolean;
  replyCount: number;
  quote: string;
  /** Offsets on the returned head, or null after the original selection is lost. */
  from: number | null;
  to: number | null;
  anchorRevision: number;
  detached: boolean;
}

interface DiscussionHead {
  docId: string;
  headRevision: number;
  headHash: string;
  more: boolean;
}

export interface LiveDiscussionPage extends DiscussionHead {
  threads: LiveThread[];
}

export interface LiveDiscussion extends DiscussionHead {
  thread: LiveThread;
  replies: LiveReply[];
}

interface LiveQuote {
  baseRevision: number;
  baseHash: string;
  from: number;
  to: number;
  quote: string;
}

export type LiveDiscussionWrite = { docId: string; operationId: string } & (
  | LiveQuote & { action: 'create'; body: string; mentions?: readonly LiveMention[] }
  | { id: number; version: number } & (
    | { action: 'reply'; body: string; mentions?: readonly LiveMention[] }
    | { action: 'resolve' | 'reopen' }
    | LiveQuote & { action: 'reattach' }
  )
);

export type LiveDiscussionResult = { success: true; id: number; version: number } | { success: false; conflict: true };

/** Half-open UTF-16 interval covering exactly @userId in the message body. */
export interface LiveMention { userId: string; from: number; to: number }
export interface LiveMentionQuery { docId: string; query?: string; limit?: number }
export interface LiveMentionPage extends DiscussionHead { targets: { userId: string }[] }
export interface LiveNotificationCursor { docId: string; beforeId?: number; limit?: number; unreadOnly?: boolean }
export interface LiveNotificationKey { docId: string; id: number }
export interface LiveNotification extends Omit<LiveReply, 'mentions'> {
  threadId: number;
  /** One for the root, otherwise the original reply ID. */
  version: number;
  kind: 'mention' | 'reply';
  read: boolean;
}
export interface LiveNotificationPage extends DiscussionHead { notifications: LiveNotification[] }

/** Corpus-wide delivery IDs and cursors are opaque and scoped to the caller. */
export interface LiveInboxCursor { before?: string; limit?: number; unreadOnly?: boolean }
export interface LiveInboxKey { id: string }
export interface LiveInboxBoundary { boundary: string; before?: string }
export interface LiveInboxReceipt { updated: number; next?: string }
export type LiveInboxItem = LiveInboxKey & {
  docId: string; author: string; createdAt: number; version: number; read: boolean;
} & (
  | { kind: 'mention' | 'reply'; threadId: number; body: string }
  | { kind: 'workflow'; action: LiveWorkflowAction; revision: number; stageLabel?: string; dueAt?: number;
    reminder?: true; escalation?: true; pendingVotes?: number }
);
export interface LiveInboxPage { items: LiveInboxItem[]; next?: string; boundary?: string }
export type LiveInboxNotice = LiveEditSubscription & { type: 'notifications' | 'denied' | 'closed' };
export type LiveReviewOverviewNotice = LiveEditSubscription & { type: 'overview' | 'denied' | 'closed' };

/** The host returns only accounts discoverable by this author in this corpus
 * and currently authorized for collaboration. Roles never go on the wire. */
export type LiveMentionResolver = (input: {
  corpusId: string; docId: string; author: string; query: string; limit: number;
  /** Present for an exact lookup before a write. */
  userIds?: readonly string[];
}) => readonly LiveEditActor[] | Promise<readonly LiveEditActor[]>;

export interface LiveEditSubscription {
  /** One fresh ID per subscription, scoped to its authenticated WebSocket peer. */
  subscriptionId: string;
}

/** UTF-16 endpoints on one committed source. Selection direction is significant. */
export interface LiveSelection {
  revision: number;
  hash: string;
  anchor: number;
  head: number;
}

export interface LiveSelectionUpdate extends LiveEditSubscription {
  selection: LiveSelection | null;
}

export type LiveSelectionResult = { success: true } | { success: false; conflict: true };
export type LiveSelectionPeer = LiveSelection & { id: string };
export type LiveEditNotice = LiveEditSubscription & (
  | { type: 'changed' | 'discussions' | 'suggestions' | 'workflow' | 'notifications' | 'denied' | 'closed' }
  | { type: 'presence'; peers: readonly LiveSelectionPeer[] }
);

/** Cross-instance invalidations contain only opaque identifiers. */
export type LiveEditSignal = { origin: string } & (
  | { type: 'routes'; receipt: string; document?: never }
  | { type: 'changed' | 'discussions' | 'suggestions' | 'workflow'; document: string }
  | { type: 'notifications'; document: string; author: string }
  | { type: 'inbox-read'; author: string; document?: never; items: readonly LiveReadReceipt[] }
  | { type: 'denied'; author: string; document?: string }
);

/** Server-only digests. Never sent to a Netron client. */
export type LiveReadReceipt = { document: string; receipt: string; discussion: boolean };

/** Private server channel. An origin replaces only its own document snapshot. */
export type LiveSelectionSignal = {
  origin: string;
  corpus: string;
  document: string;
  sequence: number;
  issuedAt: number;
} & (
  | { type: 'join' }
  | { type: 'snapshot'; entries: readonly { author: string; selection: LiveSelectionPeer }[] }
);

/** Structural subset of Titan Events' EventBusService. */
export interface LiveEditBus {
  /** Reports current delivery availability immediately and on transitions. */
  watchConnection?(handler: (available: boolean) => void): () => void;
  publish(channel: string, data: LiveEditSignal | LiveSelectionSignal): Promise<void>;
  subscribeToChannel(channel: string, handler: (message: { data: LiveEditSignal | LiveSelectionSignal }) => void): { unsubscribe(): void };
}

/** Supplied by the admitted Netron invocation, never by the edit payload. */
export interface LiveEditActor { userId: string; roles: readonly string[] }

/** UTF-8 byte budgets. Operation offsets remain UTF-16 code units. */
export interface LiveEditLimits {
  maxPatchBytes: number;
  maxDocumentBytes: number;
}

export interface LumenEditableDocument {
  docId: string;
  content: string;
  revision: number;
  hash: string;
  access: string;
  limits?: Readonly<LiveEditLimits>;
}

export interface LiveEditResult {
  workflowBlocked?: boolean;
  success: boolean;
  revision: number;
  hash?: string;
  conflict?: boolean;
  error?: string;
  content?: string;
}

export interface LiveEditEvent {
  docId: string;
  revision: number;
  hash: string;
  patch: string;
  author?: string;
  mode: LiveEditMode;
  from?: number;
  to?: number;
  access: string;
}

export interface LiveEditServiceOptions extends Partial<LiveEditLimits> {
  workflow?: LiveWorkflowOptions;
  /** Stable identity shared by all instances serving the same document corpus. */
  corpusId: string;
  /** Connection owned by the application's TitanDatabaseModule. Defaults to default. */
  connectionName?: string;
  /** Share the same bus (or bridged channel) among all writers and subscribers. */
  bus?: LiveEditBus;
  /** Share transient positions on a separate, trusted Titan Events channel. */
  shareSelections?: boolean;
  /** A private, document-scoped directory. Absent by default. */
  resolveMentionTargets?: LiveMentionResolver;
}

export interface LumenModuleOptions {
  docsDir?: string;
  sourceDir?: string;
  /** Source-level floor; individual document rules can only restrict it further. Defaults to internal. */
  sourceAccess?: string;
  knowledgeBaseAccess?: string;
  /** Bound complete inventories; exceeding a limit fails instead of returning partial results. */
  corpusLimits?: { maxEntries?: number; maxBytes?: number; maxDepth?: number };
  kbEnabled?: boolean;
  knowledgeBase?: KnowledgeBase;
  global?: boolean;
  enablePlayground?: boolean;
  accessFilter?: DocumentAccessOptions;
  liveEdit?: LiveEditServiceOptions;
}

export interface LumenModuleAsyncOptions {
  imports?: DynamicModule['imports'];
  useFactory: (...args: any[]) => Promise<LumenModuleOptions> | LumenModuleOptions;
  inject?: InjectionToken[];
  global?: boolean;
}

/** The complete wire contract. Identity is resolved by Netron, never serialized here. */
export interface LumenServiceContract {
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
  executePlayground(code: string): Promise<PlaygroundResult>;
  getDocument(path: string): Promise<string | null>;
  getEditableDocument(path: string): Promise<LumenEditableDocument | null>;
  readLiveEdits(cursor: LiveEditCursor): Promise<LiveEditPage>;
  listLiveRevisions(cursor: LiveRevisionCursor): Promise<LiveRevisionPage>;
  getLiveRevision(key: LiveRevisionKey): Promise<LiveRevision | null>;
  restoreLiveRevision(input: LiveRevisionRestore): Promise<LiveEditResult>;
  getLiveWorkflow(input: LiveWorkflowKey): Promise<LiveWorkflow | null>;
  getLiveReviewAnalytics(input: LiveWorkflowKey & { beforeVersion?: number }): Promise<LiveReviewAnalytics>;
  getLiveReviewOverview(input: LiveReviewOverviewRequest & Partial<LiveEditSubscription>): Promise<LiveReviewOverview>;
  subscribeLiveReviewOverview(input: LiveEditSubscription): Promise<LiveEditSubscription>;
  unsubscribeLiveReviewOverview(input: LiveEditSubscription): Promise<{ success: true }>;
  suggestLiveReviewers(input: LiveReviewerSelection): Promise<LiveReviewerProposal>;
  createLiveReviewTemplate(input: LiveRouteCreate): Promise<LiveRouteReceipt>;
  listLiveReviewers(input: LiveReviewerQuery): Promise<LiveReviewerPage>;
  listLiveWorkflow(input: LiveWorkflowCursor): Promise<LiveWorkflowPage>;
  writeLiveWorkflow(input: LiveWorkflowWrite): Promise<LiveWorkflowResult>;
  getPublishedDocument(docId: string): Promise<PublishedDocument | null>;
  listLiveSuggestions(cursor: LiveSuggestionCursor): Promise<LiveSuggestionPage>;
  writeLiveSuggestion(input: LiveSuggestionWrite): Promise<LiveSuggestionResult>;
  listLiveDiscussions(cursor: LiveDiscussionCursor): Promise<LiveDiscussionPage>;
  getLiveDiscussion(key: LiveDiscussionKey): Promise<LiveDiscussion | null>;
  writeLiveDiscussion(input: LiveDiscussionWrite): Promise<LiveDiscussionResult>;
  listLiveMentionTargets(input: LiveMentionQuery): Promise<LiveMentionPage>;
  listLiveNotifications(input: LiveNotificationCursor): Promise<LiveNotificationPage>;
  markLiveNotificationRead(input: LiveNotificationKey): Promise<{ success: boolean }>;
  listLiveInbox(input: LiveInboxCursor): Promise<LiveInboxPage>;
  markLiveInboxRead(input: LiveInboxKey): Promise<{ success: boolean }>;
  markLiveInboxReadThrough(input: LiveInboxBoundary): Promise<LiveInboxReceipt>;
  subscribeLiveInbox(input: LiveEditSubscription): Promise<LiveEditSubscription>;
  unsubscribeLiveInbox(input: LiveEditSubscription): Promise<{ success: true }>;
  subscribeLiveEdits(input: LiveEditSubscription & { docId: string }): Promise<LiveEditSubscription>;
  updateLiveSelection(input: LiveSelectionUpdate): Promise<LiveSelectionResult>;
  unsubscribeLiveEdits(input: LiveEditSubscription): Promise<{ success: true }>;
  getSymbolContract(symbol: string): Promise<SymbolContract | null>;
  getTheoremGraph(): Promise<TheoremGraphData>;
  saveLiveEdit(payload: LiveEditPayload): Promise<LiveEditResult>;
}
