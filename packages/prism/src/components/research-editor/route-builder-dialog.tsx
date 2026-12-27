'use client';

import { useRef, useState } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import { ReviewDialog } from '../confirm-dialog/review-dialog.js';
import { designError, trimmedRoute, type DesignLabels } from './route-design.js';
import { ResearchRouteBuilder } from './route-builder.js';
import type { ResearchWorkflow, ResearchWorkflowState, ResearchRouteDefinition } from './workflow.js';

export type RouteDraft = {
  version: string;
  value: ResearchRouteDefinition;
  problem?: 'unknown' | 'conflict';
};

export function RouteBuilderDialog({
  draft,
  change,
  flow,
  api,
  labels: l,
  disabled,
  open,
  close,
  saved,
}: {
  draft: RouteDraft;
  change: (draft: RouteDraft | undefined) => void;
  flow: Pick<ResearchWorkflowState, 'designer' | 'templates' | 'reviewTools'>;
  api: Pick<ResearchWorkflow, 'createTemplate'>;
  labels: DesignLabels;
  disabled: boolean;
  open: boolean;
  close: () => void;
  saved: (id: string) => void;
}) {
  const busy = useRef(false);
  const [sending, send] = useState(false);
  const designer = flow.designer;
  const existing = flow.templates?.map((t) => t.label) ?? [];
  const uncertain = draft.problem === 'unknown';
  const stale = draft.problem === 'conflict' || draft.version !== designer?.version;
  const blocked = sending || disabled || !designer;
  const canSave = !blocked && (uncertain || (!stale && !designError(draft.value, designer, existing, l)));
  async function save() {
    if (!canSave || busy.current) return;
    busy.current = true;
    send(true);
    try {
      const receipt = await api.createTemplate(draft.version, trimmedRoute(draft.value));
      if (receipt.success) saved(receipt.templateId);
      else change({ ...draft, problem: 'conflict' });
    } catch {
      change({ ...draft, problem: 'unknown' });
    } finally {
      busy.current = false;
      send(false);
    }
  }
  return (
    <ReviewDialog
      open={open}
      title={l.createRoute}
      maxWidth="md"
      onClose={sending ? undefined : close}
      actions={
        <>
          <Button disabled={sending} onClick={() => change(undefined)}>
            {l.discardRoute}
          </Button>
          {!uncertain && stale && designer ? (
            <Button disabled={blocked} onClick={() => change({ value: draft.value, version: designer.version })}>
              {l.checkRoutes}
            </Button>
          ) : (
            <Button variant="contained" disabled={!canSave} onClick={() => void save()}>
              {sending ? l.savingRoute : uncertain ? l.retryRoute : l.saveRoute}
            </Button>
          )}
        </>
      }
    >
      <Stack spacing={1.5}>
        {!designer ? (
          <Typography role="alert">{l.designUnavailable}</Typography>
        ) : (
          <>
            {(uncertain || stale) && (
              <Typography role="alert" color="warning.main">
                {uncertain ? l.unknownSave : l.templateConflict}
                {!uncertain && <BoxList labels={existing} />}
              </Typography>
            )}
            <ResearchRouteBuilder
              branching={!!flow.reviewTools?.branching}
              nestedBranching={!!flow.reviewTools?.nestedBranching}
              designer={designer}
              labels={l}
              value={draft.value}
              existing={existing}
              disabled={blocked || uncertain}
              onChange={(value) => change({ ...draft, value })}
            />
          </>
        )}
      </Stack>
    </ReviewDialog>
  );
}

function BoxList({ labels }: { labels: string[] }) {
  return <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{labels.join(' · ')}</span>;
}
