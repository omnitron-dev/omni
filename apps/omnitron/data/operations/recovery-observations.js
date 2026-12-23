import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const phases = {
  full: [['baseline', 'incumbent'], ['candidate-write', 'candidate'], ['recovery-read', 'recovery'],
    ['recovery-write', 'recovery'], ['recovery-replay', 'recovery'], ['recovery-restart', 'recovery']],
  partial: [['baseline', 'incumbent'], ['candidate-partial', 'candidate'],
    ['recovery-complete', 'recovery'], ['recovery-repeat', 'recovery']],
};

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

const maxDepth = 128;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
const hasKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const validText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit * 2 &&
  value.isWellFormed() && [...value].length <= limit;

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid recovery JSON'); }
}

/** Inspect object keys before the standard JSON parser discards duplicates. */
export function parseStrict(input) {
  const text = typeof input === 'string' ? input : utf8.decode(input);
  const scopes = [];
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case '{':
      case '[':
        check(scopes.length < maxDepth, 'Recovery JSON exceeds the nesting limit');
        scopes.push(text[i] === '{' ? new Set() : null);
        break;
      case '}':
      case ']':
        scopes.pop();
        break;
      case '"': {
        const start = i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\') i++;
          i++;
        }
        check(i < text.length, 'Invalid recovery JSON string');
        const keys = scopes.at(-1);
        if (!keys) break;
        let next = i + 1;
        while (next < text.length && /[ \t\r\n]/.test(text[next])) next++;
        if (text[next] !== ':') break;
        const key = parseJson(text.slice(start, i + 1));
        check(!keys.has(key), 'Duplicate JSON key');
        keys.add(key);
        break;
      }
    }
  }
  const value = parseJson(text);
  function validate(item) {
    if (typeof item === 'number') {
      check(Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item)), 'Invalid or lossy recovery JSON number');
    } else if (Array.isArray(item)) {
      item.forEach(validate);
    } else if (isObject(item)) {
      for (const child of Object.values(item)) validate(child);
    }
  }
  validate(value);
  return value;
}

/** Canonical UTF-8 protocol bytes. Numeric-looking object keys also sort lexically. */
export function encoded(value) {
  function encode(item, depth) {
    check(depth <= maxDepth, 'Recovery JSON exceeds the nesting limit');
    if (Array.isArray(item)) return '[' + item.map(v => encode(v, depth + 1)).join(',') + ']';
    if (isObject(item)) {
      const keys = Object.keys(item).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      return '{' + keys.map(k => encode(k, depth + 1) + ':' + encode(item[k], depth + 1)).join(',') + '}';
    }
    check(item === null || typeof item === 'boolean' || (typeof item === 'string' && item.isWellFormed()) ||
      Number.isSafeInteger(item), 'Invalid value for canonical recovery evidence');
    return JSON.stringify(item);
  }
  return Buffer.from(encode(value, 0));
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Reconstruct the same inventory on the controller and the isolated worker.
 * The consumer owns workspace-relative keys. Imported keys start at the Git
 * root of their attested package, never at a consumer alias or staging path. */
export function recoveryHistory(manifest) {
  const relative = name => validText(name, 1024) && !/[\\:\p{C}]/u.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..');
  const history = new Map();
  function add(file, checksum) {
    check(relative(file) && hash(checksum) && !history.has(file), 'Invalid or overlapping recovery history');
    history.set(file, checksum);
  }
  check(isObject(manifest.migrations), 'Missing consumer history');
  for (const [file, checksum] of Object.entries(manifest.migrations)) add(file, checksum);
  const imports = manifest.imports ?? [];
  check(Array.isArray(imports) && imports.length <= 1, 'Ambiguous imported recovery history');
  const imported = manifest.artifacts.filter(a => a.origin !== undefined);
  if (!imported.length) {
    check(!imports.length, 'Unused producer evidence');
    return Object.fromEntries(history);
  }
  const [record] = imports;
  check(hash(record?.sha256) && typeof record.manifestJson === 'string' &&
    digest(record.manifestJson) === record.sha256, 'Missing or changed producer manifest');
  const producer = parseStrict(record.manifestJson);
  check(Array.isArray(producer.artifacts) && !producer.imports?.length && isObject(producer.migrations) &&
    producer.project.repo === manifest.project.repo && isDeepStrictEqual(producer.builtWith.target, manifest.builtWith.target),
  'Unverified producer context');
  const workspace = producer.project.workspace ?? producer.project.directory ?? '';
  const prefix = workspace === '.' || workspace === '' ? '' : workspace + '/';
  check(!prefix || relative(workspace), 'Invalid producer workspace');
  const selected = new Set(), files = new Map();
  for (const { app, origin, ...payload } of imported) {
    check(relative(app) && origin?.manifestSha256 === record.sha256 && origin.release === producer.id &&
      !selected.has(origin.app), 'Invalid producer reference');
    selected.add(origin.app);
    const matches = producer.artifacts.filter(item => item.app === origin.app);
    check(matches.length === 1 && !matches[0].origin &&
      isDeepStrictEqual(matches[0], { ...payload, app: origin.app }), 'Imported package differs from its producer');
    const source = payload.packageSource;
    check(isObject(source?.migrations) && (source.directory === '.' || relative(source.directory)) &&
      (source.directory === workspace || source.directory.startsWith(prefix)), 'Invalid imported package');
    for (const [name, checksum] of Object.entries(source.migrations)) {
      check(relative(name), 'Invalid package migration');
      const key = posix.join(source.directory, name);
      add(key, checksum);
      files.set(key.slice(prefix.length), checksum);
    }
  }
  check(isDeepStrictEqual(Object.fromEntries(files), producer.migrations), 'Unaccounted producer migrations');
  return Object.fromEntries(history);
}

// Only the worker chooses the keys. Never supply the original response to
// the recovery probe: it must obtain the record identity from the retry.
const retries = [['candidate-write', 'recovery-read'], ['recovery-write', 'recovery-replay']];
export function replayRequests(probe) {
  const recordSet = probe.replayRecordSet;
  /** @type {Record<string, { recordSet: string, key: string }>} */
  const requests = {};
  if (recordSet === undefined) return requests;
  check(probe.runner === 'xec' && typeof recordSet === 'string' && probe.recordSets.includes(recordSet),
    'Replay requires a protected record set and an Xec probe');
  for (const [write, retry] of retries) {
    requests[write] = { recordSet, key: randomUUID() };
    requests[retry] = requests[write];
  }
  return requests;
}

export function checkObservation(raw, request) {
  check(hasKeys(raw, ['challenge', 'phase', 'history', 'records', 'verification']) &&
    raw.challenge === request.challenge && raw.phase === request.phase, 'Probe returned an invalid observation or a stale challenge');
  const { history, records, verification } = raw;
  check(Array.isArray(history) && history.length > 0 && history.length <= 4096 &&
    history.every(row => hasKeys(row, ['name', 'sha256']) && validText(row.name, 1024) && hash(row.sha256)) &&
    new Set(history.map(r => r.name)).size === history.length, 'Invalid measured migration history');
  const interrupted = request.scenario === 'partial' && request.phase === 'candidate-partial' && request.addedMigrations?.length === 1;
  const verificationKeys = ['exitCode', 'historySha256', 'checkedMigrations'];
  if (interrupted) verificationKeys.push('interruptedMigration');
  if (request.replay) verificationKeys.push('replay');
  check(hasKeys(verification, verificationKeys) && verification.exitCode === 0 &&
    verification.checkedMigrations === history.length && verification.historySha256 === digest(encoded(history)),
  'Native migration verification did not confirm this measured history');
  if (interrupted) {
    const attempt = verification.interruptedMigration;
    check(hasKeys(attempt, ['name', 'exitCode']) && attempt.name === request.addedMigrations[0] &&
      Number.isInteger(attempt.exitCode) && attempt.exitCode > 0 && attempt.exitCode <= 255,
    'Expected the unsuccessful native invocation of the single pending migration');
  }
  check(hasKeys(records, request.recordSets), 'Incomplete record coverage');
  for (const group of Object.values(records)) {
    check(isObject(group) && Object.keys(group).length <= 512 && Object.entries(group).every(([key, sum]) =>
      validText(key, 256) && !/[\p{C}\p{Z}]/u.test(key.replaceAll(' ', '')) && hash(sum)), 'Invalid measured record identities or content digests');
  }
  if (request.replay) {
    const { replay } = verification;
    const { recordSet, key } = request.replay;
    check(hasKeys(replay, ['key', 'recordSet', 'requestSha256', 'recordId']) && replay.key === key &&
      replay.recordSet === recordSet && hash(replay.requestSha256) &&
      validText(replay.recordId, 256) && Object.hasOwn(records, recordSet) && Object.hasOwn(records[recordSet], replay.recordId),
    'Replay does not identify the requested operation and its protected result');
    return { history, records, replay };
  }
  return interrupted ? { history, records, interruptedMigration: verification.interruptedMigration } : { history, records };
}

export function checkObservations(values, added, prior, replayRecordSet) {
  check(added.length > 0, 'Partial qualification requires a new migration');
  const baseline = values.full.baseline.history;
  const names = new Set(baseline.map(row => row.name));
  const directories = new Set(added.map(name => posix.dirname(name)));
  const priorNames = prior instanceof Set ? prior : new Set(Object.keys(prior));
  check([...names].every(name => priorNames.has(name)) &&
    [...priorNames].every(name => !directories.has(posix.dirname(name)) || names.has(name)),
  'Baseline history does not cover the affected release migration inventories');
  const migrated = values.full['candidate-write'].history;
  const additions = migrated.slice(baseline.length);
  check(isDeepStrictEqual(migrated.slice(0, baseline.length), baseline) && isDeepStrictEqual(additions.map(row => row.name), added),
    'Observed candidate migration sequence differs');
  // A single transaction must be interrupted before its only new history row commits.
  const interruptedPrefix = additions.length === 1 ? [] : additions.slice(0, 1);

  if (replayRecordSet !== undefined) {
    const keys = new Set();
    let before = values.full.baseline;
    for (const [write, retry] of retries) {
      const issued = values.full[write].replay;
      check(issued && issued.recordSet === replayRecordSet && !keys.has(issued.key) &&
        isDeepStrictEqual(issued, values.full[retry].replay), retry + ': replay must return the original new record for the same request');
      const created = Object.keys(values.full[write].records[replayRecordSet])
        .filter(id => !Object.hasOwn(before.records[replayRecordSet], id));
      check(created.length === 1 && created[0] === issued.recordId,
        write + ': replay must identify exactly one new protected record');
      keys.add(issued.key);
      before = values.full[retry];
    }
  }

  for (const [scenario, sequence] of Object.entries(phases)) {
    const seen = values[scenario];
    check(!seen.baseline.history.some(row => added.includes(row.name)), 'Baseline already has candidate migrations');
    check(Object.values(seen.baseline.records).some(rows => Object.keys(rows).length > 0), 'No baseline records were seeded');
    check(isDeepStrictEqual(seen.baseline.history, baseline), 'Independent baselines disagree about the migration history');
    let previous;
    for (const [phase] of sequence) {
      const item = seen[phase];
      const extra = phase === 'baseline' ? [] : phase === 'candidate-partial' ? interruptedPrefix : additions;
      check(isDeepStrictEqual(item.history, [...baseline, ...extra]), scenario + '/' + phase + ': migration history changed');
      if (previous) {
        let grew = false;
        for (const [name, before] of Object.entries(previous.records)) {
          const after = item.records[name];
          check(Object.entries(before).every(([id, sum]) => Object.hasOwn(after, id) && after[id] === sum), phase + ': a protected record changed');
          const larger = Object.keys(after).length > Object.keys(before).length;
          grew ||= larger;
          if (phase === 'candidate-write' || phase === 'recovery-write') check(larger, phase + ': missing new record in ' + name);
          else if (phase !== 'candidate-partial' && phase !== 'recovery-complete') check(!larger, phase + ': unexpected record or duplicate write in ' + name);
        }
        if (phase === 'candidate-partial') check(grew, 'Partial migration produced no new probe record');
      }
      previous = item;
    }
  }
}
