import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { CollaborativeResearchEditor, ResearchCollaboration, type ResearchEditTransport } from './index.js';
import { fieldEdit, fieldValue } from './source-input.js';

afterEach(cleanup);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const docId = 'article.md';
function sessionFor(source: string, limits?: { maxDocumentBytes: number; maxPatchBytes: number }) {
  const rpc: ResearchEditTransport = {
    getEditableDocument: async () => ({ content: source, hash: hash(source), docId, revision: 0, limits }),
    readLiveEdits: async () => ({ docId, changes: [], more: false }),
    saveLiveEdit: vi.fn<ResearchEditTransport['saveLiveEdit']>(async ({ from, to, patch, baseRevision }) => {
      const content = source.slice(0, from) + patch + source.slice(to);
      return { success: true, hash: hash(content), content, revision: baseRevision + 1 };
    }),
  };
  const session = new ResearchCollaboration({ docId, transport: rpc });
  const remote = (from: number, to: number, patch: string) => {
    const content = source.slice(0, from) + patch + source.slice(to);
    rpc.readLiveEdits = async ({ afterRevision }) => ({
      docId,
      more: false,
      changes: afterRevision
        ? []
        : [
            {
              from,
              to,
              patch,
              hash: hash(content),
              revision: 1,
              operationId: null,
            },
          ],
    });
  };
  return { session, rpc, remote };
}

function show(session: ResearchCollaboration) {
  return render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} initialMode="source" autoSave={false} />
    </TestWrapper>
  );
}

describe('CollaborativeResearchEditor', () => {
  it('preserves an unsent review during conflict resolution and prevents submitting it for the new text', async () => {
    const { rpc, remote } = sessionFor('abc');
    const write = vi.fn<NonNullable<ResearchEditTransport['writeLiveWorkflow']>>();
    let latest = 'abc';
    rpc.getLiveWorkflow = async () => ({
      docId,
      headRevision: latest === 'abc' ? 0 : 1,
      headHash: hash(latest),
      version: 0,
      status: 'draft',
      publishedRevision: null,
      submittedBy: null,
      reviewedBy: null,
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
    });
    rpc.listLiveWorkflow = async () => ({ docId, events: [], more: false });
    rpc.writeLiveWorkflow = write;
    rpc.getPublishedDocument = async () => null;
    const session = new ResearchCollaboration({ docId, transport: rpc });
    show(session);
    const button = (name: string) => screen.findByRole('button', { name });
    const note = () => screen.findByRole('textbox', { name: 'Note for collaborators' });
    const source = await screen.findByRole('textbox');
    fireEvent.click(await button('Review & publication'));
    fireEvent.click(await button('Submit for review'));
    fireEvent.change(await note(), { target: { value: 'Verify lemma 2' } });
    fireEvent.click(await button('Close review & publication'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.change(source, { target: { value: 'aLc', selectionEnd: 2 } });
    latest = 'aRc';
    remote(1, 2, 'R');
    await act(() => session.synchronize());
    expect(session.getSnapshot().status).toBe('conflict');
    expect(screen.queryByRole('button', { name: 'Review & publication' })).toBeNull();
    await act(async () => {
      expect(session.resolve(session.getSnapshot(), latest)).toBe(true);
      await session.synchronize();
    });
    fireEvent.click(await button('Review & publication'));
    expect(await note()).toHaveValue('Verify lemma 2');
    expect(await button('Confirm')).toBeDisabled();
    expect(write).not.toHaveBeenCalled();
  });

  it('guards only pending work and releases the unload warning after automatic save', async () => {
    const { session, rpc } = sessionFor('first');
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} initialMode="source" />
      </TestWrapper>
    );
    const field = await screen.findByRole('textbox');
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(unload()).toBe(true);
    fireEvent.change(field, { target: { value: 'first draft' } });
    expect(unload()).toBe(false);
    await waitFor(() => expect(session.getSnapshot().revision).toBe(1), { timeout: 3000 });
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(unload()).toBe(true);
  });

  it('requires a fresh review after reopening an unfinished merge', async () => {
    const { session, remote } = sessionFor('old');
    const view = show(session);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'new' } });
    remote(0, 3, 'changed');
    await act(() => session.synchronize());
    fireEvent.change(screen.getByRole('textbox', { name: 'Merged Markdown' }), { target: { value: 'unfinished' } });
    view.unmount();
    show(session);
    const submit = await screen.findByRole('button', { name: 'Save merged text' });
    expect(submit).toBeDisabled();
    const confirm = screen.getByRole('button', { name: 'Review latest changes' });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    expect(submit).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Merged Markdown' })).toHaveValue('unfinished');
  });

  it('keeps the saved indicator steady during a background cursor read', async () => {
    const { session, rpc } = sessionFor('text');
    show(session);
    await screen.findByRole('textbox');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    rpc.readLiveEdits = async () => {
      await pending;
      return { docId, changes: [], more: false };
    };
    let flight: Promise<void>;
    act(() => {
      flight = session.synchronize();
    });
    expect(session.getSnapshot().syncing).toBe(true);
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
    release();
    await act(() => flight);
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('opens oversized documents read only without losing access to the preview', async () => {
    const { session, rpc } = sessionFor('# Ё', { maxDocumentBytes: 3, maxPatchBytes: 3 });
    show(session);
    expect(await screen.findByRole('textbox')).toHaveAttribute('readonly');
    expect(screen.getByRole('alert')).toHaveTextContent('3 UTF-8 bytes');
    expect(session.edit({ from: 2, to: 3, patch: 'e' }, '# Ё')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('heading', { name: 'Ё' })).toBeVisible();
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it.each(['Block source', 'Document source', 'Link'])(
    'keeps %s input after a session rejects the patch',
    async (name) => {
      const { session, rpc } = sessionFor('x', { maxDocumentBytes: 200, maxPatchBytes: 32 });
      render(
        <TestWrapper>
          <CollaborativeResearchEditor session={session} autoSave={false} />
        </TestWrapper>
      );
      const field = await screen.findByRole('textbox', { name: 'Research document' });
      const { editor } = field as HTMLElement & { editor: Editor };
      act(() => {
        editor.commands.setTextSelection({ from: 2, to: 3 });
      });
      fireEvent.click(screen.getByRole('button', { name }));
      const input = await screen.findByRole('textbox', { name });
      const url = 'https://example.org';
      const draft = url + '/' + '😀'.repeat(5);
      fireEvent.change(input, { target: { value: draft } });
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      expect(session.getSnapshot()).toMatchObject({ source: 'x', pending: 0, inputError: 'patchLimit' });
      expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
      expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(session.getSnapshot()).toMatchObject({ source: name === 'Link' ? '[x](' + url + ')' : url, pending: 1 });
    }
  );

  it('leaves a rejected large merge in the review field and permits a smaller correction', async () => {
    const { session, rpc, remote } = sessionFor('x', { maxDocumentBytes: 6, maxPatchBytes: 3 });
    show(session);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'я' } });
    remote(0, 1, 'z');
    await act(() => session.synchronize());
    const merge = screen.getByRole('textbox', { name: 'Merged Markdown' });
    fireEvent.change(merge, { target: { value: '😀' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save merged text' }));
    expect(screen.getByText(/Edit exceeds 3 UTF-8 bytes/)).toBeVisible();
    expect(merge).toHaveValue('😀');
    expect(session.getSnapshot()).toMatchObject({ status: 'conflict', source: 'я', remote: 'z' });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    fireEvent.change(merge, { target: { value: 'ё' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save merged text' }));
    await waitFor(() => expect(session.getSnapshot()).toMatchObject({ status: 'ready', pending: 0, source: 'ё' }));
  });

  it('uses the selected repeated range from beforeinput when replacing text', async () => {
    const { session, rpc } = sessionFor('aaaa');
    show(session);
    const field = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    field.setSelectionRange(1, 3);
    fireEvent(field, new InputEvent('beforeinput', { data: 'a', inputType: 'insertText' }));
    fireEvent.change(field, { target: { value: 'aaa', selectionStart: 2, selectionEnd: 2 } });
    await act(() => session.synchronize());
    expect(rpc.saveLiveEdit).toHaveBeenCalledWith(expect.objectContaining({ from: 1, to: 3, patch: 'a' }));
  });

  it.each(['conflict', 'rejected'])(
    'keeps %s and the merge across a broken refresh and a later valid page',
    async (status) => {
      const { session, rpc, remote } = sessionFor('abc');
      show(session);
      const source = await screen.findByRole('textbox');
      fireEvent.change(source, { target: { value: 'aLc', selectionEnd: 2 } });
      if (status === 'conflict') remote(1, 2, 'R');
      else rpc.saveLiveEdit = vi.fn(async () => ({ success: false, revision: 0 }));
      await act(() => session.synchronize());
      expect(session.getSnapshot().status).toBe(status);
      const merge = screen.getByRole('textbox', { name: 'Merged Markdown' });
      fireEvent.change(merge, { target: { value: 'combined draft' } });
      const send = screen.getByRole('button', { name: 'Save merged text' });
      const attempts = status === 'conflict' ? 0 : 1;
      rpc.readLiveEdits = async () => ({ docId: 'wrong', more: false, changes: [] });
      await act(() => session.synchronize());
      expect(send).toBeDisabled();
      expect(session.resolve(session.getSnapshot(), 'blind')).toBe(false);
      rpc.readLiveEdits = async () => ({ docId, more: false, changes: [] });
      await act(() => session.synchronize());
      expect(screen.getByRole('textbox')).toBe(merge);
      expect(merge).toHaveValue('combined draft');
      expect(send).toBeEnabled();
      expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(attempts);
      if (status === 'rejected') {
        remote(2, 3, 'R');
        await act(() => session.synchronize());
        expect(send).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Review latest changes' }));
        expect(merge).toHaveValue('combined draft');
        expect(session.getSnapshot()).toMatchObject({ status, source: 'aLc', remote: 'abR' });
        expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('saves only the inserted source at the caret in repeated text and preserves line endings', async () => {
    const { session, rpc } = sessionFor('# Title\r\n\r\naa😀');
    show(session);
    const field = await screen.findByRole('textbox', { name: 'Markdown source' });
    fireEvent.change(field, { target: { value: '# Title\n\naaa😀', selectionEnd: 10, selectionStart: 10 } });
    expect(session.getSnapshot().source).toBe('# Title\r\n\r\naaa😀');
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(session.getSnapshot().revision).toBe(1));
    expect(rpc.saveLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'range',
        docId,
        from: 11,
        to: 11,
        patch: 'a',
        baseRevision: 0,
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('heading', { name: 'Title' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(screen.getByRole('textbox')).toHaveValue('# Title\n\naaa😀');
  });

  it('moves the focused cursor on a remote insert without sending a local edit', async () => {
    const { session, rpc, remote } = sessionFor('A\r\nB');
    show(session);
    const field = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(2, 3);
    remote(0, 0, '😀');
    await act(() => session.synchronize());
    expect(field).toHaveFocus();
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe('B');
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('retains a merge for human review and clears both versions on revocation', async () => {
    const { session, rpc, remote } = sessionFor('old');
    show(session);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'my draft' } });
    remote(0, 3, 'their draft');
    await act(() => session.synchronize());
    expect(screen.getByRole('alert')).toHaveTextContent('overlap');
    expect(screen.getByRole('textbox', { name: 'Merged Markdown' })).toHaveValue('my draft');
    expect(screen.getByRole('button', { name: 'Save merged text' })).toBeEnabled();
    rpc.readLiveEdits = async () => {
      throw Object.assign(new Error('denied'), { status: 403 });
    };
    await act(() => session.synchronize());
    expect(screen.getByRole('alert')).toHaveTextContent('Access');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.body.textContent).not.toMatch(/their draft|my draft/);
    expect(session.getSnapshot().source).toBeUndefined();
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('can open a large article preview without running the full document parser', async () => {
    const { session } = sessionFor('# Original\n\n' + ('x'.repeat(1000) + '\n\n').repeat(300) + '## Appendix');
    show(session);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('navigation', { name: 'Article pages' }, { timeout: 5000 })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Original' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(screen.getByRole('textbox', { name: 'Markdown source' })).toBeVisible();
  });
});

describe('revision stream', () => {
  it('respects UTF-8 budgets when coalescing adjacent inserts and rejects malformed source without losing the draft', async () => {
    const { session, rpc } = sessionFor('', { maxDocumentBytes: 6, maxPatchBytes: 4 });
    await session.synchronize();
    const append = (text: string) => {
      const source = session.getSnapshot().source!;
      return session.edit({ from: source.length, to: source.length, patch: text }, source);
    };
    expect(append('😀')).toBe(true);
    expect(append('ab')).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ source: '😀ab', pending: 2 });
    expect(append('c')).toBe(false);
    expect(session.getSnapshot().inputError).toBe('documentLimit');
    expect(append('\0')).toBe(false);
    expect(append('\uD800')).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ source: '😀ab', pending: 2, inputError: 'invalidInput' });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('keeps both drafts when combining independent edits would exceed the document budget', async () => {
    const { session, rpc, remote } = sessionFor('a', { maxDocumentBytes: 4, maxPatchBytes: 4 });
    await session.synchronize();
    expect(session.edit({ from: 1, to: 1, patch: 'ё' }, 'a')).toBe(true);
    remote(0, 0, 'я');
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ source: 'aё', remote: 'яa', status: 'conflict' });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('requires manual review when two neighboring edits join across a CRLF boundary', async () => {
    const { session, rpc, remote } = sessionFor('xy');
    await session.synchronize();
    expect(session.edit({ from: 0, to: 1, patch: '\r' }, 'xy')).toBe(true);
    remote(1, 2, '\n');
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ source: '\ry', remote: 'x\n', status: 'conflict' });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('isolates listener errors from authorization decisions and retains pending work', async () => {
    const { rpc, remote } = sessionFor('abc');
    const failure = Object.assign(new Error('unrelated access failure'), { status: 403 });
    const report = vi.fn();
    const session = new ResearchCollaboration({
      docId,
      transport: rpc,
      onCommit: () => {
        throw failure;
      },
      onListenerError: report,
    });
    await session.synchronize();
    session.observeRemoteEdit(() => {
      throw failure;
    });
    session.edit({ from: 3, to: 3, patch: '!' }, 'abc');
    remote(0, 0, 'R');
    rpc.saveLiveEdit = vi.fn(async () => {
      throw new Error('lost');
    });
    await session.synchronize();
    expect(report).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot()).toMatchObject({ status: 'offline', source: 'Rabc!', pending: 1 });
  });

  it('stops resubmitting when the server refuses a write but has no newer head to replay', async () => {
    const { session, rpc } = sessionFor('abc');
    await session.synchronize();
    session.edit({ from: 3, to: 3, patch: '!' }, 'abc');
    rpc.saveLiveEdit = vi.fn(async () => ({ success: false, conflict: true, revision: 1 }));
    await session.synchronize();
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot()).toMatchObject({ status: 'offline', source: 'abc!', pending: 1 });
  });

  it('retains typed edits across an unknown response and accepts only the verified outstanding operation', async () => {
    const { session, rpc } = sessionFor('');
    await session.synchronize();
    session.edit({ from: 0, to: 0, patch: 'a' }, '');
    rpc.saveLiveEdit = vi.fn(async (request) => {
      expect(session.edit({ from: 1, to: 1, patch: 'b' }, 'a')).toBe(true);
      rpc.readLiveEdits = async () => ({ docId, more: false, changes: [{ ...request, hash: hash('a'), revision: 1 }] });
      throw Error('lost');
    });
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ status: 'offline', source: 'ab', pending: 2 });
    rpc.saveLiveEdit = vi.fn(async () => ({ success: true, revision: 2, hash: hash('ab'), content: 'ab' }));
    await session.synchronize();
    expect(rpc.saveLiveEdit).toHaveBeenCalledWith(expect.objectContaining({ patch: 'b', baseRevision: 1 }));
    expect(session.getSnapshot()).toMatchObject({ source: 'ab', pending: 0, revision: 2 });
  });

  it('blocks a gap, a modified response and a late reply after revocation', async () => {
    const { session, rpc } = sessionFor('old');
    await session.synchronize();
    for (const event of [
      { revision: 2, hash: hash('new') },
      { revision: 1, hash: hash('different') },
    ]) {
      rpc.readLiveEdits = async () => ({
        docId,
        more: false,
        changes: [{ ...event, from: 0, to: 3, patch: 'new', operationId: null }],
      });
      await session.synchronize();
      expect(session.getSnapshot()).toMatchObject({ status: 'invalid', source: 'old', revision: 0 });
    }
    rpc.readLiveEdits = async () => {
      session.revoke();
      return { docId, changes: [], more: false };
    };
    const sync = session.synchronize();
    expect(session.synchronize()).toBe(sync);
    await sync;
    expect(session.getSnapshot()).toMatchObject({ source: undefined, status: 'denied' });
    expect(session.edit({ from: 0, to: 0, patch: 'x' }, '')).toBe(false);
  });

  it('keeps textarea positions and source offsets distinct for Unicode and mixed line endings', () => {
    expect(fieldEdit('a\r\na\rb', 'a\na\n😀b', 6)).toEqual({ from: 5, to: 5, patch: '😀' });
    expect(fieldEdit('aaa', 'aa', 0)).toEqual({ from: 0, to: 1, patch: '' });
    expect(fieldEdit('😀', '😃', 2)).toEqual({ from: 0, to: 2, patch: '😃' });
    expect(fieldValue('x\r\ny\rz')).toBe('x\ny\nz');
  });
});
