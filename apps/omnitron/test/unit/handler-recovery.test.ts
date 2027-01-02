import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { digest, encoded, parseStrict, recoveryHistory, type ReplayRequest } from '../../data/operations/recovery-observations.js';
import { exercise } from '../../data/operations/recovery-qualification.js';
import { prepareHandlerRecovery, reviewHandlerRecovery, reviewPostWriteRecovery, reviewRegistryCliRelease, stageHandlerRecoveryInputs,
  type HandlerApproval } from '../../src/recovery-review.js';
import { registryCliLock } from '../../src/project/recovery-registry-cli.js';
import { packedMigrationPrograms } from '../../src/release/migration-programs.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';
import { writePortableArchive } from '../../src/release/portable-archive.js';
import { frameworkDependencyDigest, releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { stableJson } from '../../src/shared/canonical-json.js';

const temp = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return realpathSync(mkdtempSync(join(tmpdir(), 'handler-review-')));
});
vi.mock('../../src/config/defaults.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/config/defaults.js')>(), OMNITRON_HOME: temp,
}));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
const repo = path.join(temp, 'repo'), workspace = path.join(repo, 'workspace');
const consumer = 'workspace/deploy', registeredRoot = path.join(repo, consumer);
const pkg = path.join(workspace, 'apps/server'), storeRoot = path.join(temp, 'releases');
const origin = 'https://example.invalid/sample.git', app = 'api';
const target = { platform: 'linux', arch: 'x64', node: 'v24.13.0', abi: '137', libc: '2.39', executableSha256: digest('runtime') };
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=qa@example.invalid',
  '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(root: string, file: string, data: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), data);
}
function commit(id: string) {
  git('add', '-A');
  git('commit', '-qm', id);
  return git('rev-parse', 'HEAD');
}
const sdk = { name: '@omnitron-dev/omnitron', version: '0.4.32', integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') };
const base = { builtBy: 'fixture', builtAt: new Date(0).toISOString(), gates: [{ name: 'build', status: 'passed' as const }],
  builtWith: { omnitron: sdk.version, packages: [], target },
  omni: { commit: '1'.repeat(40), repo: 'sdk', registry: { packages: [sdk] } } };
const handler = (id: string) => 'export default ' + JSON.stringify(id);
const file = 'src/http/handler.js';
const first = 'workspace/apps/server/src/migrations/001.js';
const stampPath = 'dist/native/asset.json';
const stampBytes = (sourceCommit: string) => JSON.stringify({ sourceCommit, modelRevision: 'fixed' });
async function issue(id: string, addition: boolean, withGraph = true, staleOutput = false, direct?: typeof base.omni) {
  const payload = path.join(temp, 'payload-' + id), dir = path.join(storeRoot, id);
  const registry = 'export * from "./migrations/001.js";' + (addition ? '\nexport * from "./migrations/002.js";' : '');
  for (const [root, folder] of [[pkg, 'src'], [payload, 'dist']] as const) {
    write(root, folder + '/main.js', 'import "./http/handler.js";');
    write(root, folder + '/http/handler.js', handler(staleOutput && root === payload ? 'next' : id));
    write(root, folder + '/registry.js', registry);
    write(root, folder + '/migrations/001.js', 'export const one = 1');
    if (addition) write(root, folder + '/migrations/002.js', 'export const two = 2');
  }
  const sourceCommit = commit('build ' + id);
  const programs = await packedMigrationPrograms(payload, [{ mode: 'config', source: 'src/registry.js', release: 'dist/registry.js' }],
    withGraph ? pkg : undefined);
  const actual = await releaseMigrationSources(workspace, sourceCommit, ['apps/server', 'apps/core'],
    programs.map(p => ({ ...p, directory: 'apps/server' })));
  const closure = JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '', payloadSha256: await releaseTreeDigest(payload, true, false) });
  write(payload, '.omnitron-closure.json', closure);
  const archive = path.join(dir, 'artifacts/api-1.0.0.tar.gz');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  await writePortableArchive(payload, archive);
  const bytes = fs.readFileSync(archive);
  const artifact = { app: 'server', version: '1.0.0', packageSource: actual.packages.get('apps/server')!,
    launch: { mode: 'script' as const, file: 'dist/main.js', closureSha256: digest(closure) },
    sha256: digest(bytes), bytes: bytes.length };
  const native = path.join(temp, 'native-' + id);
  write(native, stampPath, stampBytes(sourceCommit));
  write(native, 'dist/start.js', 'export default "unchanged"');
  write(native, 'dist/native/service', 'ELF');
  const seal = JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '', payloadSha256: await releaseTreeDigest(native, true) });
  write(native, '.omnitron-closure.json', seal);
  const coreFile = path.join(dir, 'artifacts/core-1.0.0.tar.gz');
  await writePortableArchive(native, coreFile);
  const coreBytes = fs.readFileSync(coreFile);
  const core = { app: 'core', version: '1.0.0', packageSource: actual.packages.get('apps/core')!,
    launch: { mode: 'script' as const, file: 'dist/start.js', closureSha256: digest(seal) },
    sha256: digest(coreBytes), bytes: coreBytes.length };
  const producer = { ...base, id: 'product-' + id, project: { repo: origin, directory: 'workspace', commit: sourceCommit },
    migrations: actual.migrations, artifacts: [artifact, core] };
  const manifestJson = JSON.stringify(producer), sha256 = digest(manifestJson);
  const pin = { release: producer.id, manifestSha256: sha256 };
  if (!direct) write(registeredRoot, 'selected-release.json', JSON.stringify({ producer: pin, sourceCommit, frameworkCommit: base.omni.commit,
    target: { platform: 'linux', arch: 'x64' }, nativeRevision: 'unchanged' }));
  const revision = direct ? sourceCommit : commit('select ' + id);
  const manifest = direct ? { ...producer, id, omni: direct, artifacts: [{ ...artifact, app }, core] } :
    { ...base, id, project: { repo: origin, commit: revision, directory: consumer }, migrations: {},
    imports: [{ sha256, manifestJson }], artifacts: [{ ...artifact, app, origin: { ...pin, app: artifact.app } },
      { ...core, origin: { ...pin, app: core.app } }] };
  const raw = JSON.stringify(manifest);
  write(dir, 'manifest.json', raw);
  const checkout = path.join(temp, id);
  git('worktree', 'add', '--detach', checkout, revision);
  return { manifest, sourceCommit, input: { release: id, storeRoot, sourceRoot: path.join(checkout, manifest.project.directory), manifestSha256: digest(raw) } };
}

const lock = (pkg: typeof sdk) => JSON.stringify({
  lockfileVersion: '9.0', importers: { '.': {} }, packages: { [pkg.name + '@' + pkg.version]: { resolution: { integrity: pkg.integrity } } },
});
fs.mkdirSync(repo);
git('init', '-q');
git('remote', 'add', 'origin', origin);
for (const dir of [workspace, registeredRoot]) write(dir, 'pnpm-lock.yaml', lock(sdk));
write(pkg, 'package.json', '{"name":"server","type":"module"}');
write(workspace, 'apps/core/package.json', '{"name":"core","type":"module"}');
function commitProbe() {
  write(repo, '.omnitron/recovery-qualification.json', JSON.stringify({ protocol: 3, image: 'sha256:' + digest('image'),
    recordSets: ['items'], replayRecordSet: 'items' }));
  write(repo, '.xec/rehearse-post-write.ts', 'throw Error("Do not execute probe in a source review")');
  return commit('independent probe');
}
const a = await issue('before', false), b = await issue('next', true);
const probeCommit = commitProbe();
git('switch', '-qc', 'recovery', b.sourceCommit);
const c = await issue('back', true);
const change = { app, file, candidateSha256: digest(handler('next')), recoverySha256: digest(handler('back')) };
const stamps = (commit: string) => [{ app: 'core', file: stampPath, candidateSha256: digest(stampBytes(b.sourceCommit)),
  recoverySha256: digest(stampBytes(commit)) }];
const approval: HandlerApproval & { protocol: 1 } = { protocol: 1, project: 'sample', stack: 'test', nodeId: 'recipient', probeCommit,
  incumbent: a.input.manifestSha256, candidate: b.input.manifestSha256, recovery: c.input.manifestSha256, changes: [change],
  sourceStamps: stamps(c.sourceCommit) };
function request(document = approval) {
  const bytes = encoded(document);
  return { registeredRoot, apps: [app, 'core'], incumbent: a.input, candidate: b.input, recovery: c.input,
    approval: bytes, approvalSha256: digest(bytes) };
}

// Use the installed exercise and replace only the actual container boundary.
type Request = { phase: string; challenge: string; addedMigrations: string[]; replay?: ReplayRequest };
async function transport(args: string[], { request: input }: { request?: Request } = {}) {
  if (args[0] === 'image') return encoded({ Id: args.at(-1), Os: 'linux', Architecture: 'amd64' });
  if (args.includes('/runtime.mjs')) return encoded(target);
  if (!input) return '';
  const { phase, challenge, replay, addedMigrations } = input;
  const partial = phase === 'candidate-partial';
  const history = [first, ...(phase === 'baseline' || partial ? [] : addedMigrations)].map(name => ({ name, sha256: digest(name) }));
  const count = phase === 'baseline' ? 1 : ['recovery-write', 'recovery-replay', 'recovery-restart'].includes(phase) ? 3 : 2;
  const items = Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), digest('item' + i)]));
  return encoded({ phase, challenge, history, records: { items }, verification: {
    exitCode: 0, checkedMigrations: history.length, historySha256: digest(encoded(history)),
    ...(partial && { interruptedMigration: { name: addedMigrations[0], exitCode: 75 } }),
    ...(replay && { replay: { ...replay, recordId: String(count - 1), requestSha256: digest(replay.key) } }),
  } });
}

it('allows only a scoped rehearsal, reopens issued inputs and requires a separately pinned native receipt', async () => {
  await expect(reviewPostWriteRecovery(request())).rejects.toMatchObject({ reason: 'producer-source-changed' });
  const { expected, input, verifier, deploymentAuthorized } = await prepareHandlerRecovery(request());
  expect(deploymentAuthorized).toBe(false);
  expect(Buffer.from(input, 'base64url').toString()).toEqual(stableJson(expected));
  const roles = Object.fromEntries([a, b, c].map(({ manifest }, i) => [['incumbent', 'candidate', 'recovery'][i]!,
    { root: '/' + manifest.id, history: recoveryHistory(manifest), manifest }]));
  let observations: unknown;
  const worker = await exercise(expected, roles, '/probe.ts', transport, new AbortController().signal,
    async (raw: Buffer) => { observations = parseStrict(raw); });
  const receipt = { ...worker, protocol: 2, verifier, inputs: digest(stableJson(expected)) };
  const transcript = encoded({ protocol: 1, receipt, observations });
  const proof = { transcript, transcriptSha256: digest(transcript), receiptSha256: digest(encoded(receipt)), challenge: receipt.challenge };
  await expect(reviewHandlerRecovery(request(), proof)).resolves.toMatchObject({ phases: 10, replayPairs: 2, deploymentAuthorized: false });
  await expect(reviewHandlerRecovery(request(), { ...proof, receiptSha256: digest('other') })).rejects.toThrow('(receipt)');
  await expect(reviewPostWriteRecovery(request())).rejects.toMatchObject({ reason: 'producer-source-changed' });
}, 90_000);

it('stages a reviewed plan from independent stores with the exact committed probe, static files and archives', async () => {
  const separate = ({ input }: typeof a) => {
    const dir = path.join(temp, 'issuer-' + input.release);
    fs.cpSync(path.join(storeRoot, input.release), path.join(dir, input.release), { recursive: true });
    return { ...input, storeRoot: dir };
  };
  const incumbent = separate(a), candidate = separate(b), recovery = separate(c);
  const old = path.join(incumbent.storeRoot, incumbent.release);
  const raw = JSON.stringify({ ...a.manifest, statics: { stack: 'test', dir: 'public', files: 1, bytes: 5 } });
  write(old, 'manifest.json', raw);
  write(old, 'statics/index.html', 'hello');
  incumbent.manifestSha256 = digest(raw);
  const input = { ...request({ ...approval, incumbent: incumbent.manifestSha256 }), incumbent, candidate, recovery };
  const plan = await prepareHandlerRecovery(input);
  const qaHome = fs.mkdtempSync(path.join(temp, 'qa-'));
  const evidence = { qaHome, plan: encoded(plan), planSha256: digest(encoded(plan)) };
  const stage = () => stageHandlerRecoveryInputs(input, evidence);
  // Size and file count still match the incumbent manifest. Rebuild the
  // content index before allowing even the first write into a fresh home.
  write(old, 'statics/index.html', 'other');
  await expect(stage()).rejects.toThrow('differs from local evidence');
  expect(fs.readdirSync(qaHome)).toEqual([]);
  write(old, 'statics/index.html', 'hello');
  const result = await stage();
  expect(result).toMatchObject({ kind: 'handler-rehearsal-staged', deploymentAuthorized: false,
    approvalSha256: input.approvalSha256, verifier: plan.verifier, planSha256: evidence.planSha256 });
  expect(JSON.stringify(result)).not.toContain(temp);
  const root = path.join(qaHome, '.omnitron/recovery-inputs');
  const transcripts = path.join(qaHome, '.omnitron/recovery-transcripts');
  expect(fs.statSync(transcripts).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(transcripts)).toEqual([]);
  const objects = [plan.expected.probe.sha256, plan.expected.incumbent.staticsIndexSha256!, digest('hello')];
  for (const { manifestSha256, artifacts } of [plan.expected.incumbent, plan.expected.candidate, plan.expected.recovery])
    objects.push(manifestSha256, ...Object.values(artifacts));
  expect(fs.readdirSync(root).sort()).toEqual([...new Set(objects)].sort());
  let bytes = 0;
  for (const name of fs.readdirSync(root)) {
    const filename = path.join(root, name);
    const info = fs.lstatSync(filename);
    expect(info.isFile() && (info.mode & 0o777) === 0o400).toBe(true);
    expect(digest(fs.readFileSync(filename))).toBe(name);
    bytes += info.size;
  }
  expect(result).toMatchObject({ files: new Set(objects).size, bytes });
  const probe = path.join(root, plan.expected.probe.sha256);
  expect(fs.readFileSync(probe, 'utf8')).toBe(git('show', probeCommit + ':.xec/rehearse-post-write.ts'));
  const inode = fs.statSync(probe).ino;
  expect(await stage()).toEqual(result);
  expect(fs.statSync(probe).ino).toBe(inode);
  fs.chmodSync(probe, 0o600);
  fs.writeFileSync(probe, Buffer.alloc(fs.statSync(probe).size));
  fs.chmodSync(probe, 0o400);
  await expect(stage()).rejects.toThrow('private QA home');
  expect(fs.statSync(probe).ino).toBe(inode);
  expect(digest(fs.readFileSync(probe))).not.toBe(plan.expected.probe.sha256);
}, 120_000);

it('refuses plan substitution, changed sources and redirected QA storage before staging', async () => {
  const input = request(), plan = await prepareHandlerRecovery(input);
  const qaHome = fs.mkdtempSync(path.join(temp, 'private-'));
  const stage = (body: Uint8Array, pin = digest(body)) =>
    stageHandlerRecoveryInputs(input, { plan: body, planSha256: pin, qaHome });
  const bytes = encoded(plan);
  await expect(stage(bytes, digest('wrong'))).rejects.toThrow('plan digest');
  await expect(stage(Buffer.from('{"input":"a","input":"b"}'))).rejects.toThrow('Duplicate JSON key');
  await expect(stage(Buffer.alloc(512 * 1024 + 1))).rejects.toThrow('plan size');
  for (const delta of [{ deploymentAuthorized: true }, { verifier: digest('foreign') },
    { input: plan.input + 'x' }, { approvalSha256: digest('other') }, { steps: [] }])
    await expect(stage(encoded({ ...plan, ...delta }))).rejects.toThrow('differs from local evidence');
  const evidence = { plan: bytes, planSha256: digest(bytes), qaHome };
  await expect(stageHandlerRecoveryInputs({ ...input, approvalSha256: digest('other') }, evidence))
    .rejects.toThrow('handler-approval');
  const archive = path.join(storeRoot, input.recovery.release, 'artifacts/api-1.0.0.tar.gz');
  const saved = fs.readFileSync(archive);
  fs.writeFileSync(archive, Buffer.alloc(saved.length));
  try { await expect(stage(bytes)).rejects.toThrow('release-stores'); }
  finally { fs.writeFileSync(archive, saved); }
  const changed = path.join(input.candidate.sourceRoot, 'untracked');
  fs.writeFileSync(changed, 'different');
  try { await expect(stage(bytes)).rejects.toThrow('release-stores'); }
  finally { fs.unlinkSync(changed); }
  expect(fs.readdirSync(qaHome)).toEqual([]);
  const elsewhere = fs.mkdtempSync(path.join(temp, 'elsewhere-'));
  fs.symlinkSync(elsewhere, path.join(qaHome, '.omnitron'));
  await expect(stage(bytes)).rejects.toThrow('private QA home');
  expect(fs.readdirSync(elsewhere)).toEqual([]);
}, 150_000);

it('rejects a different scope, unreviewed edits, absent graphs and mismatched source digests', async () => {
  await expect(prepareHandlerRecovery(request({ ...approval, sourceStamps: [] }))).rejects.toThrow('handler-changes');
  await expect(prepareHandlerRecovery(request({ ...approval, sourceStamps: stamps(a.sourceCommit) }))).rejects.toThrow('handler-archives');
  await expect(prepareHandlerRecovery({ ...request(), approvalSha256: digest('other') })).rejects.toThrow('handler-approval');
  await expect(prepareHandlerRecovery(request({ ...approval, changes: [] }))).rejects.toThrow('handler-changes');
  await expect(prepareHandlerRecovery(request({ ...approval, changes: [{ ...change, candidateSha256: digest('unreviewed') }] })))
    .rejects.toThrow('producer-source-changed');
  git('switch', '-qc', 'old-graph', b.sourceCommit);
  const legacy = await issue('legacy', true, false);
  await expect(prepareHandlerRecovery({ ...request({ ...approval, recovery: legacy.input.manifestSha256 }), recovery: legacy.input }))
    .rejects.toThrow('migration-graph-unavailable');
}, 90_000);

it('rejects a different archive when the handler output itself did not change', async () => {
  git('switch', '-qc', 'stale-output', b.sourceCommit);
  write(path.join(temp, 'payload-stale'), 'dist/readme.txt', 'different artifact');
  const stale = await issue('stale', true, true, true);
  const input = request({ ...approval, recovery: stale.input.manifestSha256, sourceStamps: stamps(stale.sourceCommit),
    changes: [{ ...change, recoverySha256: digest(handler('stale')) }] });
  await expect(prepareHandlerRecovery({ ...input, recovery: stale.input })).rejects.toThrow('handler-archives');
}, 60_000);

it('does not assign a module in a nested package to the outer handler', async () => {
  git('switch', '-qc', 'inner-package', b.sourceCommit);
  write(pkg, 'src/http/package.json', '{"type":"module"}');
  const nested = await issue('nested', true);
  const input = request({ ...approval, recovery: nested.input.manifestSha256,
    changes: [{ ...change, recoverySha256: digest(handler('nested')) }] });
  await expect(prepareHandlerRecovery({ ...input, recovery: nested.input })).rejects.toThrow('handler-changes');
}, 60_000);

it('requires independently proven registry releases and exactly the approved handler delta without releaseFrom', async () => {
  git('switch', '-qc', 'direct', a.sourceCommit);
  const oldSdk = { ...sdk, version: '0.4.31', integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64') };
  write(workspace, 'pnpm-lock.yaml', lock(oldSdk));
  const old = await issue('direct-old', false, true, false,
    { ...base.omni, commit: '2'.repeat(40), registry: { packages: [oldSdk] } });
  write(workspace, 'pnpm-lock.yaml', lock(sdk));
  const next = await issue('direct-next', true, true, false, base.omni);
  const probeCommit = commitProbe();
  git('switch', '-qc', 'direct-recovery', next.sourceCommit);
  const back = await issue('direct-back', true, true, false, base.omni);
  function direct(returning: typeof back, manifest: unknown = returning.manifest) {
    const raw = JSON.stringify(manifest);
    write(path.join(storeRoot, returning.input.release), 'manifest.json', raw);
    const recovery = { ...returning.input, manifestSha256: digest(raw) };
    const document = { ...approval, probeCommit, incumbent: old.input.manifestSha256,
      candidate: next.input.manifestSha256, recovery: recovery.manifestSha256,
      changes: [{ app, file, candidateSha256: digest(handler(next.input.release)),
        recoverySha256: digest(handler(recovery.release)) }],
      sourceStamps: [{ app: 'core', file: stampPath, candidateSha256: digest(stampBytes(next.sourceCommit)),
        recoverySha256: digest(stampBytes(returning.sourceCommit)) }] };
    return { ...request(document), registeredRoot: workspace, incumbent: old.input, candidate: next.input, recovery };
  }
  const plan = await prepareHandlerRecovery(direct(back));
  expect(plan.deploymentAuthorized).toBe(false);
  expect(plan.expected.addedMigrations).toEqual(['apps/server/src/migrations/002.js']);
  expect(plan.expected.probe.replayRecordSet).toBe('items');
  await expect(reviewPostWriteRecovery(direct(back))).rejects.toMatchObject({ reason: 'consumer-source-changed' });
  await expect(prepareHandlerRecovery(direct(back, { ...back.manifest, omni: old.manifest.omni })))
    .rejects.toThrow('consumer-inventory');
  await expect(prepareHandlerRecovery(direct(back, { ...back.manifest, omni: { ...base.omni, commit: '3'.repeat(40) } })))
    .rejects.toThrow('consumer-sdk-changed');
  await expect(prepareHandlerRecovery(direct(back, { ...back.manifest, gates: [] }))).rejects.toThrow('producer-gates');
  await expect(prepareHandlerRecovery(direct(back, { ...back.manifest, builtWith: {
    ...base.builtWith, target: { ...target, executableSha256: digest('other') },
  } }))).rejects.toThrow('release-target');
  await expect(prepareHandlerRecovery(direct(back, { ...back.manifest, artifacts: back.manifest.artifacts.map(item =>
    item.app === app ? { ...item, inputs: digest('injected') } : item) }))).rejects.toThrow('handler-changes');
  // Both the source and its requested output change as approved. A second
  // payload-only change with a fresh, internally valid seal must still fail.
  write(path.join(temp, 'payload-direct-extra'), 'dist/unreviewed.js', 'throw Error("never execute")');
  const extra = await issue('direct-extra', true, true, false, base.omni);
  await expect(prepareHandlerRecovery(direct(extra))).rejects.toThrow('handler-archives');
  const legacy = await issue('direct-legacy', true, false, false, base.omni);
  await expect(prepareHandlerRecovery(direct(legacy))).rejects.toThrow('migration-graph-unavailable');
  write(repo, 'outside.txt', 'changed outside the selected workspace');
  const unrelated = await issue('direct-unrelated', true, true, false, base.omni);
  await expect(prepareHandlerRecovery(direct(unrelated))).rejects.toThrow('consumer-source-changed');
  git('switch', '-qc', 'direct-nonlinear', a.sourceCommit);
  const nonDescendant = await issue('direct-nonlinear', true, true, false, base.omni);
  await expect(prepareHandlerRecovery(direct(nonDescendant))).rejects.toThrow('release-lineage');
}, 120_000);

it('selects only the application graph in an independently pinned two-document pnpm lockfile', () => {
  const version = '12.16.1';
  const manager = { lockfileVersion: '9.0', importers: { '.': { configDependencies: {},
    packageManagerDependencies: { pnpm: { specifier: version, version } } } },
    packages: { ['pnpm@' + version]: { resolution: { integrity: sdk.integrity } } }, snapshots: { ['pnpm@' + version]: {} } };
  const workspace = { lockfileVersion: '9.0', importers: { 'apps/sample': { dependencies: {
    [sdk.name]: { version: sdk.version } } } }, packages: { [sdk.name + '@' + sdk.version]: { resolution: { integrity: sdk.integrity } } } };
  const documents = (...docs: unknown[]) => Buffer.from(docs.map(d => '---\n' + JSON.stringify(d) + '\n').join(''));
  const input = documents(manager, workspace);
  expect(registryCliLock(input, digest(input))).toEqual(workspace);
  expect(() => registryCliLock(input, digest(documents(workspace)))).toThrow('Unapproved lockfile');
  for (const bad of [documents(workspace, manager), documents(manager), documents(workspace, workspace),
    documents(manager, workspace, workspace), documents({ ...manager, importers: { ...manager.importers, rogue: {} } }, workspace),
    documents({ ...manager, snapshots: {} }, workspace), documents({ ...manager, packages: {} }, workspace),
    Buffer.concat([documents(manager), Buffer.from('---\ninvalid: true\ninvalid: false\n')])])
    expect(() => registryCliLock(bad, digest(bad))).toThrow();
});

it.each(['sha1', 'sha256'])('reconstructs all six CLI programs from a %s project without rewriting legacy evidence', async format => {
  const storeRoot = path.join(temp, 'registry-store-' + format);
  const project = path.join(temp, 'cli-repo-' + format);
  fs.mkdirSync(project);
  const local = (...args: string[]) => git('-C', project, ...args);
  const checkin = (id: string) => {
    local('add', '-A');
    local('commit', '-qm', id);
    return local('rev-parse', 'HEAD');
  };
  local('init', '-q', '--object-format=' + format);
  local('remote', 'add', 'origin', origin);
  const apps = ['shop', 'orders', 'events', 'shipping', 'accounts', 'stock'];
  const worker = apps[0]!, titan = '@omnitron-dev/titan', omni = '@omnitron-dev/omnitron';
  const cli = (name: string) => `import { runMigrationCli } from '@omnitron-dev/omnitron/migration';
    await runMigrationCli({ migrationsDir: new URL('./migrations', import.meta.url),
      envPrefix: '${name.toUpperCase()}__DATABASE', defaultDatabase: '${name}' });`;
  const entry = { mode: 'script' as const, source: 'src/database/migrate.ts', release: 'dist/database/migrate.js' };
  const operation = 'export async function up() {} export async function down() {}';
  const passive = `import { defineRequestOnly } from '@omnitron-dev/omnitron';
    import main from './main.js'; export default defineRequestOnly(main, {});`;
  const primary = 'import "./http/handler.js"; export default {};';
  const snapshot = async (id: string, incumbent: boolean,
    extra?: 'hidden-output' | 'untracked-migration' | 'wrong-sdk' | 'wrong-parent') => {
    const sdkCommit = (incumbent ? '4' : '5').repeat(40), version = incumbent ? '0.4.35' : '0.4.41';
    const packages = [omni, titan].map(name => ({ ...sdk, name, version }));
    const dependencies = { [omni]: version, [titan]: version };
    const importer = { dependencies: { [omni]: { version }, [titan]: { version } } };
    const rawLock = JSON.stringify({ lockfileVersion: '9.0',
      importers: Object.fromEntries(apps.map(name => ['apps/' + name, importer])),
      packages: Object.fromEntries(packages.map(p => [p.name + '@' + version, { resolution: { integrity: p.integrity } }])) }) + '\n';
    write(project, 'pnpm-lock.yaml', rawLock);
    const staged = [];
    const programs = [];
    const derived = new Map<string, string>();
    for (const name of apps) {
      const directory = 'apps/' + name;
      const payload = path.join(temp, format, 'registry-' + id, name);
      const metadata = JSON.stringify({ name, type: 'module', version: '1.0.0', dependencies });
      const code = handler(name === worker ? id : name);
      const inputs = new Map([
        ['main', primary], ['request', passive], ['http/handler', code], ['database/migrate', cli(name)],
        ['database/migrations/001_initial', operation],
      ]);
      if (name === worker && !incumbent) inputs.set('database/migrations/002_added', operation);
      write(project, directory + '/package.json', metadata);
      write(payload, 'package.json', metadata);
      for (const [relative, text] of inputs) {
        write(project, directory + '/src/' + relative + '.ts', text);
        write(payload, 'dist/' + relative + '.js', text);
      }
      if (name === worker && !incumbent) {
        for (const ext of ['.js', '.d.ts']) {
          const parent = 'handler' + ext, output = 'dist/http/' + parent;
          const map = JSON.stringify({ version: 3, file: parent, sourceRoot: '', names: [],
            sources: [extra === 'wrong-parent' ? '../../src/main.ts' : '../../src/http/handler.ts'],
            mappings: id === 'cli-next' ? 'AAAA' : 'AAAA,GAAG' });
          const content = (ext === '.js' ? code : 'declare const name: "' + id + '";') + '\n//# sourceMappingURL=' + parent + '.map';
          write(payload, output, content);
          write(payload, output + '.map', map);
          if (ext === '.d.ts') derived.set(output, digest(content));
          derived.set(output + '.map', digest(map));
        }
      }
      if (extra === 'hidden-output' && name === worker) write(payload, 'dist/other.js', 'throw Error("unexpected")');
      if (extra === 'untracked-migration' && name === worker) write(payload, 'dist/database/migrations/003_extra.js', operation);
      const scope = path.join(payload, 'node_modules/@omnitron-dev');
      fs.mkdirSync(scope, { recursive: true });
      const titanRoot = path.join(payload, 'node_modules/.omnitron/1');
      const sdkRoot = path.join(payload, 'node_modules/.omnitron/2');
      write(titanRoot, 'package.json', JSON.stringify({ name: titan, version, gitHead: sdkCommit, main: 'dist/index.js' }));
      write(titanRoot, 'dist/index.js', 'throw Error("never execute the packaged Titan")');
      write(sdkRoot, 'package.json', JSON.stringify({ name: omni, version, gitHead: sdkCommit,
        exports: { '.': './dist/index.js', './migration': './dist/migration.js' } }));
      write(sdkRoot, 'dist/index.js', 'throw Error("never execute the packaged SDK")');
      write(sdkRoot, 'dist/migration.js', 'throw Error("never execute the packaged CLI")');
      write(sdkRoot, 'dist/orchestrator/bootstrap-process.js', 'throw Error("never execute the adapter")');
      write(sdkRoot, 'dist/BUILD.json', JSON.stringify({ dirty: false, timeBasis: 'source', builtAt: base.builtAt,
        commit: extra === 'wrong-sdk' && name === worker ? '6'.repeat(40) : sdkCommit }));
      fs.symlinkSync('../.omnitron/1', path.join(scope, 'titan'));
      fs.symlinkSync('../.omnitron/2', path.join(scope, 'omnitron'));
      const packed = await packedMigrationPrograms(payload, [entry]);
      programs.push(...packed.map(p => ({ ...p, directory, ...(!incumbent && { graph: null }) })));
      const seal = JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '',
        bindings: { [titan]: ['node_modules/' + titan] },
        frameworkSha256: await frameworkDependencyDigest(payload, { [titan]: titanRoot }),
        payloadSha256: await releaseTreeDigest(payload, true) });
      write(payload, '.omnitron-closure.json', seal);
      const archive = path.join(storeRoot, id, 'artifacts', name + '-1.0.0.tar.gz');
      fs.mkdirSync(path.dirname(archive), { recursive: true });
      await writePortableArchive(payload, archive);
      const bytes = fs.readFileSync(archive);
      const launch = { mode: 'bootstrap' as const, file: 'dist/main.js', closureSha256: digest(seal) };
      staged.push({ directory, artifact: { app: name, version: '1.0.0', sha256: digest(bytes), bytes: bytes.length, launch,
        requestOnlyLaunch: { ...launch, file: 'dist/request.js' } } });
    }
    const commit = checkin(id);
    const actual = await releaseMigrationSources(project, commit, staged.map(s => s.directory), programs);
    const artifacts = staged.map(({ directory, artifact }) => ({ ...artifact, packageSource: actual.packages.get(directory)! }));
    const manifest = { ...base, id, project: { repo: origin, commit }, migrations: actual.migrations, artifacts,
      omni: { repo: 'sdk', commit: sdkCommit, registry: { packages } }, statics: { stack: 'test', dir: 'public', files: 1, bytes: 3 } };
    const raw = JSON.stringify(manifest);
    write(path.join(storeRoot, id), 'manifest.json', raw);
    write(path.join(storeRoot, id), 'statics/index.html', 'web');
    const sourceRoot = path.join(temp, format, 'checkout-' + id);
    local('worktree', 'add', '--detach', sourceRoot, commit);
    return { commit, pins: { sdkCommit, lockSha256: digest(rawLock) }, derived,
      input: { release: id, storeRoot, sourceRoot, manifestSha256: digest(raw) } };
  };
  const old = await snapshot('cli-old', true);
  const single = { registeredRoot: project, apps, incumbent: old.input, pin: old.pins };
  const diagnostic = await reviewRegistryCliRelease(single);
  expect(diagnostic).toMatchObject({ kind: 'registry-cli-review', deploymentAuthorized: false, pin: old.pins,
    incumbent: { release: old.input.release, manifestSha256: old.input.manifestSha256, commit: old.commit } });
  expect(diagnostic.apps).toEqual([...apps].sort().map(name => ({ app: name, envPrefix: name.toUpperCase() + '__DATABASE',
    defaultDatabase: name, graphSha256: expect.stringMatching(/^[a-f0-9]{64}$/) })));
  await expect(reviewRegistryCliRelease({ ...single, apps: apps.slice(1) })).rejects.toThrow('artifact-membership');
  await expect(reviewRegistryCliRelease({ ...single, pin: { ...old.pins, lockSha256: digest('other') } })).rejects.toThrow('registry-cli');
  await expect(reviewRegistryCliRelease({ ...single, incumbent: { ...old.input, manifestSha256: digest('other') } }))
    .rejects.toThrow('release-stores');
  const next = await snapshot('cli-next', false);
  write(project, '.omnitron/recovery-qualification.json', JSON.stringify({ protocol: 3, image: 'sha256:' + digest('image'),
    recordSets: ['items'], replayRecordSet: 'items' }));
  write(project, '.xec/rehearse-post-write.ts', 'throw Error("do not execute the probe")');
  const probeCommit = checkin('CLI review probe');
  // Independently issued C is a sibling of B, not a descendant of B or its QA probe.
  local('switch', '-qc', 'return', old.commit);
  const back = await snapshot('cli-back', false);
  expect(local('merge-base', next.commit, back.commit)).toBe(old.commit);
  function approved(recovery = back, pins = { incumbent: old.pins, candidate: next.pins }) {
    const sidecars = [...next.derived].map(([file, candidateSha256]) => ({
      app: worker, file, candidateSha256, recoverySha256: recovery.derived.get(file)!,
    }));
    const document: HandlerApproval = { protocol: 3, project: 'shop', stack: 'test', nodeId: 'recipient', probeCommit,
      incumbent: old.input.manifestSha256, candidate: next.input.manifestSha256, recovery: recovery.input.manifestSha256,
      registryCli: { ...pins, sidecars }, changes: [{ app: worker, file: 'src/http/handler.ts', candidateSha256: digest(handler(next.input.release)),
        recoverySha256: digest(handler(recovery.input.release)) }] };
    const approval = encoded(document);
    return { registeredRoot: project, apps, incumbent: old.input, candidate: next.input, recovery: recovery.input,
      approval, approvalSha256: digest(approval) };
  }
  const reviewed = approved();
  const plan = await prepareHandlerRecovery(reviewed);
  expect(plan.deploymentAuthorized).toBe(false);
  expect(Object.keys(plan.expected.recovery.artifacts)).toEqual(apps);
  expect(plan.expected.addedMigrations).toEqual(['apps/shop/src/database/migrations/002_added.ts']);
  const original = fs.readFileSync(path.join(storeRoot, old.input.release, 'manifest.json'));
  expect(digest(original)).toBe(old.input.manifestSha256);
  expect(original.toString()).not.toContain('"graph"');
  await expect(prepareHandlerRecovery(approved(back, { incumbent: next.pins, candidate: next.pins }))).rejects.toThrow('registry-cli');
  await expect(prepareHandlerRecovery(approved(back, { incumbent: { ...old.pins, lockSha256: digest('moved') },
    candidate: next.pins }))).rejects.toThrow('registry-cli');
  await expect(prepareHandlerRecovery({ ...reviewed, apps: apps.slice(1) })).rejects.toThrow('artifact-membership');
  const swapped = (rename: string, hash: string) => {
    const record = parseStrict(reviewed.approval) as { registryCli: { sidecars: Array<{ file: string; candidateSha256: string }> } };
    const first = record.registryCli.sidecars[0]!;
    first.file = rename;
    first.candidateSha256 = hash;
    const approval = encoded(record);
    return { ...reviewed, approval, approvalSha256: digest(approval) };
  };
  await expect(prepareHandlerRecovery(swapped('dist/main.js.map', digest('other')))).rejects.toThrow('registry-cli');
  await expect(prepareHandlerRecovery(swapped('dist/http/handler.js.map', digest('wrong')))).rejects.toThrow('registry-cli');
  for (const extra of ['hidden-output', 'untracked-migration', 'wrong-sdk', 'wrong-parent'] as const) {
    const altered = await snapshot('cli-' + extra, false, extra);
    await expect(prepareHandlerRecovery(approved(altered))).rejects.toThrow('registry-cli');
  }
  write(path.join(storeRoot, back.input.release), 'statics/index.html', 'old');
  await expect(prepareHandlerRecovery(reviewed)).rejects.toThrow('handler-archives');

  // A Linux issuer can use a private Git mirror that no longer exists. A
  // receipt is addressed by owner policy and commit, never a caller's file.
  write(path.join(storeRoot, back.input.release), 'statics/index.html', 'web');
  local('switch', '--detach', next.commit);
  const dir = path.join(temp, 'automation/shop-test');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const identity = { project: 'shop', stack: 'test', nodeId: 'recipient' };
  const registration = { registeredHead: next.commit, registeredOriginSha256: digest(origin) };
  function mirror(source: typeof old, candidate?: { runId: string; manifestSha256: string }) {
    const { commit, input: { release, sourceRoot } } = source;
    const store = path.join(temp, format, 'issuer-store', 'qualified-' + release);
    const root = path.join(store, release);
    fs.cpSync(path.join(storeRoot, release), root, { recursive: true });
    const original = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    original.project.repo = '/private-issuer/' + release + '/project.git';
    const raw = JSON.stringify(original), manifestSha256 = digest(raw);
    write(root, 'manifest.json', raw);
    write(root, 'logs/gates.log', 'success');
    write(root, 'gate-logs/build.log', 'success');
    const entry = (name: string) => 'omnitron-source:/apps/' + name + '/src/main.ts';
    const capture = JSON.stringify({ protocol: 1, project: 'shop', stack: 'test', release, commit, manifestSha256,
      stackOrigin: 'ecosystem', config: { apps: apps.map(name => ({ name, bootstrap: entry(name) })),
        stacks: { test: { nodes: [{ nodeId: 'recipient' }], apps, type: 'remote' } } },
      declarations: apps.map(app => ({ app, bootstrap: entry(app), sha256: digest(primary), definition: {} })) });
    const declarationsSha256 = digest(capture);
    write(store, '.remote-sources/' + declarationsSha256 + '.json', capture);
    const runId = randomUUID(), policySha256 = digest('policy-' + release);
    const input = { release, storeRoot: store, sourceRoot, manifestSha256 };
    const prepared = digest('prepared-' + release);
    const checkpoint = { pin: policySha256, sourceRoot, commit, tree: local('rev-parse', commit + '^{tree}'),
      bundleSha256: digest('bundle-' + release), revision: digest('revision-' + release), pipelineId: randomUUID(), runId,
      ...(candidate ? { role: 'return', candidateRunId: candidate.runId, candidateManifestSha256: candidate.manifestSha256 } :
        { target: { release, prepared } }),
      issued: { ...input, declarationsSha256, buildRun: runId, apps: apps.length, gates: 1, statics: 1,
        role: candidate ? 'return' : 'candidate', commit, sdk: source.pins.sdkCommit } };
    const bytes = JSON.stringify(checkpoint);
    const file = path.join(dir, candidate ? 'return-' + commit + '.json' :
      digest(JSON.stringify([policySha256, commit])) + '.issuer.json');
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return { input, runId, manifestSha256, file, bytes, prepared, declarationsSha256,
      pin: { policySha256, receiptSha256: digest(bytes) } };
  }
  const ca = mirror(old), cb = mirror(next), cc = mirror(back, cb);
  const audit = { ...single, incumbent: ca.input };
  const issuance = { ...identity, ...registration, ...ca.pin };
  await expect(reviewRegistryCliRelease(audit)).rejects.toThrow('release-lineage');
  await expect(reviewRegistryCliRelease({ ...audit, issuance })).resolves.toMatchObject({ apps: diagnostic.apps });
  await expect(reviewRegistryCliRelease({ ...audit, issuance: { ...issuance, registeredOriginSha256: digest('elsewhere') } }))
    .rejects.toThrow('registry-issuance');
  fs.chmodSync(ca.file, 0o644);
  await expect(reviewRegistryCliRelease({ ...audit, issuance })).rejects.toThrow('registry-issuance');
  fs.chmodSync(ca.file, 0o600);
  const qualified = (recovery = cc.pin) => {
    const document = parseStrict(reviewed.approval) as Extract<HandlerApproval, { protocol: 3 }>;
    const bytes = encoded({ ...document, incumbent: ca.manifestSha256, candidate: cb.manifestSha256, recovery: cc.manifestSha256,
      registryCli: { ...document.registryCli, issuance: { ...registration, incumbent: ca.pin, candidate: cb.pin, recovery } } });
    return { ...reviewed, incumbent: ca.input, candidate: cb.input, recovery: cc.input, approval: bytes, approvalSha256: digest(bytes) };
  };
  const issued = await prepareHandlerRecovery(qualified());
  expect(issued.issuance).toEqual({ incumbent: { prepared: ca.prepared, declarationsSha256: ca.declarationsSha256 },
    candidate: { prepared: cb.prepared, declarationsSha256: cb.declarationsSha256 },
    recovery: { declarationsSha256: cc.declarationsSha256 } });
  expect(JSON.stringify(issued)).not.toContain(temp);
  const foreign = JSON.stringify({ ...JSON.parse(cc.bytes), candidateRunId: ca.runId });
  fs.writeFileSync(cc.file, foreign);
  await expect(prepareHandlerRecovery(qualified())).rejects.toThrow('registry-issuance');
  await expect(prepareHandlerRecovery(qualified({ ...cc.pin, receiptSha256: digest(foreign) }))).rejects.toThrow('registry-issuance');
}, 300_000);
