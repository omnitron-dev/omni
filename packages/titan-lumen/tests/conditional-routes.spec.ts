import { describe, expect, it, vi } from 'vitest';
import {
  LiveEditService, type LiveReviewCondition, type LiveReviewTemplate, type LiveWorkflowOptions,
  type LiveWorkflowWrite, type LumenAuthoringDatabase,
} from '../src/index.js';
import { policyId, templateChoices } from '../src/live/routes.js';
import { createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';

const author = { userId: 'writer', roles: ['author'] };
const publisher = { userId: 'publisher', roles: ['press'] };
const proof = { userId: 'mathematician', roles: ['reviewer', 'proof'] };
const copy = { userId: 'editor', roles: ['reviewer', 'copy'] };
const full = { id: 'proof', label: 'Verify results', roles: ['proof'] };
const brief = { id: 'copy', label: 'Read text', roles: ['copy'] };
const key = { docId: 'paper.md' };
const formula = { metric: 'formulaCount', atLeast: 1 } as const;
const conflict = { success: false, conflict: true };
function template(when: LiveReviewCondition = formula): LiveReviewTemplate {
  return { id: 'research', label: 'Research', stages: [full], branch: { when, otherwise: [brief] } };
}
function rules(...templates: LiveReviewTemplate[]): LiveWorkflowOptions {
  return { authorRoles: ['author'], reviewerRoles: ['reviewer'], publisherRoles: ['press'], publicRead: true,
    templates: templates.length ? templates : [template()],
    resolveReviewers: ({ userIds }) => [proof, copy].filter(user => !userIds || userIds.includes(user.userId)) };
}
function submission(content: string, reviewerId: string, version = 0, baseRevision = 0): LiveWorkflowWrite {
  return { ...key, action: 'submit', operationId: 'send-' + version, version, baseHash: hash(content), baseRevision,
    templateId: 'research', reviewPolicy: policyId(rules(), 'research'), reviewerIds: [reviewerId] };
}

describe('revision-bound conditional review routes', () => {
  it('counts source code units and actual AST tables and formulas, excluding code and escaped syntax', async () => {
    const source = ['# 😀', '', '| Data |', '| --- |', '| $a$ |', '', '$$', 'a + b', '$$', '',
      'Inline `$ignored$` and \\$escaped\\$', '', '~~~', '| x |', '| --- |', '| $ignored$ |', '~~~'].join('\r\n');
    const metrics: LiveReviewCondition[] = [
      { metric: 'sourceLength', atLeast: source.length },
      { metric: 'formulaCount', atLeast: 2 },
      { metric: 'tableCount', atLeast: 2 },
    ];
    const definitions = metrics.map(when => ({ ...template(when), id: when.metric, label: when.metric }));
    const { live } = await createAuthoringFixture({ workflow: rules(...definitions) });
    const state = (await live.getLiveWorkflow(key, author, source))!;
    expect(state.templates!.map(t => t.branch)).toEqual([
      { when: metrics[0], actual: source.length, selected: 'primary' },
      { when: metrics[1], actual: 2, selected: 'primary' },
      { when: metrics[2], actual: 1, selected: 'otherwise' },
    ]);
    expect(state.branch).toEqual(state.templates![0]!.branch);
    expect(state.templates!.map(t => t.stages.map(s => s.id))).toEqual([['proof'], ['proof'], ['copy']]);
  });

  it('authorizes only the selected stage before directory lookup, during review and on publication', async () => {
    const workflow = rules(), source = 'Short report';
    const directory = vi.fn(workflow.resolveReviewers!);
    const { live, options, filename } = await createAuthoringFixture({ workflow: { ...workflow, resolveReviewers: directory } });
    const criteria = { ...key, templateId: 'research' };
    await expect(live.listLiveReviewers({ ...criteria, stageId: full.id }, author, source)).rejects.toMatchObject({ code: 404 });
    expect(directory).not.toHaveBeenCalled();
    const page = await live.listLiveReviewers({ ...criteria, stageId: brief.id }, author, source);
    expect(page.targets).toEqual([{ userId: copy.userId }]);
    const input = submission(source, copy.userId);
    expect(await live.suggestLiveReviewers({ ...criteria, version: 0, baseRevision: 0, baseHash: hash(source),
      reviewPolicy: page.reviewPolicy! }, author, source)).toEqual({ success: true, reviewerIds: [copy.userId] });
    await expect(live.writeLiveWorkflow({ ...input, branch: 'primary' } as LiveWorkflowWrite, author, source))
      .rejects.toMatchObject({ code: 400 });
    expect(await live.writeLiveWorkflow(submission(source, proof.userId), author, source)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(input, author, source)).toMatchObject({ status: 'submitted' });
    expect((await live.listLiveInbox({}, copy)).items).toMatchObject([{ stageLabel: brief.label }]);
    expect((await live.listLiveInbox({}, proof)).items).toEqual([]);
    const branch = { when: formula, actual: 0, selected: 'otherwise' };
    expect(await live.getLiveWorkflow(key, copy)).toMatchObject({ branch, capabilities: { approve: true } });
    const base = { ...key, baseRevision: 0, baseHash: hash(source) };
    const vote = { ...base, action: 'approve' as const, operationId: 'vote', version: 1 };
    expect(await live.writeLiveWorkflow(vote, proof)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(vote, copy)).toMatchObject({ status: 'approved' });
    const restarted = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    expect(await restarted.writeLiveWorkflow({ ...base, action: 'publish', operationId: 'press', version: 2 }, publisher))
      .toMatchObject({ status: 'published' });
    expect(await restarted.writeLiveWorkflow(input, author)).toEqual({ success: true, status: 'submitted', version: 1 });
    expect((await restarted.listLiveWorkflow(key, author)).events.map(e => e.branch)).toEqual([branch, branch, branch]);
    expect(await restarted.getPublishedDocument(key.docId)).toMatchObject({ revision: 0, content: source });
  });

  it('recomputes a new submission after changes without reinterpreting the original receipt', async () => {
    const { live } = await createAuthoringFixture({ workflow: rules() });
    const source = 'Proof of $x$', next = 'A summary';
    const input = submission(source, proof.userId);
    expect(await live.writeLiveWorkflow(input, author, source)).toMatchObject({ version: 1 });
    const base = { ...key, baseRevision: 0, baseHash: hash(source) };
    expect(await live.writeLiveWorkflow({ ...base, version: 1, action: 'requestChanges', operationId: 'revise',
      note: 'Summarize' }, proof)).toMatchObject({ status: 'changesRequested' });
    expect(await live.applyEdit({ ...base, patch: next, mode: 'replace' }, author)).toMatchObject({ revision: 1 });
    expect(await live.getLiveWorkflow(key, author)).toMatchObject({ branch: { selected: 'otherwise' } });
    expect(await live.writeLiveWorkflow(submission(source, copy.userId, 2), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(submission(next, proof.userId, 2, 1), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(submission(next, copy.userId, 2, 1), author)).toMatchObject({ version: 3 });
    expect(await live.writeLiveWorkflow(input, author)).toMatchObject({ version: 1 });
    const history = await live.listLiveWorkflow(key, author);
    expect(history.events.map(e => [e.revision, e.branch?.selected, e.branch?.actual]))
      .toEqual([[1, 'otherwise', 0], [0, 'primary', 1], [0, 'primary', 1]]);
  });

  it('binds the threshold and both routes, allows withdrawal after policy drift and detects receipt corruption', async () => {
    const source = '$x$';
    const { live, manager, options } = await createAuthoringFixture({ workflow: rules() });
    const submit = submission(source, proof.userId);
    await live.writeLiveWorkflow(submit, author, source);
    const base = { ...key, version: 1, baseHash: hash(source), baseRevision: 0 };
    const changed = rules({ ...template(), branch: { when: formula, otherwise: [{ ...brief, label: 'New' }] } });
    expect(policyId(changed, 'research')).not.toBe(submit.reviewPolicy);
    expect(policyId(rules(template({ ...formula, atLeast: 2 })), 'research')).not.toBe(submit.reviewPolicy);
    const updated = new LiveEditService({ ...options, workflow: changed }, manager);
    expect(await updated.writeLiveWorkflow({ ...base, action: 'approve', operationId: 'vote' }, proof)).toEqual(conflict);
    expect(await updated.writeLiveWorkflow({ ...base, action: 'withdraw', operationId: 'stop' }, author))
      .toMatchObject({ status: 'draft' });
    expect(await updated.writeLiveWorkflow({ ...submit, operationId: 'stale', version: 2 }, author)).toEqual(conflict);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const row = await db.selectFrom('lumen_workflow_events').select('stage_record').where('version', '=', 1).executeTakeFirstOrThrow();
    const record = JSON.parse(row.stage_record!);
    record.branch.actual = 0;
    await db.updateTable('lumen_workflow_events').set({ stage_record: JSON.stringify(record) }).where('version', '=', 1).execute();
    await expect(updated.listLiveWorkflow(key, author)).rejects.toThrow('integrity');
  });

  it('checks author-designed alternate roles, labels, scheduling grants and inactive-stage permissions', async () => {
    const workflow = { ...rules(), routeDesigner: { roles: ['author'] } };
    const { live, manager, options } = await createAuthoringFixture({ workflow });
    const source = 'A study of $x$';
    const { designer } = (await live.getLiveWorkflow(key, author, source))!;
    expect(designer?.reviewerRoles).toEqual(['copy', 'proof']);
    const create = (otherwise: typeof brief[]) => live.createLiveReviewTemplate({ ...key, expectedVersion: designer!.version,
      template: { id: 'custom', label: 'Custom', stages: [full], branch: { when: formula, otherwise } } }, author, source);
    for (const alt of [[{ ...brief, roles: ['unknown'] }], [{ ...brief, dueInMs: 1000, remindBeforeMs: 500 }],
      [brief, { ...brief, id: 'duplicate-label' }]])
      await expect(create(alt)).rejects.toMatchObject({ code: 400 });
    await expect(create([brief])).resolves.toEqual({ success: true, templateId: 'custom' });
    const alternate = (await live.getLiveWorkflow({ docId: 'note.md' }, author, 'Summary'))!.templates![1]!;
    expect(alternate).toMatchObject({ id: 'custom', branch: { selected: 'otherwise' }, stages: [{ id: 'copy' }] });
    const restricted = new LiveEditService({ ...options, workflow: { ...workflow,
      templates: [{ id: 'base', label: 'Base', stages: [full] }] } }, manager);
    const state = (await restricted.getLiveWorkflow(key, author, source))!;
    expect(state.templates!.map(t => t.id)).toEqual(['base']);
  });

  it('refuses structural decisions when the source fails to parse', async () => {
    const source = '## First {#duplicate}\n\n## Second {#duplicate}';
    expect(() => templateChoices(rules(), source, key.docId)).toThrow('Cannot evaluate');
    const { live } = await createAuthoringFixture({ workflow: rules() });
    await expect(live.writeLiveWorkflow(submission(source, copy.userId), author, source)).rejects.toThrow();
    expect(await live.getDocument(key.docId)).toBeUndefined();
  });

  it('rejects malformed, nested or oversized alternatives and requires the scheduler for either path', async () => {
    const make = (branch: unknown) => new LiveEditService({ corpusId: 'branches',
      workflow: rules({ ...template(), branch } as LiveReviewTemplate) });
    const otherwise = [brief];
    for (const bad of [null, {}, { when: formula }, { when: formula, otherwise: [] },
      { when: formula, otherwise, script: 'invalid' }, { when: formula, otherwise: [full] },
      { when: formula, otherwise: [{ ...brief, branch: {} }] },
      { when: formula, otherwise: [{ ...brief, dueInMs: 10, escalateAfterMs: 0 }] },
      { when: formula, otherwise: Array.from({ length: 9 }, (_, i) => ({ ...brief, id: 's' + i })) },
      { when: formula, otherwise: Array.from({ length: 3 }, (_, i) => ({ ...brief, id: 's' + i, reviewers: 8 })) },
      ...[0, 2.5, 2_147_483_648, NaN, Infinity, '1'].map(atLeast => ({ when: { ...formula, atLeast }, otherwise })),
      ...[{ ...formula, extra: true }, { ...formula, metric: 'regex' }].map(when => ({ when, otherwise }))])
      expect(() => make(bad)).toThrow();
    const scheduled = make({ when: formula, otherwise: [{ ...brief, dueInMs: 1000, remindBeforeMs: 200 }] });
    await expect(scheduled.onInit()).rejects.toMatchObject({ code: 503 });
  });
});
