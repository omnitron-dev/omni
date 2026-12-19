import type { ISyncStatus, ReplicationWindow } from '../shared/dto/project.js';

const MAX_SPAN = 15 * 60_000;
const MIN_SPAN = 60_000;
const MAX_SAMPLES = 64;

function snapshot(status: ISyncStatus, at: number) {
  const e = status.evidence;
  if (!e?.epoch || typeof e.producedThrough !== 'string' || !/^[0-9]{1,19}$/.test(e.producedThrough)) return undefined;
  const counters = { pending: status.pendingItems, committed: e.committedRows, discarded: e.discardedRows,
    evicted: e.evictedRows, unverified: e.unverifiedRows };
  if (!Object.values(counters).every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  return { ...counters, at, epoch: e.epoch, produced: BigInt(e.producedThrough) };
}

type Sample = NonNullable<ReturnType<typeof snapshot>>;

function difference(a: Sample, b: Sample): ReplicationWindow | undefined {
  const elapsedMs = b.at - a.at;
  if (a.epoch !== b.epoch || elapsedMs <= 0 || elapsedMs > MAX_SPAN) return undefined;
  const produced = Number(b.produced - a.produced);
  const pendingDelta = b.pending - a.pending;
  const committed = b.committed - a.committed;
  const discarded = b.discarded - a.discarded;
  const evicted = b.evicted - a.evicted;
  const unverified = b.unverified - a.unverified;
  if (!Number.isSafeInteger(produced) || Math.min(produced, committed, discarded, evicted, unverified) < 0 ||
      produced !== pendingDelta + committed + discarded + evicted + unverified) return undefined;
  return { elapsedMs, produced, committed, pendingDelta, discarded, evicted, unverified };
}

/** One small time series per authenticated peer. Only the heartbeat advances the baseline. */
export class DeliveryWindow {
  private samples: Sample[] = [];

  read(status: ISyncStatus, at: number, record = false): ISyncStatus {
    const result = { ...status };
    delete result.deliveryWindow;
    const next = snapshot(status, at);
    const previous = this.samples.at(-1);
    if (!next || (previous && !difference(previous, next))) {
      if (record) this.samples = next ? [next] : [];
      return result;
    }
    const first = this.samples.find(s => at - s.at <= MAX_SPAN);
    const window = first && difference(first, next);
    if (window && window.elapsedMs >= MIN_SPAN) result.deliveryWindow = window;
    if (record) {
      this.samples.push(next);
      while (this.samples.length > MAX_SAMPLES || at - this.samples[0]!.at > MAX_SPAN) this.samples.shift();
    }
    return result;
  }
}
