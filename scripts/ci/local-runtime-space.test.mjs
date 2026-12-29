import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { localBuildSpace, requireBuildSpace, runBuildPhase } from '../../.xec/local-runtime-space.js';

const MiB = 1024 ** 2, GiB = 1024 * MiB;
const outer = '/Volumes/Workspace', backing = '/Volumes/Physical';
const cache = outer + '/work/build/mounted-runtime/cache';

// Model mount boundaries without creating images or filling an actual filesystem.
function volumes(t, { platform = 'darwin', configured = true } = {}) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  const saved = process.env.OMNITRON_DEV_CACHE_BACKING;
  t.after(() => {
    Object.defineProperty(process, 'platform', original);
    if (saved === undefined) delete process.env.OMNITRON_DEV_CACHE_BACKING;
    else process.env.OMNITRON_DEV_CACHE_BACKING = saved;
  });
  Object.defineProperty(process, 'platform', { value: platform });
  if (configured) process.env.OMNITRON_DEV_CACHE_BACKING = backing;
  else delete process.env.OMNITRON_DEV_CACHE_BACKING;
  const devices = { '/Volumes': 1, [backing]: 2, [outer]: 3, [cache]: 4 };
  const free = { [cache]: 8 * GiB, [outer]: 3 * GiB, [backing]: 4 * GiB };
  const samples = [];
  const stat = async path => {
    assert.ok(Object.hasOwn(devices, path), path);
    return { dev: devices[path], isDirectory: () => true };
  };
  t.mock.method(fs, 'stat', stat);
  t.mock.method(fs, 'lstat', stat);
  t.mock.method(fs, 'realpath', async path => path);
  t.mock.method(fs, 'statfs', async (path, options) => {
    assert.equal(options.bigint, true);
    samples.push(path);
    return { bavail: BigInt(free[path]), blocks: BigInt(16 * GiB), bsize: 1n };
  });
  return { devices, free, samples };
}

test('a nested cache uses the least free of three volumes at every admission', async t => {
  const { free } = volumes(t);
  assert.deepEqual(await localBuildSpace(cache), {
    cacheFreeBytes: 8 * GiB, backing, backingFreeBytes: 4 * GiB,
    intermediate: outer, intermediateFreeBytes: 3 * GiB, freeBytes: 3 * GiB,
    reserveBytes: GiB, requiredBytes: 3 * GiB, sufficient: true,
  });
  free[outer] = 128 * MiB;
  const space = await localBuildSpace(cache);
  assert.equal(space.freeBytes, free[outer]);
  assert.throws(() => requireBuildSpace(cache, 'checkout', space),
    error => error.message.includes('on ' + outer + ': 128 MiB available, 3072 MiB required') &&
      error.message.includes('intermediate volume'));
  for (const path of [backing, cache]) {
    free[path] = 64 * MiB;
    await assert.rejects(runBuildPhase(cache, 'build', new AbortController().signal, () => assert.fail('started producer')),
      error => error.message.includes('on ' + path + ': 64 MiB available'));
    free[path] = 4 * GiB;
  }
});

test('intermediate pressure cancels a running producer at the reserve threshold', async t => {
  const { free } = volumes(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  await assert.rejects(runBuildPhase(cache, 'install', new AbortController().signal, async signal => {
    free[outer] = GiB - 1;
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
  }), error => error.message.includes('install on ' + outer + ': 1023 MiB available, 1024 MiB required'));
});

test('an unmounted or unreadable parent cannot be ignored', async t => {
  const { free, devices } = volumes(t);
  free[outer] = -1;
  await assert.rejects(localBuildSpace(cache), /Cannot determine available space on \/Volumes\/Workspace/);
  devices[outer] = devices['/Volumes'];
  await assert.rejects(localBuildSpace(cache), /not mounted at \/Volumes\/Workspace/);
});

for (const [name, options, shared] of [
  ['ordinary cache', {}, cache], ['parent already measured as backing', {}, backing],
  ['no backing configured', { configured: false }], ['non-Darwin host', { platform: 'linux' }],
]) test('preserves existing measurements for ' + name, async t => {
  const { devices, samples } = volumes(t, options);
  if (shared) devices[outer] = devices[shared];
  const space = await localBuildSpace(cache);
  assert.equal('intermediate' in space, false);
  assert.equal('intermediateFreeBytes' in space, false);
  assert.deepEqual(samples, options.configured === false ? [cache] : [cache, backing]);
  assert.equal(space.freeBytes, (options.configured === false ? 8 : 4) * GiB);
});
