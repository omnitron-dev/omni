import { useEffect, useRef, useState } from 'react';
import type { BuildRecord } from '@omnitron-dev/omnitron/dto/services';
import { usePolledResource } from './use-polled-resource';
import { releaseApi } from 'src/netron/release-wire';

/** One poll for both the live and historical rows. Never let a cached “running” row
 * override the newer result after the faster timer stops. */
export function useReleaseBuilds(enabled: boolean, scope?: { project: string; stack: string }) {
  const key = JSON.stringify([scope, enabled]);
  const readings = useRef(0);
  const [submitted, setSubmitted] = useState<{ key: string; record: BuildRecord; at: number } | null>(null);
  const [active, setActive] = useState(false);
  const poll = usePolledResource(async () => {
    const rows = await releaseApi.builds(scope);
    return { rows, reading: ++readings.current };
  }, {
    enabled, intervalMs: active ? 3_000 : scope ? 10_000 : 20_000,
    resourceKey: key,
  });
  const rows = poll.data?.rows ?? [];
  const pending = enabled && submitted?.key === key && !rows.some(row => row.buildId === submitted.record.buildId);
  // The first reply may have been in flight before submission. A second successful
  // reading without this ID means the controller no longer reports the job.
  const missing = pending && (poll.data?.reading ?? 0) >= submitted.at + 2;
  const records = pending && !missing ? [submitted.record, ...rows] : rows;
  const busy = records.some(row => row.state === 'queued' || row.state === 'running');
  useEffect(() => {
    if (!pending) setSubmitted(null);
    setActive(busy);
  }, [busy, pending]);
  return {
    records, refresh: poll.refresh, loading: poll.loading,
    error: poll.error ?? (missing && !scope ? 'No retained record for build ' + submitted.record.buildId : null),
    started(record: BuildRecord) {
      if (!enabled) return;
      setSubmitted({ key, record, at: readings.current });
      // The timer refreshes immediately when switching from idle to active.
      if (active || (record.state !== 'queued' && record.state !== 'running')) void poll.refresh();
    },
  };
}
