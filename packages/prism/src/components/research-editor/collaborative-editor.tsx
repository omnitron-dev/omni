'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import { ResearchComparison } from '../research/comparison.js';
import { ResearchDocument } from '../research/document.js';
import { researchLimits } from '../research/parse.js';
import { ResearchArticle } from '../research/article-view.js';
import { createResearchArticleAsync, type ResearchArticleIndex } from '../research/article.js';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import { compareVersions, fieldEdit, fieldValue, sourceOffset } from './source-input.js';
import './editor.css';

const defaults = {
  source: 'Markdown source',
  preview: 'Preview',
  edit: 'Edit source',
  sync: 'Sync now',
  syncing: 'Syncing…',
  ready: 'Saved',
  loading: 'Opening document…',
  pending: (count: number) => (count === 1 ? '1 unsaved change' : count + ' unsaved changes'),
  version: (revision: number) => 'Revision ' + revision,
  missing: 'Document unavailable.',
  denied: 'Access to this document has ended.',
  offline: 'Sync interrupted. Unsaved changes remain in this tab.',
  invalid: 'Revision verification failed. Editing is paused.',
  invalidInput: 'Edit not applied. Use complete characters and line breaks, without NUL.',
  documentLimit: (bytes: number) => 'Document exceeds the editing limit of ' + bytes + ' UTF-8 bytes.',
  patchLimit: (bytes: number) => 'Edit exceeds ' + bytes + ' UTF-8 bytes. Apply smaller changes.',
  conflict: 'These changes overlap or the base revision changed. Review both versions before saving.',
  rejected: 'The server did not accept this edit. Review the changes before trying again.',
  saved: 'Saved version',
  local: 'Your draft',
  merged: 'Merged Markdown',
  accept: 'Use saved version',
  resolve: 'Save merged text',
  refresh: 'Review latest changes',
  stale: 'The saved version changed during review. Your merge is still here.',
  previewError: 'Preview unavailable. The source has been preserved.',
};
type Labels = typeof defaults;
type Profile = 'research' | 'docusaurus';

export interface CollaborativeResearchEditorProps {
  session: ResearchCollaboration;
  /** Polling interval in milliseconds. Zero selects explicit synchronization. */
  intervalMs?: number;
  labels?: Partial<Labels>;
  sourceProfile?: Profile;
}

function ArticlePreview({ source, profile, labels }: { source: string; profile: Profile; labels: Labels }) {
  const id = 'preview-' + useId().replace(/[^\w-]/g, '');
  const [result, setResult] = useState<{ source: string; profile: Profile; article?: ResearchArticleIndex }>();
  const large = source.length > researchLimits.source;
  useEffect(() => {
    if (!large) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void createResearchArticleAsync(source, { documentId: id, signal, sourceProfile: profile }).then(
      (article) => {
        if (!signal.aborted) setResult({ source, profile, article });
      },
      () => {
        if (!signal.aborted) setResult({ source, profile });
      }
    );
    return () => controller.abort();
  }, [source, profile, id, large]);
  if (!large) return <ResearchDocument source={source} sourceProfile={profile} documentId={id} contents />;
  if (result?.source !== source || result.profile !== profile) return <p role="status">{labels.loading}</p>;
  return result.article ? <ResearchArticle article={result.article} /> : <p role="alert">{labels.previewError}</p>;
}

function Review({
  session,
  state,
  labels,
}: {
  session: ResearchCollaboration;
  state: ResearchCollaborationState;
  labels: Labels;
}) {
  const [review, setReview] = useState(state);
  const [merged, setMerged] = useState(state.source!);
  const stale = review.revisionId !== state.revisionId || review.remote !== state.remote;
  const blocked = stale || state.syncing || !!state.reviewError;
  const changes = useMemo(() => compareVersions(review.remote!, merged), [review, merged]);
  function resolve(text: string) {
    if (session.resolve(review, text)) void session.synchronize();
  }
  return (
    <Stack spacing={1.5}>
      <Typography role="alert">{labels[state.status as 'conflict' | 'rejected']}</Typography>
      <ResearchComparison
        before={review.remote!}
        after={merged}
        changes={changes}
        labels={{ before: labels.saved, after: labels.local }}
      />
      <label>
        {labels.merged}
        <textarea
          className="prism-collaboration__source"
          dir="auto"
          value={fieldValue(merged)}
          onChange={({ currentTarget }) => {
            const edit = fieldEdit(merged, currentTarget.value, currentTarget.selectionEnd);
            setMerged(merged.slice(0, edit.from) + edit.patch + merged.slice(edit.to));
          }}
        />
      </label>
      {state.reviewError && <Typography role="alert">{labels[state.reviewError]}</Typography>}
      {stale && (
        <Box role="alert">
          {labels.stale}{' '}
          <Button disabled={state.syncing || !!state.reviewError} onClick={() => setReview(state)}>
            {labels.refresh}
          </Button>
        </Box>
      )}
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
        <Button disabled={blocked} variant="contained" onClick={() => resolve(merged)}>
          {labels.resolve}
        </Button>
        <Button disabled={blocked} onClick={() => resolve(review.remote!)}>
          {labels.accept}
        </Button>
      </Stack>
    </Stack>
  );
}

function Source({
  session,
  label,
  source,
  readOnly,
}: {
  session: ResearchCollaboration;
  source: string;
  label: string;
  readOnly: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const value = useMemo(() => fieldValue(source), [source]);
  const beforeInput = useRef<{ from: number; to: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const field = input.current!;
    const capture = () => {
      beforeInput.current = { from: field.selectionStart, to: field.selectionEnd };
    };
    field.addEventListener('beforeinput', capture);
    return () => field.removeEventListener('beforeinput', capture);
  }, []);
  const selection = useRef<{ from: number; to: number; backward: boolean } | undefined>(undefined);
  useLayoutEffect(
    () =>
      session.observeRemoteEdit((edit, before) => {
        const field = input.current;
        if (!field || document.activeElement !== field) return;
        const range = selection.current ?? {
          from: sourceOffset(before, field.selectionStart),
          to: sourceOffset(before, field.selectionEnd),
          backward: field.selectionDirection === 'backward',
        };
        const move = (position: number) =>
          position < edit.from ? position : edit.from + edit.patch.length + Math.max(0, position - edit.to);
        selection.current = { from: move(range.from), to: move(range.to), backward: range.backward };
      }),
    [session]
  );
  useLayoutEffect(() => {
    const field = input.current,
      range = selection.current;
    beforeInput.current = undefined;
    selection.current = undefined;
    if (!field || !range || document.activeElement !== field) return;
    const at = (n: number) => fieldValue(source.slice(0, n)).length;
    field.setSelectionRange(at(range.from), at(range.to), range.backward ? 'backward' : 'forward');
  }, [source]);
  return (
    <textarea
      ref={input}
      aria-label={label}
      className="prism-collaboration__source"
      dir="auto"
      readOnly={readOnly}
      value={value}
      onChange={({ currentTarget }) => {
        const selected = beforeInput.current;
        beforeInput.current = undefined;
        const edit = fieldEdit(source, currentTarget.value, currentTarget.selectionEnd, selected);
        session.edit(edit, source);
      }}
    />
  );
}

function SessionView({
  session,
  intervalMs = 2500,
  labels: overrides,
  sourceProfile = 'research',
}: CollaborativeResearchEditorProps) {
  const labels = useMemo(() => ({ ...defaults, ...overrides }), [overrides]);
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const [preview, setPreview] = useState(false);
  const { status, revision, pending, syncing, source } = state;
  const closed = status === 'denied' || status === 'missing';
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 2_147_483_647)
    throw new RangeError('Invalid collaboration interval');
  useEffect(() => {
    if (closed) return undefined;
    void session.synchronize();
    if (!intervalMs) return undefined;
    const timer = setInterval(() => void session.synchronize(), intervalMs);
    return () => clearInterval(timer);
  }, [session, intervalMs, closed]);
  useEffect(() => {
    if (!intervalMs || status !== 'ready' || !pending || syncing) return undefined;
    const save = setTimeout(() => void session.synchronize(), 500);
    return () => clearTimeout(save);
  }, [session, intervalMs, source, status, pending, syncing]);

  const unsaved = pending > 0;
  useEffect(() => {
    if (!unsaved) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      if (!session.getSnapshot().pending) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [session, unsaved]);

  if (closed) return <p role="alert">{labels[status]}</p>;
  const review = status === 'conflict' || status === 'rejected';
  // Background cursor reads leave the visible and announced save status alone.
  const progress = () => {
    if (review) return labels.pending(pending);
    if (status !== 'ready') return labels[status];
    if (!pending) return labels.ready;
    return syncing ? labels.syncing : labels.pending(pending);
  };
  return (
    <Stack spacing={1.5} sx={{ minWidth: 0 }}>
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        <Typography variant="body2" color="text.secondary" role="status" sx={{ flex: '1 1 12rem' }}>
          {revision !== undefined && labels.version(revision) + ' · '}
          {progress()}
        </Typography>
        {source !== undefined && !review && (
          <Button aria-pressed={preview} onClick={() => setPreview(!preview)}>
            {preview ? labels.edit : labels.preview}
          </Button>
        )}
        <Button variant="outlined" disabled={syncing} onClick={() => void session.synchronize()}>
          {labels.sync}
        </Button>
      </Stack>
      {state.inputError && (
        <Typography role="alert">
          {state.inputError === 'invalidInput'
            ? labels.invalidInput
            : state.inputError === 'patchLimit'
              ? labels.patchLimit(state.limits!.maxPatchBytes)
              : labels.documentLimit(state.limits!.maxDocumentBytes)}
        </Typography>
      )}
      {review ? (
        <Review session={session} state={state} labels={labels} />
      ) : (
        source !== undefined &&
        (preview ? (
          <ArticlePreview source={source} profile={sourceProfile} labels={labels} />
        ) : (
          <Source source={source} label={labels.source} session={session} readOnly={state.readOnly} />
        ))
      )}
    </Stack>
  );
}

/** Use a new session per document and principal. Switching sessions also discards the review UI. */
export function CollaborativeResearchEditor(props: CollaborativeResearchEditorProps) {
  return <SessionView key={props.session.sessionId} {...props} />;
}
