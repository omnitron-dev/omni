import { useEffect, useRef } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import Button from '@mui/material/Button';
import { SnackbarProvider, useSnackbar } from '@omnitron-dev/prism/components/snackbar';
import type { FlowNotificationPage, FlowWorkspace } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { flows } from 'src/netron/client';
import { flowHref } from 'src/routes/workspace';

const position = { vertical: 'top', horizontal: 'right' } as const;
const recentLimit = 64;
interface FlowReading extends FlowNotificationPage {
  recent: FlowNotificationPage['items'];
  clipped: boolean;
}

/** Cursor, toast batch and inbox are accepted or discarded together by PollRunner. */
export function useFlowNotifications(workspace: FlowWorkspace, enabled: boolean) {
  return usePolledResource<FlowReading>(
    async previous => {
      const page = await flows.notifications({
        workspace,
        ...(previous && { after: previous.cursor }),
        limit: 32,
      });
      // Without an "after" the ledger establishes the starting point only.
      const items = previous ? page.items.filter(item => item.sequence > previous.cursor) : [];
      const recent = [...(previous?.recent ?? []), ...items];
      return {
        cursor: page.cursor,
        items,
        recent: recent.slice(-recentLimit),
        clipped: !!previous?.clipped || recent.length > recentLimit,
      };
    },
    { enabled, intervalMs: 5000, resourceKey: JSON.stringify([workspace.project, workspace.stack]) }
  );
}

interface BatchProps {
  workspace: FlowWorkspace;
  batch: FlowNotificationPage['items'];
  inboxOpen: boolean;
  onRead: (ids: string[]) => void;
}

function Announce({ workspace, batch, onRead, inboxOpen }: BatchProps) {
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
  }, [batch, can, inboxOpen, onRead, snackbar, workspace]);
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
