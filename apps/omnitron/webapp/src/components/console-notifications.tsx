import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { NotificationCenter, type NotificationCenterItem } from '@omnitron-dev/prism/components/alert';
import { useAccess } from 'src/auth/access';
import type { useAlertNotifications } from 'src/hooks/use-alert-notifications';
import { flowHref, useWorkspace } from 'src/routes/workspace';
import { FlowNotifications, useFlowNotifications } from './flow-notifications';

type Source = 'alert' | 'flow';
interface Notice extends NotificationCenterItem { source: Source }

/** One instance per signed-in account. Read state is local to this tab and only
 * covers retained rows. It never acknowledges an incident or runs a flow. */
export function ConsoleNotifications({ alerts }: { alerts: ReturnType<typeof useAlertNotifications> }) {
  const { can } = useAccess();
  const navigate = useNavigate();
  const { project, stack, invalid } = useWorkspace();
  const workspace = { project, ...(project && stack && { stack }) };
  const hasAlerts = can('OmnitronAlerts.getActiveAlerts');
  const hasFlows = !invalid && can('OmnitronFlows.notifications');
  const canVisit = can('OmnitronFlows.get');
  const canList = can('OmnitronFlows.list');
  const flow = useFlowNotifications(workspace, hasFlows);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [read, setRead] = useState<ReadonlySet<string>>(() => new Set());
  const selected = hasAlerts && hasFlows ? source : null;
  const alertRows = hasAlerts ? alerts.data : null;
  const flowRows = hasFlows ? flow.data : null;

  // Discard receipts for resolved, evicted or revoked rows. A late workspace
  // response cannot repopulate flowRows because its reader has retired.
  useEffect(() => {
    const retained = new Set<string>([
      ...(alertRows?.items.map(item => 'alert:' + item.id) ?? []),
      ...(flowRows?.recent.map(item => 'flow:' + item.id) ?? []),
    ]);
    setRead(previous => {
      if (!previous.size) return previous;
      const keep = [...previous].filter(id => retained.has(id));
      return keep.length === previous.size ? previous : new Set(keep);
    });
  }, [alertRows, flowRows]);

  const notices: Notice[] = [];
  if (alertRows && !alerts.error) {
    for (const item of alertRows.items) {
      const id = 'alert:' + item.id;
      notices.push({
        id,
        source: 'alert',
        title: item.ruleName,
        body: item.message,
        detail: [item.severity.toUpperCase(), 'Alert', item.node, item.acknowledged && 'Acknowledged'].filter(Boolean).join(' · '),
        read: alertRows.baseline.has(item.id) || read.has(id),
        createdAt: Date.parse(item.firedAt),
        href: '/alerts#firing',
      });
    }
  }
  if (flowRows && !flow.error) {
    for (const item of flowRows.recent) {
      const id = 'flow:' + item.id;
      notices.push({
        id,
        source: 'flow',
        title: item.title,
        detail: ['Flow', project ?? 'Controller', stack].filter(Boolean).join(' · '),
        read: read.has(id),
        createdAt: item.at,
        openable: canVisit || canList,
        ...(canVisit || canList ? { href: flowHref(workspace, canVisit ? { flow: item.flowId } : {}) } : {}),
      });
    }
  }
  if (!hasFlows && !hasAlerts) return null;
  const scoped = notices.filter(item => !selected || selected === item.source);
  const visible = scoped.filter(item => !unreadOnly || !item.read).sort((a, b) => b.createdAt - a.createdAt);
  const mark = (ids: string[]) => setRead(previous => new Set([...previous, ...ids]));
  const failures = [hasAlerts && alerts.error && 'Firing alerts', hasFlows && flow.error && 'Flow notifications'].filter(Boolean);
  const loading = (hasAlerts && alerts.loading) || (hasFlows && flow.loading);
  const unread = (items: Notice[]) => items.filter(item => !item.read).length;

  return (
    <>
      <NotificationCenter
        open={open}
        onOpenChange={setOpen}
        items={visible}
        unreadOnly={unreadOnly}
        onUnreadOnlyChange={setUnreadOnly}
        unreadCount={unread(notices)}
        labels={{
          markAllRead: 'Mark visible as read',
          empty: 'No current notifications in this view.',
          emptyUnread: 'No unread notifications in this view.',
        }}
        loading={loading && !notices.length}
        {...(failures.length > 0 && {
          error: failures.join(' and ') + ' unavailable. Only verified results are shown.',
          onRetry: () => {
            if (hasAlerts && alerts.error) void alerts.refresh();
            if (hasFlows && flow.error) void flow.refresh();
          },
        })}
        onMarkRead={id => mark([id])}
        onMarkAllRead={() => mark(visible.map(item => item.id))}
        onOpenItem={id => {
          const item = visible.find(entry => entry.id === id);
          if (!item?.href) return;
          mark([id]);
          setOpen(false);
          void navigate(item.href);
        }}
        extraFilters={hasAlerts && hasFlows && (
          <Box role="group" aria-label="Notification sources" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
            {([null, 'alert', 'flow'] as const).map(value => (
              <Button key={value ?? 'all'} size="small" color="inherit" aria-pressed={selected === value}
                sx={{ bgcolor: selected === value ? 'action.selected' : 'transparent' }}
                onClick={() => setSource(value)}>
                {value === null ? 'All sources' : value === 'alert' ? 'Alerts' : 'Flows'}
                {value && ' (' + unread(notices.filter(item => item.source === value)) + ')'}
              </Button>
            ))}
          </Box>
        )}
        footer={<Typography variant="caption" component="p" color="text.secondary" sx={{ mt: 1 }}>
          Read status is local to this tab. {hasAlerts && 'Reading never acknowledges an alert. Firing alerts span all workspaces. '}
          {hasAlerts && alertRows && !alerts.error && alertRows.items.length === 100 && 'Showing the latest 100 firing alerts. '}
          {hasFlows && (flowRows?.clipped ? 'Latest 64 flow messages in this workspace.' : 'Flow messages since entering this workspace.')}
        </Typography>}
      />
      {flowRows && !flow.error && <FlowNotifications
        key={JSON.stringify([project, stack, canVisit, canList])}
        workspace={workspace}
        batch={flowRows.items}
        inboxOpen={open}
        onRead={ids => mark(ids.map(id => 'flow:' + id))}
      />}
    </>
  );
}
