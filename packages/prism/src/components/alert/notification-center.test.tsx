import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { NotificationCenter, type NotificationCenterProps } from './index.js';

const first = { id: 'a', title: 'Disk space', detail: 'Critical', read: false, createdAt: 1 };
const second = { id: 'b', title: 'Run complete', body: 'Data ready', read: false, createdAt: 2 };
function Inbox(props: Partial<NotificationCenterProps>) {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(false);
  const [items, setItems] = useState([first, second]);
  return (
    <NotificationCenter
      open={open}
      onOpenChange={setOpen}
      unreadOnly={unread}
      onUnreadOnlyChange={setUnread}
      unreadCount={items.filter((item) => !item.read).length}
      items={unread ? items.filter((item) => !item.read) : items}
      onOpenItem={vi.fn()}
      onMarkRead={(id) => setItems((old) => old.map((item) => (item.id === id ? { ...item, read: true } : item)))}
      {...props}
    />
  );
}

it('announces unread changes, keeps keyboard focus across disappearing rows and returns it on Escape', async () => {
  const user = userEvent.setup();
  render(<Inbox />);
  const trigger = screen.getByRole('button', { name: 'Notifications' });
  expect(trigger).toHaveAccessibleDescription('2 unread');
  trigger.focus();
  await user.keyboard('{Enter}');
  const dialog = within(await screen.findByRole('dialog', { name: 'Notifications' }));
  expect(dialog.queryByRole('button', { name: 'Mark all read' })).not.toBeInTheDocument();
  await user.click(dialog.getByRole('button', { name: 'Unread' }));
  const [firstMark, secondMark] = dialog.getAllByRole('button', { name: 'Mark read' });
  expect(firstMark).toHaveAccessibleDescription('Disk space');
  firstMark!.focus();
  await user.keyboard(' ');
  expect(secondMark).toHaveFocus();
  expect(dialog.queryByText('Disk space')).not.toBeInTheDocument();
  await user.keyboard('{Enter}');
  expect(dialog.getByText('No unread notifications.')).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Unread' })).toHaveFocus();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(trigger).toHaveAccessibleDescription('0 unread');
});

it('keeps navigation and receipts controlled when the page is busy or access only permits reading', async () => {
  const user = userEvent.setup();
  const onOpenItem = vi.fn(),
    onMarkRead = vi.fn(),
    onMarkAllRead = vi.fn(),
    onNext = vi.fn();
  const props = {
    items: [
      { ...first, href: '/alerts' },
      { ...second, openable: false },
    ],
    onMarkRead,
    onMarkAllRead,
    onOpenItem,
    onNext,
  };
  const { rerender } = render(<Inbox {...props} open busy />);
  const dialog = within(await screen.findByRole('dialog'));
  await user.click(dialog.getAllByRole('button', { name: 'Mark read' })[0]!);
  expect(onMarkRead).not.toHaveBeenCalled();
  expect(dialog.getByRole('button', { name: 'Older' })).toBeDisabled();
  expect(dialog.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  rerender(<Inbox {...props} open />);
  expect(dialog.getAllByRole('link')).toHaveLength(1);
  expect(dialog.getByText('Run complete')).toBeVisible();
  await user.click(dialog.getByRole('link', { name: 'Open Disk space' }));
  expect(onOpenItem).toHaveBeenCalledWith('a');
  expect(onMarkRead).not.toHaveBeenCalled();
  await user.click(dialog.getByRole('button', { name: 'Mark all read' }));
  expect(onMarkAllRead).toHaveBeenCalledTimes(1);
  await user.click(dialog.getByRole('button', { name: 'Older' }));
  expect(onNext).toHaveBeenCalledTimes(1);
});

it('exposes app copy and lower bounds without reporting an empty inbox on failure', async () => {
  const retry = vi.fn();
  const time = vi.fn((timestamp: number) => String(timestamp));
  const labels = {
    time,
    title: 'Inbox',
    unreadCount: (n: number, more: boolean) => (more ? 'Over ' : '') + n,
    openItem: 'Open discussion',
  };
  const { rerender } = render(<Inbox labels={labels} moreUnread />);
  const trigger = screen.getByRole('button', { name: 'Inbox' });
  expect(trigger).toHaveAccessibleDescription('Over 2');
  expect(time).not.toHaveBeenCalled();
  rerender(<Inbox labels={labels} unreadCount={3} />);
  expect(trigger).toHaveAccessibleDescription('3');
  rerender(<Inbox labels={labels} open loading items={[]} />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading notifications');
  rerender(<Inbox labels={labels} open error="Could not refresh" onRetry={retry} items={[]} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh');
  expect(screen.queryByText('No notifications.')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledTimes(1);
  rerender(<Inbox labels={labels} open items={[first, { ...second, openLabel: 'Open flow' }]} />);
  expect(screen.getByRole('button', { name: 'Open flow' })).toHaveAccessibleDescription(second.title);
  expect(screen.getByRole('button', { name: 'Open discussion' })).toHaveAccessibleDescription(first.title);
});
