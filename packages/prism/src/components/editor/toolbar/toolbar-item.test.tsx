import { expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor as TiptapEditor } from '@tiptap/core';
import { TestWrapper } from '../../../../tests/fixtures/test-utils.js';
import { Editor } from '../editor.js';
import { ToolbarItem } from './toolbar-item.js';

it('skips a disabled editor command during Tab navigation and restores activation when enabled', async () => {
  const user = userEvent.setup();
  const undo = vi.fn();
  const toolbar = (disabled: boolean) => (
    <div role="toolbar">
      <button type="button">Before</button>
      <ToolbarItem aria-label="Undo" disabled={disabled} onClick={undo} />
      <button type="button">After</button>
    </div>
  );
  const { rerender } = render(toolbar(true));
  const command = screen.getByRole('button', { name: 'Undo' });
  expect(command).toBeDisabled();
  command.click();
  expect(undo).not.toHaveBeenCalled();
  screen.getByRole('button', { name: 'Before' }).focus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();

  rerender(toolbar(false));
  await user.tab({ shift: true });
  expect(command).toBeEnabled();
  expect(command).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(undo).toHaveBeenCalledOnce();
});

it('skips unavailable link and history commands in the editor and allows Space to unlink a selection', async () => {
  const user = userEvent.setup();
  let editor: TiptapEditor | undefined;
  render(
    <TestWrapper>
      <Editor
        toolbar={{ items: ['link', 'undo', 'redo', 'fullscreen'] }}
        labels={{ undo: 'Undo', redo: 'Redo' }}
        onCreate={event => { editor = event.editor; }}
      />
    </TestWrapper>
  );
  await waitFor(() => expect(editor).toBeDefined());
  const command = (name: string) => screen.getByRole('button', { name });
  const insert = command('Insert link');
  const remove = command('Remove link');
  const undo = command('Undo');
  const redo = command('Redo');
  insert.focus();
  await user.tab();
  expect(command('Fullscreen')).toHaveFocus();
  await user.tab({ shift: true });
  expect(insert).toHaveFocus();
  expect(remove).toBeDisabled();
  expect(undo).toBeDisabled();
  expect(redo).toBeDisabled();

  act(() => {
    editor!.chain().insertContent('<a href="https://example.test">link</a>').selectAll().run();
  });
  expect(remove).toBeEnabled();
  await user.tab();
  expect(remove).toHaveFocus();
  await user.keyboard(' ');
  expect(editor!.getHTML()).toBe('<p>link</p>');
  expect(remove).toBeDisabled();
  expect(undo).toBeEnabled();
  expect(redo).toBeDisabled();
});
