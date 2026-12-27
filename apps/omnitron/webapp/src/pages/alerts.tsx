import { Can, useAccess } from 'src/auth/access';
import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useLocation } from 'react-router-dom';
import Box from '@mui/material/Box';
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
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormControlLabel from '@mui/material/FormControlLabel';
import CircularProgress from '@mui/material/CircularProgress';

import { PlusIcon, RefreshIcon, CheckIcon, EditIcon, DeleteIcon } from 'src/assets/icons';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { ConfirmDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { SearchInput } from '@omnitron-dev/prism/components/search-input';
import { alerts } from 'src/netron/client';
import { timeAgo } from 'src/utils/formatters';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import {
  ALERT_EXPRESSION_HELP,
  ALERT_QUERY_LIMIT,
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
const RULE_UPGRADE = 'Update the daemon before editing, switching or deleting existing rules.';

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
  blocked: string | null;
  onClose: () => void;
  onReload: () => void;
}

/**
 * One form for both. Checked by `readAlertRuleFields` — the function the
 * daemon runs on the same fields — so the form refuses what the daemon would,
 * with the same words. What a rule watches is read off its expression; the
 * type used to be chosen here, beside the expression that already said it,
 * and could be `log`, which the grammar has no form for.
 */
function AlertRuleDialog({ open, rule, blocked, onClose, onReload }: AlertRuleDialogProps) {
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
    if (blocked || saving) return;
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
      if (rule) {
        if (!rule.revision) throw new Error(RULE_UPGRADE);
        await alerts.updateRule({ id: rule.id, expectedRevision: rule.revision, ...checked });
      } else {
        await alerts.createRule(checked);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the rule');
    } finally {
      onReload();
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{rule ? 'Edit Alert Rule' : 'New Alert Rule'}</DialogTitle>
      <DialogContent>
        <Stack component="form" id="alert-rule" noValidate spacing={2} sx={{ mt: 1 }}
          onSubmit={event => {
            event.preventDefault();
            void handleSubmit();
          }}>
          {blocked && <Alert severity="warning">{blocked}</Alert>}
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
          form="alert-rule"
          type="submit"
          disabled={saving || !!blocked}
          startIcon={saving ? <CircularProgress size={14} /> : undefined}
        >
          {saving ? 'Saving…' : rule ? 'Save Rule' : 'Create Rule'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** A bounded prefix, re-read as a whole so new incidents cannot shift offset pages.
 * Keep the previous prefix during expansion, including if the expanded read fails. */
function useIncidentWindow<T>(read: (limit: number) => Promise<T[]>, step: number, enabled: boolean) {
  const requested = useRef(step);
  const [expanding, setExpanding] = useState(false);
  const result = usePolledResource(async () => {
    const size = requested.current;
    const rows = await read(Math.min(size + 1, ALERT_QUERY_LIMIT));
    return {
      items: rows.slice(0, size),
      size,
      more: rows.length > size,
      capped: rows.length === ALERT_QUERY_LIMIT && size === ALERT_QUERY_LIMIT,
    };
  }, { intervalMs: 15_000, enabled });

  async function loadMore() {
    if (!result.data?.more || expanding) return;
    requested.current = Math.min(result.data.size + step, ALERT_QUERY_LIMIT);
    setExpanding(true);
    try {
      await result.refresh();
    } finally {
      setExpanding(false);
    }
  }

  return { ...result, expanding, loadMore };
}

const sectionStyle = {
  minWidth: 0,
  overflowWrap: 'anywhere',
  scrollMarginBlockStart: 12,
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
};

const sectionHeader = {
  subheader: { variant: 'caption' },
  title: { variant: 'subtitle1', fontWeight: 600 },
} as const;

function EventTime({ date }: { date: string }) {
  return <time dateTime={date}>{date}</time>;
}

function AlertSource({ alert, canInspect }: { alert: ActiveAlert; canInspect: boolean }) {
  if (alert.reportedNode == null && alert.subject === 'host.storage' && alert.node !== undefined && canInspect) {
    const search = new URLSearchParams({ view: 'storage' });
    if (alert.node) search.set('node', alert.node);
    return (
      <Link component={RouterLink} to={'/system?' + search} variant="caption"
        sx={{ alignSelf: 'flex-start', overflowWrap: 'anywhere' }}>
        Inspect storage · {alert.node ?? 'Connected daemon'}
      </Link>
    );
  }
  // Older daemons also return a null node when the origin was never verified.
  if (alert.reportedNode == null && alert.node == null) return null;
  return (
    <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
      {alert.reportedNode != null ? 'Reported origin (unverified)' : 'Node'} · {alert.reportedNode || alert.node || 'Unknown'}
    </Typography>
  );
}

const VISIBLE_INCIDENTS = 10;

function FiringList({ items, stale, truncated, refresh }: {
  items: ActiveAlert[];
  stale: boolean;
  truncated: boolean;
  refresh: () => Promise<unknown>;
}) {
  const { can } = useAccess();
  const canAcknowledge = can('OmnitronAlerts.acknowledgeAlert');
  const readSystem = can('OmnitronSystemInfo.getSnapshot');
  const readRemote = can('OmnitronNodes.getNodeSystemSnapshot');
  const search = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLParagraphElement>(null);
  const [query, setQuery] = useState('');
  const [unclaimed, setUnclaimed] = useState(false);
  const [critical, setCritical] = useState(false);
  const [visible, setVisible] = useState(VISIBLE_INCIDENTS);
  const firstNewRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (visible > VISIBLE_INCIDENTS) firstNewRow.current?.focus();
  }, [visible]);
  const [notice, setNotice] = useState<{ severity: 'success' | 'warning'; message: string } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const term = query.trim().toLowerCase();
  const filtered = Boolean(term || unclaimed || critical);
  const matches = items.filter(item =>
    (!unclaimed || !item.acknowledged) && (!critical || item.severity === 'critical') &&
    (!term || [item.ruleName, item.message, item.reportedNode ?? item.node, item.id].some(
      value => value?.toLowerCase().includes(term),
    )));
  const criticalCount = items.filter(item => item.severity === 'critical').length;
  const waiting = items.filter(item => !item.acknowledged).length;

  function resetFilters() {
    setQuery('');
    setCritical(false);
    setUnclaimed(false);
    setVisible(VISIBLE_INCIDENTS);
    search.current?.focus();
  }

  async function acknowledge(item: ActiveAlert, trigger: HTMLButtonElement) {
    if (!canAcknowledge || stale || pending || item.acknowledged) return;
    setPending(item.id);
    setNotice(null);
    try {
      // Only the first operator to take a firing incident gets a positive receipt.
      const receipt = await alerts.acknowledgeAlert({ alertId: item.id });
      setNotice(receipt.success
        ? { severity: 'success', message: `Acknowledged ${item.ruleName}. The condition may still be firing.` }
        : { severity: 'warning', message: `No change to ${item.ruleName}. It may already be acknowledged or resolved.` });
    } catch (err) {
      setNotice({ severity: 'warning', message: `Acknowledgement of ${item.ruleName} not confirmed. ${err instanceof Error ? err.message : 'Check the current status.'}` });
    }
    // The row may vanish under the current filter. Don't interrupt a user who moved on.
    if (document.activeElement === trigger) summary.current?.focus();
    try {
      await refresh();
    } finally {
      setPending(null);
    }
  }

  return (
    <Stack spacing={1.25}>
      {(items.length > 0 || filtered || query) && (
        <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Box data-console-command="search" sx={{ flex: '1 1 16rem', minWidth: 0 }}>
            <SearchInput ref={search} value={query} aria-label="Search firing alerts" placeholder="Rule, node or message"
              clearTooltip="Clear alert search" onChange={value => { setQuery(value); setVisible(VISIBLE_INCIDENTS); }}
              onKeyDown={event => {
                if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
                setVisible(VISIBLE_INCIDENTS);
              }}
              sx={{ '&.Mui-focused': { outline: '2px solid', outlineColor: 'primary.main' } }} />
          </Box>
          <Button size="small" variant={unclaimed ? 'contained' : 'outlined'} aria-pressed={unclaimed}
            onClick={() => { setUnclaimed(!unclaimed); setVisible(VISIBLE_INCIDENTS); }}>
            Unacknowledged ({waiting})
          </Button>
          <Button size="small" variant={critical ? 'contained' : 'outlined'} aria-pressed={critical}
            onClick={() => { setCritical(!critical); setVisible(VISIBLE_INCIDENTS); }}>
            Critical ({criticalCount})
          </Button>
          {filtered && <Button size="small" onClick={resetFilters}>Clear filters</Button>}
        </Stack>
      )}
      <Typography ref={summary} role="status" tabIndex={-1} variant="body2" color="text.secondary"
        sx={{ '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
        {items.length === 0
          ? (stale ? 'No previous rows to display.' : 'No alerts are currently firing.')
          : matches.length === 0
            ? 'No matching alerts in the loaded list.'
            : `Showing ${Math.min(visible, matches.length)} of ${matches.length}${filtered ? ' matching' : ''} alert${matches.length === 1 ? '' : 's'}`}
        {truncated && ' · Filters and counts cover loaded alerts only.'}
      </Typography>
      {notice && <Alert severity={notice.severity} closable onClose={() => setNotice(null)}>{notice.message}</Alert>}
      {matches.length > 0 && (
        <Stack component="ul" sx={{ listStyle: 'none', p: 0, m: 0 }}>
          {matches.slice(0, visible).map((item, index) => (
            <Stack key={item.id} component="li" direction={{ xs: 'column', sm: 'row' }}
              ref={index === visible - VISIBLE_INCIDENTS ? firstNewRow : undefined} tabIndex={-1}
              sx={{ ...sectionStyle, alignItems: { xs: 'stretch', sm: 'center' }, gap: 1, py: 1.5, borderTop: 1, borderColor: 'divider' }}>
              <Stack spacing={0.5} sx={{ minWidth: 0, flex: 1 }}>
                <Stack direction="row" sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
                  <Chip size="small" color={SEVERITY_COLORS[item.severity]} label={item.severity}
                    sx={{ fontWeight: 600, textTransform: 'capitalize' }} />
                  {item.message === DELIVERY_DRILL && <Chip size="small" label="TEST" color="info" />}
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>{item.ruleName}</Typography>
                </Stack>
                <Typography variant="body2">{item.message}</Typography>
                <Stack direction="row" sx={{ flexWrap: 'wrap', columnGap: 1.5, color: 'text.secondary' }}>
                  <AlertSource alert={item} canInspect={readSystem && (!item.node || readRemote)} />
                  <Typography variant="caption">
                    Fired <time dateTime={item.firedAt} title={item.firedAt}>{timeAgo(item.firedAt)}</time>
                  </Typography>
                </Stack>
              </Stack>
              {item.acknowledged
                ? <Chip label="Acknowledged" size="small" variant="outlined" icon={<CheckIcon />} />
                : canAcknowledge
                  ? <Button size="small" variant="outlined" disabled={stale || (!!pending && pending !== item.id)}
                      aria-label={`Acknowledge ${item.ruleName} · ${item.node ?? item.id} · ${item.firedAt}`}
                      aria-disabled={pending === item.id || undefined}
                      onClick={event => void acknowledge(item, event.currentTarget)}>
                      {pending === item.id ? 'Acknowledging…' : 'Acknowledge'}
                    </Button>
                  : <Chip label="Unacknowledged" size="small" variant="outlined" />}
            </Stack>
          ))}
        </Stack>
      )}
      {matches.length > visible && (
        <Button size="small" onClick={() => setVisible(visible + VISIBLE_INCIDENTS)}>Show more matches</Button>
      )}
    </Stack>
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
      <Stack spacing={0.5} sx={{ flex: { md: '0 1 20rem' }, minWidth: 0, fontVariantNumeric: 'tabular-nums' }}>
        <Typography variant="caption">Fired · <EventTime date={event.firedAt} /></Typography>
        {event.acknowledgedAt && (
          <Typography variant="caption">
            Acknowledged{event.acknowledgedBy && ` by ${event.acknowledgedBy}`} · <EventTime date={event.acknowledgedAt} />
          </Typography>
        )}
        {event.resolvedAt && (
          <Typography variant="caption">Resolved · <EventTime date={event.resolvedAt} /></Typography>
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
  const { hash, key } = useLocation();
  const firingSection = useRef<HTMLElement>(null);
  const historySection = useRef<HTMLElement>(null);
  const ruleSection = useRef<HTMLElement>(null);
  useEffect(() => {
    if (hash === '#firing') firingSection.current?.focus();
    if (hash === '#history') historySection.current?.focus();
    if (hash === '#rules') ruleSection.current?.focus();
  }, [hash, key]);
  // No stack context here on purpose. An `AlertRule` is an expression over
  // metrics with no app field, and an `ActiveAlert` names the rule that fired,
  // so there is nothing for `namespacePrefix` to narrow. The page used to pull
  // it and `displayName` and use neither, which reads like scoping that
  // happens somewhere below and does not.
  // Absent: no dialog. `null`: a new rule. A rule: that rule, being changed.
  const [editing, setEditing] = useState<AlertRule | null | undefined>(undefined);

  const ruleList = usePolledResource(() => alerts.getRules(), { intervalMs: 15_000, enabled: readRules });
  const firing = useIncidentWindow(limit => alerts.getActiveAlerts({ limit }), ACTIVE_ALERT_LIMIT, readFiring);
  const history = useIncidentWindow(limit => alerts.getEvents({ limit }), HISTORY_PAGE_SIZE, readHistory);
  const fetchData = () => Promise.all([readRules && ruleList.refresh(), readFiring && firing.refresh(), readHistory && history.refresh()]);

  const [ruleActionError, setRuleActionError] = useState<string | null>(null);
  const [changingRule, setChangingRule] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Deleting an alert rule used to happen on one click. The rule an operator
  // removes by accident is the one that would have told them about the next
  // incident, and nothing here says which rule is about to go.
  const [deleting, setDeleting] = useState<AlertRule | null>(null);
  const [rulePage, setRulePage] = useState(0);
  const [rulePageSize, setRulePageSize] = useState(25);

  const rules = ruleList.data ?? [];
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  const ruleError = ruleList.error;
  const firingCount = firing.data?.items.length ?? 0;
  const firingTotal = !firing.data || firing.error
    ? '—' : `${firingCount}${firing.data.more || firing.data.capped ? '+' : ''}`;

  // Confirm the version the operator actually opened. A poll can replace or remove it.
  function changeBlocker(original?: AlertRule | null) {
    if (!original) return null;
    if (ruleError) return `Cannot verify the current rule. ${ruleError}`;
    const current = ruleById.get(original.id);
    if (!current) return 'The rule is no longer listed.';
    if (!original.revision || !current.revision) return RULE_UPGRADE;
    return current.revision !== original.revision
      ? 'The rule changed. Close this dialog and review the updated condition.' : null;
  }
  const deleteBlocked = changeBlocker(deleting);

  const handleToggleRule = async (rule: AlertRule, enabled: boolean) => {
    if (changingRule || !rule.revision || changeBlocker(rule)) return;
    setChangingRule(true);
    setRuleActionError(null);
    try {
      await alerts.updateRule({ id: rule.id, expectedRevision: rule.revision, enabled });
    } catch (err) {
      setRuleActionError(err instanceof Error ? err.message : 'Rule update not confirmed');
    } finally {
      await ruleList.refresh();
      setChangingRule(false);
    }
  };

  const handleDeleteRule = async () => {
    if (!deleting?.revision || deleteBlocked) return;
    setDeleteError(null);
    try {
      const result = await alerts.deleteRule({ id: deleting.id, expectedRevision: deleting.revision });
      if (!result.success) throw new Error('Rule removal not confirmed');
      setDeleting(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Rule removal not confirmed');
    }
    await fetchData();
  };

  const currentPage = Math.min(rulePage, Math.max(0, Math.ceil(rules.length / rulePageSize) - 1));
  const ruleRows = rules.slice(currentPage * rulePageSize, (currentPage + 1) * rulePageSize);
  const ruleColumns: ColumnDef<AlertRule>[] = [
    {
      key: 'name',
      header: 'Condition',
      render: rule => (
        <Stack spacing={0.5} sx={{ overflowWrap: 'anywhere', whiteSpace: 'normal' }}>
          <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Chip label={rule.severity} color={SEVERITY_COLORS[rule.severity]} size="small"
              variant={rule.enabled ? 'filled' : 'outlined'} sx={{ textTransform: 'capitalize' }} />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>{rule.name}</Typography>
          </Stack>
          <Typography variant="caption" sx={{ fontFamily: 'monospace' }}>{rule.expression}</Typography>
          <Typography variant="caption" color="text.secondary">
            {rule.type} · {rule.forDuration ? `Fires after ${rule.forDuration}s` : 'Fires at once'}
          </Typography>
        </Stack>
      ),
    },
    {
      key: 'actions',
      header: 'Status',
      align: 'right',
      render: rule => (
        <Stack direction={{ xs: 'column', md: 'row' }} sx={{ gap: 0.5, alignItems: 'flex-end', justifyContent: 'flex-end' }}>
          <Stack direction="row" sx={{ alignItems: 'center' }}>
            <Typography variant="caption">{rule.enabled ? 'On' : 'Off'}</Typography>
            <Can permission="OmnitronAlerts.updateRule">
              <Switch size="small" checked={rule.enabled} disabled={!!ruleError || changingRule || !rule.revision}
                slotProps={{ input: { 'aria-label': `Enabled · ${rule.name}` } }}
                onChange={(_, checked) => handleToggleRule(rule, checked)} />
            </Can>
          </Stack>
          <Stack direction="row">
            <Can permission="OmnitronAlerts.updateRule">
              <IconButton size="small" title="Edit rule" aria-label={`Edit rule ${rule.name}`} onClick={() => setEditing(rule)}
                disabled={!!ruleError || changingRule || !rule.revision}>
                <EditIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </Can>
            <Can permission="OmnitronAlerts.deleteRule">
              <IconButton size="small" title="Delete rule" color="error" aria-label={`Delete rule ${rule.name}`} onClick={() => setDeleting(rule)}
                disabled={!!ruleError || changingRule || !rule.revision}>
                <DeleteIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </Can>
          </Stack>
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
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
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
      <Stack component="nav" aria-label="Alert sections" direction="row"
        sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
        {readFiring && <Button component={RouterLink} to="#firing" aria-current={hash === '#firing' ? 'location' : undefined}
          variant="outlined" color={firingCount && !firing.error ? 'error' : 'inherit'} size="small">
          Firing · {firingTotal}
        </Button>}
        {readHistory && <Button component={RouterLink} to="#history" aria-current={hash === '#history' ? 'location' : undefined}
          variant="outlined" size="small">History</Button>}
        {readRules && <Button component={RouterLink} to="#rules" aria-current={hash === '#rules' ? 'location' : undefined}
          variant="outlined" size="small" sx={{ gap: 0.75 }}>
          <span>Total Rules</span> · {!ruleList.data || ruleError ? '—' : rules.length}
        </Button>}
      </Stack>
      {readFiring && (
        <Card component="section" id="firing" aria-label="Active alerts across all workspaces" ref={firingSection}
          tabIndex={-1} variant="outlined" sx={sectionStyle}>
          <CardHeader slotProps={sectionHeader} title="Active alerts"
            subheader="Across all workspaces. Acknowledging an alert records who is responding." />
          <CardContent sx={{ pt: 0 }}>
            {firing.loading && <Typography role="status" variant="body2">Loading firing alerts…</Typography>}
            {firing.error && (
              <Alert severity="warning">
                {firing.data && 'Last available firing alerts. Acknowledgements are paused. '}{firing.error}
                <Button size="small" onClick={firing.refresh}>Retry firing alerts</Button>
              </Alert>
            )}
            {firing.data && <FiringList items={firing.data.items} stale={!!firing.error}
              truncated={!!(firing.data.more || firing.data.capped)}
              refresh={() => Promise.all([firing.refresh(), readHistory && history.refresh()])} />}
            {firing.data?.more && (
              <Button size="small" disabled={firing.expanding || !!firing.error} onClick={firing.loadMore}>
                {firing.expanding ? 'Loading older alerts…' : 'Load older firing alerts'}
              </Button>
            )}
            {firing.data?.capped && <Typography variant="caption">Only the latest {ALERT_QUERY_LIMIT} firing alerts are available.</Typography>}
          </CardContent>
        </Card>
      )}
      {readHistory && (
        <Card component="section" id="history" ref={historySection} tabIndex={-1}
          aria-label="Alert history" variant="outlined" sx={sectionStyle}>
          <CardHeader slotProps={sectionHeader} title="Alert history"
            subheader="Newest by firing time, including incidents resolved while a node was offline." />
          <CardContent sx={{ pt: 0 }}>
            {history.error && (
              <Alert severity="warning">
                {history.data && 'Showing the last available alert history. '}{history.error}
                <Button size="small" onClick={history.refresh}>Retry history</Button>
              </Alert>
            )}
            {history.loading && <Typography variant="body2" role="status">Loading alert history…</Typography>}
            {!history.error && history.data?.items.length === 0 && (
              <Typography variant="body2" color="text.secondary">No recorded incidents.</Typography>
            )}
            <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
              {history.data?.items.map(event => (
                <HistoryEntry key={event.id} event={event} rule={ruleById.get(event.ruleId)} />
              ))}
            </Box>
            {history.data?.more && (
              <Button size="small" disabled={history.expanding || !!history.error} onClick={history.loadMore}>
                {history.expanding ? 'Loading older incidents…' : 'Load older incidents'}
              </Button>
            )}
            {history.data?.capped && <Typography variant="caption">Only the latest {ALERT_QUERY_LIMIT} incidents are available.</Typography>}
          </CardContent>
        </Card>
      )}
      {readRules && (
        <Card component="section" id="rules" ref={ruleSection} tabIndex={-1}
          aria-label="Alert rules" variant="outlined" sx={sectionStyle}>
          <CardHeader slotProps={sectionHeader} title="Alert rules" />
          {(can('OmnitronAlerts.updateRule') || can('OmnitronAlerts.deleteRule')) && rules.some(rule => !rule.revision) && (
            <Alert severity="info">{RULE_UPGRADE}</Alert>
          )}
          {ruleActionError && (
            <Alert severity="warning" closable onClose={() => setRuleActionError(null)}>{ruleActionError}</Alert>
          )}
          <AdminDataTable<AlertRule>
            scrollLabel="Alert rule conditions"
            columns={ruleColumns}
            data={ruleRows}
            total={rules.length}
            loading={ruleList.loading}
            loadError={ruleError}
            loadErrorLabels={{ partial: 'Showing the last available alert rules' }}
            emptyMessage="No alert rules configured."
            rowKey={rule => rule.id}
            page={currentPage}
            pageSize={rulePageSize}
            onPageChange={setRulePage}
            onPageSizeChange={size => {
              setRulePageSize(size);
              setRulePage(0);
            }}
            dense
          />
        </Card>
      )}
      <Can permission="OmnitronAlerts.deleteRule"><ConfirmDialog
        open={deleting !== null && ruleList.data !== null}
        onClose={() => { setDeleting(null); setDeleteError(null); }}
        disabled={!!deleteBlocked}
        onConfirm={handleDeleteRule}
        title="Delete alert rule?"
        content={
          <>
            {deleteError && <Alert severity="warning">{deleteError}</Alert>}
            {deleteBlocked && <Alert severity="warning">{deleteBlocked}</Alert>}
            {deleting && (
              <Typography sx={{ overflowWrap: 'anywhere' }}>
                Deleting <b>{deleting.name}</b> permanently removes its firing and resolved alerts, including acknowledgements.
                Turn the rule off instead to preserve its history.
              </Typography>
            )}
          </>
        }
        confirmLabel="Delete"
        confirmColor="error"
      /></Can>
      <Can permission={editing ? "OmnitronAlerts.updateRule" : "OmnitronAlerts.createRule"}><AlertRuleDialog
        open={editing !== undefined && (!editing || ruleList.data !== null)}
        blocked={changeBlocker(editing)}
        rule={editing ?? null}
        onClose={() => setEditing(undefined)}
        onReload={() => void fetchData()}
      /></Can>
    </Stack>
  );
}
