import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
