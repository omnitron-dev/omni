import type { LumenDocumentAst, LumenTextRange } from '@omnitron-dev/lumen-ast';

export type MathEnvType =
  | 'axiom'
  | 'theorem'
  | 'definition'
  | 'lemma'
  | 'proposition'
  | 'corollary'
  | 'proof'
  | 'remark'
  | 'example'
  | 'hypothesis';

/** Reuse a fingerprint only for equivalent statements, including hypotheses. */
export interface CorpusMathClaim {
  readonly objectId: string;
  readonly scope: string;
  readonly fingerprint: string;
}

/** All premises are required in the conclusion's scope. An empty set declares a foundation. */
export interface CorpusMathProof {
  readonly id: string;
  readonly premises: readonly CorpusMathClaim[];
}

export interface CorpusMathPublication {
  readonly claim: CorpusMathClaim;
  readonly edition: string;
  readonly span: LumenTextRange;
  readonly proofs: readonly CorpusMathProof[];
}

/** One publication at a document-local anchor. Its ID is independent of the source offsets. */
export interface CorpusMathOccurrence extends CorpusMathPublication {
  readonly id: string;
  readonly docId: string;
  readonly locale?: string;
  readonly anchor: string;
}

export interface CorpusMathSupport {
  readonly supported: boolean;
  readonly alternatives: readonly {
    readonly occurrenceId: string;
    readonly proofId: string;
    readonly missing: readonly CorpusMathClaim[];
  }[];
}

export interface CorpusMathObject {
  id: string;
  type: MathEnvType | string;
  title?: string;
  docId?: string;
  number?: string;
  status?: 'verified' | 'draft' | 'unverified';
  dependsOn?: string[];
  proves?: string[];
  publication?: CorpusMathPublication;
}

export interface CorpusHeader {
  id: string;
  title: string;
  depth: number;
}

export interface CorpusDocumentRelations {
  dependsOn?: string[];
  proves?: string[];
  seeAlso?: string[];
  relatesTo?: string[];
}

export interface CorpusDocument {
  id: string;
  path: string;
  title: string;
  locale?: string;
  hash: string;
  anchors: string[];
  mathObjects: CorpusMathObject[];
  backlinks: string[];
  relations?: CorpusDocumentRelations;
  ast?: LumenDocumentAst;
  routePath?: string;
  frontmatter?: Record<string, unknown>;
  headers?: CorpusHeader[];
}

export interface AnchorResolutionResult {
  resolved: boolean;
  targetDocId?: string;
  anchor?: string;
}

export interface LinkResolutionResult {
  resolved: boolean;
  targetDocId?: string;
}

export interface OutdatedTranslation {
  locale: string;
  canonicalId: string;
}
