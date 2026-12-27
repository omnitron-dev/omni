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
  getSymbolContract(symbol: string): Promise<SymbolContract | null>;
  getTheoremGraph(): Promise<TheoremGraphData>;
  saveLiveEdit(payload: LiveEditPayload): Promise<LiveEditResult>;
}
