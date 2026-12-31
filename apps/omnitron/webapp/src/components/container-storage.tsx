import { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { StorageSnapshot } from '@omnitron-dev/omnitron/dto/services';
import { minioHeadroom, storageMargin } from '@omnitron-dev/omnitron/runtime-space';
import { Alert } from '@omnitron-dev/prism/components/alert';
import { ReviewDialog } from '@omnitron-dev/prism/components/confirm-dialog';
import { usePolledResource } from 'src/hooks/use-polled-resource';
import { infra } from 'src/netron/client';
import { formatBytes } from 'src/utils/metric-series';

type ScopeLabel = (project?: string, stack?: string) => string | null;
const hostLabels = { vm: 'VM storage', backing: 'Backing disk', scratch: 'Scratch space' };
const useLabels = { 'minio-data': 'MinIO data', 'postgres-data': 'PostgreSQL data', 'postgres-wal': 'PostgreSQL WAL' };
const minioWarnings = {
  floor: 'MinIO write limit reached. Free space is at or below the 1% reserve.',
  'unknown-size': 'A PUT of unknown size needs more than 1 GiB above the 1% reserve. A 1 GiB part also exceeds the limit.',
  part: 'A 1 GiB upload part needs more than 2 GiB above the 1% reserve.',
};

// Keep only displayable fields. Gaps can contain container names and
// diagnostics from other stacks. A group minimum can belong to another use.
function readings(snapshot: StorageSnapshot, scopeLabel: ScopeLabel) {
  const measured = Date.parse(snapshot.measuredAt), expires = Date.parse(snapshot.expiresAt);
  if (!(measured < expires) || snapshot.writeVerified !== false || !Array.isArray(snapshot.gaps))
    throw Error('Invalid storage observation');
  let partial = snapshot.gaps.length > 0;
  function row(label: string, sample: { role: string; availableBytes: number; totalBytes: number }, detail = '') {
    const { availableBytes, totalBytes } = sample;
    if (typeof label !== 'string' || !Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(totalBytes) ||
        totalBytes <= 0 || availableBytes < 0 || availableBytes > totalBytes) {
      partial = true;
      return [];
    }
    const minio = sample.role === 'minio-data' ? minioHeadroom(availableBytes, totalBytes) : null;
    return [{ role: sample.role, label, detail, availableBytes, totalBytes, minio }];
  }
  const host = snapshot.host.flatMap(item => row(hostLabels[item.role], item));
  const volumes = snapshot.volumes.flatMap(group => {
    const uses = group.uses.flatMap(use => {
      if ([use.project, use.stack, use.service].some(name => name != null && (typeof name !== 'string' || /[/\\]/.test(name)))) {
        partial = true;
        return [];
      }
      const scope = scopeLabel(use.project, use.stack);
      if (scope === null) return [];
      return row(useLabels[use.role], use, [scope, use.service].filter(Boolean).join(' · '));
    });
    // Hidden quotas cannot supply a number or an identity to this view.
    const margin = storageMargin(uses, group.uses.some(item => item.role === 'minio-data'));
    return margin ? [{ uses, margin, varies: uses.some(use => use.totalBytes !== margin.reading.totalBytes) }] : [];
  });
  return { measured, expires, partial, host, volumes };
}

type Readings = ReturnType<typeof readings>;

type Margin = Readings['volumes'][number]['margin'];

function Capacities({ rows, margin, fresh }: { rows: Readings['host']; margin: Margin | undefined; fresh: boolean }) {
  return <Box component="dl" sx={{ m: 0, display: 'grid', alignItems: 'baseline', columnGap: 2,
    overflowWrap: 'anywhere', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'minmax(0, 1fr) auto' } }}>
    {rows.map(({ label, detail, availableBytes, totalBytes, minio }, index) => (
      <Box key={index} sx={{ display: 'contents' }}>
        <Typography component="dt" variant="body2" sx={{ pt: 0.75 }}>
          {label}
          {detail && <Typography component="span" sx={{ display: 'block' }} variant="caption" color="text.secondary">{detail}</Typography>}
        </Typography>
        <Typography component="dd" variant="body2" sx={{ m: 0, fontVariantNumeric: 'tabular-nums' }}>
          <strong>{formatBytes(availableBytes)} free</strong> of {formatBytes(totalBytes)}
        </Typography>
        {fresh && margin && margin.reading === rows[index] && <ReserveNotice margin={margin} />}
        {minio?.limit && <Box component="dd" sx={{ gridColumn: '1 / -1', m: 0, mt: 0.5 }}>
          <Alert severity={minio.limit === 'floor' ? 'error' : 'warning'} variant="soft" sx={{ py: 0 }}>
            {minioWarnings[minio.limit]}
            {minio.largest >= 0 && <> Maximum known PUT or part by space alone is {minio.largest.toLocaleString()} bytes.</>}
          </Alert>
        </Box>}
      </Box>
    ))}
  </Box>;
}

function ReserveNotice({ margin }: { margin: Margin }) {
  const { reading, marginBytes, reserveBytes } = margin;
  if (reading.minio?.limit) return null;
  return <Typography component="dd" variant="body2" sx={{ gridColumn: '1 / -1', m: 0, mt: 0.5, px: 1, py: 0.5,
    borderRadius: 1, bgcolor: 'action.hover', fontVariantNumeric: 'tabular-nums' }}>
    {marginBytes > 0 ? <>
      <strong>{formatBytes(marginBytes)} above the {formatBytes(reserveBytes)} reserve</strong>
      <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        Lowest visible margin{marginBytes >= 1024 && <> · {marginBytes.toLocaleString()} bytes</>}
      </Typography>
    </> : <strong>
      No room for new background writes. {reading.label} is {marginBytes === 0 ? 'at' : formatBytes(-marginBytes) + ' below'} the {formatBytes(reserveBytes)} reserve.
    </strong>}
  </Typography>;
}

function Snapshot({ data }: { data: Readings }) {
  const { measured, expires, partial, host, volumes } = data;
  const [now, setNow] = useState(Date.now);
  const expired = now >= expires;
  const fresh = !expired && now >= measured;
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setNow(expires), expires - Date.now());
    return () => window.clearTimeout(timer);
  }, [expired, expires]);
  return <Stack spacing={1.5}>
    <Typography role="status" variant="body2">
      Measured <time dateTime={new Date(measured).toISOString()}>{new Date(measured).toLocaleString()}</time>
      {' · '}{expired ? 'Snapshot expired. Check again for current margins.' : measured > now ? 'Check controller clock'
        : <>Expires <time dateTime={new Date(expires).toISOString()}>{new Date(expires).toLocaleTimeString()}</time></>}
    </Typography>
    {partial && <Alert severity="warning">Incomplete coverage. Some local storage could not be measured.</Alert>}
    <Typography variant="caption" color="text.secondary">
      Margins are shown before subtracting pending reservations. This check reserves no space. Writes were not tested.
      {' '}Mounts can overlap. Do not add the values.
    </Typography>
    {host.length > 0 && <Box>
      <Typography variant="subtitle2">Host · shared across projects</Typography>
      <Capacities rows={host} margin={storageMargin(host)} fresh={fresh} />
    </Box>}
    {volumes.map(({ uses, margin, varies }, index) => (
      <Box key={index} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
        <Typography variant="subtitle2">Filesystem {index + 1}</Typography>
        {varies && <Typography variant="caption" color="text.secondary">Capacity limits differ by mount.</Typography>}
        <Capacities rows={uses} margin={margin} fresh={fresh} />
      </Box>
    ))}
    {!volumes.length && <Typography variant="body2">No MinIO or PostgreSQL readings in this scope.</Typography>}
  </Stack>;
}

export function ContainerStorage({ scopeLabel }: { scopeLabel: ScopeLabel }) {
  // A new reader per explicit request retires every earlier result, including
  // delayed replies after closing the dialog. Inventory polls never trigger it.
  const [request, setRequest] = useState(0);
  const { data, error, loading } = usePolledResource(async () => readings(await infra.observeStorage(), scopeLabel), {
    enabled: request > 0, intervalMs: null, resourceKey: request,
    describeError: () => 'Local storage readings are unavailable.',
  });
  const close = () => setRequest(0);
  return <>
    <Button size="small" aria-haspopup="dialog" onClick={() => setRequest(1)}>Check space</Button>
    <ReviewDialog open={request > 0} title="Local storage" onClose={close} contentBusy={loading}
      actions={<>
        <Button size="small" disabled={loading} onClick={() => setRequest(n => n + 1)}>Check again</Button>
        <Button size="small" autoFocus onClick={close}>Close</Button>
      </>}>
      {loading && <Typography role="status">Measuring local storage…</Typography>}
      {error && <Alert severity="warning">{error}</Alert>}
      {data && <Snapshot data={data} />}
    </ReviewDialog>
  </>;
}
