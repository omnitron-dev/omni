import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import {
  CollaborativeResearchEditor,
  ResearchCollaboration,
  type ResearchEditTransport,
  type ResearchSignal,
  type ResearchEditEvent,
} from './index.js';

afterEach(cleanup);
const docId = 'paper.md';
const hash = (source: string) => createHash('sha256').update(source).digest('hex');
function room(initial: string) {
  let content = initial;
  const changes: ResearchEditEvent[] = [];
  const listeners = new Set<(event: ResearchSignal) => void>();
  const open = () => {
    const transport: ResearchEditTransport = {
      watch: (_doc, signal) => {
        listeners.add(signal);
        signal('ready');
        return { close: () => listeners.delete(signal), reconnect: () => signal('ready') };
      },
      getEditableDocument: async () => ({ docId, content, hash: hash(content), revision: changes.length }),
      readLiveEdits: async (cursor) => ({ docId, more: false, changes: changes.slice(cursor.afterRevision) }),
      saveLiveEdit: async (request) => {
        if (request.baseRevision !== changes.length)
          return { success: false, conflict: true, revision: changes.length };
        const { from, to, patch, operationId } = request;
        content = content.slice(0, from) + patch + content.slice(to);
        const revision = changes.length + 1;
        changes.push({ from, to, patch, revision, operationId, hash: hash(content) });
        for (const listener of listeners) listener('changed');
        return { success: true, content, hash: hash(content), revision };
      },
    };
    return new ResearchCollaboration({ docId, transport });
  };
  return { a: open(), b: open(), changes, listeners };
}

async function start(initial: string) {
  const roomState = room(initial);
  const { a, b } = roomState;
  const view = render(
    <TestWrapper>
      <CollaborativeResearchEditor session={a} autoSave={false} />
      <CollaborativeResearchEditor session={b} autoSave={false} />
    </TestWrapper>
  );
  await waitFor(() => expect(screen.getAllByRole('textbox', { name: 'Research document' })).toHaveLength(2));
  const [first, second] = screen.getAllByRole('textbox', { name: 'Research document' }) as Array<
    HTMLElement & { editor: Editor }
  >;
  expect(first!.isContentEditable || first!.getAttribute('contenteditable') === 'true').toBe(true);
  return { ...roomState, left: first!.editor, right: second!.editor, unmount: view.unmount };
}

it('maps remote typing without remounting TipTap or undoing the other author’s edit', async () => {
  const { a, b, left, right, changes, listeners, unmount } = await start('Alpha Beta');
  act(() => {
    right.commands.setTextSelection(9);
  });
  act(() => {
    left.view.dispatch(left.state.tr.insertText('New ', 2));
  });
  await act(() => a.synchronize());
  await waitFor(() => expect(b.getSnapshot().source).toBe('New Alpha Beta'));
  expect(right.isDestroyed).toBe(false);
  expect(right.state.selection.from).toBe(13);
  expect(right.can().undo()).toBe(false);
  act(() => {
    right.view.dispatch(right.state.tr.insertText('!', 16));
  });
  await act(() => b.synchronize());
  await waitFor(() => expect(a.getSnapshot().source).toBe('New Alpha Beta!'));
  expect(left.state.doc.textContent).toBe('New Alpha Beta!');
  act(() => {
    left.commands.undo();
  });
  expect(left.state.doc.textContent).toBe('Alpha Beta!');
  await act(() => a.synchronize());
  await waitFor(() => expect(right.state.doc.textContent).toBe('Alpha Beta!'));
  expect(changes).toHaveLength(3);
  unmount();
  expect(listeners.size).toBe(0);
});

it('converges on commit order for simultaneous typing at one caret and undoes only the local text', async () => {
  const { a, b, left, right, changes } = await start('Draft');
  act(() => {
    left.view.dispatch(left.state.tr.insertText('A', 2));
    right.view.dispatch(right.state.tr.insertText('B', 2));
  });
  await act(async () => {
    await Promise.all([a.synchronize(), b.synchronize()]);
  });
  await waitFor(() => {
    expect(a.getSnapshot()).toMatchObject({ revision: 2, pending: 0 });
    expect(b.getSnapshot()).toMatchObject({ revision: 2, pending: 0 });
  });
  const expected = changes.map(({ patch }) => patch).join('') + 'Draft';
  expect(['ABDraft', 'BADraft']).toContain(expected);
  expect(left.state.doc.textContent).toBe(expected);
  expect(right.state.doc.textContent).toBe(expected);
  act(() => {
    left.commands.undo();
  });
  expect(left.state.doc.textContent).toBe('BDraft');
  await act(() => a.synchronize());
  await waitFor(() => expect(right.state.doc.textContent).toBe('BDraft'));
});

it('keeps the exact replacement in repeated prose, including the remote selection', async () => {
  const { a, left, right, changes } = await start('aaaa');
  act(() => {
    right.commands.setTextSelection(4);
  });
  act(() => {
    left.view.dispatch(left.state.tr.insertText('a', 3, 5));
  });
  await act(() => a.synchronize());
  await waitFor(() => expect(right.state.doc.textContent).toBe('aaa'));
  expect(changes[0]).toMatchObject({ from: 1, to: 3, patch: 'a' });
  expect(right.state.selection.from).toBe(4);
});

it('delivers marks, keeps untouched math and never echoes a received revision as a local change', async () => {
  const { a, b, left, right, changes } = await start('Claim\r\n\r\n$x+1$ and proof.');
  act(() => {
    left.chain().setTextSelection({ from: 2, to: 7 }).toggleBold().run();
  });
  await act(() => a.synchronize());
  await waitFor(() => expect(right.view.dom.querySelector('strong')?.textContent).toBe('Claim'));
  expect(b.getSnapshot()).toMatchObject({ source: '**Claim**\r\n\r\n$x+1$ and proof.', pending: 0 });
  expect(changes).toHaveLength(1);
  expect(right.can().undo()).toBe(false);
});

it('maps an inserted block and prevents an old dialog overwriting the received revision', async () => {
  const { a, b, left, right } = await start('First paragraph.');
  fireEvent.click(screen.getAllByRole('button', { name: 'Document source' })[1]!);
  const field = await screen.findByRole('textbox', { name: 'Document source' });
  fireEvent.change(field, { target: { value: 'Lost version' } });
  act(() => {
    left.commands.setTextSelection(7);
    left.commands.splitBlock();
  });
  await act(() => a.synchronize());
  await waitFor(() => expect(right.state.doc.childCount).toBe(2));
  expect(screen.getByRole('alert')).toHaveTextContent('changed while');
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  expect(field).toHaveValue('Lost version');
  expect(b.getSnapshot().source).toBe(a.getSnapshot().source);
});

it('does not poll an idle editor', async () => {
  vi.useFakeTimers();
  try {
    const { a } = room('Idle');
    const sync = vi.spyOn(a, 'synchronize');
    const stop = a.connect();
    await vi.advanceTimersByTimeAsync(60000);
    expect(sync).toHaveBeenCalledTimes(1);
    stop();
  } finally {
    vi.useRealTimers();
  }
});
