import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { assertRecoveryCheckout, snapshotProbeSource } from './recovery-source.js';
import { gitFor } from './stack.js';

const label = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);

function probePolicy(bytes) {
  const policy = parseStrict(bytes);
  assert.ok(policy?.protocol === 3 && Object.keys(policy).length === 4 &&
    typeof policy.image === 'string' && /^sha256:[a-f0-9]{64}$/.test(policy.image) &&
    Array.isArray(policy.recordSets) && policy.recordSets.length > 0 && policy.recordSets.length <= 32 &&
    policy.recordSets.every(label) && new Set(policy.recordSets).size === policy.recordSets.length &&
    policy.recordSets.includes(policy.replayRecordSet), 'Expected a protocol 3 policy with a protected replay group');
  return policy;
}

export async function checkSyntax(bytes) {
  // Parse a single in-memory source. Do not resolve imports, load project
  // configuration, transpile the program or run any part of the probe.
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  assert.ok(!text.includes('\0'), 'Invalid Xec probe source');
  const { default: ts } = await import('typescript');
  const file = ts.createSourceFile('rehearse-post-write.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const [error] = file.parseDiagnostics;
  if (error) {
    const { line, character } = file.getLineAndCharacterOfPosition(error.start ?? 0);
    throw Error('Invalid TypeScript probe at ' + (line + 1) + ':' + (character + 1) + ' (TS' + error.code + ')');
  }
  assert.ok(file.statements.some(statement => !ts.isEmptyStatement(statement)), 'Empty Xec probe');
}

export async function privateInput(directory, file) {
  assert.ok(file.startsWith(directory + path.sep) && await fs.realpath(file) === file,
    'Use a physical input file inside scratch');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid() &&
      (info.mode & 0o077) === 0 && info.size > 0 && info.size <= 256 * 1024,
    'Expected a private regular QA input of at most 256 KiB');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    assert.equal(bytesRead, info.size, 'QA input size changed');
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

export async function snapshotRecoveryProbe({ project, candidate, policy, source, scratch, dryRun, review }) {
  assertRecoveryCheckout();
  assert.match(candidate, /^[a-f0-9]{40}$/);
  assert.ok(dryRun === true ? review === undefined :
    !dryRun && typeof review === 'string' && /^[a-f0-9]{64}$/.test(review), 'Choose --dry-run or --review');
  const root = path.resolve(project), directory = path.resolve(scratch);
  const policyFile = path.resolve(policy), sourceFile = path.resolve(source);
  assert.ok(root !== directory && !directory.startsWith(root + path.sep) && !root.startsWith(directory + path.sep) &&
    policyFile !== sourceFile, 'Use separate QA files in scratch outside the project');
  const inputs = async () => {
    const info = await fs.lstat(directory);
    assert.ok(await fs.realpath(directory) === directory && info.isDirectory() &&
      info.uid === process.getuid() && (info.mode & 0o777) === 0o700, 'Expected a private scratch directory');
    return [await privateInput(directory, policyFile), await privateInput(directory, sourceFile)];
  };
  const [policyBytes, sourceBytes] = await inputs();
  const settings = probePolicy(policyBytes);
  await checkSyntax(sourceBytes);
  const result = await pinReviewedSource({
    root, directory, candidate, dryRun,
    async verify() {
      const [nextPolicy, nextSource] = await inputs();
      assert.ok(nextPolicy.equals(policyBytes) && nextSource.equals(sourceBytes), 'Reviewed QA inputs changed');
    },
    pin: clean => snapshotProbeSource(root, directory, candidate, policyBytes, sourceBytes, review, clean),
  });
  return { ...settings, ...result };
}

export async function pinReviewedSource({ root, directory, candidate, dryRun, verify, pin }) {
  const run = gitFor({ repository: root });
  const git = (...args) => run('--no-optional-locks', '-c', 'core.fsmonitor=false', ...args);
  const gitDir = path.join(root, '.git');
  const clean = async () => {
    getExecutionSignal()?.throwIfAborted();
    assert.ok(await fs.realpath(root) === root && await fs.realpath(gitDir) === gitDir &&
      await git('rev-parse', '--show-toplevel') === root && await git('rev-parse', '--absolute-git-dir') === gitDir,
    'Use the primary project checkout');
    assert.equal(await git('symbolic-ref', 'HEAD'), 'refs/heads/main', 'Expected the primary main branch');
    assert.ok((await git('ls-files', '-v', '-z')).split('\0').every(row => !row || row.startsWith('H ')),
      'Expected a fully visible candidate index');
    assert.ok(!await git('status', '--porcelain', '--untracked-files=all'), 'Expected a clean candidate');
    assert.equal(await git('rev-parse', 'HEAD'), candidate, 'Candidate revision changed');
    await verify();
  };
  await clean();
  const capture = () => pin(clean);
  if (dryRun) return capture();
  // Serialize with SDK publication while preserving its separate reference.
  const guard = path.join(gitDir, 'sdk-publication');
  await fs.mkdir(guard, { mode: 0o700, recursive: true });
  assert.equal(await fs.realpath(guard), guard);
  return withKernelFileLock(path.join(guard, 'adopt.lock'), capture);
}
