import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { afterEach, expect, it, vi } from 'vitest';
import { ArtifactBuilder } from '../../src/project/artifact-builder.js';
import * as bundle from '../../src/services/bundle-builder.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'omnitron-release-order-'));
  roots.push(root);
  const entries = ['first', 'second', 'third'].map(name => ({ name, script: name + '/dist/main.js' }));
  for (const { name } of entries) {
    await mkdir(path.join(root, name, 'dist'), { recursive: true });
    await writeFile(path.join(root, name, 'package.json'), JSON.stringify({
      name, type: 'module', version: '1.0.0', files: ['dist'],
    }));
    await writeFile(path.join(root, name, 'dist/main.js'), 'export default ' + JSON.stringify(name));
  }
  const builder = new ArtifactBuilder(root, path.join(root, 'out'));
  const compiler = vi.spyOn(builder as unknown as { runBuild(dir: string, name: string): Promise<void> }, 'runBuild');
  const build = () => builder.buildAll(entries, { freshRelease: true, releaseCheckouts: [root] });
  return { root, entries, compiler, build };
}

it('compresses a private snapshot during the next build and keeps archive order and byte identity', async () => {
  const { root, compiler, entries, build } = await fixture();
  const serial = await new ArtifactBuilder(root, path.join(root, 'baseline')).buildAll(entries, {
    releaseCheckouts: [root], skipBuild: true,
  });
  expect(serial.failed).toEqual([]);
  const original = bundle.archiveBundle;
  const trace: string[] = [];
  let resume!: () => void;
  const nextCompiler = new Promise<void>(resolve => { resume = resolve; });
  vi.spyOn(bundle, 'archiveBundle').mockImplementation(async (dir, dest) => {
    const name = path.basename(dest).split('-')[0]!;
    trace.push('pack ' + name);
    if (name === 'first') await nextCompiler;
    const result = await original(dir, dest);
    trace.push('done ' + name);
    return result;
  });
  compiler.mockImplementation(async (_dir, name) => {
    trace.push('compile ' + name);
    if (name === 'second') {
      await writeFile(path.join(root, 'first/dist/main.js'), 'changed after staging');
      resume();
    }
  });
  const { built, failed } = await build();
  expect(failed).toEqual([]);
  expect(built.map(a => a.app)).toEqual(['first', 'second', 'third']);
  expect(trace.indexOf('compile second')).toBeLessThan(trace.indexOf('done first'));
  expect(trace.indexOf('done first')).toBeLessThan(trace.indexOf('pack second'));
  expect(trace.indexOf('done first')).toBeLessThan(trace.indexOf('compile third'));
  expect(built.map(a => a.checksum)).toEqual(serial.built.map(a => a.checksum));
  for (const app of built)
    expect(createHash('sha256').update(await readFile(app.path)).digest('hex')).toBe(app.tarballSha256);
});

it('drains the previous archive and starts no further app when a compiler outcome is unknown', async () => {
  const { compiler, build } = await fixture();
  const error = new ReleaseCommandError('build', 'EXECUTION_OUTCOME_UNKNOWN', '', 'unconfirmed');
  const original = bundle.archiveBundle;
  let done = false;
  vi.spyOn(bundle, 'archiveBundle').mockImplementation(async (dir, file) => {
    const archived = await original(dir, file);
    done = true;
    return archived;
  });
  compiler.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
  await expect(build()).rejects.toBe(error);
  expect(compiler).toHaveBeenCalledTimes(2);
  expect(done).toBe(true);
});

it('reports packing and pre-staging failures in declaration order and still seals later apps', async () => {
  const { compiler, build } = await fixture();
  vi.spyOn(bundle, 'archiveBundle').mockRejectedValueOnce(new Error('tar failed'));
  compiler.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('build failed')).mockResolvedValue(undefined);
  const { failed, built } = await build();
  expect(failed).toEqual([{ app: 'first', error: 'tar failed' }, { app: 'second', error: 'build failed' }]);
  expect(built.map(a => a.app)).toEqual(['third']);
});
