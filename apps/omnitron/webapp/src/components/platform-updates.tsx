import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem,
  Select, Stack, Typography } from '@omnitron-dev/prism/ui';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { nodes as nodesRpc } from 'src/netron/client';
import { OperationStatus } from './operation-status';

type Report = NonNullable<Awaited<ReturnType<typeof nodesRpc.getPlatformUpdate>>>;
type Permissions = { operator: string; canUpdate: boolean; onSettled?: () => void };
const steps = {
  ready: 'Ready for review',
  requested: 'Request received',
  preparing: 'Preparing the release',
  staging: 'Transferring the release',
  checking: 'Checking readiness and rollback',
  updating: 'Updating Omnitron',
  verifying: 'Checking the new installation',
  accepted: 'Update verified',
  'rolled-back': 'Previous release restored',
  unconfirmed: 'The controller has not confirmed the outcome.',
  expired: 'This plan has expired.',
} satisfies Record<Report['phase'], string>;

const finished = (r: Report) => r.phase === 'accepted' || r.phase === 'rolled-back';
const commit = /^[a-f0-9]{40}$/;
function matches(r: Report, nodeId: string, submitted: string | null, prior?: Report | null) {
  if (r?.nodeId !== nodeId || typeof r.phase !== 'string' || !Object.hasOwn(steps, r.phase) ||
    typeof r.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(r.id) ||
    (submitted !== null && submitted !== r.id) || typeof r.review !== 'string' || !/^[a-f0-9]{64}$/.test(r.review) ||
    typeof r.commit !== 'string' || !commit.test(r.commit) || typeof r.from !== 'string' || !commit.test(r.from) ||
    r.from === r.commit || typeof r.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(r.version) ||
    !Array.isArray(r.stacks) || r.stacks.length > 1000 || new Set(r.stacks).size !== r.stacks.length ||
    !r.stacks.every(s => typeof s === 'string' && /^\w[\w.-]*\/\w[\w.-]*$/.test(s)) ||
    ![r.updatedAt, r.expiresAt].every(t => typeof t === 'string' && Number.isFinite(Date.parse(t)) &&
      new Date(t).toISOString() === t)) return false;
  // A different plan requires a new review, even if it targets the same release.
  return !prior || (prior.id === r.id && prior.review === r.review && prior.from === r.from && prior.commit === r.commit &&
    prior.version === r.version && prior.expiresAt === r.expiresAt && JSON.stringify(prior.stacks) === JSON.stringify(r.stacks) &&
    Date.parse(prior.updatedAt) <= Date.parse(r.updatedAt) && (prior.phase === 'ready' || r.phase !== 'ready') &&
    (!finished(prior) || prior.phase === r.phase));
}

function identity(node: INodeWithStatus) {
  return JSON.stringify([node.id, node.createdAt, node.updatedAt, node.host, node.daemonPort, node.name]);
}
const button = { minHeight: 44, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' };

export function PlatformUpdates({ nodes, ...permissions }: Permissions & { nodes: INodeWithStatus[] }) {
  const label = useId();
  const [selection, select] = useState('');
  const [open, setOpen] = useState(false);
  const remote = nodes.filter(node => node.isLocal === false);
  const node = remote.find(n => identity(n) === selection);
  useEffect(() => {
    if (!node) { setOpen(false); select(''); }
  }, [node]);
  return (
    <Card variant="outlined" component="section" aria-label="Update Omnitron" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <CardContent>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} sx={{ alignItems: { md: 'center' } }}>
          <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>
            <Typography component="h3" variant="subtitle2">Update Omnitron</Typography>
            <Typography variant="body2" color="text.secondary">Update the owner, guardian and backend together on one node.</Typography>
          </Box>
          {remote.length ? <>
            <Box sx={{ minWidth: 0, flex: { md: '0 1 20rem' } }}>
              <Typography id={label} component="div" variant="caption">Remote node</Typography>
              <Select fullWidth size="small" labelId={label} displayEmpty value={node ? selection : ''}
                renderValue={() => node ? node.name : 'Choose a node'} onChange={e => select(e.target.value)}
                SelectDisplayProps={{ style: { whiteSpace: 'normal', overflowWrap: 'anywhere', height: 'auto' } }}>
                {remote.map(n => <MenuItem key={n.id} value={identity(n)} sx={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                  <Typography variant="body2">{n.name}</Typography>
                  <Typography variant="caption" color="text.secondary">{n.host}</Typography>
                </MenuItem>)}
              </Select>
            </Box>
            <Button variant="contained" sx={button} disabled={!node} onClick={() => setOpen(true)}>Review update</Button>
          </> : <Typography variant="body2">No remote nodes registered.</Typography>}
        </Stack>
      </CardContent>
      {node && open && <UpdateDialog key={selection} node={node} {...permissions} close={() => setOpen(false)} />}
    </Card>
  );
}

const unavailable = 'Cannot read the update status. Check the controller connection.';
const changed = 'The report does not match this plan. Close this window and review the node again.';
const waiting = 'Waiting for confirmation. Console will only check the original request.';

function UpdateDialog({ node, operator, canUpdate, onSettled, close }: Permissions & { node: INodeWithStatus; close: () => void }) {
  const title = useId(), subject = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const nodeId = node.id;
  const key = 'omnitron.platform.' + JSON.stringify([operator, nodeId, node.createdAt]);
  const [submitted, setSubmitted] = useState(() => {
    try { return sessionStorage.getItem(key); } catch { return null; }
  });
  const dispatched = useRef(submitted);
  const [failure, setFailure] = useState(false);
  const [poll, setPoll] = useState(true);
  const [expired, setExpired] = useState(false);
  const notified = useRef(false);
  const { data, loading, error, refresh } = usePolledResource<{ report: Report | null }>(async previous => {
    const report = await nodesRpc.getPlatformUpdate({ nodeId });
    if (report === null) {
      if (submitted || previous?.report) throw Error(changed);
    } else if (!matches(report, nodeId, submitted, previous?.report)) throw Error(changed);
    return { report };
  }, {
    intervalMs: poll ? 3_000 : null,
    discardSuperseded: true,
    describeError: issue => issue instanceof Error && issue.message === changed ? changed : unavailable,
  });
  const report = data?.report;
  const pending = submitted && (!report || report.phase === 'ready' || report.phase === 'expired');
  const warning = error ?? (pending ? waiting : null);
  const deadline = report?.phase === 'ready' ? Date.parse(report.expiresAt) : null;
  useEffect(() => {
    if (deadline === null) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) { setExpired(true); return undefined; }
    if (remaining > 2_147_483_647) return undefined;
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  useEffect(() => {
    if (!report || !finished(report) || error) return;
    setPoll(false);
    if (notified.current || submitted !== report.id) return;
    notified.current = true;
    try {
      if (sessionStorage.getItem(key) === submitted) sessionStorage.removeItem(key);
    } catch { /* Retain the read-only marker if storage became unavailable. */ }
    onSettled?.();
  }, [report, error, key, submitted, onSettled]);

  function focusReport() {
    heading.current?.focus();
    content.current?.scrollTo({ top: 0, behavior: 'instant' });
  }
  const ready = !warning && !submitted && !failure && report?.phase === 'ready' && !expired;
  async function start() {
    if (!canUpdate || !ready || !report || dispatched.current) return;
    focusReport();
    if (Date.now() >= Date.parse(report.expiresAt)) { setExpired(true); return; }
    const { id, review } = report;
    // Persist only the operation ID. Losing the reply, closing or reloading this
    // tab must never turn an unresolved request into another write.
    try {
      const previous = sessionStorage.getItem(key);
      if (previous) { dispatched.current = previous; setSubmitted(previous); return; }
      sessionStorage.setItem(key, id);
    } catch { setFailure(true); return; }
    dispatched.current = id;
    setSubmitted(id);
    try { await nodesRpc.startPlatformUpdate({ nodeId, id, review }); }
    catch { /* Only a matching subsequent observation establishes the outcome. */ }
    finally { void refresh(); }
  }

  return (
    <Dialog open fullWidth maxWidth="xs" onClose={close} aria-labelledby={title + ' ' + subject}
      slotProps={{ paper: { sx: { m: 1.5, width: 'calc(100% - 24px)', overflowWrap: 'anywhere' } } }}>
      <DialogTitle id={title} ref={heading} tabIndex={-1} sx={{ p: 2, fontSize: '1rem', lineHeight: 1.25, outlineOffset: -3 }}>
        {submitted || (report && report.phase !== 'ready') ? 'Update status' : 'Update Omnitron'}
      </DialogTitle>
      <DialogContent dividers tabIndex={0} role="region" aria-label="Update information" ref={content}
        sx={{ p: 2, outlineOffset: -3, '& .MuiAlert-root': { px: 1.25 }, '& .MuiAlert-message': { minWidth: 0 } }}>
        <Stack spacing={1.25} sx={{ minWidth: 0 }}>
          <Box>
            <Typography id={subject} variant="subtitle2" component="p">on {node.name}</Typography>
            <Typography variant="caption" color="text.secondary">{node.host}</Typography>
          </Box>
          <OperationStatus active={loading} label="Checking for a release" />
          {failure && <Alert icon={false} severity="error">Tab storage is unavailable. No update was sent.</Alert>}
          {warning && <Alert icon={false} severity="warning">{warning}</Alert>}
          {!warning && report === null && <Typography role="status" variant="body2">No release has been prepared for this node.</Typography>}
          {report && <>
            {!warning && (report.phase === 'ready'
              ? expired && <Alert icon={false} severity="warning">{steps.expired}</Alert>
              : finished(report) || report.phase === 'unconfirmed' || report.phase === 'expired'
                ? <Alert icon={false} role="status" severity={report.phase === 'accepted' ? 'success' : 'warning'}>{steps[report.phase]}</Alert>
                : <OperationStatus active label={steps[report.phase]} showWaitTime={false} />)}
            <Typography variant="body2">Target <strong>Omnitron {report.version}</strong></Typography>
            <Typography variant="body2">{report.stacks.length ? 'Stacks in scope' : 'No application stacks in scope.'}</Typography>
            {report.stacks.length > 0 && <Box component="ul" sx={{ m: 0, pl: 2.5, typography: 'body2' }}>
              {report.stacks.map(stack => <li key={stack}>{stack}</li>)}
            </Box>}
            <Typography variant="body2">Includes the owner, guardian and backend. The previous build <code>{report.from.slice(0, 12)}</code> is the rollback target.</Typography>
            <Box component="details" sx={{ typography: 'caption' }}>
              <Box component="summary" sx={{ cursor: 'pointer', py: 0.5 }}>Update details</Box>
              <Box>From <code>{report.from}</code></Box>
              <Box>To <code>{report.commit}</code></Box>
              <Box>Request <code>{report.id}</code></Box>
              <Box>Updated {new Date(report.updatedAt).toLocaleString()}</Box>
            </Box>
            {ready && <>
              <Typography variant="caption" color="text.secondary">Review expires {new Date(report.expiresAt).toLocaleString()}</Typography>
              <Alert icon={false} severity="warning" role="note">The node and its services may be briefly unavailable during the update.</Alert>
              {!canUpdate && <Typography variant="body2">You have read-only access to this update.</Typography>}
            </>}
          </>}
        </Stack>
      </DialogContent>
      <DialogActions disableSpacing sx={{ gap: 1, flexWrap: 'wrap', p: 1.5, '& button': button }}>
        <Button autoFocus onClick={close}>Close</Button>
        {(warning || report === null || report?.phase === 'unconfirmed') && <Button onClick={() => { focusReport(); void refresh(); }}>Check status</Button>}
        {canUpdate && ready && <Button variant="contained" onClick={start}>Update to {report.version}</Button>}
      </DialogActions>
    </Dialog>
  );
}
