import { useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Box, Button, Card, CardContent, Chip, Link, Stack, Typography } from '@omnitron-dev/prism/ui';
import { Table, type TableColumn } from '@omnitron-dev/prism/components/table';
import { inSync, syncFinding, syncSeverity, syncWords } from '@omnitron-dev/omnitron/sync-reading';
import type { IStackAppStatus, IStackInfo, IStackNodeStatus } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { ApplicationHealthStatus, StackHealthStatus } from 'src/components/stack-health-status';
import { StackInfrastructure } from 'src/components/stack-infrastructure';
import { appHref, useWorkspace } from 'src/routes/workspace';
import { tally } from 'src/utils/app-address';
import { statusColor } from 'src/utils/constants';
import { formatUptime } from 'src/utils/formatters';

const stackTypes = { local: 'Local', remote: 'Remote (SSH)', cluster: 'Cluster' };
const sectionGrid = { display: 'grid', gap: 2, gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1.2fr) minmax(0, 1fr)' }, alignItems: 'start' };

function incompleteAppInventory(stack: IStackInfo) {
  if (stack.type === 'local') return null;
  const coverage = stack.placements?.length
    ? stack.placements.map(node => node.appsObserved)
    : stack.nodes.map(node => node.connected);
  const observed = coverage.filter(Boolean).length;
  return observed < coverage.length ? `${observed}/${coverage.length} nodes observed` : null;
}

/** A partial remote read retains the verdicts of the nodes that actually answered. */
function infrastructureSummary(stack: IStackInfo) {
  const nodes = stack.type === 'local' ? undefined : stack.placements;
  const inventories = nodes?.length
    ? nodes.flatMap(node => node.infrastructureObserved && node.infrastructure ? [{ node: node.nodeKey, inventory: node.infrastructure }] : [])
    : stack.infrastructure ? [{ node: '', inventory: stack.infrastructure }] : [];
  const rows = inventories.flatMap(({ node, inventory }) => Object.entries(inventory.services).map(([key, service]) => ({
    key: JSON.stringify([node, key]), name: [node || service.nodeKey, service.app, service.service || key].filter(Boolean).join(' / '), service,
  })));
  const findings = rows.flatMap(({ key, name, service }) => {
    const reason = service.error || (service.provisioning === 'failed' && 'Setup failed') ||
      (service.health === 'unhealthy' && 'Unhealthy') || (service.status === 'error' && 'Service error');
    return reason ? [{ key, message: `${name} · ${reason}` }] : [];
  });
  const coverage = nodes?.length && inventories.length < nodes.length ? `${inventories.length}/${nodes.length} node inventories` : '';
  // Placement errors may be the only evidence that preserving a running service is unsafe.
  const drift = inventories.flatMap(({ node, inventory }) => (inventory.preservationIssues ?? []).map(issue => {
    const message = `${issue.resource}: ${issue.message}`;
    return { key: JSON.stringify([node, issue.resource, issue.code, issue.message]), message: node ? `${node} / ${message}` : message };
  }));
  const notReady = drift.length > 0 || findings.length > 0 ||
    inventories.some(({ inventory }) => !inventory.ready && Object.keys(inventory.services).length > 0);
  findings.push(...drift.filter(issue => !stack.notUp?.includes(issue.message)));
  const ready = rows.length > 0 && inventories.every(({ inventory }) => inventory.ready);
  const state = notReady ? 'Not ready' : coverage ? 'Inventory incomplete' : ready ? 'Ready' : rows.length ? 'Not ready' : 'No services observed';
  const count = rows.length ? `${rows.length} observed ${rows.length === 1 ? 'service' : 'services'}` : '';
  return { state, detail: [count, coverage].filter(Boolean).join(' · '), findings };
}

export function RuntimeSummary({ stack }: { stack: IStackInfo }) {
  const { appsOnline, appsTotal } = tally(stack.apps);
  const incomplete = incompleteAppInventory(stack);
  const infra = infrastructureSummary(stack);
  const unknownApps = stack.apps.filter(app => app.status === 'unknown').length;
  return <Card component="section" aria-label="Runtime summary" variant="outlined">
    <CardContent component="dl" sx={{ m: 0, display: 'grid', columnGap: 3, rowGap: 2,
      gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', md: 'minmax(0, 0.65fr) repeat(2, minmax(0, 1fr))' },
      gridTemplateAreas: { xs: '"status infra" "apps apps"', md: '"status apps infra"' },
      '& dt': { typography: 'subtitle2', color: 'text.secondary', mb: 0.5 }, '& dd': { m: 0, overflowWrap: 'anywhere' } }}>
      <Box sx={{ gridArea: 'status' }}>
        <dt>Stack status</dt>
        <Box component="dd">
          <Chip size="small" color={statusColor(stack.status)} label={stack.status.charAt(0).toUpperCase() + stack.status.slice(1)} />
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
            {stackTypes[stack.type]}{stack.uptime > 0 && ` · Up ${formatUptime(stack.uptime)}`}
          </Typography>
          {stack.type === 'local' && stack.startedAt &&
            <Typography component="div" variant="caption" color="text.secondary">
              Started <time dateTime={stack.startedAt}>{new Date(stack.startedAt).toLocaleString()}</time>
            </Typography>}
        </Box>
      </Box>
      <Box sx={{ gridArea: 'infra' }}>
        <dt>Infrastructure</dt>
        <Box component="dd">
          <Typography variant="subtitle1" color={infra.state === 'Not ready' || infra.state === 'Inventory incomplete' ? 'warning.main' : 'text.primary'}>{infra.state}</Typography>
          {infra.detail && <Typography variant="body2" color="text.secondary">{infra.detail}</Typography>}
          {infra.findings.map(finding => <Typography key={finding.key} variant="caption" component="div" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>{finding.message}</Typography>)}
        </Box>
      </Box>
      <Box sx={{ gridArea: 'apps' }}>
        <dt>Applications</dt>
        <Box component="dd">
          {incomplete && <Typography variant="body2" color="warning.main">Inventory incomplete · {incomplete}</Typography>}
          {appsTotal > 0 ? <Typography variant="subtitle1">{appsOnline}/{appsTotal} online</Typography>
            : !incomplete && <Typography variant="subtitle1">No applications reported</Typography>}
          {unknownApps > 0 && <Typography variant="body2" color="text.secondary">
            {unknownApps} {unknownApps === 1 ? 'process state unknown' : 'process states unknown'}
          </Typography>}
          <StackHealthStatus stack={stack} />
        </Box>
      </Box>
    </CardContent>
  </Card>;
}

function Applications({ stack }: { stack: IStackInfo }) {
  const { can } = useAccess();
  const { project } = useWorkspace();
  const [details, setDetails] = useState(false);
  const canOpenApp = project && stack.type === 'local' && can('OmnitronDaemon.getApp');
  const columns: TableColumn<IStackAppStatus>[] = [
    { id: 'name', label: 'Application', rowHeader: true, render: app => <Box sx={{ overflowWrap: 'anywhere' }}>
      {canOpenApp
        ? <Link component={RouterLink} to={appHref(project!, stack.name, app.name)} underline="hover" sx={{ fontWeight: 600 }}>{app.name}</Link>
        : <Typography variant="body2" sx={{ fontWeight: 600 }}>{app.name}</Typography>}
      <Typography component="div" variant="caption" color="text.secondary">
        {[(details || app.instances !== 1) && `${app.instances} ${app.instances === 1 ? 'instance' : 'instances'}`,
          details && app.pid != null && `PID ${app.pid}`, details && app.uptime > 0 && `Up ${formatUptime(app.uptime)}`,
          app.restarts > 0 && `${app.restarts} ${app.restarts === 1 ? 'restart' : 'restarts'}`].filter(Boolean).join(' · ')}
      </Typography>
    </Box> },
    { id: 'status', label: 'Process', render: app => <Chip size="small" variant="outlined" label={app.status} color={statusColor(app.status)} /> },
    { id: 'health', label: 'Health', render: app => <ApplicationHealthStatus status={app.health} /> },
  ];
  return <Card component="section" aria-label="Applications" variant="outlined">
    <CardContent>
      <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
        <Typography component="h2" variant="subtitle1">Applications</Typography>
        {stack.apps.length > 0 && <Button size="small" variant={details ? 'outlined' : 'text'}
          aria-pressed={details} onClick={() => setDetails(value => !value)}>Process details</Button>}
      </Stack>
      <Table columns={columns} data={stack.apps} rowKey="handleKey" dense scrollLabel="Stack applications"
        containerSx={{ border: 'none', borderRadius: 0 }} sx={{ '& .MuiTableCell-root': { px: { xs: 0.75, sm: 1.5 } },
          '& .MuiChip-root': { height: 'auto', minHeight: 24 }, '& .MuiChip-label': { whiteSpace: 'normal', overflowWrap: 'anywhere' } }}
        emptyContent={incompleteAppInventory(stack) ? 'Application inventory incomplete.' : 'No applications reported.'} />
    </CardContent>
  </Card>;
}

function replicationWords(nodes: IStackNodeStatus[]) {
  if (nodes.length === 0) return 'No nodes configured';
  const findings = nodes.map(node => node.syncStatus && syncFinding(node.syncStatus));
  const behind = findings.filter(finding => finding?.state === 'behind' || finding?.state === 'backlogged').length;
  const catchingUp = findings.filter(finding => finding?.state === 'catching-up').length;
  const unknown = findings.filter(finding => finding?.state === 'unknown').length;
  const silent = findings.filter(finding => !finding).length;
  // Even a current queue may have rejected rows or missing reconciliation evidence.
  const issues = findings.filter((finding, index) => finding && inSync(finding) &&
    (syncSeverity(finding) !== 'success' || nodes[index]?.syncStatus?.lastError)).length;
  return [behind > 0 && `${behind} of ${nodes.length} behind`, catchingUp > 0 && `${catchingUp} catching up`,
    unknown > 0 && `${unknown} queue age unavailable`, silent > 0 && `${silent} not reporting`,
    issues > 0 && `Check replication on ${issues} ${issues === 1 ? 'node' : 'nodes'}`].filter(Boolean).join(', ') || 'replication in sync';
}

function Nodes({ stack }: { stack: IStackInfo }) {
  const remote = stack.type !== 'local';
  // Older inventories lack placements. Only then use the node's compatibility field.
  const nodeKey = (node: Pick<IStackNodeStatus, 'host' | 'port'>) => JSON.stringify([node.host, node.port]);
  const observed = new Map(stack.placements?.map(node => [nodeKey(node), node.appsObserved] as const));
  const appsObserved = (node: IStackNodeStatus) => observed.get(nodeKey(node)) ?? node.connected;
  const columns: TableColumn<IStackNodeStatus>[] = [
    { id: 'host', label: 'Node', rowHeader: true, render: node => <Box>
      <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{node.host}:{node.port}</Typography>
      <Typography variant="caption" color="text.secondary">{[node.label, node.role, node.daemonRole].filter(Boolean).join(' · ')}</Typography>
    </Box> },
    { id: 'connected', label: 'Application inventory', render: node => appsObserved(node) ? 'Inventory observed' : 'Inventory unavailable' },
    ...(remote ? [{ id: 'syncStatus', label: 'Replication', render: (node: IStackNodeStatus) => {
      if (!node.syncStatus) return 'Not reported';
      const finding = syncFinding(node.syncStatus);
      return <Box sx={{ overflowWrap: 'anywhere' }}>
        <Typography variant="body2" color={syncSeverity(finding) === 'warning' ? 'warning.main' : 'text.primary'}>{syncWords(finding)}</Typography>
        {node.syncStatus.lastSyncAt != null && <Typography variant="caption" color="text.secondary">Last sync {new Date(node.syncStatus.lastSyncAt).toLocaleString()}</Typography>}
        {node.syncStatus.lastError && <Typography variant="body2" color="error.main">{node.syncStatus.lastError}</Typography>}
      </Box>;
    } }] : []),
    { id: 'lastSeen', label: 'Last seen', render: node => node.lastSeen != null ? new Date(node.lastSeen).toLocaleString() : 'Not reported' },
  ];
  return <Card component="section" aria-label="Nodes" variant="outlined">
    <CardContent>
      <Typography component="h2" variant="subtitle1">Nodes</Typography>
      {remote && stack.nodes.length > 0 && <Typography variant="body2" color="text.secondary" sx={{ my: 0.5 }}>
        {stack.nodes.filter(appsObserved).length}/{stack.nodes.length} node inventories observed · {replicationWords(stack.nodes)}
      </Typography>}
      <Table columns={columns} data={stack.nodes} dense rowKey={nodeKey}
        scrollLabel="Stack nodes" sx={{ minWidth: remote ? 620 : 380 }} containerSx={{ border: 'none', borderRadius: 0 }} emptyContent="No nodes configured" />
      {remote && <Box component="dl" sx={{ m: 0, mt: 1.5, display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 1,
        typography: 'body2', '& dt': { color: 'text.secondary' }, '& dd': { m: 0 } }}>
        <dt>Started</dt><dd>{stack.startedAt
          ? new Date(stack.startedAt).toLocaleString() + ', as its nodes report'
          : 'unknown — no node reported an app of it running'}</dd>
        {stack.attachedAt && <><dt>Attached</dt><dd>{new Date(stack.attachedAt).toLocaleString()} — by this master</dd></>}
      </Box>}
    </CardContent>
  </Card>;
}

export function StackRuntime({ stack }: { stack: IStackInfo }) {
  return <Stack spacing={2}>
    <Box sx={sectionGrid}><Applications stack={stack} /><StackInfrastructure stack={stack} /></Box>
    {(stack.nodes.length > 0 || stack.type !== 'local') && <Nodes stack={stack} />}
  </Stack>;
}
