import { useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { assertPreparationReceipt, preparationFromRun } from '@omnitron-dev/omnitron/release-reading';
import { invokeStackLifecycle, pipelines } from 'src/netron/client';
import { capturedBuild, type CapturedBuild } from 'src/utils/deployment-activity';

interface Props {
  source: CapturedBuild;
  current: CapturedBuild | null;
  onClose: () => void;
  onSettled: () => void;
}

export function IssuerIdentity({ source, digest }: { source: CapturedBuild; digest?: string }) {
  return <Stack spacing={0.5} sx={{ overflowWrap: 'anywhere', typography: 'body2' }}>
    <div>{source.project} / {source.stack} → <strong>{source.nodeId}</strong></div>
    <div>{source.release} · <code>{source.projectCommit.slice(0, 12)}</code></div>
    <Box component="details" sx={{ typography: 'caption', '& summary': { cursor: 'pointer', color: 'primary.main' } }}>
      <summary>Build details</summary>
      <div>Project commit · <code>{source.projectCommit}</code></div>
      <div>SDK commit · <code>{source.omniCommit}</code></div>
      <div>Manifest SHA-256 · <code>{source.manifestSha256}</code></div>
      <div>Declarations SHA-256 · <code>{source.declarationsSha256}</code></div>
      <div>Pipeline run · {source.runId}</div>
      {digest && <div>Preparation · <code>{digest}</code></div>}
    </Box>
  </Stack>;
}

/** Only a matching full issuer run authorizes the controller to inspect these paths. */
export function PrepareIssuerReleaseDialog({ source, current, onClose, onSettled }: Props) {
  const [sourceRoot, setSourceRoot] = useState('');
  const [storeRoot, setStoreRoot] = useState('');
  const [transfer, setTransfer] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const generation = useRef(0);
  const changed = JSON.stringify(current) !== JSON.stringify(source);
  useLayoutEffect(() => () => { generation.current++; }, [changed]);
  const locked = pending || changed || sent;
  const ready = !locked && sourceRoot.trim() && storeRoot.trim();

  async function prepare() {
    if (!ready) return;
    setPending(true);
    setFailure(null);
    const ticket = generation.current;
    let dispatched = false;
    try {
      const run = await pipelines.getRunStatus({ runId: source.runId });
      const request = preparationFromRun(run, source, {
        sourceRoot: sourceRoot.trim(), storeRoot: storeRoot.trim(),
        ...(transfer.trim() && { fileTransferId: transfer.trim() }),
      });
      if (ticket !== generation.current || JSON.stringify(capturedBuild(run ?? undefined, source, source.nodeId)) !== JSON.stringify(source))
        throw Error('The build or recipient changed. Reopen this release before preparing it.');
      dispatched = true;
      setSent(true);
      const receipt = await invokeStackLifecycle('prepareRemoteReleaseSource', request);
      assertPreparationReceipt(request, receipt, source.projectCommit);
      setResult(receipt.digest);
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setPending(false);
      if (dispatched) onSettled();
    }
  }

  return <Dialog open onClose={pending ? undefined : onClose} fullWidth maxWidth="sm">
    <DialogTitle>Prepare release</DialogTitle>
    <DialogContent>
      <Stack spacing={1.5} sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
        <IssuerIdentity source={source} digest={result ?? undefined} />
        <Typography variant="body2">Verify the delivered release while applications keep running.</Typography>
        <TextField label="Source directory on controller" required size="small" disabled={locked} value={sourceRoot}
          helperText="Absolute path to the clean checkout at the project commit." onChange={e => setSourceRoot(e.target.value)} />
        <TextField label="Release store on controller" required size="small" disabled={locked} value={storeRoot}
          helperText="Absolute path to the directory containing the release folder." onChange={e => setStoreRoot(e.target.value)} />
        <TextField label="Files transfer ID (optional)" size="small" disabled={locked} value={transfer}
          helperText="Link the completed transfer for this release and recipient." onChange={e => setTransfer(e.target.value)} />
        {changed && !sent && <Alert severity="warning">The build or recipient is no longer available as reviewed. Recheck the deployment before preparing.</Alert>}
        {failure && <Alert severity="error">{failure}{sent && ' Check Registration before retrying.'}</Alert>}
        {result && <Alert severity="success">Release prepared. Review deployment separately.</Alert>}
      </Stack>
    </DialogContent>
    <DialogActions>
      <Button size="small" disabled={pending} onClick={onClose}>{sent ? 'Close' : 'Cancel'}</Button>
      {(!sent || pending) && <Button size="small" variant="contained" disabled={!ready} onClick={prepare}>{pending ? 'Preparing…' : 'Prepare'}</Button>}
    </DialogActions>
  </Dialog>;
}
