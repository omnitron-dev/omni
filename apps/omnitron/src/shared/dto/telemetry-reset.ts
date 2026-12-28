/** Stored controller history only. Never a live counter, a remote database or an audit record. */
export type TelemetryResetScope = 'metrics' | 'logs' | 'both';
export type TelemetryResetKind = Exclude<TelemetryResetScope, 'both'>;

interface TelemetryResetIdentity {
  scope: TelemetryResetScope;
  controller: string;
  database: string;
}

export interface TelemetryResetPreview extends TelemetryResetIdentity {
  review: string;
  expiresAt: string;
  targets: { kind: TelemetryResetKind; bytes: number }[];
}

export interface TelemetryResetResult extends TelemetryResetIdentity {
  completedAt: string;
  targets: { kind: TelemetryResetKind; beforeBytes: number; afterBytes: number }[];
}

export interface ITelemetryResetService {
  previewReset(data: { scope: TelemetryResetScope }): Promise<TelemetryResetPreview>;
  resetHistory(data: { scope: TelemetryResetScope; review: string }): Promise<TelemetryResetResult>;
  resetReceipt(data: { scope: TelemetryResetScope; review: string }): Promise<TelemetryResetResult | null>;
}

export function isTelemetryResetScope(value: unknown): value is TelemetryResetScope {
  return value === 'metrics' || value === 'logs' || value === 'both';
}

export function telemetryResetKinds(scope: TelemetryResetScope): TelemetryResetKind[] {
  return scope === 'both' ? ['metrics', 'logs'] : [scope];
}

export function isTelemetryReview(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validLabel(value: unknown): boolean {
  return typeof value === 'string' && !!value.trim() && value.length <= 255 && !/\p{Cc}/u.test(value);
}

function validResponse(value: unknown, scope: TelemetryResetScope, sizes: string[]): value is Record<string, unknown> {
  if (!record(value) || !isTelemetryResetScope(scope) || value['scope'] !== scope) return false;
  const { controller, database, targets } = value;
  if (!validLabel(controller) || !validLabel(database)) return false;
  const kinds = telemetryResetKinds(scope);
  return Array.isArray(targets) && targets.length === kinds.length && kinds.every((kind, i) => {
    const row = targets[i];
    return record(row) && Object.keys(row).length === 1 + sizes.length && row['kind'] === kind && sizes.every(name => {
      const bytes = row[name];
      return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0;
    });
  });
}

export function isTelemetryResetPreview(value: unknown, scope: TelemetryResetScope): value is TelemetryResetPreview {
  return validResponse(value, scope, ['bytes']) && Object.keys(value).length === 6
    && isTelemetryReview(value['review']) && timestamp(value['expiresAt']);
}

export function isTelemetryResetResult(value: unknown, scope: TelemetryResetScope): value is TelemetryResetResult {
  return validResponse(value, scope, ['beforeBytes', 'afterBytes']) && Object.keys(value).length === 5
    && timestamp(value['completedAt']);
}
