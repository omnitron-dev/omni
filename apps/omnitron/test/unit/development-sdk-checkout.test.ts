import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { consumerCommit } from '../../bin/sdk-git.js';
import * as sdk from '../../bin/sdk.js';

const { registryCheckoutProbe, registryStackReview } = sdk as typeof sdk & {
  registryCheckoutProbe(): (sample: unknown) => Promise<{ digest: string; plan: { checkout: unknown } }>;
  registryStackReview(sample: unknown): unknown;
};
const registryCheckoutReview = (sample: unknown) => registryCheckoutProbe()(sample);
const ports = vi.hoisted(() => ({ git: vi.fn(), read: vi.fn() }));
vi.mock('../../dist/project/sdk-checkout.js', () => import('../../src/project/sdk-checkout.js'));
// Without a prior build, Vite resolves the virtual module from its server root.
vi.mock('/dist/project/sdk-checkout.js', () => import('../../src/project/sdk-checkout.js'));
vi.mock('../../src/release/workspace-source.js', () => ({ readLocalGit: ports.git }));
vi.mock('../../src/project/runtime-restart.js', () => ({ readRestartConfiguration: ports.read }));

const sum = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const blob = (text: string) => createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex');
const time = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const files = new Map(['package.json', 'pnpm-lock.yaml', 'omnitron.config.ts', 'ui/package.json',
  'ui/start.js', 'api/main.ts', 'ui/public/logo.png', 'ui/public/site.css'].map(name => [name, name]));
const manifest = (data: Map<string, string>) => [...data].map(([file, text]) => '100644 blob ' + blob(text) + '\t' + file + '\0').join('');
const old = manifest(files);
let root: string, next: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-static-')));
  const target = new Map(files).set('ui/public/site.css', 'updated');
  next = manifest(target);
  for (const [name, value] of target) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), value);
  }
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function fixture(revision = blob('from')) {
  const scope = { project: 'example', stack: 'dev' }, start = sum(scope);
  const apps = ['ui', 'api'].map((name, i) => ({ name, handleKey: 'example/dev/' + name,
    pid: i + 10, generation: 'new-' + name, status: 'online', health: 'healthy', instances: 1, restarts: 0, release: null }));
  const distribution = { lock: sum('lock'), inputs: sum('inputs'), framework: blob('framework'), imports: 1 };
  const attempt = { protocol: 1, mode: 'registry', state: 'confirmed', profile: { root },
    target: { ...scope, workingTree: true, infrastructure: 'preserve' }, digest: start, stop: 'stop',
    transition: 'installed', review: sum('installed'), distribution: { ...distribution, revision, release: { sha256: sum('release') } },
    launch: { stack: 'dev', scope, stop: 'stop', applications: apps.map(a => [a.handleKey, [a.name, 'old-' + a.name]]) },
    generations: apps.map(a => [a.handleKey, 'initial-' + a.name]) };
  const base = { protocol: 1, root, registeredPath: root, ...distribution, revision: blob('from'), tree: blob(old),
    review: attempt.review, transition: attempt.transition, attemptSha256: sum(attempt), release: sum('release'), stop: 'stop' };
  const binding = { ...base, revision: blob('to'), tree: blob(next) };
  const target = { artifact: sum('build'), commit: blob('build') }, selection = { kind: 'working-tree' };
  const watches = [{ name: 'example/dev/api', directory: root + '/api' }];
  const plan = { protocol: 1, stackAdmissionProtocol: 1, instance: root + '/home', target, watches,
    configuration: { basis: 'retained-next-start', sha256: sum('config') }, before: { ownerId: 'before' },
    stacks: [{ ...scope, runtimeScope: scope, selection, savedSelection: { kind: 'unreported' },
      path: root, status: 'running', enabled: true, infrastructureMode: 'preserve', infrastructureReview: start,
      startReview: start, registrySdk: base, apps: apps.map(a => ({ ...a, generation: 'before-' + a.name })) }] };
  const receipt = { protocol: 1, phase: 'accepted', updatedAt: time(3), plan, digest: sum(plan),
    acceptance: { ownerId: 'now', guardian: target.artifact, backend: target.artifact, owner: target.artifact,
      console: target, watches, stacks: [{ ...scope, selection, registrySdk: base, apps: structuredClone(apps) }] } };
  const build = { commit: target.commit, dirty: false };
  const status = { build, pid: 1, apps: apps.map(a => ({ ...a, name: a.handleKey })),
    execution: { mode: 'resident', phase: 'active', epoch: 2, observedAgeMs: 1, owner: { id: 'now', pid: 2 },
      ownerBuild: build, supervision: { type: 'independent', guardianBuild: build, guardianPid: 3 },
      connection: { status: 'connected' }, recovery: { status: 'ready' },
      consoleStartup: { state: 'ready', required: true, review: { direction: 'target', digest: receipt.digest } } } };
  const live = { name: 'dev', type: 'local', runtimeScope: scope, status: 'running', startedAt: time(3), apps,
    infrastructureMode: 'preserve', infrastructureReview: start, infrastructure: { ready: true },
    health: { status: 'healthy', observedAt: time(4), apps: apps.map(a => ({ name: a.name, status: 'healthy', node: 'local' })) },
    stopOperation: { id: 'stop', phase: 'stopped', keepInfrastructure: true, intentCommitted: true, nodes: [],
      startedAt: time(0), completedAt: time(1), supersededAt: time(2) } };
  const view = { watching: true, enabled: true, apps: [{ ...watches[0], generation: 'new-api', definitionRevision: 1 }] };
  const ui = { name: 'ui', cwd: root + '/ui', script: 'start.js', watch: false, staticCheckoutFiles: ['public/site.css'] };
  const api = { name: 'api', cwd: root + '/api', bootstrap: 'main.ts' };
  const serving = { ...ui, name: 'example/dev/ui' };
  const retained = { ownerId: 'before', stacks: [{ ...scope, path: root, definition: { type: 'local' },
    entries: [ui, api], launches: [serving, { ...api, name: 'example/dev/api' }],
    review: { digest: start, selection: { workingTree: true } } }] };
  ports.read.mockResolvedValue(retained);
  ports.git.mockImplementation(async (dir: string, args: string[]) => {
    expect(dir).toBe(root);
    if (args[1] === '--show-toplevel') return root;
    if (args[0] === 'ls-tree') return args.at(-1) === base.tree ? old : next;
    if (args[1] === '--show-object-format=storage') {
      const anchor = args.at(-1) === base.revision + '^{tree}' ? base : binding;
      return ['sha1', anchor.revision, anchor.tree].join('\n');
    }
    throw Error('Unexpected Git query');
  });
  return { ui, serving, retained, sample: { attempt, receipt, status, live, view, binding, registration: { registeredPath: root, directory: root } } };
}

it('binds changes to the accepted launch and both manifests without making a new stop approval', async () => {
  const { sample } = fixture(), before = structuredClone(sample);
  expect(() => registryStackReview(sample)).toThrow('new application-only stop');
  const value = await registryCheckoutReview(sample);
  expect(value.plan.checkout).toMatchObject({ app: 'example/dev/ui', changes: 1 });
  expect(value.digest).toBe(sum(value.plan));
  expect(sample).toEqual(before);
  expect(await registryCheckoutReview(sample)).toEqual(value);
  sample.status.execution.epoch++;
  expect((await registryCheckoutReview(sample)).digest).not.toBe(value.digest);
});

it('requires the exact scoped launch even when no renewal history is present', async () => {
  const { sample, retained } = fixture();
  const { receipt, live, binding, status } = sample;
  const prior = receipt.plan.stacks[0]!, startReview = sum('accepted preserve launch');
  prior.registrySdk.stop = binding.stop = live.stopOperation.id = 'later stop';
  Object.assign(prior.registrySdk, { scopedReview: { startReview, digest: sum('approval') } });
  prior.startReview = prior.infrastructureReview = retained.stacks[0]!.review.digest = startReview;
  status.execution.consoleStartup.review.digest = receipt.digest = sum(receipt.plan);
  // The original distribution attempt still matches the live launch, but
  // cannot replace the newer launch accepted for this stop.
  await expect(registryCheckoutReview(sample)).rejects.toThrow('accepted preserve launch');
  live.infrastructureReview = startReview;
  await expect(registryCheckoutReview({ ...sample, startReview })).resolves.toMatchObject({ plan: { startReview } });
});

it.each(['sha1', 'sha256'])('compares full %s Git manifests and rejects worktree bytes hidden from status', async format => {
  const { readLocalGit } = await vi.importActual<typeof import('../../src/release/workspace-source.js')>(
    '../../src/release/workspace-source.js');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env['PATH'], HOME: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } });
  const snapshot = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    const revision = git('rev-parse', 'HEAD').trim(), tree = git('rev-parse', 'HEAD^{tree}').trim();
    const raw = git('ls-tree', '--full-tree', '-rz', tree);
    expect(raw).toContain('100755 blob ' + git('rev-parse', 'HEAD:ui/start.js').trim() + '\tui/start.js\0');
    expect(raw).toContain('\tui/public/шрифт 2.woff2\0');
    return { revision, tree, sha256: createHash('sha256').update(raw).digest('hex') };
  };
  git('init', '-q', '--object-format=' + format);
  const font = path.join(root, 'ui/public/шрифт 2.woff2');
  await fs.chmod(path.join(root, 'ui/start.js'), 0o755);
  await fs.writeFile(font, Buffer.from([0, 255, 31]));
  const before = snapshot('accepted');
  await fs.writeFile(font, Buffer.from([0, 255, 32]));
  await fs.writeFile(path.join(root, 'ui/public/site.css'), 'body { color: navy }\n');
  const after = snapshot('assets');
  const read = (args: string[]) => readLocalGit(root, args);
  await expect(consumerCommit(after.revision, read)).resolves.toEqual({ format, tree: after.tree });
  if (format === 'sha256') {
    const prefix = after.revision.slice(0, 40);
    expect(git('rev-parse', '--verify', prefix + '^{commit}').trim()).toBe(after.revision);
    await expect(consumerCommit(prefix, read)).rejects.toThrow('repository object format');
  }
  const other = format === 'sha1' ? 'sha256' : 'sha1';
  await expect(consumerCommit(after.revision, async () => [other, after.revision, after.tree].join('\n')))
    .rejects.toThrow('repository object format');
  const { sample, ui } = fixture(before.revision);
  ui.staticCheckoutFiles.push('public/шрифт 2.woff2');
  const { receipt, binding, status } = sample;
  Object.assign(receipt.plan.stacks[0]!.registrySdk, { revision: before.revision, tree: before.tree });
  status.execution.consoleStartup.review.digest = receipt.digest = sum(receipt.plan);
  Object.assign(binding, { revision: after.revision, tree: after.tree });
  ports.git.mockImplementation(readLocalGit);
  const proof = await registryCheckoutReview(sample);
  expect(proof.plan.checkout).toEqual({ app: 'example/dev/ui', changes: 2, revision: before.revision,
    tree: before.tree, before: before.sha256, after: after.sha256 });
  git('update-index', '--assume-unchanged', 'api/main.ts');
  await fs.writeFile(path.join(root, 'api/main.ts'), 'unexpected');
  expect(git('status', '--porcelain')).toBe('');
  await expect(registryCheckoutReview(sample)).rejects.toThrow('physical checkout');
});

type Fixture = ReturnType<typeof fixture>;
it('measures once per health wait, requires a stable live inventory and remeasures on the next command', async () => {
  const { sample } = fixture(), read = registryCheckoutProbe();
  ports.git.mockClear();
  await read(sample);
  const calls = ports.git.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  await read(sample);
  sample.view.apps[0]!.definitionRevision++;
  await expect(read(sample)).rejects.toThrow('serving owner changed');
  expect(ports.git).toHaveBeenCalledTimes(calls);
  await registryCheckoutReview(sample);
  expect(ports.git).toHaveBeenCalledTimes(2 * calls);
});

const cases: Array<[string, (fixture: Fixture) => void]> = [
  ['missing explicit list', f => Reflect.deleteProperty(f.ui, 'staticCheckoutFiles')],
  ['enabled watcher', f => { f.serving.watch = true; }],
  ['prior owner', f => { f.retained.ownerId = 'now'; }],
  ['extra watch overlap', f => { Object.assign(f.retained.stacks[0]!.launches[1]!, { watch: { directory: 'api', include: ['ui'] } }); }],
  ['glob', f => { f.ui.staticCheckoutFiles[0] = 'public/*'; }],
  ['traversal', f => { f.ui.staticCheckoutFiles[0] = '../api/main.ts'; }],
  ['source script', f => { f.ui.staticCheckoutFiles[0] = 'start.js'; }],
  ['other owner', f => { f.sample.status.execution.owner.id = 'other'; }],
  ['new generation', f => { f.sample.live.apps[1]!.generation = f.sample.status.apps[1]!.generation = 'other'; }],
  ['missing sibling watch', f => { f.sample.view.apps = []; }],
  ['different SDK', f => { f.sample.binding.inputs = sum('new'); }],
  ['unhealthy sibling', f => { f.sample.live.apps[1]!.health = 'degraded'; }],
  ['incomplete manifest', () => { next = next.slice(0, -1); }],
  ['mixed blob format', () => { next = next.replace(blob('api/main.ts'), sum('api/main.ts')); }],
  ['mixed tree format', f => { f.sample.binding.tree = sum('tree'); }],
  ['mixed commit format', f => { f.sample.binding.revision = sum('commit'); }],
  ['symlink in tree', () => { next = next.replace('100644', '120000'); }],
  ['changed sibling', () => { next = next.replace(blob('api/main.ts'), blob('other')); }],
  ['changed package', () => { next = next.replace(blob('ui/package.json'), blob('other')); }],
  ['unlisted asset in the same directory', () => { next = next.replace(blob('ui/public/logo.png'), blob('other')); }],
  ['added file', () => { next += '100644 blob ' + blob('more') + '\tui/public/more.css\0'; }],
];
it.each(cases)('refuses a static checkout with %s', async (_name, change) => {
  const f = fixture();
  change(f);
  await expect(registryCheckoutReview(f.sample)).rejects.toThrow();
});

it('refuses unreported physical edits and links even if Git reports a clean checkout', async () => {
  const { sample } = fixture();
  const file = path.join(root, 'api/main.ts');
  await fs.writeFile(file, 'changed');
  await expect(registryCheckoutReview(sample)).rejects.toThrow('physical checkout');
  await fs.rename(file, file + '.original');
  await fs.symlink(file + '.original', file);
  await expect(registryCheckoutReview(sample)).rejects.toThrow('physical checkout');
});
