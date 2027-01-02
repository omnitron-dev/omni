/**
 * ConfirmDialog / DeleteDialog.
 *
 * This is the gate in front of destructive actions — 31 call sites in the
 * downstream portal, most of them deletions — and it had no tests. The behaviour
 * that matters here is not rendering: it is that the action fires exactly
 * once, and that the dialog cannot be dismissed out from under an operation
 * already in flight.
 */

import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Window as HappyWindow } from 'happy-dom';
import { ThemeProvider } from '@mui/material/styles';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';

import { createPrismTheme } from '../../theme/create-theme.js';
import { ConfirmDialog, DeleteDialog, mobileDialogSheetSx } from './index.js';

describe('mobile dialog sheets', () => {
  const viewport = (window as unknown as HappyWindow).happyDOM;
  const original = window.innerWidth;
  const theme = createPrismTheme();
  afterEach(() => viewport.setWindowSize({ width: original }));

  it('opts into a short sheet without replacing custom styles or the original focus target', async () => {
    viewport.setWindowSize({ width: 360 });
    const user = userEvent.setup();
    function Example() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={() => setOpen(true)}>Edit</button>
        <ConfirmDialog open={open} mobileSheet title="Leave?" content="Discard draft?"
          sx={[{ '& .MuiDialog-paper': { outlineOffset: '3px' } }]}
          onClose={() => setOpen(false)} onConfirm={() => {}} />
      </>;
    }
    render(<ThemeProvider theme={theme}><Example /></ThemeProvider>);
    const trigger = screen.getByRole('button', { name: 'Edit' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Leave?' });
    expect(dialog).toHaveAccessibleDescription('Discard draft?');
    expect(getComputedStyle(dialog).alignSelf).toBe('flex-end');
    expect(getComputedStyle(dialog).height).toBe('auto');
    expect(getComputedStyle(dialog).outlineOffset).toBe('3px');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('keeps the ordinary dialog layout unless the caller opts in', () => {
    viewport.setWindowSize({ width: 360 });
    render(<ThemeProvider theme={theme}><ConfirmDialog open onClose={() => {}} onConfirm={() => {}} /></ThemeProvider>);
    expect(getComputedStyle(screen.getByRole('dialog')).alignSelf).not.toBe('flex-end');
  });

  it.each([
    { width: 320, fullScreen: false, scroll: 'paper', sheet: true },
    { width: 320, fullScreen: true, scroll: 'paper', sheet: false },
    { width: 320, fullScreen: false, scroll: 'body', sheet: false },
    { width: 960, fullScreen: false, scroll: 'paper', sheet: false },
  ] as const)('respects dialog layout at $width, fullScreen=$fullScreen, scroll=$scroll', ({ width, fullScreen, scroll, sheet }) => {
    viewport.setWindowSize({ width });
    render(
      <ThemeProvider theme={theme}>
        <Dialog open fullScreen={fullScreen} scroll={scroll} sx={mobileDialogSheetSx}>
          <DialogContent>Long form</DialogContent>
          <DialogActions><button>Close</button></DialogActions>
        </Dialog>
      </ThemeProvider>
    );
    const paper = screen.getByRole('dialog');
    expect(getComputedStyle(paper).alignSelf === 'flex-end').toBe(sheet);
    if (sheet) {
      expect(getComputedStyle(screen.getByText('Long form')).overscrollBehavior).toBe('contain');
      expect(getComputedStyle(screen.getByRole('button').parentElement!).flexShrink).toBe('0');
    }
  });
});

describe('ConfirmDialog', () => {
  it('renders the title and message and wires them for assistive technology', () => {
    render(
      <ConfirmDialog open onClose={() => {}} onConfirm={() => {}} title="Delete item?" content="Cannot be undone." />
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleName('Delete item?');
    expect(dialog).toHaveAccessibleDescription('Cannot be undone.');
  });

  it('confirms and cancels through the right handlers', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<ConfirmDialog open onClose={onClose} onConfirm={onConfirm} confirmLabel="Delete" />);

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('admits only one immediate confirm, including a nested click before the callback returns', async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn(() => {});
    render(<ConfirmDialog open onClose={onClose} onConfirm={onConfirm} />);
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    onConfirm.mockImplementationOnce(() => confirm.click());
    await act(async () => {
      confirm.click();
      confirm.click();
      screen.getByRole('button', { name: 'Cancel' }).click();
    });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.setup().click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it.each(['Confirm', 'Cancel'])('does not submit %s again on an auto-repeated Enter', async label => {
    const action = vi.fn();
    render(<ConfirmDialog open onClose={action} onConfirm={action} />);
    act(() => screen.getByRole('button', { name: label }).focus());
    const user = userEvent.setup();
    await user.keyboard('{Enter>3/}');
    expect(action).toHaveBeenCalledOnce();
    await user.keyboard('{Enter}');
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('guards confirm, cancel and Escape before React commits and across external loading', async () => {
    let finish!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const onClose = vi.fn();
    const props = { onConfirm, onClose };
    const { rerender } = render(<DeleteDialog {...props} open />);
    const confirm = screen.getByRole('button', { name: 'Delete' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    act(() => {
      confirm.click();
      confirm.click();
      cancel.click();
      fireEvent.keyDown(confirm, { key: 'Escape' });
    });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(confirm).toBeDisabled();
    rerender(<DeleteDialog {...props} open={false} />);
    rerender(<DeleteDialog {...props} open loading />);
    await act(async () => finish());
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    rerender(<DeleteDialog {...props} open />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('allows a deliberate retry after a synchronous exception', async () => {
    const failure = new Error('Unable to confirm');
    const onConfirm = vi.fn().mockImplementationOnce(() => { throw failure; });
    const reported = vi.fn((event: ErrorEvent) => {
      if (event.error === failure) event.preventDefault();
    });
    window.addEventListener('error', reported);
    try {
      render(<ConfirmDialog open onClose={() => {}} onConfirm={onConfirm} />);
      const confirm = screen.getByRole('button', { name: 'Confirm' });
      await act(async () => {
        confirm.click();
        confirm.click();
      });
      expect(reported).toHaveBeenCalledWith(expect.objectContaining({ error: failure }));
      expect(onConfirm).toHaveBeenCalledOnce();
      await userEvent.setup().click(confirm);
      expect(onConfirm).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('error', reported);
    }
  });

  it('accepts cancellation first and permits a fresh confirmation after reopening', async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const props = { onConfirm, onClose };
    const { rerender } = render(<ConfirmDialog {...props} open />);
    await act(async () => {
      screen.getByRole('button', { name: 'Cancel' }).click();
      screen.getByRole('button', { name: 'Confirm' }).click();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
    rerender(<ConfirmDialog {...props} open={false} />);
    rerender(<ConfirmDialog {...props} open />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('fires a slow confirm only once, however many times it is clicked', async () => {
    // The guard against a double submit used to be the caller's `loading`
    // prop and nothing else — so any caller that did not thread one through
    // (most of them) let an impatient double-click delete twice.
    const user = userEvent.setup();
    let resolveConfirm!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => {
      resolveConfirm = resolve;
    }));

    render(<ConfirmDialog open onClose={() => {}} onConfirm={onConfirm} confirmLabel="Delete" />);

    const confirm = screen.getByRole('button', { name: 'Delete' });
    await user.click(confirm);

    // The button locks itself for the duration of the action, so a second
    // click cannot even reach it. Before the fix it stayed live and a
    // double-click deleted twice.
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(confirm).toBeDisabled());

    // Cancel is locked too — the operation is already under way.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    resolveConfirm();
    await waitFor(() => expect(confirm).not.toBeDisabled());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('keeps Escape in the dialog when a keyboard confirmation is refused', async () => {
    const user = userEvent.setup();
    let refuse!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((_, reject) => { refuse = () => reject(Error('Refused')); }));
    const onClose = vi.fn();
    render(<ConfirmDialog open onClose={onClose} onConfirm={onConfirm} />);
    act(() => screen.getByRole('button', { name: 'Confirm' }).focus());
    await user.keyboard('{Enter}{Escape}');
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveFocus();
    await act(async () => refuse());
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps Escape in the dialog if confirmation is revoked while focused', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const view = (disabled: boolean) => <ConfirmDialog open onConfirm={onConfirm} onClose={onClose} disabled={disabled} />;
    const { rerender } = render(view(false));
    act(() => screen.getByRole('button', { name: 'Confirm' }).focus());
    rerender(view(true));
    expect(screen.getByRole('dialog')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await user.keyboard('{Enter}{Escape}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('leaves Cancel focused on revocation and blocks dismissal throughout loading', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = (disabled: boolean, loading = false) => (
      <ConfirmDialog open onConfirm={vi.fn()} onClose={onClose} disabled={disabled} loading={loading} />
    );
    const { rerender } = render(view(false));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    act(() => cancel.focus());
    rerender(view(true));
    expect(cancel).toHaveFocus();
    rerender(view(true, true));
    expect(cancel).toBeDisabled();
    expect(screen.getByRole('dialog')).toHaveFocus();
    await user.keyboard('{Enter}{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    rerender(view(true));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps a revoked action unavailable through completion and lets the user leave', async () => {
    const user = userEvent.setup();
    let settle!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>(resolve => { settle = resolve; }));
    const onClose = vi.fn();
    const view = (disabled: boolean) => <ConfirmDialog open onConfirm={onConfirm} onClose={onClose} disabled={disabled} />;
    const { rerender } = render(view(false));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    rerender(view(true));
    await user.keyboard('{Enter}{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => settle());
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('keeps a previous session from unlocking a new keyed confirmation', async () => {
    let first!: () => void;
    let second!: () => void;
    const one = vi.fn(() => new Promise<void>(resolve => { first = resolve; }));
    const two = vi.fn(() => new Promise<void>(resolve => { second = resolve; }));
    const onClose = vi.fn();
    const { rerender } = render(<ConfirmDialog key="one" open onConfirm={one} onClose={onClose} />);
    const button = () => screen.getByRole('button', { name: 'Confirm' });
    const user = userEvent.setup();
    await user.click(button());
    rerender(<ConfirmDialog key="two" open onConfirm={two} onClose={onClose} />);
    await user.click(button());
    await act(async () => first());
    expect(button()).toBeDisabled();
    await user.keyboard('{Enter}{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(one).toHaveBeenCalledOnce();
    expect(two).toHaveBeenCalledOnce();
    await act(async () => second());
    expect(button()).toBeEnabled();
  });

  it('re-enables the confirm button after a failed confirm', async () => {
    // A rejected action must leave the operator able to retry — not stuck
    // behind a permanently spinning button.
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockRejectedValue(new Error('server said no'));

    render(<ConfirmDialog open onClose={() => {}} onConfirm={onConfirm} confirmLabel="Delete" />);

    const confirm = screen.getByRole('button', { name: 'Delete' });
    await user.click(confirm);

    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('cannot be cancelled while the caller reports loading', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ConfirmDialog open loading onClose={onClose} onConfirm={() => {}} />);

    // Cancel is disabled outright — asserting the state rather than clicking,
    // because user-event (correctly) refuses to click a disabled control.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    // Escape must not close it either — the operation is already running.
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('honours `disabled` on the confirm action', () => {
    const onConfirm = vi.fn();
    render(<ConfirmDialog open disabled onClose={() => {}} onConfirm={onConfirm} confirmLabel="Delete" />);

    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders nothing when closed', () => {
    render(<ConfirmDialog open={false} onClose={() => {}} onConfirm={() => {}} title="Delete item?" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('DeleteDialog', () => {
  it('accepts a complete translation without inserting the default question', () => {
    render(
      <DeleteDialog open onClose={() => {}} onConfirm={() => {}} itemName="Alpha"
        title="Удалить «Alpha»?" content="Это действие необратимо."
        confirmLabel="Удалить" cancelLabel="Отмена" />,
    );
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Удалить «Alpha»?');
    expect(screen.getByRole('button', { name: 'Удалить' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Отмена' })).toBeEnabled();
    expect(screen.getByText('Это действие необратимо.')).toBeVisible();
  });

  it('names the item in the title and defaults to a destructive confirm', () => {
    render(<DeleteDialog open itemName="Project Alpha" onClose={() => {}} onConfirm={() => {}} />);

    expect(screen.getByRole('dialog')).toHaveAccessibleName('Delete "Project Alpha"?');
  });

  it('falls back to a generic title without an item name', () => {
    render(<DeleteDialog open onClose={() => {}} onConfirm={() => {}} />);

    expect(screen.getByRole('dialog')).toHaveAccessibleName('Delete item?');
  });
});
