'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Button, IconButton, Stack, Typography } from '@mui/material';
import { ArrowLeftIcon, CheckIcon, CloseIcon } from '../../icons/controls.js';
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

export const discussionLabels = {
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
  setOpen: (open: boolean) => void;
  onUnsaved: (unsaved: boolean) => void;
  id: string;
  mode: 'source' | 'visual' | 'preview';
  setMode: (mode: 'source' | 'visual') => void;
};
const empty: readonly ResearchThread[] = [];
type Page = ResearchDiscussionPage | ResearchDiscussionDetail;
type Query = { id?: number; status: 'open' | 'resolved'; pages: number[]; replies: number[] };
type Result = { query: Query; revisionId: string; version: number; page?: Page; failed?: boolean };

function useThreads(api: ResearchDiscussions, query: Query, revisionId?: string) {
  const version = useSyncExternalStore(api.subscribe, api.getVersion, api.getVersion);
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    if (!revisionId) return undefined;
    let stale = false;
    const request =
      query.id === undefined
        ? api.list({ status: query.status, beforeId: query.pages.at(-1) })
        : api.get(query.id, query.replies.at(-1));
    void request.then(
      (page) => {
        if (!stale) setResult({ query, revisionId, version, ...(page ? { page } : { failed: true }) });
      },
      () => {
        if (!stale) setResult({ query, revisionId, version, failed: true });
      }
    );
    return () => {
      stale = true;
    };
  }, [api, version, query, revisionId]);
  const current = result?.query === query && result.revisionId === revisionId ? result : undefined;
  return {
    page: current?.page,
    failed: current?.failed && current.version === version,
    loading: current?.version !== version,
  };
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
        {item.body}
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

function available(state: ResearchCollaborationState) {
  return (
    state.status === 'ready' &&
    !state.pending &&
    state.connection !== 'disconnected' &&
    state.connection !== 'connecting'
  );
}

function Pane({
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
}: Props & { api: ResearchDiscussions }) {
  const [query, navigate] = useState<Query>({ status: 'open', pages: [], replies: [] });
  const [selected, pick] = useState<ResearchAnchor>();
  const [jump, requestJump] = useState<ResearchAnchor>();
  const [draft, setDraft] = useState<{ text: string; anchor?: ResearchAnchor }>({ text: '' });
  const [responses, setResponses] = useState<Record<number, string>>({});
  const [conflict, setConflict] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<ResearchDiscussionChange>();
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const unsaved = !!(sending || unconfirmed || draft.text || Object.values(responses).some(Boolean));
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
  const selection = mode === 'preview' ? undefined : matches(selected);
  const anchor = draft.text ? matches(draft.anchor) : selection;
  const { page, loading, failed } = useThreads(api, query, open && ready ? state.revisionId : undefined);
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
  const context = useMemo(
    () => ({ pick, threads, active: query.id, show, jump: destination, arrived, showSource }),
    [threads, query.id, show, destination, arrived, showSource]
  );
  const response = query.id !== undefined;
  const text = response ? (responses[query.id!] ?? '') : draft.text;
  const blocked = !!unconfirmed || sending || loading || !ready || failed;
  const composing = !response || (active && !active.resolved);
  const canPost = validComment(text) && !blocked && (response ? !!active && !active.resolved : !!anchor);
  useEffect(() => {
    if (!open || !panel.current) return;
    panel.current.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  useEffect(() => {
    if (open && panel.current) panel.current.scrollTop = 0;
  }, [query, open]);
  const back = () => {
    navigate((q) => ({ ...q, id: undefined, replies: [] }));
    setConflict(false);
  };
  function reveal(item: ResearchThread) {
    if (item.from === null || item.to === null) return;
    const range = api.anchor(item.from, item.to);
    if (!range || range.quote !== item.quote) return;
    if (mode === 'preview') setMode('visual');
    requestJump(range);
  }
  async function submit(change: ResearchDiscussionChange) {
    if (inFlight.current || !available(session.getSnapshot())) return;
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
        setDraft({ text: '' });
        pick(undefined);
        navigate({ id: result.id, status: 'open', pages: [], replies: [] });
      } else if (change.action === 'reply') {
        setResponses((old) => ({ ...old, [change.id]: '' }));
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
    if (active) void submit({ action: 'reply', id: active.id, version: active.version, body: text, operationId });
    else if (anchor) void submit({ ...anchor, action: 'create', body: text, operationId });
  }
  const remind = !!draft.text && !anchor;
  const cursors = response ? query.replies : query.pages;
  const changePage = (next: boolean) => {
    const last = details?.replies.at(-1) ?? threads.at(-1);
    if (next && !last) return;
    const stack = next ? [...cursors, last!.id] : cursors.slice(0, -1);
    navigate({ ...query, [response ? 'replies' : 'pages']: stack });
  };
  return (
    <DiscussionContext.Provider value={context}>
      <div className="prism-discussions">
        <div className="prism-discussions__grid" data-open={open || undefined}>
          <div style={{ minWidth: 0 }}>{children}</div>
          {open && (
            <Stack
              component="aside"
              ref={panel}
              id={id}
              aria-label={l.comments}
              spacing={1.5}
              className="prism-discussions__panel"
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  closePanel();
                }
              }}
              sx={{
                border: 1,
                borderColor: 'divider',
                borderRadius: 1,
                p: 1.5,
                bgcolor: 'background.paper',
                '& .MuiButton-root': { textTransform: 'none', fontWeight: 550 },
              }}
            >
              <Stack
                direction="row"
                useFlexGap
                sx={{
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 0.5,
                  position: 'sticky',
                  top: 0,
                  bgcolor: 'background.paper',
                  zIndex: 1,
                }}
              >
                {response ? (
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
                )}
                <IconButton sx={{ ml: 'auto' }} size="small" aria-label={l.hideComments} onClick={closePanel}>
                  <CloseIcon fontSize="small" />
                </IconButton>
              </Stack>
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
                    <div role="alert">
                      {l.writeDiscussionError}
                      <Button disabled={sending} onClick={() => void submit(unconfirmed)}>
                        {l.retryDiscussion}
                      </Button>
                      <Button
                        disabled={sending}
                        onClick={() => {
                          setUnconfirmed(undefined);
                          api.invalidate();
                        }}
                      >
                        {l.dismissDiscussion}
                      </Button>
                    </div>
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
                      <Message item={active} />
                      {details!.replies.map((item) => (
                        <Box key={item.id} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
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
                        draft.text &&
                        selection &&
                        (!anchor || selection.from !== anchor.from || selection.to !== anchor.to) && (
                          <Button onClick={() => setDraft({ ...draft, anchor: selection })}>{l.useSelection}</Button>
                        )}
                      {(response || anchor || text) && (
                        <>
                          <textarea
                            className="prism-collaboration__source"
                            rows={3}
                            maxLength={4000}
                            dir="auto"
                            aria-label={response ? l.replyBody : l.commentBody}
                            placeholder={response ? l.replyBody : l.commentBody}
                            aria-invalid={!!text.trim() && !validComment(text)}
                            value={text}
                            readOnly={sending || !!unconfirmed}
                            onChange={(e) => {
                              const value = e.currentTarget.value;
                              if (response) setResponses((old) => ({ ...old, [query.id!]: value }));
                              else setDraft({ text: value, anchor: anchor ?? draft.anchor });
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                post();
                              }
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
            </Stack>
          )}
        </div>
      </div>
    </DiscussionContext.Provider>
  );
}

export function DiscussionWorkspace(props: Props) {
  const api = props.session.discussions;
  return api ? <Pane {...props} api={api} /> : props.children;
}
