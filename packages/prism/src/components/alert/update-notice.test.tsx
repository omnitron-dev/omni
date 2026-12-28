import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { UpdateNotice } from './update-notice.js';
import * as entry from './index.js';
import { createUpdateMonitor } from '../../update-monitor/index.js';
import { useUpdateMonitor } from './use-update-monitor.js';

describe('UpdateNotice', () => {
  it('exposes the observer, subscription and accessible notice together from the alert entry', () => {
    expect(entry.createUpdateMonitor).toBe(createUpdateMonitor);
    expect(entry.useUpdateMonitor).toBe(useUpdateMonitor);
    expect(entry.UpdateNotice).toBe(UpdateNotice);
  });

  it.each([
    ['scheduled', 'Warning'],
    ['available', 'Info'],
    ['load-error', 'Warning'],
  ] as const)('announces %s in the page and keeps the supplied action reachable', async (kind, tone) => {
    const user = userEvent.setup();
    const act = vi.fn();
    const { container } = render(
      <UpdateNotice kind={kind} title={<strong>Update</strong>} action={<button onClick={act}>Details</button>}>
        Check the schedule.
      </UpdateNotice>
    );

    const notice = screen.getByRole('status');
    expect(container).toContainElement(notice);
    expect(notice).toHaveClass(`MuiAlert-color${tone}`);
    expect(notice).toHaveTextContent('Update');
    expect(notice).toHaveTextContent('Check the schedule.');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await user.click(within(notice).getByRole('button', { name: 'Details' }));
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('adds no default copy or actions', () => {
    render(<UpdateNotice kind="scheduled">Плановое обновление</UpdateNotice>);
    expect(screen.getByRole('status')).toHaveTextContent(/^Плановое обновление$/);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('focuses the scrollable dialog and ignores Escape and backdrop dismissal', async () => {
    const user = userEvent.setup();
    const text = 'x'.repeat(5000);
    render(<UpdateNotice kind="holding" title="Updating">{text}</UpdateNotice>);
    const dialog = screen.getByRole('alertdialog', { name: 'Updating' });
    expect(dialog).toHaveAccessibleDescription(text);
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();
    expect(getComputedStyle(dialog).overflowY).toBe('auto');
    expect(getComputedStyle(dialog).overflowWrap).toBe('anywhere');
    expect(within(dialog).queryByRole('button')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    fireEvent.click(document.querySelector('.MuiBackdrop-root')!);
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveFocus();
  });

  it('keeps the dialog mounted on a failed check and returns focus to the intact draft when released', async () => {
    const user = userEvent.setup();
    const check = vi.fn();
    const view = (kind: 'scheduled' | 'holding' | 'unconfirmed') => (
      <StrictMode>
        <input aria-label="Draft" />
        <UpdateNotice
          kind={kind}
          title={kind === 'unconfirmed' ? 'Unable to verify' : 'Update'}
          action={kind === 'unconfirmed' && <button onClick={check}>Check again</button>}
        >
          {kind === 'unconfirmed' ? <strong>Please wait.</strong> : 'Preparing.'}
        </UpdateNotice>
      </StrictMode>
    );
    const { rerender } = render(view('scheduled'));
    const input = screen.getByRole('textbox');
    await user.type(input, 'Work in progress');
    rerender(view('holding'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveFocus();
    expect(input.closest('[aria-hidden="true"]')).not.toBeNull();
    rerender(view('unconfirmed'));
    expect(screen.getByRole('alertdialog', { name: 'Unable to verify' })).toBe(dialog);
    expect(dialog).toHaveAccessibleDescription('Please wait.');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Check again' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(check).toHaveBeenCalledTimes(1);
    expect(dialog).toBeInTheDocument();
    rerender(view('scheduled'));
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('Work in progress');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});
