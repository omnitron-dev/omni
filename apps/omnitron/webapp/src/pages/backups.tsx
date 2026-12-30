import { useState, type ReactNode } from 'react';
import { Button, Chip, Stack, TextField, Typography } from '@omnitron-dev/prism/ui';
import { AdminDataTable, type ColumnDef } from '@omnitron-dev/prism/components/admin-filters';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { PageContent } from '@omnitron-dev/prism/components/page-content';
import { Skeleton } from '@omnitron-dev/prism/components/skeleton';
import { Tabs } from '@omnitron-dev/prism/components/tabs';
import { RefreshIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { Breadcrumbs } from 'src/components/page-breadcrumbs';
import { usePageTab } from 'src/hooks/use-page-tab';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { backups } from 'src/netron/client';

import { formatBytes } from 'src/utils/metric-series';
import { isAccessDenied } from 'src/utils/rpc-error';

type Status = Awaited<ReturnType<typeof backups.getBackupStatus>>;
type Archive = Awaited<ReturnType<typeof backups.listBackups>>[number];
type Operation = Awaited<ReturnType<typeof backups.listOperations>>[number];

// Preserve the year and zone when comparing an older archive with a maintenance window.
function formatDate(value: Date | string) {
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return 'Not reported';
  const iso = time.toISOString();
  return <time dateTime={iso}>{iso.slice(0, 10)} {iso.slice(11, 19)} UTC</time>;
}

function Records<T>({ rows, columns, rowKey, label, empty }: {
  rows: T[];
  columns: ColumnDef<T>[];
  rowKey: (row: T) => string;
  label: string;
  empty: string;
}) {
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(10);
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1));
  return <AdminDataTable dense scrollLabel={label} minWidth={570} columns={columns} rowKey={rowKey}
    data={rows.slice(current * size, (current + 1) * size)} total={rows.length} emptyMessage={empty}
    page={current} pageSize={size} onPageChange={setPage} onPageSizeChange={value => { setSize(value); setPage(0); }} />;
}

function Coverage({ status }: { status: Status }) {
  const { admission, stacks, schedules, scheduledDatabaseExclusions = [] } = status;
  return <Stack spacing={2}>
    {admission && <Alert severity="warning">{admission.status === 'paused'
      ? 'Backup admission is paused.' : 'Backup admission could not be confirmed.'} Existing records remain available.</Alert>}
    <Typography component="h2" variant="subtitle1">Schedules</Typography>
    <Records label="Backup schedules" rows={schedules} rowKey={row => row.target} empty="No schedules configured" columns={[
      { key: 'target', header: 'Target', render: row => <><strong>{row.target}</strong>
        {row.schedule && !row.error && <Typography variant="body2" color="text.secondary">{row.schedule}</Typography>}</> },
      { key: 'next', header: 'Next run', render: row => row.error ? <Chip size="small" color="error" label="Invalid schedule" />
        : !row.armed ? 'Not armed' : row.nextRunAt ? formatDate(row.nextRunAt) : 'Unknown' },
      { key: 'last', header: 'Last pass', render: ({ lastPass: pass }) => !pass ? 'No pass recorded' : <>
        <Chip size="small" color={pass.outcome === 'failed' ? 'error' : pass.outcome === 'ok' ? 'success' : 'warning'}
          label={pass.outcome + ' · ' + pass.ok + '/' + pass.total} />
        <Typography variant="body2">{pass.trigger} · {formatDate(pass.finishedAt)}</Typography>
        {pass.failures.length > 0 && <Typography variant="body2">Failed targets · {pass.failures.map(f => f.target).join(', ')}</Typography>}
        {Boolean(pass.notBackedUp?.length) && <Typography variant="body2">Skipped · {pass.notBackedUp?.map(s => s.stack).join(', ')}</Typography>}
        {Boolean(pass.excludedDatabases?.length) && <Typography variant="body2">Excluded · {pass.excludedDatabases?.join(', ')}</Typography>}
      </> },
      { key: 'archive', header: 'Last indexed match', render: row => row.lastBackupAt ? formatDate(row.lastBackupAt) : 'Not reported' },
    ]} />
    <div>
      <Typography component="h2" variant="subtitle1">Stack coverage</Typography>
      <Typography variant="body2" color="text.secondary">This host reports database configuration. Check the archive origin and date before maintenance.</Typography>
    </div>
    {scheduledDatabaseExclusions.length > 0 && <Alert severity="info">
      Excluded from schedules · {scheduledDatabaseExclusions.join(', ')}
    </Alert>}
    <Records label="Stack coverage" rows={stacks} rowKey={row => row.project + '/' + row.stack}
      empty="No stack coverage reported" columns={[
        { key: 'stack', header: 'Stack', render: row => row.project + '/' + row.stack },
        { key: 'databases', header: 'Reported databases', render: row => row.notBackedUp
          ? <Chip size="small" color="warning" label="Not reachable from this host" /> : row.databases.join(', ') || 'None reported' },
        { key: 'excluded', header: 'Excluded from schedules', render: row => row.excludedFromSchedules?.join(', ') || '—' },
      ]} />
  </Stack>;
}

// Older rows do not record origin. A database name alone never identifies a stack.
function origin(row: Archive) {
  if ('scope' in row && row.scope === 'control-plane') return 'Control plane';
  return 'project' in row && typeof row.project === 'string' && 'stack' in row && typeof row.stack === 'string'
    ? row.project + '/' + row.stack : 'Origin unrecorded';
}

function Archives({ rows }: { rows: Archive[] }) {
  const [filter, setFilter] = useState('');
  const term = filter.trim().toLowerCase();
  const visible = term ? rows.filter(row => [origin(row), row.database, row.bucket, row.id].some(value => value?.toLowerCase().includes(term))) : rows;
  return <Stack spacing={2}>
    <TextField size="small" type="search" label="Filter by origin, database, bucket or ID" value={filter}
      onChange={event => setFilter(event.target.value)} />
    <Records key={term} label="Indexed archives" rows={visible} rowKey={row => row.id}
      empty={term ? 'No matching archives' : 'No archives reported'} columns={[
        { key: 'source', header: 'Origin', render: origin },
        { key: 'database', header: 'Target', render: row => <>{row.database}{row.bucket && ' / ' + row.bucket}
          {row.coverage === 'current-object-bodies' && <Typography variant="body2">Current object bodies only</Typography>}</> },
        { key: 'created', header: 'Created', render: row => formatDate(row.createdAt) },
        { key: 'size', header: 'Size', render: row => formatBytes(row.size) },
        { key: 'id', header: 'Archive ID', render: row => <code>{row.id}</code> },
      ]} />
  </Stack>;
}

function Operations({ rows }: { rows: Operation[] }) {
  return <Records label="Pending and reviewed backup operations" rows={rows} rowKey={row => row.id}
    empty="No pending or reviewed operations" columns={[
      { key: 'kind', header: 'Action', render: row => row.kind },
      { key: 'state', header: 'State', render: row => <>
        <Chip size="small" label={row.state} color={row.state === 'unknown' ? 'warning' : 'default'} />
        {row.review && <Typography variant="body2">Reviewed · outcome still unknown</Typography>}
      </> },
      { key: 'updated', header: 'Last change', render: row => formatDate(row.updatedAt) },
      { key: 'id', header: 'Operation ID', render: row => <code>{row.id}</code> },
    ]} />;
}

function Reading<T>({ read, children }: { read: () => Promise<T>; children: (data: T) => ReactNode }) {
  const { snapshot } = useAccess();
  const { data, loading, error, refresh } = usePolledResource(async () => ({
    result: await read(), at: new Date(),
  }), {
    intervalMs: 30_000, paused: true, resourceKey: snapshot?.userId,
    describeError: err => isAccessDenied(err) ? 'Access denied.' : 'Could not read backup information from this host.',
  });
  return <Stack spacing={2} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
      <Typography variant="caption" color="text.secondary" role="status">
        {error ? 'Reading unavailable' : data ? <>Checked {formatDate(data.at)}</> : 'Checking…'}
      </Typography>
      <Button startIcon={<RefreshIcon />} disabled={loading} onClick={() => void refresh()}>Refresh</Button>
    </Stack>
    {error ? <Alert severity="error">{error}</Alert> : data ? children(data.result) : <Skeleton variant="rectangular" height={180} />}
  </Stack>;
}

export default function BackupsPage() {
  const { can } = useAccess();
  const [selected, select] = usePageTab('status');
  const tabs = [
    { value: 'status', label: 'Coverage', allowed: can('OmnitronBackups.getBackupStatus'),
      content: <Reading read={() => backups.getBackupStatus()}>{status => <Coverage status={status} />}</Reading> },
    { value: 'archives', label: 'Archives', allowed: can('OmnitronBackups.listBackups'),
      content: <Reading read={() => backups.listBackups()}>{rows => <Archives rows={rows} />}</Reading> },
    { value: 'operations', label: 'Operations', allowed: can('OmnitronBackups.listOperations'),
      content: <Reading read={() => backups.listOperations()}>{rows => <Operations rows={rows} />}</Reading> },
  ].filter(tab => tab.allowed);
  const current = tabs.find(tab => tab.value === selected) ?? tabs[0];
  return <PageContent gap={2} sx={{ minWidth: 0 }}>
    <Breadcrumbs heading="Backups" />
    {current && <Tabs tabs={tabs} aria-label="Backups" variant="scrollable" scrollButtons="auto"
      value={current.value} onChange={select} />}
  </PageContent>;
}
