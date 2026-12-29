import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { expect, it } from 'vitest';
import { defineSqlMigration, executeMigrationOperation } from '../../src/migration/index.js';
import { assertReleaseLedger, validateReleaseLedgers } from '../../src/project/release-ledger.js';
import type { ReleaseMigrationLedger } from '../../src/shared/dto/project.js';

const ledger = (): ReleaseMigrationLedger => ({
  app: 'app.api', service: 'postgres', database: 'sample', program: 'dist/db/config.js',
  executed: [{ name: '001_base', checksum: 'opaque-v1' }, { name: '002_new', checksum: 'a'.repeat(64) }],
  pending: [{ name: '003_more', checksum: '3' }, { name: '004_final', checksum: '4' }],
});

function observation(after = false) {
  const { executed, pending } = ledger(), definitions = [...executed, ...pending];
  return { operation: 'verify', integrity: 'verified', definitions, report: {
    executed: (after ? definitions : executed).map(row => ({ ...row, executedAt: new Date(0) })),
    pending: after ? [] : pending.map(row => row.name), drift: [] as unknown[], missingFiles: [] as string[], unknownChecksums: [] as string[],
  } };
}

it('detaches approvals, canonicalizes key order and preserves the order of targets and entries', () => {
  const a = ledger(), b = { ...ledger(), database: 'another' };
  const reversed = { pending: a.pending.map(({ name, checksum }) => ({ checksum, name })),
    executed: a.executed, database: a.database, service: a.service, app: a.app, program: a.program };
  const admitted = validateReleaseLedgers([reversed, b]);
  expect(JSON.stringify(admitted)).toBe(JSON.stringify([a, b]));
  reversed.executed[0]!.name = 'changed';
  reversed.pending.length = 0;
  expect(admitted[0]).toEqual(ledger());
});

it('allows empty history on first use and an already up-to-date schema, never an empty registry', () => {
  for (const fresh of [true, false]) {
    const observed = observation(!fresh), rows = observed.definitions;
    const expected = { ...ledger(), executed: fresh ? [] : rows, pending: fresh ? rows : [] };
    if (fresh) {
      observed.report.executed = [];
      observed.report.pending = rows.map(row => row.name);
    }
    expect(validateReleaseLedgers([expected])).toEqual([expected]);
    assertReleaseLedger(expected, observed, 'before');
    assertReleaseLedger(expected, observation(true), 'after');
  }
  expect(() => validateReleaseLedgers([{ ...ledger(), pending: [], executed: [] }])).toThrow();
});

it('distinguishes independent programs of one database without allowing conflicting owners or aliases', () => {
  const a = ledger(), b = { ...ledger(), program: 'dist/db/additional.mjs' };
  expect(validateReleaseLedgers([a, b])).toEqual([a, b]);
  expect(() => validateReleaseLedgers([a, { ...b, app: 'other' }])).toThrow(/ledger/i);
  for (const program of ['/a.js', './a.js', '../a.js', 'dist/a.ts', 'a//b.js', 'dist/../a.js'])
    expect(() => validateReleaseLedgers([{ ...a, program }])).toThrow(/ledger/i);
});

it('rejects missing, repeated, sparse or non-data entries and never reads injected accessors', () => {
  let accessed = false;
  const a = ledger();
  const getter = Object.defineProperty(ledger(), 'database', { get() { accessed = true; return 'sample'; } });
  for (const value of [null, [], {}, [a, a], [a, { ...a, app: 'other' }], [getter], new Array(1),
    [Object.assign([a], { extra: true })], [Object.assign(ledger(), { [Symbol('unapproved')]: true })],
    [{ ...a, extra: 1 }], [{ ...a, pending: new Array(2) }], [{ ...a, executed: [{ ...a.executed[0], extra: true }] }],
    [{ ...a, pending: [a.executed[0]] }], [{ ...a, executed: [a.executed[0], a.executed[0]] }],
    [{ ...a, pending: [a.pending[0], a.pending[0]] }], [{ ...a, executed: undefined }]]) {
    expect(() => validateReleaseLedgers(value)).toThrow(/ledger/i);
  }
  expect(accessed).toBe(false);
});

it('bounds targets, registry rows and aggregate bytes independently', () => {
  const row = (i: number) => ({ name: String(i), checksum: 'x' });
  const target = (i: number) => ({ ...ledger(), database: 'sample' + i });
  const max = { ...ledger(), executed: [], pending: Array.from({ length: 2048 }, (_, i) => row(i)) };
  expect(validateReleaseLedgers([max])).toHaveLength(1);
  expect(() => validateReleaseLedgers([{ ...max, executed: [row(2049)] }])).toThrow();
  expect(() => validateReleaseLedgers(Array.from({ length: 65 }, (_, i) => target(i)))).toThrow();
  const long = { ...max, pending: max.pending.map(({ name }) => ({ name: name.padStart(255, 'x'), checksum: 'b'.repeat(64) })) };
  expect(() => validateReleaseLedgers([long])).toThrow();
  const half = { ...long, pending: long.pending.slice(0, 1024) };
  expect(validateReleaseLedgers([half])).toHaveLength(1);
  expect(() => validateReleaseLedgers([half, { ...half, database: 'two' }])).toThrow();
});

it('rejects invalid names and absent or malformed opaque checksums', () => {
  for (const key of ['app', 'service', 'database']) for (const value of ['../private', '', 'a'.repeat(129), 1]) {
    expect(() => validateReleaseLedgers([{ ...ledger(), [key]: value }])).toThrow();
  }
  for (const malformed of [
    { name: '' }, { name: 'a'.repeat(256) }, { name: '../x' }, { name: 'a\nb' }, { name: 1 },
    { checksum: null }, { checksum: '' }, { checksum: '  ' }, { checksum: '\0' }, { checksum: 'x'.repeat(65) },
  ]) expect(() => validateReleaseLedgers([{ ...ledger(), pending: [{ ...ledger().pending[0], ...malformed }] }])).toThrow();
});

const changes: Array<[string, (observed: ReturnType<typeof observation>) => void]> = [
  ['unverified result', o => { o.integrity = 'unverified'; }],
  ['wrong operation', o => { o.operation = 'up'; }],
  ['unexpected top-level fields', o => { Object.assign(o, { result: {} }); }],
  ['unexpected report fields', o => { Object.assign(o.report, { ignored: true }); }],
  ['missing drift', o => { Reflect.deleteProperty(o.report, 'drift'); }],
  ['drift', o => { o.report.drift.push({}); }],
  ['missing file', o => { o.report.missingFiles.push('missing'); }],
  ['unknown checksum', o => { o.report.unknownChecksums.push('unknown'); }],
  ['definition projection', o => { Object.assign(o.definitions[0]!, { extra: true }); }],
  ['pending checksum substitution', o => { o.definitions.at(-1)!.checksum = 'wrong'; }],
  ['sparse definitions', o => { Reflect.deleteProperty(o.definitions, 1); }],
  ['extra definitions', o => { o.definitions.push({ name: 'extra', checksum: 'fresh' }); }],
  ['definition order', o => { o.definitions.reverse(); }],
  ['history order', o => { o.report.executed.reverse(); }],
  ['history checksum', o => { o.report.executed[0]!.checksum = 'private-ledger-value'; }],
  ['missing history', o => { o.report.executed.pop(); }],
  ['extra history', o => { o.report.executed.push(o.report.executed[0]!); }],
  ['unexpected pending', o => { o.report.pending.push('extra'); }],
];
it.each(changes)('the standalone adapter rejects %s before and after application', (_label, change) => {
  for (const after of [false, true]) {
    const observed = observation(after);
    change(observed);
    expect(() => assertReleaseLedger(ledger(), observed, after ? 'after' : 'before'))
      .toThrow(/^Release migration ledger does not match the approved history$/);
  }
});

it('rejects a reordered pending suffix, changed phase or duplicate approval even if a report repeats it', () => {
  const observed = observation();
  observed.report.pending.reverse();
  expect(() => assertReleaseLedger(ledger(), observed, 'before')).toThrow();
  expect(() => assertReleaseLedger(ledger(), observation(true), 'before')).toThrow();
  expect(() => assertReleaseLedger(ledger(), observation(), 'after')).toThrow();
  const duplicate = ledger(), repeated = observation(true);
  duplicate.pending[1] = duplicate.pending[0]!;
  repeated.definitions[3] = repeated.definitions[2]!;
  repeated.report.executed[3] = repeated.report.executed[2]!;
  expect(() => assertReleaseLedger(duplicate, repeated, 'after')).toThrow();
});

it('checks an actual verified Kysera history before and after an in-memory migration', async () => {
  const db = new Kysely<unknown>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  try {
    const migrations = [defineSqlMigration('001', 'create table sample (id integer)')];
    const definitions = migrations.map(({ name, checksum }) => ({ name, checksum: checksum! }));
    const config = { migrations, connect: async () => ({ db, close: async () => {} }) };
    const [approval] = validateReleaseLedgers([{ ...ledger(), executed: [], pending: definitions }]);
    const verify = async () => ({ ...await executeMigrationOperation(config, { action: 'verify' }), definitions });
    assertReleaseLedger(approval!, await verify(), 'before');
    await executeMigrationOperation(config, { action: 'up' });
    assertReleaseLedger(approval!, await verify(), 'after');
  } finally { await db.destroy(); }
});
