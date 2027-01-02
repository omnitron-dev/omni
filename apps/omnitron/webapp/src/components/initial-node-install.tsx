import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { nodes as nodesRpc } from 'src/netron/client';
import { OperationElapsed, OperationStatus } from './operation-status';

type Receipt = NonNullable<Awaited<ReturnType<typeof nodesRpc.getInitialNodeInstall>>>;
const steps = {
  inspecting: 'Checking Linux and the existing installation',
  preparing: 'Preparing the verified build',
  transferring: 'Transferring and checking the software',
  installing: 'Installing Omnitron',
  registering: 'Registering the node',
  starting: 'Starting the platform',
  verifying: 'Verifying owner, guardian and backend',
  ready: 'Installation verified',
  blocked: 'Installation blocked',
} satisfies Record<Receipt['phase'], string>;

const transfers = {
  capacity: 'Checking the destination and available space',
  verifier: 'Transferring the package verifier',
  archive: 'Transferring and checking the Linux package',
  extract: 'Unpacking the Linux package',
  source: 'Checking the unpacked files and runtime',
  stage: 'Preparing the maintenance copy',
  verify: 'Verifying the maintenance copy',
  copy: 'Preparing files for the service account',
} satisfies Record<NonNullable<Receipt['transferStep']>, string>;

export function initialInstallCandidate(node: INodeWithStatus, connected: boolean) {
  const s = node.status;
  return node.isLocal === false && !connected && (!s || (s.nodeId === node.id &&
    (!s.os || (s.os.platform.toLowerCase() === 'linux' && ['x64', 'amd64', 'x86_64'].includes(s.os.arch))) &&
    s.omnitronConnected !== true &&
    !s.omnitronVersion && !s.omnitronPid && !s.omnitronRole && s.omnitronUptime == null));
}

// Keep a request ID in this tab, never the receipt. Once the controller has
// confirmed completion, this ID is only for reading that same final result.
const receiptPrefix = 'receipt:';
function marker(operator: string, node: INodeWithStatus) {
  return 'omnitron.initial.' + JSON.stringify([operator, node.id, node.createdAt]);
}

export function trackedInstall(operator: string, node: INodeWithStatus) {
  try {
    const value = sessionStorage.getItem(marker(operator, node));
    if (!value) return null;
    const receiptOnly = value.startsWith(receiptPrefix);
    return { id: receiptOnly ? value.slice(receiptPrefix.length) : value, receiptOnly };
  } catch { return null; }
}

function matches(record: Receipt, nodeId: string, id: string | null, previous?: Receipt | null) {
  if (!record || record.nodeId !== nodeId || typeof record.id !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.id) ||
    (id !== null && record.id !== id) || typeof record.phase !== 'string' || !Object.hasOwn(steps, record.phase) ||
    !Number.isSafeInteger(record.startedAt) || record.startedAt <= 0 ||
    !Number.isSafeInteger(record.updatedAt) || record.updatedAt < record.startedAt ||
    typeof record.commit !== 'string' || (record.commit !== '' && !/^[a-f0-9]{40}$/.test(record.commit)) ||
    typeof record.artifact !== 'string' || (record.artifact !== '' && !/^[a-f0-9]{64}$/.test(record.artifact)) ||
    (record.phase !== 'blocked' && (!record.commit || record.error !== undefined || record.retryable !== undefined)) ||
    (record.phase !== 'blocked' && record.phase !== 'inspecting' && !record.artifact) ||
    (record.transferStep !== undefined && (record.phase !== 'transferring' ||
      typeof record.transferStep !== 'string' || !Object.hasOwn(transfers, record.transferStep))) ||
    (record.error !== undefined && typeof record.error !== 'string')) return false;
  if (previous && (previous.id !== record.id || previous.startedAt !== record.startedAt ||
    previous.updatedAt > record.updatedAt || (previous.commit && record.commit !== previous.commit) ||
    (previous.artifact && record.artifact !== previous.artifact))) return false;
  if (record.phase !== 'ready') return true;
  if (!record.artifact || !record.commit || !record.roles) return false;
  const { ownerPid, guardianPid, backendPid } = record.roles;
  const pids = [ownerPid, guardianPid, backendPid];
  return new Set(pids).size === 3 && pids.every(pid => Number.isSafeInteger(pid) && pid > 0);
}

const invalid = 'The controller report does not match this installation. Check the node diagnostics.';
const unavailable = 'Cannot read the installation status. Check the controller connection.';
const uncertain = 'Waiting for the controller to confirm this request. Console will only check its status.';

export function InitialInstallDialog({ node, operator, available, onClose, onVerified }: {
  node: INodeWithStatus;
  operator: string;
  available: boolean;
  onClose: () => void;
  onVerified: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const title = useId();
  const subject = useId();
  const description = useId();
  const nodeId = node.id;
  const key = marker(operator, node);
  const [saved] = useState(() => trackedInstall(operator, node));
  const [attempt, setAttempt] = useState(saved?.id ?? null);
  const [poll, setPoll] = useState(Boolean(attempt) && !saved?.receiptOnly);
  const sent = useRef<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [ack, setAck] = useState<Receipt | null>(null);
  const notified = useRef<string | null>(null);

  // The initial read is passive. Only the confirmation handler may issue work.
  // A lost reply, a null read or another request's result cannot unlock a repeat.
  const { data, loading, error, refresh } = usePolledResource<{ record: Receipt | null }>(async previous => {
    const record = await nodesRpc.getInitialNodeInstall({ nodeId });
    if (saved?.receiptOnly && record?.phase !== 'ready') throw new Error(invalid);
    if (record === null) {
      if (attempt || previous?.record) throw new Error(uncertain);
    } else if (!matches(record, nodeId, attempt, previous?.record)) throw new Error(invalid);
    return { record };
  }, {
    resourceKey: attempt,
    intervalMs: poll ? 2_000 : null,
    describeError: err => err instanceof Error && [invalid, uncertain].includes(err.message) ? err.message : unavailable,
  });
  const record = data?.record;
  const mismatch = record && ack && !matches(record, nodeId, ack.id, ack);
  const warning = failure ?? (mismatch ? invalid : error);
  const verified = !warning && record?.phase === 'ready';
  const blocked = !warning && record?.phase === 'blocked';
  const finished = verified || blocked;
  const mayStart = !saved?.receiptOnly && available && !loading && !warning &&
    (record === null || (blocked && record.retryable === true));

  useEffect(() => {
    if (!record || warning) return;
    setPoll(!finished);
    if (!finished) return;
    sent.current = null;
    if (saved?.receiptOnly) return;
    try {
      if (sessionStorage.getItem(key) === attempt) {
        if (verified) sessionStorage.setItem(key, receiptPrefix + record.id);
        else if (attempt) sessionStorage.removeItem(key);
      }
    } catch { /* A retained request still requires a fresh controller read. */ }
    if (verified && attempt === record.id && notified.current !== attempt) {
      notified.current = attempt;
      onVerified();
    }
  }, [record, warning, finished, attempt, key, verified, onVerified, saved]);

  function focusResult() {
    heading.current?.focus();
    content.current?.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function confirm() {
    if (!mayStart || sent.current) return;
    focusResult();
    let id: string;
    try {
      id = crypto.randomUUID();
      sessionStorage.setItem(key, id);
      sent.current = id;
    } catch {
      setFailure('Console needs a secure browser context and tab storage to track the request. No installation was sent.');
      return;
    }
    setAck(null);
    setAttempt(id);
    setPoll(true);
    try {
      const response = await nodesRpc.installInitialNode({ nodeId, id });
      if (sent.current !== id) return;
      if (matches(response, nodeId, id)) setAck(response);
      else setFailure(invalid);
    } catch {
      // A transport failure can follow a successful dispatch. Poll the same ID.
    }
  }

  return (
    <Dialog open onClose={onClose} aria-labelledby={title + ' ' + subject} aria-describedby={description} fullWidth maxWidth="xs"
      slotProps={{ paper: { sx: { m: 1.5, width: 'calc(100% - 24px)', overflowWrap: 'anywhere' } } }}>
      <DialogTitle id={title} ref={heading} tabIndex={-1}
        sx={{ px: 2, py: 1.5, fontSize: '1rem', lineHeight: 1.25, outlineOffset: -3 }}>
        {attempt || record ? 'Installation status' : 'Install Omnitron'}
      </DialogTitle>
      {/* A new explicit request gets a fresh viewport, even during keyboard scrolling.
          Subsequent reports keep the same scroller and the operator's focus. */}
      <DialogContent key={attempt} ref={content} dividers tabIndex={0} role="region" aria-label="Installation information"
        sx={{ p: 2, outlineOffset: -3, '& .MuiAlert-root': { px: 1.25 } }}>
        <Stack spacing={1.25} sx={{ minWidth: 0 }}>
          {warning && <Alert icon={false} severity={failure ? 'error' : 'warning'}>{warning}</Alert>}
          {!available && !attempt && !record && <Alert icon={false} severity="warning">
            The node details have changed or Omnitron is already running. Refresh the directory and check Diagnostics.
          </Alert>}
          {loading && (!attempt || saved?.receiptOnly) && <OperationStatus active label="Checking installation history" />}
          {(!saved?.receiptOnly && !warning && !finished && (attempt || record)) &&
            <OperationStatus active showWaitTime={!record} label={!record ? 'Waiting for confirmation' :
              record.transferStep ? transfers[record.transferStep] : steps[record.phase]} />}
          {verified && <Alert icon={false} role="status" severity="success">
            {steps.ready} · Owner PID {record.roles!.ownerPid} · Guardian PID {record.roles!.guardianPid} · Backend PID {record.roles!.backendPid}
          </Alert>}
          {blocked && <Alert icon={false} severity="error">{steps.blocked}. {record.error || 'Check the node diagnostics.'}</Alert>}
          <Box>
            <Typography id={subject} component="p" variant="subtitle2">on {node.name}</Typography>
            <Typography variant="caption" color="text.secondary">{node.host}</Typography>
          </Box>
          {verified ? <Typography variant="body2" id={description}>
            At verification on {new Date(record.updatedAt).toLocaleString()}, startup on reboot was enabled and
            no applications were registered. Open Diagnostics for the current connection status.
          </Typography> : saved?.receiptOnly ? <Typography variant="body2" id={description}>
            Console only reads the original installation record. Open Diagnostics for the current connection status.
          </Typography> : <Typography variant="body2" id={description}>
            No applications will be installed. The controller selects the software and a verified build for x86-64 Debian
            or Ubuntu, then sets up the owner, guardian and backend to start now and on reboot.
          </Typography>}
          {(attempt || record) && <Stack spacing={0.5}>
            {record && <OperationElapsed label={finished ? 'Duration' : 'Elapsed'} from={record.startedAt}
              until={finished ? record.updatedAt : undefined} />}
            {record?.commit && <Typography variant="body2">Build <code>{record.commit.slice(0, 12)}</code></Typography>}
            <Box component="details" sx={{ typography: 'caption' }}>
              <Box component="summary" sx={{ cursor: 'pointer', py: 0.5 }}>Installation details</Box>
              <Box>Node <code>{nodeId}</code></Box>
              <Box>Request <code>{attempt ?? record?.id}</code></Box>
              {record?.commit && <Box>Commit <code>{record.commit}</code></Box>}
              {record?.artifact && <Box>Artifact SHA-256 <code>{record.artifact}</code></Box>}
              {record && <Box>Updated {new Date(record.updatedAt).toLocaleString()}</Box>}
            </Box>
          </Stack>}
          {attempt && !saved?.receiptOnly && !finished && <Typography variant="caption" color="text.secondary">
            You can close this window and return to Installation status on this node. Closing keeps the request active.
          </Typography>}
        </Stack>
      </DialogContent>
      <DialogActions disableSpacing sx={{ gap: 1, flexWrap: 'wrap', p: 1.5,
        '& button': { minHeight: 44, maxWidth: '100%', whiteSpace: 'normal' } }}>
        <Button autoFocus onClick={onClose}>Close</Button>
        {!failure && (warning || (blocked && !mayStart)) && <Button onClick={() => {
          focusResult();
          void refresh();
        }}>Check status</Button>}
        {mayStart && <Button variant="contained" onClick={confirm} aria-label={blocked ? 'Retry installation' : 'Install Omnitron'}>
          {blocked ? 'Retry' : 'Install'}
        </Button>}
      </DialogActions>
    </Dialog>
  );
}
