import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

type Kind = 'source' | 'release';
interface Edge { readonly specifier: string; readonly target: string }
interface Member { readonly path: string; readonly sha256: string; readonly imports: readonly Edge[] }

/** A static ESM inventory of one entry in one package. Source and emitted
 * graphs are independent. Neither establishes compilation or execution. */
export interface MigrationGraph {
  readonly protocol: 1;
  readonly kind: Kind;
  readonly entry: string;
  readonly modules: readonly Member[];
}

/** Read an exact regular member of an immutable package snapshot. Return
 * undefined only for definite absence. Reject links in every path component,
 * aliases and oversized files before reading. Never consult a package resolver. */
export type MigrationGraphRead = (file: string) => Promise<Uint8Array | undefined>;

export const migrationGraphLimits = Object.freeze({
  files: 256, fileBytes: 256 * 1024, totalBytes: 4 * 1024 * 1024,
  edges: 1024, pathBytes: 512, probes: 512,
});

/** A builder may omit optional evidence for an unsupported module. Errors
 * from the underlying store must propagate separately. */
export class UnsupportedMigrationGraph extends Error {
  override readonly name = 'UnsupportedMigrationGraph';
}

const limits = migrationGraphLimits;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function member(kind: Kind, file: unknown): file is string {
  return typeof file === 'string' && file.length <= limits.pathBytes &&
    (kind === 'source' ? /\.m?[jt]s$/ : /\.m?js$/).test(file) && !/\.d\.m?ts$/.test(file) &&
    file.split('/').every(part => /^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(part) &&
      !part.endsWith('.') && part.toLowerCase() !== 'node_modules');
}

/** Accept only a shortest relative spelling. For TS projects targeting Node,
 * a .js specifier may refer to .ts (.mjs to .mts), never both. */
function candidates(kind: Kind, importer: string, specifier: string): string[] {
  if (specifier.length > limits.pathBytes || !(specifier.startsWith('./') || specifier.startsWith('../'))) return [];
  const directory = posix.dirname(importer);
  const file = posix.join(directory, specifier);
  if (!member(kind, file)) return [];
  // Anchor both names at a virtual root so resolution never consults cwd.
  const relative = posix.relative('/' + directory, '/' + file);
  if (specifier !== (relative.startsWith('../') ? relative : './' + relative)) return [];
  const choices = [file];
  if (kind === 'source' && /\.m?js$/.test(file)) {
    const alternative = file.slice(0, -2) + 'ts';
    if (member(kind, alternative)) choices.push(alternative);
  }
  return choices;
}

function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** Validate an untrusted manifest without loading a parser or reading files.
 * Recompute from physical input before relying on any graph or module digest. */
export function validMigrationGraph(value: unknown, kind: Kind, entry: string): value is MigrationGraph {
  if ((kind !== 'source' && kind !== 'release') || !member(kind, entry) ||
      !fields(value, 'protocol', 'kind', 'entry', 'modules') || value['protocol'] !== 1 ||
      value['kind'] !== kind || value['entry'] !== entry) return false;
  const modules: unknown = value['modules'];
  if (!Array.isArray(modules) || !modules.length || modules.length > limits.files) return false;
  const members = new Map<string, readonly unknown[]>();
  let previous = '', count = 0;
  for (const record of modules) {
    if (!fields(record, 'path', 'sha256', 'imports')) return false;
    const file = record['path'], hash = record['sha256'], imports = record['imports'];
    if (!member(kind, file) || file <= previous || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) ||
        !Array.isArray(imports) || (count += imports.length) > limits.edges) return false;
    members.set(file, imports);
    previous = file;
  }
  const reachable = new Set([entry]), probes = new Set([entry]);
  for (const file of reachable) {
    const imports = members.get(file);
    if (!imports) return false;
    let last = '';
    for (const edge of imports) {
      if (!fields(edge, 'specifier', 'target')) return false;
      const specifier = edge['specifier'], target = edge['target'];
      if (typeof specifier !== 'string' || specifier < last || typeof target !== 'string') return false;
      const names = candidates(kind, file, specifier);
      for (const name of names) probes.add(name);
      if (probes.size > limits.probes || !names.includes(target) ||
          names.filter(name => members.has(name)).length !== 1 || !members.has(target)) return false;
      reachable.add(target);
      last = specifier;
    }
  }
  return reachable.size === members.size;
}

// This profile excludes recognized module loaders and ambient code generation.
// The check covers nested and unreachable syntax too. A syntax inventory does
// not sandbox JS, identify arbitrary indirect calls or certify a closed runtime.
const loaders = new Set(['require', 'createRequire', 'module', 'exports', 'eval', 'Function',
  'global', 'globalThis', 'process', '__dirname', '__filename', 'Worker', 'WebAssembly']);

function rejectDynamicSyntax(program: object): void {
  const work: unknown[] = [program];
  while (work.length) {
    const item = work.pop();
    if (!item || typeof item !== 'object') continue;
    const node = item as Record<string, unknown>;
    const type = node['type'];
    const property = type === 'MemberExpression' ? node['property'] as Record<string, unknown> : undefined;
    if (type === 'ImportExpression' || type === 'MetaProperty' ||
        property?.['name'] === 'constructor' || property?.['value'] === 'constructor' ||
        (type === 'Identifier' && typeof node['name'] === 'string' && loaders.has(node['name'])))
      throw new UnsupportedMigrationGraph('Unsupported migration loader syntax');
    for (const child of Object.values(item)) if (child && typeof child === 'object') work.push(child);
  }
}

async function staticImports(file: string, bytes: Buffer): Promise<string[]> {
  const { parse } = await import('acorn');
  const ts = /\.m?ts$/.test(file);
  const strip = ts ? (await import('node:module')).stripTypeScriptTypes : undefined;
  if (ts && !strip) throw new UnsupportedMigrationGraph('Type stripping unavailable');
  let program;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Strip type-only syntax without bundling, resolving imports or eliminating
    // dead branches. Hashing always uses every original byte, including types.
    program = parse(strip ? strip(text, { mode: 'strip' }) : text, { sourceType: 'module', ecmaVersion: 'latest' });
  } catch {
    throw new UnsupportedMigrationGraph('Unsupported migration module syntax or encoding');
  }
  rejectDynamicSyntax(program);
  const imports: string[] = [];
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' && statement.type !== 'ExportAllDeclaration' &&
        statement.type !== 'ExportNamedDeclaration') continue;
    if (!statement.source) continue;
    const { value, raw } = statement.source;
    if (statement.attributes.length || typeof value !== 'string' || raw?.slice(1, -1) !== value)
      throw new UnsupportedMigrationGraph('Unsupported migration import');
    imports.push(value);
  }
  return imports;
}

export async function migrationGraph(kind: Kind, entry: string, read: MigrationGraphRead): Promise<MigrationGraph> {
  if ((kind !== 'source' && kind !== 'release') || !member(kind, entry))
    throw new UnsupportedMigrationGraph('Unsupported migration entry');
  const cache = new Map<string, Buffer | undefined>();
  let size = 0, files = 0, edges = 0;
  async function probe(file: string) {
    if (cache.has(file)) return cache.get(file);
    if (cache.size >= limits.probes) throw new UnsupportedMigrationGraph('Too many migration file probes');
    const input = await read(file);
    if (input === undefined) {
      cache.set(file, undefined);
      return undefined;
    }
    if (!(input instanceof Uint8Array)) throw Error('Invalid migration graph reader result');
    if (++files > limits.files || input.byteLength > limits.fileBytes || (size += input.byteLength) > limits.totalBytes)
      throw new UnsupportedMigrationGraph('Migration graph exceeds file or byte limits');
    const bytes = Buffer.from(input);
    cache.set(file, bytes);
    return bytes;
  }

  const modules: Member[] = [];
  const pending = new Set([entry]);
  for (const file of pending) {
    const bytes = await probe(file);
    if (!bytes) throw new UnsupportedMigrationGraph('Missing migration entry');
    const imports: Edge[] = [];
    const specifiers = await staticImports(file, bytes);
    if ((edges += specifiers.length) > limits.edges) throw new UnsupportedMigrationGraph('Too many migration imports');
    for (const specifier of specifiers.sort(compare)) {
      let target: string | undefined;
      for (const name of candidates(kind, file, specifier)) {
        if (await probe(name) === undefined) continue;
        if (target) throw new UnsupportedMigrationGraph('Ambiguous migration import');
        target = name;
      }
      if (!target) throw new UnsupportedMigrationGraph('External or unresolved migration import');
      imports.push({ specifier, target });
      pending.add(target);
    }
    modules.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex'), imports });
  }
  modules.sort((a, b) => compare(a.path, b.path));
  return { protocol: 1, kind, entry, modules };
}

export async function verifyMigrationGraph(kind: Kind, entry: string, read: MigrationGraphRead, evidence: unknown): Promise<void> {
  if (!validMigrationGraph(evidence, kind, entry)) throw Error('Invalid migration graph evidence');
  const snapshot = structuredClone(evidence);
  const actual = await migrationGraph(kind, entry, read);
  if (!isDeepStrictEqual(actual, snapshot)) throw Error('Migration graph differs from the recorded inputs');
}
