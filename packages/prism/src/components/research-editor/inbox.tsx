'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { NotificationCenter } from '../alert/notification-center.js';
import { type ResearchNotification, type ResearchNotifications } from './notifications.js';
import {
  ResearchInbox,
  linkFor,
  type ResearchInboxItem,
  type ResearchNotificationLink,
  type ResearchInboxPage,
} from './research-inbox.js';
import { useReviewPage } from './use-review-page.js';

export const inboxLabels = {
  notifications: 'Notifications',
  reminderTitle: (label: string) => 'Review reminder · ' + label,
  pastReminder: 'Past review reminder',
  escalationTitle: (label: string) => 'Overdue review · ' + label,
  pastEscalation: 'Past review escalation',
  votesNeeded: (count: number) => (count === 1 ? '1 approval needed' : count + ' approvals needed'),
  delegatedNotice: (author: string) => author + ' delegated a review',
  inboxDue: (value: string) => 'Due ' + value,
  closeInbox: 'Close notifications',
  newNotifications: (count: string) => (count === '1' ? '1 unread notification' : count + ' unread notifications'),
  allNotifications: 'All',
  unreadNotifications: 'Unread',
  emptyInbox: 'No notifications here.',
  markRead: 'Mark as read',
  openDiscussion: 'Open discussion',
  mentionedYou: (name: string) => name + ' mentioned you',
  discussionReply: (name: string) => name + ' replied',
  olderNotifications: 'Older notifications',
  newerNotifications: 'Newer notifications',
  loadingInbox: 'Loading notifications…',
  readError: 'Could not mark the message as read.',
  inboxError: 'Could not load notifications.',

  markAllNotifications: 'Mark all as read',
  inboxOffline: 'Notifications are disconnected.',
  openDecision: 'View approval history',
  submittedNotice: (author: string) => author + ' requested a review',
  withdrawNotice: (author: string) => author + ' withdrew the submission',
  approvedNotice: (author: string) => author + ' approved a revision',
  reassignedNotice: (author: string) => author + ' changed the reviewer',
  yourReview: (stage: string) => 'Your review · ' + stage,
  changesNotice: (author: string) => author + ' requested changes',
  publishedNotice: (author: string) => author + ' published a revision',
  inboxRevision: (revision: number) => 'Revision ' + revision,
};
type Labels = typeof inboxLabels & { retryDiscussion: string };
export type DiscussionLink = Pick<ResearchNotification, 'threadId' | 'version'>;
type Query = { unreadOnly: boolean; pages: string[] };
const unread: Query = { unreadOnly: true, pages: [] };
type Feed = Pick<ResearchInbox, 'subscribe' | 'getVersion' | 'list' | 'markRead' | 'retry' | 'status'> &
  Partial<Pick<ResearchInbox, 'markAllRead'>>;
const load = (api: Feed, query: Query) => api.list(query.unreadOnly, query.pages.at(-1));

/** A host can mount one center in the application shell and route only
 * the document identifier and destination, without transferring message text. */
export interface ResearchNotificationCenterProps {
  inbox: ResearchInbox;
  onOpen: (link: ResearchNotificationLink) => void;
  labels?: Partial<Labels>;
  canOpen?: (link: ResearchNotificationLink) => boolean;
}
export function ResearchNotificationCenter({ inbox, onOpen, canOpen, labels }: ResearchNotificationCenterProps) {
  useSyncExternalStore(inbox.subscribe, inbox.getVersion, inbox.getVersion);
  useEffect(() => inbox.connect(), [inbox]);
  if (inbox.status === 'denied') return null;
  return (
    <Center
      key={inbox.status}
      api={inbox}
      labels={{ ...inboxLabels, retryDiscussion: 'Retry', ...labels }}
      go={onOpen}
      canOpen={canOpen}
    />
  );
}

/** The document-only transport uses the same presentation, without cross-document actions. */
export function Inbox({
  api,
  labels,
  go,
}: {
  api: ResearchNotifications;
  labels: Labels;
  go: (link: DiscussionLink) => void;
}) {
  const feed = useMemo<Feed>(
    () => ({
      status: 'ready',
      getVersion: api.getVersion,
      subscribe: api.subscribe,
      retry: () => api.invalidate(),
      async markRead(id) {
        checkRead((await api.markRead(Number(id))).success);
      },
      async list(unreadOnly, before): Promise<ResearchInboxPage> {
        const page = await api.list({ unreadOnly, beforeId: before ? Number(before) : undefined });
        return {
          items: page.notifications.map((item) => ({ ...item, id: String(item.id), docId: page.docId })),
          next: page.more ? String(page.notifications.at(-1)!.id) : undefined,
        };
      },
    }),
    [api]
  );
  return (
    <Center
      api={feed}
      labels={labels}
      go={(link) => {
        if (link.kind !== 'workflow') go(link);
      }}
    />
  );
}
function checkRead(ok: boolean) {
  if (!ok) throw Error('No receipt for notification');
}
function Center({
  api,
  labels: l,
  go,
  canOpen,
}: {
  api: Feed;
  labels: Labels;
  go: (link: ResearchNotificationLink) => void;
  canOpen?: (link: ResearchNotificationLink) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, navigate] = useState<Query>(unread);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const online = api.status === 'ready';
  const first = useReviewPage(api, unread, online ? 'unread' : undefined, load);
  const primary = query.unreadOnly && !query.pages.length;
  const next = useReviewPage(api, query, online && open && !primary ? 'page' : undefined, load);
  const { page, failed, loading } = primary ? first : next;
  const count = first.page?.items.length ?? 0;
  const rows = page?.items ?? [];
  const title = (item: ResearchInboxItem) => {
    if (item.kind === 'workflow' && item.escalation)
      return item.stageLabel ? l.escalationTitle(item.stageLabel) : l.pastEscalation;
    if (item.kind === 'workflow' && item.reminder)
      return item.stageLabel ? l.reminderTitle(item.stageLabel) : l.pastReminder;
    if (item.kind === 'workflow' && item.stageLabel) return l.yourReview(item.stageLabel);
    if (item.kind === 'workflow')
      return {
        submit: l.submittedNotice,
        reassign: l.reassignedNotice,
        delegate: l.delegatedNotice,
        withdraw: l.withdrawNotice,
        approve: l.approvedNotice,
        requestChanges: l.changesNotice,
        publish: l.publishedNotice,
      }[item.action](item.author);
    return (item.kind === 'mention' ? l.mentionedYou : l.discussionReply)(item.author);
  };
  function toggle(value: boolean) {
    setOpen(value);
    setError(false);
    navigate(value && !count ? { unreadOnly: false, pages: [] } : unread);
  }
  async function read(id?: string, follow = false) {
    if (busy || loading || !online) return;
    const item = rows.find((entry) => entry.id === id);
    if (id !== undefined && !item) return;
    setBusy(true);
    setError(false);
    try {
      if (item) {
        const link = linkFor(item);
        if (follow && canOpen && !canOpen(link)) return;
        if (!item.read) await api.markRead(item.id);
        if (follow && mounted.current && api.status === 'ready') {
          toggle(false);
          go(link);
        }
      } else if (api.markAllRead && page?.boundary) {
        await api.markAllRead(page.boundary);
        if (mounted.current) navigate(unread);
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const offline = api.status === 'disconnected';
  return (
    <NotificationCenter
      open={open}
      onOpenChange={toggle}
      unreadCount={count}
      moreUnread={!!first.page?.next}
      unreadOnly={query.unreadOnly}
      onUnreadOnlyChange={(flag) => navigate({ unreadOnly: flag, pages: [] })}
      labels={{
        title: l.notifications,
        close: l.closeInbox,
        all: l.allNotifications,
        unread: l.unreadNotifications,
        markRead: l.markRead,
        markAllRead: l.markAllNotifications,
        openItem: l.openDiscussion,
        loading: l.loadingInbox,
        empty: l.emptyInbox,
        emptyUnread: l.emptyInbox,
        retry: l.retryDiscussion,
        next: l.olderNotifications,
        previous: l.newerNotifications,
        unreadCount: (n, more) => l.newNotifications(String(n) + (more ? '+' : '')),
      }}
      items={rows.map((item) => ({
        id: item.id,
        title: title(item),
        detail: item.kind === 'workflow' ? item.docId + ' · ' + l.inboxRevision(item.revision) : item.docId,
        body:
          item.kind === 'workflow'
            ? item.dueAt === undefined
              ? undefined
              : (item.pendingVotes ? l.votesNeeded(item.pendingVotes) + ' · ' : '') +
                l.inboxDue(new Date(item.dueAt).toLocaleString())
            : item.body,
        read: item.read,
        createdAt: item.createdAt,
        openable: canOpen?.(linkFor(item)),
        openLabel: item.kind === 'workflow' ? l.openDecision : l.openDiscussion,
      }))}
      onOpenItem={(id) => void read(id, true)}
      onMarkRead={(id) => void read(id)}
      onMarkAllRead={api.markAllRead && page?.boundary ? () => void read() : undefined}
      loading={!offline && loading}
      busy={busy}
      error={offline ? l.inboxOffline : error ? l.readError : failed || first.failed ? l.inboxError : undefined}
      onRetry={() => {
        setError(false);
        api.retry();
      }}
      onNext={page?.next ? () => navigate({ ...query, pages: [...query.pages, page.next!] }) : undefined}
      onPrevious={query.pages.length ? () => navigate({ ...query, pages: query.pages.slice(0, -1) }) : undefined}
    />
  );
}
