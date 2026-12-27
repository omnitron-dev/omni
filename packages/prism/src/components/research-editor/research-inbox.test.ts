import { expect, it, vi } from 'vitest';
import {
  ResearchInbox,
  linkFor,
  type ResearchInboxTransport,
  type ResearchInboxItem,
  type ResearchInboxPage,
} from './research-inbox.js';
import type { ResearchSignal } from './live-transport.js';

const mention: ResearchInboxItem = {
  docId: 'research/part-1.md',
  threadId: 5,
  version: 1,
  id: 'first',
  kind: 'mention',
  body: '@Lee see the proof',
  author: 'Ada',
  createdAt: 100,
  read: false,
};
const review: ResearchInboxItem = {
  docId: 'research/part-2.md',
  version: 3,
  id: 'second',
  kind: 'workflow',
  action: 'approve',
  revision: 9,
  author: 'Eli',
  createdAt: 101,
  read: false,
};

function setup() {
  let signal!: (event: ResearchSignal) => void;
  const close = vi.fn(),
    reconnect = vi.fn();
  const list = vi.fn<ResearchInboxTransport['listLiveInbox']>();
  const through = vi.fn<ResearchInboxTransport['markLiveInboxReadThrough']>();
  const watch = vi.fn<ResearchInboxTransport['watchInbox']>((handler) => {
    signal = handler;
    handler('ready');
    return { close, reconnect };
  });
  const inbox = new ResearchInbox({
    watchInbox: watch,
    listLiveInbox: list,
    markLiveInboxReadThrough: through,
    markLiveInboxRead: vi.fn(),
  });
  const release = inbox.connect();
  return { inbox, release, close, reconnect, list, through, watch, signal };
}

it('routes different documents without copying author details or the message into navigation', async () => {
  const { inbox, list } = setup();
  list
    .mockResolvedValueOnce({ items: [], next: 'hidden' })
    .mockResolvedValueOnce({ items: [review, mention], boundary: 'through' });
  const page = await inbox.list(true);
  expect(list).toHaveBeenLastCalledWith({ unreadOnly: true, limit: 20, before: 'hidden' });
  expect(page.items.map(linkFor)).toEqual([
    { docId: 'research/part-2.md', version: 3, kind: 'workflow', action: 'approve', revision: 9 },
    { docId: 'research/part-1.md', version: 1, kind: 'mention', threadId: 5 },
  ]);
});

it('keeps the original read boundary while new notices arrive and stops on a repeated cursor', async () => {
  const { inbox, through, signal } = setup();
  through
    .mockImplementationOnce(async () => {
      signal('notifications');
      return { updated: 64, next: 'after' };
    })
    .mockResolvedValueOnce({ updated: 1 });
  await expect(inbox.markAllRead('snapshot')).resolves.toBe(65);
  expect(through.mock.calls).toEqual([[{ boundary: 'snapshot' }], [{ boundary: 'snapshot', before: 'after' }]]);
  through.mockResolvedValue({ updated: 0, next: 'loop' });
  await expect(inbox.markAllRead('later')).rejects.toThrow();
  expect(through).toHaveBeenCalledTimes(4);
});

it('refuses duplicate items and malformed or cyclic continuations', async () => {
  const { inbox, list } = setup();
  list
    .mockResolvedValueOnce({ items: [mention, mention] })
    .mockResolvedValueOnce({ items: [], next: 'cyclic' })
    .mockResolvedValueOnce({ items: [], next: 'cyclic' });
  await expect(inbox.list(false)).rejects.toThrow();
  await expect(inbox.list(true)).rejects.toThrow();
});

it('shares one subscription and discards late responses from a disconnected or denied identity', async () => {
  const { inbox, watch, signal, list, close, release } = setup();
  const leave = inbox.connect();
  expect(watch).toHaveBeenCalledOnce();
  leave();
  leave();
  expect(close).not.toHaveBeenCalled();
  let finish!: (page: ResearchInboxPage) => void;
  list.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const first = inbox.list(true);
  signal('disconnected');
  signal('ready');
  finish({ items: [mention] });
  await expect(first).rejects.toThrow();
  const second = inbox.list(false);
  signal('denied');
  signal('ready');
  finish({ items: [mention] });
  await expect(second).rejects.toThrow();
  expect(inbox.status).toBe('denied');
  release();
  expect(close).toHaveBeenCalledOnce();
});

it('stops bulk read immediately after an access error', async () => {
  const { inbox, through } = setup();
  through.mockRejectedValueOnce(Object.assign(new Error('Access ended'), { status: 403 }));
  await expect(inbox.markAllRead('snapshot')).rejects.toThrow('Access ended');
  expect(inbox.status).toBe('denied');
  await expect(inbox.markAllRead('snapshot')).rejects.toThrow();
  expect(through).toHaveBeenCalledOnce();
});
