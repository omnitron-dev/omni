export const TIME_RANGES = [
  { key: 'live', label: 'Live', minutes: 0 },
  { key: '15m', label: '15m', minutes: 15 },
  { key: '1h', label: '1h', minutes: 60 },
  { key: '6h', label: '6h', minutes: 360 },
  { key: '24h', label: '24h', minutes: 1440 },
  { key: 'custom', label: 'Custom', minutes: -1 },
] as const;

export type TimeRangeKey = (typeof TIME_RANGES)[number]['key'];
export type LogWindow = { from?: string; to: string };

export function historyBounds(range: TimeRangeKey, from: string, to: string): LogWindow {
  const now = Date.now();
  if (range === 'custom') {
    return {
      ...(from && { from: new Date(from).toISOString() }),
      to: new Date(to || now).toISOString(),
    };
  }
  const { minutes } = TIME_RANGES.find(item => item.key === range)!;
  return { from: new Date(now - minutes * 60_000).toISOString(), to: new Date(now).toISOString() };
}

/** A live row can be older than the default history window. Anchor on the event. */
export function aroundEvent(timestamp: Date): LogWindow {
  const center = new Date(timestamp).getTime();
  const radius = 15 * 60_000;
  return { from: new Date(center - radius).toISOString(), to: new Date(center + radius).toISOString() };
}

export function rangeError(from: string, to: string) {
  if (!from && !to) return 'Choose a start or end time to read history.';
  const end = to ? Date.parse(to) : Date.now();
  if (!Number.isFinite(end) || (from && !Number.isFinite(Date.parse(from)))) return 'Enter a valid date and time.';
  if (from && Date.parse(from) > end) return to ? 'The end time precedes the start time.' : 'The start time is in the future.';
  return null;
}

// A malformed predicate must not silently turn into an unfiltered read.
// Only the first "=" separates name and value. Later ones are literal data.
export function logLabels(input: string): { labels?: Record<string, string>; error?: string } {
  if (!input.trim()) return {};
  const labels = new Map<string, string>();
  for (const part of input.split(',')) {
    const separator = part.indexOf('=');
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (separator < 1 || !key || !value) return { error: 'Enter labels as key=value pairs separated by commas.' };
    if (labels.has(key)) return { error: 'Use each label name once.' };
    labels.set(key, value);
  }
  return { labels: Object.fromEntries(labels) };
}
