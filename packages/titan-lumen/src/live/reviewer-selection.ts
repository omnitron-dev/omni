import { Errors } from '@omnitron-dev/titan/errors';
import type { LiveReviewerProposal, LiveReviewerSelection, LiveWorkflow } from '../types.js';
import { DIGEST } from './channels.js';
import { readableBy } from './mentions.js';
import { acceptsWork, reviewerLoad, type ReviewerLoad } from './reviewer-load.js';
import { contributors, directory } from './reviewers.js';
import { validPath } from './revisions.js';
import { stageId } from './routes.js';
import { seats } from './stages.js';
import { Workflow } from './workflow.js';
import { privileges } from './workflow-policy.js';

const conflict = { success: false, conflict: true } as const;
const unavailable = { success: false, unavailable: true } as const;
const keys = new Set(['docId', 'templateId', 'version', 'baseHash', 'baseRevision', 'reviewPolicy']);

export function validateReviewerSelection(input: LiveReviewerSelection) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    Object.keys(input).some(key => !keys.has(key)) ||
    (input.templateId !== undefined && !stageId(input.templateId)) ||
    !Number.isSafeInteger(input.version) || input.version < 0 || input.version >= 2_147_483_647 ||
    !Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0 ||
    typeof input.baseHash !== 'string' || !DIGEST.test(input.baseHash) ||
    typeof input.reviewPolicy !== 'string' || !DIGEST.test(input.reviewPolicy))
    throw Errors.badRequest('Invalid reviewer selection');
}

function selectedStages(state: LiveWorkflow, input: LiveReviewerSelection) {
  if (!state.capabilities.submit || input.baseRevision !== state.headRevision ||
    input.baseHash !== state.headHash || input.version !== state.version) return undefined;
  const route = state.templates ? state.templates.find(t => t.id === input.templateId)
    : input.templateId === undefined ? state : undefined;
  return route?.reviewPolicy === input.reviewPolicy ? route.stages : undefined;
}

/** A candidate's cost depends only on the reviewer. In ascending cost order,
 * keep everyone who can augment the matching. Moving earlier reviewers to
 * other compatible seats preserves the cheapest feasible team at every size.
 * At most 16 seats and 8 bounded directory pages participate. */
export function matchReviewers(choices: readonly ReadonlySet<string>[], loads: ReadonlyMap<string, ReviewerLoad>) {
  const people = [...new Set(choices.flatMap(stage => [...stage]))];
  people.sort((a, b) => {
    const left = loads.get(a), right = loads.get(b);
    return (left?.outstanding ?? 0) - (right?.outstanding ?? 0) ||
      (left?.active ?? 0) - (right?.active ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  });
  const team: string[] = [];
  const place = (person: string, seen: Set<number>): boolean => {
    const empty = choices.findIndex((eligible, i) => !team[i] && eligible.has(person));
    if (empty !== -1) { team[empty] = person; return true; }
    for (const [i, eligible] of choices.entries()) {
      if (seen.has(i) || !eligible.has(person)) continue;
      seen.add(i);
      if (place(team[i]!, seen)) { team[i] = person; return true; }
    }
    return false;
  };
  let occupied = 0;
  for (const person of people) {
    if (place(person, new Set()) && ++occupied === choices.length) return team;
  }
  return undefined;
}

/** An advisory, all-or-nothing read. No session, inbox or capacity mutation.
 * The normal submit path does fresh exact lookups and reserves all seats. */
export class ReviewerSelection extends Workflow {
  async suggest(input: LiveReviewerSelection): Promise<LiveReviewerProposal> {
    const { workflow, roles, author, corpus } = this.session;
    if (!workflow?.resolveReviewers || !privileges(workflow, roles).author) throw Errors.notFound('Reviewer directory');
    const before = await this.snapshot();
    const stages = selectedStages(before.state, input);
    if (!stages) return conflict;
    // Host code runs outside any transaction. Restrict each page to the
    // same identities the submitter may discover in the manual directory.
    const roster = await Promise.all(stages.map(stage =>
      directory(this.session, stage.id, '', 50, undefined, input.templateId, 'auto')));
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      const { state } = await this.state(tx, source);
      if (!selectedStages(state, input)) return conflict;
      const mayRead = readableBy(this.session, source.content);
      const eligible = roster.map(page => page.filter(actor =>
        actor.userId !== author && acceptsWork(actor, undefined) && mayRead(actor)));
      const users = [...new Set(eligible.flatMap(page => page.map(actor => actor.userId)))];
      const excluded = new Set<string>();
      // The restoration query binds each ID more than once. Keep each
      // query under the parameter limit of older SQLite builds.
      for (let i = 0; i < users.length; i += 200) {
        const changed = await contributors(tx, this.session, state.publishedRevision ?? 0, users.slice(i, i + 200));
        for (const id of changed) excluded.add(id);
      }
      const load = await reviewerLoad(tx, corpus, users);
      const choices = stages.flatMap((stage, i) => {
        const allowed = new Set(eligible[i]!.filter(actor =>
          !excluded.has(actor.userId) && acceptsWork(actor, load.get(actor.userId))).map(actor => actor.userId));
        return seats(stage).map(() => allowed);
      });
      const matched = matchReviewers(choices, load);
      if (!matched) return unavailable;
      // Parallel seats are interchangeable. Keep the visible list stable
      // even when an augmenting path swaps two members of the same group.
      let start = 0;
      const reviewerIds = stages.flatMap(stage => {
        const end = start + seats(stage).length;
        const group = matched.slice(start, end).sort();
        start = end;
        return group;
      });
      return { success: true, reviewerIds };
    });
  }
}
