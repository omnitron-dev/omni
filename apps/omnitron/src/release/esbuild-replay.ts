import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, parseExpressionAt } from 'acorn';
import { build, version } from 'esbuild';
import { digest, encoded, parseStrict } from '../../data/operations/recovery-observations.js';

export interface EsbuildReplayOptions {
  readonly kind: 'migration' | 'bootstrap' | 'handler';
  /** Workspace-relative package directory and package-relative .ts entry. */
  readonly directory: string;
  readonly entry: string;
  readonly tsconfig: string;
  readonly allowedExternals: readonly string[];
  /** Return bytes of one regular tracked file in the pinned workspace. */
  readonly read: (workspaceRelative: string) => Promise<Uint8Array>;
}

export interface Edge {
  specifier: string;
  target: string;
  external: boolean;
}

interface Input {
  bytes: Buffer;
  edges: Edge[];
}

const syntax = { sourceType: 'module', ecmaVersion: 'latest' } as const;
const loaders = new Set(['require', 'createRequire', 'eval', 'Function', 'Worker', 'WebAssembly',
  'global', '__filename', '__dirname', 'module', 'exports']);
const maxEdges = 4096;
const maxBytes = 16 * 1024 * 1024;

function canonical(file: string): boolean {
  return file.length <= 512 && file.split('/').every(part =>
    /^[\w@-][\w@.-]*$/.test(part) && !part.endsWith('.') && part.toLowerCase() !== 'node_modules');
}

function external(name: string, kind: EsbuildReplayOptions['kind']) {
  if (name.startsWith('node:')) return isBuiltin(name) &&
    (name === 'node:crypto' || (kind === 'handler' && name !== 'node:module' && name !== 'node:process'));
  return !isBuiltin(name) && canonical(name) && /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(name);
}

function resolveEdge(importer: string, specifier: string, allowed: Set<string>, kind: EsbuildReplayOptions['kind']): Edge {
  if (allowed.has(specifier) && external(specifier, kind)) return { specifier, target: specifier, external: true };
  const directory = posix.dirname(importer);
  const target = posix.join(directory, specifier);
  const short = posix.relative('/' + directory, '/' + target);
  if (!canonical(target) || !/\.(ts|json)$/.test(target) || target.endsWith('.d.ts') ||
      specifier.length > 512 || specifier !== (short.startsWith('../') ? short : './' + short))
    throw Error('Unsupported or unapproved esbuild import in ' + importer);
  return { specifier, target, external: false };
}

type SyntaxNode = Record<string, unknown>;

function property(node: SyntaxNode | undefined, object: unknown) {
  if (node?.['type'] !== 'MemberExpression' || node['computed'] || node['optional'] || node['object'] !== object)
    return undefined;
  return (node['property'] as SyntaxNode)['name'];
}

// Inspect original syntax, including branches the optimizer will remove. This
// is a static loader policy, not an assertion that untrusted JS is sandboxed.
function checkSyntax(root: object, kind: EsbuildReplayOptions['kind'], file: string) {
  const stack: { item: unknown; parent?: SyntaxNode; grandparent?: SyntaxNode }[] = [{ item: root }];
  while (stack.length) {
    const { item, parent, grandparent } = stack.pop()!;
    if (!item || typeof item !== 'object') continue;
    const node = item as SyntaxNode;
    const type = node['type'];
    const field = type === 'MemberExpression' ? node['property'] as SyntaxNode : undefined;
    if (type === 'ImportExpression' || (type === 'MetaProperty' &&
        (kind !== 'handler' || (node['meta'] as SyntaxNode)['name'] !== 'import' || property(parent, node) !== 'url')) ||
        field?.['name'] === 'constructor' || field?.['value'] === 'constructor')
      throw Error(`Unsupported esbuild module loader in ${kind} ${file}`);
    if (type === 'Identifier') {
      const name = node['name'] as string;
      const key = !parent?.['computed'] && (parent?.['key'] === node || parent?.['property'] === node);
      // A method name or obj.process names a property. A shorthand
      // { process } also reads the identifier, even when key === value.
      const processKey = key && !parent?.['shorthand'];
      const environment = name === 'process' && property(parent, node) === 'env' &&
        (kind !== 'migration' || typeof property(grandparent, parent) === 'string');
      if ((loaders.has(name) && !(key && (name === 'module' || name === 'exports'))) ||
          (name === 'process' && !processKey && !environment) ||
          (name === 'globalThis' && !(kind === 'handler' && property(parent, node) === 'fetch')))
        throw Error(`Unsupported esbuild runtime reference: ${name} in ${kind} ${file}`);
    }
    for (const child of Object.values(node)) {
      if (child && typeof child === 'object') stack.push({ item: child, parent: node, ...(parent && { grandparent: parent }) });
    }
  }
}

// TypeScript's transform retains legacy class/member/parameter decorators.
// Acorn cannot parse the @ token. Parse the complete call separately at the
// parser-reported position, check its arguments and preserve source offsets.
function parseModule(source: string, kind: EsbuildReplayOptions['kind'], file: string) {
  let text = source;
  let budget = 32 * 1024 * 1024;
  for (;;) {
    try {
      return parse(text, syntax);
    } catch (error) {
      const at = (error as { pos?: number }).pos;
      if (kind !== 'handler' || at === undefined || text[at] !== '@' || (budget -= text.length) < 0) throw error;
      const tail = text.slice(at + 1);
      const next = tail.search(/\n[ \t]*@/);
      const call = parseExpressionAt(next < 0 ? tail : tail.slice(0, next), 0, syntax);
      if (call.type !== 'CallExpression' || call.callee.type !== 'Identifier') throw error;
      checkSyntax(call, kind, file);
      text = text.slice(0, at) + ' '.repeat(call.end + 1) + tail.slice(call.end);
    }
  }
}

function imports(bytes: Buffer, file: string, kind: EsbuildReplayOptions['kind']) {
  if (file.endsWith('.json')) {
    parseStrict(bytes);
    return [];
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // Node 22/24 can transform parameter properties without folding branches.
  // Node 26 only exposes strip mode, which rejects non-erasable syntax.
  const transform = stripTypeScriptTypes as (code: string, options: { mode: 'strip' | 'transform' }) => string;
  const mode = Number.parseInt(process.versions.node, 10) < 26 ? 'transform' : 'strip';
  const program = parseModule(transform(text, { mode }), kind, file);
  checkSyntax(program, kind, file);
  const names: string[] = [];
  for (const item of program.body) {
    if (item.type !== 'ImportDeclaration' && item.type !== 'ExportAllDeclaration' && item.type !== 'ExportNamedDeclaration')
      continue;
    if (!item.source) continue;
    const name = item.source.value, attrs = item.attributes;
    const attr = attrs[0];
    if (typeof name !== 'string' || item.source.raw?.slice(1, -1) !== name ||
        (attrs.length && (!name.endsWith('.json') || attrs.length !== 1 || attr?.key.type !== 'Identifier' ||
          attr.key.name !== 'type' || attr.value.value !== 'json')))
      throw Error('Unsupported esbuild import declaration');
    names.push(name);
  }
  return names;
}

/** Replay one independently emitted ESM entry without reading a checkout,
 * executing a project or trusting project-supplied compiler metadata. */
export async function replayEsbuild({ kind, directory, entry, tsconfig, allowedExternals, read }: EsbuildReplayOptions) {
  if (!['migration', 'bootstrap', 'handler'].includes(kind) || (directory !== '.' && !canonical(directory)) ||
      !canonical(entry) || !entry.startsWith('src/') || !entry.endsWith('.ts') || entry.endsWith('.d.ts') ||
      Buffer.byteLength(tsconfig) > 256 * 1024 || allowedExternals.length > 256)
    throw Error('Invalid esbuild replay inputs');
  const config = parseStrict(tsconfig) as Record<string, unknown>;
  const compiler = config?.['compilerOptions'] ?? {};
  if (!config || Array.isArray(config) || typeof config !== 'object' || 'extends' in config || 'references' in config ||
      typeof compiler !== 'object' || Array.isArray(compiler) ||
      ['paths', 'baseUrl', 'moduleSuffixes', 'plugins', 'rootDirs', 'jsxImportSource'].some(k => Object.hasOwn(compiler, k)))
    throw Error('Unsupported esbuild configuration');
  const allowed = new Set(allowedExternals), used = new Set<string>();
  const first = posix.join(directory, entry);
  const pending = new Set([first]);
  const graph = new Map<string, Input>();
  let total = 0, count = 0;
  for (const file of pending) {
    if (graph.size >= 512 || !canonical(file)) throw Error('Invalid esbuild graph member or count');
    const raw = await read(file);
    if (!(raw instanceof Uint8Array) || raw.byteLength > 1024 * 1024 || (total += raw.byteLength) > maxBytes)
      throw Error('Invalid esbuild graph bytes');
    const bytes = Buffer.from(raw);
    const edges = imports(bytes, file, kind).map(name => resolveEdge(file, name, allowed, kind));
    if ((count += edges.length) > maxEdges) throw Error('Too many esbuild graph edges');
    graph.set(file, { bytes, edges });
    for (const edge of edges) {
      if (edge.external) used.add(edge.target);
      else pending.add(edge.target);
    }
  }

  // esbuild formats module comments relative to absWorkingDir. The resolver
  // owns every lookup, so these absolute names never select filesystem inputs.
  const root = '/__omnitron_replay__/';
  const packageRoot = posix.join(root, directory);
  const result = await build({
    absWorkingDir: packageRoot, entryPoints: [entry], outbase: 'src', outdir: 'dist',
    bundle: true, packages: 'external', platform: 'node', target: 'node24', format: 'esm',
    tsconfigRaw: tsconfig, write: false, metafile: true, logLevel: 'silent',
    plugins: [{ name: 'git-inputs', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point' && args.path === entry) return { path: root + first };
        const edges = graph.get(args.importer.slice(root.length))?.edges;
        const edge = edges?.find(e => e.specifier === args.path);
        if (args.kind !== 'import-statement' || !args.importer.startsWith(root) || !edge)
          throw Error('Unexpected esbuild module resolution');
        if (!edge.external) return { path: root + edge.target };
        // Preserve esbuild's native tree-shaking rule for Node builtins.
        return { path: edge.target, external: true, ...(edge.target.startsWith('node:') && { sideEffects: false }) };
      });
      builder.onLoad({ filter: /.*/ }, args => {
        const input = graph.get(args.path.slice(root.length));
        if (!args.path.startsWith(root) || !input) throw Error('Unverified esbuild module');
        return { contents: input.bytes, resolveDir: posix.dirname(args.path), loader: args.path.endsWith('.json') ? 'json' : 'ts' };
      });
    } }],
  });
  const { outputFiles, metafile } = result;
  const destination = entry.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js');
  const output = metafile.outputs[destination];
  const file = outputFiles[0];
  if (result.warnings.length || !file || outputFiles.length !== 1 || file.path !== posix.join(packageRoot, destination) ||
      !output || Object.keys(metafile.outputs).length !== 1 || output.entryPoint !== entry || output.bytes !== file.contents.length ||
      output.bytes > maxBytes || output.imports.some(i => i.kind !== 'import-statement' || !i.external) ||
      !isDeepStrictEqual(new Set(output.imports.map(i => i.path)), used))
    throw Error('Unaccounted esbuild output or imports');

  const inputs = [...graph.keys()].sort();
  if (Object.keys(metafile.inputs).length !== inputs.length ||
      Object.keys(output.inputs).some(name => !Object.hasOwn(metafile.inputs, name)))
    throw Error('Unaccounted esbuild graph inputs');
  const records = inputs.map(path => {
    const input = graph.get(path)!;
    const name = posix.relative(packageRoot, root + path);
    const meta = metafile.inputs[name];
    // A TS value import used only as a type may be marked external even
    // though no corresponding import exists in the emitted JavaScript.
    const edges = meta?.imports.filter(i => !(i.external && i.path === '<runtime>'));
    if (!meta || meta.format === 'cjs' || meta.bytes !== input.bytes.length ||
        edges?.length !== input.edges.length || edges.some((item, index) => {
          const edge = input.edges[index]!;
          return item.kind !== 'import-statement' || (item.external
            ? item.path !== edge.specifier
            : edge.external || item.original !== edge.specifier || posix.join(directory, item.path) !== edge.target);
        })) throw Error('Unaccounted esbuild graph edge for ' + path);
    return { path, sha256: digest(input.bytes), edges: input.edges, bytesInOutput: output.inputs[name]?.bytesInOutput ?? 0 };
  });
  const affectedInputs = records.filter(m => m.bytesInOutput > 0).map(m => m.path);
  const externals = [...used].sort();
  // For cross-release comparison the source and emitted byte counts can
  // differ, but dependencies, participation and the exposed API cannot.
  const shapeSha256 = digest(encoded({ kind, version, directory, entry, externals, affectedInputs,
    exports: [...output.exports].sort(), records: records.map(({ path, edges }) => ({ path, edges })) }));
  const graphSha256 = digest(encoded({ kind, version, directory, entry, tsconfig: digest(tsconfig), records, externals,
    output: digest(file.contents), shapeSha256 }));
  return { bytes: file.contents, inputs, affectedInputs, externals, records, graphSha256, shapeSha256 };
}
