import { expect, it } from 'vitest';
import { checkObservation, checkObservations, digest, encoded, parseStrict, phases, replayRequests,
  type RecoveryObservation as Observation } from '../../data/operations/recovery-observations.js';

const prior = { 'main/001': '0'.repeat(64), 'unaffected/001': '5'.repeat(64) };
const added = ['main/002', 'main/003'];
const history = ['main/001', ...added].map((name, i) => ({ name, sha256: String(i + 1).repeat(64) }));
const categories = ['orders', 'awards'];
const challenge = 'neutral-run';

function fixture(migrations = added) {
  const values: Record<string, Record<string, Observation>> = {};
  for (const [scenario, sequence] of Object.entries(phases)) {
    let count = 1;
    const run: Record<string, Observation> = {};
    for (const [phase] of sequence) {
      if (['candidate-partial', 'candidate-write', 'recovery-write'].includes(phase!)) count++;
      const singleInterruption = phase === 'candidate-partial' && migrations.length === 1;
      const rows = phase === 'baseline' || singleInterruption ? history.slice(0, 1)
        : history.slice(0, phase === 'candidate-partial' ? 2 : migrations.length + 1);
      const records = Object.fromEntries(categories.map(name => [name, Object.fromEntries(
        Array.from({ length: count }, (_, i) => [String(i), digest(name + i)]))]));
      const verification = { exitCode: 0, checkedMigrations: rows.length, historySha256: digest(encoded(rows)),
        ...(singleInterruption && { interruptedMigration: { name: migrations[0], exitCode: 1 } }) };
      const raw = parseStrict(encoded({ challenge, phase, records, history: rows, verification }));
      run[phase!] = checkObservation(raw, { challenge, scenario, phase, recordSets: categories, addedMigrations: migrations });
    }
    values[scenario] = run;
  }
  return values;
}

it('rejects a repeated decoded key before reading its value, including in nested pretty JSON', () => {
  expect(() => parseStrict(' {\n  "a": [ { "name": 1, "\\u006eame":')).toThrow('Duplicate JSON key');
  expect(() => parseStrict('{"__proto__":0,"__proto__":1}')).toThrow('Duplicate JSON key');
  const rows = parseStrict(' [ { "x" : "\\\"x\\\": [}]" }, { "x": 2 } ] ');
  expect(rows).toEqual([{ x: '"x": [}]' }, { x: 2 }]);
  expect(Object.hasOwn(parseStrict('{"__proto__":42}') as object, '__proto__')).toBe(true);
  expect(() => parseStrict(Buffer.from([0x22, 0xff, 0x22]))).toThrow();
  expect(() => parseStrict('['.repeat(129) + ']'.repeat(129))).toThrow('nesting');
  expect(() => parseStrict('1e400')).toThrow('number');
  expect(() => parseStrict('9007199254740993')).toThrow('number');
});

it('preserves the compact UTF-8 protocol bytes, including numeric IDs and Unicode key ordering', () => {
  const input = { '2': { '😀': 1, '\uE000': 2 }, '10': 'имя\n' };
  expect(encoded(input).toString()).toBe('{"10":"имя\\n","2":{"\uE000":2,"😀":1}}');
});

it('accepts all ten observations, including different source and database migration checksums', () => {
  const values = fixture();
  expect(Object.values(values).flatMap(run => Object.values(run))).toHaveLength(10);
  expect(() => checkObservations(values, added, prior)).not.toThrow();
});

it('binds replay evidence to the protected result and the key supplied by the worker', () => {
  const probe = { runner: 'xec', recordSets: categories, replayRecordSet: 'orders' };
  expect(replayRequests({ recordSets: categories })).toEqual({});
  expect(() => replayRequests({ ...probe, replayRecordSet: 'absent' })).toThrow('protected');
  const keys = replayRequests(probe);
  const phase = 'recovery-read';
  const replay = keys[phase]!;
  expect(replay).toEqual(keys['candidate-write']);
  expect(replay.key).not.toBe(keys['recovery-write']!.key);
  expect(replay.key).not.toBe(replayRequests(probe)[phase]!.key);
  const request = { challenge, scenario: 'full', phase, replay, recordSets: categories };
  const { history: rows, records } = fixture()['full']![phase]!;
  const base = { exitCode: 0, checkedMigrations: rows.length, historySha256: digest(encoded(rows)) };
  const raw = { challenge, phase, records, history: rows, verification: base };
  const result = { key: replay.key, recordSet: 'orders', requestSha256: digest('payload'), recordId: '1' };
  expect(() => checkObservation(raw, request)).toThrow();
  for (const bad of [{ ...result, key: 'another' }, { ...result, recordSet: 'awards' }, { ...result, requestSha256: 'short' },
    { ...result, recordId: 'absent' }, { ...result, recordId: 'constructor' }, { ...result, extra: 0 }]) {
    expect(() => checkObservation({ ...raw, verification: { ...base, replay: bad } }, request)).toThrow('Replay does not');
  }
  const observed = checkObservation({ ...raw, verification: { ...base, replay: result } }, request);
  expect(observed).toEqual({ records, history: rows, replay: result });
});

it('refuses a different request, an old result, a reused key and a duplicate after return', () => {
  const sample = fixture();
  const candidate = { key: 'first', recordSet: 'orders', requestSha256: digest('one'), recordId: '1' };
  const recovery = { key: 'second', recordSet: 'orders', requestSha256: digest('two'), recordId: '2' };
  for (const phase of ['candidate-write', 'recovery-read']) sample['full']![phase]!.replay = { ...candidate };
  for (const phase of ['recovery-write', 'recovery-replay']) sample['full']![phase]!.replay = { ...recovery };
  const verify = (values: typeof sample) => checkObservations(values, added, prior, 'orders');
  expect(() => verify(sample)).not.toThrow();
  expect(() => verify(fixture())).toThrow('replay');
  for (const change of [{ key: 'lost' }, { recordId: '0' }, { requestSha256: digest('altered') }]) {
    const values = structuredClone(sample);
    Object.assign(values['full']!['recovery-read']!.replay!, change);
    expect(() => verify(values)).toThrow('recovery-read');
  }
  const old = structuredClone(sample);
  for (const phase of ['candidate-write', 'recovery-read']) old['full']![phase]!.replay!.recordId = '0';
  expect(() => verify(old)).toThrow('replay');
  const reused = structuredClone(sample);
  for (const phase of ['recovery-write', 'recovery-replay']) reused['full']![phase]!.replay!.key = candidate.key;
  expect(() => verify(reused)).toThrow('recovery-replay');
  for (const from of ['candidate-write', 'recovery-write']) {
    const values = structuredClone(sample);
    const phases = Object.keys(values['full']!);
    for (const phase of phases.slice(phases.indexOf(from))) values['full']![phase]!.records['orders']!['duplicate'] = digest('duplicate');
    expect(() => verify(values)).toThrow('exactly one');
  }
  sample['full']!['recovery-read']!.records['orders']!['duplicate'] = digest('other');
  expect(() => verify(sample)).toThrow('duplicate write');
});

it('recovers before the only pending migration commits, then preserves the interrupted writer', () => {
  const one = added.slice(0, 1);
  const values = fixture(one);
  expect(() => checkObservations(values, one, prior)).not.toThrow();
  const partial = values['partial']!['candidate-partial']!;
  partial.history = history.slice(0, 2);
  expect(() => checkObservations(values, one, prior)).toThrow('migration history changed');
  partial.history = history.slice(0, 1);
  delete values['partial']!['recovery-complete']!.records['orders']!['1'];
  expect(() => checkObservations(values, one, prior)).toThrow('protected record changed');
});

it('requires the failed invocation of the specific single migration in the interrupted phase', () => {
  const one = added.slice(0, 1);
  const request = { challenge, scenario: 'partial', phase: 'candidate-partial', recordSets: categories, addedMigrations: one };
  const { records, history: rows } = fixture(one)['partial']!['candidate-partial']!;
  const verification = { exitCode: 0, checkedMigrations: rows.length, historySha256: digest(encoded(rows)) };
  const raw = { challenge, phase: request.phase, records, history: rows, verification };
  expect(() => checkObservation(raw, request)).toThrow();
  for (const attempt of [{ name: one[0], exitCode: 0 }, { name: added[1], exitCode: 1 }]) {
    expect(() => checkObservation({ ...raw, verification: { ...verification, interruptedMigration: attempt } }, request)).toThrow('unsuccessful');
  }
});

it('rejects a stale challenge, incorrect migrator report, missing coverage or unsafe identifiers', () => {
  const phase = 'baseline';
  const request = { challenge, phase, recordSets: categories };
  const { history: rows, records } = fixture()['full']![phase]!;
  const verification = { exitCode: 0, historySha256: digest(encoded(rows)), checkedMigrations: rows.length };
  const raw = { challenge, phase, history: rows, records, verification };
  expect(() => checkObservation({ ...raw, challenge: 'another' }, request)).toThrow('stale');
  expect(() => checkObservation({ ...raw, history: [rows[0], rows[0]] }, request)).toThrow('history');
  expect(() => checkObservation({ ...raw, verification: { ...verification, exitCode: false } }, request)).toThrow('verification');
  expect(() => checkObservation({ ...raw, verification: { ...verification, historySha256: '0'.repeat(64) } }, request)).toThrow('verification');
  expect(() => checkObservation({ ...raw, records: { orders: {} } }, request)).toThrow('coverage');
  expect(() => checkObservation({ ...raw, records: { ...records, awards: { 'hidden\u200D': '0'.repeat(64) } } }, request)).toThrow('identities');
});

it('detects lost or rewritten records, repeated writes and partial recovery without a new record', () => {
  const lost = fixture();
  delete lost['full']!['recovery-read']!.records['orders']!['1'];
  expect(() => checkObservations(lost, added, prior)).toThrow('protected record changed');
  const changed = fixture();
  changed['full']!['recovery-restart']!.records['awards']!['1'] = digest('other');
  expect(() => checkObservations(changed, added, prior)).toThrow('protected record changed');
  const repeated = fixture();
  repeated['full']!['recovery-replay']!.records['orders']!['extra'] = digest('extra');
  expect(() => checkObservations(repeated, added, prior)).toThrow('duplicate write');
  const partial = fixture();
  partial['partial']!['candidate-partial']!.records = partial['partial']!['baseline']!.records;
  expect(() => checkObservations(partial, added, prior)).toThrow('no new probe record');
  const missing = fixture();
  missing['full']!['recovery-write']!.records['awards'] = missing['full']!['recovery-read']!.records['awards']!;
  expect(() => checkObservations(missing, added, prior)).toThrow('missing new record in awards');
  const interrupted = fixture();
  interrupted['partial']!['candidate-partial']!.history = history;
  expect(() => checkObservations(interrupted, added, prior)).toThrow('candidate-partial: migration history changed');
  const independent = fixture();
  independent['partial']!['baseline']!.history = [{ name: 'main/001', sha256: 'f'.repeat(64) }];
  expect(() => checkObservations(independent, added, prior)).toThrow('Independent baselines disagree');
  expect(() => checkObservations(fixture(), added, { ...prior, 'main/missing': '4'.repeat(64) })).toThrow('inventories');
});
