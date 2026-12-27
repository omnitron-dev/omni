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
}

export type RevisionRow = Omit<DocumentRow, 'origin' | 'seed'>;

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
}
