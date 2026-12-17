import { Can, useAccess } from 'src/auth/access';
import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import Box from '@mui/material/Box';
import Grid from '@mui/material/Grid';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Typography from '@mui/material/Typography';
import Stack from '@mui/material/Stack';
import Chip from '@mui/material/Chip';
import Button from '@mui/material/Button';
import Link from '@mui/material/Link';
import IconButton from '@mui/material/IconButton';
import Switch from '@mui/material/Switch';
import Tooltip from '@mui/material/Tooltip';
import Badge from '@mui/material/Badge';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormControlLabel from '@mui/material/FormControlLabel';
import CircularProgress from '@mui/material/CircularProgress';
import { alpha } from '@mui/material/styles';

import { AlertIcon, PlusIcon, RefreshIcon, CheckIcon, EditIcon, DeleteIcon } from 'src/assets/icons';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ConfirmDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { alerts } from 'src/netron/client';
import { timeAgo } from 'src/utils/formatters';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import {
  ALERT_EXPRESSION_HELP,
  ALERT_SEVERITIES,
  readAlertRuleFields,
  type AlertRuleFields,
} from '@omnitron-dev/omnitron/alerts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Shapes come from the daemon's DTO module — the page used to declare its
// own, and they had drifted: it invented rule types ('threshold' | 'anomaly' |
// 'absence' | 'composite') the server has never accepted (it takes
// 'metric' | 'log' | 'health'), so every rule created here was rejected.
type AlertRule = import('@omnitron-dev/omnitron/dto/services').AlertRule;
type AlertEvent = import('@omnitron-dev/omnitron/dto/services').AlertEvent;
type ActiveAlert = import('@omnitron-dev/omnitron/dto/services').ActiveAlert;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ACTIVE_ALERT_LIMIT = 100;
const HISTORY_PAGE_SIZE = 5;
const DELIVERY_DRILL = 'TEST: Omnitron critical delivery drill';

const SEVERITY_COLORS: Record<string, 'error' | 'warning' | 'info'> = {
  critical: 'error',
  warning: 'warning',
  info: 'info',
};

// ---------------------------------------------------------------------------
// Alert Rule Dialog — a new rule, or a change to one
// ---------------------------------------------------------------------------

interface AlertRuleDialogProps {
  open: boolean;
  /** The rule to change; absent, a new one. */
  rule: AlertRule | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * One form for both. Checked by `readAlertRuleFields` — the function the
 * daemon runs on the same fields — so the form refuses what the daemon would,
 * with the same words. What a rule watches is read off its expression; the
 * type used to be chosen here, beside the expression that already said it,
 * and could be `log`, which the grammar has no form for.
 */
function AlertRuleDialog({ open, rule, onClose, onSaved }: AlertRuleDialogProps) {
  const [name, setName] = useState('');
  const [expression, setExpression] = useState('');
  const [severity, setSeverity] = useState<AlertRule['severity']>('warning');
  const [wait, setWait] = useState('');
  const [summary, setSummary] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A rule opened for editing fills the form; a new one empties it.
  useEffect(() => {
    if (!open) return;
    setName(rule?.name ?? '');
    setExpression(rule?.expression ?? '');
    setSeverity(rule?.severity ?? 'warning');
    setWait(rule?.forDuration ? String(rule.forDuration) : '');
    setSummary(rule?.summary ?? '');
    setEnabled(rule?.enabled ?? true);
    setError(null);
  }, [open, rule]);

  const handleSubmit = async () => {
    const { fields, problems } = readAlertRuleFields(
      {
        name,
        expression,
        severity,
        forDuration: wait.trim() === '' ? null : Number(wait),
        summary,
        enabled,
      },
      false,
    );
    if (problems.length > 0) {
      setError(problems.join('; '));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const checked = fields as AlertRuleFields;
      if (rule) await alerts.updateRule({ id: rule.id, ...checked });
      else await alerts.createRule(checked);
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message ?? 'Failed to save the rule');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{rule ? 'Edit Alert Rule' : 'New Alert Rule'}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}
          <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} fullWidth required size="small" />
          <TextField
            label="Expression"
            value={expression}
            onChange={(e) => setExpression(e.target.value)}
            fullWidth
            required
            size="small"
            placeholder="e.g. app.main.cpu > 90"
            helperText={`Supported forms: ${ALERT_EXPRESSION_HELP}`}
          />
          <TextField
            label="Severity"
            value={severity}
            onChange={(e) => setSeverity(e.target.value as AlertRule['severity'])}
            select
            fullWidth
            size="small"
          >
            {[...ALERT_SEVERITIES].reverse().map((s) => (
              <MenuItem key={s} value={s} sx={{ textTransform: 'capitalize' }}>
                {s}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Fire after (seconds)"
            value={wait}
            onChange={(e) => setWait(e.target.value)}
            fullWidth
            size="small"
            inputMode="numeric"
            helperText="How long the condition must hold before the alert fires. Empty fires at once."
          />
          <TextField
            label="Summary"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            fullWidth
            size="small"
            helperText="The sentence the alert is listed and notified with. Empty lists the expression and its value."
          />
          <FormControlLabel control={<Switch checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />} label="Enabled" />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button
          variant="contained"
          onClick={handleSubmit}
          disabled={saving}
          startIcon={saving ? <CircularProgress size={14} /> : undefined}
        >
          {saving ? 'Saving…' : rule ? 'Save Rule' : 'Create Rule'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Stat Card
// ---------------------------------------------------------------------------

interface StatCardProps {
  title: string;
  value: string | number;
  icon: React.ReactNode;
  color: 'success' | 'warning' | 'error' | 'info' | 'primary';
  loading?: boolean;
}

function StatCard({ title, value, icon, color, loading }: StatCardProps) {
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack
          direction="row"
          spacing={2}
          sx={{
            alignItems: "center",
            justifyContent: "space-between"
          }}>
          <Stack spacing={0.5}>
            <Typography variant="body2" sx={{
              color: "text.secondary"
            }}>
              {title}
            </Typography>
            {loading ? (
              <Skeleton width={60} height={40} />
            ) : (
              <Typography variant="h4">{value}</Typography>
            )}
          </Stack>
          <Box
            sx={{
              p: 1.5,
              borderRadius: 2,
              bgcolor: (t) => alpha(t.palette[color].main, 0.12),
              color: `${color}.main`,
              display: 'flex',
            }}
          >
            {icon}
          </Box>
        </Stack>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Alerts Page
// ---------------------------------------------------------------------------

function AlertSource({ alert, canInspect }: { alert: ActiveAlert; canInspect: boolean }) {
  if (!alert.reportedNode && alert.subject === 'host.storage' && canInspect) {
    const search = new URLSearchParams({ view: 'storage' });
    if (alert.node) search.set('node', alert.node);
    return (
      <Link component={RouterLink} to={'/system?' + search} variant="caption"
        sx={{ alignSelf: 'flex-start', overflowWrap: 'anywhere' }}>
        Inspect storage · {alert.node ?? 'Connected daemon'}
      </Link>
    );
  }
  if (!alert.reportedNode && !alert.node) return null;
  return (
    <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
      {alert.reportedNode ? 'Reported origin (unverified)' : 'Node'} · {alert.reportedNode ?? alert.node}
    </Typography>
  );
}

function HistoryEntry({ event, rule }: { event: AlertEvent; rule: AlertRule | undefined }) {
  // Historical labels can be user supplied. Only the daemon knows the enrolled origin.
  const origin = event.node === undefined ? 'Origin unavailable' : event.node === null ? 'Connected daemon' : `Node · ${event.node}`;
  return (
    <Stack component="li" direction={{ xs: 'column', md: 'row' }} spacing={1}
      sx={{ py: 1.25, overflowWrap: 'anywhere', '& + &': { borderTop: 1, borderColor: 'divider' } }}>
      <Stack spacing={0.5} sx={{ flex: '1 1 auto', minWidth: 0 }}>
        <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Chip size="small" variant="outlined" label={event.status === 'resolved' ? 'Resolved' : 'Firing'}
            color={event.status === 'resolved' ? 'success' : SEVERITY_COLORS[rule?.severity ?? ''] ?? 'default'} />
          {event.value === DELIVERY_DRILL && <Chip size="small" label="TEST" color="info" />}
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{event.sourceRule?.name ?? rule?.name ?? `Rule · ${event.ruleId}`}</Typography>
        </Stack>
        <Typography variant="caption" color="text.secondary">{origin}</Typography>
        {event.sourceRule && <Typography variant="caption">{event.sourceRule.expression}</Typography>}
        {event.value && <Typography variant="body2">{event.value}</Typography>}
      </Stack>
      <Stack spacing={0.5} sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
        <Typography variant="caption">Fired · <time dateTime={event.firedAt}>{event.firedAt}</time></Typography>
        {event.resolvedAt && (
          <Typography variant="caption">Resolved · <time dateTime={event.resolvedAt}>{event.resolvedAt}</time></Typography>
        )}
      </Stack>
    </Stack>
  );
}

export default function AlertsPage() {
  const { snapshot, can } = useAccess();
  const readRules = can('OmnitronAlerts.getRules'), readFiring = can('OmnitronAlerts.getActiveAlerts');
  const readHistory = can('OmnitronAlerts.getEvents');
  return <AlertInventory key={JSON.stringify([snapshot?.userId, readRules, readFiring, readHistory])}
    readRules={readRules} readFiring={readFiring} readHistory={readHistory} />;
}

function AlertInventory({ readRules, readFiring, readHistory }: { readRules: boolean; readFiring: boolean; readHistory: boolean }) {
  const { can } = useAccess();
  const readSystem = can('OmnitronSystemInfo.getSnapshot');
  const readRemoteSystem = can('OmnitronNodes.getNodeSystemSnapshot');
  const { hash, key } = useLocation();
  const firingSection = useRef<HTMLElement>(null);
  const historySection = useRef<HTMLElement>(null);
  useEffect(() => {
    if (hash === '#firing') firingSection.current?.focus();
    if (hash === '#history') historySection.current?.focus();
  }, [hash, key]);
  // No stack context here on purpose. An `AlertRule` is an expression over
  // metrics with no app field, and an `ActiveAlert` names the rule that fired,
  // so there is nothing for `namespacePrefix` to narrow. The page used to pull
  // it and `displayName` and use neither, which reads like scoping that
  // happens somewhere below and does not.
  // Absent: no dialog. `null`: a new rule. A rule: that rule, being changed.
  const [editing, setEditing] = useState<AlertRule | null | undefined>(undefined);

  const ruleList = usePolledResource(() => alerts.getRules(), { intervalMs: 15_000, enabled: readRules });
  const firing = usePolledResource(() => alerts.getActiveAlerts({ limit: ACTIVE_ALERT_LIMIT }), { intervalMs: 15_000, enabled: readFiring });
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const history = usePolledResource(() => alerts.getEvents({ limit: historyLimit + 1 }), {
    intervalMs: 15_000, enabled: readHistory, resourceKey: historyLimit,
  });
  const fetchData = () => Promise.all([readRules && ruleList.refresh(), readFiring && firing.refresh(), readHistory && history.refresh()]);

  // Failures from a button press are a different thing from a stale poll:
  // one says "what you just asked for did not happen", the other "this view
  // may be behind".
  const [actionError, setActionError] = useState<string | null>(null);
  // Deleting an alert rule used to happen on one click. The rule an operator
  // removes by accident is the one that would have told them about the next
  // incident, and nothing here says which rule is about to go.
  const [confirmDeleteRule, setConfirmDeleteRule] = useState<string | null>(null);
  const [rulePage, setRulePage] = useState(0);
  const [rulePageSize, setRulePageSize] = useState(25);

  const rules = ruleList.data ?? [];
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  const activeAlerts = firing.data ?? [];
  const ruleError = readRules ? ruleList.error : 'Your account cannot read alert rules.';
  const firingError = readFiring ? firing.error : 'Your account cannot read firing alerts.';

  // The list is firing alerts only; «resolved» counted from it was always 0.
  const firingCount = activeAlerts.length;
  const limitReached = firingCount === ACTIVE_ALERT_LIMIT;
  const activeAvailable = firing.data != null && !firingError;
  const acknowledgedCount = activeAlerts.filter((a) => a.acknowledged).length;
  let activeCaption = 'No alerts are currently firing.';
  if (firingError) activeCaption = firing.data ? `Last available firing alerts. ${firingError}` : firingError;
  else if (!activeAvailable) activeCaption = 'Loading firing alerts…';
  else if (limitReached) activeCaption = `Showing the latest ${ACTIVE_ALERT_LIMIT} firing alerts across all workspaces`;
  else if (firingCount) activeCaption = `${firingCount} currently firing across all workspaces`;

  const handleToggleRule = async (ruleId: string, enabled: boolean) => {
    try {
      await alerts.updateRule({ id: ruleId, enabled });
      // Re-read rather than patching the local copy: the rule the server
      // stored is what should be on screen, and the optimistic edit this
      // replaces could not be told apart from a write that silently failed.
      await fetchData();
    } catch (err: any) {
      setActionError(err?.message ?? 'Failed to update rule');
    }
  };

  const handleDeleteRule = async () => {
    const ruleId = confirmDeleteRule;
    if (!ruleId) return;
    try {
      await alerts.deleteRule({ id: ruleId });
      setConfirmDeleteRule(null);
      await fetchData();
    } catch (err: any) {
      setActionError(err?.message ?? 'Failed to delete rule');
    }
  };

  const handleAcknowledge = async (alertId: string) => {
    try {
      // Who acknowledged is recorded by the daemon, from the session.
      await alerts.acknowledgeAlert({ alertId });
      await fetchData();
    } catch (err: any) {
      setActionError(err?.message ?? 'Failed to acknowledge alert');
    }
  };

  const ruleRows = rules.slice(rulePage * rulePageSize, rulePage * rulePageSize + rulePageSize);

  const ruleColumns: ColumnDef<AlertRule>[] = [
    {
      key: 'name',
      header: 'Name',
      render: (rule) => (
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {rule.name}
        </Typography>
      ),
    },
    {
      key: 'expression',
      header: 'Expression',
      render: (rule) => (
        <Typography variant="caption" sx={{ fontFamily: 'monospace', fontSize: 12 }}>
          {rule.expression}
        </Typography>
      ),
    },
    {
      key: 'type',
      header: 'Type',
      render: (rule) => (
        <Chip
          label={rule.type}
          size="small"
          variant="outlined"
          sx={{ textTransform: 'capitalize', fontSize: 11 }}
        />
      ),
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (rule) => (
        <Chip
          label={rule.severity}
          size="small"
          color={SEVERITY_COLORS[rule.severity] ?? 'default'}
          variant="filled"
          sx={{ textTransform: 'capitalize', fontWeight: 600, fontSize: 11 }}
        />
      ),
    },
    {
      key: 'forDuration',
      header: 'Fires after',
      render: (rule) => (
        <Typography variant="caption">{rule.forDuration ? `${rule.forDuration}s held` : 'at once'}</Typography>
      ),
    },
    {
      key: 'enabled',
      header: 'Enabled',
      align: 'center',
      render: (rule) => (
        <Switch
          size="small"
          checked={rule.enabled}
          disabled={!can('OmnitronAlerts.updateRule')}
          onChange={(_, checked) => handleToggleRule(rule.id, checked)}
        />
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      render: (rule) => (
        <Stack direction="row" spacing={0.5} sx={{ justifyContent: 'flex-end' }}>
          <Can permission="OmnitronAlerts.deleteRule"><Tooltip title="Delete rule">
            <IconButton size="small" color="error" aria-label={`Delete rule ${rule.name}`} onClick={() => setConfirmDeleteRule(rule.id)} sx={{ marginInlineEnd: 1 }}>
              <DeleteIcon sx={{ fontSize: 18 }} />
            </IconButton>
          </Tooltip></Can>
          <Can permission="OmnitronAlerts.updateRule"><Tooltip title="Edit rule">
            <IconButton size="small" aria-label={`Edit rule ${rule.name}`} onClick={() => setEditing(rule)}>
              <EditIcon sx={{ fontSize: 18 }} />
            </IconButton>
          </Tooltip></Can>
        </Stack>
      ),
    },
  ];

  return (
    <Stack spacing={3}>
      {/* Header */}
      <Breadcrumbs
        links={[{ name: 'Alerts' }]}
        action={
          <Stack direction="row" spacing={1} sx={{
            alignItems: "center"
          }}>
            {activeAvailable && firingCount > 0 && (
              <Badge badgeContent={firingCount} color="error">
                <Chip label="Firing" size="small" color="error" variant="outlined" />
              </Badge>
            )}
            <IconButton data-console-command="refresh" size="small" onClick={fetchData} title="Refresh">
              <RefreshIcon />
            </IconButton>
            <Can permission="OmnitronAlerts.createRule"><Button
              variant="contained"
              size="small"
              startIcon={<PlusIcon />}
              onClick={() => setEditing(null)}
            >
              New Rule
            </Button></Can>
          </Stack>
        }
      />
      {actionError && (
        <Alert closable severity="warning" variant="outlined" onClose={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}
      {/* Summary Cards */}
      <Grid container spacing={3}>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatCard
            title="Firing"
            value={activeAvailable ? `${firingCount}${limitReached ? '+' : ''}` : '—'}
            icon={<AlertIcon />}
            color={!activeAvailable ? 'info' : firingCount > 0 ? 'error' : 'success'}
            loading={readFiring && firing.loading}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatCard
            title="Acknowledged"
            value={activeAvailable ? `${acknowledgedCount}${limitReached ? '+' : ''}` : '—'}
            icon={<CheckIcon />}
            color={!activeAvailable ? 'info' : acknowledgedCount < firingCount ? 'warning' : 'success'}
            loading={readFiring && firing.loading}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatCard
            title="Total Rules"
            value={ruleError ? '—' : ruleList.data?.length ?? '—'}
            icon={<AlertIcon />}
            color="primary"
            loading={readRules && ruleList.loading}
          />
        </Grid>
      </Grid>
      {/* Active Alerts */}
      {(hash === '#firing' || firingCount > 0 || firingError) && (
        <Card component="section" id="firing" aria-label="Active alerts across all workspaces" ref={firingSection}
          tabIndex={-1} variant="outlined" sx={{ '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } }}>
          <CardHeader slotProps={{ subheader: { variant: 'caption' }, title: { variant: 'subtitle1', fontWeight: 600 } }}
            title="Active Alerts"
            subheader={activeCaption}
          />
          <CardContent sx={{ pt: 0 }}>
            <Stack spacing={1}>
              {activeAlerts.map((alert) => (
                  <Stack
                    key={alert.id}
                    direction="row"
                    spacing={2}
                    sx={{
                      alignItems: "center",
                      flexWrap: 'wrap',
                      p: 1.5,
                      borderRadius: 1,

                      bgcolor: (t) =>
                        alpha(
                          t.palette[SEVERITY_COLORS[alert.severity] ?? 'info'].main,
                          0.08,
                        ),

                      border: 1,

                      borderColor: (t) =>
                        alpha(
                          t.palette[SEVERITY_COLORS[alert.severity] ?? 'info'].main,
                          0.2,
                        )
                    }}>
                    <Chip
                      label={alert.severity}
                      size="small"
                      color={SEVERITY_COLORS[alert.severity] ?? 'info'}
                      variant="filled"
                      sx={{ fontWeight: 600, textTransform: 'uppercase', fontSize: 10, minWidth: 64 }}
                    />
                    {alert.message === DELIVERY_DRILL && <Chip size="small" label="TEST" color="info" />}
                    <Stack sx={{ flex: '1 1 160px', minWidth: 0 }}>
                      <Typography variant="body2" sx={{
                        fontWeight: 600
                      }}>
                        {alert.ruleName}
                      </Typography>
                      <Typography
                        variant="caption"
                        sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
                        {alert.message}
                      </Typography>
                      <AlertSource alert={alert} canInspect={readSystem && (!alert.node || readRemoteSystem)} />
                    </Stack>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.disabled",
                        flexShrink: 0
                      }}>
                      {timeAgo(alert.firedAt)}
                    </Typography>
                    {!alert.acknowledged && (
                      <Can permission="OmnitronAlerts.acknowledgeAlert"><Button
                        size="small"
                        variant="outlined"
                        onClick={() => handleAcknowledge(alert.id)}
                        sx={{ minWidth: 0, px: 1.5, fontSize: 11 }}
                      >
                        Ack
                      </Button></Can>
                    )}
                    {alert.acknowledged && (
                      <Chip label="Acked" size="small" variant="outlined" color="default" sx={{ fontSize: 10 }} />
                    )}
                  </Stack>
                ))}
            </Stack>
          </CardContent>
        </Card>
      )}
      {readHistory && (
        <Card component="section" id="history" ref={historySection} tabIndex={-1} aria-label="Alert history" variant="outlined">
          <CardHeader slotProps={{ subheader: { variant: 'caption' }, title: { variant: 'subtitle1', fontWeight: 600 } }}
            title="Alert history" subheader="Newest by firing time, including incidents resolved while a node was offline." />
          <CardContent sx={{ pt: 0 }}>
            {history.error && (
              <Alert severity="warning">{history.data ? 'Showing the last available alert history. ' : ''}{history.error}</Alert>
            )}
            {history.loading && <Skeleton height={52} />}
            {!history.error && history.data?.length === 0 && (
              <Typography variant="body2" color="text.secondary">No recorded incidents.</Typography>
            )}
            <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
              {history.data?.slice(0, historyLimit).map((event) => (
                <HistoryEntry key={event.id} event={event} rule={ruleById.get(event.ruleId)} />
              ))}
            </Box>
            {(history.data?.length ?? 0) > historyLimit && (
              <Button size="small" onClick={() => setHistoryLimit(historyLimit + HISTORY_PAGE_SIZE)}>Load older incidents</Button>
            )}
          </CardContent>
        </Card>
      )}
      {/* Alert Rules Table */}
      <Card variant="outlined">
        <CardHeader slotProps={{ title: { variant: 'subtitle1', fontWeight: 600 } }}
          title="Alert Rules"
        />
        <AdminDataTable<AlertRule>
          minWidth={640}
        scrollLabel="Alert rules"
          columns={ruleColumns}
          data={ruleRows}
          total={rules.length}
          loading={readRules && ruleList.loading}
          loadError={ruleError}
          loadErrorLabels={{ partial: 'Showing the last available alert rules' }}
          emptyMessage="No alert rules configured."
          rowKey={(rule) => rule.id}
          // A disabled rule is still worth reading, just not acting on.
          rowSx={(rule) => ({ opacity: rule.enabled ? 1 : 0.5 })}
          page={rulePage}
          pageSize={rulePageSize}
          onPageChange={setRulePage}
          onPageSizeChange={(size) => {
            setRulePageSize(size);
            setRulePage(0);
          }}
          dense
        />
      </Card>
      <Can permission="OmnitronAlerts.deleteRule"><ConfirmDialog
        open={confirmDeleteRule !== null}
        onClose={() => setConfirmDeleteRule(null)}
        onConfirm={handleDeleteRule}
        title="Delete alert rule?"
        content={
          <>
            <b>{rules.find((r) => r.id === confirmDeleteRule)?.name ?? confirmDeleteRule}</b> will stop
            firing. Alerts it has already raised are kept.
          </>
        }
        confirmLabel="Delete"
        confirmColor="error"
      /></Can>
      <Can permission={editing ? "OmnitronAlerts.updateRule" : "OmnitronAlerts.createRule"}><AlertRuleDialog
        open={editing !== undefined}
        rule={editing ?? null}
        onClose={() => setEditing(undefined)}
        onSaved={() => void fetchData()}
      /></Can>
    </Stack>
  );
}
