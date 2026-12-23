import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, parseStrict } from '../../data/operations/recovery-observations.js';
import { replayEsbuild } from './esbuild-replay.js';
import { esbuildBindings } from './esbuild-lock.js';
import { committedInputs, compilerIdentity, relativeName, type EsbuildSource } from './esbuild-source.js';

export interface EsbuildProfile {
  readonly bootstrap: string;
  /** Omit for code bundled directly into the bootstrap. */
  readonly handler?: { readonly process: string; readonly entry: string };
  readonly externals: readonly string[];
}

export interface EsbuildInputsRequest extends EsbuildSource, EsbuildProfile {
  readonly migrations: readonly string[];
  /** Compare the same declared entries at a second Git commit. */
  readonly comparisonCommit?: string;
  readonly changes?: readonly string[];
}

export const emittedFile = (source: string) => source.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js');

function verifyProfile(profile: EsbuildProfile, migrations: readonly string[]) {
  const { bootstrap, handler, externals } = profile;
  const inputs = [bootstrap, ...(handler ? [handler.entry] : []), ...migrations];
  if (!Array.isArray(migrations) || !migrations.length || migrations.length > 16 ||
      new Set(inputs).size !== inputs.length || inputs.some(n => !relativeName(n) || !/^src\/.+\.ts$/.test(n) || n.endsWith('.d.ts')) ||
      !Array.isArray(externals) || !externals.length || externals.length > 256 ||
      externals.some(x => typeof x !== 'string' || !x || x.length > 256) || new Set(externals).size !== externals.length ||
      (handler !== undefined && (!handler || Object.keys(handler).sort().join(',') !== 'entry,process' ||
        typeof handler.process !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(handler.process))))
    throw Error('Invalid esbuild recovery declaration');
}

/** Only a literal process in the actual default defineSystem export can
 * attribute a second entry to the bootstrap. Strings in unused objects,
 * spreads and alternate dynamic selectors cannot prove that relationship. */
async function verifyModuleLink(bytes: Uint8Array, profile: EsbuildProfile) {
  const handler = profile.handler;
  if (!handler) return;
  const { parse } = await import('acorn');
  const { stripTypeScriptTypes } = await import('node:module');
  const text = stripTypeScriptTypes(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { mode: 'strip' });
  const { body } = parse(text, { sourceType: 'module', ecmaVersion: 'latest' });
  const binding = body.some(s => s.type === 'ImportDeclaration' && s.source.value === '@omnitron-dev/omnitron' &&
    s.specifiers.some(i => i.type === 'ImportSpecifier' && i.imported.type === 'Identifier' &&
      i.imported.name === 'defineSystem' && i.local.name === 'defineSystem'));
  const call = body.find(s => s.type === 'ExportDefaultDeclaration')?.declaration;
  if (!binding || call?.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.callee.name !== 'defineSystem' ||
      call.arguments.length !== 1) throw Error('No static bootstrap');
  function field(object: unknown, key: string) {
    const input = object as import('acorn').ObjectExpression | undefined;
    if (input?.type !== 'ObjectExpression') throw Error('Non-literal bootstrap object');
    let value;
    for (const part of input.properties) {
      if (part.type !== 'Property' || part.computed || part.kind !== 'init' ||
          (part.key.type !== 'Identifier' && part.key.type !== 'Literal')) throw Error('Dynamic bootstrap binding');
      const name = part.key.type === 'Identifier' ? part.key.name : part.key.value;
      if (name === '__proto__') throw Error('Inherited bootstrap binding');
      if (name !== key) continue;
      if (value) throw Error('Duplicate bootstrap binding');
      value = part.value;
    }
    return value;
  }
  const processes = field(call.arguments[0], 'processes');
  if (processes?.type !== 'ArrayExpression') throw Error('Expected literal bootstrap processes');
  const target = './' + posix.relative(posix.dirname(emittedFile(profile.bootstrap)), emittedFile(handler.entry));
  let matched = 0;
  for (const item of processes.elements) {
    const name = field(item, 'name'), entry = field(item, 'module');
    if (name?.type !== 'Literal' || typeof name.value !== 'string' ||
        entry?.type !== 'Literal' || typeof entry.value !== 'string') throw Error('Non-literal process selection');
    if (name.value === handler.process) {
      if (entry.value !== target || field(item, 'enabled') !== undefined) throw Error('Unexpected process module');
      matched++;
    }
  }
  if (matched !== 1) throw Error('Expected one bootstrap process for the reviewed module');
}

export async function rebuildEntries(source: EsbuildSource, migrations: readonly string[], proposal?: EsbuildProfile) {
  const { directory } = source;
  const reader = await committedInputs(source);
  const metadata = await reader.read(posix.join(directory, 'package.json'));
  const pkg = parseStrict(metadata) as Record<string, unknown>;
  const optIn = pkg['omnitronEsbuildRecovery'] as (EsbuildProfile & { protocol: 1 }) | undefined;
  if (!proposal && optIn === undefined) return undefined;
  const { bootstrap, handler, externals } = proposal ?? optIn!;
  const profile = { protocol: 1 as const, bootstrap, ...(handler !== undefined && { handler }), externals };
  verifyProfile(profile, migrations);
  if (optIn !== undefined && !isDeepStrictEqual(optIn, profile)) throw Error('Unexpected committed esbuild profile');
  const identity = await compilerIdentity();
  if (typeof pkg['name'] !== 'string' || !pkg['name'] || typeof pkg['version'] !== 'string' || !pkg['version'] ||
      pkg['type'] !== 'module' || (pkg['devDependencies'] as Record<string, unknown> | undefined)?.['esbuild'] !== identity.toolchain.esbuild)
    throw Error('Pin the exact verifier esbuild version as a development dependency');
  const tsconfig = new TextDecoder('utf-8', { fatal: true }).decode(await reader.read('tsconfig.json'));
  const config = parseStrict(tsconfig) as Record<string, unknown>;
  if (Object.hasOwn(config, 'extends') || reader.has('jsconfig.json')) throw Error('Expected self-contained tsconfig.json');
  const lock = await reader.read('pnpm-lock.yaml');
  const bindings = esbuildBindings(lock, directory, pkg, identity.toolchain.esbuild, externals);
  await verifyModuleLink(await reader.readModule(posix.join(directory, bootstrap)), profile);
  const compile = (entry: string, read = reader.readModule) => replayEsbuild({
    directory, entry, tsconfig, allowedExternals: externals, read,
    kind: entry === bootstrap ? 'bootstrap' : entry === handler?.entry ? 'handler' : 'migration',
  });
  const entries = [];
  const used = new Set<string>();
  for (const entry of [bootstrap, ...(handler ? [handler.entry] : []), ...migrations]) {
    const { bytes, ...graph } = await compile(entry);
    graph.externals.forEach(name => used.add(name));
    entries.push({ entry, output: emittedFile(entry), sha256: digest(bytes), ...graph });
  }
  if (!isDeepStrictEqual(used, new Set(externals))) throw Error('External imports differ from the declared set');
  const receipt = { ...identity, profile, packageSha256: digest(metadata), lockSha256: digest(lock), bindings,
    name: pkg['name'], version: pkg['version'],
    tsconfigSha256: digest(tsconfig), workspace: source.workspace, directory, commit: source.commit, entries };
  const migrationInputs = new Set(entries.filter(e => migrations.includes(e.entry)).flatMap(e => e.inputs));
  const executable = entries[handler ? 1 : 0]!;
  return { receipt, migrationInputs, executable, read: reader.readModule, compile };
}

export type EsbuildEntries = NonNullable<Awaited<ReturnType<typeof rebuildEntries>>>;

/** A module being present in a metafile proves neither emission nor impact.
 * Swap just one approved file at a time in *both* immutable source views. */
export async function proveContributions(left: EsbuildEntries, right: EsbuildEntries, changes: readonly string[]) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 32 || new Set(changes).size !== changes.length)
    throw Error('Expected a bounded list of handler files');
  const fixed = ({ executable, receipt }: EsbuildEntries) => ({
    ...receipt, commit: '', entries: receipt.entries.filter(e => e.entry !== executable.entry),
  });
  if (!isDeepStrictEqual(fixed(left), fixed(right)) || left.executable.sha256 === right.executable.sha256 ||
      left.executable.shapeSha256 !== right.executable.shapeSha256 ||
      !isDeepStrictEqual(left.executable.inputs, right.executable.inputs) ||
      !isDeepStrictEqual(left.executable.externals, right.executable.externals))
    throw Error('Unexpected esbuild graph or unchanged handler output');
  const allowed = new Set(changes.map(file => posix.join(left.receipt.directory, file)));
  for (const name of left.executable.inputs) {
    if (!allowed.has(name) && !(await left.read(name)).equals(await right.read(name))) throw Error('Unreviewed handler input');
  }
  const contributions = [];
  for (const file of changes) {
    if (!relativeName(file) || !/^src\/.+\.ts$/.test(file) || file.endsWith('.d.ts') ||
        file === left.receipt.profile.bootstrap) throw Error('Invalid handler input');
    const name = posix.join(left.receipt.directory, file);
    const swap = async (base: EsbuildEntries, substitute: EsbuildEntries) => {
      if (base.migrationInputs.has(name) || !base.executable.affectedInputs.includes(name) ||
          base.receipt.entries.some(e => e !== base.executable && e.inputs.includes(name)))
        throw Error('Handler not isolated from protected entries');
      const result = await base.compile(base.executable.entry, path => path === name ? substitute.read(path) : base.read(path));
      const sum = digest(result.bytes);
      if (sum === base.executable.sha256 || result.shapeSha256 !== base.executable.shapeSha256)
        throw Error('No stable executable contribution from handler');
      if (changes.length === 1 && sum !== substitute.executable.sha256) throw Error('Unaccounted bundle difference');
      return sum;
    };
    contributions.push({ file, candidateWithRecovery: await swap(left, right), recoveryWithCandidate: await swap(right, left) });
  }
  if (changes.length > 1) {
    for (const [base, alternate] of [[left, right], [right, left]] as const) {
      const result = await base.compile(base.executable.entry, path => allowed.has(path) ? alternate.read(path) : base.read(path));
      if (result.graphSha256 !== alternate.executable.graphSha256 || digest(result.bytes) !== alternate.executable.sha256)
        throw Error('Unaccounted combined handler contribution');
    }
  }
  return contributions;
}

export interface EsbuildInputsReview {
  readonly kind: 'esbuild-inputs';
  readonly deploymentAuthorized: false;
  readonly archivesVerified: false;
  readonly candidate: EsbuildEntries['receipt'];
  readonly recovery?: EsbuildEntries['receipt'];
  readonly contributions?: Awaited<ReturnType<typeof proveContributions>>;
}

/** An offline feasibility check, including for projects preparing an opt-in.
 * This never substitutes for issued archives or an independent QA transcript. */
export async function reviewEsbuildInputs(input: EsbuildInputsRequest): Promise<EsbuildInputsReview> {
  const request = structuredClone(input);
  const { migrations, changes, comparisonCommit } = request;
  const candidate = (await rebuildEntries(request, migrations, request))!;
  const summary = { kind: 'esbuild-inputs' as const, deploymentAuthorized: false as const,
    archivesVerified: false as const, candidate: candidate.receipt };
  if (comparisonCommit === undefined && changes === undefined) return summary;
  if (!comparisonCommit || !changes) throw Error('Expected a comparison commit and handler changes');
  const recovery = (await rebuildEntries({ ...request, commit: comparisonCommit }, migrations, request))!;
  return { ...summary, recovery: recovery.receipt, contributions: await proveContributions(candidate, recovery, changes) };
}
