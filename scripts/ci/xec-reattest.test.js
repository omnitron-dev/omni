import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { command as registerUpdate } from '../../.xec/commands/update.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const root = await realpath(process.cwd());
const revision = 'c'.repeat(40), digest = 'a'.repeat(64);
const args = ['update', 'reattest', '.', '--stack', 'dev', '--revision', revision];
const command = ['--json', 'sdk', 'reattest', '--project-dir', root, '--stack', 'dev', '--revision', revision];

function fixture() {
  const calls = [], output = [];
  const data = { state: 'accepted', digest, stack: 'project/dev', revision, confirmed: ['api', 'worker'],
    evidence: { kind: 'stack-reattest', review: digest, updates: ['d'.repeat(64)], ownerId: randomUUID(), epoch: 342,
      registrySdk: { protocol: 1, root, registeredPath: root, revision, imports: 107, tree: '1'.repeat(40),
        framework: 'f'.repeat(40), lock: digest, inputs: digest, stop: randomUUID(), transition: randomUUID(),
        attemptSha256: digest, review: 'e'.repeat(64), release: digest } } };
  const invoke = async (argv = args, answer = () => JSON.stringify({ ok: true, data })) => {
    const program = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} })
      .option('--dry-run', 'Xec global preview');
    registerUpdate(program, { root, progress: line => output.push(JSON.parse(line)),
      run: async (...input) => { calls.push(input); return answer(); } });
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

test('invalid revisions, ambiguous stacks and dry-run conflicts issue no command', async () => {
  const { invoke, calls } = fixture();
  for (const argv of [args.with(-1, revision.slice(1)), args.with(4, 'wrong/dev'), [...args, '--review', 'x'],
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
