import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { ExecutionEngine } from '@xec-sh/core';
import { localBuildSpace, requireBuildSpace, runBuildPhase, withBuildVolumes } from '../../.xec/local-runtime-space.js';
import { reclaimTurboSpace } from '../../.xec/local-runtime-turbo.js';

const MiB = 1024 ** 2, GiB = 1024 * MiB;
const outer = '/Volumes/Workspace', backing = '/Volumes/Physical';
const cache = outer + '/work/build/mounted-runtime/cache';

// Model mount boundaries without creating images or filling an actual filesystem.
function volumes(t, { platform = 'darwin', configured = true } = {}) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  for (const key of ['OMNITRON_DEV_CACHE_BACKING', 'OMNITRON_DEV_CACHE_RESERVE_MIB', 'TURBO_CACHE_DIR']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  t.after(() => Object.defineProperty(process, 'platform', original));
  Object.defineProperty(process, 'platform', { value: platform });
  if (configured) process.env.OMNITRON_DEV_CACHE_BACKING = backing;
  const images = [];
  const probes = [];
  t.mock.method(ExecutionEngine.prototype, 'execute', async command => {
    const { command: exe, args, shell, adapter, stdin } = command;
    assert.equal(shell, false);
    assert.equal(adapter, 'local');
    probes.push(exe);
    const plist = '<plist>fixture</plist>';
    if (exe === '/usr/bin/hdiutil') {
      assert.deepEqual(args, ['info', '-plist']);
      return { stdout: plist, stderr: '', exitCode: 0 };
    }
    assert.equal(exe, '/usr/bin/plutil');
    assert.deepEqual(args, ['-convert', 'json', '-o', '-', '-']);
    assert.deepEqual(stdin, Buffer.from(plist));
    return { stdout: JSON.stringify({ images }), stderr: '', exitCode: 0 };
  });
  const devices = { '/Volumes': 1, [backing]: 2, [outer]: 3, [cache]: 4 };
  const free = { [cache]: 8 * GiB, [outer]: 3 * GiB, [backing]: 4 * GiB };
  const capacity = { [cache]: 16 * GiB, [outer]: 16 * GiB, [backing]: 16 * GiB };
  const samples = [];
  let evictions = 0;
  const stat = async path => {
    if (path === cache + '/turbo') {
      evictions++;
      throw Object.assign(Error('cache absent'), { code: 'ENOENT' });
    }
    if (devices[path] === null) throw Object.assign(Error('volume absent'), { code: 'ENOENT' });
    assert.ok(Object.hasOwn(devices, path), path);
    return { dev: devices[path], isDirectory: () => true };
  };
  t.mock.method(fs, 'stat', stat);
  t.mock.method(fs, 'lstat', stat);
  t.mock.method(fs, 'realpath', async path => path);
  t.mock.method(fs, 'statfs', async (path, options) => {
    assert.equal(options.bigint, true);
    samples.push(path);
    return { bavail: BigInt(free[path]), blocks: BigInt(capacity[path]), bsize: 1n };
  });
  return { devices, free, samples, capacity, images, probes, evictions: () => evictions };
}

const image = { 'image-path': backing + '/example.sparsebundle', 'system-entities': [{}, { 'mount-point': outer }] };

test('discovers the host of a mounted image once and follows physical pressure across phases', async t => {
  const { images, probes, devices, free } = volumes(t, { configured: false });
  devices[cache] = devices[outer];
  images.push({ 'system-entities': [{ 'mount-point': outer + '-unrelated' }] }, image);
  await withBuildVolumes(cache, async () => {
    const first = await localBuildSpace(cache);
    assert.equal(first.backing, backing);
    assert.deepEqual(first.filesystems.map(row => row.roles), [['cache'], ['backing']]);
    assert.equal(first.sufficient, true);
    free[backing] = GiB;
    await assert.rejects(runBuildPhase(cache, 'build', new AbortController().signal, assert.fail), /on .*Physical/);
  });
  assert.deepEqual(probes, ['/usr/bin/hdiutil', '/usr/bin/plutil']);
});

test('automatically monitors the enclosing image and the physical host of a nested cache', async t => {
  const { images, samples, devices } = volumes(t, { configured: false });
  images.push(image);
  await withBuildVolumes(cache, async verify => {
    assert.equal((await localBuildSpace(cache)).intermediate, outer);
    assert.deepEqual(samples, [cache, backing, outer]);
    devices[backing] = 77;
    await assert.rejects(verify, /device changed/);
  });
});

test('an explicit backing may select another directory on the same physical device only', async t => {
  const { images, devices } = volumes(t);
  const host = backing + '/images';
  images.push({ ...image, 'image-path': host + '/example.sparsebundle' });
  devices[host] = devices[backing];
  await withBuildVolumes(cache, async verify => {
    assert.equal((await localBuildSpace(cache)).backing, backing);
    devices[host] = 8;
    await assert.rejects(verify, /does not match/);
  });
  await assert.rejects(localBuildSpace(cache), /does not match/);
});

test('a malformed or ambiguous attachment cannot silently omit its backing', async t => {
  const { images } = volumes(t);
  images.push({ ...image, 'image-path': 'relative' });
  await assert.rejects(localBuildSpace(cache), /Cannot identify the backing image/);
  images.push(image);
  await assert.rejects(localBuildSpace(cache), /Cannot identify the backing image/);
});

test('an unreadable image inventory fails the build even with an operator override', async t => {
  volumes(t);
  t.mock.method(ExecutionEngine.prototype, 'execute', async () => { throw Error('inventory unavailable'); });
  await assert.rejects(withBuildVolumes(cache, assert.fail), /inventory unavailable/);
});

test('a nested cache still checks the enclosing disk without a backing override', async t => {
  const { free, samples } = volumes(t, { configured: false });
  free[outer] = GiB;
  const space = await localBuildSpace(cache);
  assert.deepEqual(samples, [cache, outer]);
  assert.equal(space.limitedBy, outer);
  assert.equal(space.sufficient, false);
});

test('a nested cache uses the least free of three volumes at every admission', async t => {
  const { free, samples } = volumes(t);
  const initial = await localBuildSpace(cache);
  assert.deepEqual(samples, [cache, backing, outer]);
  assert.equal(new Date(initial.observedAt).toISOString(), initial.observedAt);
  assert.deepEqual(initial, {
    observedAt: initial.observedAt,
    filesystems: [
      { dev: '4', roles: ['cache'], capacityBytes: 16 * GiB, freeBytes: 8 * GiB, reserveBytes: GiB },
      { dev: '3', roles: ['intermediate'], capacityBytes: 16 * GiB, freeBytes: 3 * GiB, reserveBytes: GiB },
      { dev: '2', roles: ['backing'], capacityBytes: 16 * GiB, freeBytes: 4 * GiB, reserveBytes: GiB },
    ],
    cacheFreeBytes: 8 * GiB, backing, backingFreeBytes: 4 * GiB,
    intermediate: outer, intermediateFreeBytes: 3 * GiB, limitedBy: outer, freeBytes: 3 * GiB,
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

test('a shared device appears once with its limiting reading and both roles', async t => {
  const { devices, samples, free } = volumes(t);
  devices[cache] = devices[backing] = devices[outer];
  free[backing] = 2 * GiB;
  const status = await localBuildSpace(cache);
  assert.deepEqual(samples, [cache, backing]);
  assert.deepEqual(status.filesystems, [
    { dev: '3', roles: ['cache', 'backing'], capacityBytes: 16 * GiB, freeBytes: 2 * GiB, reserveBytes: GiB },
  ]);
  assert.equal(status.cacheFreeBytes, 8 * GiB);
  assert.equal(status.backingFreeBytes, 2 * GiB);
  assert.equal(status.sufficient, false);
  free[cache] = GiB;
  assert.equal((await localBuildSpace(cache)).filesystems[0].freeBytes, GiB);
});

test('a capacity above the safe numeric range remains exact and JSON serializable', async t => {
  const { capacity } = volumes(t, { configured: false });
  capacity[cache] = 2n ** 54n + 1n;
  const { filesystems, sufficient } = JSON.parse(JSON.stringify(await localBuildSpace(cache, 'publish')));
  assert.equal(filesystems[0].capacityBytes, '18014398509481985');
  assert.equal(filesystems[0].reserveBytes, 8 * GiB);
  assert.equal(sufficient, true);
});

test('large devices keep 8 GiB throughout a build and charge the working estimate once', async t => {
  const { capacity, free } = volumes(t);
  for (const volume of [cache, outer, backing]) {
    capacity[volume] = 1700 * GiB;
    free[volume] = 10 * GiB;
  }
  for (const [phase, scratch] of Object.entries({ checkout: 2048, install: 1792, build: 1024, seal: 512, publish: 0 })) {
    free[outer] = 8 * GiB + scratch * MiB;
    const space = await localBuildSpace(cache, phase);
    assert.equal(space.reserveBytes, 8 * GiB);
    assert.equal(space.requiredBytes, free[outer]);
    assert.equal(space.sufficient, true);
    free[outer]--;
    assert.equal((await localBuildSpace(cache, phase)).sufficient, false);
  }
  free[outer] = 10 * GiB;
  free[backing] = 4_800_000 * 1024;
  assert.equal((await localBuildSpace(cache)).sufficient, false);
});

test('admission names the volume with least usable headroom even when it has more raw free space', async t => {
  const { capacity, free } = volumes(t);
  capacity[backing] = 256 * GiB;
  free[backing] = 5 * GiB;
  const space = await localBuildSpace(cache);
  assert.equal(space.limitedBy, backing);
  assert.equal(space.requiredBytes, 6 * GiB);
  assert.deepEqual(space.filesystems.map(row => row.reserveBytes), [GiB, GiB, 4 * GiB]);
  assert.throws(() => requireBuildSpace(cache, 'checkout', space), /Physical: 5120 MiB available, 6144 MiB required/);
  free[backing] += GiB;
  assert.equal((await localBuildSpace(cache)).sufficient, true);
});

test('an operator can raise the reserve but cannot lower the default', async t => {
  const { capacity, free, devices } = volumes(t, { configured: false });
  devices[outer] = devices[cache];
  capacity[cache] = 512 * GiB;
  process.env.OMNITRON_DEV_CACHE_RESERVE_MIB = '512';
  assert.equal((await localBuildSpace(cache)).reserveBytes, 8 * GiB);
  process.env.OMNITRON_DEV_CACHE_RESERVE_MIB = '12288';
  free[cache] = 14 * GiB;
  const space = await localBuildSpace(cache);
  assert.equal(space.requiredBytes, 14 * GiB);
  assert.equal(space.sufficient, true);
  for (const value of ['', '0', '-1', '12.5', '12GiB', '1e4', '9007199254740991']) {
    process.env.OMNITRON_DEV_CACHE_RESERVE_MIB = value;
    await assert.rejects(localBuildSpace(cache), /OMNITRON_DEV_CACHE_RESERVE_MIB/);
  }
});

test('Turbo does not chase a backing shortage or add the operator reserve twice', async t => {
  const { free, evictions } = volumes(t);
  process.env.OMNITRON_DEV_CACHE_RESERVE_MIB = '12288';
  const reclaim = () => reclaimTurboSpace(cache, 'a'.repeat(40), new AbortController().signal, assert.fail);
  free[cache] = 14 * GiB;
  await reclaim();
  assert.equal(evictions(), 0);
  free[outer] = free[backing] = free[cache] = 15 * GiB;
  await reclaim();
  assert.equal(evictions(), 0);
  free[cache]--;
  await reclaim();
  assert.equal(evictions(), 1);
});

test('a running checkout keeps its original reserve and stops at pressure on the physical volume', async t => {
  const { free } = volumes(t);
  process.env.OMNITRON_DEV_CACHE_RESERVE_MIB = '2048';
  free[outer] = 4 * GiB;
  t.mock.timers.enable({ apis: ['setInterval'] });
  await assert.rejects(runBuildPhase(cache, 'checkout', new AbortController().signal, async signal => {
    delete process.env.OMNITRON_DEV_CACHE_RESERVE_MIB;
    free[backing] = 2 * GiB;
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false);
    free[backing]--;
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
  }), /checkout on .*Physical: 2047 MiB available, 2048 MiB required/);
});

for (const volume of [cache, outer, backing]) test('rejects a replacement device at ' + volume, async t => {
  const { devices } = volumes(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  await assert.rejects(runBuildPhase(cache, 'build', new AbortController().signal, async signal => {
    devices[volume] = 99;
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
  }), /device changed/);
});

test('missing mounts and nested images that fall back between phases cannot start the next command', async t => {
  const { devices } = volumes(t);
  const signal = new AbortController().signal;
  await assert.rejects(withBuildVolumes(cache, async () => {
    await runBuildPhase(cache, 'install', signal, async () => {});
    devices[cache] = devices[outer];
    await runBuildPhase(cache, 'build', signal, () => assert.fail('continued on enclosing device'));
  }), /device changed/);
  await assert.rejects(runBuildPhase(cache, 'build', signal, async () => {
    devices[backing] = null;
  }), /not mounted at .*Physical/);
});

test('a recovered mount cannot resume the previous build after a failed optional probe', async t => {
  const { devices } = volumes(t);
  const signal = new AbortController().signal;
  await withBuildVolumes(cache, async verify => {
    const original = devices[outer];
    devices[outer] = devices['/Volumes'];
    await assert.rejects(verify(), /not mounted/);
    devices[outer] = original;
    await assert.rejects(runBuildPhase(cache, 'build', signal, () => assert.fail('resumed after remount')), /not mounted/);
  });
  await withBuildVolumes(cache, async verify => verify());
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
  ['physical disk without images', { configured: false }, cache], ['non-Darwin host', { platform: 'linux' }],
]) test('preserves existing measurements for ' + name, async t => {
  const { devices, samples, probes } = volumes(t, options);
  if (shared) devices[outer] = devices[shared];
  const space = await localBuildSpace(cache);
  assert.equal('intermediate' in space, false);
  assert.equal('intermediateFreeBytes' in space, false);
  assert.deepEqual(samples, options.configured === false ? [cache] : [cache, backing]);
  assert.equal(space.freeBytes, (options.configured === false ? 8 : 4) * GiB);
  if (options.platform === 'linux') assert.deepEqual(probes, []);
});
