'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import { ArrowLeftIcon, CheckIcon } from '../../icons/controls.js';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import { DiscussionContext } from './discussion-selection.js';
import { validComment } from './discussions.js';
import type {
  ResearchAnchor,
  ResearchDiscussionChange,
  ResearchDiscussionDetail,
  ResearchDiscussionPage,
  ResearchDiscussions,
  ResearchReply,
  ResearchThread,
} from './discussions.js';
import { ReviewPanel, DeliveryError } from './review-panel.js';
import { may } from './workflow.js';
import { available } from './review-channel.js';
import { useReviewPage } from './use-review-page.js';
import { MentionInput, MentionText, mentionLabels, type CommentText } from './mention-input.js';
import { suggestionLabels, useSuggestionPanel } from './suggestion-panel.js';
import type { DiscussionLink } from './inbox.js';

export const discussionLabels = {
  ...mentionLabels,
  ...suggestionLabels,
  comments: 'Comments',
  openThreads: 'Open',
  resolvedThreads: 'Resolved',
  commentBody: 'Comment on selection',
  replyBody: 'Reply to thread',
  startThread: 'Post comment',
  postReply: 'Post reply',
  selectQuote: 'Select a passage in the editor or source to start a discussion (up to 4,096 characters).',
  syncComments: 'Sync the document to view comments on this version.',
  quoteChanged: 'The document changed. Select and confirm the passage again before posting.',
  useSelection: 'Use selected passage',
  attachSelection: 'Reattach to selection',
  detachedQuote: 'Original passage changed or removed',
  revealQuote: 'Show passage',
  closeThread: 'Resolve thread',
  reopenThread: 'Reopen thread',
  allThreads: 'Back to comments',
  noThreads: 'No open comments',
  noResolved: 'No resolved discussions',
  olderThreads: 'Older comments',
  newerThreads: 'Newer comments',
  nextReplies: 'Next replies',
  previousReplies: 'Previous replies',
  replies: (n: number) => (n === 1 ? '1 reply' : n + ' replies'),
  changedThread: 'The discussion changed. Review the latest version before trying again.',
  loadDiscussionError: 'Could not load comments for this revision.',
  writeDiscussionError: 'Delivery is unconfirmed. Retry the same request to check it without posting twice.',
  retryDiscussion: 'Retry',
  dismissDiscussion: 'Stop retrying',
  invalidComment: 'Use complete characters without NUL, up to 4,000 UTF-16 units.',
  commentsLoading: 'Loading comments…',
  hideComments: 'Close comments',
  readDiscussion: 'Read discussion',
};

type Labels = typeof discussionLabels;
type Props = {
  children: ReactNode;
  session: ResearchCollaboration;
  state: ResearchCollaborationState;
  labels: Labels;
  open: boolean;
  suggesting: boolean;
  endReview: () => void;
  onUnsentSuggestion: (value: boolean) => void;
  notification?: DiscussionLink;
  setOpen: (open: boolean) => void;
  onUnsaved: (unsaved: boolean) => void;
  id: string;
  mode: 'source' | 'visual' | 'preview';
  setMode: (mode: 'source' | 'visual') => void;
};
const empty: readonly ResearchThread[] = [];
type Page = ResearchDiscussionPage | ResearchDiscussionDetail;
type Query = { id?: number; status: 'open' | 'resolved'; pages: number[]; replies: number[] };
function loadThreads(api: ResearchDiscussions, query: Query): Promise<Page | null> {
  return query.id === undefined
    ? api.list({ status: query.status, beforeId: query.pages.at(-1) })
    : api.get(query.id, query.replies.at(-1));
}

function Message({ item }: { item: ResearchReply }) {
  return (
    <Box>
      <Stack
        direction="row"
        useFlexGap
        sx={{ justifyContent: 'space-between', gap: 1, flexWrap: 'wrap', alignItems: 'baseline' }}
      >
        <Typography component="bdi" variant="subtitle2" sx={{ fontWeight: 600 }}>
          {item.author}
        </Typography>
        <Typography
          component="time"
          dateTime={new Date(item.createdAt).toISOString()}
          variant="caption"
          color="text.secondary"
        >
          {new Date(item.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
        </Typography>
      </Stack>
      <Typography variant="body2" dir="auto" sx={{ whiteSpace: 'pre-wrap' }}>
        <MentionText item={item} />
      </Typography>
    </Box>
  );
}

function Quote({ text }: { text: string }) {
  return (
    <blockquote dir="auto" className="prism-discussion-quote">
      {text}
    </blockquote>
  );
}

function Pane({
  suggesting,
  endReview,
  onUnsentSuggestion,
  notification,
  api,
  session,
  children,
  state,
  labels: l,
  open,
  setOpen,
  onUnsaved,
  id,
  mode,
  setMode,
}: Props & { api?: ResearchDiscussions }) {
  const [query, navigate] = useState<Query>({ status: 'open', pages: [], replies: [] });
  const [selected, pick] = useState<ResearchAnchor>();
  const [jump, requestJump] = useState<ResearchAnchor>();
  const [draft, setDraft] = useState<CommentText & { anchor?: ResearchAnchor }>({ body: '' });
  const [responses, setResponses] = useState<Record<number, CommentText>>({});
  const [conflict, setConflict] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<ResearchDiscussionChange>();
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const unsaved = !!(sending || unconfirmed || draft.body || Object.values(responses).some((item) => !!item.body));
  useEffect(() => {
    onUnsaved(unsaved);
  }, [unsaved, onUnsaved]);
  function closePanel() {
    setOpen(false);
    document.getElementById(id + '-toggle')?.focus();
  }
  const panel = useRef<HTMLElement>(null);
  const ready = available(state);
  const matches = (a?: ResearchAnchor) =>
    a && ready && state.revision === a.baseRevision && state.hash === a.baseHash ? a : undefined;
  const passage = mode === 'preview' ? undefined : matches(selected);
  const selection = passage?.quote.trim() ? passage : undefined;
  const anchor = draft.body ? matches(draft.anchor) : selection;
  const { page, loading, failed } = useReviewPage(
    api,
    query,
    open && ready ? state.revisionId : undefined,
    loadThreads
  );
  const details = page && 'thread' in page ? page : undefined;
  const active = details?.thread;
  const threads = useMemo(() => (page ? ('thread' in page ? [page.thread] : page.threads) : empty), [page]);
  const show = useCallback((threadId: number) => {
    setConflict(false);
    navigate((q) => ({ ...q, id: threadId, replies: [] }));
  }, []);
  const arrived = useCallback(() => requestJump(undefined), []);
  const showSource = useCallback(() => setMode('source'), [setMode]);
  const destination = matches(jump);
  const reviewing = suggesting && !open;
  const {
    panel: reviewPanel,
    suggestions,
    start,
    showSuggestion,
  } = useSuggestionPanel({
    api: session.suggestions,
    state,
    selection: passage,
    open: reviewing,
    close: endReview,
    onUnsaved: onUnsentSuggestion,
    id: id + '-review',
    labels: l,
    reveal: (range) => {
      if (mode === 'preview') setMode('visual');
      requestJump(range);
    },
  });
  const canSuggest = suggesting && may(state, 'suggest');
  const context = useMemo(
    () => ({
      pick,
      threads,
      reviewing: canSuggest,
      suggestions,
      start: reviewing ? start : undefined,
      showSuggestion,
      active: query.id,
      show,
      jump: destination,
      arrived,
      showSource,
    }),
    [
      threads,
      canSuggest,
      suggestions,
      start,
      showSuggestion,
      reviewing,
      query.id,
      show,
      destination,
      arrived,
      showSource,
    ]
  );
  const response = query.id !== undefined;
  const value = response ? (responses[query.id!] ?? { body: '' }) : draft;
  const text = value.body;
  const canComment = may(state, 'comment');
  const blocked = !canComment || !!unconfirmed || sending || loading || !ready || failed;
  const composing = (canComment || !!text) && (!response || (active && !active.resolved));
  const canPost = validComment(text) && !blocked && (response ? !!active && !active.resolved : !!anchor);
  useEffect(() => {
    if (!open || !panel.current) return;
    panel.current.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  useEffect(() => {
    if (open && panel.current) panel.current.scrollTop = 0;
  }, [query, open]);
  const pendingLink = useRef<DiscussionLink | undefined>(undefined);
  useEffect(() => {
    if (!notification) return;
    pendingLink.current = notification;
    setConflict(false);
    navigate({
      id: notification.threadId,
      status: 'open',
      pages: [],
      replies: notification.version > 1 ? [notification.version - 1] : [],
    });
  }, [notification]);
  useEffect(() => {
    if (open && active && pendingLink.current?.threadId === active.id) {
      const target = panel.current?.querySelector<HTMLElement>('[data-message="' + pendingLink.current.version + '"]');
      if (target) {
        pendingLink.current = undefined;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }, [active, open, query]);
  const back = () => {
    navigate((q) => ({ ...q, id: undefined, replies: [] }));
    setConflict(false);
  };
  function reveal(item: ResearchThread) {
    if (item.from === null || item.to === null) return;
    const range = api?.anchor(item.from, item.to);
    if (!range || range.quote !== item.quote) return;
    if (mode === 'preview') setMode('visual');
    requestJump(range);
  }
  async function submit(change: ResearchDiscussionChange) {
    if (!api || inFlight.current || !available(session.getSnapshot())) return;
    inFlight.current = true;
    setSending(true);
    setConflict(false);
    try {
      const result = await api.write(change);
      setUnconfirmed(undefined);
      if (!result.success) {
        setConflict(true);
        return;
      }
      if (change.action === 'create') {
        setDraft({ body: '' });
        pick(undefined);
        navigate({ id: result.id, status: 'open', pages: [], replies: [] });
      } else if (change.action === 'reply') {
        setResponses((old) => ({ ...old, [change.id]: { body: '' } }));
        show(result.id);
      } else if (change.action === 'reattach') show(result.id);
      else navigate({ status: change.action === 'resolve' ? 'open' : 'resolved', pages: [], replies: [] });
    } catch {
      setUnconfirmed(change);
    } finally {
      setSending(false);
      inFlight.current = false;
    }
  }
  function post() {
    if (!canPost) return;
    const operationId = crypto.randomUUID();
    const payload = { body: text, operationId, ...(value.mentions?.length && { mentions: value.mentions }) };
    if (active) void submit({ action: 'reply', id: active.id, version: active.version, ...payload });
    else if (anchor) void submit({ ...anchor, action: 'create', ...payload });
  }
  const remind = !!draft.body && !anchor;
  const cursors = response ? query.replies : query.pages;
  const changePage = (next: boolean) => {
    const last = details?.replies.at(-1) ?? threads.at(-1);
    if (next && !last) return;
    const stack = next ? [...cursors, last!.id] : cursors.slice(0, -1);
    navigate({ ...query, [response ? 'replies' : 'pages']: stack });
  };
  return (
    <DiscussionContext.Provider value={context}>
      <div className="prism-discussions" data-review={suggesting || undefined}>
        <div className="prism-discussions__grid" data-open={open || reviewing || undefined}>
          <div style={{ minWidth: 0 }}>{children}</div>
          {reviewPanel}
          {open && api && (
            <ReviewPanel
              panel={panel}
              id={id}
              label={l.comments}
              closeLabel={l.hideComments}
              close={closePanel}
              header={
                response ? (
                  <Button size="small" startIcon={<ArrowLeftIcon />} onClick={back}>
                    {l.allThreads}
                  </Button>
                ) : (
                  (['open', 'resolved'] as const).map((status) => (
                    <Button
                      key={status}
                      size="small"
                      aria-pressed={query.status === status}
                      variant={query.status === status ? 'contained' : 'text'}
                      onClick={() => {
                        navigate({ status, pages: [], replies: [] });
                        setConflict(false);
                      }}
                    >
                      {status === 'open' ? l.openThreads : l.resolvedThreads}
                    </Button>
                  ))
                )
              }
            >
              {!ready ? (
                <Typography variant="body2" role="status">
                  {l.syncComments}
                </Typography>
              ) : (
                <>
                  {failed && (
                    <div role="alert">
                      {l.loadDiscussionError} <Button onClick={() => api.invalidate()}>{l.retryDiscussion}</Button>
                    </div>
                  )}
                  {loading && !page && (
                    <Typography variant="body2" role="status">
                      {l.commentsLoading}
                    </Typography>
                  )}
                  {conflict && (
                    <Typography variant="body2" role="alert">
                      {l.changedThread}
                    </Typography>
                  )}
                  {unconfirmed && (
                    <DeliveryError
                      labels={l}
                      disabled={sending}
                      retry={() => void submit(unconfirmed)}
                      dismiss={() => {
                        setUnconfirmed(undefined);
                        api.invalidate();
                      }}
                    />
                  )}
                  {active && (
                    <>
                      <Quote text={active.quote} />
                      <Stack
                        direction="row"
                        useFlexGap
                        sx={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 0.5 }}
                      >
                        {active.detached ? (
                          <Box>
                            <Typography variant="body2" color="text.secondary">
                              {l.detachedQuote}
                            </Typography>
                            {selection && <Quote text={selection.quote} />}
                            <Button
                              size="small"
                              disabled={blocked || !selection}
                              onClick={() =>
                                selection &&
                                void submit({
                                  action: 'reattach',
                                  ...selection,
                                  id: active.id,
                                  version: active.version,
                                  operationId: crypto.randomUUID(),
                                })
                              }
                            >
                              {l.attachSelection}
                            </Button>
                          </Box>
                        ) : (
                          <Button size="small" disabled={loading} onClick={() => reveal(active)}>
                            {l.revealQuote}
                          </Button>
                        )}
                        <Button
                          size="small"
                          startIcon={!active.resolved ? <CheckIcon /> : undefined}
                          disabled={blocked}
                          onClick={() =>
                            void submit({
                              action: active.resolved ? 'reopen' : 'resolve',
                              id: active.id,
                              version: active.version,
                              operationId: crypto.randomUUID(),
                            })
                          }
                        >
                          {active.resolved ? l.reopenThread : l.closeThread}
                        </Button>
                      </Stack>
                      <Box tabIndex={-1} data-message={1}>
                        <Message item={active} />
                      </Box>
                      {details!.replies.map((item) => (
                        <Box
                          key={item.id}
                          tabIndex={-1}
                          data-message={item.id}
                          sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}
                        >
                          <Message item={item} />
                        </Box>
                      ))}
                    </>
                  )}
                  {composing && (
                    <Stack
                      component="form"
                      spacing={1}
                      onSubmit={(e) => {
                        e.preventDefault();
                        post();
                      }}
                    >
                      {!response &&
                        (anchor ? (
                          <Quote text={anchor.quote} />
                        ) : (
                          <Typography variant="body2" color="text.secondary">
                            {remind ? l.quoteChanged : l.selectQuote}
                          </Typography>
                        ))}
                      {!response &&
                        draft.body &&
                        selection &&
                        (!anchor || selection.from !== anchor.from || selection.to !== anchor.to) && (
                          <Button onClick={() => setDraft({ ...draft, anchor: selection })}>{l.useSelection}</Button>
                        )}
                      {(response || anchor || text) && (
                        <>
                          <MentionInput
                            key={query.id ?? 'create'}
                            value={value}
                            api={session.notifications}
                            label={response ? l.replyBody : l.commentBody}
                            labels={l}
                            revisionId={ready ? state.revisionId : undefined}
                            readOnly={!canComment || sending || !!unconfirmed}
                            post={post}
                            onChange={(next) => {
                              if (response) setResponses((old) => ({ ...old, [query.id!]: next }));
                              else setDraft({ ...next, anchor: anchor ?? draft.anchor });
                            }}
                          />
                          {!!text.trim() && !validComment(text) && (
                            <Typography role="alert" variant="body2">
                              {l.invalidComment}
                            </Typography>
                          )}
                          <Button type="submit" size="small" variant="contained" disabled={!canPost}>
                            {response ? l.postReply : l.startThread}
                          </Button>
                        </>
                      )}
                    </Stack>
                  )}
                  {page && !response && !threads.length && (
                    <Typography color="text.secondary" variant="body2">
                      {query.status === 'open' ? l.noThreads : l.noResolved}
                    </Typography>
                  )}
                  {!response &&
                    threads.map((item) => (
                      <Box key={item.id} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
                        <Quote text={item.quote} />
                        <Message item={item} />
                        {item.detached && (
                          <Typography color="text.secondary" variant="caption">
                            {l.detachedQuote}
                          </Typography>
                        )}
                        <Stack direction="row" useFlexGap sx={{ gap: 0.5, flexWrap: 'wrap' }}>
                          <Button size="small" onClick={() => show(item.id)}>
                            {item.replyCount ? l.replies(item.replyCount) : l.readDiscussion}
                          </Button>
                          {!item.detached && (
                            <Button size="small" onClick={() => reveal(item)}>
                              {l.revealQuote}
                            </Button>
                          )}
                        </Stack>
                      </Box>
                    ))}
                  {(!!cursors.length || page?.more) && (
                    <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap' }}>
                      {!!cursors.length && (
                        <Button disabled={loading} onClick={() => changePage(false)}>
                          {response ? l.previousReplies : l.newerThreads}
                        </Button>
                      )}
                      {page?.more && (
                        <Button disabled={loading} onClick={() => changePage(true)}>
                          {response ? l.nextReplies : l.olderThreads}
                        </Button>
                      )}
                    </Stack>
                  )}
                </>
              )}
            </ReviewPanel>
          )}
        </div>
      </div>
    </DiscussionContext.Provider>
  );
}

export function DiscussionWorkspace(props: Props) {
  const api = props.session.discussions;
  return api || props.session.suggestions ? <Pane {...props} api={api} /> : props.children;
}
