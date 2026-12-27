import { createHash } from 'node:crypto';
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { ResearchEditor, type ResearchEditorHandle } from './editor.js';
import { CollaborativeResearchEditor } from './collaborative-editor.js';
import { ResearchCollaboration, type ResearchEditEvent } from './collaboration.js';

// The authoring dialog, keyboard and preview must also work if the optional
// visual runtime is unavailable in an embedded or offline page.
// KaTeX checks the browser's standards-mode flag once at module load.
vi.hoisted(() => {
  Object.defineProperty(document, 'compatMode', { configurable: true, value: 'CSS1Compat' });
});
vi.mock('mathlive', () => {
  throw Error('unavailable');
});
afterEach(cleanup);
const button = (name: string) => screen.getByRole('button', { name });
const dialog = () => within(screen.getByRole('dialog'));
const input = () => dialog().getByRole('textbox', { name: 'LaTeX source' });
const close = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
function setup(initialSource: string) {
  const ref = createRef<ResearchEditorHandle>();
  render(
    <TestWrapper>
      <ResearchEditor ref={ref} initialSource={initialSource} />
    </TestWrapper>
  );
  return () => ref.current!.getSnapshot().getSource();
}
it('inserts templates and symbols, validates syntax and saves exactly once via keyboard', async () => {
  const source = setup('Proof.');
  fireEvent.click(await screen.findByRole('button', { name: 'Inline equation' }));
  const field = input();
  fireEvent.click(button('Fraction'));
  expect(field).toHaveValue('\\frac{a}{b}');
  fireEvent.click(button('Pi'));
  expect(field).toHaveValue('\\frac{\\pi{}}{b}');
  expect(dialog().getByRole('math', { name: 'Equation preview' }).querySelector('.katex')).toBeInTheDocument();
  expect(source()).toBe('Proof.');
  fireEvent.change(field, { target: { value: '\\frac{1' } });
  expect(button('Apply')).toBeDisabled();
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.change(field, { target: { value: '\\href{https://example.org}{x}' } });
  expect(button('Apply')).toBeDisabled();
  expect(dialog().queryByRole('link')).toBeNull();
  fireEvent.change(field, { target: { value: 'x^{2}' } });
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  await close();
  expect(source()).toBe('$x^{2}$Proof.');
  fireEvent.click(button('Undo'));
  expect(source()).toBe('Proof.');
  fireEvent.click(button('Redo'));
  expect(source()).toBe('$x^{2}$Proof.');
});
it('inserts a display expression, cancels an edit and keeps the original formula spelling', async () => {
  const source = setup('Intro.\r\n\r\nNext.');
  fireEvent.click(await screen.findByRole('button', { name: 'Display equation' }));
  fireEvent.click(button('Matrix'));
  const original = '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}';
  expect(input()).toHaveValue(original);
  fireEvent.click(button('Apply'));
  await close();
  expect(source()).toBe('Intro.\r\n\r\n$$\r\n' + original + '\r\n$$\r\n\r\nNext.');
  fireEvent.click(screen.getByRole('button', { name: /^Equation:/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Edit equation' }));
  fireEvent.change(input(), { target: { value: 'z' } });
  fireEvent.keyDown(input(), { key: 'Escape' });
  await close();
  expect(source()).toContain(original);
});
it('rebases disjoint typing before a repeated equation and retains the draft on overlap', async () => {
  const docId = 'doc';
  let content = 'Before $x$ and $x$ after.';
  const hash = () => createHash('sha256').update(content).digest('hex');
  const changes: ResearchEditEvent[] = [];
  const remote = (from: number, to: number, patch: string) => {
    content = content.slice(0, from) + patch + content.slice(to);
    changes.push({ from, to, patch, hash: hash(), revision: changes.length + 1, operationId: null });
  };
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ content, revision: 0, docId, hash: hash() }),
      readLiveEdits: async (cursor) => ({ docId, changes: changes.slice(cursor.afterRevision), more: false }),
      saveLiveEdit: vi.fn(),
    },
  });
  render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} autoSave={false} />
    </TestWrapper>
  );
  fireEvent.click((await screen.findAllByRole('button', { name: /^Equation:/ }))[1]!);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit equation' }));
  fireEvent.change(input(), { target: { value: 'y' } });
  remote(0, 0, '😀');
  await act(() => session.synchronize());
  expect(input()).toHaveValue('y');
  expect(button('Apply')).toBeEnabled();
  const at = content.lastIndexOf('$x$') + 1;
  remote(at, at + 1, 'q');
  await act(() => session.synchronize());
  expect(input()).toHaveValue('y');
  expect(button('Apply')).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('document changed');
  expect(session.getSnapshot().pending).toBe(0);
  fireEvent.click(button('Cancel'));
});

it.each(['insertion', 'reindex', 'overlap'])(
  'retains the selected equation draft in a long article after a remote %s',
  async (scenario) => {
    const docId = 'long.md';
    const source =
      '\uFEFF# First\r\n\r\n' + ('x'.repeat(1200) + '\r\n\r\n').repeat(225) + '## End\r\n\r\nSame $x$, then $x$.\r\n';
    const to = scenario === 'reindex' ? source.indexOf('\r\n\r\n', 50000) + 4 : 3;
    const before = scenario === 'reindex' ? '😀 Shorter\r\n\r\n' : '😀 ';
    let shifted = source.slice(0, 3) + before + source.slice(to);
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const remote: ResearchEditEvent[] = [];
    const session = new ResearchCollaboration({
      docId,
      transport: {
        getEditableDocument: async () => ({ docId, content: source, revision: 0, hash: hash(source) }),
        readLiveEdits: async ({ afterRevision }) => ({ docId, changes: remote.slice(afterRevision), more: false }),
        saveLiveEdit: vi.fn(),
      },
    });
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} autoSave={false} />
      </TestWrapper>
    );
    fireEvent.click(await screen.findByText(/Article sections/, {}, { timeout: 7000 }));
    fireEvent.click(screen.getByRole('link', { name: 'End' }));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Equation:/ }))[1]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit equation' }));
    fireEvent.change(input(), { target: { value: 'x^{10}' } });
    const original = input();
    const page = document.querySelector('[data-article-window]');
    if (scenario === 'overlap') {
      const from = source.indexOf('\r\n\r\n', 200000) + 4;
      remote.push({
        from,
        to: source.length,
        patch: 'Replaced.',
        hash: hash(source.slice(0, from) + 'Replaced.'),
        operationId: null,
        revision: 1,
      });
    } else {
      remote.push({
        from: 3,
        to,
        patch: before,
        hash: hash(shifted),
        operationId: null,
        revision: 1,
      });
    }
    await act(() => session.synchronize());
    if (scenario !== 'insertion') {
      expect(page).not.toBeInTheDocument();
      expect(button('Apply')).toBeDisabled();
      fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true });
      expect(session.getSnapshot().pending).toBe(0);
      if (scenario === 'reindex') {
        // The author can keep typing while another edit arrives and there
        // is no TipTap instance to track the equation's absolute position.
        fireEvent.change(input(), { target: { value: 'x^{11}' } });
        shifted = shifted.slice(0, 3) + 'Ω' + shifted.slice(3);
        remote.push({ from: 3, to: 3, patch: 'Ω', hash: hash(shifted), operationId: null, revision: 2 });
        await act(() => session.synchronize());
      }
      await waitFor(() => expect(document.querySelector('[data-article-window]')).toBeInTheDocument(), {
        timeout: 7000,
      });
    }
    expect(input()).toBe(original);
    const expected = scenario === 'reindex' ? 'x^{11}' : 'x^{10}';
    expect(input()).toHaveValue(expected);
    if (scenario === 'overlap') {
      expect(button('Apply')).toBeDisabled();
      expect(input()).toHaveAttribute('readonly');
      expect(dialog().getByRole('alert')).toHaveTextContent('Copy your input');
      act(() => session.revoke());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(original).not.toBeInTheDocument();
      return;
    }
    await waitFor(() => expect(button('Apply')).toBeEnabled());
    fireEvent.click(button('Apply'));
    await close();
    expect(session.getSnapshot().source === shifted.replace('then $x$', 'then $' + expected + '$')).toBe(true);
    fireEvent.click(button('Undo'));
    expect(session.getSnapshot().source === shifted).toBe(true);
  },
  13000
);
