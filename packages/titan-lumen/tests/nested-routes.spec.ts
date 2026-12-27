import { describe, expect, it, vi } from 'vitest';
import { LiveEditService, type LiveReviewBranch, type LiveReviewTemplate,
  type LiveWorkflowBranch, type LiveWorkflowOptions } from '../src/index.js';
import { policyId, route, templateChoices } from '../src/live/routes.js';
import { beginRound, stageRecord } from '../src/live/stages.js';
import { workflowPolicy } from '../src/live/workflow-policy.js';
import { createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';

const key = { docId: 'paper.md' };
const author = { userId: 'writer', roles: ['author'] };
const press = { userId: 'press', roles: ['publisher'] };
const reader = (i: number) => ({ userId: 'expert-' + i, roles: ['reviewer', 'role-' + i] });
const step = (i: number) => ({ id: 'stage-' + i, label: 'Review ' + i, roles: ['role-' + i] });
const leaf = (atLeast: number, i: number): LiveReviewBranch =>
  ({ when: { metric: 'sourceLength', atLeast }, otherwise: [step(i)] });
const tree = (): LiveReviewBranch => ({
  ...leaf(8, 3),
  matchedBranch: { ...leaf(12, 5), matchedBranch: leaf(14, 6), otherwiseBranch: leaf(10, 4) },
  otherwiseBranch: { ...leaf(4, 1), matchedBranch: leaf(6, 2), otherwiseBranch: leaf(2, 0) },
});
const makeTemplate = (branch = tree()): LiveReviewTemplate =>
  ({ id: 'paper', label: 'Paper', stages: [step(7)], branch });
function rules(template = makeTemplate()): LiveWorkflowOptions {
  return {
    authorRoles: ['author'], reviewerRoles: ['reviewer'], publisherRoles: ['publisher'], publicRead: true,
    templates: [template], routeDesigner: { roles: ['author'] },
    resolveReviewers: ({ userIds }) => Array.from({ length: 8 }, (_, i) => reader(i))
      .filter(a => !userIds || userIds.includes(a.userId)),
  };
}

describe('nested review templates', () => {
  it('resolves all eight leaves and discloses only the three conditions traversed', async () => {
    const workflow = rules();
    const lookup = vi.fn(workflow.resolveReviewers!);
    const { live } = await createAuthoringFixture({ workflow: { ...workflow, resolveReviewers: lookup } });
    for (let i = 0; i < 8; i++) {
      const source = 'a'.repeat(2 * i);
      const state = (await live.getLiveWorkflow(key, author, source))!;
      const decisions: string[] = [];
      for (let link = state.branch; link; link = link.next) {
        expect(link.actual).toBe(source.length);
        expect(Object.keys(link).sort()).toEqual(link.next ? ['actual', 'next', 'selected', 'when'] : ['actual', 'selected', 'when']);
        decisions.push(link.selected);
      }
      expect(decisions).toEqual([4, 2, 1].map(bit => (i & bit) ? 'primary' : 'otherwise'));
      expect(state.stages).toMatchObject([{ id: step(i).id }]);
      expect(state.templates![0]!.branch).toEqual(state.branch);
      const request = { ...key, templateId: 'paper', version: 0, reviewPolicy: state.reviewPolicy!,
        baseRevision: 0, baseHash: state.headHash };
      lookup.mockClear();
      await expect(live.listLiveReviewers({ ...key, templateId: 'paper', stageId: step((i + 1) % 8).id }, author, source))
        .rejects.toMatchObject({ code: 404 });
      expect(lookup).not.toHaveBeenCalled();
      expect(await live.suggestLiveReviewers(request, author, source)).toEqual({ success: true, reviewerIds: [reader(i).userId] });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stageId: step(i).id }));
    }
  });

  it('keeps the exact decision chain through assignment, approval, a restart and publication', async () => {
    const template = makeTemplate();
    template.branch!.when = { metric: 'formulaCount', atLeast: 2 };
    template.branch!.otherwiseBranch!.when = { metric: 'tableCount', atLeast: 1 };
    template.branch!.otherwiseBranch!.matchedBranch!.when = { metric: 'sourceLength', atLeast: 50 };
    const { live, filename, options } = await createAuthoringFixture({ workflow: rules(template) });
    const source = '| x |\n| --- |\n| $a$ |';
    const state = (await live.getLiveWorkflow(key, author, source))!;
    const decision = { when: template.branch!.when, selected: 'otherwise', actual: 1,
      next: { when: template.branch!.otherwiseBranch!.when, selected: 'primary', actual: 1,
        next: { when: template.branch!.otherwiseBranch!.matchedBranch!.when, selected: 'otherwise', actual: source.length } } };
    expect(state.branch).toEqual(decision);
    const base = { ...key, baseRevision: 0, baseHash: hash(source) };
    const submit = { ...base, version: 0, action: 'submit' as const, operationId: 'submit',
      templateId: 'paper', reviewPolicy: state.reviewPolicy, reviewerIds: [reader(2).userId] };
    expect(await live.writeLiveWorkflow({ ...submit, reviewerIds: [reader(3).userId] }, author, source))
      .toEqual({ success: false, conflict: true });
    expect(await live.writeLiveWorkflow(submit, author, source)).toMatchObject({ version: 1 });
    const restarted = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    expect((await restarted.listLiveInbox({}, reader(2))).items).toMatchObject([{ stageLabel: step(2).label }]);
    expect(await restarted.getLiveWorkflow(key, reader(2))).toMatchObject({ branch: decision, capabilities: { approve: true } });
    expect(await restarted.writeLiveWorkflow({ ...base, version: 1, operationId: 'vote', action: 'approve' }, reader(2)))
      .toMatchObject({ status: 'approved' });
    expect(await restarted.writeLiveWorkflow({ ...base, version: 2, operationId: 'publish', action: 'publish' }, press))
      .toMatchObject({ status: 'published' });
    expect(await restarted.writeLiveWorkflow(submit, author)).toMatchObject({ version: 1 });
    expect((await restarted.listLiveWorkflow(key, author)).events.map(e => e.branch)).toEqual([decision, decision, decision]);
    expect((await restarted.getLiveReviewAnalytics(key, author)).rounds).toMatchObject([{ branch: decision }]);
  });

  it('retains single-level digests and binds inactive descendants to their position in nested policies', async () => {
    const single = rules(makeTemplate(leaf(8, 3)));
    const prior = hash(JSON.stringify([['author'], ['reviewer'], ['publisher'],
      [['stage-7', 'Review 7', ['role-7']]], 'paper', 'Paper',
      'branch-v1', 'sourceLength', 8, [['stage-3', 'Review 3', ['role-3']]]]));
    expect(policyId(single, 'paper')).toBe(prior);
    const legacy = beginRound(single, [reader(3).userId], author.userId, 1, 100,
      'paper', { when: { metric: 'sourceLength', atLeast: 8 }, actual: 4, selected: 'otherwise' })!;
    expect(stageRecord(JSON.stringify(legacy), single)).toEqual(legacy);
    expect(legacy.branch).not.toHaveProperty('next');

    const id = (branch: LiveReviewBranch) => policyId(rules(makeTemplate(branch)), 'paper');
    expect(id({ ...leaf(8, 3), matchedBranch: leaf(4, 1) }))
      .not.toBe(id({ ...leaf(8, 3), otherwiseBranch: leaf(4, 1) }));
    const nested = tree(), policy = rules(makeTemplate(nested));
    const { live, manager, options } = await createAuthoringFixture({ workflow: policy });
    const source = 'Hi', base = { ...key, baseRevision: 0, baseHash: hash(source) };
    const input = { ...base, version: 0, action: 'submit' as const, operationId: 'send',
      templateId: 'paper', reviewerIds: [reader(1).userId], reviewPolicy: id(nested) };
    nested.matchedBranch!.matchedBranch!.when.atLeast = 15;
    expect(id(nested)).not.toBe(input.reviewPolicy);
    expect(await live.writeLiveWorkflow(input, author, source)).toMatchObject({ version: 1 });
    const updated = new LiveEditService({ ...options, workflow: policy }, manager);
    expect(await updated.writeLiveWorkflow(input, author)).toMatchObject({ version: 1 });
    expect(await updated.writeLiveWorkflow({ ...base, version: 1, operationId: 'vote', action: 'approve' }, reader(1)))
      .toEqual({ success: false, conflict: true });
    expect(await updated.writeLiveWorkflow({ ...base, version: 1, operationId: 'stop', action: 'withdraw' }, author))
      .toMatchObject({ status: 'draft' });
  });

  it('rejects omitted, extra, inconsistent or substituted links and leaves', () => {
    const policy = rules(), branch = templateChoices(policy, 'ab', key.docId)![0]!.branch!;
    const original = beginRound(policy, ['expert-1'], 'writer', 1, 10, 'paper', branch)!;
    const last = branch.next!.next!;
    const bad: LiveWorkflowBranch[] = [
      { ...branch, next: undefined }, { ...branch, next: { ...branch.next!, next: undefined } },
      { ...branch, next: { ...branch.next!, next: { ...last, next: last } } },
      { ...branch, next: { ...branch.next!, actual: 3 } },
      { ...branch, next: { ...branch.next!, selected: 'primary' } },
      { ...branch, next: { ...branch.next!, when: { metric: 'tableCount', atLeast: 4 } } },
      { ...branch, next: { ...branch.next!, next: { ...last, ...{ roles: ['bogus'] } } } },
    ];
    for (const corrupt of bad) {
      expect(route(policy, 'paper', corrupt)).toBeUndefined();
      expect(() => stageRecord(JSON.stringify({ ...original, branch: corrupt }), policy)).toThrow('integrity');
    }
    const extra = rules(makeTemplate(leaf(8, 3)));
    expect(route(extra, 'paper', branch)).toBeUndefined();
    const wrong = { ...original, stages: [{ ...original.stages[0]!, id: step(3).id }] };
    expect(() => stageRecord(JSON.stringify(wrong), policy)).toThrow('integrity');
    expect(() => stageRecord(JSON.stringify({ ...original, branch: undefined }), policy)).toThrow('integrity');
  });

  it('checks every saved path against the original pools, deadlines and duplicate label rules', async () => {
    const { live, options, manager } = await createAuthoringFixture({ workflow: rules() });
    const source = 'A short note';
    const state = (await live.getLiveWorkflow(key, author, source))!;
    expect(state.designer!.reviewerRoles).toEqual(Array.from({ length: 8 }, (_, i) => 'role-' + i));
    const save = (branch: LiveReviewBranch) => live.createLiveReviewTemplate({ ...key, expectedVersion: state.designer!.version,
      template: { ...makeTemplate(branch), id: 'custom', label: 'Custom' } }, author, source);
    for (const invalid of [[{ ...step(0), roles: ['unknown'] }],
      [{ ...step(0), dueInMs: 200, remindBeforeMs: 100 }], [step(0), { ...step(0), id: 'duplicate' }]]) {
      const branch = tree();
      branch.otherwiseBranch!.otherwiseBranch!.otherwise = invalid;
      await expect(save(branch)).rejects.toMatchObject({ code: 400 });
    }
    expect(await save(tree())).toEqual({ success: true, templateId: 'custom' });
    const restored = new LiveEditService(options, manager);
    const current = (await restored.getLiveWorkflow(key, author, 'abc'))!;
    expect(current.templates![1]).toMatchObject({ id: 'custom', stages: [{ id: step(1).id }], branch: current.branch });
    const restricted = tree();
    restricted.otherwiseBranch!.otherwiseBranch!.otherwise = [{ ...step(0), roles: ['edited-pool'] }];
    const changed = new LiveEditService({ ...options, workflow: rules(makeTemplate(restricted)) }, manager);
    expect((await changed.getLiveWorkflow(key, author, 'abc'))!.templates!.map(t => t.id)).toEqual(['paper']);
  });

  it('bounds the full tree and checks inactive schedules during startup', async () => {
    const configure = (branch: LiveReviewBranch) => workflowPolicy(rules(makeTemplate(branch)));
    const deep = tree();
    deep.otherwiseBranch!.matchedBranch!.otherwiseBranch = leaf(4, 10);
    expect(() => configure(deep)).toThrow();
    const cycle = leaf(1, 1);
    cycle.matchedBranch = cycle;
    expect(() => configure(cycle)).toThrow();
    const duplicate = tree();
    duplicate.otherwiseBranch!.otherwiseBranch!.otherwise = [step(7)];
    expect(() => configure(duplicate)).toThrow();
    const timed = tree();
    timed.otherwiseBranch!.otherwiseBranch!.otherwise = [{ ...step(0), dueInMs: 500, escalateAfterMs: 0 }];
    expect(() => configure(timed)).toThrow('directory');
    const live = new LiveEditService({ corpusId: 'timed', workflow: {
      ...rules(makeTemplate(timed)), resolveEscalations: () => [author],
    } });
    await expect(live.onInit()).rejects.toMatchObject({ code: 503 });
  });
});
