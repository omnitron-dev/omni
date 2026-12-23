import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validProducerGates } from '../shared/release-reading.js';
import type { ReleaseArtifact, ReleaseArtifactReference, ReleaseLaunch, ReleaseManifest } from './manifest.js';
import { validOrigin, type ReleaseArtifactOrigin } from './installed-origin.js';
import { assertReleaseRepositoryIdentities, isSafeRepositoryIdentity } from './repository-identity.js';
import { isFrameworkRef } from '../shared/framework-source.js';
import { validMigrationGraph } from './migration-graph.js';

const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha256 = (value: unknown): value is string => typeof value === 'string' && SHA.test(value);
const commit = (value: unknown): value is string => typeof value === 'string' && COMMIT.test(value);
/** The outer manifest includes JSON-escaped producer evidence, bounded separately below. */
export const MAX_RELEASE_MANIFEST_BYTES = 8_388_608;
const MAX_BYTES = 4_194_304, MAX_IMPORTS = 64, MAX_DEPTH = 8;
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && ID.test(value) && !value.includes('..');
const relative = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 &&
  !/[\\:\0]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const outcomes = ['passed', 'failed', 'not-run', 'timed-out', 'killed'];

/** A successful release must account for every selected gate and none of the omitted ones. */
export function readableTestPlan(value: unknown, recorded?: Set<string>, passing = false): boolean {
  if (!object(value)) return false;
  const { mode, base, changedPackages, selected, omitted } = value;
  if (mode !== 'all' && mode !== 'none' && mode !== 'affected') return false;
  if (mode === 'affected') {
    if (!commit(base) || !Array.isArray(changedPackages) || changedPackages.length > 4096 ||
        changedPackages.some(name => name !== '.' && !relative(name))) return false;
  } else if (base !== undefined || changedPackages !== undefined) return false;
  if (!Array.isArray(selected) || !Array.isArray(omitted) || !selected.length || selected.length + omitted.length > 256 ||
      (mode === 'all' && omitted.length)) return false;
  const names = [...selected, ...omitted];
  if (new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !name.length)) return false;
  if (!recorded) return true;
  return !omitted.some(name => recorded.has(name)) &&
    (!passing || (recorded.size === selected.length && selected.every(name => recorded.has(name))));
}

/** Safe to display as recorded evidence. Empty checksums and zero-byte artifacts stay
 * readable so admission can explain their refusal; readability never grants admission. */
export function isReadableReleaseManifest(value: unknown): value is ReleaseManifest {
  if (!object(value) || !identifier(value['id']) || !object(value['project']) || !object(value['omni']) ||
      [value['project'], value['omni']].some(source => !isSafeRepositoryIdentity(source['repo']) || typeof source['commit'] !== 'string' ||
        (source['ref'] !== undefined && !isFrameworkRef(source['ref'])) ||
        (source['onRemote'] !== undefined && source['onRemote'] !== null && typeof source['onRemote'] !== 'boolean')) ||
      !Array.isArray(value['artifacts']) || value['artifacts'].length > 256 || !Array.isArray(value['gates']) || value['gates'].length > 256 ||
      !object(value['builtWith']) || typeof value['builtWith']['omnitron'] !== 'string' || !Array.isArray(value['builtWith']['packages']) ||
      value['builtWith']['packages'].some(pkg => !object(pkg) || typeof pkg['name'] !== 'string' || typeof pkg['distBuiltAt'] !== 'string') ||
      (value['builtAt'] !== undefined && typeof value['builtAt'] !== 'string') || (value['builtBy'] !== undefined && typeof value['builtBy'] !== 'string')) return false;
  const apps = new Set<string>(), gates = new Set<string>();
  for (const artifact of value['artifacts']) {
    if (!object(artifact) || !identifier(artifact['app']) || apps.has(artifact['app']) || typeof artifact['version'] !== 'string' ||
        typeof artifact['sha256'] !== 'string' || !Number.isSafeInteger(artifact['bytes']) || (artifact['bytes'] as number) < 0) return false;
    apps.add(artifact['app']);
  }
  for (const gate of value['gates']) {
    if (!object(gate) || typeof gate['name'] !== 'string' || !gate['name'] || gates.has(gate['name']) || !outcomes.includes(gate['status'] as string) ||
        ['detail', 'output'].some(key => gate[key] !== undefined && typeof gate[key] !== 'string') ||
        ['durationMs', 'checks'].some(key => gate[key] !== undefined && (typeof gate[key] !== 'number' || !Number.isFinite(gate[key]) || gate[key] < 0))) return false;
    gates.add(gate['name']);
  }
  if (value['testPlan'] !== undefined && !readableTestPlan(value['testPlan'], gates,
    value['gates'].every(gate => gate.status === 'passed'))) return false;
  if (value['artifactFailures'] !== undefined && (!Array.isArray(value['artifactFailures']) || value['artifactFailures'].some(failure =>
    !object(failure) || typeof failure['app'] !== 'string' || typeof failure['error'] !== 'string'))) return false;
  if (value['statics'] !== undefined && (!object(value['statics']) || typeof value['statics']['stack'] !== 'string' || typeof value['statics']['dir'] !== 'string' ||
      !Number.isSafeInteger(value['statics']['files']) || !Number.isSafeInteger(value['statics']['bytes']))) return false;
  const machine = value['machine'];
  if (machine != null && (!object(machine) || typeof machine['cpus'] !== 'number' ||
      ['loadAtGateStart', 'loadAtGateEnd'].some(key => !Array.isArray(machine[key]) || machine[key].length !== 3 ||
        machine[key].some((number: unknown) => typeof number !== 'number' || !Number.isFinite(number))))) return false;
  return true;
}

export function assertReleaseArtifactReference(value: unknown): asserts value is ReleaseArtifactReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an exact release artifact reference');
  const ref = value as Partial<ReleaseArtifactReference>;
  if (!identifier(ref.release) || !identifier(ref.app) || !sha256(ref.manifestSha256) ||
      Object.keys(ref).some(key => !['release', 'app', 'manifestSha256'].includes(key)))
    throw Error('Expected a release id, application name and full manifest SHA-256');
}

export interface ArtifactReleaseContext {
  /** The actual producer of these bytes, never the consumer's source or SDK. */
  readonly manifest: ReleaseManifest;
  readonly artifact: ReleaseArtifact;
  /** Ordered from the direct dependency to the original producer. */
  readonly chain: readonly ReleaseArtifactReference[];
}

/** Validate all embedded evidence once per operation. Exact JSON bytes are retained, not
 * reserialized approximations. Bounds apply to the whole graph, including unused records. */
function evidence(root: ReleaseManifest): Map<ReleaseManifest, Map<string, ReleaseManifest>> {
  const result = new Map<ReleaseManifest, Map<string, ReleaseManifest>>();
  const parsed = new Map<string, { raw: string; manifest: ReleaseManifest }>();
  let total = 0;
  const visit = (manifest: ReleaseManifest, depth: number, ancestors: ReadonlySet<string>): void => {
    assertReleaseRepositoryIdentities(manifest);
    if (depth > MAX_DEPTH) throw Error('Imported release chain exceeds eight levels');
    if (result.has(manifest)) return;
    const imports = manifest.imports ?? [];
    if (!Array.isArray(imports) || imports.length > MAX_IMPORTS) throw Error('Invalid imported release inventory');
    const sources = new Map<string, ReleaseManifest>();
    result.set(manifest, sources);
    for (const record of imports) {
      if (!record || !sha256(record.sha256) || typeof record.manifestJson !== 'string' ||
          Buffer.byteLength(record.manifestJson) > MAX_BYTES || sources.has(record.sha256)) throw Error('Invalid or duplicate imported release manifest');
      if (ancestors.has(record.sha256)) throw Error('Cyclic imported release manifests');
      let source = parsed.get(record.sha256);
      if (source) {
        if (source.raw !== record.manifestJson) throw Error('Imported release digest identifies conflicting bytes');
      } else {
        total += Buffer.byteLength(record.manifestJson);
        if (total > MAX_BYTES || parsed.size >= MAX_IMPORTS) throw Error('Imported release evidence exceeds its size limit');
        if (createHash('sha256').update(record.manifestJson).digest('hex') !== record.sha256)
          throw Error('Imported release manifest does not match its pinned digest');
        let value: unknown;
        try { value = JSON.parse(record.manifestJson); }
        catch { throw Error('Imported release manifest is not valid JSON'); }
        assertReleaseRepositoryIdentities(value);
        if (!isReadableReleaseManifest(value) || !commit(value.project.commit) || !value.project.repo ||
            !commit(value.omni.commit) || !value.omni.repo)
          throw Error('Imported release manifest lacks a complete producer identity');
        source = { raw: record.manifestJson, manifest: value };
        parsed.set(record.sha256, source);
      }
      sources.set(record.sha256, source.manifest);
      visit(source.manifest, depth + 1, new Set([...ancestors, record.sha256]));
    }
  };
  visit(root, 0, new Set());
  return result;
}

function oneArtifact(manifest: ReleaseManifest, app: string): ReleaseArtifact {
  const found = manifest.artifacts.filter(value => value?.app === app);
  if (found.length !== 1) throw Error('No unique release artifact for ' + manifest.id + '/' + app);
  return found[0]!;
}

function payload(artifact: ReleaseArtifact): Omit<ReleaseArtifact, 'app' | 'origin'> {
  const { app: _app, origin: _origin, ...record } = artifact;
  return record;
}

function validMigrationPrograms(value: unknown): boolean {
  if (value === undefined) return true; // Older producers did not capture declared entries.
  if (!Array.isArray(value) || value.length > 256) return false;
  const entries = new Set<string>();
  return value.every(program => {
    if (!object(program) || !['script', 'config'].includes(program['mode'] as string) ||
        !relative(program['source']) || !commit(program['sourceBlob']) || !sha256(program['sourceSha256']) ||
        !relative(program['release']) || !/\.[cm]?js$/.test(program['release'] as string) || !sha256(program['releaseSha256']) ||
        entries.has(program['release'] as string)) return false;
    const graph = program['graph'];
    if (graph !== undefined && graph !== null) {
      if (!object(graph) || Object.keys(graph).sort().join(',') !== 'release,source' ||
          !validMigrationGraph(graph['source'], 'source', program['source'] as string) ||
          !validMigrationGraph(graph['release'], 'release', program['release'] as string) ||
          graph['source'].modules.find(m => m.path === program['source'])?.sha256 !== program['sourceSha256'] ||
          graph['release'].modules.find(m => m.path === program['release'])?.sha256 !== program['releaseSha256']) return false;
    }
    entries.add(program['release'] as string);
    return true;
  });
}

function assertEsbuildRecovery(artifact: ReleaseArtifact) {
  const { esbuildRecoverySha256, launch, closureSha256, packageSource } = artifact;
  if (esbuildRecoverySha256 === undefined) return;
  const programs = packageSource?.migrationPrograms;
  if (!sha256(esbuildRecoverySha256) || artifact.requestOnlyLaunch !== undefined ||
      launch?.mode !== 'bootstrap' || !sha256(launch.closureSha256) ||
      !relative(launch.file) || !/^dist\/.+\.js$/.test(launch.file) || launch.file.split('/').includes('node_modules') ||
      (closureSha256 !== undefined && closureSha256 !== launch.closureSha256) ||
      !commit(packageSource?.manifestBlob) || !validMigrationPrograms(programs) || !programs?.length || programs.length > 16 ||
      programs.some(p => p.mode !== 'config' || !/^src\/.+\.ts$/.test(p.source) || p.source.endsWith('.d.ts') ||
        p.release !== p.source.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js') || p.release === launch.file))
    throw Error('Invalid esbuild recovery provenance for ' + artifact.app);
}

export function validRequestOnlyEntry(file: unknown, main: unknown): file is string {
  return typeof file === 'string' && file.length <= 4096 && /^dist\/(?:[\w-]+\/)*[\w-]+\.m?js$/.test(file) &&
    !file.split('/').includes('node_modules') && typeof main === 'string' && file.toLowerCase() !== main.toLowerCase();
}

/** A second launch cannot introduce new bytes, an alternate closure or another launch mode. */
export function assertRequestOnlyLaunch(artifact: Pick<ReleaseArtifact, 'app' | 'launch' | 'requestOnlyLaunch' | 'closureSha256'>): void {
  const { launch, requestOnlyLaunch: alternate, closureSha256 } = artifact;
  if (alternate === undefined) return;
  const bootstrap = (value: unknown): value is ReleaseLaunch => object(value) &&
    Object.keys(value).sort().join(',') === 'closureSha256,file,mode' &&
    value['mode'] === 'bootstrap' && sha256(value['closureSha256']) && relative(value['file']) &&
    !/[?#%]/.test(value['file']) && !value['file'].split('/').includes('node_modules') && /\.[cm]?js$/.test(value['file']);
  if (!bootstrap(launch) || !bootstrap(alternate) || !validRequestOnlyEntry(alternate.file, launch.file) ||
      alternate.closureSha256 !== launch.closureSha256 || (closureSha256 !== undefined && closureSha256 !== launch.closureSha256))
    throw Error('Invalid request-only bootstrap or closure for ' + artifact.app);
}

/** An import is an independently portable application, not a claim inferred from a legacy tar. */
export function assertImportableArtifact(manifest: ReleaseManifest, artifact: ReleaseArtifact): void {
  assertRequestOnlyLaunch(artifact);
  assertEsbuildRecovery(artifact);
  const launch = artifact.launch, source = artifact.packageSource, target = manifest.builtWith?.target;
  if (!object(source) || !object(target) || (!object(launch) && !sha256(artifact.closureSha256)))
    throw Error('Imported application needs a recorded package source, frozen entry or payload closure, and execution target: ' + artifact.app);
  if ((launch !== undefined && (!object(launch) || !['bootstrap', 'script'].includes(launch.mode) || !relative(launch.file) || !/\.[cm]?js$/.test(launch.file) || !sha256(launch.closureSha256))) ||
      (artifact.closureSha256 !== undefined && (!sha256(artifact.closureSha256) || (launch && artifact.closureSha256 !== launch.closureSha256))) ||
      (source.directory !== '.' && !relative(source.directory)) || !commit(source.manifestBlob) ||
      !object(source.migrations) || !validMigrationPrograms(source.migrationPrograms) ||
      Object.entries(source.migrations).some(([file, sha]) => !relative(file) || !sha256(sha)) ||
      !['platform', 'arch', 'node', 'abi'].every(key => typeof target[key as keyof typeof target] === 'string' && target[key as keyof typeof target]) ||
      !sha256(target.executableSha256) || (target.libc !== null && typeof target.libc !== 'string'))
    throw Error('Imported application has malformed source, launch or execution target: ' + artifact.app);
}

function context(
  manifest: ReleaseManifest, app: string, records: ReturnType<typeof evidence>, chain: ReleaseArtifactReference[] = [],
): ArtifactReleaseContext {
  const artifact = oneArtifact(manifest, app);
  assertRequestOnlyLaunch(artifact);
  assertEsbuildRecovery(artifact);
  if (!validMigrationPrograms(artifact.packageSource?.migrationPrograms)) throw Error('Invalid declared migration provenance for ' + app);
  if (!artifact.origin) return { manifest, artifact, chain };
  assertReleaseArtifactReference(artifact.origin);
  const source = records.get(manifest)?.get(artifact.origin.manifestSha256);
  if (!source || source.id !== artifact.origin.release) throw Error('Missing pinned producer manifest for ' + app);
  const original = oneArtifact(source, artifact.origin.app);
  if (!isDeepStrictEqual(payload(artifact), payload(original))) throw Error('Imported artifact metadata differs from its producer: ' + app);
  if (chain.length >= MAX_DEPTH) throw Error('Imported release chain exceeds eight levels');
  const result = context(source, original.app, records, [...chain, artifact.origin]);
  assertImportableArtifact(result.manifest, result.artifact);
  return result;
}

/** Shared by build, admission, receipts and diagnostics. No application JavaScript executes. */
export function artifactReleaseContext(manifest: ReleaseManifest, app: string): ArtifactReleaseContext {
  return context(manifest, app, evidence(manifest));
}

/** Every origin must resolve, including artifacts outside the currently selected stack. */
export function artifactReleaseContexts(manifest: ReleaseManifest): ReadonlyArray<ArtifactReleaseContext & { readonly app: string }> {
  const records = evidence(manifest);
  for (const source of records.keys()) {
    if (source === manifest) continue;
    for (const artifact of source.artifacts) context(source, artifact.app, records);
  }
  return manifest.artifacts.map(artifact => ({ app: artifact.app, ...context(manifest, artifact.app, records) }));
}

type ResolvedSource = ArtifactReleaseContext & { readonly app: string };
type InstalledSource = ResolvedSource & { readonly origin: ReleaseArtifactOrigin };

/** One receipt mapping for local installation and remote delivery. Imported bytes
 * always retain the original producer; only the launch alias belongs to the consumer. */
function installedOrigin(manifest: ReleaseManifest, manifestSha256: string, source: ResolvedSource, launch?: ReleaseLaunch): ReleaseArtifactOrigin {
  const origin: ReleaseArtifactOrigin = {
    releaseId: source.manifest.id,
    manifestSha256: source.chain.at(-1)?.manifestSha256 ?? manifestSha256,
    artifactSha256: source.artifact.sha256,
    artifactBytes: source.artifact.bytes,
    app: source.app,
    frameworkCommit: source.manifest.omni.commit,
    ...(launch && { runtimeOrigin: {
      projectCommit: source.manifest.project.commit,
      producerApp: source.artifact.app,
      consumer: { releaseId: manifest.id, manifestSha256, app: source.app },
      entry: { relativeFile: launch.file, mode: launch.mode },
    } }),
  };
  if (!validOrigin(origin)) throw Error('Invalid installed artifact origin for ' + source.app);
  return origin;
}

export function releaseArtifactOrigins(manifest: ReleaseManifest, manifestSha256: string): readonly InstalledSource[] {
  if (!sha256(manifestSha256)) throw Error('Invalid release manifest digest');
  return artifactReleaseContexts(manifest).map(source =>
    ({ ...source, origin: installedOrigin(manifest, manifestSha256, source, source.artifact.launch) }));
}

/** An absent request-only entry grants no alternate launch, even if a similarly named file exists. */
export function requestOnlyArtifactOrigins(manifest: ReleaseManifest, manifestSha256: string):
  ReadonlyArray<InstalledSource & { readonly artifact: ReleaseArtifact & { readonly requestOnlyLaunch: ReleaseLaunch } }> {
  if (!sha256(manifestSha256)) throw Error('Invalid release manifest digest');
  return artifactReleaseContexts(manifest).flatMap(source => {
    const { requestOnlyLaunch } = source.artifact;
    if (!requestOnlyLaunch) return [];
    return [{ ...source, artifact: { ...source.artifact, requestOnlyLaunch },
      origin: installedOrigin(manifest, manifestSha256, source, requestOnlyLaunch) }];
  });
}

export function validateReleaseOrigins(manifest: ReleaseManifest): void {
  artifactReleaseContexts(manifest);
}

export function validateProducerGates(gates: readonly string[]): void {
  if (!validProducerGates(gates))
    throw Error('requiredProducerGates must list 1–256 distinct gate names');
}

/** The validated origin chain determines which manifest produced the actual bytes. */
export function assertProducerGates(producer: ReleaseManifest, gates: readonly string[]): void {
  validateProducerGates(gates);
  const passed = new Set(producer.gates.filter(gate => gate.status === 'passed').map(gate => gate.name));
  for (const name of gates) if (!passed.has(name))
    throw Error(`Producer ${producer.id} lacks a passed gate '${name}'`);
}

/** Dependencies are independent releases: consumer gates never stand in for producer gates. */
export function importedReleaseRefusal(manifest: ReleaseManifest, apps: readonly string[], requireOnRemote = false,
  requiredProducerGates?: readonly string[]): string | null {
  if (requiredProducerGates !== undefined) {
    validateProducerGates(requiredProducerGates);
    if (!apps.length) return 'requiredProducerGates requires at least one imported application';
  }
  const records = evidence(manifest), checked = new Set<ReleaseManifest>();
  const visit = (source: ReleaseManifest, app: string): string | null => {
    const artifact = oneArtifact(source, app);
    if (!artifact.origin) {
      assertRequestOnlyLaunch(artifact);
      assertEsbuildRecovery(artifact);
      if (requiredProducerGates !== undefined) {
        if (source === manifest) return 'requiredProducerGates requires a verified producer for ' + app;
        assertProducerGates(source, requiredProducerGates);
      }
      return null;
    }
    context(source, app, records);
    const producer = records.get(source)!.get(artifact.origin.manifestSha256)!;
    if (!checked.has(producer)) {
      checked.add(producer);
      if (!producer.gates.length) return 'imported release ' + producer.id + ' recorded no gates';
      const failed = producer.gates.find(gate => gate.status !== 'passed');
      if (failed) return `imported release ${producer.id}: gate '${failed.name}' ${failed.status}`;
      if (requireOnRemote && (producer.project.onRemote !== true || producer.omni.onRemote !== true))
        return 'imported release ' + producer.id + ' has unconfirmed source publication; publish its commits and rebuild with a reachable origin';
    }
    return visit(producer, artifact.origin.app);
  };
  for (const app of apps) {
    if (!manifest.artifacts.some(artifact => artifact.app === app)) continue;
    const refusal = visit(manifest, app);
    if (refusal) return refusal;
  }
  return null;
}
