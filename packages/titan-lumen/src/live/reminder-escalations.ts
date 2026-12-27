import type { LiveEditActor, LiveWorkflowOptions, LiveWorkflowStage } from '../types.js';
import type { EscalationTask } from './schema.js';
import { reviewerId } from './routes.js';
import { seats } from './stages.js';
import { privileges } from './workflow-policy.js';

const MAX_RECIPIENTS = 16;

export function outstandingVotes(stage: LiveWorkflowStage) {
  if (stage.status !== 'current') return 0;
  const group = seats(stage);
  return Math.max(0, (stage.quorum ?? group.length) - group.filter(slot => slot.status === 'approved').length);
}

export function canReceiveEscalation(policy: LiveWorkflowOptions | undefined, roles: readonly string[], submitter: boolean) {
  if (!policy) return false;
  const grants = privileges(policy, roles);
  return grants.author || (!submitter && grants.publisher);
}

/** Presence on the original submission is not a live grant. Only the
 * application's directory can supply current roles, including the author's. */
export async function escalationAudience(policy: LiveWorkflowOptions, task: EscalationTask & {
  revision: number; hash: string;
}, submittedBy: string, templateId?: string): Promise<LiveEditActor[]> {
  if (!policy.resolveEscalations) throw Error('Escalation directory unavailable');
  const recipients = await policy.resolveEscalations({
    corpusId: task.corpus, docId: task.path, stageId: task.stage_id, ...(templateId && { templateId }),
    version: task.version, revision: Number(task.revision), hash: task.hash, submittedBy,
    dueAt: Number(task.due_at), limit: MAX_RECIPIENTS,
  });
  if (!Array.isArray(recipients) || recipients.length > MAX_RECIPIENTS) throw Error('Unexpected escalation directory size');
  const unique = new Map<string, LiveEditActor>();
  for (const actor of recipients) {
    if (!actor || !reviewerId(actor.userId) || !Array.isArray(actor.roles) ||
      actor.roles.some((role: unknown) => typeof role !== 'string')) throw Error('Invalid escalation directory result');
    const roles = [...new Set<string>(actor.roles)].sort();
    const previous = unique.get(actor.userId);
    if (previous && JSON.stringify(previous.roles) !== JSON.stringify(roles)) throw Error('Inconsistent escalation grants');
    unique.set(actor.userId, { userId: actor.userId, roles });
  }
  return [...unique.values()].filter(({ userId, roles }) => canReceiveEscalation(policy, roles, submittedBy === userId));
}
