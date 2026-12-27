import { expect, it, vi } from 'vitest';
import {
  ResearchInbox,
  linkFor,
  type ResearchInboxTransport,
  type ResearchInboxItem,
  type ResearchInboxPage,
} from './research-inbox.js';
import type { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import { createNetronResearchTransport, type ResearchSignal } from './live-transport.js';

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

it('collapses a burst of read receipts into one trailing snapshot and never replays across sessions', async () => {
  const { inbox, signal, list } = setup();
  let finish!: (page: ResearchInboxPage) => void;
  list.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const head = inbox.list(true);
  const shared = inbox.list(true);
  const updates = Array.from({ length: 25 }, () => {
    signal('notifications');
    return inbox.list(true);
  });
  expect(list).toHaveBeenCalledOnce();
  finish({ items: [mention] });
  await Promise.all([head, shared]);
  expect(list).toHaveBeenCalledTimes(2);
  finish({ items: [] });
  expect((await Promise.all(updates)).every((p) => !p.items.length)).toBe(true);

  const old = inbox.list(true);
  signal('notifications');
  const queued = inbox.list(true);
  signal('disconnected');
  signal('ready');
  finish({ items: [mention] });
  expect((await Promise.allSettled([old, queued])).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  expect(list).toHaveBeenCalledTimes(3);
});

it('stops bulk read immediately after an access error', async () => {
  const { inbox, through } = setup();
  through.mockRejectedValueOnce(Object.assign(new Error('Access ended'), { status: 403 }));
  await expect(inbox.markAllRead('snapshot')).rejects.toThrow('Access ended');
  expect(inbox.status).toBe('denied');
  await expect(inbox.markAllRead('snapshot')).rejects.toThrow();
  expect(through).toHaveBeenCalledOnce();
});

it('renews a retired subscription once, ignores stale tasks and stays silent after revocation', async () => {
  vi.useFakeTimers();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const registrations: string[] = [];
  const invoke = vi.fn(async (_service: string, method: string, [input]: [{ subscriptionId: string }]) => {
    if (method === 'subscribeLiveInbox') {
      registrations.push(input.subscriptionId);
      return { subscriptionId: input.subscriptionId };
    }
    return { success: true };
  });
  const socket = {
    on: (name: string, fn: (...args: unknown[]) => void) => listeners.set(name, fn),
    off: (name: string) => listeners.delete(name),
    isConnected: () => true,
    connect: async () => {},
    invoke,
  } as unknown as WebSocketClient;
  const authorize = vi.fn(async () => {});
  const inbox = new ResearchInbox(createNetronResearchTransport(socket, { authorize }));
  const release = inbox.connect();
  const task = (type: string, index: number) =>
    listeners.get('task')?.('lumen:live-inbox', { subscriptionId: registrations[index], type });
  try {
    await vi.advanceTimersByTimeAsync(300_000);
    expect(invoke).toHaveBeenCalledOnce();
    expect(inbox.status).toBe('ready');
    task('closed', 0);
    task('closed', 0);
    expect(inbox.status).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenCalledOnce();
    listeners.get('disconnect')?.();
    listeners.get('connect')?.();
    listeners.get('reconnect')?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(registrations).size).toBe(3);
    expect(authorize).toHaveBeenCalledTimes(2);
    const before = inbox.getVersion();
    task('denied', 1);
    task('notifications', 0);
    expect(inbox.getVersion()).toBe(before);
    task('notifications', 2);
    expect(inbox.getVersion()).toBe(before + 1);
    task('denied', 2);
    expect(listeners.size).toBe(0);
    release();
    const leave = inbox.connect();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(inbox.status).toBe('denied');
    expect(registrations).toHaveLength(3);
    leave();
  } finally {
    release();
    vi.useRealTimers();
  }
});
