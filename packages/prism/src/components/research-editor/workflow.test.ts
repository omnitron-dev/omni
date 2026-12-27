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
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ docId, content, hash, revision: 1 }),
      readLiveEdits: async () => ({ docId, more: false, changes: [] }),
      saveLiveEdit: save,
      getLiveWorkflow: load,
      writeLiveWorkflow: write,
      getPublishedDocument: published,
      listLiveWorkflow: vi.fn(),
    },
  });
  await session.synchronize();
  return { session, api: session.workflow!, load, write, save, published };
}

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
