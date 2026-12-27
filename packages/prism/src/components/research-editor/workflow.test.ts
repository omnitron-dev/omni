import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ResearchCollaboration, type ResearchEditTransport } from './collaboration.js';
import type { ResearchWorkflowState, ResearchWorkflowTransport } from './workflow.js';

const docId = 'paper.md',
  content = 'Initial 📙',
  hash = createHash('sha256').update(content).digest('hex');
const draft: ResearchWorkflowState = {
  docId,
  headRevision: 1,
  headHash: hash,
  version: 0,
  status: 'draft',
  submittedBy: null,
  reviewedBy: null,
  publishedRevision: null,
  capabilities: {
    edit: true,
    comment: true,
    suggest: true,
    decide: true,
    submit: true,
    withdraw: false,
    approve: false,
    requestChanges: false,
    publish: false,
  },
};
const locked: ResearchWorkflowState = {
  ...draft,
  version: 1,
  status: 'submitted',
  submittedBy: 'Eli',
  capabilities: { ...draft.capabilities, edit: false, submit: false, decide: false, withdraw: true },
};
const patch = { from: 0, to: 0, patch: 'My ' };
async function setup(initial: ResearchWorkflowState = draft) {
  const load = vi.fn<ResearchWorkflowTransport['getLiveWorkflow']>().mockResolvedValue(initial);
  const write = vi.fn<ResearchWorkflowTransport['writeLiveWorkflow']>();
  const published = vi.fn<ResearchWorkflowTransport['getPublishedDocument']>();
  const save = vi.fn<ResearchEditTransport['saveLiveEdit']>();
  const directory = vi.fn<NonNullable<ResearchWorkflowTransport['listLiveReviewers']>>();
  const select = vi.fn<NonNullable<ResearchWorkflowTransport['suggestLiveReviewers']>>();
  const insights = vi.fn<NonNullable<ResearchWorkflowTransport['getLiveReviewAnalytics']>>();
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ docId, content, hash, revision: 1 }),
      readLiveEdits: async () => ({ docId, more: false, changes: [] }),
      saveLiveEdit: save,
      listLiveReviewers: directory,
      suggestLiveReviewers: select,
      getLiveReviewAnalytics: insights,
      getLiveWorkflow: load,
      writeLiveWorkflow: write,
      getPublishedDocument: published,
      listLiveWorkflow: vi.fn(),
    },
  });
  await session.synchronize();
  return { session, api: session.workflow!, load, write, save, published, directory, select, insights };
}

const science = { id: 'science', label: 'Peer review', reviewerId: null, status: 'pending', version: null } as const;
const copy = { ...science, id: 'copy', label: 'Copy editing' };
const reviewPolicy = 'a'.repeat(64);
const staged = { ...draft, reviewPolicy, stages: [science, copy] };
it('accepts complete proposals only for the reviewed revision and does not auto-submit', async () => {
  const { session, api, select, write, load } = await setup(staged);
  const flow = session.getSnapshot().workflow!;
  select
    .mockResolvedValueOnce({ success: true, reviewerIds: ['A'] })
    .mockResolvedValueOnce({ success: true, reviewerIds: ['A', 'A'] })
    .mockResolvedValueOnce({ success: true, reviewerIds: ['A', 'B'] });
  await expect(api.suggestReviewers(flow)).rejects.toThrow();
  await expect(api.suggestReviewers(flow)).rejects.toThrow();
  await expect(api.suggestReviewers(flow)).resolves.toEqual({ success: true, reviewerIds: ['A', 'B'] });
  expect(select).toHaveBeenCalledWith({ docId, version: 0, baseRevision: 1, baseHash: hash, reviewPolicy });
  let finish!: (value: { success: true; reviewerIds: string[] }) => void;
  select.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const response = api.suggestReviewers(flow);
  load.mockResolvedValue(locked);
  await session.refreshWorkflow();
  finish({ success: true, reviewerIds: ['A', 'B'] });
  await expect(response).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
});
it('rejects inconsistent branch evidence and stale analytics', async () => {
  const { session, api, load, insights } = await setup(locked);
  insights.mockResolvedValue({ docId, observedAt: 1000, rounds: [], more: false });
  await expect(api.analytics()).rejects.toThrow();
  const invalid = {
    ...staged,
    templateId: 'main',
    templateLabel: 'Main',
    branch: { when: { metric: 'tableCount' as const, atLeast: 1 }, actual: 0, selected: 'primary' as const },
  };
  load.mockResolvedValue({
    ...invalid,
    templates: [{ id: 'main', label: 'Main', stages: staged.stages, reviewPolicy, branch: invalid.branch }],
  });
  await expect(api.load()).rejects.toThrow();
  expect(session.getSnapshot().workflow?.status).toBe('submitted');
});
const panel = {
  ...science,
  reviewers: Array.from({ length: 3 }, () => ({ reviewerId: null, status: 'pending', version: null }) as const),
  quorum: 2,
  dueInMs: 7200000,
  remindBeforeMs: 3600000,
};
const peerReview = {
  ...locked,
  reviewPolicy,
  capabilities: { ...locked.capabilities, approve: true, requestChanges: true, withdraw: false },
  stages: [
    {
      ...panel,
      status: 'current',
      dueAt: 8200000,
      remindAt: 4600000,
      reviewers: ['Lee', 'Jo', 'Nia'].map((reviewerId) => ({ reviewerId, status: 'current' as const, version: null })),
    },
  ],
} as const;

it('binds assignment order and directory reads to the selected template even if stage IDs overlap', async () => {
  const templates = [
    { id: 'report', label: 'Short report', reviewPolicy, stages: [science] },
    { id: 'paper', label: 'Paper', reviewPolicy: 'b'.repeat(64), stages: [panel, copy] },
  ];
  const form = {
    ...draft,
    reviewPolicy,
    templateId: 'report',
    templateLabel: 'Short report',
    stages: [science],
    templates,
  };
  const { api, directory, session, load } = await setup(form);
  const assignment = { templateId: 'paper', reviewerIds: ['Lee', 'Jo', 'Nia', 'Abe'] };
  const result = {
    docId,
    headHash: hash,
    headRevision: 1,
    version: 0,
    stageId: 'science',
    targets: [{ userId: 'Lee' }],
  };
  directory
    .mockResolvedValueOnce({ ...result, templateId: 'report', reviewPolicy })
    .mockResolvedValueOnce({ ...result, templateId: 'paper', reviewPolicy: templates[1]!.reviewPolicy });
  await expect(api.reviewers('science', 'Lee', 20, 'paper')).rejects.toThrow();
  expect(await api.reviewers('science', 'Lee', 20, 'paper')).toEqual(['Lee']);
  expect(directory).toHaveBeenCalledWith({ docId, stageId: 'science', templateId: 'paper', query: 'Lee', limit: 20 });
  expect(() => api.command(form, 'submit', undefined, { reviewerIds: ['Lee'] })).toThrow();
  expect(() =>
    api.command(form, 'submit', undefined, { ...assignment, reviewerIds: ['Lee', 'Jo', 'Lee', 'Abe'] })
  ).toThrow();
  expect(api.command(form, 'submit', undefined, assignment)).toMatchObject({
    ...assignment,
    reviewPolicy: templates[1]!.reviewPolicy,
  });
  load.mockResolvedValue({ ...form, templates: [templates[0]!, { ...templates[1]!, reviewPolicy: 'c'.repeat(64) }] });
  await session.refreshWorkflow();
  expect(() => api.command(form, 'submit', undefined, assignment)).toThrow();
});

it('keeps a concurrent vote valid only within the same active group and checks the quorum receipt', async () => {
  const { api, load, session, write } = await setup(peerReview);
  const command = api.command(peerReview, 'approve');
  write
    .mockResolvedValueOnce({ success: true, version: 2, status: 'approved' })
    .mockResolvedValueOnce({ success: true, version: 4, status: 'approved' })
    .mockResolvedValueOnce({ success: true, version: 3, status: 'approved' });
  await expect(api.write(command)).rejects.toThrow();
  await expect(api.write(command)).rejects.toThrow();
  await expect(api.write(command)).resolves.toMatchObject({ version: 3 });
  const active = peerReview.stages[0];
  const reviewers = active.reviewers.map((s, i) => (i === 2 ? { ...s, status: 'approved' as const, version: 2 } : s));
  load.mockResolvedValue({ ...peerReview, version: 2, stages: [{ ...active, reviewers }] });
  await session.refreshWorkflow();
  expect(api.command(peerReview, 'approve')).toMatchObject({ version: 1 });
  load.mockResolvedValue({ ...peerReview, version: 3, stages: [{ ...active, reviewers }] });
  await session.refreshWorkflow();
  expect(() => api.command(peerReview, 'approve')).toThrow();
});

it('lets an author replace one unvoted seat while keeping completed votes', async () => {
  const active = peerReview.stages[0];
  const reviewers = active.reviewers.map((s, i) => (i === 1 ? { ...s, status: 'approved' as const, version: 2 } : s));
  const latest = {
    ...peerReview,
    version: 2,
    stages: [{ ...active, reviewers }],
    capabilities: { ...locked.capabilities, reassign: true },
  };
  const { api } = await setup(latest);
  const input = { stageId: science.id, reviewerId: 'Rei' };
  expect(() => api.command(latest, 'reassign', undefined, input)).toThrow();
  expect(() => api.command(latest, 'reassign', undefined, { ...input, previousReviewerId: 'Jo' })).toThrow();
  expect(api.command(latest, 'reassign', undefined, { ...input, previousReviewerId: 'Lee' })).toMatchObject({
    ...input,
    previousReviewerId: 'Lee',
  });
});

it('scopes delegate searches to the authenticated seat and binds a non-empty reason to the handoff', async () => {
  const flow = { ...peerReview, capabilities: { ...peerReview.capabilities, delegate: true } };
  const { api, directory, write } = await setup(flow);
  const assignment = { stageId: science.id, reviewerId: 'Sam' };
  const page = {
    docId,
    stageId: science.id,
    headHash: hash,
    headRevision: 1,
    version: flow.version,
    reviewPolicy,
    targets: [{ userId: 'Sam' }],
  };
  directory.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, purpose: 'delegate' });
  await expect(api.reviewers(science.id, 'Sam', 20, undefined, 'delegate')).rejects.toThrow();
  expect(await api.reviewers(science.id, 'Sam', 20, undefined, 'delegate')).toEqual(['Sam']);
  expect(directory).toHaveBeenCalledWith({ docId, stageId: science.id, purpose: 'delegate', query: 'Sam', limit: 20 });
  expect(() => api.command(flow, 'delegate', ' ', assignment)).toThrow();
  expect(() => api.command(flow, 'delegate', 'Busy', { ...assignment, previousReviewerId: 'Lee' })).toThrow();
  expect(() => api.command(flow, 'delegate', 'Busy', { ...assignment, reviewerId: 'Jo' })).toThrow();
  const command = api.command(flow, 'delegate', '  Independent check  ', assignment);
  expect(command).toMatchObject({ ...assignment, note: 'Independent check', action: 'delegate' });
  await expect(api.write({ ...command, note: '' })).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
});

it('rejects invalid quorum, deadline and duplicate voters before rendering controls', async () => {
  const { api, load } = await setup(peerReview);
  const stage = peerReview.stages[0];
  for (const wrong of [
    { quorum: 4 },
    { quorum: 0 },
    { quorum: undefined },
    { quorum: 1, reviewers: [stage.reviewers[0]!] },
    { reviewers: [{ ...stage.reviewers[0], activeSince: peerReview.version + 1 }, ...stage.reviewers.slice(1)] },
    { remindAt: stage.dueAt },
    { escalateAfterMs: 0, escalateAt: stage.dueAt - 1 },
    { escalateAfterMs: -1 },
    { escalateAt: stage.dueAt },
    { dueInMs: -1 },
    { reviewers: [stage.reviewers[0]!, stage.reviewers[0]!] },
  ]) {
    load.mockResolvedValue({ ...peerReview, stages: [{ ...stage, ...wrong }] });
    await expect(api.load()).rejects.toThrow();
  }
});
const first = {
  ...locked,
  reviewPolicy,
  stages: [
    { ...science, status: 'current', reviewerId: 'Lin' },
    { ...copy, reviewerId: 'Kim' },
  ],
  capabilities: { ...locked.capabilities, reassign: true },
} as const;
const second = {
  ...first,
  version: 2,
  stages: [
    { ...science, status: 'approved', reviewerId: 'Lin', version: 2 },
    { ...copy, status: 'current', reviewerId: 'Kim' },
  ],
} as const;

it('binds each selected directory entry to exactly one stage and retries the original ordered list', async () => {
  const { session, api, directory, write, load } = await setup(staged);
  const response = {
    docId,
    reviewPolicy,
    headHash: hash,
    headRevision: 1,
    stageId: 'science',
    version: 0,
    targets: [{ userId: 'Lin' }],
  };
  directory.mockResolvedValueOnce(response).mockResolvedValueOnce({ ...response, stageId: 'copy' });
  expect(await api.reviewers('science', ' Li ')).toEqual(['Lin']);
  expect(directory).toHaveBeenCalledWith({ docId, stageId: 'science', query: 'Li', limit: 20 });
  await expect(api.reviewers('science')).rejects.toThrow();
  await expect(api.reviewers('unlisted')).rejects.toThrow();
  expect(directory).toHaveBeenCalledTimes(2);
  expect(() => api.command(staged, 'submit')).toThrow();
  for (const reviewerIds of [['Lin'], ['Lin', 'Lin'], ['Lin', ' '], ['Lin', 'Kim', 'Joe']]) {
    expect(() => api.command(staged, 'submit', undefined, { reviewerIds })).toThrow();
  }
  const reviewerIds = ['Lin', 'Kim'];
  const command = api.command(staged, 'submit', undefined, { reviewerIds });
  reviewerIds.reverse();
  write
    .mockRejectedValueOnce(new Error('Lost ACK'))
    .mockResolvedValue({ success: true, version: 1, status: 'submitted' });
  await expect(api.write(command)).rejects.toThrow('Lost ACK');
  load.mockResolvedValue(first);
  await session.refreshWorkflow();
  await api.write(command);
  expect(write.mock.calls[0]).toEqual(write.mock.calls[1]);
  expect(write.mock.calls[1]![0].reviewerIds).toEqual(['Lin', 'Kim']);
  expect(write.mock.calls[1]![0].reviewPolicy).toBe(reviewPolicy);
});

it('requires fresh assignments after a policy change even on the same draft and version', async () => {
  const { session, api, directory, load, write } = await setup(staged);
  const assignment = { reviewerIds: ['Lee', 'Kim'] };
  const oldCommand = api.command(staged, 'submit', undefined, assignment);
  const changed = { ...staged, reviewPolicy: 'b'.repeat(64), stages: [copy, science] };
  directory.mockResolvedValueOnce({
    docId,
    headHash: hash,
    headRevision: 1,
    version: 0,
    reviewPolicy: changed.reviewPolicy,
    stageId: 'science',
    targets: [{ userId: 'Lee' }],
  });
  load.mockResolvedValue(changed);
  await expect(api.reviewers('science')).rejects.toThrow();
  expect(session.getSnapshot().workflow?.reviewPolicy).toBe(changed.reviewPolicy);
  expect(() => api.command(staged, 'submit', undefined, assignment)).toThrow();
  expect(api.command(changed, 'submit', undefined, assignment).reviewPolicy).toBe(changed.reviewPolicy);
  await expect(api.write({ ...oldCommand, reviewPolicy: 'invalid' })).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
});

it('refuses to reassign finished stages and invalidates pending directory reads on the next decision', async () => {
  const { session, api, directory, load } = await setup(first);
  let finish!: () => void;
  directory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            docId,
            reviewPolicy,
            headHash: hash,
            headRevision: 1,
            stageId: 'science',
            version: 1,
            targets: [{ userId: 'Ada' }],
          });
      })
  );
  const pending = api.reviewers('science');
  load.mockResolvedValue(second);
  await session.refreshWorkflow();
  finish();
  await expect(pending).rejects.toThrow();
  const assignment = { stageId: 'science', reviewerId: 'Ada' };
  expect(() => api.command(first, 'reassign', undefined, assignment)).toThrow();
  expect(() => api.command(second, 'reassign', undefined, assignment)).toThrow();
  expect(() => api.command(second, 'reassign', undefined, { stageId: 'copy', reviewerId: 'Lin' })).toThrow();
  expect(api.command(second, 'reassign', undefined, { stageId: 'copy', reviewerId: 'Ada' })).toMatchObject({
    version: 2,
    stageId: 'copy',
    reviewerId: 'Ada',
  });
});

it('keeps an intermediate approval frozen, rejects an inconsistent route and a false final receipt', async () => {
  const reviewer = {
    ...first,
    capabilities: { ...first.capabilities, approve: true, withdraw: false, reassign: false },
  };
  const { session, api, load, write } = await setup(reviewer);
  load.mockResolvedValue({ ...second, capabilities: reviewer.capabilities });
  const cmd = api.command(reviewer, 'approve');
  write
    .mockResolvedValueOnce({ success: true, status: 'approved', version: 2 })
    .mockResolvedValueOnce({ success: true, status: 'submitted', version: 2 });
  await expect(api.write(cmd)).rejects.toThrow();
  await expect(api.write(cmd)).resolves.toMatchObject({ status: 'submitted' });
  expect(session.getSnapshot().readOnly).toBe(true);
  load.mockResolvedValue({ ...second, stages: [second.stages[1], second.stages[0]] });
  await session.refreshWorkflow();
  expect(session.getSnapshot().workflowError).toBe(true);
});

it('does not turn a read-only review into an edit or self-approval', async () => {
  const { session, api, save } = await setup(locked);
  expect(session.getSnapshot()).toMatchObject({ readOnly: true, workflow: locked });
  expect(session.edit(patch, content)).toBe(false);
  expect(() => api.command(locked, 'approve')).toThrow();
  expect(() => api.command(draft, 'submit')).toThrow();
  expect(api.command(locked, 'withdraw')).toMatchObject({ version: 1, baseRevision: 1, baseHash: hash });
  await session.synchronize();
  expect(save).not.toHaveBeenCalled();
});

it('keeps unsent edits when a concurrent submission blocks saving the same revision', async () => {
  const { session, api, save, load } = await setup();
  expect(session.edit(patch, content)).toBe(true);
  expect(() => api.command(draft, 'submit')).toThrow();
  save.mockResolvedValue({ success: false, revision: 1, workflowBlocked: true, conflict: true });
  load.mockResolvedValue(locked);
  await session.synchronize();
  expect(session.getSnapshot()).toMatchObject({ status: 'ready', source: 'My ' + content, pending: 1, readOnly: true });
  await session.synchronize();
  expect(save).toHaveBeenCalledTimes(1);
  load.mockResolvedValue({ ...draft, version: 2 });
  await session.refreshWorkflow();
  expect(session.getSnapshot()).toMatchObject({ pending: 1, readOnly: false });
  expect(save).toHaveBeenCalledTimes(1);
});

it('retries the same decision after an unknown outcome, even when a push already locked the head', async () => {
  const { session, api, load, write } = await setup();
  const command = api.command(draft, 'submit', '  Ready  ');
  write
    .mockRejectedValueOnce(new Error('Lost ACK'))
    .mockResolvedValue({ success: true, status: 'submitted', version: 1 });
  await expect(api.write(command)).rejects.toThrow('Lost ACK');
  load.mockResolvedValue(locked);
  await session.refreshWorkflow();
  await expect(api.write(command)).resolves.toMatchObject({ success: true, version: 1 });
  expect(write.mock.calls).toEqual([[{ docId, ...command }], [{ docId, ...command }]]);
  expect(command.note).toBe('Ready');
  expect(session.getSnapshot().readOnly).toBe(true);
});

it('requires feedback, rejects impossible receipts and never applies a stale decision to a new version', async () => {
  const reviewer = {
    ...locked,
    capabilities: { ...locked.capabilities, approve: true, requestChanges: true, withdraw: false },
  };
  const { api, write, session, load } = await setup(reviewer);
  expect(() => api.command(reviewer, 'requestChanges', '   ')).toThrow();
  const action = api.command(reviewer, 'requestChanges', 'Explain the units');
  write
    .mockResolvedValueOnce({ success: true, status: 'approved', version: 2 })
    .mockResolvedValue({ success: false, conflict: true });
  await expect(api.write(action)).rejects.toThrow();
  load.mockResolvedValue({ ...draft, version: 2 });
  expect(await api.write(action)).toEqual({ success: false, conflict: true });
  expect(() => api.command(reviewer, 'approve')).toThrow();
  expect(session.getSnapshot().workflow?.version).toBe(2);
});

it('reports a publication constraint separately from a stale decision without changing the approval', async () => {
  const approved = {
    ...locked,
    status: 'approved' as const,
    version: 2,
    reviewedBy: 'Ada',
    capabilities: { ...locked.capabilities, publish: true, withdraw: false },
  };
  const { api, write, session } = await setup(approved);
  write.mockResolvedValue({ success: false, conflict: true, publicationBlocked: true });
  expect(await api.write(api.command(approved, 'publish'))).toEqual({
    success: false,
    conflict: true,
    publicationBlocked: true,
  });
  expect(session.getSnapshot().workflow).toEqual(approved);
});

it('fails closed on unknown or stale workflow state and purges the view on access loss', async () => {
  const { session, load } = await setup(locked);
  load
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('Offline'))
    .mockRejectedValueOnce(Object.assign(new Error('Access ended'), { status: 403 }));
  for (let i = 0; i < 3; i++) {
    await session.refreshWorkflow();
    expect(session.getSnapshot()).toMatchObject({ readOnly: true, workflowError: true });
    expect(session.edit(patch, content)).toBe(false);
  }
  await session.refreshWorkflow();
  expect(session.getSnapshot()).toMatchObject({ status: 'denied', source: undefined, workflow: undefined });
});

it('checks both the approved revision and its bytes before previewing a published copy', async () => {
  const { api, published } = await setup({ ...draft, version: 3, status: 'published', publishedRevision: 1 });
  const item = { docId, hash, revision: 1, content, publishedAt: 20 };
  published
    .mockResolvedValueOnce({ ...item, content: 'Wrong' })
    .mockResolvedValueOnce({ ...item, revision: 0 })
    .mockResolvedValue(item);
  await expect(api.published()).rejects.toThrow();
  await expect(api.published()).rejects.toThrow();
  await expect(api.published()).resolves.toEqual(item);
});
