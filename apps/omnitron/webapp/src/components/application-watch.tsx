import { useEffect, useState } from 'react';
import { Box, Typography } from '@omnitron-dev/prism/ui';
import type { ShownApp } from 'src/utils/app-address';
import { useReportFreshness } from './readiness';

type Observation = Pick<ShownApp, 'watch' | 'generation' | 'status'>;

export function watchNeedsAttention({ watch, status }: Observation) {
  return watch?.state === 'failed' || (status === 'online' && watch?.state === 'unavailable');
}

function watchText(watch: NonNullable<Observation['watch']>) {
  switch (watch.state) {
    case 'failed': return `Update failed · attempt ${watch.attempt} · accepted ${watch.accepted}`;
    case 'pending': return `Update pending · attempt ${watch.attempt} · accepted ${watch.accepted}`;
    case 'stable': return `Watch stable · ${watch.accepted}/${watch.attempt}`;
    case 'disabled': return 'Watch off';
    case 'suspended': return 'Watch paused';
    case 'unavailable': return 'Watch unconfirmed';
  }
}

/** Inventory rows flag exceptions. Only the selected app needs a freshness timer. */
export function ApplicationWatch({ app }: { app: Observation }) {
  if (!app.watch || !app.generation || app.watch.state === 'stable' || app.watch.state === 'disabled') return null;
  return <Typography component="span" variant="caption" color={watchNeedsAttention(app) ? 'error' : 'text.secondary'}
    sx={{ display: 'block', fontWeight: 600, overflowWrap: 'anywhere' }}>{watchText(app.watch)}</Typography>;
}

export function WatchDetails({ app }: { app: Observation }) {
  const { watch, generation } = app;
  const fresh = useReportFreshness(watch?.observedAt);
  // One observation in the open application view. No new poll or persisted history.
  const [incident, setIncident] = useState<{
    failed: string; generation: string; definition: number; at: number; recovered?: number;
  }>();
  useEffect(() => {
    if (!watch || !generation || !fresh) return;
    if (watch.state === 'failed') {
      const failed = watchText(watch);
      setIncident(previous => previous && previous.recovered === undefined && previous.failed === failed &&
        previous.generation === generation && previous.definition === watch.definitionRevision ? previous :
        { failed, generation, definition: watch.definitionRevision, at: watch.observedAt });
    } else if (watch.state === 'stable') {
      setIncident(previous => previous && previous.recovered === undefined && previous.at < watch.observedAt
        ? { ...previous, recovered: watch.accepted } : previous);
    }
  }, [watch, generation, fresh]);
  if (!watch || !generation) return null;
  const failed = watch.state === 'failed';
  return <Box component="section" aria-label="Source updates" sx={{
    borderInlineStart: '3px solid', borderColor: watchNeedsAttention(app) ? 'warning.main' : 'divider',
    px: 1.5, py: 0.5, overflowWrap: 'anywhere',
  }}>
    <Typography variant="subtitle2" component="h2">
      {!fresh && 'Last report · '}{watchText(watch)}
    </Typography>
    {failed && app.status === 'online' && fresh && <Typography variant="body2">
      The current generation is still online. Readiness is reported separately.
    </Typography>}
    <Typography color="text.secondary" variant="caption" component="p">
      Generation {generation.slice(0, 8)} · definition {watch.definitionRevision}
      {' · '}{new Date(watch.observedAt).toLocaleTimeString()}{!fresh && ' · out of date'}
    </Typography>
    {!failed && incident && incident.recovered !== undefined && <Box component="details"
      sx={{ typography: 'caption', color: 'text.secondary', '& summary': { cursor: 'pointer', py: 0.5 } }}>
      <summary>Last failed update seen here · next stable observation {incident.recovered}</summary>
      {incident.failed} · generation {incident.generation.slice(0, 8)} · definition {incident.definition}
      {' · '}{new Date(incident.at).toLocaleString()}
    </Box>}
  </Box>;
}
