import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import {
  CollaborativeResearchEditor,
  ResearchCollaboration,
  type ResearchEditTransport,
  type ResearchEditEvent,
} from './index.js';

afterEach(cleanup);
const digest = (source: string) => createHash('sha256').update(source).digest('hex');
const filler = ('x'.repeat(1200) + '\r\n\r\n').repeat(223);
const timeout = { timeout: 7000 };
function open(initial: string) {
  const docId = 'article.md';
  let content = initial;
  const events: ResearchEditEvent[] = [];
  const change = (from: number, to: number, patch: string, operationId: string | null = null) => {
    content = content.slice(0, from) + patch + content.slice(to);
    events.push({ from, to, patch, operationId, revision: events.length + 1, hash: digest(content) });
  };
  const rpc: ResearchEditTransport = {
    getEditableDocument: async () => ({ content, docId, revision: 0, hash: digest(content) }),
    readLiveEdits: async (cursor) => ({ docId, changes: events.slice(cursor.afterRevision), more: false }),
    saveLiveEdit: vi.fn(async (request) => {
      change(request.from, request.to, request.patch, request.operationId);
      return { success: true, content, revision: events.length, hash: digest(content) };
    }),
  };
  const session = new ResearchCollaboration({ docId, transport: rpc });
  render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} autoSave={false} />
    </TestWrapper>
  );
  return { session, change, rpc };
}

async function editor() {
  const field = await screen.findByRole('textbox', { name: 'Research document' }, timeout);
  return (field as HTMLElement & { editor: Editor }).editor;
}

it.each(['Backspace', 'Delete'])(
  'joins the actual adjacent paragraphs with %s and undoes the change in place',
  async (key) => {
    const { session, rpc } = open(filler);
    await editor();
    const boundary = Number(screen.getByRole('region', { name: /Page 1 of/ }).dataset.sourceTo);
    const previous = key === 'Backspace';
    if (previous) fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const e = await editor();
    act(() => {
      e.commands.setTextSelection(previous ? 2 : e.state.doc.content.size - 2);
    });
    fireEvent.keyDown(e.view.dom, { key });
    expect(await editor()).toBe(e);
    expect(screen.getByRole('region', { name: /Pages 1–2 of/ })).toBeVisible();
    expect(session.getSnapshot().source === filler.slice(0, boundary - 4) + filler.slice(boundary)).toBe(true);
    await act(() => session.synchronize());
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(rpc.saveLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({ from: boundary - 4, to: boundary, patch: '' })
    );
    act(() => {
      e.commands.undo();
    });
    expect(session.getSnapshot().source === filler).toBe(true);
    act(() => {
      e.commands.redo();
    });
    expect(session.getSnapshot().source === filler.slice(0, boundary - 4) + filler.slice(boundary)).toBe(true);
  },
  12000
);

it('extends a selection across the page break and replaces one exact range after another author types earlier', async () => {
  const { session, change, rpc } = open(filler);
  await editor();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  const e = await editor();
  const boundary = Number(screen.getByRole('region', { name: /Page 2 of/ }).dataset.sourceTo);
  const end = e.state.doc.content.size - 2;
  act(() => {
    e.commands.setTextSelection({ from: end - 3, to: end });
  });
  fireEvent.keyDown(e.view.dom, { key: 'ArrowRight', shiftKey: true });
  expect(await editor()).toBe(e);
  expect(e.state.selection.anchor).toBe(end - 3);
  expect(e.state.selection.head).toBe(end + 4);
  const prefix = '😀 ';
  change(0, 0, prefix);
  await act(() => session.synchronize());
  expect(await editor()).toBe(e);
  expect(e.state.selection.anchor).toBe(end - 3);
  act(() => e.view.dispatch(e.state.tr.insertText('xy', e.state.selection.from, e.state.selection.to + 2)));
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledWith(
    expect.objectContaining({
      from: prefix.length + boundary - 7,
      to: prefix.length + boundary + 2,
      patch: 'xy',
    })
  );
  expect(
    session.getSnapshot().source === prefix + filler.slice(0, boundary - 7) + 'xy' + filler.slice(boundary + 2)
  ).toBe(true);
}, 12000);

it('opens neighboring pages explicitly without queuing any edit and can return to indexed pages', async () => {
  const { session } = open(filler);
  const e = await editor();
  fireEvent.click(screen.getByRole('button', { name: 'Include next page' }));
  expect(await editor()).toBe(e);
  expect(screen.getByRole('region', { name: /Pages 1–2 of/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await editor();
  expect(screen.getByRole('region', { name: /Page 3 of/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Include previous page' }));
  expect(screen.getByRole('region', { name: /Pages 1–3 of/ })).toBeVisible();
  const expanded = await editor();
  act(() => {
    expanded.commands.setTextSelection(expanded.state.doc.content.size - 8);
  });
  fireEvent.click(screen.getByRole('button', { name: 'Return to single pages' }));
  const restored = await editor();
  expect(screen.getByRole('region', { name: /Page 3 of/ })).toBeVisible();
  expect(restored.state.selection.head).toBe(restored.state.doc.content.size - 8);
  expect(session.getSnapshot().pending).toBe(0);
}, 12000);

it('keeps rejected page source available for correction without changing adjacent pages', async () => {
  const { session, rpc } = open(filler);
  await editor();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await editor();
  const region = screen.getByRole('region', { name: /Page 2 of/ });
  const from = Number(region.dataset.sourceFrom);
  const to = Number(region.dataset.sourceTo);
  fireEvent.click(screen.getByRole('button', { name: 'Page source' }));
  const input = await screen.findByRole('textbox', { name: 'Page source' });
  const draft = 'Revised proof for $x^2$.';
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  expect(session.getSnapshot().source === filler).toBe(true);
  expect(session.getSnapshot().pending).toBe(0);
  expect(screen.getByRole('textbox', { name: 'Page source' })).toHaveValue(draft);
  expect(screen.getByRole('alert')).toBeVisible();

  const corrected = draft + '\n\n';
  fireEvent.change(input, { target: { value: corrected } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  const expected = filler.slice(0, from) + corrected + filler.slice(to);
  expect(session.getSnapshot().source === expected).toBe(true);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
  expect(session.getSnapshot().source === expected).toBe(true);
}, 12000);

it('retains an active TipTap page through remote edits before the window and saves original offsets', async () => {
  const source = '\uFEFF# Intro 😀\r\n\r\n' + filler + '## Last\r\n\r\nEnd $x$.';
  const { session, change, rpc } = open(source);
  const first = await editor();
  expect(first.state.doc.textContent.length).toBeLessThan(30000);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  const next = await editor();
  expect(next).not.toBe(first);
  const window = screen.getByRole('region', { name: /Page 2/ });
  const from = Number(window.dataset.sourceFrom);
  expect(from).toBeGreaterThan(12000);
  act(() => {
    next.commands.setTextSelection(5);
  });
  change(3, 3, 'Ω😀');
  await act(() => session.synchronize());
  expect(await editor()).toBe(next);
  expect(next.state.selection.from).toBe(5);
  expect(window.dataset.sourceFrom).toBe(String(from + 3));
  act(() => next.view.dispatch(next.state.tr.insertText('Z', 5)));
  const expected = source.slice(0, 3) + 'Ω😀' + source.slice(3, from + 3) + 'Z' + source.slice(from + 3);
  expect(session.getSnapshot().source === expected).toBe(true);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledWith(expect.objectContaining({ from: from + 6, to: from + 6, patch: 'Z' }));
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(await screen.findByRole('region', { name: /Page 2/ }, timeout)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
  const field = screen.getByRole('textbox', { name: 'Markdown source' }) as HTMLTextAreaElement;
  expect(field.selectionStart).toBe(expected.slice(0, from + 3).replace(/\r\n/g, '\n').length);
  act(() => session.revoke());
  expect(screen.queryByRole('textbox')).toBeNull();
}, 16000);

it('edits only the selected cell of a continued table and rejects an unexpected separator', async () => {
  const source = '| name | value |\r\n| --- | --- |\r\n' + '| 😀claim | $x$ |\r\n'.repeat(1200) + '\r\n' + filler;
  const { session, rpc } = open(source);
  await screen.findByRole('table', {}, timeout);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  const page = screen.getByRole('region', { name: /Page 2/ });
  const at = Number(page.dataset.sourceFrom) + 2;
  const input = screen.getByRole('textbox', { name: 'Row 1, column 1' });
  expect(input).toHaveValue('😀claim');
  fireEvent.change(input, { target: { value: 'bad | split' } });
  expect(session.getSnapshot().pending).toBe(0);
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.change(input, { target: { value: '😀claim!' } });
  const insertion = at + '😀claim'.length;
  expect(session.getSnapshot().source === source.slice(0, insertion) + '!' + source.slice(insertion)).toBe(true);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledWith(
    expect.objectContaining({ from: insertion, to: insertion, patch: '!' })
  );
  await waitFor(() => expect(input).toHaveValue('😀claim!'));
  fireEvent.change(input, { target: { value: '😀claim! ' } });
  expect(input).toHaveValue('😀claim! ');
  fireEvent.change(input, { target: { value: '😀claim! next' } });
  expect(input).toHaveValue('😀claim! next');
}, 12000);

it('opens a distant section and keeps the preceding article intact while editing TeX', async () => {
  const source = '# Opening\n\n' + filler + '## Equations\n\nEnergy $x$.\n';
  const { session } = open(source);
  await editor();
  fireEvent.click(screen.getByText(/Article sections/));
  fireEvent.click(screen.getByRole('link', { name: 'Equations' }));
  const tiptap = await editor();
  expect(tiptap.state.selection.$from.parent.textContent).toBe('Equations');
  expect(tiptap.view.hasFocus()).toBe(true);
  let equation = -1;
  tiptap.state.doc.descendants((node, at) => {
    if (node.type.name === 'mathInline') equation = at;
  });
  expect(equation).toBeGreaterThan(0);
  act(() => tiptap.view.dispatch(tiptap.state.tr.setNodeAttribute(equation, 'tex', 'x+1')));
  expect(session.getSnapshot().source === source.replace('$x$', '$x+1$')).toBe(true);
  act(() => {
    tiptap.commands.undo();
  });
  expect(session.getSnapshot().source === source).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
  const field = screen.getByRole('textbox', { name: 'Markdown source' }) as HTMLTextAreaElement;
  expect(field.selectionStart).toBe(source.slice(0, source.indexOf('## Equations')).replace(/\r\n/g, '\n').length);
}, 12000);

it('focuses the selected occurrence on the same page even after an earlier edit', async () => {
  const source = '# Start\n\n## Repeated\n\nParagraph.\n\n## Repeated\n\n' + filler;
  open(source);
  const tiptap = await editor();
  act(() => tiptap.view.dispatch(tiptap.state.tr.insertText('New ', 2)));
  const occurrences: number[] = [];
  tiptap.state.doc.descendants((node, at) => {
    if (node.type.name === 'heading' && node.textContent === 'Repeated') occurrences.push(at + 1);
  });
  expect(occurrences).toHaveLength(2);
  for (const i of [1, 0, 1]) {
    fireEvent.click(screen.getByText(/Article sections/));
    fireEvent.click(screen.getAllByRole('link', { name: 'Repeated' })[i]!);
    expect(await editor()).toBe(tiptap);
    expect(tiptap.state.selection.from).toBe(occurrences[i]);
    expect(tiptap.view.hasFocus()).toBe(true);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
  const field = screen.getByRole('textbox', { name: 'Markdown source' }) as HTMLTextAreaElement;
  expect(field.selectionStart).toBe(source.lastIndexOf('## Repeated') + 4);
}, 12000);
