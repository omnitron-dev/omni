import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import {
  CollaborativeResearchEditor,
  ResearchCollaboration,
  type ResearchEditTransport,
  type ResearchSignal,
} from './index.js';
import { MentionInput, mentionLabels, shiftMentions, type CommentText } from './mention-input.js';
import { validMentions } from './notifications.js';

afterEach(cleanup);
const docId = 'chapter.md';
const content = '😀\r\npart';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = digest(content);
const page = { docId, headRevision: 0, headHash: hash, more: false };
const button = (name: string) => screen.getByRole('button', { name });
function testSession() {
  let emit!: (event: ResearchSignal) => void;
  const write = vi.fn<NonNullable<ResearchEditTransport['writeLiveSuggestion']>>(async () => ({
    success: true,
    id: 3,
    status: 'open',
    revision: 0,
    hash,
  }));
  const list = vi.fn<NonNullable<ResearchEditTransport['listLiveSuggestions']>>(async () => ({
    ...page,
    suggestions: [],
  }));
  const read = vi.fn<ResearchEditTransport['readLiveEdits']>(async () => ({ docId, more: false, changes: [] }));
  const save = vi.fn<ResearchEditTransport['saveLiveEdit']>();
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ docId, content, revision: 0, hash }),
      listLiveSuggestions: list,
      writeLiveSuggestion: write,
      readLiveEdits: read,
      saveLiveEdit: save,
      watch: (_, signal) => {
        emit = signal;
        signal('ready');
        return { close() {}, reconnect() {} };
      },
    },
  });
  const version = vi.spyOn(session.suggestions!, 'getVersion');
  render(
    <TestWrapper>
      <CollaborativeResearchEditor session={session} initialMode="source" />
    </TestWrapper>
  );
  return { list, read, save, write, version, signal: (event: ResearchSignal) => act(() => emit(event)) };
}
async function begin(from: number, to: number) {
  const field = (await screen.findByRole('textbox', { name: 'Markdown source' })) as HTMLTextAreaElement;
  fireEvent.click(button('Review'));
  await screen.findByText('No suggestions in this view.');
  expect(field.readOnly).toBe(true);
  act(() => {
    field.focus();
    field.setSelectionRange(from, to);
    fireEvent.select(field);
    field.dispatchEvent(new Event('selectionchange'));
  });
  fireEvent.click(button('Suggest edit'));
  return await screen.findByRole('textbox', { name: 'Proposed text' });
}

function holdPage(list: ReturnType<typeof testSession>['list'], fail = false) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  list.mockImplementationOnce(async () => {
    await gate;
    if (fail) throw new Error('superseded read failed');
    return { ...page, suggestions: [] };
  });
  return () => act(async () => release());
}

it.each([true, false])('folds a burst of suggestions into one trailing refresh (failure=%s)', async (fail) => {
  const { signal, list } = testSession();
  await screen.findByRole('textbox', { name: 'Markdown source' });
  const releaseFirst = holdPage(list, !fail);
  const releaseSecond = holdPage(list, fail);
  fireEvent.click(button('Review'));
  expect(list).toHaveBeenCalledOnce();
  for (let i = 0; i < 20; i++) {
    signal('suggestions');
    await act(async () => {});
  }
  const beforeReply = list.mock.calls.length;
  await releaseSecond();
  await screen.findByText('No suggestions in this view.');
  await releaseFirst();
  expect(screen.queryByText('Could not load suggestions.')).toBeNull();
  expect({ beforeReply, total: list.mock.calls.length }).toEqual({ beforeReply: 2, total: 3 });
});

it('stops reading suggestion versions while closed and reads a fresh page on reopen', async () => {
  const { list, signal, version } = testSession();
  await screen.findByRole('textbox', { name: 'Markdown source' });
  fireEvent.click(button('Review'));
  await screen.findByText('No suggestions in this view.');
  fireEvent.click(button('Close review'));
  version.mockClear();
  for (let i = 0; i < 20; i++) signal('suggestions');
  const readsWhileClosed = version.mock.calls.length;
  fireEvent.click(button('Review'));
  await screen.findByText('No suggestions in this view.');
  expect(list).toHaveBeenCalledTimes(2);
  expect(readsWhileClosed).toBe(0);
});

it('does not reuse the previous result while reopening a review on the same revision', async () => {
  const { list } = testSession();
  await screen.findByRole('textbox', { name: 'Markdown source' });
  fireEvent.click(button('Review'));
  await screen.findByText('No suggestions in this view.');
  fireEvent.click(button('Close review'));
  const release = holdPage(list);
  fireEvent.click(button('Review'));
  const loading = !!screen.queryByText('Loading suggestions…');
  await release();
  expect(loading).toBe(true);
  await screen.findByText('No suggestions in this view.');
  expect(list).toHaveBeenCalledTimes(2);
});

it('loads a different filter immediately and discards the old trailing refresh', async () => {
  const { signal, list } = testSession();
  await screen.findByRole('textbox', { name: 'Markdown source' });
  const release = holdPage(list, true);
  const releaseSecond = holdPage(list);
  fireEvent.click(button('Review'));
  signal('suggestions');
  signal('suggestions');
  fireEvent.click(button('Detached'));
  await screen.findByText('No suggestions in this view.');
  expect(list.mock.lastCall?.[0].status).toBe('detached');
  await release();
  await releaseSecond();
  expect(list).toHaveBeenCalledTimes(3);
  expect(screen.queryByText('Could not load suggestions.')).toBeNull();
});

it.each(['close', 'denied', 'unmount'])('drops a queued refresh after %s', async (action) => {
  const { signal, list } = testSession();
  await screen.findByRole('textbox', { name: 'Markdown source' });
  const release = holdPage(list);
  const releaseSecond = holdPage(list);
  fireEvent.click(button('Review'));
  signal('suggestions');
  signal('suggestions');
  if (action === 'close') fireEvent.click(button('Close review'));
  else if (action === 'denied') signal('denied');
  else cleanup();
  await release();
  await releaseSecond();
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('No suggestions in this view.')).toBeNull();
});

it('keeps an insertion separate, preserves the draft on close, and reuses its exact ID after a lost response', async () => {
  const { write, save } = testSession();
  write.mockRejectedValueOnce(new Error('lost'));
  const input = await begin(3, 3);
  fireEvent.change(input, { target: { value: 'first ' } });
  fireEvent.click(button('Close review'));
  fireEvent.click(button('Review'));
  await waitFor(() =>
    expect((screen.getByRole('textbox', { name: 'Proposed text' }) as HTMLTextAreaElement).value).toBe('first ')
  );
  fireEvent.click(button('Propose change'));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await screen.findByText('Suggestion submitted.');
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[0]![0]).toEqual({
    docId,
    action: 'propose',
    operationId: expect.any(String),
    from: 4,
    to: 4,
    baseHash: hash,
    baseRevision: 0,
    quote: '',
    patch: 'first ',
  });
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(save).not.toHaveBeenCalled();
});

it('never posts a stale draft or accepts a detached proposal after an overlapping edit', async () => {
  const { signal, list, read, save, write } = testSession();
  const input = await begin(3, 7);
  fireEvent.change(input, { target: { value: 'question' } });
  const headHash = digest('😀\r\npage');
  list.mockImplementation(async ({ status }) => ({
    ...page,
    headRevision: 1,
    headHash,
    suggestions:
      status === 'detached'
        ? [
            {
              id: 42,
              status: 'detached',
              author: 'E',
              createdAt: 12,
              from: null,
              to: null,
              anchorRevision: 0,
              quote: 'part',
              patch: 'old',
              reviewer: null,
              reviewedAt: null,
              acceptedRevision: null,
            },
          ]
        : [],
  }));
  read.mockResolvedValueOnce({
    docId,
    changes: [{ revision: 1, hash: headHash, operationId: null, from: 4, to: 8, patch: 'page' }],
    more: false,
  });
  signal('changed');
  await screen.findByText(/document or proposal changed/i);
  expect((button('Propose change') as HTMLButtonElement).disabled).toBe(true);
  expect((input as HTMLTextAreaElement).value).toBe('question');
  fireEvent.click(button('Detached'));
  await screen.findByText('Original passage changed or removed');
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  expect((button('Reject') as HTMLButtonElement).disabled).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('tracks the selected occurrence across emoji and repeated handles and drops overwritten mentions', () => {
  const value = { body: '@lin @lin.', mentions: [{ userId: 'lin', from: 5, to: 9 }] };
  expect(shiftMentions(value, '😀 @lin @lin.', 3)).toEqual([{ userId: 'lin', from: 8, to: 12 }]);
  expect(shiftMentions(value, '@lin.', 0, { from: 0, to: 5 })).toEqual([{ userId: 'lin', from: 0, to: 4 }]);
  expect(shiftMentions(value, value.body, 9, { from: 5, to: 9 })).toEqual([]);
  expect(shiftMentions(value, '@lin @lin.dev', 13)).toEqual([]);
  expect(shiftMentions(value, '@lin a@lin.', 6)).toEqual([]);
  expect(validMentions('a@lin', [{ userId: 'lin', from: 1, to: 5 }])).toBe(false);
  expect(validMentions('😀 @lin!', [{ userId: 'lin', from: 3, to: 7 }])).toBe(true);
});

it('ignores out-of-order directory responses and addresses only the explicitly chosen account', async () => {
  let finish!: (p: typeof page & { targets: { userId: string }[] }) => void;
  const slow = new Promise<typeof page & { targets: { userId: string }[] }>((resolve) => {
    finish = resolve;
  });
  const targets = vi
    .fn<NonNullable<ResearchEditTransport['listLiveMentionTargets']>>()
    .mockImplementationOnce(() => slow)
    .mockResolvedValue({ ...page, targets: [{ userId: 'lea' }, { userId: 'leo' }] });
  const session = new ResearchCollaboration({
    docId,
    transport: {
      getEditableDocument: async () => ({ docId, content, revision: 0, hash }),
      saveLiveEdit: vi.fn(),
      readLiveEdits: vi.fn(),
      listLiveNotifications: vi.fn(),
      markLiveNotificationRead: vi.fn(),
      listLiveMentionTargets: targets,
      getLiveDiscussion: vi.fn(),
      listLiveDiscussions: vi.fn(),
      writeLiveDiscussion: vi.fn(),
    },
  });
  await session.synchronize();
  let value: CommentText = { body: '' };
  const ui = () => (
    <TestWrapper>
      <MentionInput
        value={value}
        label="Reply"
        api={session.notifications}
        revisionId={session.getSnapshot().revisionId}
        labels={mentionLabels}
        readOnly={false}
        post={vi.fn()}
        onChange={(next) => {
          value = next;
          view.rerender(ui());
        }}
      />
    </TestWrapper>
  );
  const view = render(ui());
  const input = screen.getByRole('textbox', { name: 'Reply' });
  fireEvent.change(input, { target: { value: '@l' } });
  fireEvent.change(input, { target: { value: '@le' } });
  await screen.findByRole('option', { name: '@lea' });
  await act(async () => {
    finish({ ...page, targets: [{ userId: 'lin' }] });
    await slow;
  });
  expect(screen.queryByRole('option', { name: '@lin' })).toBeNull();
  expect(value.mentions).toBeUndefined();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(value).toEqual({ body: '@leo ', mentions: [{ userId: 'leo', from: 0, to: 4 }] });
});
