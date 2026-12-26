import type { LogEntryRow } from '@omnitron-dev/omnitron/dto/services';
import { logs } from 'src/netron/client';

export interface LogTail {
  rows: LogEntryRow[];
  since?: string;
  limited: boolean;
  newIds: Set<string>;
}

// streamLogs is oldest first, with an inclusive cursor. Different events
// captured at the same instant are distinct. Only the ID identifies a replay.
export async function readLogTail(
  filter: Omit<Parameters<typeof logs.streamLogs>[0], 'since'>,
  previous: LogTail | null,
  localOnly = false,
): Promise<LogTail> {
  const since = previous?.since;
  const tail = since ? 50 : filter.tail;
  const batch = await logs.streamLogs({ ...filter, tail, ...(since && { since }) });
  // Synced events can carry the same handle. They cannot advance a local cursor.
  const rows = localOnly ? batch.filter(row => row.app === filter.app && !row.nodeId) : [...batch];
  const ids = new Set(previous?.rows.map(row => row.id));
  const fresh = rows.reverse().filter(row => {
    if (ids.has(row.id)) return false;
    ids.add(row.id);
    return true;
  });
  return {
    rows: [...fresh, ...(previous?.rows ?? [])].slice(0, 2000),
    since: rows.length ? new Date(rows[0]!.timestamp).toISOString() : since,
    limited: Boolean(previous?.limited || (since && batch.length === tail)),
    newIds: new Set(previous ? fresh.map(row => row.id) : []),
  };
}
