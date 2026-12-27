import type { LiveWorkflowAction } from '../types.js';

export interface WorkflowRow {
  stage_record?: string | null;
  corpus: string;
  path: string;
  version: number;
  revision: number;
  hash: string;
  action: LiveWorkflowAction;
  author: string;
  created_at: number;
  operation_id: string;
  request_hash: string;
  note: string | null;
  submitted_by: string | null;
  reviewed_by: string | null;
}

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
  /** Last revision projected into the open suggestions, from migration 005. */
  suggestion_revision?: number | null;
}

export type RevisionRow = Omit<DocumentRow, 'origin' | 'seed' | 'discussion_revision' | 'suggestion_revision'>;

export interface SuggestionRow {
  corpus: string;
  path: string;
  id: number;
  author: string;
  created_at: number;
  created_revision: number;
  status: 'open' | 'accepted' | 'rejected' | 'detached';
  original_offset: number;
  start_offset: number | null;
  end_offset: number | null;
  quote: string;
  patch: string;
  reviewer: string | null;
  reviewed_at: number | null;
  reviewed_revision: number | null;
}

export interface SuggestionActionRow {
  corpus: string;
  path: string;
  author: string;
  operation_id: string;
  suggestion_id: number;
  request_hash: string;
  revision: number;
}

export interface DiscussionRow {
  mentions?: string | null;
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
  mentions?: string | null;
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

export interface NotificationRow {
  corpus: string;
  path: string;
  recipient: string;
  id: number;
  thread_id: number;
  version: number;
  kind: 'mention' | 'reply';
  seen: number;
}

/** One durable pointer per delivery. Discussion read state stays in the
 * original notification row and is shared with the document view. */
export interface InboxRow {
  corpus: string;
  recipient: string;
  position: number;
  id: string;
  path: string;
  document_hash: string;
  notification_id: number | null;
  workflow_version: number | null;
  workflow_seen: number | null;
}

export interface ReminderTask {
  corpus: string;
  path: string;
  recipient: string;
  stage_id: string;
  round: number;
  version: number;
  remind_at: number;
  ready_at: number;
  due_at: number;
}

export interface ReminderDelivery {
  corpus: string;
  path: string;
  recipient: string;
  stage_id: string;
  round: number;
  workflow_version: number;
  workflow_seen: number;
  sent_at: number;
  document_hash: string;
  position: number;
  id: string;
}

export interface EscalationTask {
  corpus: string;
  path: string;
  stage_id: string;
  round: number;
  version: number;
  escalate_at: number;
  ready_at: number;
  due_at: number;
}

export interface LumenAuthoringDatabase {
  lumen_review_rebalance: { corpus: string; path: string; version: number; ready_at: number; lease: string | null };
  lumen_reviewer_load: { corpus: string; reviewer: string; outstanding: number; active: number };
  lumen_review_routes: {
    corpus: string;
    ordinal: number;
    template_id: string;
    definition: string;
    created_by: string;
    created_at: number;
    request_hash: string;
  };
  lumen_publication_locks: { corpus: string };
  lumen_publications: { corpus: string; path: string; version: number; bytes: number };
  lumen_publication_ids: { corpus: string; path: string; kind: 'document' | 'theorem'; id_hash: string };
  lumen_workflow_events: WorkflowRow;
  lumen_documents: DocumentRow;
  lumen_document_revisions: RevisionRow;
  lumen_document_ranges: RangeRow;
  lumen_suggestions: SuggestionRow;
  lumen_suggestion_actions: SuggestionActionRow;
  lumen_discussions: DiscussionRow;
  lumen_discussion_actions: DiscussionActionRow;
  lumen_notifications: NotificationRow;
  lumen_inbox: InboxRow;
  lumen_reminder_tasks: ReminderTask;
  lumen_reminder_deliveries: ReminderDelivery;
  lumen_escalation_tasks: EscalationTask;
  lumen_escalation_deliveries: ReminderDelivery;
  lumen_escalation_fences: { corpus: string; generation: string };
  lumen_inbox_heads: { corpus: string; recipient: string; position: number };
}
