import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ResearchCollaboration, type ResearchEditTransport } from './collaboration.js';
import { type ResearchNotification, type ResearchNotificationTransport, validMentions } from './notifications.js';
import type { ResearchSuggestion, ResearchSuggestionTransport } from './suggestions.js';

const digest = (source: string) => createHash('sha256').update(source).digest('hex');
const docId = 'chapter.md',
  content = '😀 A\r\nA',
  hash = digest(content);
const page = { docId, headHash: hash, headRevision: 0, more: false };
const item: ResearchSuggestion = {
  id: 3,
  author: 'Lin',
  createdAt: 1,
  status: 'open',
  quote: 'A',
  patch: 'B',
  from: 6,
  to: 7,
  anchorRevision: 0,
  reviewer: null,
  reviewedAt: null,
  acceptedRevision: null,
};
const notice: ResearchNotification = {
  id: 4,
  threadId: 2,
  version: 1,
  kind: 'mention',
  author: 'Lin',
  body: '@Ada review',
  read: false,
  createdAt: 1,
};
const accept = { action: 'accept', id: 3, operationId: 'accept-3', baseRevision: 0, baseHash: hash } as const;
const accepted = { success: true, id: 3, status: 'accepted', revision: 1, hash: digest('😀 A\r\nB') } as const;
const committed = {
  docId,
  more: false,
  changes: [{ from: 6, to: 7, patch: 'B', operationId: accept.operationId, revision: 1, hash: accepted.hash }],
};
const denied = () => Object.assign(new Error('access ended'), { status: 403 });

async function setup() {
  const read = vi.fn<ResearchEditTransport['readLiveEdits']>(async () => ({ docId, more: false, changes: [] }));
  const list = vi.fn<ResearchSuggestionTransport['listLiveSuggestions']>(async () => ({
    ...page,
    suggestions: [item],
  }));
  const write = vi.fn<ResearchSuggestionTransport['writeLiveSuggestion']>();
  const targets = vi.fn<ResearchNotificationTransport['listLiveMentionTargets']>(async () => ({
    ...page,
    targets: [{ userId: 'Ada' }],
  }));
  const inbox = vi.fn<ResearchNotificationTransport['listLiveNotifications']>(async () => ({
    ...page,
    notifications: [notice],
  }));
  const mark = vi.fn<ResearchNotificationTransport['markLiveNotificationRead']>(async () => ({ success: true }));
  const onCommit = vi.fn();
  const session = new ResearchCollaboration({
    docId,
    onCommit,
    transport: {
      getEditableDocument: async () => ({ docId, revision: 0, hash, content }),
      readLiveEdits: read,
      saveLiveEdit: vi.fn(),
      listLiveDiscussions: vi.fn(),
      getLiveDiscussion: vi.fn(),
      writeLiveDiscussion: vi.fn(),
      listLiveSuggestions: list,
      writeLiveSuggestion: write,
      listLiveMentionTargets: targets,
      listLiveNotifications: inbox,
      markLiveNotificationRead: mark,
    },
  });
  await session.synchronize();
  return {
    session,
    suggestions: session.suggestions!,
    notifications: session.notifications!,
    read,
    list,
    write,
    targets,
    inbox,
    mark,
    onCommit,
  };
}

it('anchors insertions and the exact repeated quote without splitting a surrogate or CRLF', async () => {
  const { suggestions, write } = await setup();
  expect(suggestions.anchor(1, 3)).toBeUndefined();
  expect(suggestions.anchor(3, 5)).toBeUndefined();
  expect(suggestions.anchor(6, 6)).toMatchObject({ quote: '', from: 6, to: 6 });
  const anchor = suggestions.anchor(6, 7)!;
  expect(anchor).toEqual({ from: 6, to: 7, quote: 'A', baseHash: hash, baseRevision: 0 });
  const proposal = { ...anchor, action: 'propose', operationId: 'proposal-1', patch: 'B' } as const;
  for (const invalid of [
    { quote: 'Z' },
    { patch: 'A' },
    { patch: '\uD800' },
    { patch: '\0' },
    { from: 5, to: 5, quote: '' },
  ])
    await expect(suggestions.write({ ...proposal, ...invalid })).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  write.mockResolvedValue({ success: true, id: 3, status: 'open', revision: 0, hash });
  await suggestions.write(proposal);
  expect(write).toHaveBeenCalledWith({ ...proposal, docId });
});

it('rejects mismatched pages and stale ranges while the immutable inbox remains available with edits pending', async () => {
  const { session, suggestions, notifications, list } = await setup();
  await expect(suggestions.list({ status: 'open' })).resolves.toMatchObject({ suggestions: [item] });
  for (const forged of [
    { docId: 'other' },
    { headHash: accepted.hash },
    { suggestions: [item, item] },
    { suggestions: [{ ...item, quote: 'Z' }] },
    { suggestions: [{ ...item, acceptedRevision: 1 }] },
  ]) {
    list.mockResolvedValueOnce({ ...page, suggestions: [item], ...forged });
    await expect(suggestions.list()).rejects.toThrow();
  }
  const late = [suggestions.list(), notifications.targets('Ad')];
  expect(session.edit({ from: 0, to: 0, patch: 'Z' }, content)).toBe(true);
  await Promise.all(late.map((result) => expect(result).rejects.toThrow()));
  expect(suggestions.anchor(6, 7)).toBeUndefined();
  await expect(notifications.list()).resolves.toMatchObject({ notifications: [notice] });
});

it('reconciles a lost decision receipt from the revision log and never splices a replay twice', async () => {
  const { session, suggestions, read, write, onCommit } = await setup();
  write.mockRejectedValueOnce(new Error('lost ack')).mockResolvedValue(accepted);
  await expect(suggestions.write(accept)).rejects.toThrow('lost ack');
  expect(session.getSnapshot().source).toBe(content);
  read.mockResolvedValueOnce(committed);
  await expect(suggestions.write(accept)).resolves.toEqual(accepted);
  await expect(suggestions.write(accept)).resolves.toEqual(accepted);
  expect(write.mock.calls).toEqual(Array(3).fill([{ ...accept, docId }]));
  expect(session.getSnapshot()).toMatchObject({ source: '😀 A\r\nB', revision: 1, hash: accepted.hash });
  expect(onCommit).toHaveBeenCalledTimes(1);
});

it('allows a replayed receipt to precede a newer edit without rolling back another author', async () => {
  const { session, suggestions, write, read } = await setup();
  const source = '😀 A\r\nB!';
  const next = { from: 7, to: 7, patch: '!', operationId: null, revision: 2, hash: digest(source) };
  read.mockResolvedValueOnce({ ...committed, changes: [...committed.changes, next] });
  write.mockResolvedValue(accepted);
  await expect(suggestions.write(accept)).resolves.toEqual(accepted);
  await expect(suggestions.write(accept)).resolves.toEqual(accepted);
  expect(session.getSnapshot()).toMatchObject({ source, revision: 2, hash: next.hash });
});

it('refuses receipts for a different decision or a revision inconsistent with the original command', async () => {
  const { session, suggestions, write } = await setup();
  for (const invalid of [{ id: 9 }, { status: 'rejected' as const }, { revision: 0, hash }, { revision: 2 }]) {
    write.mockResolvedValueOnce({ ...accepted, ...invalid });
    await expect(suggestions.write(accept)).rejects.toThrow();
  }
  write.mockResolvedValueOnce({ ...accepted, status: 'rejected', revision: 0 });
  await expect(suggestions.write({ ...accept, action: 'reject' })).rejects.toThrow();
  expect(session.getSnapshot().source).toBe(content);
});

it('rejects a receipt contradicting the authorized edit at the same revision and retains the verified text', async () => {
  const { session, suggestions, write, read } = await setup();
  write.mockResolvedValueOnce({ ...accepted, hash: digest('wrong source') });
  read.mockResolvedValueOnce(committed);
  await expect(suggestions.write(accept)).rejects.toThrow();
  expect(session.getSnapshot()).toMatchObject({ source: '😀 A\r\nB', revision: 1, hash: accepted.hash });
});

it('does not confirm acceptance if access ends while catching up to the receipt', async () => {
  const { session, suggestions, write, read } = await setup();
  write.mockResolvedValue(accepted);
  read.mockRejectedValueOnce(denied());
  await expect(suggestions.write(accept)).rejects.toThrow();
  expect(session.getSnapshot().status).toBe('denied');
  expect(session.getSnapshot().source).toBeUndefined();
});

it('binds mentions to whole literal tokens and refuses ambiguous directory entries', async () => {
  const ada = { userId: 'Ada', from: 3, to: 7 };
  expect(validMentions('😀 @Ada.', [ada])).toBe(true);
  expect(validMentions('😀 @Ada.', [ada, ada])).toBe(false);
  expect(validMentions('😀 @Ada.net', [ada])).toBe(false);
  expect(validMentions('foo@Ada', [ada])).toBe(false);
  expect(validMentions('😀 @Ian', [ada])).toBe(false);
  const { notifications, targets } = await setup();
  for (const names of [['Ada', 'Ada'], ['@Ada'], ['A\u202eda']]) {
    targets.mockResolvedValueOnce({ ...page, targets: names.map((userId) => ({ userId })) });
    await expect(notifications.targets()).rejects.toThrow();
  }
  await expect(notifications.targets('Ad', 1)).resolves.toMatchObject({ targets: [{ userId: 'Ada' }] });
  expect(targets).toHaveBeenLastCalledWith({ docId, query: 'Ad', limit: 1 });
});

it('checks inbox scope, order and filters, and marks only a valid notification ID', async () => {
  const { notifications, inbox, mark } = await setup();
  for (const forged of [
    { docId: 'other' },
    { headHash: digest('different version') },
    { notifications: [{ ...notice, kind: 'reply' as const }] },
    { notifications: [notice, notice] },
    { notifications: [{ ...notice, read: true }] },
    { notifications: [{ ...notice, version: 0 }] },
  ]) {
    inbox.mockResolvedValueOnce({ ...page, notifications: [notice], ...forged });
    await expect(notifications.list({ unreadOnly: true })).rejects.toThrow();
  }
  await expect(notifications.list({ beforeId: 4 })).rejects.toThrow();
  await expect(notifications.markRead(0)).rejects.toThrow();
  expect(mark).not.toHaveBeenCalled();
  const refresh = vi.fn();
  const unsubscribe = notifications.subscribe(refresh);
  await notifications.markRead(4);
  unsubscribe();
  await notifications.markRead(4);
  expect(mark.mock.calls).toEqual([[{ docId, id: 4 }], [{ docId, id: 4 }]]);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('discards review reads and receipts in flight after revocation and propagates a remote denial to the session', async () => {
  const { session, notifications, suggestions, write } = await setup();
  write.mockResolvedValue(accepted);
  const late = [notifications.list(), notifications.markRead(4), suggestions.write(accept)];
  session.revoke();
  await Promise.all(late.map((result) => expect(result).rejects.toThrow()));
  const next = await setup();
  next.inbox.mockRejectedValueOnce(denied());
  await expect(next.notifications.list()).rejects.toThrow('access ended');
  expect(next.session.getSnapshot().status).toBe('denied');
});
