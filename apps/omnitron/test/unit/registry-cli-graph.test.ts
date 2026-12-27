import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  verifyRegistryCliGraph, type RegistryCliInput, type RegistryCliFiles,
} from '../../src/release/registry-cli-graph.js';

const entry = 'src/database/migrate.ts';
const output = 'dist/database/migrate.js';
const original = 'src/database/migrations/001_initial.migration.ts';
const emitted = 'dist/database/migrations/001_initial.migration.js';
const sdk = '@omnitron-dev/omnitron/migration';
const cli = `
  import { runMigrationCli } from '${sdk}';
  await runMigrationCli({
    migrationsDir: new URL('./migrations', import.meta.url),
    envPrefix: 'SHOP__DATABASE', defaultDatabase: 'shop'
  });
`;
const migration = 'export async function up() {} export async function down() {}';
const phase = `
  import { runMigrationCli } from '${sdk}';
  import { Kysely, PostgresDialect } from 'kysely';
  import pg from 'pg';
  import { inspect } from './indexes.js';
  const envPrefix = 'SHOP__DATABASE';
  const defaultDatabase = 'shop';
  const options = {
    migrationsDir: new URL('./migrations', import.meta.url), envPrefix, defaultDatabase,
    defaultHost: 'localhost', defaultPort: 5432, defaultUser: 'postgres', defaultPassword: 'postgres',
  };
  await runMigrationCli(options);
  const action = process.argv.slice(2).find(arg => arg !== '--' && arg !== '--no-checksums')?.replace(/^--/, '') ?? 'up';
  if (!Number(process.exitCode) && action !== 'down') {
    const pool = new pg.Pool({
      host: process.env[\`\${envPrefix}__HOST\`] ?? options.defaultHost,
      port: Number.parseInt(process.env[\`\${envPrefix}__PORT\`] ?? String(options.defaultPort), 10),
      user: process.env[\`\${envPrefix}__USER\`] ?? options.defaultUser,
      password: process.env[\`\${envPrefix}__PASSWORD\`] ?? options.defaultPassword,
      database: process.env[\`\${envPrefix}__DATABASE\`] ?? defaultDatabase,
      connectionTimeoutMillis: 5000, max: 1,
    });
    const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    try {
      if (await inspect(db, action)) process.exitCode = 2;
    } finally { await db.destroy(); }
  }
`;
const helper = `
  import { createMigrationHistory, migrationLockKey } from '${sdk}';
  import { sql } from 'kysely';
  export async function inspect(db, mode) { return mode === 'verify'; }
  export async function rollback(db) { await sql\`SELECT 1\`.execute(db); }
`;
const linked = `
  import { rollback } from '../indexes.js';
  import { compare, hash } from 'bcrypt';
  import { randomBytes, createHash } from 'node:crypto';
  export async function up() {}
  export async function down(db) { await rollback(db); }
`;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function inventory(files: Record<string, string>): RegistryCliFiles {
  return { paths: Object.keys(files), read: async file => Buffer.from(files[file]!) };
}

function fixture(text = cli, change = migration) {
  const source = { [entry]: text, [original]: change } as Record<string, string>;
  const dist = { [output]: text, [emitted]: change } as Record<string, string>;
  if (text.includes('indexes.js')) {
    source['src/database/indexes.ts'] = helper;
    dist['dist/database/indexes.js'] = helper;
  }
  const input = (): RegistryCliInput => ({
    source: inventory(source),
    release: inventory(dist),
    migrations: { [original]: sha(source[original]!) },
    program: {
      mode: 'script', source: entry, release: output,
      sourceSha256: sha(source[entry]!), releaseSha256: sha(dist[output]!),
      sourceBlob: createHash('sha1').update('blob ' + Buffer.byteLength(source[entry]!) + '\0' + source[entry]).digest('hex'),
    },
  });
  return { source, dist, input };
}

const hooked = `
  import { runMigrationCli } from '${sdk}';
  import { inspect, rollback } from './indexes.js';
  await runMigrationCli({
    migrationsDir: new URL('./migrations', import.meta.url),
    envPrefix: 'SHOP__DATABASE', defaultDatabase: 'shop',
    afterMigrationPrefix: { through: '001_initial', run: rollback },
    afterMigration: inspect,
  });
`;

describe('direct registry migration verifier', () => {
  it('binds both online callbacks to the issued helper and the prefix to the registry', async () => {
    const { input, dist } = fixture(hooked);
    expect(await verifyRegistryCliGraph(input())).toMatchObject({
      through: '001_initial', files: expect.arrayContaining(['src/database/indexes.ts', 'dist/database/indexes.js']),
    });
    dist[output] = hooked.replace('run: rollback', 'run: inspect').replace('afterMigration: inspect', 'afterMigration: rollback');
    await expect(verifyRegistryCliGraph(input())).rejects.toThrow(/syntax differ/);
  });

  it.each([
    ['001_initial', '002_unknown'], ['run: rollback', 'run: inspect'],
    ['run: rollback', 'run: () => rollback()'], ['afterMigration: inspect', 'afterMigration: missing'],
    ['afterMigration: inspect', 'afterMigration: inspect, advisoryLockKey: null'],
    ['through:', 'other:'], ['through:', 'through: "001_initial", through:'],
    ['run: rollback', 'run: rollback, release: true'],
    ['{ inspect, rollback }', '{ inspect, rollback, third }'],
  ])('rejects altered CLI hook %s to %s', async (from, to) => {
    await expect(verifyRegistryCliGraph(fixture(hooked.replace(from, to)).input())).rejects.toThrow();
  });
  it('accepts type erasure while retaining the ordered runtime module and pinning both original files', async () => {
    const { input, source, dist } = fixture();
    const typed = "import { Kysely, sql } from 'kysely';";
    const compiled = "import { sql } from 'kysely';";
    const body = migration.replace('up() {}', 'up(db) { await sql`SELECT 1`.execute(db); }');
    source[original] = typed + body.replace('up(db)', 'up(db: Kysely<unknown>)');
    dist[emitted] = compiled + body;
    const first = await verifyRegistryCliGraph(input());
    expect(first.externals).toContain('kysely');
    dist[emitted] = typed + body;
    expect((await verifyRegistryCliGraph(input())).graphSha256).not.toBe(first.graphSha256);
    for (const changed of [body, compiled + body.replace('SELECT 1', 'SELECT 2'),
      "import { Kysely } from 'kysely';" + body, body + compiled]) {
      dist[emitted] = changed;
      await expect(verifyRegistryCliGraph(input())).rejects.toThrow(/syntax differ/);
    }
    // Both sides still reference the same live binding, so dropping it is unsafe.
    source[original] += 'if(false) void Kysely;';
    dist[emitted] = compiled + body + 'if(false) void Kysely;';
    await expect(verifyRegistryCliGraph(input())).rejects.toThrow(/syntax differ/);
  });

  it('derives the graph from supplied bytes without executing the entry or migration', async () => {
    const { source, dist, input } = fixture(cli, 'throw new Error("must not evaluate");' + migration);
    source[original] = "import type { Kysely } from 'kysely';\n" + source[original]!.replace('up()', 'up(db: Kysely<unknown>)');
    dist[emitted] = dist[emitted]!.replace('up()', 'up(db)') + '\n//# sourceMappingURL=001_initial.migration.js.map';
    dist[emitted + '.map'] = '{}';
    dist[emitted.replace('.js', '.d.ts')] = 'export declare function up(): void;';
    const first = await verifyRegistryCliGraph(input());
    expect(first).toEqual({
      files: [entry, output, original, emitted].sort(), externals: [sdk], envPrefix: 'SHOP__DATABASE',
      defaultDatabase: 'shop', graphSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    source[original] += '\n// review this byte too';
    const next = await verifyRegistryCliGraph(input());
    expect(next.graphSha256).not.toBe(first.graphSha256);
    dist[emitted] += '\n// review compiled bytes';
    expect((await verifyRegistryCliGraph(input())).graphSha256).not.toBe(next.graphSha256);
  });

  it('includes the post-phase helper once, resolves named imports and pins exact package subpaths', async () => {
    const { input, source, dist } = fixture(phase, linked);
    const result = await verifyRegistryCliGraph(input());
    expect(result.files).toEqual([...Object.keys(source), ...Object.keys(dist)].sort());
    expect(result.externals).toEqual([sdk, 'bcrypt', 'kysely', 'node:crypto', 'pg']);
    dist['dist/database/indexes.js'] = helper.replace('SELECT 1', 'SELECT 2');
    await expect(verifyRegistryCliGraph(input())).rejects.toThrow(/syntax differ/);
  });

  it('binds the declared migration key to the SDK factory', async () => {
    const factory = `
      import { defineSqlMigration } from '${sdk}';
      export const migration = defineSqlMigration('001_initial', 'SELECT 1', 'SELECT 2');
      export const up = migration.up;
      export const down = migration.down;
      export const checksum = migration.checksum;
    `;
    await verifyRegistryCliGraph(fixture(cli, factory).input());
    await expect(verifyRegistryCliGraph(fixture(cli, factory.replace('001_initial', '002_other')).input()))
      .rejects.toThrow(/identity/);
  });

  it.each([
    ['nonliteral URL', cli.replace("'./migrations'", "'.' + '/migrations'")],
    ['different directory', cli.replace('./migrations', './other')],
    ['second URL', cli + "new URL('./migrations', import.meta.url);"],
    ['computed URL', cli.replace('import.meta.url', "import.meta['url']")],
    ['duplicate option', cli.replace('envPrefix:', "envPrefix: 'SHOP__DATABASE', envPrefix:")],
    ['unapproved option', cli.replace('envPrefix:', 'advisoryLockKey: null, envPrefix:')],
    ['mismatched database', cli.replace("'shop'", "'other'")],
    ['SDK subpath', cli.replace('/migration', '/migration/internal')],
    ['driver alias', phase.replace("import pg from 'pg'", "import pg from 'other'")],
    ['wrong key', phase.replace('}__PORT', '}__HOST')],
    ['changed fallback', phase.replace('?? defaultDatabase', "?? 'other'")],
    ['extra connection parameter', phase.replace('max: 1', 'max: 1, ssl: false')],
    ['ignored exit code', phase.replace('!Number(process.exitCode)', 'true')],
    ['reset exit code', phase.replace('process.exitCode = 2', 'process.exitCode = 0')],
    ['hidden environment', phase.replace('try {', 'try { console.log(process.env);')],
    ['extra CLI call', phase.replace('try {', 'try { await runMigrationCli(options);')],
    ['unexpected arguments', phase.replace('argv.slice(2)', 'argv.slice(3)')],
    ['unclosed pool', phase.replace('await db.destroy()', 'void db')],
  ])('refuses %s even if the two modules agree', async (_description, text) => {
    await expect(verifyRegistryCliGraph(fixture(text).input())).rejects.toThrow(/Registry migration/);
  });

  it.each([
    "import { sql } from 'kysely/subpath';", "import { Pool } from 'pg';", "import { readFile } from 'node:fs';",
    "import { Kysely as DB } from 'kysely';", "import { unsupported } from 'kysely';",
    "import { runMigrationCli } from '@omnitron-dev/omnitron/migration';",
    "import { sql } from './sub/../../outside.js';", "export * from './other.js';",
    "if (false) import('./other.js');", "if (false) require('./other.js');", 'process.exitCode = 2;',
    'void import.meta.url;', 'void globalThis;', "void Object['constructor'];",
  ])('refuses unsupported migration syntax %s', async prelude => {
    await expect(verifyRegistryCliGraph(fixture(cli, prelude + migration).input())).rejects.toThrow(/Registry migration/);
  });

  it.each([
    ['source', 'src/database/migrations/002_extra.ts'], ['dist', 'dist/database/migrations/002_extra.js'],
    ['dist', 'dist/database/migrations/002_extra.ts'], ['dist', 'dist/database/migrations/001_initial.js'],
    ['dist', 'dist/database/migrations/001_initial.migration.js.map.ts'],
    ['source', 'src/database/migrate.js'], ['source', 'src/database/indexes.js'],
    ['dist', 'dist/database/INDEXES.js'], ['dist', 'dist/database/package.json'],
    ['source', 'src/database/../hidden.ts'], ['dist', 'dist/database/migrations/child/evil.js'],
  ] as const)('rejects shadow or untracked %s member %s', async (side, file) => {
    const files = fixture(phase, linked);
    files[side][file] = 'export {}';
    await expect(verifyRegistryCliGraph(files.input())).rejects.toThrow(/Registry migration/);
  });

  it('checks each entry digest against the immutable snapshot and consumes the recorded history exactly', async () => {
    const input = fixture().input();
    for (const field of ['sourceBlob', 'sourceSha256', 'releaseSha256', 'mode', 'source', 'release'])
      await expect(verifyRegistryCliGraph({ ...input, program: { ...input.program, [field]: 'other' } })).rejects.toThrow();
    await expect(verifyRegistryCliGraph({ ...input, migrations: { [original]: sha('wrong') } })).rejects.toThrow(/digest/);
    await expect(verifyRegistryCliGraph({ ...input, migrations: {} })).rejects.toThrow();
    await expect(verifyRegistryCliGraph({ ...input, release: inventory({ [output]: cli }) })).rejects.toThrow();
  });

  it('rejects duplicate Titan ledger names, dangling imports and helpers with missing exports', async () => {
    const files = fixture(phase, linked);
    const alias = original.replace('.migration.ts', '.ts');
    files.source[alias] = migration;
    files.dist[emitted.replace('.migration.js', '.js')] = migration;
    await expect(verifyRegistryCliGraph({ ...files.input(), migrations: {
      [original]: sha(linked), [alias]: sha(migration),
    } })).rejects.toThrow();
    const missing = fixture(phase, linked);
    delete missing.dist['dist/database/indexes.js'];
    await expect(verifyRegistryCliGraph(missing.input())).rejects.toThrow();
    await expect(verifyRegistryCliGraph(fixture(phase, linked.replaceAll('rollback', 'undo')).input()))
      .rejects.toThrow(/missing helper export/);
  });

  it('refuses invalid encoding, huge files, hidden source-only loads and altered deployed behavior', async () => {
    const bad = fixture().input();
    await expect(verifyRegistryCliGraph({ ...bad, release: {
      paths: bad.release.paths, read: async () => Buffer.from([255]),
    } })).rejects.toThrow();
    await expect(verifyRegistryCliGraph(fixture(cli, migration + ' '.repeat(256 * 1024)).input())).rejects.toThrow(/budget/);
    const files = fixture();
    files.source[original] = "if (false) import('./other.js');" + migration;
    await expect(verifyRegistryCliGraph(files.input())).rejects.toThrow();
    files.source[original] = migration;
    files.dist[emitted] = migration.replace('up() {}', 'up() { throw 1; }');
    await expect(verifyRegistryCliGraph(files.input())).rejects.toThrow(/syntax differ/);
  });
});
