export interface DocumentRow {
  corpus: string;
  path: string;
  revision: number;
  content: string;
  bytes: number;
  hash: string;
  access: string;
  updated: string;
  author: string;
  origin: 'disk' | 'created';
  seed: string;
  /** Last document revision projected into the anchor index, from migration 004. */
  discussion_revision?: number | null;
}

export type RevisionRow = Omit<DocumentRow, 'origin' | 'seed' | 'discussion_revision'>;

export interface DiscussionRow {
  corpus: string;
  path: string;
  id: number;
  version: number;
  author: string;
  created_at: number;
  updated_at: number;
  body: string;
  resolved: number;
  reply_count: number;
  created_revision: number;
  anchor_revision: number;
  quote: string;
  start_offset: number | null;
  end_offset: number | null;
}

export interface DiscussionActionRow {
  corpus: string;
  path: string;
  thread_id: number;
  version: number;
  author: string;
  operation_id: string;
  request_hash: string;
  revision: number;
  anchor_revision: number;
  created_at: number;
  reply: string | null;
}

export interface RangeRow {
  corpus: string;
  path: string;
  revision: number;
  author: string;
  operation_id: string;
  start_offset: number;
  end_offset: number;
  request_hash: string;
  restored_from?: number | null;
}

export interface LumenAuthoringDatabase {
  lumen_documents: DocumentRow;
  lumen_document_revisions: RevisionRow;
  lumen_document_ranges: RangeRow;
  lumen_discussions: DiscussionRow;
  lumen_discussion_actions: DiscussionActionRow;
}
