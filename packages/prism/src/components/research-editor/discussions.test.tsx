import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import {
  CollaborativeResearchEditor,
  ResearchCollaboration,
  type ResearchEditTransport,
  type ResearchSignal,
  type ResearchThread,
} from './index.js';

afterEach(cleanup);
const docId = 'chapter.md',
  content = '😀 A\r\nA',
  hash = createHash('sha256').update(content).digest('hex');
const page = { docId, headHash: hash, headRevision: 0, more: false };
const item: ResearchThread = {
  id: 3,
  author: 'Lin',
  body: 'Which A?',
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  replyCount: 0,
  resolved: false,
  quote: 'A',
  from: 6,
  to: 7,
  anchorRevision: 0,
  detached: false,
};

function setup() {
  let signal!: (event: ResearchSignal) => void;
  const list = vi.fn<NonNullable<ResearchEditTransport['listLiveDiscussions']>>(async () => ({
    ...page,
    threads: [item],
  }));
  const get = vi.fn<NonNullable<ResearchEditTransport['getLiveDiscussion']>>(async () => ({
    ...page,
    thread: item,
    replies: [],
  }));
  const write = vi.fn<NonNullable<ResearchEditTransport['writeLiveDiscussion']>>(async () => ({
    success: true,
    id: 3,
    version: 2,
  }));
  const read = vi.fn<ResearchEditTransport['readLiveEdits']>(async () => ({ docId, changes: [], more: false }));
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ docId, revision: 0, hash, content }),
      readLiveEdits: read,
      saveLiveEdit: vi.fn(),
      listLiveDiscussions: list,
      getLiveDiscussion: get,
      writeLiveDiscussion: write,
      watch: (_, notify) => {
        signal = notify;
        signal('ready');
        return { close() {}, reconnect() {} };
      },
    },
  });
  const api = session.discussions!;
  return { session, api, get, list, read, write, emit: (event: ResearchSignal) => signal(event) };
}
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
async function panel(session: ResearchCollaboration) {
  render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} initialMode="source" />
    </TestWrapper>
  );
  await click('Comments');
  await screen.findByText('Which A?');
}

it('validates both UTF-16 endpoints and refuses stale, forged or inconsistent discussion pages', async () => {
  const { session, api, list, get } = setup();
  await session.synchronize();
  expect(api.anchor(1, 3)).toBeUndefined();
  expect(api.anchor(3, 5)).toBeUndefined();
  expect(api.anchor(6, 7)).toEqual({ baseHash: hash, baseRevision: 0, quote: 'A', from: 6, to: 7 });
  list
    .mockResolvedValueOnce({ ...page, headHash: 'other', threads: [item] })
    .mockResolvedValueOnce({ ...page, threads: [{ ...item, quote: 'B' }] })
    .mockResolvedValueOnce({ ...page, threads: [item, item] })
    .mockResolvedValueOnce({ ...page, threads: [{ ...item, detached: true }] });
  for (let i = 0; i < 4; i++) await expect(api.list()).rejects.toThrow();
  await expect(api.list({ limit: 51 })).rejects.toThrow();
  await expect(api.list({ beforeId: 3 })).rejects.toThrow();
  await expect(api.list({ status: 'resolved' })).rejects.toThrow();
  get.mockResolvedValueOnce({ ...page, thread: item, replies: [item] });
  await expect(api.get(3, 3)).rejects.toThrow();
  await expect(api.get(4)).rejects.toThrow();
  expect(session.edit({ from: 0, to: 0, patch: 'Z' }, content)).toBe(true);
  expect(api.anchor(6, 7)).toBeUndefined();
  await expect(api.get(3)).rejects.toThrow();
});

it('drops late pages and revokes document access on a current denial, but not on missing historical context', async () => {
  const { session, api, get, list } = setup();
  await session.synchronize();
  get.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 404 }));
  await expect(api.get(3)).rejects.toThrow();
  expect(session.getSnapshot().source).toBe(content);
  const request = api.list();
  session.revoke();
  await expect(request).rejects.toThrow();
  expect(list).toHaveBeenCalledTimes(1);
  const next = setup();
  await next.session.synchronize();
  next.list.mockRejectedValueOnce(Object.assign(new Error('access ended'), { status: 403 }));
  await expect(next.api.list()).rejects.toThrow();
  expect(next.session.getSnapshot().status).toBe('denied');
});

it('stays idle when closed, maps CRLF once, paginates and ignores an older result after a push', async () => {
  const { session, read, list, emit } = setup();
  list
    .mockResolvedValueOnce({ ...page, threads: [item], more: true })
    .mockResolvedValueOnce({ ...page, threads: [{ ...item, id: 2, body: 'Earlier' }] });
  await panel(session);
  await click('Show passage');
  const field = screen.getByRole('textbox', { name: 'Markdown source' }) as HTMLTextAreaElement;
  expect([field.selectionStart, field.selectionEnd]).toEqual([5, 6]);
  await click('Older comments');
  await screen.findByText('Earlier');
  expect(list).toHaveBeenLastCalledWith({ beforeId: 3, status: 'open', limit: 20, docId });
  await click('Newer comments');
  await screen.findByText('Which A?');
  type Result = Awaited<ReturnType<typeof list>>;
  let finish!: (result: Result) => void;
  const late = new Promise<Result>((resolve) => {
    finish = resolve;
  });
  list.mockImplementationOnce(() => late).mockResolvedValueOnce({ ...page, threads: [{ ...item, body: 'Updated' }] });
  const requests = read.mock.calls.length;
  act(() => emit('discussions'));
  act(() => emit('discussions'));
  await screen.findByText('Updated');
  await act(async () => {
    finish({ ...page, threads: [item] });
    await late;
  });
  expect(screen.queryByText('Which A?')).toBeNull();
  await click('Close comments');
  const before = list.mock.calls.length;
  act(() => emit('discussions'));
  expect(list).toHaveBeenCalledTimes(before);
  expect(read).toHaveBeenCalledTimes(requests);
});

it('preserves a reply across a version conflict and retries a lost response with exactly the same command', async () => {
  const { session, write, get, emit } = setup();
  await panel(session);
  await click('Read discussion');
  const reply = await screen.findByRole('textbox', { name: 'Reply to thread' });
  fireEvent.change(reply, { target: { value: 'Second one' } });
  get.mockResolvedValue({ ...page, thread: { ...item, version: 2 }, replies: [] });
  write
    .mockResolvedValueOnce({ success: false, conflict: true })
    .mockRejectedValueOnce(Error('lost response'))
    .mockResolvedValueOnce({ success: true, id: 3, version: 3 });
  await click('Post reply');
  await screen.findByText(/discussion changed/i);
  expect((reply as HTMLTextAreaElement).value).toBe('Second one');
  await waitFor(() =>
    expect((screen.getByRole('button', { name: 'Post reply' }) as HTMLButtonElement).disabled).toBe(false)
  );
  await click('Post reply');
  await click('Retry');
  await waitFor(() => expect(write).toHaveBeenCalledTimes(3));
  const [first, second, third] = write.mock.calls;
  expect(first![0]).toMatchObject({ version: 1, action: 'reply', body: 'Second one' });
  expect(second![0]).toMatchObject({ version: 2, action: 'reply', body: 'Second one' });
  expect(first![0].operationId).not.toBe(second![0].operationId);
  expect(third).toEqual(second);
  act(() => emit('denied'));
  expect(screen.queryByText('Which A?')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('returns focus on Escape, keeps the unsent reply and warns before leaving even with the panel closed', async () => {
  const { session, emit } = setup();
  await panel(session);
  await click('Read discussion');
  const field = await screen.findByRole('textbox', { name: 'Reply to thread' });
  const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(unload()).toBe(true);
  fireEvent.change(field, { target: { value: 'Unsent note' } });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Comments' }));
  expect(unload()).toBe(false);
  await click('Comments');
  await screen.findByDisplayValue('Unsent note');
  act(() => emit('denied'));
  expect(unload()).toBe(true);
  expect(screen.queryByDisplayValue('Unsent note')).toBeNull();
});
