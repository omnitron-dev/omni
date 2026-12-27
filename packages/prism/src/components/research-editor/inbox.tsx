'use client';

import { useId, useState } from 'react';
import { Badge, Box, Button, IconButton, Popover, Stack, Typography } from '@mui/material';
import { CloseIcon } from '../../icons/controls.js';
import type { ResearchNotification, ResearchNotifications } from './notifications.js';
import { useReviewPage } from './use-review-page.js';

export const inboxLabels = {
  notifications: 'Notifications',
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
};
export type DiscussionLink = Pick<ResearchNotification, 'threadId' | 'version'>;
type Query = { unreadOnly: boolean; pages: number[] };
const unread: Query = { unreadOnly: true, pages: [] };
const load = (api: ResearchNotifications, query: Query) =>
  api.list({ unreadOnly: query.unreadOnly, beforeId: query.pages.at(-1) });
export function Inbox({
  api,
  labels: l,
  go,
}: {
  api: ResearchNotifications;
  labels: typeof inboxLabels & { retryDiscussion: string };
  go: (link: DiscussionLink) => void;
}) {
  const [anchor, open] = useState<HTMLElement | null>(null);
  const [query, navigate] = useState<Query>(unread);
  const [error, setError] = useState(false);
  const [marking, setMarking] = useState<number>();
  const id = useId();
  const first = useReviewPage(api, unread, 'inbox', load);
  const primary = query.unreadOnly && !query.pages.length;
  const next = useReviewPage(api, query, anchor && !primary ? 'page' : undefined, load);
  const { page, failed, loading } = primary ? first : next;
  const count = first.page?.notifications.length ?? 0;
  const badge = count ? String(count) + (first.page?.more ? '+' : '') : '';
  function close() {
    open(null);
    navigate(unread);
    setError(false);
  }
  async function read(item: ResearchNotification, follow: boolean) {
    setMarking(item.id);
    setError(false);
    try {
      if (!item.read && !(await api.markRead(item.id)).success) throw new Error();
      if (follow) {
        close();
        go({ threadId: item.threadId, version: item.version });
      }
    } catch {
      setError(true);
    } finally {
      setMarking(undefined);
    }
  }
  return (
    <>
      <Badge
        color="primary"
        badgeContent={badge || undefined}
        invisible={!count}
        sx={{ '& .MuiBadge-badge': { pointerEvents: 'none' } }}
      >
        <Button
          size="small"
          aria-label={l.notifications}
          aria-describedby={id + '-unread'}
          aria-haspopup="dialog"
          aria-expanded={!!anchor}
          aria-controls={anchor ? id : undefined}
          onClick={(e) => {
            navigate(count ? unread : { unreadOnly: false, pages: [] });
            open(e.currentTarget);
          }}
        >
          {l.notifications}
        </Button>
        <Box
          component="span"
          id={id + '-unread'}
          role="status"
          sx={{ position: 'absolute', width: 1, height: 1, clipPath: 'inset(50%)', overflow: 'hidden' }}
        >
          {badge ? l.newNotifications(badge) : ''}
        </Box>
      </Badge>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <Stack
          id={id}
          role="dialog"
          aria-label={l.notifications}
          spacing={1}
          sx={{
            p: 2,
            width: 'min(22rem, 88vw)',
            boxSizing: 'border-box',
            maxHeight: '70dvh',
            overflowY: 'auto',
            overflowWrap: 'anywhere',
            '& .MuiButton-root': { textTransform: 'none' },
          }}
        >
          <Stack direction="row" useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="subtitle1" component="h3" sx={{ flexGrow: 1 }}>
              {l.notifications}
            </Typography>
            <IconButton aria-label={l.closeInbox} onClick={close}>
              <CloseIcon />
            </IconButton>
          </Stack>
          <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap' }}>
            {[true, false].map((flag) => (
              <Button
                key={String(flag)}
                size="small"
                aria-pressed={query.unreadOnly === flag}
                variant={query.unreadOnly === flag ? 'outlined' : 'text'}
                onClick={() => navigate({ unreadOnly: flag, pages: [] })}
              >
                {flag ? l.unreadNotifications : l.allNotifications}
              </Button>
            ))}
          </Stack>
          {error && (
            <Typography role="alert" variant="body2">
              {l.readError}
            </Typography>
          )}
          {failed && (
            <div role="alert">
              {l.inboxError}
              <Button onClick={() => api.invalidate()}>{l.retryDiscussion}</Button>
            </div>
          )}
          {!failed && !page?.notifications.length && (
            <Typography variant="body2" color="text.secondary">
              {loading ? l.loadingInbox : l.emptyInbox}
            </Typography>
          )}
          {page?.notifications.map((item) => (
            <Box key={item.id} component="article" sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
              <Typography variant="subtitle2" sx={{ fontWeight: item.read ? 400 : 650 }}>
                {(item.kind === 'mention' ? l.mentionedYou : l.discussionReply)(item.author)}
              </Typography>
              <Typography
                variant="caption"
                component="time"
                dateTime={new Date(item.createdAt).toISOString()}
                color="text.secondary"
              >
                {new Date(item.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
              </Typography>
              <Typography
                dir="auto"
                variant="body2"
                sx={{
                  whiteSpace: 'pre-wrap',
                  display: '-webkit-box',
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {item.body}
              </Typography>
              <Button size="small" disabled={marking !== undefined} onClick={() => void read(item, true)}>
                {l.openDiscussion}
              </Button>
              {!item.read && (
                <Button size="small" disabled={marking !== undefined} onClick={() => void read(item, false)}>
                  {l.markRead}
                </Button>
              )}
            </Box>
          ))}
          {!!query.pages.length && (
            <Button disabled={loading} onClick={() => navigate({ ...query, pages: query.pages.slice(0, -1) })}>
              {l.newerNotifications}
            </Button>
          )}
          {page?.more && (
            <Button
              disabled={loading}
              onClick={() => navigate({ ...query, pages: [...query.pages, page.notifications.at(-1)!.id] })}
            >
              {l.olderNotifications}
            </Button>
          )}
        </Stack>
      </Popover>
    </>
  );
}
