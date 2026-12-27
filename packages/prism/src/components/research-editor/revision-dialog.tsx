'use client';

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import { ResearchComparison, type ResearchComparisonProps } from '../research/comparison.js';
import { comparisonRanges } from './source-input.js';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import type {
  ResearchRevisionInfo,
  ResearchHistoricalRevision,
  ResearchRevisionPage,
  ResearchRestoreResult,
} from './revisions.js';

export const historyLabels = {
  history: 'History',
  historyTitle: 'Revision history',
  latest: 'Current',
  originalRevision: 'Initial source',
  restoredFrom: (n: number) => 'Restored from revision ' + n,
  time: (ms: number) => new Date(ms).toLocaleString(),
  size: (n: number) => n.toLocaleString() + ' bytes',
  newer: 'Newer revisions',
  older: 'Older revisions',
  compare: 'Compare',
  pin: 'Compare other revisions with this one',
  pinned: (n: number) => 'Comparing with revision ' + n,
  unpin: 'Compare with current',
  historyFailure: 'Could not verify revision history. Try again.',
  historyRetry: 'Try again',
  historyRefresh: 'Reload latest revisions',
  historyChanged: 'The saved document changed. Reload the history before restoring.',
  historyPending: 'Save pending changes before restoring a revision.',
  historyRestore: 'Restore this revision',
  historyConfirm: 'Confirm restore',
  historyCancel: 'Cancel',
  historyClose: 'Close history',
  historyQuestion: (target: number, current: number) =>
    'Restore revision ' + target + ' as revision ' + (current + 1) + '? The current revision will remain in history.',
  blocked: 'Restoring is unavailable. Check the connection, pending edits and document size.',
  unknown: 'The server did not confirm the restore. Sync to check the current revision.',
  restoreFailure: 'The server refused the restore. No further request was sent.',
};
type Labels = typeof historyLabels & { loading: string; preview: string; version: (n: number) => string };
type Version = Pick<ResearchHistoricalRevision, 'revision' | 'content'>;

function Difference({
  a,
  b,
  labels,
  comparisonLabels,
}: {
  a: Version;
  b: Version;
  labels: Labels;
  comparisonLabels?: ResearchComparisonProps['labels'];
}) {
  const [before, after] = a.revision < b.revision ? [a, b] : [b, a];
  const changes = useMemo(() => comparisonRanges(before.content, after.content), [before.content, after.content]);
  return (
    <ResearchComparison
      before={before.content}
      after={after.content}
      changes={changes}
      labels={{ ...comparisonLabels, before: labels.version(before.revision), after: labels.version(after.revision) }}
    />
  );
}

interface Props {
  session: ResearchCollaboration;
  state: ResearchCollaborationState;
  labels: Labels;
  close: () => void;
  preview: (content: string) => ReactNode;
  comparisonLabels?: ResearchComparisonProps['labels'];
}

// A selection and a pinned comparison can outlive their page of metadata.
// Retain no list of bodies and discard the entire view when access ends.
export function RevisionDialog({ session, state, labels: t, close, preview, comparisonLabels }: Props) {
  const title = useId();
  const [review, setReview] = useState(state);
  const [cursors, setCursors] = useState<number[]>([]);
  const [page, setPage] = useState<ResearchRevisionPage>();
  const [selected, setSelected] = useState<ResearchRevisionInfo>();
  const [loaded, setLoaded] = useState<ResearchHistoricalRevision>();
  const [pinned, setPinned] = useState<ResearchHistoricalRevision>();
  const [showPreview, setShowPreview] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [outcome, setOutcome] = useState<ResearchRestoreResult>();
  const [pageError, setPageError] = useState(false);
  const [bodyError, setBodyError] = useState(false);
  const [retry, setRetry] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const navigating = useRef(false);
  useEffect(() => {
    if (page && navigating.current) {
      list.current?.querySelector('button')?.focus();
      navigating.current = false;
    }
  }, [page]);
  useEffect(() => {
    let active = true;
    setPageError(false);
    setPage(undefined);
    void session.listRevisions(cursors.at(-1), 12).then(
      (value) => {
        if (!active) return;
        setPage(value);
        setSelected(
          (prev) => prev ?? value.revisions.find((r) => r.revision < value.headRevision) ?? value.revisions[0]
        );
      },
      () => {
        if (active) setPageError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [cursors, session, retry]);
  useEffect(() => {
    let active = true;
    setBodyError(false);
    setLoaded(undefined);
    if (!selected) return undefined;
    void session.getRevision(selected.revision).then(
      (value) => {
        if (!active) return;
        if (!value || value.hash !== selected.hash || value.byteLength !== selected.byteLength) setBodyError(true);
        else setLoaded(value);
      },
      () => {
        if (active) setBodyError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [selected, session, retry]);
  const target = loaded?.revision === selected?.revision && loaded?.hash === selected?.hash ? loaded : undefined;
  const stale =
    outcome === 'stale' ||
    outcome === 'unknown' ||
    review.revisionId !== state.revisionId ||
    (page && !session.isCurrentRevision(page.headRevision, page.headHash));
  const pending = !!(review.pending || state.pending);
  const blocked = stale || pending || !page || state.syncing || state.status !== 'ready' || restoring;
  const reference =
    pinned ??
    (!pending && review.revision !== undefined && review.source !== undefined
      ? { revision: review.revision, content: review.source }
      : undefined);
  const comparable = target && reference && reference.revision !== target.revision;
  const reset = async () => {
    await session.synchronize(false);
    const next = session.getSnapshot();
    if (next.status !== 'ready') {
      setPageError(true);
      return;
    }
    setReview(next);
    navigating.current = true;
    setCursors([]);
    setPage(undefined);
    setSelected(undefined);
    setPinned(undefined);
    setConfirm(false);
    setOutcome(undefined);
    setRetry((count) => count + 1);
  };
  const restore = async () => {
    if (!target || blocked || !confirm) return;
    setRestoring(true);
    const result = await session.restoreRevision(target, review);
    setRestoring(false);
    setConfirm(false);
    if (result === 'restored') close();
    else setOutcome(result);
  };
  return (
    <Dialog
      fullWidth
      maxWidth="lg"
      open
      aria-labelledby={title}
      onClose={restoring ? undefined : close}
      sx={{
        '& .MuiDialog-paper': { m: { xs: 1, sm: 4 }, width: { xs: 'calc(100% - 16px)', sm: 'calc(100% - 64px)' } },
      }}
    >
      <DialogTitle id={title}>{t.historyTitle}</DialogTitle>
      <DialogContent dividers sx={{ px: { xs: 1.5, sm: 3 } }}>
        {stale && !restoring && (
          <Box role="alert">
            {outcome === 'unknown' ? t.unknown : t.historyChanged}{' '}
            <Button disabled={state.syncing} onClick={reset}>
              {t.historyRefresh}
            </Button>
          </Box>
        )}
        {pending && <Typography role="status">{t.historyPending}</Typography>}
        {(bodyError || pageError) && (
          <Box role="alert">
            {t.historyFailure} <Button onClick={reset}>{t.historyRetry}</Button>
          </Box>
        )}
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0,1fr)', md: '16rem minmax(0,1fr)' }, gap: 2 }}>
          <Box>
            {!page && !pageError && <p role="status">{t.loading}</p>}
            <Box
              ref={list}
              sx={{ maxHeight: { xs: '10rem', md: '50vh' }, overflowY: 'auto', overflowWrap: 'anywhere' }}
            >
              {page?.revisions.map((item) => (
                <Button
                  key={item.revision}
                  disabled={restoring}
                  aria-label={t.version(item.revision)}
                  aria-pressed={selected?.revision === item.revision}
                  aria-describedby={title + '-metadata-' + item.revision}
                  onClick={() => {
                    setSelected(item);
                    setConfirm(false);
                    if (!stale) setOutcome(undefined);
                  }}
                  fullWidth
                  sx={{
                    display: 'block',
                    textAlign: 'start',
                    color: 'text.primary',
                    textTransform: 'none',
                    '&[aria-pressed=true]': { bgcolor: 'action.selected', color: 'primary.main' },
                  }}
                >
                  <Typography component="span" variant="subtitle2">
                    {t.version(item.revision)}
                  </Typography>
                  <span id={title + '-metadata-' + item.revision}>
                    {item.revision === page.headRevision && ' · ' + t.latest}
                    <Typography component="span" variant="caption" sx={{ display: 'block' }}>
                      {item.author ?? t.originalRevision}
                      {item.updatedAt ? ' · ' + t.time(item.updatedAt) : ''}
                    </Typography>
                    {item.restoredFrom !== null && (
                      <Typography component="span" variant="caption" sx={{ display: 'block' }}>
                        {t.restoredFrom(item.restoredFrom)}
                      </Typography>
                    )}
                  </span>
                </Button>
              ))}
            </Box>
            {(!!cursors.length || page?.more) && (
              <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap' }}>
                <Button
                  disabled={!page || !cursors.length || restoring}
                  onClick={() => {
                    navigating.current = true;
                    setConfirm(false);
                    setCursors(cursors.slice(0, -1));
                  }}
                >
                  {t.newer}
                </Button>
                <Button
                  disabled={!page?.more || restoring}
                  onClick={() => {
                    navigating.current = true;
                    setConfirm(false);
                    setCursors([...cursors, page!.revisions.at(-1)!.revision]);
                  }}
                >
                  {t.older}
                </Button>
              </Stack>
            )}
          </Box>
          <Stack spacing={1} sx={{ minWidth: 0 }}>
            {selected && !target && !bodyError && <p role="status">{t.loading}</p>}
            {target && (
              <>
                <Typography variant="subtitle1" sx={{ overflowWrap: 'anywhere' }}>
                  {t.version(target.revision)} · {target.author ?? t.originalRevision} · {t.size(target.byteLength)}
                </Typography>
                <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 0.5 }}>
                  {comparable && (
                    <>
                      <Button aria-pressed={!showPreview} onClick={() => setShowPreview(false)}>
                        {t.compare}
                      </Button>
                      <Button aria-pressed={showPreview} onClick={() => setShowPreview(true)}>
                        {t.preview}
                      </Button>
                    </>
                  )}
                  {pinned?.revision !== target.revision && target.revision !== review.revision && (
                    <Button
                      onClick={() => {
                        setPinned(target);
                        setShowPreview(false);
                      }}
                    >
                      {t.pin}
                    </Button>
                  )}
                  {pinned && <Button onClick={() => setPinned(undefined)}>{t.unpin}</Button>}
                </Stack>
                {pinned && (
                  <Typography variant="body2" role="status">
                    {t.pinned(pinned.revision)}
                  </Typography>
                )}
                {comparable && !showPreview ? (
                  <Difference
                    key={target.revision + '-' + reference.revision}
                    a={target}
                    b={reference}
                    labels={t}
                    comparisonLabels={comparisonLabels}
                  />
                ) : (
                  <Box key={target.revision} sx={{ maxHeight: '48vh', overflow: 'auto' }}>
                    {preview(target.content)}
                  </Box>
                )}
              </>
            )}
          </Stack>
        </Box>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        {(outcome === 'blocked' || outcome === 'rejected') && (
          <Typography role="alert">{outcome === 'rejected' ? t.restoreFailure : t.blocked}</Typography>
        )}
        {target &&
          !state.readOnly &&
          target.revision < review.revision! &&
          (confirm && !stale ? (
            <>
              <Typography role="status">{t.historyQuestion(target.revision, review.revision!)}</Typography>
              <Button disabled={restoring} onClick={() => setConfirm(false)}>
                {t.historyCancel}
              </Button>
              <Button disabled={blocked} variant="contained" onClick={() => void restore()}>
                {t.historyConfirm}
              </Button>
            </>
          ) : (
            <Button disabled={blocked} onClick={() => setConfirm(true)}>
              {t.historyRestore}
            </Button>
          ))}
        <Button disabled={restoring} onClick={close}>
          {t.historyClose}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
