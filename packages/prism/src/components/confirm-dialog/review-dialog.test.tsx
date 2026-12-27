import { StrictMode, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Button from '@mui/material/Button';
import { expect, it, vi } from 'vitest';
import { ReviewDialog } from './index.js';

it('labels a keyboard-scrollable review and restores the trigger after Escape', async () => {
  const user = userEvent.setup();
  function Example() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Inspect</button>
        <ReviewDialog
          open={open}
          title="Review target"
          onClose={() => setOpen(false)}
          actions={
            <Button autoFocus onClick={() => setOpen(false)}>
              Close
            </Button>
          }
        >
          <p>Details</p>
        </ReviewDialog>
      </>
    );
  }
  render(
    <StrictMode>
      <Example />
    </StrictMode>
  );
  const trigger = screen.getByRole('button', { name: 'Inspect' });
  await user.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'Review target' });
  const region = screen.getByRole('region', { name: 'Review target' });
  expect(dialog).toContainElement(region);
  expect(region).toHaveTextContent('Details');
  const close = screen.getByRole('button', { name: 'Close' });
  expect(region).not.toContainElement(close);
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(region).toHaveFocus();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});

it('keeps a busy review open, with submission and cancellation owned by the caller', async () => {
  const user = userEvent.setup();
  const close = vi.fn(),
    confirm = vi.fn();
  function Example({ sending }: { sending: boolean }) {
    return (
      <ReviewDialog
        open
        title="Submit decision"
        contentBusy={sending}
        onClose={sending ? undefined : close}
        actions={
          <Button type="submit" form="decision" disabled={sending}>
            Confirm
          </Button>
        }
      >
        <form
          id="decision"
          onSubmit={(event) => {
            event.preventDefault();
            confirm();
          }}
        >
          <label>
            Reason
            <input name="reason" />
          </label>
        </form>
      </ReviewDialog>
    );
  }
  const { rerender } = render(<Example sending />);
  const region = screen.getByRole('region', { name: 'Submit decision' });
  const send = screen.getByRole('button', { name: 'Confirm' });
  expect(region).toHaveAttribute('aria-busy', 'true');
  expect(send).toBeDisabled();
  await user.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  rerender(<Example sending={false} />);
  expect(region).toHaveAttribute('aria-busy', 'false');
  await user.click(send);
  expect(confirm).toHaveBeenCalledOnce();
  await user.keyboard('{Escape}');
  expect(close).toHaveBeenCalledOnce();
});
