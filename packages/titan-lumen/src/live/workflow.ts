import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveEditActor, LiveReviewerPage, LiveReviewerQuery, LiveWorkflow, LiveWorkflowCursor, LiveWorkflowKey,
  LiveWorkflowPage, LiveWorkflowResult, LiveWorkflowTemplate, LiveWorkflowWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { readableBy } from './mentions.js';
import { recordWorkflowNotifications } from './notification-center.js';
import { reservePublication } from './publication-index.js';
import { OPERATION_ID } from './range.js';
import { ReviewContext, type ReviewSource } from './review-context.js';
import { analyticsBoundary, workflowEvent } from './review-analytics.js';
import { scheduleReviewReminder } from './reminders.js';
import { scheduleRebalance, type RebalanceGuard } from './rebalance-queue.js';
import { contributors, directory } from './reviewers.js';
import { acceptsWork, ReviewCapacityConflict, reviewerLoad, updateReviewerLoad } from './reviewer-load.js';
import { emptyStages, matchesRoles, MAX_GROUP, policyId, templateChoices, validAssignments } from './routes.js';
import {
  advanceRound, beginRound, canDelegate, canReassign, currentReviewers, matchesAssignment, MAX_DECISIONS, mayMergeVote,
  roundMembers, seats, stageRecord, type StageRecord,
} from './stages.js';
import { asRevision, validPath } from './revisions.js';
import type { LumenAuthoringDatabase, WorkflowRow } from './schema.js';
import { currentStatus, events, frozen, privileges, requestHash, resultingStatus, verifyDecision } from './workflow-policy.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Outcome = { result: LiveWorkflowResult; delivery?: string[] };
const conflict: Outcome = { result: { success: false, conflict: true } };
class PublicationConflict extends Error {}
const MAX_VERSION = 2_147_483_647;
const RECIPIENT_LIMIT = 64;

export function validateWorkflow(input: LiveWorkflowKey, kind: 'get' | 'list' | 'write') {
  const keys = kind === 'get' ? [] : kind === 'list' ? ['beforeVersion', 'limit'] :
    ['action', 'note', 'operationId', 'version', 'baseHash', 'baseRevision', 'reviewerIds', 'reviewPolicy',
      'templateId', 'stageId', 'reviewerId', 'previousReviewerId'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    Object.keys(input).some(key => key !== 'docId' && !keys.includes(key))) throw Errors.badRequest('Invalid workflow request');
  if (kind === 'list') {
    const { limit = 20, beforeVersion = MAX_VERSION } = input as LiveWorkflowCursor;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(beforeVersion) || beforeVersion < 1 || beforeVersion > MAX_VERSION)
      throw Errors.badRequest('Invalid workflow cursor');
  } else if (kind === 'write') {
    const { action, operationId, baseRevision, baseHash, note, version } = input as LiveWorkflowWrite;
    if (typeof action !== 'string' || !Object.hasOwn(resultingStatus, action) || !validAssignments(input as LiveWorkflowWrite) ||
      !Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof baseHash !== 'string' || !DIGEST.test(baseHash) ||
      !Number.isSafeInteger(version) || version < 0 || version >= MAX_VERSION ||
      typeof operationId !== 'string' || !OPERATION_ID.test(operationId) ||
      (note !== undefined && (typeof note !== 'string' || note.length > 2000 || !note.trim() || !note.isWellFormed() || note.includes('\0'))) ||
      ((action === 'requestChanges' || action === 'delegate') && !note?.trim()))
      throw Errors.badRequest('Invalid workflow action or review note');
  }
}

/** The document row is the lock shared by all text and workflow writes.
 * Workflow versions count decisions independently of text revisions. */
export class Workflow extends ReviewContext {
  // One RPC owns this context. A directory lookup can cross a commit, so
  // reuse measurements only for the exact, reverified source hash.
  private preview?: { hash: string; choices: LiveWorkflowTemplate[] };

  protected async state(tx: Tx, source: ReviewSource): Promise<{ state: LiveWorkflow; round?: StageRecord; decisions: WorkflowRow[] }> {
    const { corpus, path, author, roles, workflow } = this.session;
    const rows = events(tx, corpus, path);
    const decisions = await rows.selectAll().limit(MAX_DECISIONS).execute();
    const latest = decisions[0];
    if (latest) verifyDecision(decisions, 0);
    const status = currentStatus(latest, source.revision, source.hash);
    const published = latest && await rows.where('action', '=', 'publish').select('revision').limit(1).executeTakeFirst();
    const publishedRevision = published ? Number(published.revision) : null;
    const submittedBy = status === 'draft' ? null : latest!.submitted_by;
    const reviewedBy = status === 'draft' ? null : latest!.reviewed_by;
    const round = status === 'draft' ? undefined : stageRecord(latest!.stage_record, workflow);
    const active = round?.stages.find(stage => stage.status === 'current');
    const aligned = round ? round.policy === policyId(workflow!, round.templateId) : !workflow?.stages && !workflow?.templates;
    const reset = status === 'draft' || (status === 'changesRequested' && !aligned);
    const rights = privileges(workflow, roles);
    const submit = rights.author && workflow?.templates?.length !== 0 && (status === 'draft' || status === 'changesRequested');
    let templates: LiveWorkflowTemplate[] | undefined;
    if ((reset || submit) && workflow?.templates?.length) {
      if (this.preview?.hash !== source.hash)
        this.preview = { hash: source.hash, choices: templateChoices(workflow, source.content, path)! };
      templates = this.preview.choices;
    }
    const first = templates?.[0];
    const templateId = reset ? first?.id : round?.templateId;
    const templateLabel = reset ? first?.label : round?.templateLabel;
    const branch = reset ? first?.branch : round?.branch;
    const stages = reset ? first?.stages ?? (workflow?.stages && emptyStages(workflow.stages)) : round?.stages;
    const reviewPolicy = reset ? first?.reviewPolicy ?? policyId(workflow!) : round?.policy;
    const edit = rights.author && !frozen(status);
    const review = status === 'submitted' && rights.reviewer && submittedBy !== author && aligned &&
      (!round || (!!active && currentReviewers(active).includes(author) && matchesRoles(workflow!, active.id, roles, templateId))) &&
      !(await contributors(tx, this.session, publishedRevision ?? 0, [author])).has(author);
    return { round, decisions, state: {
      docId: path, headRevision: source.revision, headHash: source.hash, version: latest?.version ?? 0,
      ...(templateId && { templateId, templateLabel }),
      ...(branch && { branch }), ...(submit && templates && { templates }),
      status, submittedBy, reviewedBy, publishedRevision, ...(stages && { stages, reviewPolicy }),
      capabilities: {
        edit, suggest: rights.comment, decide: edit, comment: rights.comment,
        submit,
        approve: review, requestChanges: review, withdraw: rights.author && frozen(status),
        ...(stages && { reassign: !!round && aligned && rights.author && status === 'submitted' && canReassign(round, latest!.version) }),
        ...(workflow?.allowDelegation && { delegate: !!round && review && canDelegate(round, decisions, author) }),
        publish: aligned && rights.publisher && status === 'approved' && !!reviewedBy && !!submittedBy && reviewedBy !== submittedBy,
      },
    } };
  }

  protected async snapshot() {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      return { ...await this.state(tx, source), source };
    });
  }

  async get(): Promise<LiveWorkflow> {
    const { state, round } = await this.snapshot();
    let result = state;
    if (round && (state.capabilities.approve || state.capabilities.publish)) {
      const required = round.stages.flatMap(seats).filter(s => state.capabilities.publish
        ? s.status === 'approved' : s.reviewerId === this.session.author).map(s => s.reviewerId!);
      const allowed = await this.resolve(round, required).catch(() => undefined);
      // A withdrawal, change of assignment or even a replacement with a
      // private document may have committed during the directory lookup.
      const fresh = await this.snapshot();
      const unchangedSeat = state.capabilities.approve && fresh.state.capabilities.approve &&
        mayMergeVote(fresh.decisions, state.version, this.session.author);
      if ((fresh.state.version !== state.version && !unchangedSeat) || fresh.state.headRevision !== state.headRevision ||
        fresh.state.headHash !== state.headHash || allowed?.length !== required.length ||
        !allowed.every(readableBy(this.session, fresh.source.content))) {
        fresh.state.capabilities.approve = fresh.state.capabilities.requestChanges = fresh.state.capabilities.publish = false;
        if (fresh.state.capabilities.delegate) fresh.state.capabilities.delegate = false;
      }
      result = fresh.state;
    }
    return result;
  }

  async reviewers({ docId, stageId, templateId, purpose, query = '', limit = 20 }: LiveReviewerQuery): Promise<LiveReviewerPage> {
    const canSelect = (state: LiveWorkflow) => {
      if (purpose === 'delegate') return state.capabilities.delegate && templateId === state.templateId &&
        state.stages?.some(s => s.status === 'current' && s.id === stageId);
      return state.capabilities.submit
        ? (state.templates ? state.templates.find(t => t.id === templateId)?.stages
          : templateId === undefined ? state.stages : undefined)?.some(s => s.id === stageId)
        : state.capabilities.reassign && templateId === state.templateId &&
          state.stages?.some(s => s.id === stageId && s.version === null);
    };
    const before = await this.snapshot();
    if (!canSelect(before.state)) throw Errors.notFound('Reviewer directory');
    // An authenticated participant can still have lost their assignment or
    // directory membership. Guard both sides of an asynchronous search.
    const delegator = async () => (await this.resolve(before.round!, [this.session.author]))[0];
    if (purpose) {
      const actor = await delegator();
      if (!actor || !readableBy(this.session, before.source.content)(actor)) throw Errors.notFound('Reviewer directory');
    }
    const candidates = await directory(this.session, stageId, query, limit, undefined, templateId, purpose);
    const verified = purpose ? await delegator() : undefined;
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      const { state, round, decisions } = await this.state(tx, source);
      if (!canSelect(state) || (purpose && (before.state.version !== state.version || !verified ||
        !readableBy(this.session, source.content)(verified)))) throw Errors.notFound('Reviewer directory');
      const excluded = await contributors(tx, this.session, state.publishedRevision ?? 0, candidates.map(c => c.userId));
      excluded.add(this.session.author);
      if (purpose) {
        excluded.add(state.submittedBy!);
        for (const id of roundMembers(round!, decisions)) excluded.add(id);
      } else if (state.capabilities.reassign) {
        excluded.add(state.submittedBy!);
        for (const s of state.stages!.flatMap(seats)) excluded.add(s.reviewerId!);
      }
      const limits = candidates.filter(c => c.maxOpenReviews !== undefined).map(c => c.userId);
      const load = await reviewerLoad(tx, this.session.corpus, limits);
      const targets = candidates.filter(c => !excluded.has(c.userId) && acceptsWork(c, load.get(c.userId)))
        .filter(readableBy(this.session, source.content))
        .map(({ userId }) => ({ userId }));
      return { docId, stageId, ...(templateId && { templateId }), ...(purpose && { purpose }),
        reviewPolicy: policyId(this.session.workflow!, templateId),
        headRevision: source.revision, headHash: source.hash,
        version: state.version, targets };
    });
  }

  private async resolve(round: StageRecord, ids: readonly string[], purpose?: 'delegate') {
    const actors = await Promise.all(round.stages.flatMap(stage => seats(stage)
      .filter(s => ids.includes(s.reviewerId!))
      .map(s => directory(this.session, stage.id, '', 1, s.reviewerId!, round.templateId, purpose))));
    return actors.flat();
  }

  async list({ docId, beforeVersion, limit = 20 }: LiveWorkflowCursor, mode: 'events' | 'rounds' = 'events'): Promise<LiveWorkflowPage> {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = events(tx, this.session.corpus, docId);
      if (beforeVersion !== undefined) query = query.where('version', '<', beforeVersion);
      const rows = await query.selectAll().limit(limit + MAX_DECISIONS - 1).execute();
      if (mode === 'rounds' && beforeVersion === undefined) currentStatus(rows[0], source.revision, source.hash);
      const end = mode === 'rounds' ? analyticsBoundary(rows, limit, beforeVersion !== undefined) : limit;
      const hashes = new Map([[source.revision, source.hash]]);
      const count = await this.authorizePage(tx, source, [], rows.slice(0, end).map(row => [Number(row.revision)]),
        (text, revision) => hashes.set(revision, sha256(text)));
      const verified = new Set<number>();
      for (let i = 0; i < count; i++) {
        const row = rows[i]!;
        verifyDecision(rows, i, verified);
        if (row.hash !== hashes.get(Number(row.revision))) throw new Error('Workflow history snapshot mismatch');
      }
      return { docId, more: rows.length > count,
        events: rows.slice(0, count).map(row => workflowEvent(row, this.session.workflow)) };
    });
  }

  /** Never call an application directory with a DB lock held or on a
   * transaction retry. Recheck the exact head and authority after resolving. */
  private async prepare(input: LiveWorkflowWrite) {
    const { author, workflow } = this.session;
    const { state, round, decisions, source } = await this.snapshot();
    const { action, templateId } = input;
    const { version } = state;
    if (version >= MAX_VERSION || state.headRevision !== input.baseRevision ||
      state.headHash !== input.baseHash || !state.capabilities[action]) return undefined;
    if (version !== input.version && ((action !== 'approve' && action !== 'requestChanges') ||
      !mayMergeVote(decisions, input.version, author))) return undefined;
    let next: StageRecord | undefined;
    if (action === 'submit') {
      if (input.reviewPolicy !== policyId(workflow!, templateId)) return undefined;
      if (workflow!.stages || workflow!.templates) {
        const branch = state.templates?.find(t => t.id === templateId)?.branch;
        next = beginRound(workflow!, input.reviewerIds ?? [], author, version + 1, 0, templateId, branch);
        if (!next) return undefined;
      } else if (input.reviewerIds) return undefined;
    } else if (round) {
      if (action === 'delegate') {
        if (roundMembers(round, decisions).has(input.reviewerId!)) return undefined;
        const [actor] = await this.resolve(round, [author]);
        if (!actor || !readableBy(this.session, source.content)(actor)) return undefined;
      }
      next = advanceRound(round, input, author, version + 1, 0);
      if (!next || next.stages.flatMap(seats).some(s => s.reviewerId === state.submittedBy)) return undefined;
    }
    // A partial vote advances the document workflow without assigning a
    // second task to peers who are already reviewing the same text.
    const current = next?.stages.flatMap(seats).filter(s =>
      s.status === 'current' && (s.activeSince ?? next.activeSince) === version + 1).map(s => s.reviewerId!) ?? [];
    const required = next?.stages.flatMap(seats).filter(slot =>
      action === 'submit' || (action === 'publish' && slot.status === 'approved') ||
      slot.reviewerId === input.reviewerId || slot.version === version + 1).map(s => s.reviewerId!) ?? [];
    const assignments = next ? (await this.resolve(next, [...required, ...current],
      action === 'delegate' ? action : undefined))
      .filter(readableBy(this.session, source.content)) : [];
    const admitted = new Set(assignments.map(actor => actor.userId));
    if (!required.every(id => admitted.has(id))) return undefined;
    const active = current.filter(id => admitted.has(id));
    const activated = next?.stages.find(s => s.status === 'current');
    if (action === 'approve' && activated && current.length && active.length < (activated.quorum ?? 1)) return undefined;
    const audience = await this.audience({ ...input, version }, RECIPIENT_LIMIT - active.length);
    if (action === 'delegate') {
      const [verified] = await this.resolve(round!, [author]);
      if (!verified || !readableBy(this.session, source.content)(verified)) return undefined;
      assignments.push(verified);
    }
    return { version, active, assignments, audience, next };
  }

  private async audience(input: LiveWorkflowWrite, limit: number): Promise<LiveEditActor[]> {
    const { corpus, author, workflow } = this.session;
    const resolve = workflow!.resolveRecipients;
    if (!resolve) return [];
    let actors: readonly LiveEditActor[];
    try {
      actors = await resolve({ corpusId: corpus, author, docId: input.docId, version: input.version + 1,
        action: input.action, revision: input.baseRevision, hash: input.baseHash, limit });
    } catch {
      throw Errors.unavailable('Workflow directory unavailable');
    }
    if (!Array.isArray(actors) || actors.length > limit) throw Errors.unavailable('Invalid workflow directory response');
    const recipients = new Map<string, LiveEditActor>();
    for (const actor of actors) {
      if (!actor || typeof actor.userId !== 'string' || !actor.userId || actor.userId.length > 256 || actor.userId === author ||
        !actor.userId.isWellFormed() || actor.userId.includes('\0') || !Array.isArray(actor.roles) ||
        actor.roles.some((role: unknown) => typeof role !== 'string')) continue;
      recipients.set(actor.userId, { userId: actor.userId, roles: [...actor.roles] });
    }
    return [...recipients.values()];
  }

  async write(input: LiveWorkflowWrite, limits: { maxEntries: number; maxBytes: number }, guard?: RebalanceGuard): Promise<Outcome> {
    const scheduler = this.session.workflow?.rebalance?.actorId;
    if (guard ? scheduler !== this.session.author || input.action !== 'reassign' : scheduler === this.session.author)
      return conflict;
    // Only approvals by *other* members of the very same group can make
    // prepare obsolete and still permit this vote. Each retry consumes at
    // least one seat, so this loop is bounded even under sustained writes.
    for (let i = 0; i < MAX_GROUP; i++) {
      const outcome = await this.writeOnce(input, limits, guard);
      if (outcome) return outcome;
    }
    return conflict;
  }

  private async writeOnce(input: LiveWorkflowWrite, limits: { maxEntries: number; maxBytes: number }, guard?: RebalanceGuard) {
    const { corpus, path, author, workflow, roles } = this.session;
    const { version, operationId, baseRevision, baseHash, action, note = null } = input;
    const command = { corpus, path, author, operation_id: operationId,
      revision: baseRevision, hash: baseHash, action, note };
    const plan = await this.prepare(input);
    if (guard && (!plan || guard.signal.aborted || !await guard.confirm())) return conflict;
    return withTransactionRetry(this.db, async (tx): Promise<Outcome | undefined> => {
      let source = await this.source(tx, true);
      if (!source.stored) {
        if (!plan || action !== 'submit' || version !== 0 || baseRevision !== 0 || baseHash !== source.hash ||
          !privileges(workflow, roles).author || !plan.assignments.every(readableBy(this.session, source.content))) return conflict;
        source = await this.claim(tx, source);
      }
      const prior = await events(tx, corpus, path).where('author', '=', author).where('operation_id', '=', operationId)
        .selectAll().executeTakeFirst();
      if (prior) {
        const rows = await events(tx, corpus, path).where('version', '<=', prior.version)
          .selectAll().limit(MAX_DECISIONS).execute();
        if (prior.request_hash !== requestHash({ ...command, version: prior.version, stage_record: prior.stage_record }) ||
          !matchesAssignment(prior, input, rows[1])) return conflict;
        let expected = source.hash;
        await this.authorizePage(tx, source, [baseRevision], [], text => { expected = sha256(text); });
        if (expected !== baseHash) throw new Error('Workflow acknowledgement snapshot mismatch');
        verifyDecision(rows, 0);
        return { result: { success: true, version: prior.version, status: currentStatus(prior, baseRevision, baseHash) } };
      }
      if (!plan || baseRevision !== source.revision || baseHash !== source.hash) return conflict;
      const { state, decisions, round } = await this.state(tx, source);
      if (!state.capabilities[action]) return conflict;
      if (state.version !== plan.version) {
        if ((action === 'approve' || action === 'requestChanges') && mayMergeVote(decisions, version, author))
          return undefined;
        return conflict;
      }
      const { active, assignments, audience } = plan;
      if (!assignments.every(readableBy(this.session, source.content)) ||
        (await contributors(tx, this.session, state.publishedRevision ?? 0, assignments.map(s => s.userId))).size) return conflict;
      const snapshot = await tx.selectFrom('lumen_document_revisions').selectAll().where('corpus', '=', corpus)
        .where('path', '=', path).where('revision', '=', baseRevision).executeTakeFirstOrThrow();
      if (asRevision(snapshot).hash !== source.hash) throw new Error('Workflow snapshot differs from the edited document');
      await updateReviewerLoad(tx, corpus, round?.stages, plan.next?.stages, assignments);
      // Both load rows are now locked. Abort the whole transaction if
      // another document absorbed the imbalance during directory lookup.
      if (guard && (guard.signal.aborted || !await guard.verify(tx))) throw new ReviewCapacityConflict();
      // Start a deadline at activation, after any directory or lock wait.
      const now = Date.now(), sequence = state.version + 1;
      const next = !plan.next ? undefined : action === 'submit'
        ? beginRound(workflow!, input.reviewerIds!, author, sequence, now, input.templateId,
          state.templates?.find(t => t.id === input.templateId)?.branch)
        : advanceRound(round!, input, author, sequence, now);
      if (plan.next && !next) throw new ReviewCapacityConflict();
      const receipt = { ...command, version: sequence, ...(next && { stage_record: JSON.stringify(next) }) };
      const row: WorkflowRow = {
        ...receipt, request_hash: requestHash(receipt), created_at: now,
        submitted_by: action === 'submit' ? author : state.submittedBy,
        reviewed_by: action === 'approve' || action === 'requestChanges' ? author : action === 'publish' ? state.reviewedBy : null,
      };
      await tx.insertInto('lumen_workflow_events').values(row).execute();
      if (round || next) await scheduleRebalance(tx, corpus, path, sequence, next, now, workflow);
      await scheduleReviewReminder(tx, { corpus, path, version: sequence, now, stages: next?.stages, first: next?.first });
      if (action === 'publish' && !await reservePublication(tx, { ...limits, corpus, path,
        version: row.version, content: snapshot.content })) throw new PublicationConflict();
      const recipients = audience.filter(readableBy(this.session, source.content)).map(actor => actor.userId);
      recipients.push(...active);
      const delivery = await recordWorkflowNotifications(tx, { corpus, path, author, version: row.version,
        revision: baseRevision, action, createdAt: row.created_at }, recipients);
      if (guard?.signal.aborted) throw new ReviewCapacityConflict();
      return { result: { success: true, version: row.version, status: currentStatus(row, baseRevision, baseHash) }, delivery };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 }).catch(error => {
      if (error instanceof ReviewCapacityConflict) return conflict;
      if (error instanceof PublicationConflict) return { result: { success: false, conflict: true, publicationBlocked: true } } as const;
      throw error;
    });
  }
}
