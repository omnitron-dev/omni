import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { NotificationCenter, type NotificationCenterItem } from '@omnitron-dev/prism/components/alert';
import { alerts as alertApi, flows } from 'src/netron/client';
import { isAccessDenied } from 'src/utils/rpc-error';
import { useAccess } from 'src/auth/access';
import type { useAlertNotifications } from 'src/hooks/use-alert-notifications';
import { flowHref, useWorkspace } from 'src/routes/workspace';
import { FlowNotifications, useFlowNotifications } from './flow-notifications';

type Source = 'alert' | 'flow';
interface Notice extends NotificationCenterItem { source: Source }

/** Shared read receipts are independent of incident acknowledgement and flow execution. */
export function ConsoleNotifications({ alerts }: { alerts: ReturnType<typeof useAlertNotifications> }) {
  const { can, snapshot } = useAccess();
  const account = snapshot?.userId;
  const navigate = useNavigate();
  const { project, stack, invalid } = useWorkspace();
  const workspace = { project, ...(project && stack && { stack }) };
  const hasAlerts = can('OmnitronAlerts.getActiveAlerts');
  const hasFlows = !invalid && can('OmnitronFlows.notifications');
  const canVisit = can('OmnitronFlows.get');
  const canList = can('OmnitronFlows.list');
  const flow = useFlowNotifications(workspace, hasFlows ? account ?? null : null, can('OmnitronFlows.markNotificationsRead'));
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

  const operation = useRef<symbol | null>(null);
  const [busy, setBusy] = useState(false);
  const [writeFailure, setWriteFailure] = useState(false);
  const [revoked, setRevoked] = useState<Source[]>([]);
  useLayoutEffect(() => {
    operation.current = null;
    setBusy(false);
    setWriteFailure(false);
    setRevoked([]);
    return () => { operation.current = null; };
  }, [account, project, stack, hasAlerts, hasFlows, alerts.shared, flow.shared]);
  const refresh = async (all = true) => {
    if (operation.current) return;
    const token = operation.current = Symbol();
    setBusy(true);
    await Promise.all([
      hasAlerts && (all || !alerts.live) && alerts.refresh(),
      hasFlows && (all || !flow.live) && flow.refresh(),
    ]);
    if (operation.current !== token) return;
    setRevoked([]);
    setWriteFailure(false);
    setBusy(false);
    operation.current = null;
  };
  const mark = async (ids: string[]) => {
    if (!account || operation.current || !ids.length) return;
    const local: string[] = [];
    const writes: Array<{ source: Source; keys: string[] }> = [];
    for (const kind of ['alert', 'flow'] as const) {
      const requested = notices.filter(item => ids.includes(item.id) && item.source === kind && !item.read);
      if (!requested.length) continue;
      if ((kind === 'alert' ? alerts : flow).shared)
        writes.push({ source: kind, keys: requested.map(item => item.id.slice(kind.length + 1)) });
      else local.push(...requested.map(item => item.id));
    }
    if (local.length) setRead(previous => new Set([...previous, ...local]));
    if (!writes.length) return;
    const token = operation.current = Symbol();
    setBusy(true);
    const results = await Promise.allSettled(writes.map(async ({ source: kind, keys }) => {
      const request = { inboxFor: account, ids: keys };
      const receipt = kind === 'alert'
        ? await alertApi.markNotificationsRead(request)
        : await flows.markNotificationsRead({ ...request, workspace });
      if (!Array.isArray(receipt?.ids) || receipt.ids.length !== keys.length || keys.some((key, index) => key !== receipt.ids[index]))
        throw Error('Unconfirmed read');
    }));
    if (operation.current !== token) return;
    const denied = writes.filter((_, index) => {
      const result = results[index]!;
      return result.status === 'rejected' && isAccessDenied(result.reason);
    });
    if (denied.length) setRevoked(denied.map(write => write.source));
    setWriteFailure(results.some(result => result.status === 'rejected'));
    // Even an uncertain reply may have committed. Do not resubmit it. Read
    // the authoritative projection, including concurrently arriving rows.
    await Promise.all(writes.map(write => (write.source === 'alert' ? alerts : flow).refresh()));
    if (operation.current !== token) return;
    setBusy(false);
    operation.current = null;
  };
  const notices: Notice[] = [];
  if (alertRows && !alerts.error && !revoked.includes('alert')) {
    for (const item of alertRows.items) {
      const id = 'alert:' + item.id;
      notices.push({
        id,
        source: 'alert',
        title: item.ruleName,
        body: item.message,
        detail: [item.severity.toUpperCase(), 'Alert', item.node, item.acknowledged && 'Acknowledged'].filter(Boolean).join(' · '),
        read: alerts.shared ? item.inboxRead === true : alertRows.baseline.has(item.id) || read.has(id),
        createdAt: Date.parse(item.firedAt),
        href: '/alerts#firing',
      });
    }
  }
  if (flowRows && !flow.error && !revoked.includes('flow')) {
    for (const item of flowRows.recent) {
      const id = 'flow:' + item.id;
      notices.push({
        id,
        source: 'flow',
        title: item.title,
        detail: ['Flow', project ?? 'Controller', stack].filter(Boolean).join(' · '),
        read: flow.shared ? item.inboxRead === true : read.has(id),
        createdAt: item.at,
        openable: canVisit || canList,
        ...(canVisit || canList ? { href: flowHref(workspace, canVisit ? { flow: item.flowId } : {}) } : {}),
      });
    }
  }
  if (!hasFlows && !hasAlerts) return null;
  const scoped = notices.filter(item => !selected || selected === item.source);
  const visible = scoped.filter(item => !unreadOnly || !item.read).sort((a, b) => b.createdAt - a.createdAt);
  const manual = (hasAlerts && !alerts.live) || (hasFlows && !flow.live);
  const local = (hasAlerts && !alerts.shared) || (hasFlows && !flow.shared);
  const failures = [hasAlerts && alerts.error && 'Firing alerts', hasFlows && flow.error && 'Flow notifications'].filter(Boolean);
  const loading = (hasAlerts && alerts.loading) || (hasFlows && flow.loading);
  const unread = (items: Notice[]) => items.filter(item => !item.read).length;

  return (
    <>
      <NotificationCenter
        open={open}
        onOpenChange={next => {
          setOpen(next);
          if (next && manual) void refresh(false);
        }}
        busy={busy}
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
        {...((failures.length > 0 || writeFailure) && {
          error: failures.length ? failures.join(' and ') + ' unavailable. Only verified results are shown.'
            : 'Read status could not be confirmed. Refresh to check before marking again.',
          onRetry: () => void refresh(),
        })}
        onMarkRead={id => void mark([id])}
        onMarkAllRead={() => void mark(visible.map(item => item.id))}
        onOpenItem={id => {
          const item = visible.find(entry => entry.id === id);
          if (!item?.href) return;
          void mark([id]);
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
        footer={<>
          <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Button size="small" disabled={busy} onClick={() => void refresh()}>Refresh notifications</Button>
            <Typography variant="caption" color="text.secondary">{manual ? 'Manual updates' : 'Live updates'}</Typography>
          </Box>
          <Typography variant="caption" component="p" color="text.secondary" sx={{ mt: 1 }}>
          {local ? 'Sources without account sync keep read status in this tab. ' : 'Read status syncs across your devices. '}{hasAlerts && 'Reading never acknowledges an alert. Firing alerts span all workspaces. '}
          {hasAlerts && alertRows && !alerts.error && alertRows.items.length === 100 && 'Showing the latest 100 firing alerts. '}
          {hasFlows && (flow.shared || flowRows?.clipped ? 'Latest 64 flow messages in this workspace.' : 'Flow messages since entering this workspace.')}
        </Typography></>}
      />
      {flowRows && !flow.error && !revoked.includes('flow') && <FlowNotifications
        key={JSON.stringify([project, stack, canVisit, canList])}
        workspace={workspace}
        batch={flowRows.items}
        recent={flowRows.recent}
        inboxOpen={open}
        onRead={ids => mark(ids.map(id => 'flow:' + id))}
      />}
    </>
  );
}
