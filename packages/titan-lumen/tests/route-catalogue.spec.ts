import { describe, it, expect } from 'vitest';
import {
  LiveEditService, lumenRouteMigration, type LiveWorkflowOptions, type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, openAuthoringDatabase, hash } from './authoring-fixture.js';

const creator = { userId: 'Alex', roles: ['author', 'workflow-admin'] };
const writer = { userId: 'Sam', roles: ['author'] };
const reader = { userId: 'Kai', roles: ['peer', 'reviewer'] };
const key = { docId: 'first.md' }, text = '# Review';
const stage = { id: 'peer', label: 'Peer review', roles: ['peer'] };
const template = { id: 'brief', label: 'Short report', stages: [stage] };
const workflow: LiveWorkflowOptions = {
  authorRoles: ['author'], publisherRoles: ['publisher'], reviewerRoles: ['reviewer'],
  templates: [{ id: 'article', label: 'Article', stages: [stage] }],
  resolveReviewers: () => [reader], routeDesigner: { roles: ['workflow-admin'] },
};

async function setup() {
  const fixture = await createAuthoringFixture({ workflow });
  const state = await fixture.live.getLiveWorkflow(key, creator, text);
  expect(state?.designer).toMatchObject({ reviewerRoles: ['peer'], scheduling: false, escalations: false });
  const input = { ...key, template, expectedVersion: state!.designer!.version };
  return { ...fixture, input };
}
describe('Corpus review template catalogue', () => {
  it('serializes exact retries, refuses new definitions on a frozen draft and keeps its old acknowledgements', async () => {
    const { live, input, options, filename, manager } = await setup();
    const peer = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const saved = { success: true, templateId: template.id };
    expect(await Promise.all([live, peer].map(s => s.createLiveReviewTemplate(input, creator, text)))).toEqual([saved, saved]);
    const state = (await peer.getLiveWorkflow(key, creator, text))!;
    const request = { ...input, expectedVersion: state.designer!.version, template: { ...template, id: 'new', label: 'New' } };
    const review = { ...key, baseHash: hash(text), baseRevision: 0, version: 0, action: 'submit' as const,
      operationId: 'start', reviewerIds: [reader.userId], templateId: template.id, reviewPolicy: state.templates![1]!.reviewPolicy };
    expect(await live.writeLiveWorkflow(review, writer, text)).toMatchObject({ status: 'submitted' });
    expect(await peer.createLiveReviewTemplate(request, creator, text)).toEqual({ success: false, conflict: true });
    expect(await peer.createLiveReviewTemplate(input, creator, text)).toEqual(saved);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    expect(await db.selectFrom('lumen_review_routes').select('template_id').execute()).toEqual([{ template_id: 'brief' }]);
    expect(await peer.writeLiveWorkflow({ ...key, baseHash: hash(text), baseRevision: 0, version: 1,
      operationId: 'stop', action: 'withdraw' }, writer)).toMatchObject({ status: 'draft' });
    expect(await peer.createLiveReviewTemplate(request, creator)).toMatchObject({ success: true });
  });

  it('suspends routes after pool changes without blocking unrelated drafts, history or withdrawal', async () => {
    const { live, input, options, manager } = await setup();
    expect(await live.createLiveReviewTemplate(input, creator, text)).toMatchObject({ success: true });
    const original = (await live.getLiveWorkflow(key, creator, text))!;
    const base = { ...key, baseHash: hash(text), baseRevision: 0 };
    const submit = { ...base, version: 0, action: 'submit' as const, operationId: 'send',
      templateId: template.id, reviewPolicy: original.templates![1]!.reviewPolicy, reviewerIds: [reader.userId] };
    expect(await live.writeLiveWorkflow(submit, writer, text)).toMatchObject({ status: 'submitted' });
    const limited = new LiveEditService({ ...options, workflow: { ...workflow,
      templates: [{ id: 'new-pool', label: 'Editorial', stages: [{ ...stage, roles: ['editor'] }] }],
    } }, manager);
    const other = (await limited.getLiveWorkflow({ docId: 'other.md' }, creator, text))!;
    expect(other.templates?.map(t => t.id)).toEqual(['new-pool']);
    expect(other.designer?.reviewerRoles).toEqual(['editor']);
    expect(await limited.getLiveWorkflow(key, reader)).toMatchObject({ templateId: template.id,
      capabilities: { approve: false, requestChanges: false } });
    expect((await limited.listLiveInbox({}, reader)).items[0]).not.toHaveProperty('stageLabel');
    expect(await limited.writeLiveWorkflow({ ...base, version: 1, action: 'approve', operationId: 'vote' }, reader))
      .toEqual({ success: false, conflict: true });
    expect(await limited.writeLiveWorkflow({ ...base, version: 1, action: 'withdraw', operationId: 'back' }, writer))
      .toMatchObject({ status: 'draft' });
    expect((await limited.listLiveWorkflow(key, creator)).events[0]).toMatchObject({ action: 'withdraw', templateId: template.id });
    expect(await limited.writeLiveWorkflow({ ...submit, version: 2, operationId: 'again' }, writer))
      .toEqual({ success: false, conflict: true });
    expect(await limited.createLiveReviewTemplate(input, creator)).toMatchObject({ success: true });
    const create = { ...input, expectedVersion: other.designer!.version,
      template: { ...template, id: 'third', label: 'Third', stages: [{ ...stage, roles: ['editor'] }] } };
    expect(await limited.createLiveReviewTemplate(create, creator)).toMatchObject({ success: true });
    expect((await live.getLiveWorkflow(key, creator))!.templates!.map(t => t.id)).toEqual(['article', 'brief']);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    expect(await db.selectFrom('lumen_review_routes').select(['template_id', 'ordinal']).orderBy('ordinal').execute())
      .toEqual([{ template_id: 'brief', ordinal: 1 }, { template_id: 'third', ordinal: 2 }]);
  });

  it('suspends schedules when the host removes reminder or escalation permissions', async () => {
    const { manager, options } = await setup();
    const scheduled = { ...workflow, routeDesigner: { ...workflow.routeDesigner!, scheduling: true } };
    const initial = new LiveEditService({ ...options, workflow: { ...scheduled, resolveEscalations: () => [creator] } }, manager);
    const expectedVersion = (await initial.getLiveWorkflow(key, creator, text))!.designer!.version;
    const create = { ...key, expectedVersion, template: { ...template, stages: [{ ...stage, dueInMs: 1000,
      remindBeforeMs: 500, escalateAfterMs: 0 }] } };
    expect(await initial.createLiveReviewTemplate(create, creator, text)).toMatchObject({ success: true });
    for (const changed of [scheduled, { ...workflow, resolveEscalations: () => [creator] }]) {
      const restricted = new LiveEditService({ ...options, workflow: changed }, manager);
      const state = (await restricted.getLiveWorkflow(key, creator, text))!;
      expect(state.templates!.map(t => t.id)).toEqual(['article']);
      expect(state.designer?.version).not.toBe(expectedVersion);
      expect(await restricted.createLiveReviewTemplate(create, creator, text)).toMatchObject({ success: true });
    }
    expect((await initial.getLiveWorkflow(key, creator, text))!.templates!.map(t => t.id)).toEqual(['article', 'brief']);
  });

  it('never aliases a saved ID to a new definition and counts hidden entries toward the catalogue limit', async () => {
    const { live, input, options, manager } = await setup();
    await live.createLiveReviewTemplate(input, creator, text);
    const collision = new LiveEditService({ ...options, workflow: { ...workflow,
      templates: [{ ...template, label: 'New meaning' }],
    } }, manager);
    const empty = (await collision.getLiveWorkflow(key, creator, text))!;
    expect(empty.capabilities).toMatchObject({ submit: false, edit: true });
    expect(empty.templates).toBeUndefined();
    expect(empty.designer).toBeUndefined();
    expect(empty.templateId).toBeUndefined();
    for (const length of [15, 16]) {
      const current = Array.from({ length }, (_, i) => ({ id: 'static-' + i, label: 'Static ' + i,
        stages: [{ ...stage, roles: ['editor'] }] }));
      const full = new LiveEditService({ ...options, workflow: { ...workflow, templates: current } }, manager);
      const state = (await full.getLiveWorkflow(key, creator, text))!;
      expect(state.designer?.full).toBe(true);
      expect(state.templates).toHaveLength(length);
      expect(await full.createLiveReviewTemplate({ ...input, expectedVersion: state.designer!.version,
        template: { id: 'overflow', label: 'Overflow', stages: current[0]!.stages } }, creator, text))
        .toEqual({ success: false, conflict: true });
    }
  });

  it('persists an immutable template, recovers a missing acknowledgement and uses it from a separate writer', async () => {
    const { live, filename, input, options, manager } = await setup();
    const saved = { success: true, templateId: template.id };
    expect(await live.createLiveReviewTemplate(input, creator, text)).toEqual(saved);
    const reopened = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    expect(await reopened.createLiveReviewTemplate(input, creator, text)).toEqual(saved);
    const other = { docId: 'second.md' };
    const state = await reopened.getLiveWorkflow(other, writer, text);
    expect(state).not.toHaveProperty('designer');
    expect(state!.templates!.map(t => t.id)).toEqual(['article', 'brief']);
    const selected = state!.templates![1]!;
    expect(await live.writeLiveWorkflow({ ...other, baseHash: hash(text), baseRevision: 0, version: 0,
      action: 'submit', operationId: 'submit', reviewerIds: [reader.userId], templateId: selected.id,
      reviewPolicy: selected.reviewPolicy }, writer, text)).toMatchObject({ success: true });
    expect(await reopened.getLiveWorkflow(other, reader)).toMatchObject({ templateId: template.id, capabilities: { approve: true } });
    expect((await reopened.listLiveInbox({}, reader)).items).toMatchObject([{ stageLabel: stage.label }]);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await expect(lumenRouteMigration.down!(db)).rejects.toThrow(/Cannot discard/);
  });

  it('checks actor, source, role pools, schedule rights and configuration before creating any route', async () => {
    const { live, input, manager } = await setup();
    for (const user of [writer, { userId: 'other', roles: ['workflow-admin'] }])
      await expect(live.createLiveReviewTemplate(input, user, text)).rejects.toMatchObject({ code: 403 });
    await expect(live.createLiveReviewTemplate(input, creator, '---\naccess: restricted\n---\nSecret')).rejects.toMatchObject({ code: 403 });
    for (const illegal of [
      { ...stage, roles: ['publisher'] }, { ...stage, reviewers: 1, quorum: 2 },
      { ...stage, dueInMs: 1000, remindBeforeMs: 100 }, { ...stage, dueInMs: 1000, escalateAfterMs: 0 },
      { ...stage, canPublish: true },
    ]) await expect(live.createLiveReviewTemplate({ ...input, template: { ...template, stages: [illegal] } },
      creator, text)).rejects.toMatchObject({ code: 400 });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    expect(await db.selectFrom('lumen_review_routes').selectAll().execute()).toHaveLength(0);
  });

  it('blocks a stale save, an ID reused with another body and an ambiguous duplicate title', async () => {
    const { live, input } = await setup();
    expect(await live.createLiveReviewTemplate(input, creator, text)).toHaveProperty('success', true);
    const expectedVersion = (await live.getLiveWorkflow(key, creator, text))!.designer!.version;
    for (const changed of [
      { ...input, template: { ...template, id: 'c', label: 'Other' } },
      { ...input, template: { ...template, label: 'Changed' } },
      { ...input, expectedVersion, template: { ...template, id: 'dup', label: 'SHORT REPORT' } },
    ]) expect(await live.createLiveReviewTemplate(changed, creator, text)).toEqual({ success: false, conflict: true });
  });
});
