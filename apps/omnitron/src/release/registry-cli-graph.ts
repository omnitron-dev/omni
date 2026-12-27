import { posix } from 'node:path';
import type { AnyNode, Program } from 'acorn';
import type { ReleaseMigrationProgram } from './manifest.js';
import { inspectEntry } from './registry-cli-entry.js';
import { checkCli, inspectSyntax, moduleExports, moduleImports, registryModule, sameRegistrySyntax } from './registry-cli-syntax.js';
import { matchesGitBlob, sourceFileDigest } from './source-data.js';

export interface RegistryCliFiles {
  /** All regular src/ or dist/ members relative to one package. The caller
   * checks Git/closure ownership, paths, file modes and links before reading. */
  readonly paths: readonly string[];
  readonly read: (path: string) => Promise<Uint8Array>;
}

export interface RegistryCliInput {
  readonly program: ReleaseMigrationProgram;
  readonly migrations: Readonly<Record<string, string>>;
  readonly source: RegistryCliFiles;
  readonly release: RegistryCliFiles;
}

const entry = 'src/database/migrate.ts';
const migrationDirectory = 'src/database/migrations/';
const compiled = (file: string) => 'dist/' + file.slice(4, -3) + '.js';
const limits = { modules: 512, file: 256 * 1024, bytes: 8 * 1024 * 1024, edges: 2048, paths: 64 * 1024 };

function inventory(paths: readonly string[], prefix: 'src' | 'dist') {
  checkCli(Array.isArray(paths) && paths.length <= limits.paths, 'invalid file inventory');
  const names = new Set<string>();
  const folded = new Map<string, string>();
  for (const path of paths) {
    checkCli(typeof path === 'string' && path.length <= 1024 && path.startsWith(prefix + '/') &&
      !/[\\:\0]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.endsWith('.')),
    'invalid package member');
    const key = path.normalize('NFC').toLowerCase();
    checkCli(!folded.has(key), 'duplicate or aliased package member');
    folded.set(key, path);
    names.add(path);
    if (key.startsWith(prefix + '/database/')) checkCli(path.startsWith(prefix + '/database/') &&
      !key.endsWith('/package.json') && !key.includes('/node_modules/'), 'shadowed database module');
    checkCli(key !== prefix + '/package.json', 'nested package boundary');
  }
  return { names, folded };
}

function migrationFiles(migrations: RegistryCliInput['migrations'], source: Set<string>, release: Set<string>) {
  const ledger = new Map<string, string>();
  const permitted = new Set<string>();
  const logical = new Set<string>();
  for (const [path, digest] of Object.entries(migrations)) {
    // A strict subset of Titan loadMigrationFiles, with the same suffix
    // removal. Two spellings of one ledger name must never be admitted.
    const name = /^src\/database\/migrations\/(\d+_[a-zA-Z0-9_-]+)(?:\.migration)?\.ts$/.exec(path)?.[1];
    checkCli(name && !logical.has(name.toLowerCase()) && /^[a-f0-9]{64}$/.test(digest) &&
      source.has(path) && release.has(compiled(path)), 'invalid or missing migration');
    logical.add(name.toLowerCase());
    ledger.set(path, name);
    const output = compiled(path).slice(0, -3);
    for (const suffix of ['.js', '.js.map', '.d.ts', '.d.ts.map']) permitted.add(output + suffix);
  }
  checkCli(ledger.size > 0 && ledger.size < limits.modules, 'invalid migration count');
  for (const path of source) if (path.toLowerCase().startsWith(migrationDirectory))
    checkCli(ledger.has(path), 'untracked source migration');
  for (const path of release) if (path.toLowerCase().startsWith('dist/database/migrations/'))
    checkCli(permitted.has(path), 'untracked release migration');
  return ledger;
}

function localModule(importer: string, specifier: string) {
  const directory = posix.dirname(importer);
  const output = posix.join(directory, specifier);
  const relative = posix.relative('/' + directory, '/' + output);
  checkCli(/^src\/database\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.js$/.test(output) &&
    !output.startsWith('src/database/migrations/') && output !== 'src/database/migrate.js' &&
    specifier === (relative.startsWith('../') ? relative : './' + relative), 'noncanonical local dependency');
  return output.slice(0, -3) + '.ts';
}

function inspect(program: Program, path: string, migration?: string) {
  const kind = path === entry ? 'entry' : migration ? 'migration' : 'helper';
  const imports = moduleImports(program, kind);
  const admitted = new Set<AnyNode>();
  const settings = kind === 'entry' ? inspectEntry(program, imports, admitted) : undefined;
  inspectSyntax(program, admitted, kind === 'entry');
  return { settings, imports, exports: moduleExports(program, imports, migration) };
}

/** Independently parse both sides of the actual issued pair. This profile
 * never synthesizes or edits historical graph fields. The verifier above it
 * must bind each external to the reviewed lock and physical runtime closure. */
export async function verifyRegistryCliGraph(input: RegistryCliInput) {
  const program = { ...input.program };
  const migrations = { ...input.migrations };
  checkCli(program.mode === 'script' && program.source === entry && program.release === compiled(entry),
    'unsupported entry');
  const source = inventory(input.source.paths, 'src');
  const release = inventory(input.release.paths, 'dist');
  const ledger = migrationFiles(migrations, source.names, release.names);
  const pending = new Set([entry, ...[...ledger.keys()].sort()]);
  const modules = new Map<string, ReturnType<typeof inspect>>();
  const external = new Set<string>();
  const records: [string, string, string, string][] = [];
  let bytes = 0, edges = 0;
  async function read(files: RegistryCliFiles, path: string) {
    const data = await files.read(path);
    checkCli(data instanceof Uint8Array && data.byteLength > 0 && data.byteLength <= limits.file &&
      (bytes += data.byteLength) <= limits.bytes, 'invalid module or byte budget');
    return Buffer.from(data);
  }
  for (const path of pending) {
    const output = compiled(path);
    const base = path.slice(0, -3).toLowerCase();
    checkCli(source.names.has(path) && release.names.has(output) &&
      !['.js', '.jsx', '.tsx', '.d.ts'].some(ext => source.folded.has(base + ext)) &&
      !release.folded.has(output.slice(0, -3).toLowerCase() + '.ts'), 'missing or ambiguous module');
    const original = await read(input.source, path);
    const emitted = await read(input.release, output);
    const left = sourceFileDigest(original), right = sourceFileDigest(emitted);
    if (path === entry) checkCli(matchesGitBlob(original, program.sourceBlob) &&
      left === program.sourceSha256 && right === program.releaseSha256, 'entry digests differ');
    if (ledger.has(path)) checkCli(migrations[path] === left, 'migration digest differs');
    const ts = registryModule(original, true), js = registryModule(emitted, false);
    const parsed = inspect(ts, path, ledger.get(path));
    // Check raw import spelling and all loader restrictions on both sides,
    // even where the AST ignores trivia or literal spellings.
    inspect(js, path, ledger.get(path));
    checkCli(sameRegistrySyntax(ts, js, ledger.has(path)), 'source and release syntax differ');
    records.push([path, left, output, right]);
    modules.set(path, parsed);
    for (const specifier of parsed.imports.keys()) {
      checkCli(++edges <= limits.edges, 'import budget exhausted');
      if (specifier.startsWith('.')) {
        pending.add(localModule(path, specifier));
        checkCli(pending.size <= limits.modules, 'module budget exhausted');
      } else external.add(specifier);
    }
  }
  for (const [path, mod] of modules) {
    for (const [specifier, names] of mod.imports) {
      if (!specifier.startsWith('.')) continue;
      const target = modules.get(localModule(path, specifier));
      checkCli(target && names.every(name => target.exports.has(name)), 'missing helper export');
    }
  }
  const identity = modules.get(entry)!.settings!;
  if (identity.through) checkCli([...ledger.values()].includes(identity.through), 'unknown CLI prefix');
  const files = records.flatMap(([file, , output]) => [file, output]).sort();
  const externals = [...external].sort();
  const graphSha256 = sourceFileDigest(JSON.stringify({ protocol: 1, ...identity, records, externals }));
  return { files, externals, graphSha256, ...identity };
}
