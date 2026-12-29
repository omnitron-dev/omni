import type { ReleaseMigrationLedger } from '../shared/dto/project.js';

const invalid = () => new Error('Invalid or incomplete release migration ledger');

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== keys.length ||
      keys.some(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return !descriptor?.enumerable || !('value' in descriptor);
      })) throw invalid();
  return value as Record<string, unknown>;
}

function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) throw invalid();
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (!descriptor?.enumerable || !('value' in descriptor)) throw invalid();
  }
  return value;
}

/** Preserve the declared execution order, but give objects a single key order
 * for the review digest. The standard history stores opaque varchar(64)
 * checksums, including short application-defined values, not only hex SHA. */
export function validateReleaseLedgers(input: unknown): ReleaseMigrationLedger[] {
  const ledgers: ReleaseMigrationLedger[] = [];
  const targets = new Set<string>();
  const owners = new Map<string, string>();
  let bytes = 2; // JSON array brackets
  for (const item of list(input, 64)) {
    const { app, service, database, program, executed, pending } = record(item, ['app', 'service', 'database', 'program', 'executed', 'pending']);
    const component = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
    if (typeof app !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(app) ||
        typeof service !== 'string' || !component.test(service) || typeof database !== 'string' || !component.test(database) ||
        typeof program !== 'string' || program.length > 4096 || !/\.[cm]?js$/.test(program) ||
        /[\\:\0]/.test(program) || program.split('/').some(part => !part || part === '.' || part === '..')) throw invalid();
    const endpoint = service + '/' + database, key = endpoint + '/' + program;
    if (targets.has(key) || (owners.has(endpoint) && owners.get(endpoint) !== app)) throw invalid();
    targets.add(key);
    owners.set(endpoint, app);
    const names = new Set<string>();
    const rows = (value: unknown) => list(value, 2048 - names.size).map(row => {
      const { name, checksum } = record(row, ['name', 'checksum']);
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(name) || name.includes('..') || names.has(name) ||
          typeof checksum !== 'string' || !/^[!-~]{1,64}$/.test(checksum)) throw invalid();
      names.add(name);
      return { name, checksum };
    });
    const ledger = { app, service, database, program, executed: rows(executed), pending: rows(pending) };
    bytes += Buffer.byteLength(JSON.stringify(ledger)) + (ledgers.length ? 1 : 0);
    if (!names.size || bytes > 512 * 1024) throw invalid();
    ledgers.push(ledger);
  }
  if (!ledgers.length) throw invalid();
  return ledgers;
}

/** Compare the sealed program and its live report with the independent approval. */
export function assertReleaseLedger(expected: ReleaseMigrationLedger, observed: unknown, phase: 'before' | 'after'): void {
  try {
    if ((phase !== 'before' && phase !== 'after') || !observed || typeof observed !== 'object' || Array.isArray(observed))
      throw Error();
    const result = observed as Record<string, unknown>;
    if (result['operation'] !== 'verify' || result['integrity'] !== 'verified' ||
        !['operation', 'integrity', 'report', 'definitions'].every(key => Object.hasOwn(result, key)) ||
        Reflect.ownKeys(result).some(key => typeof key !== 'string' ||
          !['operation', 'integrity', 'report', 'definitions', 'name', 'durationMs'].includes(key)) ||
        (Object.hasOwn(result, 'name') && (typeof result['name'] !== 'string' || !result['name'].trim())) ||
        (Object.hasOwn(result, 'durationMs') && (typeof result['durationMs'] !== 'number' ||
          !Number.isFinite(result['durationMs']) || result['durationMs'] < 0))) throw Error();
    const report = result['report'] as Record<string, unknown>;
    if (!report || typeof report !== 'object' || Array.isArray(report) || Reflect.ownKeys(report).length !== 5 ||
        !['executed', 'pending', 'drift', 'missingFiles', 'unknownChecksums'].every(key => Object.hasOwn(report, key))) throw Error();
    const { executed, pending, drift, missingFiles, unknownChecksums } = report;
    const definitions = result['definitions'];
    if (!Array.isArray(expected.executed) || !Array.isArray(expected.pending) ||
        !Array.isArray(definitions) || !Array.isArray(executed) || !Array.isArray(pending)) throw Error();
    const count = expected.executed.length + expected.pending.length;
    const applied = phase === 'before' ? expected.executed.length : count;
    if (!count || count > 2048 || definitions.length !== count || executed.length !== applied || pending.length !== count - applied ||
        ![drift, missingFiles, unknownChecksums].every(rows => Array.isArray(rows) && rows.length === 0) ||
        ![definitions, executed, pending, drift, missingFiles, unknownChecksums].every(rows =>
          Array.isArray(rows) && Reflect.ownKeys(rows).length === rows.length + 1)) throw Error();
    const names = new Set<string>();
    for (let i = 0; i < count; i++) {
      const approved = i < expected.executed.length ? expected.executed[i] : expected.pending[i - expected.executed.length];
      if (!approved || typeof approved.name !== 'string' || !approved.name || names.has(approved.name) ||
          typeof approved.checksum !== 'string' || !approved.checksum.trim()) throw Error();
      names.add(approved.name);
      // History may include executedAt and other driver metadata. The manifest
      // projection, unlike a history record, must contain exactly two fields.
      if (!Object.hasOwn(definitions, i) || Reflect.ownKeys(definitions[i]).length !== 2 ||
          (i < applied && !Object.hasOwn(executed, i))) throw Error();
      for (const actual of i < applied ? [definitions[i], executed[i]] : [definitions[i]]) {
        if (!actual || typeof actual !== 'object' || Array.isArray(actual) ||
            !Object.hasOwn(actual, 'name') || !Object.hasOwn(actual, 'checksum') ||
            actual.name !== approved.name || actual.checksum !== approved.checksum) throw Error();
      }
      if (i >= applied && (!Object.hasOwn(pending, i - applied) || pending[i - applied] !== approved.name)) throw Error();
    }
  } catch {
    // Never surface database/driver data, migration names or their values.
    throw Error('Release migration ledger does not match the approved history');
  }
}
