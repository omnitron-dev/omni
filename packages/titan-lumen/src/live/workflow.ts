import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveEditActor, LiveReviewerPage, LiveReviewerQuery, LiveWorkflow, LiveWorkflowCursor, LiveWorkflowKey,
  LiveWorkflowPage, LiveWorkflowResult, LiveWorkflowWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { readableBy } from './mentions.js';
import { recordWorkflowNotifications } from './notification-center.js';
import { reservePublication } from './publication-index.js';
import { OPERATION_ID } from './range.js';
import { ReviewContext, type ReviewSource } from './review-context.js';
import { contributors, directory } from './reviewers.js';
import {
  advanceRound, beginRound, canReassign, emptyStages, matchesAssignment, matchesRoles, MAX_DECISIONS,
  policyId, stageRecord, validAssignments, type StageRecord,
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
    ['action', 'note', 'operationId', 'version', 'baseHash', 'baseRevision', 'reviewerIds', 'reviewPolicy', 'stageId', 'reviewerId'];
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
      (action === 'requestChanges' && !note?.trim())) throw Errors.badRequest('Invalid workflow action or review note');
  }
}

/** The document row is the lock shared by all text and workflow writes.
 * Workflow versions count decisions independently of text revisions. */
export class Workflow extends ReviewContext {
  private async state(tx: Tx, source: ReviewSource): Promise<{ state: LiveWorkflow; round?: StageRecord }> {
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
    const round = status === 'draft' ? undefined : stageRecord(latest!.stage_record);
    const active = round?.stages.find(stage => stage.status === 'current');
    const activePolicy = policyId(workflow!);
    const aligned = round?.policy === activePolicy;
    const reset = status === 'draft' || (status === 'changesRequested' && !aligned);
    const stages = reset ? workflow?.stages && emptyStages(workflow.stages) : round?.stages;
    const reviewPolicy = reset ? activePolicy : round?.policy;
    const rights = privileges(workflow, roles);
    const edit = rights.author && !frozen(status);
    const review = status === 'submitted' && rights.reviewer && submittedBy !== author && aligned &&
      (!round || (active?.reviewerId === author && matchesRoles(workflow!, active.id, roles))) &&
      !(await contributors(tx, this.session, publishedRevision ?? 0, [author])).has(author);
    return { round, state: {
      docId: path, headRevision: source.revision, headHash: source.hash, version: latest?.version ?? 0,
      status, submittedBy, reviewedBy, publishedRevision, ...(stages && { stages, reviewPolicy }),
      capabilities: {
        edit, suggest: rights.comment, decide: edit, comment: rights.comment,
        submit: rights.author && (status === 'draft' || status === 'changesRequested'),
        approve: review, requestChanges: review, withdraw: rights.author && frozen(status),
        ...(stages && { reassign: !!round && aligned && rights.author && status === 'submitted' && canReassign(round, latest!.version) }),
        publish: aligned && rights.publisher && status === 'approved' && !!reviewedBy && !!submittedBy && reviewedBy !== submittedBy,
      },
    } };
  }

  private async snapshot() {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      return { ...await this.state(tx, source), source };
    });
  }

  async get(): Promise<LiveWorkflow> {
    const { state, round } = await this.snapshot();
    if (round && (state.capabilities.approve || state.capabilities.publish)) {
      const required = round.stages.filter(stage => state.capabilities.publish || stage.status === 'current');
      const allowed = await this.resolve(required).catch(() => undefined);
      // A withdrawal, change of assignment or even a replacement with a
      // private document may have committed during the directory lookup.
      const fresh = await this.snapshot();
      if (fresh.state.version !== state.version || fresh.state.headRevision !== state.headRevision ||
        fresh.state.headHash !== state.headHash || !allowed?.every(readableBy(this.session, fresh.source.content))) {
        fresh.state.capabilities.approve = fresh.state.capabilities.requestChanges = fresh.state.capabilities.publish = false;
      }
      return fresh.state;
    }
    return state;
  }

  async reviewers({ docId, stageId, query = '', limit = 20 }: LiveReviewerQuery): Promise<LiveReviewerPage> {
    const canSelect = (state: LiveWorkflow) => state.stages?.some(s => s.id === stageId &&
      (state.capabilities.submit || (state.capabilities.reassign && s.version === null)));
    const before = await this.snapshot();
    if (!canSelect(before.state)) throw Errors.notFound('Reviewer directory');
    const candidates = await directory(this.session, stageId, query, limit);
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      const { state } = await this.state(tx, source);
      if (!canSelect(state)) throw Errors.notFound('Reviewer directory');
      const excluded = await contributors(tx, this.session, state.publishedRevision ?? 0, candidates.map(c => c.userId));
      excluded.add(this.session.author);
      if (state.capabilities.reassign) {
        excluded.add(state.submittedBy!);
        for (const s of state.stages!) excluded.add(s.reviewerId!);
      }
      const targets = candidates.filter(c => !excluded.has(c.userId)).filter(readableBy(this.session, source.content))
        .map(({ userId }) => ({ userId }));
      return { docId, stageId, reviewPolicy: state.reviewPolicy, headRevision: source.revision, headHash: source.hash,
        version: state.version, targets };
    });
  }

  private async resolve(stages: StageRecord['stages']): Promise<LiveEditActor[] | undefined> {
    const actors = await Promise.all(stages.map(stage => directory(this.session, stage.id, '', 1, stage.reviewerId!)));
    return actors.every(result => result.length === 1) ? actors.flat() : undefined;
  }

  async list({ docId, beforeVersion, limit = 20 }: LiveWorkflowCursor): Promise<LiveWorkflowPage> {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = events(tx, this.session.corpus, docId);
      if (beforeVersion !== undefined) query = query.where('version', '<', beforeVersion);
      const rows = await query.selectAll().limit(limit + MAX_DECISIONS - 1).execute();
      const hashes = new Map([[source.revision, source.hash]]);
      const count = await this.authorizePage(tx, source, [], rows.slice(0, limit).map(row => [Number(row.revision)]),
        (text, revision) => hashes.set(revision, sha256(text)));
      const verified = new Set<number>();
      for (let i = 0; i < count; i++) {
        const row = rows[i]!;
        verifyDecision(rows, i, verified);
        if (row.hash !== hashes.get(Number(row.revision))) throw new Error('Workflow history snapshot mismatch');
      }
      return { docId, more: rows.length > count, events: rows.slice(0, count).map(row => ({
        ...(row.stage_record && { stages: stageRecord(row.stage_record)!.stages }),
        version: row.version, action: row.action, author: row.author, revision: Number(row.revision),
        hash: row.hash, note: row.note, createdAt: Number(row.created_at),
      })) };
    });
  }

  /** Never call an application directory with a DB lock held or on a
   * transaction retry. Recheck the exact head and authority after resolving. */
  private async prepare(input: LiveWorkflowWrite) {
    const { author, workflow } = this.session;
    const { state, round } = await this.snapshot();
    if (state.version !== input.version || state.headRevision !== input.baseRevision ||
      state.headHash !== input.baseHash || !state.capabilities[input.action]) return undefined;
    const { action, version } = input;
    let next: StageRecord | undefined;
    if (action === 'submit') {
      if (input.reviewPolicy !== state.reviewPolicy) return undefined;
      if (workflow!.stages) {
        next = beginRound(workflow!, input.reviewerIds ?? [], author, version + 1);
        if (!next) return undefined;
      } else if (input.reviewerIds) return undefined;
    } else if (round) {
      next = advanceRound(round, action, author, version + 1, input.stageId, input.reviewerId);
      if (!next || next.stages.some(s => s.reviewerId === state.submittedBy)) return undefined;
    }
    const current = next?.stages.find(s => s.status === 'current')?.reviewerId;
    const audience = await this.audience(input, RECIPIENT_LIMIT - (current ? 1 : 0));
    const required = next?.stages.filter(stage => action !== 'withdraw' && (action === 'submit' || action === 'publish' ||
      stage.id === input.stageId || stage.reviewerId === current || stage.version === version + 1)) ?? [];
    const assignments = await this.resolve(required);
    if (!assignments) return undefined;
    return { next, current, assignments, audience };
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

  async write(input: LiveWorkflowWrite, limits: { maxEntries: number; maxBytes: number }): Promise<Outcome> {
    const { corpus, path, author, workflow, roles } = this.session;
    const { version, operationId, baseRevision, baseHash, action, note = null } = input;
    const command = { corpus, path, author, operation_id: operationId, version: version + 1,
      revision: baseRevision, hash: baseHash, action, note };
    const plan = await this.prepare(input);
    return withTransactionRetry(this.db, async (tx): Promise<Outcome> => {
      let source = await this.source(tx, true);
      if (!source.stored) {
        if (!plan || action !== 'submit' || version !== 0 || baseRevision !== 0 || baseHash !== source.hash ||
          !privileges(workflow, roles).author || !plan.assignments.every(readableBy(this.session, source.content))) return conflict;
        source = await this.claim(tx, source);
      }
      const prior = await events(tx, corpus, path).where('author', '=', author).where('operation_id', '=', operationId)
        .selectAll().executeTakeFirst();
      if (prior) {
        if (prior.request_hash !== requestHash({ ...command, stage_record: prior.stage_record }) ||
          !matchesAssignment(prior, input)) return conflict;
        let expected = source.hash;
        await this.authorizePage(tx, source, [baseRevision], [], text => { expected = sha256(text); });
        if (expected !== baseHash) throw new Error('Workflow acknowledgement snapshot mismatch');
        verifyDecision(await events(tx, corpus, path).where('version', '<=', prior.version)
          .selectAll().limit(MAX_DECISIONS).execute(), 0);
        return { result: { success: true, version: prior.version, status: currentStatus(prior, baseRevision, baseHash) } };
      }
      if (!plan || baseRevision !== source.revision || baseHash !== source.hash) return conflict;
      const { state } = await this.state(tx, source);
      if (state.version !== version || !state.capabilities[action]) return conflict;
      const { next, current, assignments, audience } = plan;
      if (!assignments.every(readableBy(this.session, source.content)) ||
        (await contributors(tx, this.session, state.publishedRevision ?? 0, assignments.map(s => s.userId))).size) return conflict;
      const snapshot = await tx.selectFrom('lumen_document_revisions').selectAll().where('corpus', '=', corpus)
        .where('path', '=', path).where('revision', '=', baseRevision).executeTakeFirstOrThrow();
      if (asRevision(snapshot).hash !== source.hash) throw new Error('Workflow snapshot differs from the edited document');
      const receipt = { ...command, ...(next && { stage_record: JSON.stringify(next) }) };
      const row: WorkflowRow = {
        ...receipt, request_hash: requestHash(receipt), created_at: Date.now(),
        submitted_by: action === 'submit' ? author : state.submittedBy,
        reviewed_by: action === 'approve' || action === 'requestChanges' ? author : action === 'publish' ? state.reviewedBy : null,
      };
      await tx.insertInto('lumen_workflow_events').values(row).execute();
      if (action === 'publish' && !await reservePublication(tx, { ...limits, corpus, path,
        version: row.version, content: snapshot.content })) throw new PublicationConflict();
      const recipients = audience.filter(readableBy(this.session, source.content)).map(actor => actor.userId);
      if (current) recipients.push(current);
      const delivery = await recordWorkflowNotifications(tx, { corpus, path, author, version: row.version,
        revision: baseRevision, action, createdAt: row.created_at }, recipients);
      return { result: { success: true, version: row.version, status: currentStatus(row, baseRevision, baseHash) }, delivery };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 }).catch(error => {
      if (error instanceof PublicationConflict) return { result: { success: false, conflict: true, publicationBlocked: true } } as const;
      throw error;
    });
  }
}
