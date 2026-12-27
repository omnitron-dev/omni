import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Kysely } from '@omnitron-dev/titan-database';
import type { LiveReviewTemplate, LiveRouteCreate, LiveRouteDesigner, LiveRouteReceipt, LiveWorkflowOptions } from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { ReviewContext } from './review-context.js';
import { validPath } from './revisions.js';
import { allStages, configureStages, MAX_TEMPLATES, reviewerId, stageId } from './routes.js';
import { MAX_DECISIONS } from './stages.js';
import { currentStatus, events, privileges, verifyDecision, workflowRoles } from './workflow-policy.js';
import type { LumenAuthoringDatabase } from './schema.js';

type Store = Kysely<LumenAuthoringDatabase>;
const conflict = { success: false, conflict: true } as const;
// A suspended entry still reserves its identity and ordinal. Keep that
// information local to this policy snapshot and off the public wire.
const reservation = Symbol('lumen.route.reservation');
type CataloguePolicy = LiveWorkflowOptions & {
  [reservation]?: { count: number; digest: string; roles: readonly string[] };
};

function canDesign(policy: LiveWorkflowOptions, roles: readonly string[]) {
  return privileges(policy, roles).author && policy.routeDesigner?.roles.some(r => roles.includes(r));
}

function allowedRoles(policy: LiveWorkflowOptions) {
  return [...new Set(policy.templates!.flatMap(t => allStages(t).flatMap(s => s.roles)))].sort();
}

export function designerFor(policy: CataloguePolicy, roles: readonly string[]): LiveRouteDesigner | undefined {
  if (!canDesign(policy, roles) || !policy.templates?.length) return undefined;
  const scheduling = policy.routeDesigner!.scheduling === true;
  const escalations = scheduling && !!policy.resolveEscalations;
  const reserved = policy[reservation];
  return { scheduling, escalations, reviewerRoles: reserved?.roles ?? allowedRoles(policy),
    ...((reserved?.count ?? policy.templates.length) >= MAX_TEMPLATES && { full: true as const }),
    version: sha256(JSON.stringify([policy.templates, policy.authorRoles, policy.reviewerRoles, policy.publisherRoles,
      policy.routeDesigner, scheduling, escalations, ...(reserved ? [reserved.digest] : [])])) };
}

/** Validate the stored format independently of mutable host grants.
 * A removed pool suspends an otherwise valid definition. Malformed rows
 * still fail verification rather than silently vanishing from history. */
function definition(base: LiveWorkflowOptions, input: LiveReviewTemplate) {
  const template = configureStages({ ...base, templates: [input] }, workflowRoles).templates![0]!;
  for (const path of [template.stages, template.branch?.otherwise]) {
    if (path && new Set(path.map(s => s.label.toLowerCase())).size !== path.length)
      throw new TypeError('Duplicate stage label');
  }
  return template;
}

function eligible(base: LiveWorkflowOptions, template: LiveReviewTemplate, roles: readonly string[]) {
  return allStages(template).every(stage => stage.roles.every(role => roles.includes(role)) &&
    (stage.escalateAfterMs === undefined || !!base.resolveEscalations) &&
    (base.routeDesigner!.scheduling || (stage.remindBeforeMs === undefined && stage.escalateAfterMs === undefined)));
}

async function readCatalogue(db: Store, corpus: string, base: LiveWorkflowOptions) {
  const saved = await db.selectFrom('lumen_review_routes').selectAll()
    .where('corpus', '=', corpus).orderBy('ordinal').limit(MAX_TEMPLATES + 1).execute();
  if (!saved.length) return { policy: base, saved };
  if (saved.length > MAX_TEMPLATES) throw Error('Invalid review catalogue size');
  const definitions = saved.map((row, index) => {
    const item = definition(base, JSON.parse(row.definition));
    if (row.ordinal !== index + 1 || row.template_id !== item.id ||
      JSON.stringify(item) !== row.definition) throw Error('Invalid saved review template');
    return item;
  });
  const host = base.templates!, pools = allowedRoles(base);
  const byId = new Map(saved.map(row => [row.template_id, row.definition]));
  // Never reinterpret an old ID as a different route. If both definitions
  // match, keep one visible instance. Otherwise suspend both until corrected.
  const active = host.filter(t => !byId.has(t.id) || byId.get(t.id) === JSON.stringify(t));
  const labels = new Set(host.map(t => t.label.toLowerCase()));
  for (const item of definitions) {
    if (active.length >= MAX_TEMPLATES) break;
    const label = item.label.toLowerCase();
    if (host.some(t => t.id === item.id) || labels.has(label) || !eligible(base, item, pools)) continue;
    active.push(item);
    labels.add(label);
  }
  const count = host.length + saved.length;
  const policy: CataloguePolicy = Object.freeze({ ...base, templates: Object.freeze(active),
    ...(active.length < count && { [reservation]: Object.freeze({ count, roles: Object.freeze(pools),
      digest: sha256(JSON.stringify([host, definitions])) }) }),
  });
  return { policy, saved };
}

export async function withSavedRoutes(db: Store, corpus: string, base: LiveWorkflowOptions) {
  return base.routeDesigner ? (await readCatalogue(db, corpus, base)).policy : base;
}

/** Bind input synchronously, before consulting an asynchronous document source. */
export function routeRequest(input: LiveRouteCreate, base?: LiveWorkflowOptions): LiveRouteCreate {
  if (!base?.routeDesigner) throw Errors.notFound('Review designer');
  try {
    if (!input || !validPath(input.docId) || typeof input.expectedVersion !== 'string' ||
      !DIGEST.test(input.expectedVersion) || !stageId(input.template?.id) ||
      Object.keys(input).some(k => !['docId', 'expectedVersion', 'template'].includes(k))) throw TypeError();
    return { docId: input.docId, expectedVersion: input.expectedVersion, template: definition(base, input.template) };
  } catch {
    throw Errors.badRequest('Invalid review template');
  }
}

export class ReviewCatalogue extends ReviewContext {
  async create(input: LiveRouteCreate): Promise<LiveRouteReceipt> {
    const { author, corpus, workflow, roles } = this.session;
    if (!workflow || !reviewerId(author) || !canDesign(workflow, roles)) throw Errors.forbidden('Cannot design review routes');
    const { template, expectedVersion } = input;
    const request = sha256(JSON.stringify([author, input.docId, expectedVersion, template]));
    const success = { success: true, templateId: template.id } as const;
    const replay = (row?: { created_by: string; request_hash: string; definition: string }) =>
      row?.created_by === author && row.request_hash === request && row.definition === JSON.stringify(template) ? success : conflict;
    return withTransactionRetry(this.db, async tx => {
      const source = await this.source(tx, true);
      const { policy, saved } = await readCatalogue(tx, corpus, workflow);
      const prior = saved.find(item => item.template_id === template.id);
      if (prior) return replay(prior);
      const designer = designerFor(policy, roles);
      if (!designer || designer.full || designer.version !== expectedVersion) return conflict;
      if (!eligible(workflow, template, designer.reviewerRoles)) throw Errors.badRequest('Invalid review template');
      const decisions = await events(tx, corpus, input.docId).selectAll().limit(MAX_DECISIONS).execute();
      if (decisions.length) verifyDecision(decisions, 0);
      const status = currentStatus(decisions[0], source.revision, source.hash);
      if (status !== 'draft' && status !== 'changesRequested') return conflict;
      const label = template.label.toLowerCase();
      if (workflow.templates!.some(t => t.id === template.id || t.label.toLowerCase() === label) ||
        saved.some(row => JSON.parse(row.definition).label.toLowerCase() === label)) return conflict;
      const created = await tx.insertInto('lumen_review_routes').values({
        corpus, ordinal: saved.length + 1, template_id: template.id, created_by: author, created_at: Date.now(),
        definition: JSON.stringify(template), request_hash: request,
      }).onConflict(c => c.doNothing()).returning('ordinal').executeTakeFirst();
      if (created) return success;
      // Another connection may have inserted this exact operation while
      // competing for the same ordinal. A different operation is a conflict.
      return replay(await tx.selectFrom('lumen_review_routes').where('corpus', '=', corpus)
        .where('template_id', '=', template.id).select(['created_by', 'request_hash', 'definition']).executeTakeFirst());
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
  }
}
