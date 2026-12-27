'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import { ReviewPanel, DeliveryError, type ReviewActionLabels } from './review-panel.js';
import { fieldEdit, fieldValue } from './source-input.js';
import type { ResearchCollaborationState } from './collaboration.js';
import { may } from './workflow.js';
import { available, type ResearchAnchor } from './review-channel.js';
import {
  validPatch,
  type ResearchSuggestion,
  type ResearchSuggestions,
  type ResearchSuggestionStatus,
  type ResearchSuggestionChange,
} from './suggestions.js';
import { useReviewPage } from './use-review-page.js';

export const suggestionLabels = {
  reviewMode: 'Review',
  closeReview: 'Close review',
  suggestions: 'Suggestions',
  suggestEdit: 'Suggest edit',
  propose: 'Propose change',
  reviewHint:
    'Select a passage to replace or delete it, or place the cursor to insert text. Your changes stay separate until accepted.',
  replacement: 'Proposed text',
  insertHere: 'Insert at cursor',
  deleteHint: 'An empty replacement deletes the selected passage.',
  originalText: 'Original',
  addedText: 'Proposed',
  removeText: 'Delete selection',
  discardSuggestion: 'Discard draft',
  acceptSuggestion: 'Accept',
  rejectSuggestion: 'Reject',
  staleSuggestion: 'The document or proposal changed. Check the latest version before continuing.',
  reviewSelection: 'Apply draft to current selection',
  reviewFilter: 'Suggestion status',
  reviewOpen: 'Open',
  reviewAccepted: 'Accepted',
  reviewRejected: 'Rejected',
  reviewDetached: 'Detached',
  noSuggestions: 'No suggestions in this view.',
  reviewLoading: 'Loading suggestions…',
  olderSuggestions: 'Older suggestions',
  newerSuggestions: 'Newer suggestions',
  invalidSuggestion: 'Enter complete characters up to 4,096 UTF-16 units.',
  reviewSync: 'Sync the document to review suggestions.',
  reviewLoadFailed: 'Could not load suggestions.',
  reviewedBy: (name: string) => 'Reviewed by ' + name,
  reviewSubmitted: 'Suggestion submitted.',
  reviewApplied: 'Suggestion accepted.',
  reviewDeclined: 'Suggestion rejected.',
};
type Labels = typeof suggestionLabels & ReviewActionLabels & { revealQuote: string; detachedQuote: string };
type Query = { status: ResearchSuggestionStatus; pages: number[] };
const first: Query = { status: 'open', pages: [] };
const list = (api: ResearchSuggestions, query: Query) =>
  api.list({ status: query.status, beforeId: query.pages.at(-1) });
const empty: readonly ResearchSuggestion[] = [];
const row = { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 };
const card = (id: string, item: number) => id + '-suggestion-' + item;
function focus(element?: HTMLElement | null) {
  element?.focus({ preventScroll: true });
  element?.scrollIntoView?.({ block: 'nearest' });
}

export function useSuggestionPanel({
  api,
  state,
  selection,
  open,
  close,
  onUnsaved,
  id,
  labels: l,
  reveal,
}: {
  api?: ResearchSuggestions;
  state: ResearchCollaborationState;
  selection?: ResearchAnchor;
  open: boolean;
  close: () => void;
  onUnsaved: (value: boolean) => void;
  id: string;
  labels: Labels;
  reveal: (anchor: ResearchAnchor) => void;
}) {
  const [query, navigate] = useState(first);
  const [draft, compose] = useState<{ anchor: ResearchAnchor; patch: string }>();
  const [failedWrite, retry] = useState<ResearchSuggestionChange>();
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<'staleSuggestion' | 'reviewSubmitted' | 'reviewApplied' | 'reviewDeclined'>();
  const input = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  const busy = useRef(false);
  const ready = available(state);
  const { page, failed, loading } = useReviewPage(api, query, ready && open ? state.revisionId : undefined, list);
  const items = page?.suggestions ?? empty;
  const canSuggest = may(state, 'suggest');
  const canDecide = may(state, 'decide');
  const locked = !!failedWrite || sending;
  const blocked = locked || loading || !ready || failed;
  const stale = draft && (draft.anchor.baseRevision !== state.revision || draft.anchor.baseHash !== state.hash);
  const unsaved = !!draft || locked;
  useEffect(() => {
    onUnsaved(unsaved);
  }, [unsaved, onUnsaved]);
  const showSuggestion = useCallback((n: number) => focus(document.getElementById(card(id, n))), [id]);
  const start = useCallback(
    (anchor: ResearchAnchor, patch = anchor.quote) => {
      if (!api || !canSuggest || !open || blocked || busy.current) return;
      if (draft) {
        focus(input.current);
        return;
      }
      setNotice(undefined);
      compose({ anchor, patch });
    },
    [api, open, blocked, draft, canSuggest]
  );
  const editing = !!draft;
  useEffect(() => {
    if (!open) return;
    if (editing) {
      focus(input.current);
      input.current?.setSelectionRange(input.current.value.length, input.current.value.length);
    } else if (panel.current) {
      panel.current.scrollTop = 0;
      panel.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [open, editing, query]);
  async function submit(change: ResearchSuggestionChange) {
    if (!api || busy.current || !ready) return;
    busy.current = true;
    setSending(true);
    setNotice(undefined);
    try {
      const result = await api.write(change);
      retry(undefined);
      if (!result.success) {
        setNotice('staleSuggestion');
        return;
      }
      if (change.action === 'propose') {
        compose(undefined);
        navigate(first);
      }
      setNotice(
        change.action === 'propose'
          ? 'reviewSubmitted'
          : change.action === 'accept'
            ? 'reviewApplied'
            : 'reviewDeclined'
      );
    } catch {
      retry(change);
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  function decide(action: 'accept' | 'reject', suggestionId: number) {
    if (!canDecide || blocked || state.revision === undefined || !state.hash) return;
    void submit({
      operationId: crypto.randomUUID(),
      action,
      id: suggestionId,
      baseRevision: state.revision,
      baseHash: state.hash,
    });
  }
  const body = api && open && (
    <ReviewPanel
      panel={panel}
      id={id}
      label={l.suggestions}
      closeLabel={l.closeReview}
      close={close}
      header={
        <Typography variant="subtitle1" component="h3">
          {l.suggestions}
        </Typography>
      }
    >
      {!ready ? (
        <Typography role="status" variant="body2">
          {l.reviewSync}
        </Typography>
      ) : (
        <>
          {notice && (
            <Typography variant="body2" role={notice === 'staleSuggestion' ? 'alert' : 'status'}>
              {l[notice]}
            </Typography>
          )}
          {failedWrite && (
            <DeliveryError
              labels={l}
              disabled={sending}
              retry={() => void submit(failedWrite)}
              dismiss={() => {
                retry(undefined);
                api.invalidate();
              }}
            />
          )}
          {draft ? (
            <Stack
              spacing={1}
              component="form"
              onSubmit={(e) => {
                e.preventDefault();
                if (canSuggest && !blocked && !stale && draft.patch !== draft.anchor.quote && validPatch(draft.patch))
                  void submit({
                    action: 'propose',
                    operationId: crypto.randomUUID(),
                    ...draft.anchor,
                    patch: draft.patch,
                  });
              }}
            >
              <blockquote className="prism-discussion-quote" dir="auto">
                {draft.anchor.quote || l.insertHere}
              </blockquote>
              <textarea
                ref={input}
                className="prism-collaboration__source"
                rows={4}
                maxLength={4096}
                dir="auto"
                aria-label={l.replacement}
                placeholder={l.replacement}
                value={fieldValue(draft.patch)}
                readOnly={locked || !canSuggest}
                onChange={(e) => {
                  const { from, to, patch } = fieldEdit(
                    draft.patch,
                    e.currentTarget.value,
                    e.currentTarget.selectionEnd
                  );
                  compose({ ...draft, patch: draft.patch.slice(0, from) + patch + draft.patch.slice(to) });
                }}
              />
              {!validPatch(draft.patch) && (
                <Typography role="alert" variant="body2">
                  {l.invalidSuggestion}
                </Typography>
              )}
              {!!draft.anchor.quote && (
                <Typography variant="caption" color="text.secondary">
                  {l.deleteHint}
                </Typography>
              )}
              {stale && (
                <>
                  <Typography role="alert" variant="body2">
                    {l.staleSuggestion}
                  </Typography>
                  {selection && (
                    <>
                      <blockquote className="prism-discussion-quote" dir="auto">
                        {selection.quote || l.insertHere}
                      </blockquote>
                      <Button disabled={blocked} onClick={() => compose({ ...draft, anchor: selection })}>
                        {l.reviewSelection}
                      </Button>
                    </>
                  )}
                </>
              )}
              <Stack sx={row}>
                <Button
                  size="small"
                  type="submit"
                  variant="contained"
                  disabled={
                    !canSuggest || blocked || !!stale || !validPatch(draft.patch) || draft.patch === draft.anchor.quote
                  }
                >
                  {draft.patch ? l.propose : draft.anchor.quote ? l.removeText : l.propose}
                </Button>
                <Button size="small" type="button" disabled={locked} onClick={() => compose(undefined)}>
                  {l.discardSuggestion}
                </Button>
              </Stack>
            </Stack>
          ) : (
            canSuggest && (
              <>
                <Typography variant="body2" color="text.secondary">
                  {l.reviewHint}
                </Typography>
                {selection && (
                  <blockquote className="prism-discussion-quote" dir="auto">
                    {selection.quote || l.insertHere}
                  </blockquote>
                )}
                <Button
                  variant="outlined"
                  size="small"
                  disabled={blocked || !selection}
                  onClick={() => selection && start(selection)}
                >
                  {l.suggestEdit}
                </Button>
              </>
            )
          )}
          <Stack sx={row} role="group" aria-label={l.reviewFilter}>
            {(
              [
                ['open', l.reviewOpen],
                ['detached', l.reviewDetached],
                ['accepted', l.reviewAccepted],
                ['rejected', l.reviewRejected],
              ] as const
            ).map(([value, title]) => (
              <Button
                size="small"
                key={value}
                aria-pressed={value === query.status}
                variant={value === query.status ? 'outlined' : 'text'}
                onClick={() => {
                  setNotice(undefined);
                  navigate({ status: value, pages: [] });
                }}
              >
                {title}
              </Button>
            ))}
          </Stack>
          {failed ? (
            <div role="alert">
              {l.reviewLoadFailed}
              <Button onClick={() => api.invalidate()}>{l.retryDiscussion}</Button>
            </div>
          ) : (
            !items.length && (
              <Typography variant="body2" color="text.secondary">
                {loading ? l.reviewLoading : l.noSuggestions}
              </Typography>
            )
          )}
          {items.map((item) => (
            <Stack
              component="article"
              spacing={0.75}
              id={card(id, item.id)}
              tabIndex={-1}
              key={item.id}
              sx={{
                borderTop: 1,
                borderColor: 'divider',
                pt: 1,
                '&:focus': { outline: '2px solid', outlineColor: 'primary.main' },
              }}
            >
              <Stack sx={{ ...row, justifyContent: 'space-between' }}>
                <Typography component="bdi" variant="subtitle2">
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
              {item.quote && (
                <Box component="del" aria-label={l.originalText} className="prism-suggestion-diff" dir="auto">
                  {item.quote}
                </Box>
              )}
              {item.patch && (
                <Box component="ins" aria-label={l.addedText} className="prism-suggestion-diff" dir="auto">
                  {item.patch}
                </Box>
              )}
              {item.status === 'detached' && <Typography variant="caption">{l.detachedQuote}</Typography>}
              {item.reviewer !== null ? (
                <Typography variant="caption">{l.reviewedBy(item.reviewer)}</Typography>
              ) : (
                <Stack sx={row}>
                  {item.status === 'open' && (
                    <>
                      <Button
                        size="small"
                        disabled={blocked}
                        onClick={() => {
                          const anchor = api.anchor(item.from!, item.to!);
                          if (anchor?.quote === item.quote) reveal(anchor);
                        }}
                      >
                        {l.revealQuote}
                      </Button>
                      {canDecide && (
                        <Button
                          size="small"
                          variant="contained"
                          disabled={blocked}
                          onClick={() => decide('accept', item.id)}
                        >
                          {l.acceptSuggestion}
                        </Button>
                      )}
                    </>
                  )}
                  {canDecide && (
                    <Button size="small" disabled={blocked} onClick={() => decide('reject', item.id)}>
                      {l.rejectSuggestion}
                    </Button>
                  )}
                </Stack>
              )}
            </Stack>
          ))}
          <Stack sx={row}>
            {!!query.pages.length && (
              <Button
                size="small"
                disabled={loading}
                onClick={() => navigate({ ...query, pages: query.pages.slice(0, -1) })}
              >
                {l.newerSuggestions}
              </Button>
            )}
            {page?.more && (
              <Button
                size="small"
                disabled={loading}
                onClick={() => navigate({ ...query, pages: [...query.pages, items.at(-1)!.id] })}
              >
                {l.olderSuggestions}
              </Button>
            )}
          </Stack>
        </>
      )}
    </ReviewPanel>
  );
  return { panel: body, start, showSuggestion, suggestions: query.status === 'open' ? items : empty };
}
