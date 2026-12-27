import { useEffect, useRef } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import Button from '@mui/material/Button';
import { SnackbarProvider, useSnackbar } from '@omnitron-dev/prism/components/snackbar';
import type { FlowNotificationPage, FlowWorkspace } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { useInboxResource } from 'src/hooks/use-inbox-resource';
import { flows } from 'src/netron/client';
import { flowHref } from 'src/routes/workspace';

const position = { vertical: 'top', horizontal: 'right' } as const;
const recentLimit = 64;
interface FlowReading extends FlowNotificationPage {
  recent: FlowNotificationPage['items'];
  clipped: boolean;
}

/** Cursor, toast batch and inbox are accepted or discarded together by PollRunner. */
export function useFlowNotifications(workspace: FlowWorkspace, reader: string | null, shared: boolean) {
  return useInboxResource<FlowReading>(
    'flow', reader, shared,
    async previous => {
      const page = shared && reader
        ? await flows.notifications({ workspace, inboxFor: reader })
        : await flows.notifications({ workspace, ...(previous && { after: previous.cursor }), limit: 32 });
      if (shared && page.items.some(item => typeof item.inboxRead !== 'boolean')) throw Error('Missing flow read state');
      // Without an "after" the ledger establishes the starting point only.
      const items = previous ? page.items.filter(item => item.sequence > previous.cursor) : [];
      if (shared) return { cursor: page.cursor, items: items.filter(item => !item.inboxRead), recent: page.items, clipped: page.items.length === recentLimit };
      const recent = [...(previous?.recent ?? []), ...items];
      return {
        cursor: page.cursor,
        items,
        recent: recent.slice(-recentLimit),
        clipped: !!previous?.clipped || recent.length > recentLimit,
      };
    },
    JSON.stringify([workspace.project, workspace.stack])
  );
}

interface BatchProps {
  workspace: FlowWorkspace;
  batch: FlowNotificationPage['items'];
  recent: FlowNotificationPage['items'];
  inboxOpen: boolean;
  onRead: (ids: string[]) => void;
}

function Announce({ workspace, batch, recent, onRead, inboxOpen }: BatchProps) {
  const { can } = useAccess();
  const announced = useRef<BatchProps['batch'] | null>(null);
  const snackbar = useSnackbar();
  useEffect(() => {
    if (inboxOpen) {
      // A toast above an open inbox can cover its close button on a phone.
      announced.current = batch;
      snackbar.close();
      return;
    }
    // A receipt from another session can arrive while a toast is visible.
    // Retire the stale link even when no newer item needs announcing.
    if (!batch.length && announced.current?.some(item =>
      !recent.some(row => row.id === item.id && !row.inboxRead))) {
      announced.current = null;
      snackbar.close();
    }
    if (!batch.length || announced.current === batch) return;
    announced.current = batch;
    const first = batch[0]!;
    const openSingle = batch.every(item => item.flowId === first.flowId) && can('OmnitronFlows.get');
    const titles = batch.slice(0, 3).map(item => item.title).join(' · ');
    snackbar.info(titles + (batch.length > 3 ? ' · +' + (batch.length - 3) : ''), {
      key: first.id,
      ...((openSingle || can('OmnitronFlows.list')) && {
        action: (
          <Button
            size="small"
            color="inherit"
            component={RouterLink}
            to={flowHref(workspace, openSingle ? { flow: first.flowId } : {})}
            onClick={() => onRead(batch.slice(0, 3).map(item => item.id))}
          >
            {openSingle ? 'Open flow' : 'Open flows'}
          </Button>
        ),
      }),
    });
  }, [batch, can, inboxOpen, onRead, recent, snackbar, workspace]);
  return null;
}

/** A workspace or permission change also retires any currently visible toast. */
export function FlowNotifications(props: BatchProps) {
  return (
    <SnackbarProvider defaultPosition={position}>
      <Announce {...props} />
    </SnackbarProvider>
  );
}
