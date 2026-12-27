import { createHash } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { matches, type ResearchChange } from '../research/changes.js';
import {
  ResearchCollaboration,
  type ResearchEdit,
  type ResearchEditEvent,
  type ResearchEditTransport,
} from './collaboration.js';
import { CollaborativeResearchEditor } from './collaborative-editor.js';
import { snapshot } from './draft-snapshot.js';
import type { ResearchDraft, ResearchDraftStore } from './drafts.js';
import { extendChanges, planMerge } from './merge.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const splice = (a: string, { from, to, patch }: ResearchEdit) => a.slice(0, from) + patch + a.slice(to);
const start = '😀 red | red | blue | green\r\n';
const docId = 'sample';
afterEach(cleanup);

function setup() {
  let content = start;
  const log: ResearchEditEvent[] = [];
  const change = (edit: ResearchEdit) => {
    content = splice(content, edit);
    const event = { ...edit, revision: log.length + 1, hash: hash(content), operationId: null };
    log.push(event);
    return { success: true, revision: event.revision, hash: event.hash, content };
  };
  const rpc: ResearchEditTransport = {
    getEditableDocument: async () => ({ docId, content, hash: hash(content), revision: log.length }),
    saveLiveEdit: vi.fn(async (edit) => change(edit)),
    readLiveEdits: async (cursor) => ({ docId, changes: log.slice(cursor.afterRevision), more: false }),
  };
  const current = () => content;
  let saved: ResearchDraft | undefined;
  const store: ResearchDraftStore = {
    scope: { userId: 'a', corpusId: 'corpus', docId, slotId: 'one' },
    save: async (draft) => {
      saved = snapshot(draft);
    },
    load: async () => saved,
    revoke: async () => {
      saved = undefined;
    },
    clear: async () => {
      saved = undefined;
    },
    close() {},
    onRevoke: () => () => {},
  };
  const open = () => new ResearchCollaboration({ docId, transport: rpc, draftStore: store });
  return { open, session: open(), change, current, rpc };
}
const localChanges = (s: ResearchCollaboration) => {
  for (const [word, patch] of [
    ['red', 'bright'],
    ['blue', 'navy'],
    ['green', 'teal'],
  ]) {
    const text = s.getSnapshot().source!;
    const from = text.lastIndexOf(word);
    expect(s.edit({ from, to: from + word.length, patch }, text)).toBe(true);
  }
};
const remoteChanges = ({ change, current }: ReturnType<typeof setup>) => {
  for (const [word, patch] of [
    ['red', 'pink'],
    ['blue', 'azure'],
  ]) {
    const from = current().lastIndexOf(word);
    change({ from, to: from + word.length, patch });
  }
  change({ from: 0, to: 0, patch: '# Note\r\n' });
};
describe('review overlapping edits against their actual ancestor', () => {
  it('preserves repeated words, separate remote changes and per-conflict decisions', async () => {
    const doc = setup(),
      { session } = doc;
    await session.synchronize();
    localChanges(session);
    remoteChanges(doc);
    await session.synchronize();
    await session.flushDraft();
    expect(doc.rpc.saveLiveEdit).not.toHaveBeenCalled();
    const reopened = doc.open();
    await reopened.synchronize();
    const plan = reopened.getSnapshot().mergePlan!;
    expect(plan.revision).toBe(0);
    expect(plan.conflicts.map((c) => c.original)).toEqual(['red', 'blue']);
    expect(plan.conflicts[0]!.from).toBe(start.lastIndexOf('red'));
    expect(plan.compose(['saved', 'local'])).toBe('# Note\r\n😀 red | pink | navy | teal\r\n');
    expect(plan.compose(['both', 'saved'])).toBe('# Note\r\n😀 red | pinkbright | azure | teal\r\n');
    reopened.revoke();
    expect(reopened.getSnapshot().mergePlan).toBeUndefined();
  });

  it('confirms whole-draft discard separately from accepting one region', async () => {
    const doc = setup(),
      { session } = doc;
    await session.synchronize();
    localChanges(session);
    remoteChanges(doc);
    await session.synchronize();
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} autoSave={false} />
      </TestWrapper>
    );
    const accept = screen.getByRole('button', { name: 'Use saved version' });
    await waitFor(() => expect(accept).toBeEnabled());
    fireEvent.click(accept);
    fireEvent.click(screen.getByRole('button', { name: 'Continue reviewing' }));
    expect(session.getSnapshot().source).toContain('teal');
    fireEvent.click(accept);
    fireEvent.click(screen.getByRole('button', { name: 'Discard entire draft' }));
    await waitFor(() => expect(session.getSnapshot()).toMatchObject({ pending: 0, source: doc.current() }));
    expect(doc.rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('requires a decision on every disputed region and submits one checked merge', async () => {
    const doc = setup(),
      { session } = doc;
    await session.synchronize();
    localChanges(session);
    remoteChanges(doc);
    await session.synchronize();
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} autoSave={false} />
      </TestWrapper>
    );
    const save = screen.getByRole('button', { name: 'Save merged text' });
    expect(save).toBeDisabled();
    const keep = screen.getByRole('button', { name: 'Keep saved' });
    await waitFor(() => expect(keep).toBeEnabled());
    fireEvent.click(keep);
    expect(screen.getByText('Conflict 2 of 2')).toBeVisible();
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(session.getSnapshot().pending).toBe(0));
    expect(doc.current()).toBe('# Note\r\n😀 red | pink | navy | teal\r\n');
    expect(doc.rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
  });

  it('resumes a partially picked plan after reload and keeps rejected manual input out of the decision', async () => {
    const doc = setup(),
      { session } = doc;
    await session.synchronize();
    localChanges(session);
    remoteChanges(doc);
    await session.synchronize();
    const view = render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} autoSave={false} />
      </TestWrapper>
    );
    const choose = screen.getByRole('button', { name: 'Keep saved' });
    await waitFor(() => expect(choose).toBeEnabled());
    fireEvent.click(choose);
    await act(() => session.flushDraft());
    view.unmount();
    const reopened = doc.open();
    await reopened.synchronize();
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={reopened} autoSave={false} />
      </TestWrapper>
    );
    const review = screen.getByRole('button', { name: 'Review latest changes' });
    await waitFor(() => expect(review).toBeEnabled());
    fireEvent.click(review);
    const save = screen.getByRole('button', { name: 'Save merged text' });
    expect(save).toBeDisabled();
    expect(screen.getByText('Conflict 2 of 2')).toBeVisible();
    fireEvent.change(screen.getByRole('textbox', { name: 'Merged Markdown' }), { target: { value: '\0' } });
    expect(reopened.getSnapshot().inputError).toBe('invalidInput');
    expect(reopened.getSnapshot().decisions?.choices).toEqual(['saved', null]);
    expect(save).toBeDisabled();
    expect(reopened.resolve(reopened.getSnapshot(), reopened.getSnapshot().merged!)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(save).toBeEnabled();
    doc.change({ from: 0, to: 0, patch: 'New ' });
    await act(() => reopened.synchronize());
    fireEvent.click(screen.getByRole('button', { name: 'Review latest changes' }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Review the previous choices as a manual merge' }));
    expect(save).toBeEnabled();
    expect(doc.rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('keeps the merge on stale review, blocks submission, then erases all comparison data when access ends', async () => {
    const doc = setup(),
      { session } = doc;
    await session.synchronize();
    localChanges(session);
    remoteChanges(doc);
    await session.synchronize();
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} autoSave={false} />
      </TestWrapper>
    );
    const keep = screen.getByRole('button', { name: 'Keep saved' });
    await waitFor(() => expect(keep).toBeEnabled());
    fireEvent.click(keep);
    const before = session.getSnapshot();
    doc.change({ from: 0, to: 0, patch: '!' });
    await act(() => session.synchronize());
    expect(session.resolve(before, before.merged!)).toBe(false);
    expect(keep).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Merged Markdown' })).toHaveValue(before.merged!.replaceAll('\r', ''));
    act(() => session.revoke());
    expect(document.body.textContent).not.toMatch(/pink|red|navy/);
  });

  it('groups a single replacement spanning two smaller changes and preserves independent identical insertions', () => {
    const content = '12345678';
    const local = [
      { from: 1, to: 3, patch: 'A' },
      { from: 4, to: 6, patch: 'B' },
      { from: 6, to: 6, patch: '!' },
    ];
    const remote = [
      { from: 2, to: 6, patch: 'C' },
      { from: 5, to: 5, patch: '!' },
    ];
    const plan = planMerge(
      { content, hash: hash(content), revision: 4, changes: remote.reduce<ResearchChange[]>(extendChanges, []) },
      local.reduce(splice, content),
      local,
      remote.reduce(splice, content)
    )!;
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.compose(['saved'])).toBe('12C78!!');
    expect(plan.compose(['local'])).toBe('1A45B8!!');
  });

  it('retains valid offsets through overlapping edits inside earlier replacements, insertions and deletions', () => {
    const initial = 'abcdefghij';
    let seed = 37;
    const random = (max: number) => (seed = (seed * 16807) % 2147483647) % max;
    for (let n = 0; n < 100; n++) {
      let text = initial;
      let changes: ResearchChange[] = [];
      for (let i = 0; i < 50; i++) {
        const from = random(text.length + 1);
        const edit = { from, to: from + random(text.length + 1 - from), patch: 'x'.repeat(random(6)) };
        text = splice(text, edit);
        changes = extendChanges(changes, edit);
        expect(matches(initial, text, changes)).toBe(true);
      }
    }
  });
});
