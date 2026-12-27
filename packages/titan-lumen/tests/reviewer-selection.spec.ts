import { describe, expect, it, vi } from 'vitest';
import {
  LiveEditService, lumenReviewerLoadMigration, type LiveReviewerCandidate, type LiveReviewerResolver,
  type LiveReviewerSelection, type LiveReviewStage, type LiveWorkflowOptions, type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';
import { matchReviewers } from '../src/live/reviewer-selection.js';

const source = '# Study';
const author = { userId: 'verified-editor', roles: ['staff'] };
const candidate = (userId: string, ...roles: string[]): LiveReviewerCandidate =>
  ({ userId, roles: ['reviewer', ...roles] });
const a = candidate('alice', 'math', 'style'), b = candidate('ben', 'math');
const c = candidate('chloe', 'math'), d = candidate('david', 'style');
const math = { id: 'proof', label: 'Proof', roles: ['math'] };
const style = { id: 'copy', label: 'Copy', roles: ['style'] };
const base = (docId: string) => ({ docId, baseRevision: 0, baseHash: hash(source) });
const unavailable = { success: false, unavailable: true }, conflict = { success: false, conflict: true };

function rules(users: LiveReviewerCandidate[], stages: LiveReviewStage[] = [math]): LiveWorkflowOptions {
  return { authorRoles: ['staff'], reviewerRoles: ['reviewer'], publisherRoles: ['publisher'],
    stages, allowDelegation: true, resolveReviewers: ({ userIds, limit }) =>
      users.filter(u => !userIds || userIds.includes(u.userId)).slice(0, limit) };
}

async function key(live: LiveEditService, docId: string, templateId?: string, text = source): Promise<LiveReviewerSelection> {
  const state = (await live.getLiveWorkflow({ docId }, author, text))!;
  const selected = templateId ? state.templates!.find(t => t.id === templateId)! : state;
  return { docId, version: state.version, baseRevision: state.headRevision, baseHash: state.headHash,
    reviewPolicy: selected.reviewPolicy!, ...(templateId && { templateId }) };
}

function submit(request: LiveReviewerSelection, reviewerIds: string[]) {
  return { ...request, reviewerIds, action: 'submit' as const, operationId: 'submit-' + request.version };
}

async function setup(workflow: LiveWorkflowOptions) {
  const fixture = await createAuthoringFixture({ workflow });
  const db = await fixture.manager.getConnection<LumenAuthoringDatabase>();
  const work = () => db.selectFrom('lumen_reviewer_load').select(['reviewer', 'outstanding', 'active'])
    .where('corpus', '=', fixture.options.corpusId).orderBy('reviewer').execute();
  const peer = async () => new LiveEditService(fixture.options, (await openAuthoringDatabase(fixture.filename, false)).manager);
  return { ...fixture, db, work, peer };
}

describe('Automatic review team proposals', () => {
  it('matches the minimum complete cost for every three-seat graph over four candidates', () => {
    const people = ['a', 'b', 'c', 'd'];
    const load = new Map([
      ['a', { outstanding: 1, active: 1 }], ['b', { outstanding: 1, active: 0 }],
      ['c', { outstanding: 2, active: 1 }],
    ]);
    // Total active work in any team is < 10, so the tens digit gives
    // absolute priority to outstanding work, as in the server's ranking.
    const cost = (team?: string[]) => team?.reduce((sum, id) => {
      const work = load.get(id);
      return sum + (work ? work.outstanding * 10 + work.active : 0);
    }, 0) ?? Infinity;
    const teams = people.flatMap(i => people.flatMap(j => people.map(k => [i, j, k])))
      .filter(team => new Set(team).size === 3);
    for (let graph = 0; graph < 4_096; graph++) {
      const slots = [0, 1, 2].map(i => new Set(people.filter((_, j) => graph & (1 << (4 * i + j)))));
      const valid = (team: string[]) => team.every((id, i) => slots[i]!.has(id));
      const best = Math.min(...teams.filter(valid).map(cost));
      const proposed = matchReviewers(slots, load);
      if (cost(proposed) !== best || (proposed && (!valid(proposed) || new Set(proposed).size !== 3)))
        throw new Error('Non-optimal reviewer assignment for graph ' + graph);
    }
  });

  it('routes a flexible expert to the scarce seat, fills parallel seats and keeps every proposal read-only', async () => {
    const users = [a, b, c];
    const { live, work } = await setup(rules(users, [{ ...math, reviewers: 2, quorum: 1 }, style]));
    const request = await key(live, 'review.md');
    const expected = { success: true, reviewerIds: [b.userId, c.userId, a.userId] };
    expect(await live.suggestLiveReviewers(request, author, source)).toEqual(expected);
    users.reverse();
    expect(await live.suggestLiveReviewers(request, author, source)).toEqual(expected);
    expect(await live.getDocument(request.docId)).toBeUndefined();
    expect(await work()).toEqual([]);
    expect((await live.listLiveInbox({}, a)).items).toEqual([]);
    users.pop();
    expect(await live.suggestLiveReviewers(request, author, source)).toEqual(unavailable);
  });

  it('chooses only the actual document branch and rejects forged or stale selections before lookup', async () => {
    const policy = rules([a, b, d]);
    const roster = vi.fn<LiveReviewerResolver>(policy.resolveReviewers!);
    delete policy.stages;
    policy.templates = [{ id: 'paper', label: 'Paper', stages: [math], branch: {
      when: { metric: 'sourceLength', atLeast: 10 }, otherwise: [style],
    } }];
    const { live } = await setup({ ...policy, resolveReviewers: roster });
    const request = await key(live, 'short.md', 'paper');
    await expect(live.suggestLiveReviewers(request, b, source)).rejects.toMatchObject({ code: 404 });
    for (const invalid of [{ version: -1 }, { templateId: '' }, { baseHash: 'x' }, { branch: 'primary' },
      { roles: ['staff'] }, { maxOpenReviews: 99 }])
      await expect(live.suggestLiveReviewers({ ...request, ...invalid }, author, source)).rejects.toMatchObject({ code: 400 });
    for (const stale of [{ version: 1 }, { baseRevision: 1 }, { baseHash: hash('x') }, { reviewPolicy: hash('old') },
      { templateId: 'unknown' }]) expect(await live.suggestLiveReviewers({ ...request, ...stale }, author, source)).toEqual(conflict);
    expect(roster).not.toHaveBeenCalled();
    expect(await live.suggestLiveReviewers(request, author, source)).toEqual({ success: true, reviewerIds: [a.userId] });
    expect(roster).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      templateId: 'paper', stageId: 'copy', author: author.userId, purpose: 'auto', limit: 50,
    }));
    const paper = '# Full manuscript';
    const next = await key(live, 'long.md', 'paper', paper);
    expect(await live.suggestLiveReviewers(next, author, paper)).toEqual({ success: true, reviewerIds: [a.userId] });
    expect(roster).toHaveBeenLastCalledWith(expect.objectContaining({ stageId: 'proof' }));
  });

  it('excludes the submitter, contributors, inaccessible and unavailable people even over the authenticated API', async () => {
    const users = [candidate(author.userId, 'math'), { ...a, roles: [...a.roles, 'staff'] }, { ...b, available: false },
      { ...c, maxOpenReviews: 0 }, d];
    const { live } = await setup(rules(users));
    const docId = 'auth.md';
    const service = createLumenFixture({ [docId]: source }, {}, live);
    const editor = await asUser(service, 'editor'), reader = await asUser(service, 'reader');
    const request = await key(live, docId);
    await expect(reader.suggestLiveReviewers(request)).rejects.toMatchObject({ code: 403 });
    expect(await editor.suggestLiveReviewers(request)).toEqual({ success: true, reviewerIds: [a.userId] });
    const patch = '# Edited';
    expect(await live.applyEdit({ ...base(docId), mode: 'replace', patch }, users[1]!, source)).toMatchObject({ success: true });
    expect(await editor.suggestLiveReviewers(request)).toEqual(conflict);
    expect(await editor.suggestLiveReviewers(await key(live, docId))).toEqual(unavailable);
    const restricted = '---\naccess: confidential\n---\n# Preprint';
    const elevated = { ...author, roles: ['staff', 'admin'] };
    const state = (await live.getLiveWorkflow({ docId: 'private.md' }, elevated, restricted))!;
    expect(await live.suggestLiveReviewers({ ...base('private.md'), baseHash: hash(restricted), version: 0,
      reviewPolicy: state.reviewPolicy! }, elevated, restricted)).toEqual(unavailable);
  });

  it('returns a conflict if the article changes while the host is looking up reviewers', async () => {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<LiveReviewerCandidate[]>();
    const { live } = await setup({ ...rules([a]), resolveReviewers: () => { entered.resolve(); return finish.promise; } });
    const request = await key(live, 'edited.md');
    const pending = live.suggestLiveReviewers(request, author, source);
    await entered.promise;
    expect(await live.applyEdit({ ...base(request.docId), mode: 'replace', patch: 'Updated' }, author, source))
      .toMatchObject({ success: true });
    finish.resolve([a]);
    expect(await pending).toEqual(conflict);
  });

  it('uses current and reserved work, independent of who has opened the inbox', async () => {
    const { live, work, peer } = await setup(rules([a, b, c, d], [math, style]));
    const first = await key(live, 'first.md'), next = await key(live, 'next.md');
    expect(await live.writeLiveWorkflow(submit(first, [b.userId, a.userId]), author, source)).toMatchObject({ success: true });
    const second = await peer();
    const assigned = (await second.listLiveInbox({}, b)).items[0]!;
    await second.markLiveInboxRead({ id: assigned.id }, b);
    expect((await second.listLiveInbox({}, a)).items).toHaveLength(0);
    expect(await work()).toEqual([{ reviewer: a.userId, outstanding: 1, active: 0 }, { reviewer: b.userId, outstanding: 1, active: 1 }]);
    expect(await second.suggestLiveReviewers(next, author, source)).toEqual({ success: true, reviewerIds: [c.userId, d.userId] });
    const vote = { ...base(first.docId), version: 1, action: 'approve' as const, operationId: 'yes' };
    expect(await second.writeLiveWorkflow(vote, b)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(vote, b)).toMatchObject({ success: true });
    expect(await work()).toEqual([{ reviewer: a.userId, outstanding: 1, active: 1 }]);
    expect(await live.suggestLiveReviewers(next, author, source)).toEqual({ success: true, reviewerIds: [b.userId, d.userId] });
    expect(await live.writeLiveWorkflow({ ...vote, version: 2, action: 'requestChanges', operationId: 'edit', note: 'Revise' }, a))
      .toMatchObject({ success: true });
    expect(await work()).toEqual([]);
  });

  it('reserves the last place across instances and rolls back earlier reservations and document ownership', async () => {
    const lead = { ...d, maxOpenReviews: 1 };
    const { live, work, peer } = await setup(rules([b, c, lead], [math, style]));
    const second = await peer();
    const left = await key(live, 'left.md'), right = await key(live, 'right.md');
    const writes = [submit(left, [b.userId, lead.userId]), submit(right, [c.userId, lead.userId])];
    const outcome = await Promise.all(writes.map((input, i) => [live, second][i]!.writeLiveWorkflow(input, author, source)));
    const winner = outcome.findIndex(item => item.success), loser = 1 - winner;
    expect(outcome.filter(item => item.success)).toHaveLength(1);
    expect(outcome[loser]).toEqual(conflict);
    expect(await work()).toHaveLength(2);
    expect(await live.getDocument(writes[loser]!.docId)).toBeUndefined();
    expect(await second.suggestLiveReviewers([left, right][loser]!, author, source)).toEqual(unavailable);
    expect(await second.writeLiveWorkflow(writes[winner]!, author)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow({ ...base(writes[winner]!.docId), action: 'withdraw', version: 1,
      operationId: 'cancel' }, author)).toMatchObject({ success: true });
    expect(await work()).toEqual([]);
    expect(await live.writeLiveWorkflow(writes[loser]!, author, source)).toMatchObject({ success: true });
  });

  it('checks fresh availability and limits when submitting, reassigning and delegating', async () => {
    const users = [{ ...a, maxOpenReviews: 1 }, { ...b, maxOpenReviews: 1 }, { ...c, maxOpenReviews: 1 }];
    const { live, work } = await setup(rules(users));
    const first = await key(live, 'one.md'), second = await key(live, 'two.md');
    expect(await live.suggestLiveReviewers(first, author, source)).toEqual({ success: true, reviewerIds: [a.userId] });
    users[0]!.available = false;
    expect(await live.writeLiveWorkflow(submit(first, [a.userId]), author, source)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(submit(first, [b.userId]), author, source)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(submit(second, [c.userId]), author, source)).toMatchObject({ success: true });
    const transfer = { ...base(first.docId), stageId: math.id, version: 1, action: 'reassign' as const, operationId: 'change' };
    for (const reviewerId of [a.userId, c.userId]) {
      expect(await live.writeLiveWorkflow({ ...transfer, reviewerId }, author)).toEqual(conflict);
      expect(await live.writeLiveWorkflow({ ...transfer, action: 'delegate', reviewerId, note: 'Travel' }, b)).toEqual(conflict);
    }
    const lookup = { docId: first.docId, stageId: math.id, purpose: 'delegate' as const };
    expect((await live.listLiveReviewers(lookup, b)).targets).toEqual([]);
    users[0]!.available = true;
    expect((await live.listLiveReviewers(lookup, b)).targets).toEqual([{ userId: a.userId }]);
    expect(await live.writeLiveWorkflow({ ...transfer, action: 'delegate', reviewerId: a.userId, note: 'Travel' }, b))
      .toMatchObject({ success: true });
    expect(await work()).toEqual([{ reviewer: a.userId, outstanding: 1, active: 1 }, { reviewer: c.userId, outstanding: 1, active: 1 }]);
  });

  it('rebuilds active and future load on migration without restoring already decided or withdrawn seats', async () => {
    const { live, db, work } = await setup(rules([a, b, c, d], [{ ...math, reviewers: 3, quorum: 2 }, style]));
    const ids = [a.userId, b.userId, c.userId, d.userId];
    for (const docId of ['active.md', 'pending.md', 'withdrawn.md']) {
      expect(await live.writeLiveWorkflow(submit(await key(live, docId), ids), author, source))
        .toMatchObject({ success: true });
      expect(await live.writeLiveWorkflow({ ...base(docId), version: 1, operationId: 'yes', action: 'approve' }, a))
        .toMatchObject({ success: true });
    }
    expect(await live.writeLiveWorkflow({ ...base('withdrawn.md'), version: 2, operationId: 'stop', action: 'withdraw' }, author))
      .toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow({ ...base('active.md'), version: 2, operationId: 'yes-2', action: 'approve' }, b))
      .toMatchObject({ success: true });
    const expected = [{ reviewer: b.userId, outstanding: 1, active: 1 },
      { reviewer: c.userId, outstanding: 1, active: 1 }, { reviewer: d.userId, outstanding: 2, active: 1 }];
    expect(await work()).toEqual(expected);
    await db.transaction().execute(async tx => {
      await lumenReviewerLoadMigration.down!(tx);
      await lumenReviewerLoadMigration.up(tx);
    });
    expect(await work()).toEqual(expected);
  });

  it('does not cross corpora or accept conflicting limits for one directory identity', async () => {
    const users = [{ ...a, maxOpenReviews: 1 }];
    const { live, options, manager } = await setup(rules(users));
    const other = new LiveEditService({ ...options, corpusId: 'other' }, manager);
    const first = await key(live, 'one.md'), request = await key(live, 'two.md');
    expect(await live.writeLiveWorkflow(submit(first, [a.userId]), author, source)).toMatchObject({ success: true });
    expect(await live.suggestLiveReviewers(request, author, source)).toEqual(unavailable);
    expect(await other.suggestLiveReviewers(request, author, source)).toEqual({ success: true, reviewerIds: [a.userId] });
    users.push({ ...a, maxOpenReviews: 2 });
    await expect(live.suggestLiveReviewers(request, author, source)).rejects.toMatchObject({ code: 503 });
    for (const invalid of [-1, NaN, 0.5, 2_147_483_648]) {
      users.splice(0, users.length, { ...a, maxOpenReviews: invalid });
      await expect(live.suggestLiveReviewers(request, author, source)).rejects.toMatchObject({ code: 503 });
    }
  });

  it('atomically closes parallel groups, promotes only the next group and releases unused quorum seats', async () => {
    const e = candidate('eva', 'style'), f = candidate('frank', 'final'), g = candidate('greg', 'final');
    const { live, work, peer } = await setup(rules([a, b, c, d, e, f, g].map(user => ({ ...user, maxOpenReviews: 1 })), [
      { ...math, reviewers: 3, quorum: 2 }, { ...style, reviewers: 2, quorum: 1 },
      { id: 'final', label: 'Final', roles: ['final'] },
    ]));
    const second = await peer();
    const docId = 'full.md', request = await key(live, docId);
    const ids = [a, b, c, d, e, f].map(u => u.userId);
    expect(await live.writeLiveWorkflow(submit(request, ids), author, source)).toMatchObject({ success: true });
    const reassign = { ...base(docId), version: 1, action: 'reassign' as const, operationId: 'swap',
      stageId: 'final', reviewerId: g.userId };
    expect(await second.writeLiveWorkflow(reassign, author)).toMatchObject({ success: true });
    const check = async (active: string[], future: string[]) => {
      expect(await work()).toEqual([...active, ...future].map(reviewer => ({
        reviewer, outstanding: 1, active: Number(active.includes(reviewer)),
      })));
    };
    await check(ids.slice(0, 3), [d.userId, e.userId, g.userId]);
    const vote = (version: number, who: string) => ({ ...base(docId), version,
      action: 'approve' as const, operationId: 'approve-' + who });
    const votes = await Promise.all([live.writeLiveWorkflow(vote(2, a.userId), a),
      second.writeLiveWorkflow(vote(2, b.userId), b)]);
    expect(votes.every(r => r.success)).toBe(true);
    await check([d.userId, e.userId], [g.userId]);
    expect(await live.writeLiveWorkflow(vote(2, c.userId), c)).toEqual(conflict);
    expect(await second.writeLiveWorkflow(vote(4, e.userId), e)).toMatchObject({ success: true });
    await check([g.userId], []);
    expect(await live.writeLiveWorkflow(vote(4, e.userId), e)).toMatchObject({ success: true });
    await check([g.userId], []);
    expect(await live.writeLiveWorkflow(vote(5, g.userId), g)).toMatchObject({ success: true, status: 'approved' });
    await check([], []);
  });
});
