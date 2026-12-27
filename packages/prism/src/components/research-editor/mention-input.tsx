'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Box, Typography } from '@mui/material';
import { validComment } from './discussions.js';
import { mentionBoundary, validMentions, type ResearchMention, type ResearchNotifications } from './notifications.js';
import { fieldEdit } from './source-input.js';
import { useReviewPage } from './use-review-page.js';

export const mentionLabels = {
  mention: 'Mention coauthor',
  directory: 'Coauthors',
  noMatch: 'No matching coauthors',
  finding: 'Finding coauthors…',
  unavailableNames: 'Could not load coauthors.',
  tooLong: 'Not enough room for this mention.',
  selectedMentions: (names: string) => 'Will notify ' + names,
};
export interface CommentText {
  body: string;
  mentions?: readonly ResearchMention[];
}

export function MentionText({ item }: { item: CommentText }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const { userId, from, to } of item.mentions ?? []) {
    parts.push(
      item.body.slice(end, from),
      <Box component="mark" key={from} sx={{ color: 'primary.main', bgcolor: 'action.selected', borderRadius: 0.5 }}>
        <bdi>@{userId}</bdi>
      </Box>
    );
    end = to;
  }
  return (
    <>
      {parts}
      {item.body.slice(end)}
    </>
  );
}

type Range = { from: number; to: number };
type Lookup = Range & { query: string };
const loadTargets = (api: ResearchNotifications, target?: Lookup) =>
  target ? api.targets(target.query) : Promise.resolve(null);

/** Edits through a mention turn it back into ordinary text. Never infer the recipient from its spelling. */
export function shiftMentions(value: CommentText, body: string, caret: number, before?: Range): ResearchMention[] {
  if (!value.mentions?.length) return [];
  const { from, to, patch } = fieldEdit(value.body, body, caret, before);
  const delta = patch.length - (to - from);
  return value.mentions.flatMap((item) => {
    const moved =
      item.to <= from ? item : item.from >= to ? { ...item, from: item.from + delta, to: item.to + delta } : undefined;
    return moved && validMentions(body, [moved]) ? [moved] : [];
  });
}

export function MentionInput({
  api,
  value,
  label,
  revisionId,
  labels: l,
  onChange,
  readOnly,
  post,
}: {
  api?: ResearchNotifications;
  value: CommentText;
  label: string;
  revisionId?: string;
  labels: typeof mentionLabels;
  onChange: (next: CommentText) => void;
  readOnly: boolean;
  post: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const previous = useRef<Range | undefined>(undefined);
  const restore = useRef<number | undefined>(undefined);
  const [target, setTarget] = useState<Lookup>();
  const [index, highlight] = useState(0);
  const list = useId();
  const { page, failed } = useReviewPage(
    api,
    target,
    target && revisionId && !readOnly ? revisionId : undefined,
    loadTargets
  );
  const options = page?.targets ?? [];
  const active = options[index];
  const visible = !!api && !!target && !!revisionId && !readOnly;
  useEffect(() => {
    const field = input.current;
    if (!field) return undefined;
    const remember = () => {
      previous.current = { from: field.selectionStart, to: field.selectionEnd };
    };
    field.addEventListener('beforeinput', remember);
    return () => field.removeEventListener('beforeinput', remember);
  }, []);
  useLayoutEffect(() => {
    if (restore.current === undefined) return;
    input.current?.focus();
    input.current?.setSelectionRange(restore.current, restore.current);
    restore.current = undefined;
  }, [value]);
  function change(body: string, caret: number, selection?: Range, add?: ResearchMention) {
    const mentions = shiftMentions(value, body, caret, selection);
    if (add) mentions.push(add);
    mentions.sort((a, b) => a.from - b.from);
    if (!validMentions(body, mentions)) return;
    onChange({ body, ...(mentions.length && { mentions }) });
    const prefix = body.slice(0, caret);
    const match = /@([^\s@\p{Cc}\p{Cf}]{0,256})$/u.exec(prefix);
    setTarget(
      api && mentions.length < 16 && match && mentionBoundary(body.slice(0, match.index))
        ? { from: match.index, to: caret, query: match[1]! }
        : undefined
    );
    highlight(0);
  }
  function splice(range: Range, text: string, userId?: string) {
    const { from, to } = range;
    const body = value.body.slice(0, from) + text + value.body.slice(to);
    if (body.length > 4000) return;
    restore.current = from + text.length;
    change(body, restore.current, range, userId ? { from, to: from + userId.length + 1, userId } : undefined);
  }
  function choose(userId: string) {
    if (!target || value.body.slice(target.from, target.to) !== '@' + target.query) return;
    splice(target, '@' + userId + ' ', userId);
  }
  return (
    <Box>
      <textarea
        className="prism-collaboration__source"
        rows={3}
        maxLength={4000}
        dir="auto"
        ref={input}
        aria-label={label}
        placeholder={label}
        aria-invalid={!!value.body.trim() && !validComment(value.body)}
        aria-autocomplete={api ? 'list' : undefined}
        aria-controls={visible ? list : undefined}
        aria-activedescendant={visible && active ? list + '-' + index : undefined}
        value={value.body}
        readOnly={readOnly}
        onBlur={() => setTarget(undefined)}
        onSelect={(event) => {
          if (
            target &&
            (event.currentTarget.selectionEnd !== target.to || event.currentTarget.selectionStart !== target.to)
          )
            setTarget(undefined);
        }}
        onChange={(event) => {
          change(event.currentTarget.value, event.currentTarget.selectionEnd, previous.current);
          previous.current = undefined;
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (visible && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setTarget(undefined);
            return;
          }
          if (visible && options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            const next = (index + options.length + (e.key === 'ArrowDown' ? 1 : -1)) % options.length;
            highlight(next);
            document.getElementById(list + '-' + next)?.scrollIntoView?.({ block: 'nearest' });
            return;
          }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            post();
          } else if (visible && active && e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            choose(active.userId);
          }
        }}
      />
      {visible && (
        <Box sx={{ maxHeight: '11rem', overflow: 'auto', border: 1, borderColor: 'divider', borderRadius: 1 }}>
          <div id={list} role="listbox" aria-label={l.directory}>
            {options.map(({ userId }, i) => {
              const full = value.body.length - target.to + target.from + userId.length + 2 > 4000;
              return (
                <Box
                  key={userId}
                  role="option"
                  id={list + '-' + i}
                  aria-selected={i === index}
                  aria-disabled={full}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(userId)}
                  sx={{
                    px: 1,
                    py: 0.75,
                    cursor: full ? 'default' : 'pointer',
                    bgcolor: i === index ? 'action.selected' : undefined,
                    '&:hover': { bgcolor: 'action.hover' },
                  }}
                >
                  <bdi>@{userId}</bdi>
                  {full && ' ' + l.tooLong}
                </Box>
              );
            })}
          </div>
          {!options.length && (
            <Typography role="status" variant="caption" sx={{ p: 1 }}>
              {failed ? l.unavailableNames : page ? l.noMatch : l.finding}
            </Typography>
          )}
        </Box>
      )}
      {api && (
        <Button
          size="small"
          disabled={readOnly || !revisionId || value.body.length >= 3999 || value.mentions?.length === 16}
          onClick={() => {
            const field = input.current!;
            splice(
              { from: field.selectionEnd, to: field.selectionEnd },
              mentionBoundary(value.body.slice(0, field.selectionEnd)) ? '@' : ' @'
            );
          }}
        >
          @ {l.mention}
        </Button>
      )}
      {!!value.mentions?.length && (
        <Typography component="div" role="status" variant="caption" color="text.secondary">
          {l.selectedMentions([...new Set(value.mentions.map((m) => '@' + m.userId))].join(', '))}
        </Typography>
      )}
    </Box>
  );
}
