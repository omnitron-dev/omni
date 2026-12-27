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
  | LiveQuote & { action: 'create'; body: string }
  | { id: number; version: number } & (
    | { action: 'reply'; body: string }
    | { action: 'resolve' | 'reopen' }
    | LiveQuote & { action: 'reattach' }
  )
);

export type LiveDiscussionResult = { success: true; id: number; version: number } | { success: false; conflict: true };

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
  | { type: 'changed' | 'discussions' | 'denied' | 'closed' }
  | { type: 'presence'; peers: readonly LiveSelectionPeer[] }
);

/** Cross-instance invalidations contain only opaque identifiers. */
export type LiveEditSignal = { origin: string } & (
  | { type: 'changed' | 'discussions'; document: string }
  | { type: 'denied'; author: string; document?: string }
);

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
  /** Stable identity shared by all instances serving the same document corpus. */
  corpusId: string;
  /** Connection owned by the application's TitanDatabaseModule. Defaults to default. */
  connectionName?: string;
  /** Share the same bus (or bridged channel) among all writers and subscribers. */
  bus?: LiveEditBus;
  /** Share transient positions on a separate, trusted Titan Events channel. */
  shareSelections?: boolean;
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
  listLiveDiscussions(cursor: LiveDiscussionCursor): Promise<LiveDiscussionPage>;
  getLiveDiscussion(key: LiveDiscussionKey): Promise<LiveDiscussion | null>;
  writeLiveDiscussion(input: LiveDiscussionWrite): Promise<LiveDiscussionResult>;
  subscribeLiveEdits(input: LiveEditSubscription & { docId: string }): Promise<LiveEditSubscription>;
  updateLiveSelection(input: LiveSelectionUpdate): Promise<LiveSelectionResult>;
  unsubscribeLiveEdits(input: LiveEditSubscription): Promise<{ success: true }>;
  getSymbolContract(symbol: string): Promise<SymbolContract | null>;
  getTheoremGraph(): Promise<TheoremGraphData>;
  saveLiveEdit(payload: LiveEditPayload): Promise<LiveEditResult>;
}
