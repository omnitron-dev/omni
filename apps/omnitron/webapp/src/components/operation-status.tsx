import { useEffect, useState } from 'react';
import { Box, CircularProgress, Typography } from '@omnitron-dev/prism/ui';
import { formatDuration } from 'src/utils/formatters';

/** The timer is outside the live announcement. Do not announce every tick,
 * or restart the clock when a new phase arrives. */
export function OperationElapsed({ label, from, until }: { label: string; from: number; until?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until !== undefined || !Number.isFinite(from)) return undefined;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [from, until]);
  const elapsed = (until ?? now) - from;
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  return (
    <Typography variant="caption" component="span" role="timer" aria-live="off"
      sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
      {label} {elapsed >= 3_600_000 && `${Math.floor(elapsed / 3_600_000)}h `}{formatDuration(elapsed % 3_600_000)}
    </Typography>
  );
}

/** Feedback for a real in-flight operation; elapsed time is never a completion percentage. */
export function OperationStatus({ active, label, detail, showWaitTime = true }: {
  active: boolean; label: string; detail?: string; showWaitTime?: boolean;
}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active || !showWaitTime) return undefined;
    const start = performance.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [active, label, showWaitTime]);
  if (!active) return null;
  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{ display: 'flex', gap: 1.25, alignItems: 'flex-start', minWidth: 0, py: 1 }}
    >
      <CircularProgress
        size={16}
        thickness={4}
        aria-hidden
        sx={{ flexShrink: 0, mt: '3px', '@media (prefers-reduced-motion: reduce)': { animation: 'none', '& circle': { animation: 'none' } } }}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
          {label}
        </Typography>
        {detail && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
            {detail}
          </Typography>
        )}
        {showWaitTime && seconds >= 10 && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            Still waiting for confirmation…
          </Typography>
        )}
      </Box>
      {showWaitTime && <Typography
        aria-hidden
        variant="caption"
        color="text.secondary"
        sx={{ fontFamily: 'monospace', whiteSpace: 'nowrap', pt: '2px', fontVariantNumeric: 'tabular-nums' }}
      >
        {seconds}s
      </Typography>}
    </Box>
  );
}
