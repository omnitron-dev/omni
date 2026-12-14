import type { BuildRequest, ReleaseSummary } from '@omnitron-dev/omnitron/dto/services';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';

export const TEST_MODES = {
  all: 'All tests',
  affected: 'Affected tests',
  none: 'Required checks only',
} satisfies Record<NonNullable<BuildRequest['tests']>, string>;

/** An absent plan is not evidence that any test ran. Keep the request separate from measured outcomes. */
export function ReleaseTestPlan({ plan, request, compact, expanded }: {
  plan?: ReleaseSummary['testPlan'];
  request?: BuildRequest;
  compact?: boolean;
  expanded?: boolean;
}) {
  if (!plan) return request?.tests && <Typography variant="caption" component="div" color="text.secondary" sx={{ mt: 0.75 }}>
    Requested · {TEST_MODES[request.tests]}{request.testBase && ' · from ' + request.testBase.slice(0, 12)}
  </Typography>;
  const title = [TEST_MODES[plan.mode], plan.omitted.length > 0 && plan.omitted.length + ' omitted'].filter(Boolean).join(' · ');
  if (compact) return <Typography variant="caption" color="text.secondary">{title}</Typography>;
  return <Box component="details" open={expanded} sx={{ typography: 'body2', my: 1, overflowWrap: 'anywhere', '& summary': { cursor: 'pointer' } }}>
    <summary>{title} · {plan.selected.length} selected</summary>
    {plan.base && <div>Compared with <code>{plan.base}</code></div>}
    {!!plan.changedPackages?.length && <div>Changed packages · {plan.changedPackages.join(', ')}</div>}
    {!!plan.selected.length && <div>Selected · {plan.selected.join(', ')}</div>}
    {!!plan.omitted.length && <div>Omitted · {plan.omitted.join(', ')}</div>}
  </Box>;
}
