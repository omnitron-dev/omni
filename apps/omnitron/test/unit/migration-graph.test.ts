import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  migrationGraph, migrationGraphLimits as limits, UnsupportedMigrationGraph, validMigrationGraph,
  verifyMigrationGraph, type MigrationGraphRead,
} from '../../src/release/migration-graph.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function snapshot(files: Record<string, string>, calls: string[] = []): MigrationGraphRead {
  return async file => {
    calls.push(file);
    return Object.hasOwn(files, file) ? Buffer.from(files[file]!) : undefined;
  };
}

describe('static migration graphs', () => {
  it('records original TypeScript bytes, follows re-exports and cycles, and reads each candidate once', async () => {
    const entry = 'src/main.ts';
    const source = {
      [entry]: [
        "import type { Row } from 'types-only';",
        "export { value } from './parts/one.js';",
        "import './setup.mjs';",
        'export const current: Row | null = null;',
      ].join('\n'),
      'src/parts/one.ts': "export * from '../setup.mjs'; export const value = 1;",
      'src/setup.mts': "import './main.js'; export const flag: boolean = true;",
    };
    const calls: string[] = [];
    const graph = await migrationGraph('source', entry, snapshot(source, calls));
    expect(graph).toEqual({ protocol: 1, kind: 'source', entry, modules: [
      { path: entry, sha256: hash(source[entry]), imports: [
        { specifier: './parts/one.js', target: 'src/parts/one.ts' },
        { specifier: './setup.mjs', target: 'src/setup.mts' },
      ] },
      { path: 'src/parts/one.ts', sha256: hash(source['src/parts/one.ts']), imports: [
        { specifier: '../setup.mjs', target: 'src/setup.mts' },
      ] },
      { path: 'src/setup.mts', sha256: hash(source['src/setup.mts']), imports: [
        { specifier: './main.js', target: entry },
      ] },
    ] });
    expect(calls.sort()).toEqual(['src/main.js', entry, 'src/parts/one.js', 'src/parts/one.ts', 'src/setup.mjs', 'src/setup.mts']);
    expect(validMigrationGraph(graph, 'source', entry)).toBe(true);
    await verifyMigrationGraph('source', entry, snapshot(source), JSON.parse(JSON.stringify(graph)));
    await expect(verifyMigrationGraph('source', entry,
      snapshot({ ...source, [entry]: source[entry].replace('Row | null', 'unknown') }), graph)).rejects.toThrow(/differs/);
  });

  it('rechecks the complete sealed graph, including side effects and repeated declarations, without evaluating it', async () => {
    const entry = 'dist/index.mjs';
    const files = {
      [entry]: "import './a.js'; import './a.js'; throw Error('never execute');",
      'dist/a.js': "export * as schema from './b.mjs';",
      'dist/b.mjs': 'export const example = "import(something)"; // require(name)',
      'dist/unused.js': "import 'missing';",
    };
    const graph = await migrationGraph('release', entry, snapshot(files));
    expect(graph.modules.map(m => m.path)).toEqual(['dist/a.js', 'dist/b.mjs', entry]);
    expect(graph.modules[2]!.imports).toEqual(Array(2).fill({ specifier: './a.js', target: 'dist/a.js' }));
    await verifyMigrationGraph('release', entry, snapshot(files), graph);
    await expect(verifyMigrationGraph('release', entry,
      snapshot({ ...files, 'dist/b.mjs': 'export const example = 2;' }), graph)).rejects.toThrow(/differs/);
    const changedEdges = { ...graph, modules: graph.modules.map(m => m.path === entry ? { ...m, imports: m.imports.slice(1) } : m) };
    await expect(verifyMigrationGraph('release', entry, snapshot(files), changedEdges)).rejects.toThrow(/differs/);
  });

  it('refuses an ambiguous TS substitution even when the previously selected file is intact', async () => {
    const files = { 'index.ts': "import './part.js';", 'part.ts': 'export {};' };
    const graph = await migrationGraph('source', 'index.ts', snapshot(files));
    await expect(verifyMigrationGraph('source', 'index.ts', snapshot({ ...files, 'part.js': files['part.ts'] }), graph))
      .rejects.toThrow(UnsupportedMigrationGraph);
    const emitted = snapshot({ 'index.js': files['index.ts'], 'part.ts': files['part.ts'] });
    await expect(migrationGraph('release', 'index.js', emitted)).rejects.toThrow(UnsupportedMigrationGraph);
  });

  it('rejects noncanonical, external, unsupported and missing targets without probing outside the package', async () => {
    for (const name of ['fs', 'node:fs', '@example/db', '#alias', 'file:///tmp/file.js', '/file.js',
      '../file.js', './dir/../file.js', '././file.js', './/file.js', './node_modules/file.js',
      './.git/file.js', './file.js?key', './file.js#hash', './%66ile.js', './file\\name.js',
      './file', './file.cjs', './file.ts', './file.json', './' + 'a'.repeat(limits.pathBytes) + '.js']) {
      const calls: string[] = [];
      const read = snapshot({ 'index.js': 'import ' + JSON.stringify(name) + ';' }, calls);
      await expect(migrationGraph('release', 'index.js', read)).rejects.toThrow(UnsupportedMigrationGraph);
      expect(calls).toEqual(['index.js']);
    }
    await expect(migrationGraph('release', 'index.js', snapshot({ 'index.js': "import './missing.js';" })))
      .rejects.toThrow(UnsupportedMigrationGraph);
    await expect(migrationGraph('source', 'missing.ts', snapshot({}))).rejects.toThrow(UnsupportedMigrationGraph);
    const calls: string[] = [];
    for (const entry of ['../x.ts', 'a/../x.ts', 'x.d.ts', '/x.ts', 'src\\x.ts', 'x.cts'])
      await expect(migrationGraph('source', entry, snapshot({}, calls))).rejects.toThrow(UnsupportedMigrationGraph);
    expect(calls).toEqual([]);
  });

  it('rejects nested dynamic loaders, invalid syntax, unsupported TypeScript and malformed UTF-8', async () => {
    for (const code of [
      "if (false) { await import('./a.js') }", 'export function get(n) { return import(n) }',
      "const load = require; load('./a.js');", "module.exports = 'x';", "import.meta.resolve('./a.js');",
      "eval('1')", "new Function('return 1')()", "process.getBuiltinModule('fs')", 'export const = ;',
      "import './a.js' with { type: 'json' };", "(() => {}).constructor('return 1')()",
    ]) {
      const read = snapshot({ 'index.js': code, 'a.js': '' });
      await expect(migrationGraph('release', 'index.js', read)).rejects.toThrow(UnsupportedMigrationGraph);
    }
    for (const code of ['enum Foo { A }', 'if (false) { const unused: unknown = import(name); }'])
      await expect(migrationGraph('source', 'index.ts', snapshot({ 'index.ts': code }))).rejects.toThrow(UnsupportedMigrationGraph);
    await expect(migrationGraph('release', 'index.js', async () => Uint8Array.of(0xff))).rejects.toThrow(UnsupportedMigrationGraph);
  });

  it('preserves reader failures, including when checking an alternative for an existing import', async () => {
    for (const refusal of [Error('storage read failed'), new UnsupportedMigrationGraph('link')]) {
      const read: MigrationGraphRead = async file => {
        if (file === 'a.ts') throw refusal;
        return Buffer.from(file === 'index.ts' ? "import './a.js';" : 'export {};');
      };
      await expect(migrationGraph('source', 'index.ts', read)).rejects.toBe(refusal);
    }
  });

  it('rejects malformed evidence, disconnected modules and contradictory edges before I/O', async () => {
    const entry = 'index.js';
    const graph = await migrationGraph('release', entry, snapshot({ [entry]: "import './a.js';", 'a.js': '' }));
    const a = graph.modules[0]!, main = graph.modules[1]!;
    const calls: string[] = [];
    for (const evidence of [
      null, {}, { ...graph, protocol: 2 }, { ...graph, kind: 'source' }, { ...graph, entry: 'a.js' },
      { ...graph, extra: true }, { ...graph, modules: [] }, { ...graph, modules: [main] },
      { ...graph, modules: [main, a] }, { ...graph, modules: [a, a, main] },
      { ...graph, modules: [{ ...a, sha256: '00' }, main] },
      { ...graph, modules: [a, { ...main, imports: [] }] },
      { ...graph, modules: [a, { ...main, imports: [{ specifier: './a.js', target: entry }] }] },
      { ...graph, modules: [a, { ...main, imports: [{ specifier: './x/../a.js', target: 'a.js' }] }] },
      { ...graph, modules: [a, { ...main, imports: Array(limits.edges + 1).fill(main.imports[0]) }] },
    ]) {
      expect(validMigrationGraph(evidence, 'release', entry)).toBe(false);
      await expect(verifyMigrationGraph('release', entry, snapshot({}, calls), evidence)).rejects.toThrow(/Invalid migration graph/);
    }
    expect(calls).toEqual([]);
  });

  it('bounds input sizes, edge count and fan-out', async () => {
    const entry = 'index.js';
    const fanOut = (count: number) => Array.from({ length: count }, (_, i) => "import './m" + i + ".js';").join('\n');
    for (const code of [' '.repeat(limits.fileBytes + 1), "import './index.js';".repeat(limits.edges + 1), fanOut(limits.files)])
      await expect(migrationGraph('release', entry, async file => Buffer.from(file === entry ? code : '')))
        .rejects.toThrow(UnsupportedMigrationGraph);
    const large = Buffer.alloc(limits.fileBytes, 32);
    const root = Buffer.from(fanOut(limits.totalBytes / limits.fileBytes));
    await expect(migrationGraph('release', entry, async file => file === entry ? root : large))
      .rejects.toThrow(UnsupportedMigrationGraph);
  });
});
