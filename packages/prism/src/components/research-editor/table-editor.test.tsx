import { createHash } from 'node:crypto';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { ResearchEditor, type ResearchEditorHandle } from './editor.js';
import { CollaborativeResearchEditor } from './collaborative-editor.js';
import { ResearchCollaboration, type ResearchEditTransport } from './collaboration.js';

afterEach(cleanup);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const button = (name: string) => screen.getByRole('button', { name });
async function command(menu: string, action: string) {
  fireEvent.click(button(menu));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
}
async function heading(value: string) {
  fireEvent.click(button('Edit column 2 heading'));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Edit column 2 heading' }), { target: { value } });
  fireEvent.click(button('Apply'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 7000 });
}
const table = '| A | B |\r\n| --- | --- |\r\n| 😀 | $x$ |\r\n| 😀 | $x$ |';
it('uses one native undo step for each table operation without rewriting surrounding source', async () => {
  const ref = createRef<ResearchEditorHandle>();
  const source = '\uFEFF' + table + '\r\n\r\n# Other\r\n';
  render(
    <TestWrapper>
      <ResearchEditor initialSource={source} ref={ref} />
    </TestWrapper>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Edit table' }));
  const current = () => ref.current?.getSnapshot().getSource();
  await heading('New');
  expect(current()).toBe(source.replace(' B ', ' New '));
  await command('Column actions', 'Insert column right');
  const updated = current();
  expect(updated).toBe(
    '\uFEFF| A | New |  |\r\n| --- | --- | --- |\r\n| 😀 | $x$ |  |\r\n| 😀 | $x$ |  |\r\n\r\n# Other\r\n'
  );
  fireEvent.click(button('Undo'));
  expect(current()).toBe(source.replace(' B ', ' New '));
  fireEvent.click(button('Undo'));
  expect(current()).toBe(source);
  fireEvent.click(button('Redo'));
  expect(current()).toBe(source.replace(' B ', ' New '));
}, 10000);
it('edits an aligned opaque table and restores the exact alignment by undo', async () => {
  const ref = createRef<ResearchEditorHandle>();
  const source = table.replace('--- | ---', ':-- | ---:');
  render(
    <TestWrapper>
      <ResearchEditor initialSource={source} ref={ref} />
    </TestWrapper>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Edit table' }));
  await heading('Working');
  await command('Column actions', 'Align center');
  expect(ref.current?.getSnapshot().getSource()).toBe(source.replace(' B ', ' Working ').replace('---:', ':---:'));
  fireEvent.click(button('Undo'));
  fireEvent.click(button('Undo'));
  expect(ref.current?.getSnapshot().getSource()).toBe(source);
}, 10000);
function collaboration(initial: string, patch = 262144) {
  let content = initial;
  const docId = 'paper.md';
  let revision = 0;
  const rpc: ResearchEditTransport = {
    getEditableDocument: async () => ({
      content,
      docId,
      revision,
      hash: hash(content),
      limits: { maxPatchBytes: patch, maxDocumentBytes: 2000000 },
    }),
    readLiveEdits: async () => ({ docId, changes: [], more: false }),
    saveLiveEdit: vi.fn(async ({ from, to, patch: insert }) => {
      content = content.slice(0, from) + insert + content.slice(to);
      return { success: true, content, revision: ++revision, hash: hash(content) };
    }),
  };
  const session = new ResearchCollaboration({ docId, transport: rpc });
  render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} autoSave={false} />
    </TestWrapper>
  );
  return { session, rpc };
}
it('records a continued heading once, modifies every row with one request, and restores the original on undo', async () => {
  const row = '| 😀 | $x$ |\r\n';
  const filler = '\r\n' + ('x'.repeat(1200) + '\r\n\r\n').repeat(220);
  const source = '| A | B |\r\n| --- | --- |\r\n' + row.repeat(1250) + filler;
  const { session, rpc } = collaboration(source);
  await screen.findByRole('table', {}, { timeout: 7000 });
  fireEvent.click(button('Next page'));
  await heading('Second');
  await screen.findByRole('table', {}, { timeout: 7000 });
  const renamed = source.replace(' B ', ' Second ');
  expect(session.getSnapshot().source === renamed).toBe(true);
  expect(session.getSnapshot().pending).toBe(1);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
  await command('Column actions', 'Insert column right');
  await waitFor(() => expect(session.getSnapshot().pending).toBe(1), { timeout: 7000 });
  await screen.findByRole('button', { name: 'Undo table change' }, { timeout: 7000 });
  const result = session.getSnapshot().source!;
  expect(result === '| A |  | Second |\r\n| --- | --- | --- |\r\n' + '| 😀 |  | $x$ |\r\n'.repeat(1250) + filler).toBe(
    true
  );
  expect(session.getSnapshot().pending).toBe(1);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Undo table change'));
  await screen.findByRole('button', { name: 'Redo table change' }, { timeout: 7000 });
  expect(session.getSnapshot().source === renamed).toBe(true);
  fireEvent.click(button('Redo table change'));
  await screen.findByRole('button', { name: 'Undo table change' }, { timeout: 7000 });
  expect(session.getSnapshot().source === result).toBe(true);
}, 30000);
it('keeps the actual selected row in the operation and its inverse even for equal rows', async () => {
  const body = '| same | y |\r\n';
  const start = '| A | B |\r\n| --- | --- |\r\n';
  const source = start + body.repeat(5);
  const { session, rpc } = collaboration(source);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit table' }));
  fireEvent.focus(screen.getByRole('textbox', { name: 'Row 3, column 1' }));
  await command('Row actions', 'Delete row');
  fireEvent.click(await screen.findByRole('button', { name: 'Delete row' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const at = start.length + 2 * body.length;
  expect(session.getSnapshot().source).toBe(start + body.repeat(4));
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledWith(expect.objectContaining({ from: at, to: at + body.length, patch: '' }));
  fireEvent.click(button('Undo'));
  expect(session.getSnapshot().source).toBe(source);
  await act(() => session.synchronize());
  expect(rpc.saveLiveEdit).toHaveBeenCalledWith(expect.objectContaining({ from: at, to: at, patch: body }));
}, 10000);

it('retains table undo after a large table shrinks into a single TipTap page', async () => {
  const huge = 'a'.repeat(960);
  const filler = '\r\n' + ('x'.repeat(1200) + '\r\n\r\n').repeat(220);
  const source = '| A | B |\r\n| --- | --- |\r\n' + ('| ' + huge + ' | 😀 |\r\n').repeat(21) + filler;
  const { session } = collaboration(source);
  await screen.findByRole('table', {}, { timeout: 7000 });
  await command('Column actions', 'Delete column');
  fireEvent.click(await screen.findByRole('button', { name: 'Delete column' }));
  await screen.findByRole('button', { name: 'Edit table' }, { timeout: 7000 });
  expect(session.getSnapshot().source === '| B |\r\n| --- |\r\n' + '| 😀 |\r\n'.repeat(21) + filler).toBe(true);
  fireEvent.click(button('Undo table change'));
  await screen.findByRole('button', { name: 'Redo table change' }, { timeout: 7000 });
  expect(session.getSnapshot().source === source).toBe(true);
}, 18000);
