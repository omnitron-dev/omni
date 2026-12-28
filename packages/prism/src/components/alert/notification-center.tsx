'use client';

import { useId, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useOverlayFocusReturn } from '../../core/hooks/use-overlay-focus-return.js';
import { CheckIcon, CloseIcon } from '../../icons/controls.js';
import { EmptyIcon } from '../../icons/empty.js';
import { Alert } from './alert.js';

export interface NotificationCenterItem {
  id: string;
  title: string;
  detail?: string;
  body?: string;
  read: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Set to false for a readable notification with no accessible destination. */
  openable?: boolean;
  openLabel?: string;
  /** A trusted application route. Plain activation uses onOpenItem, modified clicks use this link. */
  href?: string;
}

export interface NotificationCenterLabels {
  title: string;
  close: string;
  all: string;
  unread: string;
  markAllRead: string;
  markRead: string;
  openItem: string;
  loading: string;
  empty: string;
  emptyUnread: string;
  retry: string;
  next: string;
  previous: string;
  unreadCount: (count: number, more: boolean) => string;
  time: (timestamp: number) => string;
}

export interface NotificationCenterProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unreadCount: number;
  moreUnread?: boolean;
  unreadOnly: boolean;
  onUnreadOnlyChange: (value: boolean) => void;
  /** The authorized, filtered page. Opening the dialog never marks anything read. */
  items: readonly NotificationCenterItem[];
  onOpenItem: (id: string) => void;
  onMarkRead: (id: string) => void;
  onMarkAllRead?: () => void;
  loading?: boolean;
  busy?: boolean;
  error?: string;
  onRetry?: () => void;
  onNext?: () => void;
  onPrevious?: () => void;
  labels?: Partial<NotificationCenterLabels>;
  extraFilters?: ReactNode;
  footer?: ReactNode;
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const defaults: NotificationCenterLabels = {
  title: 'Notifications',
  close: 'Close notifications',
  all: 'All',
  unread: 'Unread',
  markAllRead: 'Mark all read',
  markRead: 'Mark read',
  openItem: 'Open',
  loading: 'Loading notifications…',
  empty: 'No notifications.',
  emptyUnread: 'No unread notifications.',
  retry: 'Retry',
  next: 'Older',
  previous: 'Newer',
  unreadCount: (value, more) => value.toLocaleString() + (more ? '+' : '') + ' unread',
  time: (timestamp) => dateTime.format(timestamp),
};
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 } as const;
const focus = {
  '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
} as const;

/** Controlled inbox. The host owns access, navigation, paging and read receipts. */
export function NotificationCenter({
  open,
  onOpenChange,
  unreadCount,
  moreUnread = false,
  unreadOnly,
  onUnreadOnlyChange,
  items,
  onOpenItem,
  onMarkRead,
  onMarkAllRead,
  loading,
  busy,
  error,
  onRetry,
  onNext,
  onPrevious,
  labels,
  extraFilters,
  footer,
}: NotificationCenterProps) {
  const words = { ...defaults, ...labels };
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLButtonElement>(null);
  const restore = useOverlayFocusReturn(open, { returnFocusRef: opener, waitForExit: true });
  const count = words.unreadCount(unreadCount, moreUnread);
  const blocked = !!(busy || loading);
  return (
    <>
      <Tooltip title={open ? '' : words.title}>
        <IconButton
          ref={opener}
          aria-label={words.title}
          aria-describedby={id + '-count'}
          aria-haspopup="dialog"
          aria-controls={open ? id : undefined}
          aria-expanded={open}
          onClick={() => onOpenChange(true)}
          sx={{ ...focus, p: 0.75, color: open ? 'primary.main' : 'text.secondary' }}
        >
          <Badge
            color={error ? 'warning' : 'primary'}
            aria-hidden
            badgeContent={
              error && !unreadCount ? '!' : moreUnread && unreadCount <= 99 ? unreadCount + '+' : unreadCount
            }
          >
            <EmptyIcon />
          </Badge>
        </IconButton>
      </Tooltip>
      <Box
        id={id + '-count'}
        aria-live="polite"
        aria-atomic="true"
        sx={{ position: 'absolute', width: 1, height: 1, clipPath: 'inset(50%)', overflow: 'hidden' }}
      >
        {open ? '' : error ? count + '. ' + error : count}
      </Box>
      <Dialog
        open={open}
        onClose={() => onOpenChange(false)}
        fullWidth
        maxWidth="sm"
        disableRestoreFocus
        aria-labelledby={id + '-title'}
        slotProps={{
          transition: { onExited: restore },
          paper: {
            id,
            sx: {
              mx: { xs: 1, sm: 3 },
              my: 1,
              width: 'min(36rem, calc(100% - 16px))',
              maxHeight: 'min(calc(100% - 16px), calc(100dvh - 16px))',
              overflowWrap: 'anywhere',
              '& .MuiButton-root': { ...focus, minHeight: 40, maxWidth: '100%', whiteSpace: 'normal' },
            },
          },
        }}
      >
        <Box sx={{ ...row, flexWrap: 'nowrap', px: 2, py: 1 }}>
          <DialogTitle id={id + '-title'} sx={{ flex: 1, p: 0, typography: 'h6' }}>
            {words.title}
          </DialogTitle>
          <IconButton sx={focus} aria-label={words.close} onClick={() => onOpenChange(false)}>
            <CloseIcon />
          </IconButton>
        </Box>
        <DialogContent dividers sx={{ px: 2, py: 1.25, overscrollBehavior: 'contain' }}>
          <Box sx={row}>
            <Button
              size="small"
              aria-pressed={!unreadOnly}
              variant={unreadOnly ? 'text' : 'contained'}
              disabled={busy}
              onClick={() => onUnreadOnlyChange(false)}
            >
              {words.all}
            </Button>
            <Button
              ref={filter}
              size="small"
              aria-pressed={unreadOnly}
              variant={unreadOnly ? 'contained' : 'text'}
              disabled={busy}
              onClick={() => onUnreadOnlyChange(true)}
            >
              {words.unread}
            </Button>
            {onMarkAllRead && (
              <Button
                size="small"
                sx={{ marginInlineStart: 'auto' }}
                disabled={blocked || !items.some((item) => !item.read)}
                onClick={() => {
                  filter.current?.focus();
                  onMarkAllRead();
                }}
              >
                {words.markAllRead}
              </Button>
            )}
          </Box>
          {extraFilters}
          <Typography role="status" component="p" variant="body2" color="text.secondary" sx={{ my: 1 }}>
            {loading ? words.loading : count}
          </Typography>
          {error && (
            <Alert
              severity="warning"
              sx={{ mb: 1, flexWrap: 'wrap' }}
              action={
                onRetry && (
                  <Button size="small" color="inherit" disabled={blocked} onClick={onRetry}>
                    {words.retry}
                  </Button>
                )
              }
            >
              {error}
            </Alert>
          )}
          {!items.length && !loading && !error && (
            <Typography sx={{ my: 3, textAlign: 'center' }} variant="body2">
              {unreadOnly ? words.emptyUnread : words.empty}
            </Typography>
          )}
          <NotificationList
            items={items}
            blocked={blocked}
            words={words}
            onOpenItem={onOpenItem}
            onMarkRead={onMarkRead}
            filter={filter}
          />
          {(onNext || onPrevious) && (
            <Box sx={{ ...row, justifyContent: 'space-between' }}>
              <Button disabled={!onPrevious || blocked} onClick={onPrevious}>
                {words.previous}
              </Button>
              <Button disabled={!onNext || blocked} onClick={onNext}>
                {words.next}
              </Button>
            </Box>
          )}
          {footer}
        </DialogContent>
      </Dialog>
    </>
  );
}

// Kept below the modal so a closed inbox does not render rows or format
// timestamps on each incoming event.
function NotificationList({
  items,
  onOpenItem,
  onMarkRead,
  words,
  blocked,
  filter,
}: Pick<NotificationCenterProps, 'items' | 'onOpenItem' | 'onMarkRead'> & {
  words: NotificationCenterLabels;
  blocked: boolean;
  filter: RefObject<HTMLButtonElement | null>;
}) {
  const id = useId();
  const marks = useRef(new Map<string, HTMLButtonElement>());
  const mark = (itemId: string) => {
    if (blocked) return;
    // Marking an item read may remove the focused button. Keep the following action in reach.
    const unread = items.filter((item) => !item.read);
    const index = unread.findIndex((item) => item.id === itemId);
    const adjacent = unread[index + 1] ?? unread[index - 1];
    ((adjacent && marks.current.get(adjacent.id)) || filter.current)?.focus();
    onMarkRead(itemId);
  };
  const openItem = (event: MouseEvent, item: NotificationCenterItem) => {
    if (item.href && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0)) return;
    event.preventDefault();
    onOpenItem(item.id);
  };

  return (
    <Box component="ul" aria-label={words.title} aria-busy={blocked} sx={{ p: 0, m: 0, listStyle: 'none' }}>
      {items.map((item, index) => {
        const titleId = id + '-item-' + index;
        const time = new Date(item.createdAt);
        return (
          <Box
            component="li"
            key={item.id}
            sx={{
              display: 'flex',
              gap: 0.75,
              alignItems: 'flex-start',
              py: 1.25,
              borderTop: 1,
              borderColor: 'divider',
              minWidth: 0,
            }}
          >
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Box sx={{ ...row, columnGap: 1 }}>
                {!item.read && (
                  <Typography variant="caption" sx={{ color: 'primary.main', fontWeight: 700 }}>
                    {words.unread}
                  </Typography>
                )}
                {item.detail && (
                  <Typography variant="caption" color="text.secondary">
                    {item.detail}
                  </Typography>
                )}
                {Number.isFinite(time.getTime()) && (
                  <Typography component="time" variant="caption" dateTime={time.toISOString()} color="text.secondary">
                    {words.time(item.createdAt)}
                  </Typography>
                )}
              </Box>
              {item.openable === false || !item.href ? (
                <Typography id={titleId} variant="subtitle2" component="p" dir="auto">
                  {item.title}
                </Typography>
              ) : (
                <Button
                  id={titleId}
                  color="inherit"
                  href={item.href}
                  disabled={blocked}
                  aria-label={(item.openLabel ?? words.openItem) + ' ' + item.title}
                  onClick={(event) => openItem(event, item)}
                  sx={{
                    p: 0,
                    textAlign: 'start',
                    justifyContent: 'start',
                    typography: 'subtitle2',
                    textTransform: 'none',
                    fontWeight: item.read ? 500 : 700,
                    '&:hover': { textDecoration: 'underline' },
                  }}
                >
                  {item.title}
                </Button>
              )}
              {item.body && (
                <Typography
                  variant="body2"
                  dir="auto"
                  sx={{
                    whiteSpace: 'pre-wrap',
                    ...(item.openable !== false && {
                      display: '-webkit-box',
                      WebkitBoxOrient: 'vertical',
                      WebkitLineClamp: 3,
                      overflow: 'hidden',
                    }),
                  }}
                >
                  {item.body}
                </Typography>
              )}
              {!item.href && item.openable !== false && (
                <Button
                  size="small"
                  aria-describedby={titleId}
                  disabled={blocked}
                  onClick={(event) => openItem(event, item)}
                >
                  {item.openLabel ?? words.openItem}
                </Button>
              )}
            </Box>
            {!item.read && (
              <Tooltip title={words.markRead}>
                <IconButton
                  aria-label={words.markRead}
                  aria-describedby={titleId}
                  aria-disabled={blocked}
                  sx={focus}
                  ref={(node) => {
                    if (node) marks.current.set(item.id, node);
                    else marks.current.delete(item.id);
                  }}
                  onClick={() => mark(item.id)}
                >
                  <CheckIcon />
                </IconButton>
              </Tooltip>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
