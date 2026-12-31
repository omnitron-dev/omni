import { Box, Typography } from '@omnitron-dev/prism/ui';
import type { SourceWatchIncident, SourceWatchIssue } from '@omnitron-dev/omnitron/dto/services';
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

const reasons: Record<SourceWatchIssue['reason'], string> = {
  syntax: 'Syntax error', import: 'Import could not be resolved', compile: 'Compilation failed',
  definition: 'Application definition could not be loaded', publication: 'Build could not be published',
  changed: 'Published output changed',
};

function eventLabel(event: NonNullable<SourceWatchIncident['recovered']>) {
  return `Attempt ${event.attempt} · generation ${event.generation.slice(0, 8)} · definition ${event.definitionRevision} · ${new Date(event.at).toLocaleString()}`;
}

export function WatchDetails({ app }: { app: Observation }) {
  const { watch, generation } = app;
  const fresh = useReportFreshness(watch?.observedAt);
  if (!watch || !generation) return null;
  const failed = watch.state === 'failed';
  const { failed: issue, recovered } = watch.incident ?? {};
  const reason = issue && <>{reasons[issue.reason]}{issue.file && <> · <code>{issue.file}{issue.line && `:${issue.line}`}</code></>}</>;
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
    {issue && !recovered && <Typography variant="body2">
      Last failure · {reason}<br />{eventLabel(issue)}
    </Typography>}
    {issue && recovered && <Box component="details"
      sx={{ typography: 'caption', color: 'text.secondary', '& summary': { cursor: 'pointer', py: 0.5 } }}>
      <summary>Last failed update · recovered on attempt {recovered.attempt}</summary>
      {reason}<br />{eventLabel(issue)}<br />
      First accepted recovery · {eventLabel(recovered)}
    </Box>}
  </Box>;
}
