import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { qualifyInitial } from './initial-distribution.js';

const commit = 'a'.repeat(40), previous = 'b'.repeat(40);
const intent = '11111111-1111-4111-8111-111111111111';
const id = 451, artifact = 'c'.repeat(64);
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'initial-qualification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = (file, value) => fs.writeFile(path.join(root, file), JSON.stringify(value));
  for (const dir of ['packages/0/dist', 'apps/omnitron', 'work/distribution'])
    await fs.mkdir(path.join(root, dir), { recursive: true });
  await write('apps/omnitron/package.json', { version: '1.2.3' });
  await write('packages/0/dist/BUILD.json', { commit: previous, dirty: false });
  const inputs = { commit, previous, readerArtifact: 'd'.repeat(64), root, work: path.join(root, 'work'), localRuntime: root };
  const source = path.join(inputs.work, 'distribution/runtime');
  const state = { sends: 0, transfers: 0, checks: 0, attempt: 1, lost: false, platform: 'linux' };
  const hooks = {
    verify: async () => ({ platform: process.platform, arch: process.arch, nodeVersion: process.version }),
    provider: {
      async native(context, saved, save) {
        assert.equal(context.node, '24.10.0');
        assert.equal(context.previous, previous);
        if (!saved) {
          await save({ intent, workflowCommit: commit });
          state.sends++;
          if (state.lost) throw Error('dispatch reply lost');
        } else assert.equal(saved.intent, intent);
        if (!saved?.runId) await save({ intent, workflowCommit: commit, runId: id });
        else assert.equal(saved.runId, id);
        return { id, attempt: state.attempt, commit, workflowCommit: commit };
      },
      async downloadNative() { state.transfers++; },
      async ci() { state.checks++; },
    },
    async retain({ directory, readerCommit, download }) {
      assert.equal(readerCommit, previous);
      assert.equal(path.join(directory, 'runtime'), source);
      await download(directory);
      await write('work/distribution/NATIVE.json', { commit, previous, node: 'v24.10.0', platform: state.platform,
        arch: 'x64', runtime: artifact, runId: id, attempt: state.attempt });
      return source;
    },
    async published(_, version) { assert.equal(version, '1.2.3'); return { commit }; },
  };
  return { state, inputs, hooks, run: () => qualifyInitial(inputs, hooks), source, write };
}

test('resumes lost dispatch, pins one attempt and rejects a later rerun before download', async t => {
  const { state, run, source } = await fixture(t);
  state.lost = true;
  await assert.rejects(run(), /reply lost/);
  assert.deepEqual(await run(), { source, artifact });
  state.attempt++;
  await assert.rejects(run(), /attempt changed/);
  assert.equal(state.sends, 1);
  assert.equal(state.transfers, 1);
  assert.equal(state.checks, 1);
});

test('does not redispatch after losing the archive transfer or accepting a release', async t => {
  const { state, run, hooks, source } = await fixture(t);
  const download = hooks.provider.downloadNative;
  hooks.provider.downloadNative = async () => { throw Error('transfer interrupted'); };
  await assert.rejects(run(), /transfer interrupted/);
  hooks.provider.downloadNative = download;
  assert.deepEqual(await run(), { source, artifact });
  hooks.published = async () => ({ commit: previous });
  await assert.rejects(run(), /Published release/);
  assert.equal(state.sends, 1);
});

test('checks reader, target, request identity, Linux proof, and cancellation', async t => {
  const { state, run, inputs, hooks, write } = await fixture(t);
  const verify = hooks.verify;
  hooks.verify = async () => ({});
  await assert.rejects(run(), /independently verified/);
  hooks.verify = verify;
  await assert.rejects(qualifyInitial({ ...inputs, previous: commit }, hooks), /distinct/);
  await assert.rejects(qualifyInitial({ ...inputs, signal: AbortSignal.abort() }, hooks), /abort/i);
  assert.equal(state.sends, 0);
  state.platform = 'darwin';
  await assert.rejects(run(), /proof/);
  await assert.rejects(qualifyInitial({ ...inputs, previous: 'e'.repeat(40) }, hooks), /request differs/);
  await write('work/request.json', null);
  await assert.rejects(run(), /request differs/);
  assert.equal(state.sends, 1);
  assert.equal(state.checks, 0);
});

test('concurrent qualification writers cannot both dispatch', async t => {
  const { run, state } = await fixture(t);
  const attempts = await Promise.allSettled([run(), run()]);
  assert.ok(attempts.some(result => result.status === 'fulfilled'));
  assert.equal(state.sends, 1);
});
