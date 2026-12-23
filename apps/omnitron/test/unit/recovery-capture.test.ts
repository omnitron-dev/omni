import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { digest, encoded, parseStrict, type ReplayRequest } from '../../data/operations/recovery-observations.js';
import { exercise } from '../../data/operations/recovery-qualification.js';
import { verifyRecoveryTranscript, type RecoveryQualificationExpected } from '../../src/recovery-review.js';
import { prepareRecoveryCapture } from '../../src/services/recovery-qualification.js';
import { stableJson } from '../../src/shared/canonical-json.js';

const hash = (value: string) => digest(Buffer.from(value));
const runtime = { platform: 'linux', arch: 'x64', executableSha256: hash('node') };
const priorMigrations = { 'main/001': hash('source') };
const verifier = hash('verifier');
const homes: string[] = [];
afterEach(async () => {
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
});

// Replace only the container transport. Challenge, keys, request construction,
// validation and phase hashes all come from the installed worker.
type Request = { phase: string; addedMigrations: string[]; challenge: string; replay?: ReplayRequest };
async function transport(args: string[], { request }: { request?: Request } = {}) {
  if (args[0] === 'image') return encoded({ Id: args.at(-1), Os: 'linux', Architecture: 'amd64' });
  if (args.includes('/runtime.mjs')) return encoded(runtime);
  if (!request) return '';
  const { phase, challenge, replay, addedMigrations } = request;
  const interrupted = phase === 'candidate-partial';
  const history = ['main/001', ...(phase === 'baseline' || interrupted ? [] : addedMigrations)]
    .map(name => ({ name, sha256: hash('compiled ' + name) }));
  const count = phase === 'baseline' ? 1 : ['recovery-write', 'recovery-replay', 'recovery-restart'].includes(phase) ? 3 : 2;
  const records = { items: Object.fromEntries(Array.from({ length: count }, (_, i) => ['item-' + i, hash('value ' + i)])) };
  return encoded({ phase, challenge, history, records, verification: {
    exitCode: 0, checkedMigrations: history.length, historySha256: digest(encoded(history)),
    ...(interrupted && { interruptedMigration: { name: addedMigrations[0], exitCode: 75 } }),
    ...(replay && { replay: { ...replay, recordId: 'item-' + (count - 1), requestSha256: hash(replay.key) } }),
  } });
}

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'capture-')));
  homes.push(home);
  const root = path.join(home, '.omnitron'), store = path.join(root, 'recovery-transcripts');
  const snapshot = path.join(home, 'snapshot'), stage = path.join(snapshot, 'observations.json');
  const inputs = path.join(root, 'recovery-inputs');
  await mkdir(inputs, { recursive: true, mode: 0o700 });
  await mkdir(snapshot, { mode: 0o700 });
  const manifest = encoded({ id: 'before', migrations: priorMigrations, artifacts: [{ app: 'app', sha256: hash('before') }] });
  const incumbent = path.join(inputs, digest(manifest));
  await writeFile(incumbent, manifest, { mode: 0o600 });
  const release = (id: string) => ({ id, commit: hash(id).slice(0, 40), tree: hash('tree ' + id).slice(0, 40),
    manifestSha256: id === 'before' ? digest(manifest) : hash('manifest ' + id),
    artifacts: { app: hash(id) }, staticsIndexSha256: null });
  const expected: RecoveryQualificationExpected = {
    project: 'fixture', stack: 'test', nodeId: 'receiver', addedMigrations: ['main/002'],
    incumbent: release('before'), candidate: release('next'), recovery: release('back'),
    probe: { commit: 'a'.repeat(40), sha256: hash('probe'), image: 'sha256:' + hash('image'),
      runner: 'xec', recordSets: ['items'], replayRecordSet: 'items' },
  };
  const roles = Object.fromEntries(['incumbent', 'candidate', 'recovery'].map(role => [role,
    { root: '/' + role, history: priorMigrations, manifest: { builtWith: { target: runtime } } }]));
  const prepare = () => prepareRecoveryCapture(home, snapshot, expected, verifier);
  const run = async (capture = true) => {
    const worker = await exercise(expected, roles, '/probe.ts', transport, new AbortController().signal,
      capture ? (bytes: Buffer) => writeFile(stage, bytes, { flag: 'wx', mode: 0o600 }) : undefined);
    return { ...worker, protocol: 2, verifier, inputs: hash(stableJson(expected)) };
  };
  return { home, store, stage, expected, incumbent, prepare, run };
}

it('leaves unprovisioned and non-replay runs unchanged', async () => {
  const { store, stage, expected, prepare, run } = await fixture();
  expect(await prepare()).toBeUndefined();
  expect((await run(false)).phases).toHaveLength(10);
  await expect(lstat(store)).rejects.toMatchObject({ code: 'ENOENT' });
  await mkdir(store, { mode: 0o700 });
  delete expected.probe.replayRecordSet;
  expect(await prepare()).toBeUndefined();
  expect((await run()).phases).toHaveLength(10);
  delete expected.probe.runner;
  expect(await prepare()).toBeUndefined();
  expect((await run()).phases).toHaveLength(10);
  await expect(lstat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(store)).toEqual([]);
});

it('publishes one private no-clobber transcript bound to the unchanged public receipt', async () => {
  const { store, expected, prepare, run } = await fixture();
  await mkdir(store, { mode: 0o700 });
  const save = await prepare(), receipt = await run();
  expect(Object.keys(receipt).sort()).toEqual(['challenge', 'inputs', 'phases', 'protocol', 'verifier']);
  expect(JSON.stringify(receipt)).not.toContain('item-');
  await save!(receipt);
  const receiptSha256 = digest(encoded(receipt)), [name] = await readdir(store);
  const file = path.join(store, name!), transcript = await readFile(file), transcriptSha256 = digest(transcript);
  expect(name).toBe(receiptSha256 + '.' + transcriptSha256 + '.json');
  const stat = await lstat(file);
  expect(stat.mode & 0o7777).toBe(0o600);
  expect(stat.nlink).toBe(1);
  expect(parseStrict(transcript)).toMatchObject({ protocol: 1, receipt });
  expect(verifyRecoveryTranscript({ transcript, transcriptSha256, receiptSha256, expected,
    priorMigrations, verifier, challenge: receipt.challenge })).toMatchObject({ phases: 10, replayPairs: 2, deploymentAuthorized: false });
  await expect(save!(receipt)).rejects.toThrow('private transcript capture failed');
  expect(await readdir(store)).toEqual([name]);
  expect(await readFile(file)).toEqual(transcript);
});

it('refuses redirected or public storage and a directory replaced during the run', async () => {
  const { home, store, prepare, run } = await fixture();
  await symlink(home, store);
  await expect(prepare()).rejects.toThrow('private transcript capture failed');
  await rm(store);
  await mkdir(store, { mode: 0o700 });
  await chmod(store, 0o755);
  await expect(prepare()).rejects.toThrow('private transcript capture failed');
  await chmod(store, 0o700);
  const save = await prepare(), receipt = await run();
  await rename(store, store + '-old');
  await mkdir(store, { mode: 0o700 });
  await expect(save!(receipt)).rejects.toThrow('private transcript capture failed');
  expect(await readdir(store)).toEqual([]);
  expect(await readdir(store + '-old')).toEqual([]);
});

it('withholds output on missing pairs, altered receipts, changed incumbent or cancellation', async () => {
  const { store, stage, incumbent, prepare, run } = await fixture();
  await mkdir(store, { mode: 0o700 });
  const save = await prepare(), receipt = await run();
  const refused = /^Recovery qualification: private transcript capture failed$/;
  await expect(save!(receipt, AbortSignal.abort())).rejects.toThrow(refused);
  await expect(save!({ ...receipt, challenge: '0'.repeat(48) })).rejects.toThrow(refused);
  const pairs = await readFile(stage);
  await writeFile(stage, '[]');
  await expect(save!(receipt)).rejects.toThrow(refused);
  await writeFile(stage, pairs);
  await writeFile(incumbent, 'untrusted');
  await expect(save!(receipt)).rejects.toThrow(refused);
  expect(await readdir(store)).toEqual([]);
});
