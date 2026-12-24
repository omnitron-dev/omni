import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, version } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { digest, encoded, parseStrict, recoveryHistory, type ReplayRequest } from '../../data/operations/recovery-observations.js';
import { exercise } from '../../data/operations/recovery-qualification.js';
import { stageInputs, verifyPrograms } from '../../data/operations/recovery-input-store.js';
import { prepareHandlerRecovery, reviewEsbuildInputs, reviewHandlerRecovery, reviewPostWriteRecovery,
  stageHandlerRecoveryInputs } from '../../src/recovery-review.js';
import { sealEsbuildRecovery } from '../../src/release/esbuild-recovery.js';
import { installedGraph, materializeGraph } from '../../src/release/installed-graph.js';
import { packedMigrationPrograms } from '../../src/release/migration-programs.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';
import { writePortableArchive } from '../../src/release/portable-archive.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { stableJson } from '../../src/shared/canonical-json.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'esbuild-review-')));
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const repo = path.join(tmp, 'repo'), workspace = path.join(repo, 'workspace'), directory = 'apps/server';
const pkg = path.join(workspace, directory), consumer = 'workspace/deploy', registeredRoot = path.join(repo, consumer);
const storeRoot = path.join(tmp, 'releases'), origin = 'https://example.invalid/sample.git';
const app = 'api', entry = 'src/bootstrap.ts', moduleEntry = 'src/app.module.ts', file = 'src/http/handler.ts';
const handler = (id: string) => 'export const handle = () => ' + JSON.stringify(id) + ';';
const programs = [{ mode: 'config' as const, source: 'src/registry.ts', release: 'dist/registry.js' }];
const profile = { bootstrap: entry, externals: ['@omnitron-dev/omnitron/migration', 'pg'] };
const processProfile = { ...profile, handler: { process: 'http', entry: moduleEntry },
  externals: ['@omnitron-dev/omnitron', ...profile.externals] };
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const sdk = ['@omnitron-dev/omnitron', '@omnitron-dev/titan'].map(name => ({ name, version: '0.4.33', integrity }));
const target = { platform: 'linux', arch: 'x64', node: 'v24.13.0', abi: '137', libc: '2.39', executableSha256: digest('runtime') };
const base = { builtBy: 'fixture', builtAt: new Date(0).toISOString(), gates: [{ name: 'build', status: 'passed' }],
  builtWith: { omnitron: '0.4.33', packages: [], target },
  omni: { commit: '1'.repeat(40), repo: 'sdk', registry: { packages: sdk } } };

function write(root: string, name: string, bytes: string | Uint8Array) {
  const dest = path.join(root, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
}
function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=qa@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(id: string) {
  git('add', '-A');
  git('commit', '-qm', id);
  return git('rev-parse', 'HEAD');
}

function init() {
  fs.mkdirSync(repo);
  git('init', '-q');
  git('remote', 'add', 'origin', origin);
  write(repo, '.gitignore', 'node_modules\ndist\n');
  write(workspace, 'tsconfig.json', '{"compilerOptions":{"target":"ES2023"}}');
  vi.stubEnv('TSX_TSCONFIG_PATH', path.join(workspace, 'tsconfig.json'));
  vi.stubEnv('NODE_PATH', '');
  const dependencies = { '@omnitron-dev/omnitron': '0.4.33', '@omnitron-dev/titan': '0.4.33', pg: '8.23.1' };
  const lock = { lockfileVersion: '9.0', importers: { '.': {}, [directory]: {
    dependencies: Object.fromEntries(Object.entries(dependencies).map(([name, pin]) => [name, { specifier: pin, version: pin }])),
    devDependencies: { esbuild: { version, specifier: version } },
  } }, packages: Object.fromEntries(Object.entries({ ...dependencies, esbuild: version })
    .map(([name, pin]) => [name + '@' + pin, { resolution: { integrity } }])) };
  for (const root of [workspace, registeredRoot]) write(root, 'pnpm-lock.yaml', JSON.stringify(lock));
  write(pkg, 'package.json', JSON.stringify({ name: 'server', version: '1.0.0', type: 'module', dependencies,
    devDependencies: { esbuild: version },
    omnitronEsbuildRecovery: { protocol: 1, ...profile } }));
  // These packages are resolved from the archived graph. Their code must never run.
  for (const [name, pin] of Object.entries(dependencies)) {
    const root = path.join(pkg, 'node_modules', name);
    const adapter = name === '@omnitron-dev/omnitron';
    write(root, 'package.json', JSON.stringify({ name, version: pin, type: 'module',
      exports: { '.': './dist/index.js', ...(adapter && { './migration': './dist/migration.js' }) },
      ...(adapter && { dependencies: { '@omnitron-dev/titan': dependencies['@omnitron-dev/titan'] } }) }));
    write(root, 'dist/index.js', 'throw Error("Executed package"); ' +
      (adapter ? 'export const defineSystem = c => c;' : 'export class Pool {}'));
    if (adapter) {
      write(root, 'dist/migration.js', 'throw Error("Executed SDK"); export const defineMigrationConfig = c => c;');
      write(root, 'dist/orchestrator/bootstrap-process.js', 'throw Error("Executed adapter");');
    }
  }
  write(pkg, entry, 'export { handle } from "./http/handler.ts";');
  write(pkg, 'src/migrations/001.ts', 'export const first = 1;');
  write(workspace, 'shared/schema.ts', 'import info from "./schema.json" with { type: "json" }; export const name = info.name;');
  write(workspace, 'shared/schema.json', '{"name":"records"}');
}

type Damage = 'omit' | 'driver' | 'output' | 'migration' | 'extra';
async function issue(id: string, addition: boolean, damage?: Damage, builder = base.builtWith.omnitron) {
  const payload = path.join(tmp, 'payload-' + id), dir = path.join(storeRoot, id);
  write(pkg, file, handler(id));
  if (addition) write(pkg, 'src/migrations/002.ts', 'export const second = 2;');
  write(pkg, 'src/registry.ts', [
    'import { defineMigrationConfig } from "@omnitron-dev/omnitron/migration";',
    'import { Pool } from "pg";',
    'import { name } from "../../../shared/schema.ts";',
    'import { first } from "./migrations/001.ts";',
    addition ? 'import { second } from "./migrations/002.ts";' : '',
    'export default defineMigrationConfig({ name, migrations: [' + (addition ? 'first, second' : 'first') +
      '], connect: () => new Pool({ connectionString: process.env.DATABASE_URL }) });',
  ].join('\n'));
  const sourceCommit = commit('build ' + id);
  // Real, independent multi-entry build. Neither a metafile nor a standalone handler is supplied.
  const entryPoints = [entry, programs[0]!.source];
  if (fs.existsSync(path.join(pkg, moduleEntry))) entryPoints.push(moduleEntry);
  else fs.rmSync(path.join(pkg, 'dist/app.module.js'), { force: true });
  const built = await build({ absWorkingDir: pkg, entryPoints, bundle: true, packages: 'external',
    platform: 'node', format: 'esm', target: 'node24', outbase: 'src', outdir: 'dist', write: false });
  for (const output of built.outputFiles) write(pkg, path.relative(pkg, output.path), output.contents);
  const installed = await installedGraph(pkg, new Map(), [repo]);
  await materializeGraph(installed, installed.map((_, i) => i ? path.join(payload, 'node_modules/.omnitron', String(i)) : payload),
    { application: true });
  expect(fs.existsSync(path.join(payload, 'dist/http/handler.js'))).toBe(false);
  // These variants are internally consistent, including the inner seal.
  if (damage === 'driver') write(payload, 'node_modules/pg/dist/index.js', 'export class Pool {}');
  if (damage === 'extra') write(payload, 'dist/unrelated.js', 'export default true;');
  const receipt = damage === 'omit' ? undefined : await sealEsbuildRecovery({ workspace, directory, commit: sourceCommit, payload, programs });
  if (damage !== 'omit') expect(receipt).toBeDefined();
  // Keep every surrounding digest and release pin consistent, even on corrupted payloads.
  if (damage === 'output') write(payload, 'dist/bootstrap.js', 'export const handle = () => "unreviewed";');
  if (damage === 'migration') write(payload, 'dist/registry.js', 'export default { migrations: [] };');
  const packed = await packedMigrationPrograms(payload, programs, pkg);
  expect(packed[0]!.graph).toBeNull();
  const actual = await releaseMigrationSources(workspace, sourceCommit, [directory], packed.map(p => ({ ...p, directory })));
  const closure = JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '', payloadSha256: await releaseTreeDigest(payload, true) });
  write(payload, '.omnitron-closure.json', closure);
  const archive = path.join(dir, 'artifacts/api-1.0.0.tar.gz');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  await writePortableArchive(payload, archive);
  const bytes = fs.readFileSync(archive);
  const artifact = { app: 'server', version: '1.0.0', packageSource: actual.packages.get(directory)!,
    ...(receipt && { esbuildRecoverySha256: receipt.sha256 }),
    launch: { mode: 'bootstrap', file: 'dist/bootstrap.js', closureSha256: digest(closure) },
    sha256: digest(bytes), bytes: bytes.length };
  const builtWith = { ...base.builtWith, omnitron: builder };
  const producer = { ...base, builtWith, id: 'product-' + id, project: { repo: origin, directory: 'workspace', commit: sourceCommit },
    migrations: actual.migrations, artifacts: [artifact] };
  const manifestJson = JSON.stringify(producer), sha256 = digest(manifestJson);
  const pin = { release: producer.id, manifestSha256: sha256 };
  write(registeredRoot, 'selected-release.json', JSON.stringify({ producer: pin, sourceCommit, frameworkCommit: base.omni.commit,
    target: { platform: target.platform, arch: target.arch }, nativeRevision: 'unchanged' }));
  const revision = commit('select ' + id);
  const raw = JSON.stringify({ ...base, builtWith, id, project: { repo: origin, commit: revision, directory: consumer }, migrations: {},
    imports: [{ sha256, manifestJson }], artifacts: [{ ...artifact, app, origin: { ...pin, app: artifact.app } }] });
  write(dir, 'manifest.json', raw);
  const checkout = path.join(tmp, id);
  git('worktree', 'add', '--detach', checkout, revision);
  return { id, sourceCommit, receipt, input: { release: id, storeRoot, sourceRoot: path.join(checkout, consumer), manifestSha256: digest(raw) } };
}

type Issued = Awaited<ReturnType<typeof issue>>;
async function triple(prefix: string, builder?: string) {
  const incumbent = await issue(prefix + 'before', false, undefined, builder);
  const candidate = await issue(prefix + 'next', true, undefined, builder);
  write(repo, '.omnitron/recovery-qualification.json', JSON.stringify({ protocol: 3, image: 'sha256:' + digest('image'),
    recordSets: ['items'], replayRecordSet: 'items' }));
  write(repo, '.xec/rehearse-post-write.ts', 'throw Error("Executed probe")');
  const probeCommit = commit('independent probe');
  git('switch', '--detach', '-q', candidate.sourceCommit);
  const recovery = await issue(prefix + 'back', true, undefined, builder);
  return { incumbent, candidate, probeCommit, recovery };
}
let original: Awaited<ReturnType<typeof triple>>;
beforeAll(async () => {
  init();
  original = await triple('');
}, 90_000);

function request({ incumbent, candidate, probeCommit, recovery: back } = original, override: Record<string, unknown> = {}) {
  const { toolchainSha256, dependenciesSha256 } = candidate.receipt!;
  const approval = encoded({ protocol: 2, project: 'sample', stack: 'test', nodeId: 'recipient', probeCommit,
    incumbent: incumbent.input.manifestSha256, candidate: candidate.input.manifestSha256, recovery: back.input.manifestSha256,
    changes: [{ app, file, candidateSha256: digest(handler(candidate.id)), recoverySha256: digest(handler(back.id)) }],
    ...(override['protocol'] !== 1 && { esbuild: { app, toolchainSha256, dependenciesSha256 } }), ...override });
  return { registeredRoot, apps: [app], incumbent: incumbent.input, candidate: candidate.input, recovery: back.input,
    approval, approvalSha256: digest(approval) };
}

function sourceRequest({ candidate, recovery } = original) {
  return { ...profile, repository: repo, workspace: 'workspace', directory, migrations: programs.map(p => p.source),
    commit: candidate.sourceCommit, comparisonCommit: recovery.sourceCommit, changes: [file] };
}

it('proves the actual nested handler contribution and reads shared JSON only from committed blobs', async () => {
  const input = sourceRequest();
  const clean = await reviewEsbuildInputs(input);
  expect(clean).toMatchObject({ deploymentAuthorized: false, archivesVerified: false,
    candidate: { entries: [{ entry }, { inputs: expect.arrayContaining(['shared/schema.ts', 'shared/schema.json']) }] },
    contributions: [{ file }] });
  const location = 'shared/schema.json', saved = fs.readFileSync(path.join(workspace, location));
  try {
    write(workspace, location, '{broken');
    await expect(reviewEsbuildInputs(input)).resolves.toEqual(clean);
  } finally {
    write(workspace, location, saved);
  }
  git('switch', '--detach', '-q', input.commit);
  write(pkg, file, handler(original.candidate.id) + '\n// Only the comment changed.');
  const comparisonCommit = commit('comment-only change');
  await expect(reviewEsbuildInputs({ ...input, comparisonCommit })).rejects.toThrow('unchanged handler output');
}, 90_000);

it('reconstructs both complete bundles for two approved changes and protects the bootstrap source', async () => {
  git('switch', '--detach', '-q', original.candidate.sourceCommit);
  const other = 'src/http/response.ts';
  const bootstrap = (route: string) => 'export { handle } from "./http/handler.ts"; export { status } from "./http/response.ts";' +
    'export const route = ' + JSON.stringify(route) + ';';
  write(pkg, entry, bootstrap('./first.js'));
  write(pkg, other, 'export const status = 201;');
  const commitA = commit('two handlers');
  write(pkg, other, 'export const status = 204;');
  write(pkg, file, handler('replacement'));
  const commitB = commit('two changed handlers');
  const input = { ...sourceRequest(), commit: commitA, comparisonCommit: commitB, changes: [file, other] };
  const result = await reviewEsbuildInputs(input);
  const swaps = result.contributions!;
  expect(swaps.map(s => s.file)).toEqual([file, other]);
  expect(swaps[0]!.candidateWithRecovery).toBe(swaps[1]!.recoveryWithCandidate);
  expect(swaps[1]!.candidateWithRecovery).toBe(swaps[0]!.recoveryWithCandidate);
  await expect(reviewEsbuildInputs({ ...input, changes: [file] })).rejects.toThrow('Unreviewed handler input');
  // Same exports, edges and emitted participants. Only the routing literal changes.
  write(pkg, entry, bootstrap('./other.js'));
  const comparisonCommit = commit('bootstrap routing change');
  await expect(reviewEsbuildInputs({ ...input, commit: commitB, comparisonCommit, changes: [entry] }))
    .rejects.toThrow('Invalid handler input');
}, 90_000);

it('cannot approve a changed handler shared with a migrator, even when both outputs really changed', async () => {
  git('switch', '--detach', '-q', original.candidate.sourceCommit);
  const registry = programs[0]!.source;
  fs.appendFileSync(path.join(pkg, registry), '\nexport { handle } from "./http/handler.ts";');
  const commitA = commit('shared handler');
  write(pkg, file, handler('revised'));
  const commitB = commit('changed shared handler');
  const input = { ...profile, repository: repo, workspace: 'workspace', directory, migrations: [registry] };
  const examine = async (revision: string) => {
    const result = await reviewEsbuildInputs({ ...input, commit: revision });
    return result.candidate.entries.map(item => {
      expect(item.affectedInputs).toContain(directory + '/' + file);
      return item.sha256;
    });
  };
  const before = await examine(commitA), after = await examine(commitB);
  expect(before).toHaveLength(2);
  expect(before[0]).not.toBe(after[0]);
  expect(before[1]).not.toBe(after[1]);
  await expect(reviewEsbuildInputs({ ...input, commit: commitA, comparisonCommit: commitB, changes: [file] }))
    .rejects.toThrow(/Unexpected esbuild graph|not isolated/);
}, 90_000);

// Drive the real worker in memory. The test transport owns independent
// full and partial record sets and never starts Docker or executes a probe.
async function rehearse({ expected, verifier }: Awaited<ReturnType<typeof prepareHandlerRecovery>>, qaHome: string) {
  const signal = new AbortController().signal;
  const staged = path.join(qaHome, '.omnitron/recovery-inputs');
  const role = async (item: typeof expected.candidate) => {
    const manifest = parseStrict(fs.readFileSync(path.join(staged, item.manifestSha256))) as { artifacts: unknown[] };
    await verifyPrograms(path.join(staged, item.artifacts[app]!), manifest.artifacts[0], target, signal);
    return { root: path.join(storeRoot, item.id), manifest, history: recoveryHistory(manifest) };
  };
  // Linux also exercises the descriptor-pinned consumer of the newly staged bytes.
  const { roles, probe } = process.platform === 'linux'
    ? await stageInputs(qaHome, fs.mkdtempSync(path.join(tmp, 'scratch-')), expected, signal)
    : { roles: { incumbent: await role(expected.incumbent), candidate: await role(expected.candidate),
      recovery: await role(expected.recovery) }, probe: path.join(staged, expected.probe.sha256) };
  expect(digest(fs.readFileSync(probe))).toBe(expected.probe.sha256);
  // The simulated database answers from the original issued inventory,
  // independently of the copies handed to the verifier.
  const historyOf = (side: Issued) =>
    recoveryHistory(parseStrict(fs.readFileSync(path.join(storeRoot, side.id, 'manifest.json'))));
  const before = historyOf(original.incumbent), after = historyOf(original.candidate);
  const records = new Map<string, string>();
  type Request = { phase: string; challenge: string; addedMigrations: string[]; replay?: ReplayRequest };
  async function transport(args: string[], { request }: { request?: Request } = {}) {
    if (args[0] === 'image') return encoded({ Id: args.at(-1), Os: 'linux', Architecture: 'amd64' });
    if (args.includes('/runtime.mjs')) return encoded(target);
    if (!request) return '';
    const { phase, challenge, replay, addedMigrations } = request;
    const partial = phase === 'candidate-partial';
    if (phase === 'baseline') {
      records.clear();
      records.set('seed', digest('existing'));
    }
    if (partial) records.set('partial', digest('interrupted'));
    if (replay && phase.endsWith('-write')) records.set(replay.key, digest(phase));
    const history = Object.entries(phase === 'baseline' || partial ? before : after).map(([name, sha256]) => ({ name, sha256 }));
    return encoded({ phase, challenge, history, records: { items: Object.fromEntries(records) }, verification: {
      exitCode: 0, checkedMigrations: history.length, historySha256: digest(encoded(history)),
      ...(partial && { interruptedMigration: { name: addedMigrations[0], exitCode: 75 } }),
      ...(replay && { replay: { ...replay, recordId: replay.key, requestSha256: digest(replay.key) } }),
    } });
  }
  let observations: unknown[] = [];
  const worker = await exercise(expected, roles, probe, transport, signal,
    async (bytes: Buffer) => { observations = parseStrict(bytes) as unknown[]; });
  expect(observations).toHaveLength(10);
  const receipt = { ...worker, protocol: 2, verifier, inputs: digest(stableJson(expected)) };
  return (count: number) => {
    const transcript = encoded({ protocol: 1, receipt, observations: observations.slice(0, count) });
    return { transcript, transcriptSha256: digest(transcript), receiptSha256: digest(encoded(receipt)), challenge: receipt.challenge };
  };
}

it('reviews all ten phases and two replays without authorizing deployment of the sealed bundles', async () => {
  const input = request();
  const plan = await prepareHandlerRecovery(input);
  expect(plan.deploymentAuthorized).toBe(false);
  expect(plan.expected.addedMigrations).toEqual(['workspace/apps/server/src/migrations/002.ts']);
  expect(plan.expected.probe.replayRecordSet).toBe('items');
  await expect(reviewPostWriteRecovery(input)).rejects.toMatchObject({ reason: 'producer-source-changed' });
  const qaHome = fs.mkdtempSync(path.join(tmp, 'qa-'));
  const bytes = Buffer.from(JSON.stringify(plan));
  const stage = await stageHandlerRecoveryInputs(input, { plan: bytes, planSha256: digest(bytes), qaHome });
  expect(stage).toMatchObject({ files: 7, deploymentAuthorized: false, verifier: plan.verifier, planSha256: digest(bytes) });
  const proof = await rehearse(plan, qaHome);
  await expect(reviewHandlerRecovery(input, proof(10))).resolves.toMatchObject({ phases: 10, replayPairs: 2, deploymentAuthorized: false });
  await expect(reviewHandlerRecovery(input, proof(9))).rejects.toThrow('(transcript)');
}, 90_000);

it('binds a separate process module to the unchanged defineSystem bootstrap', async () => {
  git('switch', '--detach', '-q', original.incumbent.sourceCommit);
  const metadata = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  metadata.omnitronEsbuildRecovery = { protocol: 1, ...processProfile };
  write(pkg, 'package.json', JSON.stringify(metadata));
  write(pkg, moduleEntry, 'export { handle } from "./http/handler.ts";');
  write(pkg, entry, 'import { defineSystem } from "@omnitron-dev/omnitron";' +
    'export default defineSystem({ processes: [{ name: "http", module: "./app.module.js" }] });');
  const wrapped = await triple('module-');
  const output = (release: Issued, name: string) => fs.readFileSync(path.join(tmp, 'payload-' + release.id, 'dist', name));
  expect(output(wrapped.candidate, 'bootstrap.js')).toEqual(output(wrapped.recovery, 'bootstrap.js'));
  expect(output(wrapped.candidate, 'app.module.js')).not.toEqual(output(wrapped.recovery, 'app.module.js'));
  await expect(prepareHandlerRecovery(request(wrapped))).resolves.toMatchObject({ deploymentAuthorized: false });
  git('switch', '--detach', '-q', wrapped.recovery.sourceCommit);
  write(pkg, entry, 'import { defineSystem } from "@omnitron-dev/omnitron";' +
    'const unused = { name: "http", module: "./app.module.js" };' +
    'export default defineSystem({ processes: [{ name: "http", module: "./different.js" }] });');
  const comparisonCommit = commit('detached module');
  await expect(reviewEsbuildInputs({ ...sourceRequest(wrapped), ...processProfile, comparisonCommit }))
    .rejects.toThrow('Unexpected process module');
}, 90_000);

it.each([['dependencies', 'pg'], ['devDependencies', 'esbuild']] as const)(
  'rejects a divergent %s lock for %s even without a comparison', async (section, dependency) => {
    const commitAt = original.candidate.sourceCommit;
    git('switch', '--detach', '-q', commitAt);
    const name = 'pnpm-lock.yaml';
    const lock = JSON.parse(fs.readFileSync(path.join(workspace, name), 'utf8'));
    lock.importers[directory][section][dependency].version = '0.1.0';
    lock.packages[dependency + '@0.1.0'] = { resolution: { integrity } };
    write(workspace, name, JSON.stringify(lock));
    const changed = commit('inconsistent lock for ' + dependency);
    await expect(reviewEsbuildInputs({ ...profile, repository: repo, workspace: 'workspace', directory,
      migrations: programs.map(p => p.source), commit: changed })).rejects.toThrow(/lock/i);
  }, 90_000);

it('rejects a different toolchain or driver pin and will not turn a missing proof into a legacy approval', async () => {
  const { toolchainSha256, dependenciesSha256 } = original.candidate.receipt!;
  for (const key of ['toolchainSha256', 'dependenciesSha256']) {
    await expect(prepareHandlerRecovery(request(original,
      { esbuild: { app, toolchainSha256, dependenciesSha256, [key]: digest('other') } }))).rejects.toThrow('esbuild-recovery');
  }
  await expect(prepareHandlerRecovery(request(original, { protocol: 1 }))).rejects.toThrow('migration-graph-unavailable');
}, 90_000);

it('refuses a compiler path override', async () => {
  const previous = process.env['ESBUILD_BINARY_PATH'];
  try {
    vi.stubEnv('ESBUILD_BINARY_PATH', path.join(tmp, 'untrusted'));
    await expect(prepareHandlerRecovery(request())).rejects.toThrow('esbuild-recovery');
  } finally {
    vi.stubEnv('ESBUILD_BINARY_PATH', previous);
  }
}, 90_000);

it('refuses retrospectively stamped releases even when all three declare the same historical builder', async () => {
  git('switch', '--detach', '-q', original.incumbent.sourceCommit);
  const historical = await triple('historical-', '0.4.30 from omni@' + base.omni.commit);
  await expect(prepareHandlerRecovery(request(historical))).rejects.toThrow('esbuild-recovery');
}, 90_000);

it.each(['omit', 'driver', 'output', 'migration', 'extra'] as const)('refuses a re-sealed %s variant despite fresh outer pins', async damage => {
  git('switch', '--detach', '-q', original.candidate.sourceCommit);
  const recovery = await issue(damage, true, damage);
  await expect(prepareHandlerRecovery(request({ ...original, recovery }))).rejects.toThrow('esbuild-recovery');
}, 90_000);
