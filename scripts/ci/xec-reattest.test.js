import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { command as registerUpdate } from '../../.xec/commands/update.js';
import { sealRuntimeArtifact, verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const root = await realpath(process.cwd());
const revision = 'c'.repeat(40), digest = 'a'.repeat(64);
const args = ['update', 'reattest', '.', '--stack', 'dev', '--revision', revision];
const command = ['--json', 'sdk', 'reattest', '--project-dir', root, '--stack', 'dev', '--revision', revision];

function fixture(prepare) {
  const calls = [], output = [];
  const data = { state: 'accepted', digest, stack: 'project/dev', revision, confirmed: ['api', 'worker'],
    evidence: { kind: 'stack-reattest', review: digest, updates: ['d'.repeat(64)], ownerId: randomUUID(), epoch: 342,
      registrySdk: { protocol: 1, root, registeredPath: root, revision, imports: 107, tree: '1'.repeat(40),
        framework: 'f'.repeat(40), lock: digest, inputs: digest, stop: randomUUID(), transition: randomUUID(),
        attemptSha256: digest, review: 'e'.repeat(64), release: digest } } };
  const invoke = async (argv = args, answer = () => JSON.stringify({ ok: true, data })) => {
    const program = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} })
      .option('--dry-run', 'Xec global preview');
    registerUpdate(program, { root, progress: line => output.push(JSON.parse(line)), onProgress() {},
      run: async (...input) => {
        const result = await prepare?.(...input);
        if (result !== undefined) return result;
        calls.push(input);
        return answer();
      } });
    await program.parseAsync(argv, { from: 'user' });
  };
  return { calls, output, data, invoke };
}

for (const [mode, argv, extra] of [
  ['one-shot', args, []], ['preview', [...args, '--dry-run'], ['--check']],
  ['global preview', ['--dry-run', ...args], ['--check']],
  ['review', [...args, '--review', digest], ['--review', digest]],
]) test('reattest uses the installed CLI and one evidence scan for ' + mode, async () => {
  const { invoke, calls, output, data } = fixture();
  if (extra.includes('--check')) data.state = 'reviewed';
  await invoke(argv);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), [root, 'omnitron', [...command, ...extra]]);
  assert.ok(calls[0][3].env.PATH.split(path.delimiter).every(p => !p.split(path.sep).includes('node_modules')));
  assert.deepEqual(output, [data]);
});

test('reattest carries full SHA-256 consumer IDs alongside a SHA-1 framework', async () => {
  const { invoke, calls, data, output } = fixture();
  const commit = 'c'.repeat(64);
  data.revision = data.evidence.registrySdk.revision = commit;
  data.evidence.registrySdk.tree = '1'.repeat(64);
  await invoke(args.with(-1, commit));
  assert.deepEqual(calls[0].slice(0, 3), [root, 'omnitron', command.with(-1, commit)]);
  assert.deepEqual(output, [data]);
});

test('invalid revisions, ambiguous stacks and dry-run conflicts issue no command', async () => {
  const { invoke, calls } = fixture();
  for (const argv of [args.with(-1, revision.slice(1)), args.with(-1, '1'.repeat(63)), args.with(-1, 'A'.repeat(64)),
    args.with(4, 'wrong/dev'), [...args, '--review', 'x'],
    [...args, '--dry-run', '--review', digest], ['--dry-run', ...args, '--review', digest], [...args, '--cli', 'untrusted']])
    await assert.rejects(invoke(argv));
  assert.equal(calls.length, 0);
});

for (const [label, change] of [
  ['preview on apply', data => { data.state = 'reviewed'; }],
  ['different review', data => { data.digest = data.evidence.review = 'b'.repeat(64); }],
  ['different revision', data => { data.revision = 'f'.repeat(40); }],
  ['different stack', data => { data.stack = 'project/other'; }],
  ['extra scope', data => { data.stack = 'p/app/dev'; }],
  ['empty membership', data => { data.confirmed.length = 0; }],
  ['duplicate membership', data => { data.confirmed.push('api'); }],
  ['different owner', (_, proof) => { proof.ownerId = 'unknown'; }],
  ['unknown epoch', (_, proof) => { proof.epoch = 0; }],
  ['old binding', (_, proof) => { proof.review = '0'.repeat(64); }],
  ['different predecessor count', (_, proof) => { proof.updates.push(digest); }],
  ['wrong kind', (_, proof) => { proof.kind = 'local-sync'; }],
  ['wrong project', (_, __, sdk) => { sdk.root = path.dirname(root); }],
  ['wrong registration', (_, __, sdk) => { sdk.registeredPath = path.dirname(root); }],
  ['unexpected registry field', (_, __, sdk) => { sdk.extra = null; }],
  ['wrong revision binding', (_, __, sdk) => { sdk.revision = 'f'.repeat(40); }],
  ['mixed Git tree format', (_, __, sdk) => { sdk.tree = '1'.repeat(64); }],
  ['wrong framework format', (_, __, sdk) => { sdk.framework = 'f'.repeat(64); }],
  ['missing lock', (_, __, sdk) => { delete sdk.lock; }],
  ['missing imports', (_, __, sdk) => { sdk.imports = 0; }],
  ['unknown stop', (_, __, sdk) => { sdk.stop = 'unknown'; }],
  ['malformed release', (_, __, sdk) => { sdk.release = 'z'.repeat(64); }],
]) test('rejects unconfirmed reattestation with ' + label, async () => {
  const { invoke, calls, data, output } = fixture();
  change(data, data.evidence, data.evidence.registrySdk);
  await assert.rejects(invoke([...args, '--review', digest]), /Unconfirmed stack reattestation/);
  assert.equal(calls.length, 1);
  assert.deepEqual(output, []);
});

test('an ambiguous exit or failed SDK command never replays a write or prints a success', async () => {
  const { invoke, calls, data, output } = fixture();
  for (const answer of [() => 'invalid', () => JSON.stringify({ ok: false, data }),
    () => { throw Object.assign(Object.create(ReleaseCommandError.prototype), { status: 5,
      stdout: JSON.stringify({ ok: true, data }), stderr: '' }); }]) {
    await assert.rejects(invoke(args, answer));
  }
  assert.equal(calls.length, 3);
  assert.deepEqual(output, []);
});

const reader = 'e'.repeat(40);
const pinned = [...args, '--reader-commit', reader];

async function sealedReader(t, options = {}) {
  const cache = await realpath(await mkdtemp(path.join(tmpdir(), 'reattest-reader-')));
  const previous = process.env.OMNITRON_DEV_CACHE;
  t.after(async () => {
    if (previous === undefined) delete process.env.OMNITRON_DEV_CACHE;
    else process.env.OMNITRON_DEV_CACHE = previous;
    await rm(cache, { recursive: true, force: true });
  });
  process.env.OMNITRON_DEV_CACHE = cache;
  const runtime = path.join(cache, [reader, process.platform, process.arch, process.version].join('-'));
  const node = path.join(runtime, 'node'), dist = path.join(runtime, 'packages/0/dist');
  const cli = path.join(dist, 'cli/omnitron.js');
  const stamp = path.join(dist, 'BUILD.json');
  if (!options.empty) {
    await mkdir(path.dirname(cli), { recursive: true });
    await mkdir(path.join(runtime, 'packages/0/webapp/dist'), { recursive: true });
    await writeFile(node, 'fixture interpreter');
    await writeFile(cli, 'fixture command');
    await writeFile(stamp, JSON.stringify({ commit: reader, dirty: false, ...options.backend }));
    await writeFile(path.join(runtime, 'packages/0/webapp/dist/BUILD.json'),
      JSON.stringify({ commit: reader, dirty: false, ...options.console }));
    await sealRuntimeArtifact(runtime, 1);
  }
  const state = { branch: 'main', gitDir: path.join(root, '.git'), head: reader, status: '', scans: 0, checks: 0 };
  const subject = fixture(async (cwd, exe, argv) => {
    const verify = exe === process.execPath && argv[0] === '--conditions=omnitron-source';
    // The verifier imports the controller through its own package exports.
    assert.equal(cwd, verify ? path.join(root, 'apps/omnitron') : root);
    if (exe === 'git') {
      switch (argv.join(' ')) {
        case 'rev-parse --verify HEAD^{commit}': return state.head;
        case 'branch --show-current': return state.branch;
        case 'rev-parse --absolute-git-dir': return state.gitDir;
        case 'status --porcelain':
          state.checks++;
          await options.checked?.(state, stamp);
          return state.status;
      }
    }
    if (verify) {
      assert.match(argv[4], /from '@omnitron-dev\/omnitron\/runtime-artifact'/);
      assert.equal(argv.at(-1), runtime);
      const manifest = await verifyRuntimeArtifact(runtime);
      state.scans++;
      await options.verified?.(state);
      return JSON.stringify(manifest);
    }
    assert.equal(exe, node, 'only the sealed reader may run');
    return undefined;
  });
  return { ...subject, state, runtime, node, cli };
}

for (const [label, argv, extra] of [
  ['local preview', [...pinned, '--dry-run'], ['--check']],
  ['global preview', ['--dry-run', ...pinned], ['--check']],
  ['explicit review', [...pinned, '--review', digest], ['--review', digest]],
]) test('sealed reader verifies current main and dispatches only SDK reattestation for ' + label, async t => {
  const { invoke, data, state, node, cli, calls, output } = await sealedReader(t);
  if (extra.includes('--check')) data.state = 'reviewed';
  await invoke(argv);
  assert.equal(state.scans, 1);
  assert.equal(state.checks, 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), [root, node, [cli, ...command, ...extra]]);
  assert.ok(calls[0][3].env.PATH.split(path.delimiter).every(p => !p.split(path.sep).includes('node_modules')));
  assert.deepEqual(output, [data]);
});

test('checkout renewal uses only the sealed reader and binds the response to scope, mode and review', async t => {
  const { invoke, node, cli, calls, output } = await sealedReader(t);
  const args = ['update', 'revalidate', 'sample', 'dev', '--reader-commit', reader];
  const command = [cli, '--json', 'stack', 'revalidate', 'sample', 'dev', '--checkout-restart'];
  const data = { protocol: 1, scope: { project: 'sample', stack: 'dev' }, digest, applied: false };
  const answer = () => JSON.stringify({ ok: true, data });
  for (const argv of [args.with(2, 'sample/other'), args.with(5, 'main'), [...args, '--dry-run', '--review', digest],
    ['--dry-run', ...args, '--review', digest], [...args, '--review', 'bad']]) await assert.rejects(invoke(argv, answer));
  assert.equal(calls.length, 0);
  await invoke(args, answer);
  assert.deepEqual(calls[0].slice(0, 3), [root, node, command]);
  const apply = [...args, '--review', digest];
  await assert.rejects(invoke(apply, answer), /Unconfirmed/);
  data.applied = true;
  await invoke(apply, answer);
  assert.deepEqual(calls[2].slice(0, 3), [root, node, [...command, '--review', digest]]);
  data.scope.stack = 'other';
  await assert.rejects(invoke(apply, answer), /Unconfirmed/);
  assert.equal(output.length, 2);
});

test('reader selection requires an exact SHA, explicit mode and absolute development cache', async t => {
  const { invoke, calls, state } = await sealedReader(t);
  for (const argv of [pinned, [...pinned.with(-1, reader.slice(1)), '--dry-run'],
    [...pinned.with(-1, root), '--dry-run'], [...pinned, '--dry-run', '--review', digest],
    [...pinned, '--dry-run', '--cli', 'other'], [...pinned, '--dry-run', '--cache-dir', root]])
    await assert.rejects(invoke(argv));
  delete process.env.OMNITRON_DEV_CACHE;
  await assert.rejects(invoke([...pinned, '--dry-run']), /OMNITRON_DEV_CACHE/);
  process.env.OMNITRON_DEV_CACHE = 'relative';
  await assert.rejects(invoke([...pinned, '--review', digest]), /OMNITRON_DEV_CACHE/);
  assert.equal(state.checks, 0);
  assert.deepEqual(calls, []);
});

for (const [label, change] of [
  ['a different revision', { head: revision }],
  ['a non-main branch', { branch: 'topic' }],
  ['a secondary worktree', { gitDir: path.join(root, '.git/worktrees/topic') }],
  ['uncommitted changes', { status: ' M package.json' }],
]) test('reader refuses ' + label + ' before preparation and again after verification', async t => {
  const { invoke, state, calls } = await sealedReader(t, { verified: current => Object.assign(current, change) });
  const initial = { ...state };
  Object.assign(state, change);
  await assert.rejects(invoke([...pinned, '--dry-run']), /primary main|Commit the local changes/);
  assert.equal(state.scans, 0);
  Object.assign(state, initial);
  await assert.rejects(invoke([...pinned, '--review', digest]), /primary main|Commit the local changes/);
  assert.equal(state.scans, 1);
  assert.deepEqual(calls, []);
});

test('a cache miss rechecks the source before starting the producer', async t => {
  const { invoke, calls } = await sealedReader(t, { empty: true, checked: state => {
    if (state.checks === 2) state.head = revision;
  } });
  await assert.rejects(invoke([...pinned, '--dry-run']), /changed during checkout inspection/);
  assert.deepEqual(calls, []);
});

test('a new clean commit during the final status check invalidates the reader', async t => {
  const { invoke, calls } = await sealedReader(t, { checked: state => {
    if (state.scans) state.head = revision;
  } });
  await assert.rejects(invoke([...pinned, '--review', digest]), /changed during checkout inspection/);
  assert.deepEqual(calls, []);
});

for (const [label, options, reason] of [
  ['dirty CLI stamp', { backend: { dirty: true } }, /different source revision/],
  ['foreign Console stamp', { console: { commit: revision } }, /different source revision/],
  ['changed CLI stamp before dispatch', { checked: async (state, file) => {
    if (state.scans) await writeFile(file, JSON.stringify({ commit: revision, dirty: false }));
  } }, /sealed CLI/],
]) test('no installed fallback for ' + label, async t => {
  const { invoke, calls } = await sealedReader(t, options);
  await assert.rejects(invoke([...pinned, '--review', digest]), reason);
  assert.deepEqual(calls, []);
});

test('a changed archive or redirected cache entry never runs the cached interpreter', async t => {
  const { invoke, cli, runtime, calls } = await sealedReader(t);
  await appendFile(cli, 'modified');
  await assert.rejects(invoke([...pinned, '--dry-run']), /changed after sealing/);
  await rename(runtime, runtime + '.moved');
  await symlink(runtime + '.moved', runtime);
  await assert.rejects(invoke([...pinned, '--dry-run']), /Invalid local runtime cache entry/);
  assert.deepEqual(calls, []);
});

test('the sealed reader rejects a mismatched review without retries', async t => {
  const { invoke, calls, output } = await sealedReader(t);
  await assert.rejects(invoke([...pinned, '--review', 'b'.repeat(64)]), /Unconfirmed stack reattestation/);
  assert.equal(calls.length, 1);
  assert.deepEqual(output, []);
});
