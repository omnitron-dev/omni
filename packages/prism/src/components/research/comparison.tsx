'use client';

import { Fragment, useId, useMemo, useState, type ReactNode } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { matches, split, type ResearchChange } from './changes.js';

const defaults = {
  title: 'Document changes',
  before: 'Before',
  after: 'After',
  previous: 'Previous change',
  next: 'Next change',
  parallel: 'Side by side',
  inline: 'Inline',
  endOfChange: 'No further changes on this side',
  unchanged: 'No changes',
  invalid: 'The changes do not match these revisions.',
  previousPart: 'Previous part',
  nextPart: 'Next part',
  position: (index: number, total: number) => `Change ${index} of ${total}`,
  part: (index: number, total: number) => `Part ${index} of ${total}`,
};

export interface ResearchComparisonProps {
  before: string;
  after: string;
  /** Ordered, disjoint edits. All intervening text must match. */
  changes: readonly ResearchChange[];
  labels?: Partial<typeof defaults>;
  /** Initial zero-based change when navigation is uncontrolled. Read only on mount. */
  initialChangeIndex?: number;
  /** Controlled zero-based change. Paging within that change remains local. */
  changeIndex?: number;
  /** User navigation requests only. Changing layout, paging or receiving new props does not emit. */
  onChangeIndexChange?: (index: number, change: ResearchChange) => void;
  /** Actions receive the full original UTF-16 ranges, even on a later page of a long edit. */
  renderChangeActions?: (change: ResearchChange, index: number) => ReactNode;
  defaultLayout?: 'inline' | 'parallel';
}

const pageSize = 2048;
const context = 128;
function excerpt(text: string, start: number, end: number, page: number) {
  // Use the same boundary on both pages, even when it bisects CRLF or a surrogate pair.
  const edge = (at: number) => (split(text, at) ? at - 1 : at);
  const from = edge(Math.min(end, start + page * pageSize));
  const to = edge(Math.min(end, start + (page + 1) * pageSize));
  return text.slice(from, to);
}

/** Review one supplied change at a time without interpreting the source as markup. */
export function ResearchComparison({
  before,
  after,
  changes,
  labels,
  defaultLayout = 'parallel',
  initialChangeIndex = 0,
  changeIndex,
  onChangeIndexChange,
  renderChangeActions,
}: ResearchComparisonProps) {
  const t = { ...defaults, ...labels };
  const id = useId();
  const [layout, setLayout] = useState(defaultLayout);
  const [{ index, page }, setPosition] = useState({ index: changeIndex ?? initialChangeIndex, page: 0 });
  const valid = useMemo(() => matches(before, after, changes), [before, after, changes]);
  if (!valid) return <p role="alert">{t.invalid}</p>;
  if (!changes.length) return <p role="status">{t.unchanged}</p>;
  const requested = changeIndex ?? index;
  const at = Number.isSafeInteger(requested) ? Math.max(0, Math.min(requested, changes.length - 1)) : 0;
  // Forget the old page only once a controlled move is accepted. Keep the navigation buttons mounted.
  if (index !== at) setPosition({ index: at, page: 0 });
  const change = changes[at]!;
  const { fromA, toA, fromB, toB } = change;
  const pages = Math.ceil(Math.max(toA - fromA, toB - fromB) / pageSize);
  const part = index === at ? Math.min(page, pages - 1) : 0;
  const left = excerpt(before, fromA, toA, part);
  const right = excerpt(after, fromB, toB, part);
  const prev = changes[at - 1]?.toA ?? 0;
  const next = changes[at + 1]?.fromA ?? before.length;
  const a = Math.max(prev, fromA - context);
  const b = Math.min(next, toA + context);
  const prefix = part ? '…' : (a ? '…' : '') + before.slice(split(before, a) ? a + 1 : a, fromA);
  const suffix =
    part < pages - 1 ? '…' : before.slice(toA, split(before, b) ? b - 1 : b) + (b < before.length ? '…' : '');
  const parallel = layout === 'parallel';
  const removed = left && (
    <Box component="del" aria-label={t.before}>
      {left}
    </Box>
  );
  const added = right && (
    <Box component="ins" aria-label={t.after}>
      {right}
    </Box>
  );
  const column = (label: string, content: ReactNode) => (
    <div>
      <Typography variant="caption">{label}</Typography>
      {part > 0 && !content ? (
        <Typography component="p" variant="body2" color="text.secondary">
          {t.endOfChange}
        </Typography>
      ) : (
        <pre>
          <code>
            {prefix}
            {content}
            {suffix}
          </code>
        </pre>
      )}
    </div>
  );
  const move = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= changes.length) return;
    if (changeIndex === undefined) setPosition({ index: nextIndex, page: 0 });
    onChangeIndexChange?.(nextIndex, changes[nextIndex]!);
  };
  const movePart = (nextPart: number) => {
    if (nextPart >= 0 && nextPart < pages) setPosition({ index: at, page: nextPart });
  };
  return (
    <Box
      component="section"
      aria-label={t.title}
      sx={{
        minWidth: 0,
        containerType: 'inline-size',
        '& button[aria-disabled=true]': { color: 'text.disabled', cursor: 'default' },
      }}
    >
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button aria-controls={id} aria-disabled={at === 0} onClick={() => move(at - 1)}>
          {t.previous}
        </Button>
        <Typography component="span" role="status" aria-atomic="true">
          {t.position(at + 1, changes.length)}
          {pages > 1 && ` · ${t.part(part + 1, pages)}`}
        </Typography>
        <Button aria-controls={id} aria-disabled={at + 1 === changes.length} onClick={() => move(at + 1)}>
          {t.next}
        </Button>
        <Button aria-controls={id} aria-pressed={parallel} onClick={() => setLayout(parallel ? 'inline' : 'parallel')}>
          {t.parallel}
        </Button>
        {pages > 1 && (
          <>
            <Button aria-controls={id} aria-disabled={!part} onClick={() => movePart(part - 1)}>
              {t.previousPart}
            </Button>
            <Button aria-controls={id} aria-disabled={part + 1 === pages} onClick={() => movePart(part + 1)}>
              {t.nextPart}
            </Button>
          </>
        )}
      </Box>
      <Box
        id={id}
        sx={{
          display: 'grid',
          gap: 1,
          gridTemplateColumns: 'minmax(0,1fr)',
          '@container (min-width: 40rem)': {
            gridTemplateColumns: parallel ? 'repeat(2,minmax(0,1fr))' : 'minmax(0,1fr)',
          },
          '& pre': {
            m: 0,
            p: 1.5,
            bgcolor: 'background.paper',
            color: 'text.primary',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            border: 1,
            borderColor: 'divider',
            borderRadius: 1,
          },
          '& del, & ins': {
            color: 'inherit',
            textDecorationThickness: '2px',
            borderRadius: 0.5,
            boxDecorationBreak: 'clone',
          },
          '& del': {
            backgroundColor: (theme) =>
              `color-mix(in srgb, ${(theme.vars ?? theme).palette.error.main} 18%, transparent)`,
          },
          '& ins': {
            backgroundColor: (theme) =>
              `color-mix(in srgb, ${(theme.vars ?? theme).palette.success.main} 18%, transparent)`,
          },
        }}
      >
        {parallel ? (
          <>
            {column(t.before, removed)}
            {column(t.after, added)}
          </>
        ) : (
          column(
            t.inline,
            <>
              {removed}
              {added}
            </>
          )
        )}
      </Box>
      {renderChangeActions && <Fragment key={at}>{renderChangeActions(change, at)}</Fragment>}
    </Box>
  );
}
