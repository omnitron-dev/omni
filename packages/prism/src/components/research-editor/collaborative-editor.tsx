'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import { ErrorBoundary } from '../error-boundary/error-boundary.js';
import { ConfirmDialog } from '../confirm-dialog/confirm-dialog.js';
import { ResearchEditor, type ResearchEditorProps } from './editor.js';
import { ResearchComparison, type ResearchComparisonProps } from '../research/comparison.js';
import { historyLabels, RevisionDialog } from './revision-dialog.js';
import { ConflictPicker, conflictLabels } from './conflict-picker.js';
import { ResearchDocument } from '../research/document.js';
import { researchLimits } from '../research/parse.js';
import { ResearchArticle, type ResearchArticleProps } from '../research/article-view.js';
import { ArticleEditor, defaultWindowLabels } from './article-editor.js';
import { DiscussionWorkspace, discussionLabels } from './discussion-workspace.js';
import { useDiscussionSource } from './discussion-selection.js';
import { createResearchArticleAsync, type ResearchArticleIndex } from '../research/article.js';
import type { ResearchCollaboration, ResearchCollaborationState } from './collaboration.js';
import { comparisonRanges, fieldEdit, fieldValue, sourceOffset } from './source-input.js';
import { WorkflowControl, workflowLabels } from './workflow-dialog.js';
import { may } from './workflow.js';
import type { ResearchNotificationLink } from './research-inbox.js';
import { Inbox, inboxLabels, ResearchNotificationCenter, type DiscussionLink } from './inbox.js';
import { available } from './review-channel.js';
/** @internal */
import './editor.css';

const defaults = {
  ...inboxLabels,
  ...workflowLabels,
  ...discussionLabels,
  ...historyLabels,
  ...conflictLabels,
  ...defaultWindowLabels,
  source: 'Markdown source',
  visual: 'Visual',
  visualError: 'This edition cannot be displayed losslessly in the visual editor. Edit the Markdown source instead.',
  connecting: 'Connecting…',
  live: 'Live',
  savedLocally: 'Draft saved on this device',
  writing: 'Saving on this device…',
  storageError:
    'Could not save this draft on this device. Keep the tab open and check available storage or other editors.',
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
  purgeError: 'Could not remove offline copies from this device. Clear this site’s stored data before sharing it.',
  clearError: 'Saved to the server. Could not clear the local draft. Sync again to retry.',
  offline: 'Offline',
  invalid: 'Revision verification failed. Editing is paused.',
  invalidInput: 'Edit not applied. Use complete characters and line breaks, without NUL.',
  documentLimit: (bytes: number) => 'Document exceeds the editing limit of ' + bytes + ' UTF-8 bytes.',
  patchLimit: (bytes: number) => 'Edit exceeds ' + bytes + ' UTF-8 bytes. Apply smaller changes.',
  draftLimit:
    'Draft capacity reached. This edit was not applied. Sync your changes or copy the source before continuing.',
  conflict: 'These changes overlap or the base revision changed. Review both versions before saving.',
  rejected: 'The server did not accept this edit. Review the changes before trying again.',
  saved: 'Saved version',
  local: 'Your draft',
  merged: 'Merged Markdown',
  accept: 'Use saved version',
  discardDraft: 'Discard entire draft',
  discardWarning: 'This discards all local changes, including edits outside the conflicts. Keep the saved version?',
  restartWarning: 'This clears your manual result and starts the review again with the original draft.',
  continueReview: 'Continue reviewing',
  resetChoices: 'Start over',
  resolve: 'Save merged text',
  refresh: 'Review latest changes',
  stale: 'The saved version changed during review. Your merge is still here.',
  restored: 'Your unfinished merge was restored. Review it against the latest saved version before continuing.',
  previewError: 'Preview unavailable. The source has been preserved.',
};
type Labels = typeof defaults;
type Profile = 'research' | 'docusaurus';

export interface CollaborativeResearchEditorProps {
  session: ResearchCollaboration;
  /** Send local edits after a short typing pause. Remote notifications do not use timers. */
  autoSave?: boolean;
  /** Render the center in a host shell instead of the document toolbar. */
  hideNotifications?: boolean;
  /** Preserve the host's navigation policy and unsaved work when opening a different document. */
  onOpenDocument?: (destination: ResearchNotificationLink) => void;
  notification?: ResearchNotificationLink;
  initialMode?: 'visual' | 'source' | 'preview';
  editor?: Pick<
    ResearchEditorProps,
    'labels' | 'widgets' | 'previewLabels' | 'insertions' | 'blockControls' | 'math' | 'sx'
  >;
  labels?: Partial<Labels>;
  articleLabels?: ResearchArticleProps['labels'];
  comparisonLabels?: ResearchComparisonProps['labels'];
  sourceProfile?: Profile;
}

function ArticlePreview({
  source,
  profile,
  labels,
  position,
  articleLabels,
}: {
  source: string;
  profile: Profile;
  labels: Labels;
  position: RefObject<number>;
  articleLabels?: ResearchArticleProps['labels'];
}) {
  const id = 'preview-' + useId().replace(/[^\w-]/g, '');
  const [result, setResult] = useState<{
    source: string;
    profile: Profile;
    article?: ResearchArticleIndex;
    page?: number;
  }>();
  const large = source.length > researchLimits.source;
  useEffect(() => {
    if (!large) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void createResearchArticleAsync(source, { documentId: id, signal, sourceProfile: profile }).then(
      (article) => {
        if (!signal.aborted) setResult({ source, profile, article, page: article.pageForOffset(position.current) });
      },
      () => {
        if (!signal.aborted) setResult({ source, profile });
      }
    );
    return () => controller.abort();
  }, [source, profile, id, large, position]);
  if (!large) return <ResearchDocument source={source} sourceProfile={profile} documentId={id} contents />;
  if (result?.source !== source || result.profile !== profile) return <p role="status">{labels.loading}</p>;
  const article = result.article;
  return article ? (
    <ResearchArticle
      article={article}
      labels={articleLabels}
      page={result.page}
      onPageChange={(page, anchor) => {
        position.current = (anchor ? article.headingForAnchor(anchor)?.from : undefined) ?? article.pages[page]!.from;
        setResult({ ...result, page });
      }}
    />
  ) : (
    <p role="alert">{labels.previewError}</p>
  );
}

function Review({
  session,
  state,
  labels,
  comparisonLabels,
}: {
  session: ResearchCollaboration;
  state: ResearchCollaborationState;
  labels: Labels;
  comparisonLabels?: ResearchComparisonProps['labels'];
}) {
  const [review, setReview] = useState(state);
  const [restored, setRestored] = useState(state.merged !== undefined);
  const [discard, setDiscard] = useState<'draft' | 'manual'>();
  const plan = review.mergePlan;
  const proposed = useMemo(() => plan?.compose([]), [plan]);
  const merged = state.merged ?? proposed ?? state.source!;
  const stale = review.revisionId !== state.revisionId || review.remote !== state.remote;
  const blocked = restored || stale || state.syncing || !!state.reviewError;
  const outdated = !!state.decisions && (state.decisions.revision !== review.revision || !plan);
  const manual = state.merged !== undefined && (!state.decisions || outdated);
  const picking = !!plan?.conflicts.length && proposed !== undefined && !manual;
  const choices = state.decisions?.choices ?? Array.from({ length: plan?.conflicts.length ?? 0 }, () => null);
  const incomplete = outdated || (picking && plan.conflicts.length > 1 && choices.includes(null));
  const changes = useMemo(() => comparisonRanges(review.remote!, merged), [review, merged]);
  function resolve(text: string) {
    if (session.resolve(review, text)) void session.synchronize();
  }
  return (
    <Stack spacing={1.5}>
      <Typography role="alert">{labels[state.status as 'conflict' | 'rejected']}</Typography>
      {picking && (
        <ConflictPicker
          key={review.revisionId}
          plan={plan}
          labels={labels}
          comparisonLabels={comparisonLabels}
          disabled={blocked}
          choices={choices}
          onChoose={(next, text) => session.updateMerge(text, { revision: review.revision!, choices: next })}
        />
      )}
      {outdated && !blocked && <Button onClick={() => session.updateMerge(merged)}>{labels.manualMerge}</Button>}
      {manual && !!plan?.conflicts.length && proposed !== undefined && (
        <Button disabled={blocked} onClick={() => setDiscard('manual')}>
          {labels.restart}
        </Button>
      )}
      <details open={!picking}>
        <summary>{labels.showComparison}</summary>
        <ResearchComparison
          before={review.remote!}
          after={merged}
          changes={changes}
          labels={{ ...comparisonLabels, before: labels.saved, after: labels.result }}
        />
      </details>
      <label>
        {labels.merged}
        <textarea
          className="prism-collaboration__source"
          dir="auto"
          value={fieldValue(merged)}
          onChange={({ currentTarget }) => {
            const edit = fieldEdit(merged, currentTarget.value, currentTarget.selectionEnd);
            session.updateMerge(merged.slice(0, edit.from) + edit.patch + merged.slice(edit.to));
          }}
        />
      </label>
      {state.reviewError && <Typography role="alert">{labels[state.reviewError]}</Typography>}
      {(stale || restored) && (
        <Box role="alert">
          {stale ? labels.stale : labels.restored}{' '}
          <Button
            disabled={state.syncing || !!state.reviewError}
            onClick={() => {
              setRestored(false);
              setDiscard(undefined);
              setReview(state);
            }}
          >
            {labels.refresh}
          </Button>
        </Box>
      )}
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
        <Button disabled={blocked || incomplete} variant="contained" onClick={() => resolve(merged)}>
          {labels.resolve}
        </Button>
        <Button disabled={blocked} onClick={() => setDiscard('draft')}>
          {labels.accept}
        </Button>
      </Stack>
      {discard && !stale && (
        <ConfirmDialog
          open
          title={discard === 'draft' ? labels.accept : labels.restart}
          content={discard === 'draft' ? labels.discardWarning : labels.restartWarning}
          confirmLabel={discard === 'draft' ? labels.discardDraft : labels.resetChoices}
          cancelLabel={labels.continueReview}
          confirmColor="error"
          disabled={blocked}
          onClose={() => setDiscard(undefined)}
          onConfirm={() => {
            if (blocked) return;
            setDiscard(undefined);
            if (discard === 'draft') resolve(review.remote!);
            else session.updateMerge(undefined);
          }}
        />
      )}
    </Stack>
  );
}

function Source({
  session,
  position,
  label,
  source,
  readOnly,
}: {
  session: ResearchCollaboration;
  position: RefObject<number>;
  source: string;
  label: string;
  readOnly: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [start] = useState(() => fieldValue(source.slice(0, position.current)).length);
  useLayoutEffect(() => {
    if (start && input.current) {
      input.current.focus({ preventScroll: true });
      input.current.setSelectionRange(start, start);
    }
  }, [start]);
  const value = useMemo(() => fieldValue(source), [source]);
  useDiscussionSource(input, source, session, value);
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
        const move = (offset: number) =>
          offset < edit.from ? offset : edit.from + edit.patch.length + Math.max(0, offset - edit.to);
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
      onSelect={({ currentTarget }) => {
        position.current = sourceOffset(source, currentTarget.selectionStart);
      }}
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
  autoSave = true,
  hideNotifications = false,
  onOpenDocument,
  notification: destination,
  initialMode = 'visual',
  editor,
  labels: overrides,
  articleLabels,
  comparisonLabels,
  sourceProfile = 'research',
}: CollaborativeResearchEditorProps) {
  const labels = useMemo(() => ({ ...defaults, ...overrides }), [overrides]);
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const [mode, setMode] = useState(initialMode);
  const [comments, setComments] = useState(false);
  const [unsentComment, setUnsentComment] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [unsentSuggestion, setUnsentSuggestion] = useState(false);
  const [notification, setNotification] = useState<DiscussionLink>();
  const [approvalLink, setApprovalLink] = useState<{ version: number }>();
  const [unsentDecision, setUnsentDecision] = useState(false);
  const previewPosition = useRef(0);
  const go = useCallback(
    (link: ResearchNotificationLink) => {
      if (link.docId !== session.docId) {
        onOpenDocument?.(link);
        return;
      }
      if (link.kind === 'workflow') {
        setApprovalLink({ version: link.version });
        return;
      }
      setNotification({ threadId: link.threadId, version: link.version });
      setComments(true);
    },
    [session, onOpenDocument]
  );
  const opened = useRef<ResearchNotificationLink>(undefined);
  useEffect(() => {
    if (opened.current !== destination && destination?.docId === session.docId) go(destination);
    opened.current = destination;
  }, [destination, session, go]);
  const panelId = useId();
  const [history, setHistory] = useState(false);
  const historyPosition = useRef(0);
  const position = useRef(0);
  const [paged, setPaged] = useState(false);
  const { status, revision, pending, syncing, source } = state;
  // Stay in the active window if deleting text brings the article under
  // the single-document threshold. Swapping editors would lose focus.
  if (!paged && source && source.length > researchLimits.source) setPaged(true);
  const closed = status === 'denied' || status === 'missing';
  if (history && (closed || status === 'conflict' || status === 'rejected' || state.connection === 'disconnected'))
    setHistory(false);
  useEffect(() => session.connect(autoSave), [session, autoSave]);
  const unsaved = pending > 0;
  const maySend =
    autoSave &&
    may(state, 'edit') &&
    status === 'ready' &&
    unsaved &&
    !syncing &&
    state.storage !== 'error' &&
    state.connection !== 'connecting' &&
    state.connection !== 'disconnected';
  useEffect(() => {
    if (!maySend) return undefined;
    // Coalesce a burst without postponing delivery on every keystroke.
    const save = setTimeout(() => void session.synchronize(), 120);
    return () => clearTimeout(save);
  }, [session, maySend]);

  const protect =
    unsaved ||
    unsentDecision ||
    unsentComment ||
    unsentSuggestion ||
    state.storage === 'writing' ||
    state.storage === 'error';
  useEffect(() => {
    if (!protect || closed) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      const latest = session.getSnapshot();
      if (
        !unsentDecision &&
        !unsentSuggestion &&
        !unsentComment &&
        !latest.pending &&
        latest.storage !== 'writing' &&
        latest.storage !== 'error'
      )
        return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [session, protect, closed, unsentComment, unsentSuggestion, unsentDecision]);

  if (closed)
    return (
      <p role="alert">
        {labels[status]}
        {state.storage === 'error' && ' ' + labels.purgeError}
      </p>
    );
  const review = status === 'conflict' || status === 'rejected';
  const active = mode;
  // Background cursor reads leave the visible and announced save status alone.
  const progress = () => {
    if (state.connection === 'connecting') return labels.connecting;
    if (review) return labels.pending(pending);
    if (status !== 'ready') return labels[status];
    if (!pending) return labels.ready;
    return syncing ? labels.syncing : labels.pending(pending);
  };
  return (
    <Stack
      spacing={1.5}
      sx={{ minWidth: 0 }}
      onKeyDown={(event) => {
        if (session.discussions && !review && event.ctrlKey && event.altKey && event.key.toLowerCase() === 'm') {
          event.preventDefault();
          setComments(true);
          requestAnimationFrame(() => document.getElementById(panelId)?.querySelector('textarea')?.focus());
        }
      }}
    >
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        <Typography variant="body2" color="text.secondary" role="status" sx={{ flex: '1 1 12rem' }}>
          {state.connection === 'live' && labels.live + ' · '}
          {revision !== undefined && labels.version(revision) + ' · '}
          {progress()}
          {state.storage === 'saved' && pending > 0 && ' · ' + labels.savedLocally}
          {state.storage === 'writing' && ' · ' + labels.writing}
        </Typography>
        {source !== undefined &&
          !review &&
          (['visual', 'source', 'preview'] as const).map((option) => (
            <Button
              key={option}
              size="small"
              aria-pressed={active === option}
              variant={active === option ? 'contained' : 'text'}
              onClick={() => setMode(option)}
            >
              {option === 'source' ? labels.edit : labels[option]}
            </Button>
          ))}
        {session.suggestions && source !== undefined && !review && (
          <Button
            size="small"
            id={panelId + '-review-toggle'}
            aria-pressed={suggesting}
            aria-controls={suggesting && !comments ? panelId + '-review' : undefined}
            disabled={!suggesting && !available(state)}
            variant={suggesting ? 'outlined' : 'text'}
            onClick={() => {
              setComments(false);
              setSuggesting(!suggesting || comments);
            }}
          >
            {labels.reviewMode}
          </Button>
        )}
        {session.workflow && state.workflow && (
          <WorkflowControl
            suspended={review}
            onDocument={!protect && onOpenDocument ? go : undefined}
            api={session.workflow}
            flow={state.workflow}
            state={state}
            labels={labels}
            request={approvalLink}
            onUnsaved={setUnsentDecision}
            preview={(content) => (
              <ErrorBoundary fallback={<Typography role="alert">{labels.previewError}</Typography>}>
                <ArticlePreview
                  source={content}
                  profile={sourceProfile}
                  position={previewPosition}
                  labels={labels}
                  articleLabels={articleLabels}
                />
              </ErrorBoundary>
            )}
          />
        )}
        {!hideNotifications && session.inbox && (
          <ResearchNotificationCenter
            key={session.sessionId}
            inbox={session.inbox}
            labels={labels}
            onOpen={go}
            canOpen={(link) => link.docId === session.docId || !!onOpenDocument}
          />
        )}
        {!hideNotifications &&
          !session.inbox &&
          session.notifications &&
          status === 'ready' &&
          state.connection !== 'connecting' &&
          state.connection !== 'disconnected' && (
            <Inbox
              api={session.notifications}
              labels={labels}
              go={(link) => {
                setNotification(link);
                setComments(true);
              }}
            />
          )}
        {session.discussions && state.revision !== undefined && !review && (
          <Button
            size="small"
            aria-expanded={comments}
            id={panelId + '-toggle'}
            aria-controls={comments ? panelId : undefined}
            aria-keyshortcuts="Control+Alt+M"
            variant={comments ? 'outlined' : 'text'}
            onClick={() => setComments(!comments)}
          >
            {labels.comments}
          </Button>
        )}
        {session.hasHistory && !suggesting && state.revision !== undefined && !review && (
          <Button
            size="small"
            disabled={status !== 'ready' || state.connection === 'connecting'}
            aria-haspopup="dialog"
            onClick={() => {
              historyPosition.current = 0;
              setHistory(true);
            }}
          >
            {labels.history}
          </Button>
        )}
        <Button variant="outlined" disabled={syncing || state.connection === 'connecting'} onClick={session.refresh}>
          {labels.sync}
        </Button>
      </Stack>
      {state.workflowError && (
        <Typography variant="body2" role="alert">
          {labels.policyUnavailable}
        </Typography>
      )}
      {unsaved && state.workflow && !may(state, 'edit') && (
        <Typography role="status" variant="body2">
          {labels.protectedDraft}
        </Typography>
      )}
      {history && !review && state.connection !== 'disconnected' && (
        <RevisionDialog
          session={session}
          state={state}
          labels={labels}
          comparisonLabels={comparisonLabels}
          close={() => setHistory(false)}
          preview={(content) => (
            <ErrorBoundary fallback={<Typography role="alert">{labels.previewError}</Typography>}>
              <ArticlePreview
                source={content}
                profile={sourceProfile}
                position={historyPosition}
                labels={labels}
                articleLabels={articleLabels}
              />
            </ErrorBoundary>
          )}
        />
      )}
      {state.storage === 'error' && (
        <Typography role="alert">
          {!pending && !session.getFormulaDraft() && revision !== undefined ? labels.clearError : labels.storageError}
        </Typography>
      )}
      {state.inputError && (
        <Typography role="alert">
          {state.inputError === 'draftLimit'
            ? labels.draftLimit
            : state.inputError === 'invalidInput' || !state.limits
              ? labels.invalidInput
              : state.inputError === 'patchLimit'
                ? labels.patchLimit(state.limits.maxPatchBytes)
                : labels.documentLimit(state.limits.maxDocumentBytes)}
        </Typography>
      )}
      <DiscussionWorkspace
        session={session}
        state={state}
        labels={labels}
        open={comments && !review}
        suggesting={suggesting && !review}
        onUnsentSuggestion={setUnsentSuggestion}
        notification={notification}
        endReview={() => {
          setSuggesting(false);
          document.getElementById(panelId + '-review-toggle')?.focus();
        }}
        mode={mode}
        setMode={setMode}
        setOpen={setComments}
        onUnsaved={setUnsentComment}
        id={panelId}
      >
        {review ? (
          <Review session={session} state={state} labels={labels} comparisonLabels={comparisonLabels} />
        ) : (
          source !== undefined &&
          (active === 'preview' ? (
            <ArticlePreview
              source={source}
              profile={sourceProfile}
              labels={labels}
              position={position}
              articleLabels={articleLabels}
            />
          ) : active === 'visual' && paged ? (
            <ArticleEditor
              session={session}
              source={source}
              profile={sourceProfile}
              editor={editor}
              labels={labels}
              articleLabels={articleLabels}
              position={position}
              readOnly={state.readOnly || suggesting}
            />
          ) : active === 'visual' ? (
            <ErrorBoundary fallback={<Typography role="alert">{labels.visualError}</Typography>}>
              <ResearchEditor
                {...editor}
                collaboration={session}
                initialSource={source}
                readOnly={state.readOnly || suggesting}
              />
            </ErrorBoundary>
          ) : (
            <Source
              source={source}
              label={labels.source}
              session={session}
              readOnly={state.readOnly || suggesting}
              position={position}
            />
          ))
        )}
      </DiscussionWorkspace>
    </Stack>
  );
}

/** Use a new session per document and principal. Switching sessions also discards the review UI. */
export function CollaborativeResearchEditor(props: CollaborativeResearchEditorProps) {
  return <SessionView key={props.session.sessionId} {...props} />;
}
