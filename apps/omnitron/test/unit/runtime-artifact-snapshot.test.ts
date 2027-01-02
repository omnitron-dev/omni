import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { reviewRetainedRuntimes } from '../../src/daemon/runtime-update-review.js';
import { inspectRuntimeArtifact, runtimeArtifactDigest, sealRuntimeArtifact, verifyRuntimeArtifact } from '../../src/shared/runtime-artifact.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function sealed() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-snapshot-')); roots.push(root);
  await fs.mkdir(path.join(root, 'files'));
  await fs.writeFile(path.join(root, 'files/a'), 'first');
  await fs.writeFile(path.join(root, 'files/b'), 'other');
  await fs.symlink('files/a', path.join(root, 'linked'));
  const sha256 = await runtimeArtifactDigest(root);
  const manifest = { protocol: 1, sha256, platform: process.platform, arch: process.arch, nodeVersion: process.version, packages: 1 };
  await fs.writeFile(path.join(root, 'RUNTIME.json'), JSON.stringify(manifest));
  return { root, sha256, manifest, entry: path.join(root, 'files/a') };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

function duringRead(entry: string, hold?: Promise<void>, afterClose?: string) {
  const started = gate();
  const closed = gate();
  const open = fs.open.bind(fs);
  const reader = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (afterClose && args[0] === afterClose) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); closed.resolve(); });
    }
    if (args[0] === entry) {
      if (afterClose) await closed.promise;
      started.resolve();
      await hold;
    }
    return handle;
  });
  return { reading: started.promise, reader };
}

it('overlaps rollback bytes with the live review and checks each distinct non-candidate exactly once', async () => {
  const { root, entry, sha256 } = await sealed();
  const second = await sealed();
  await fs.unlink(path.join(second.root, 'RUNTIME.json'));
  await fs.writeFile(second.entry, 'older');
  const other = (await sealRuntimeArtifact(second.root, 1)).sha256;
  const { reading, reader } = duringRead(entry);
  const installed = vi.fn((id: string) => id === sha256 ? root : second.root);
  const stat = vi.spyOn(fs, 'lstat');
  const observed = [{ name: 'app' }];
  const result = await reviewRetainedRuntimes([sha256, sha256, other, 'target'], 'target', installed, async () => {
    await reading;
    expect(stat.mock.calls.filter(([file]) => file === entry)).toHaveLength(1);
    return observed;
  }, () => {});
  expect(result).toBe(observed);
  expect(installed.mock.calls).toEqual([[sha256], [other]]);
  expect(stat.mock.calls.filter(([file]) => file === entry)).toHaveLength(2);
  for (const file of [entry, second.entry]) expect(reader.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
});

it('checks a same-length rewrite after the first batch while the live review is still running', async () => {
  const { root, entry } = await sealed();
  await fs.unlink(path.join(root, 'RUNTIME.json'));
  const fixed = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(entry, fixed, fixed);
  for (let i = 10; i <= 30; i++) await fs.writeFile(path.join(root, 'files/z' + i), 'later');
  const { sha256 } = await sealRuntimeArtifact(root, 1);
  const { reading } = duringRead(path.join(root, 'files/z30'), undefined, entry);
  await expect(reviewRetainedRuntimes([sha256], 'target', () => root, async () => {
    await reading;
    await fs.writeFile(entry, 'wrong');
    await fs.utimes(entry, fixed, fixed);
  }, () => {})).rejects.toThrow('changed after verification: files/a');
});

it('still requires the live review when no separate runtime is retained', async () => {
  const installed = vi.fn(() => { throw Error('unexpected rollback'); });
  const review = vi.fn(async () => { throw Error('watch changed'); });
  await expect(reviewRetainedRuntimes(['target', null, 'target'], 'target', installed, review, () => {}))
    .rejects.toThrow('watch changed');
  expect(installed).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
});

it('rejects replacing the installed name even if both targets have the same sealed content', async () => {
  const prior = await sealed(), substitute = await sealed();
  const link = prior.root + '-selected'; roots.push(link);
  await fs.symlink(prior.root, link, 'dir');
  const { reading } = duringRead(prior.entry);
  await expect(reviewRetainedRuntimes([prior.sha256], 'target', () => link, async () => {
    await reading;
    await fs.unlink(link);
    await fs.symlink(substitute.root, link, 'dir');
  }, () => {})).rejects.toThrow('Rollback runtime path changed');
});

it('drains an in-flight rollback read on SDK refusal before returning the original error', async () => {
  const { root, entry, sha256 } = await sealed();
  const hold = gate(), failure = Error('SDK refused');
  const { reading } = duringRead(entry, hold.promise);
  let settled = false;
  const result = reviewRetainedRuntimes([sha256], 'target', () => root, async () => {
    await reading;
    throw failure;
  }, () => {}).finally(() => { settled = true; });
  const refused = expect(result).rejects.toBe(failure);
  try {
    await reading;
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { hold.resolve(); await refused; }
});

it('refuses a corrupt rollback and still waits for the live reviewer', async () => {
  const { root, entry, sha256 } = await sealed();
  await fs.writeFile(entry, 'wrong');
  const { reading } = duringRead(entry);
  let done = false;
  await expect(reviewRetainedRuntimes([sha256], 'target', () => root, async () => {
    await reading;
    await new Promise(resolve => setTimeout(resolve, 20));
    done = true;
  }, () => {})).rejects.toThrow('changed after sealing');
  expect(done).toBe(true);
});

it('seals in one byte pass and requires independent verification before consumption', async () => {
  const { root, entry, manifest } = await sealed();
  const receipt = path.join(root, 'RUNTIME.json');
  await fs.unlink(receipt);
  const open = vi.spyOn(fs, 'open');
  expect(await sealRuntimeArtifact(root, 1)).toEqual(manifest);
  expect(open.mock.calls.filter(([name]) => name === entry)).toHaveLength(1);
  expect((await fs.lstat(receipt)).mode & 0o077).toBe(0);
  expect(await verifyRuntimeArtifact(root, manifest.sha256)).toEqual(manifest);
  expect(open.mock.calls.filter(([name]) => name === entry)).toHaveLength(2);
  await fs.writeFile(entry, 'wrong');
  await expect(verifyRuntimeArtifact(root, manifest.sha256)).rejects.toThrow(/changed after sealing/);
});

it('never overwrites a previous manifest or follows its replacement link', async () => {
  const { root, entry } = await sealed();
  const receipt = path.join(root, 'RUNTIME.json');
  await expect(sealRuntimeArtifact(root, 1)).rejects.toMatchObject({ code: 'EEXIST' });
  await fs.unlink(receipt);
  await fs.symlink('files/a', receipt);
  await expect(sealRuntimeArtifact(root, 1)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(entry, 'utf8')).toBe('first');
});

it('refuses a writable build root before creating the reserved manifest', async () => {
  const { root } = await sealed();
  const receipt = path.join(root, 'RUNTIME.json');
  await fs.unlink(receipt);
  await fs.chmod(root, 0o777);
  await expect(sealRuntimeArtifact(root, 1)).rejects.toThrow(/controlled by the producer/);
  await expect(fs.lstat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preserves protocol 1 bytes and reuses a proof without reading file contents again', async () => {
  const fixture = await sealed();
  expect(await runtimeArtifactDigest(fixture.root)).toBe(fixture.sha256);
  const proof = await inspectRuntimeArtifact(fixture.root, fixture.sha256);
  expect(proof.manifest).toEqual(fixture.manifest);
  const open = vi.spyOn(fs, 'open'), read = vi.spyOn(fs, 'readFile');
  await proof.assertUnchanged(); await proof.assertUnchanged();
  expect(open).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
});

it('checks each payload name once before opening and once after the full digest on admission', async () => {
  const { root, sha256, entry } = await sealed();
  const stat = vi.spyOn(fs, 'lstat'), open = vi.spyOn(fs, 'open');
  const proof = await inspectRuntimeArtifact(root, sha256);
  expect(stat.mock.calls.filter(([name]) => name === entry)).toHaveLength(2);
  expect(open.mock.calls.filter(([name]) => name === entry)).toHaveLength(1);
  await proof.assertUnchanged();
  expect(stat.mock.calls.filter(([name]) => name === entry)).toHaveLength(3);
  expect(open.mock.calls.filter(([name]) => name === entry)).toHaveLength(1);
});

it('rejects a same-size rewrite of the first batch after the final batch opens', async () => {
  const { root, entry } = await sealed();
  await fs.unlink(path.join(root, 'RUNTIME.json'));
  for (let i = 0; i < 20; i++) await fs.writeFile(path.join(root, 'files', 'z' + String(i).padStart(2, '0')), 'tail');
  const fixed = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(entry, fixed, fixed);
  const manifest = await sealRuntimeArtifact(root, 1);
  const hold = gate();
  const { reading } = duringRead(path.join(root, 'files/z19'), hold.promise, entry);
  const audit = inspectRuntimeArtifact(root, manifest.sha256);
  try {
    await reading;
    await fs.writeFile(entry, 'wrong');
    await fs.utimes(entry, fixed, fixed);
  } finally { hold.resolve(); }
  await expect(audit).rejects.toThrow('changed after verification: files/a');
});

it('estimates full allocation on a different volume without another directory or byte walk', async () => {
  const { root, entry } = await sealed();
  await fs.unlink(path.join(root, 'RUNTIME.json'));
  await fs.writeFile(entry, Buffer.alloc(4097));
  await sealRuntimeArtifact(root, 1);
  const proof = await inspectRuntimeArtifact(root);
  const stat = vi.spyOn(fs, 'lstat'), read = vi.spyOn(fs, 'readFile'), walk = vi.spyOn(fs, 'readdir');
  // Two directories, the manifest, a link and two files, one spanning two 4 KiB blocks.
  expect(proof.copyBytes(4096n)).toBe(7n * 4096n);
  expect(proof.copyBytes(8192n)).toBe(6n * 8192n);
  expect(() => proof.copyBytes(0n)).toThrow('block size');
  expect(stat).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(walk).not.toHaveBeenCalled();
});

it('preserves the protocol byte order across directories, executable files, links and streamed files', async () => {
  const { root } = await sealed();
  await fs.mkdir(path.join(root, 'files/nested'));
  await fs.writeFile(path.join(root, 'files/nested/z'), 'nested');
  await fs.writeFile(path.join(root, 'files-last'), 'executable', { mode: 0o700 });
  const large = Buffer.alloc(256 * 1024 + 1, 0x5a);
  await fs.writeFile(path.join(root, 'stream'), large);
  // A complete-path sort would put files-last before files/a. Protocol 1 visits the directory first.
  const expected = createHash('sha256');
  const file = (relative: string, executable: number, contents: string | Buffer) => {
    expected.update(['file', relative, String(executable), ''].join('\0'));
    expected.update(contents); expected.update('\0');
  };
  file('files/a', 0, 'first'); file('files/b', 0, 'other'); file('files/nested/z', 0, 'nested');
  file('files-last', 0o100, 'executable');
  expected.update(['link', 'linked', 'files/a', ''].join('\0'));
  file('stream', 0, large);
  expect(await runtimeArtifactDigest(root)).toBe(expected.digest('hex'));
});

it('keeps at most 16 metadata readers busy past a stalled sibling and preserves digest order', async () => {
  const { root } = await sealed();
  const file = (n: number) => path.join(root, 'files', 'z' + String(n).padStart(2, '0'));
  for (let n = 0; n < 48; n++) await fs.writeFile(file(n), String(n));
  const expected = await runtimeArtifactDigest(root);
  const stat = fs.lstat.bind(fs), last = gate(), release = gate();
  let active = 0, maximum = 0;
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    active++;
    maximum = Math.max(maximum, active);
    try {
      if (args[0] === file(0)) await release.promise;
      if (args[0] === file(47)) last.resolve();
      return await stat(...args);
    } finally { active--; }
  });
  const audit = runtimeArtifactDigest(root);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([last.promise, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(Error('An idle metadata reader waited for the first batch')), 2000);
    })]);
  } finally {
    clearTimeout(timeout);
    release.resolve();
    expect(await audit).toBe(expected);
  }
  expect(maximum).toBe(16);
  expect(active).toBe(0);
});

it('drains metadata readers and prioritises an earlier failure without opening any payload', async () => {
  const { root } = await sealed();
  const file = (n: number) => path.join(root, 'files', 'z' + String(n).padStart(2, '0'));
  for (let n = 0; n < 48; n++) await fs.writeFile(file(n), String(n));
  const stat = fs.lstat.bind(fs), open = vi.spyOn(fs, 'open'), failed = gate();
  const errors: string[] = [];
  let active = 0;
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    active++;
    try {
      if (args[0] === file(17)) { errors.push('later'); failed.resolve(); throw Error('later metadata'); }
      if (args[0] === file(0)) { await failed.promise; errors.push('earlier'); throw Error('earlier metadata'); }
      return await stat(...args);
    } finally { active--; }
  });
  const deadline = setTimeout(failed.resolve, 2000);
  try {
    await expect(runtimeArtifactDigest(root)).rejects.toThrow('earlier metadata');
    expect(errors).toEqual(['later', 'earlier']);
    expect(active).toBe(0);
    expect(open).not.toHaveBeenCalled();
  } finally { clearTimeout(deadline); }
});

it('overlaps small-file reads with a bounded number of open descriptors', async () => {
  const { root } = await sealed();
  for (let index = 0; index < 24; index++) await fs.writeFile(path.join(root, 'files', `extra-${index}`), Buffer.alloc(32 * 1024));
  const original = fs.open.bind(fs);
  let active = 0, maximum = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args), close = handle.close.bind(handle);
    active++; maximum = Math.max(maximum, active);
    vi.spyOn(handle, 'close').mockImplementation(async () => { try { await close(); } finally { active--; } });
    return handle;
  });
  await runtimeArtifactDigest(root);
  expect(maximum).toBeGreaterThan(1);
  expect(maximum).toBeLessThanOrEqual(16);
  expect(active).toBe(0);
});

it('keeps reading beyond a stalled batch without changing protocol 1 bytes', async () => {
  const { root, entry } = await sealed();
  const file = (index: number) => path.join(root, 'files', 'z' + String(index).padStart(3, '0'));
  for (let index = 0; index < 65; index++) await fs.writeFile(file(index), String(index));
  const expected = await runtimeArtifactDigest(root);
  const open = fs.open.bind(fs), last = gate(), release = gate();
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === entry) await release.promise;
    if (args[0] === file(64)) last.resolve();
    return handle;
  });
  const audit = runtimeArtifactDigest(root);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([last.promise, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(Error('An idle reader waited for the first batch')), 5000);
    })]);
  } finally {
    clearTimeout(timeout);
    release.resolve();
    expect(await audit).toBe(expected);
  }
});

it('drains readers and reports the first protocol batch even if a later read fails first', async () => {
  const { root, entry } = await sealed();
  const later = path.join(root, 'files/z19');
  for (let i = 0; i < 20; i++) await fs.writeFile(path.join(root, 'files/z' + String(i).padStart(2, '0')), 'tail');
  const open = fs.open.bind(fs), failed = gate();
  const handles = new Set<Awaited<ReturnType<typeof fs.open>>>();
  const errors: string[] = [];
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    handles.add(handle);
    if (args[0] === later) vi.spyOn(handle, 'read').mockImplementation(async () => {
      errors.push('later');
      failed.resolve();
      throw Error('later batch');
    });
    if (args[0] === entry) vi.spyOn(handle, 'read').mockImplementation(async () => {
      await failed.promise;
      errors.push('earlier');
      throw Error('earlier batch');
    });
    return handle;
  });
  const deadline = setTimeout(failed.resolve, 5000);
  try {
    await expect(runtimeArtifactDigest(root)).rejects.toThrow('earlier batch');
    expect(errors).toEqual(['later', 'earlier']);
    expect([...handles].every(handle => handle.fd === -1)).toBe(true);
  } finally { clearTimeout(deadline); }
});

it('preserves the failure of an earlier streamed entry over a later prefetched error', async () => {
  const { root, entry } = await sealed();
  await fs.writeFile(entry, Buffer.alloc(256 * 1024 + 1));
  for (let i = 0; i < 20; i++) await fs.writeFile(path.join(root, 'files/z' + String(i).padStart(2, '0')), 'tail');
  const open = fs.open.bind(fs);
  const failed: string[] = [];
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === path.join(root, 'files/z19')) { failed.push('later'); throw Error('small payload'); }
    if (args[0] === entry) { failed.push('earlier'); throw Error('large payload'); }
    return open(...args);
  });
  await expect(runtimeArtifactDigest(root)).rejects.toThrow('large payload');
  expect(failed).toEqual(['later', 'earlier']);
});

it('bounds buffered payload even when more readers could start', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-window-')); roots.push(root);
  const file = (index: number) => path.join(root, String(index).padStart(2, '0'));
  const full = Buffer.alloc(256 * 1024, 7);
  for (let i = 0; i < 16; i++) await fs.writeFile(file(i), full);
  await fs.writeFile(file(16), 'another batch');
  const open = fs.open.bind(fs);
  let consumed = 0, beforeNext = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === file(16)) beforeNext = consumed;
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); consumed++; });
    return handle;
  });
  await runtimeArtifactDigest(root);
  expect(beforeNext).toBe(16);
  expect(consumed).toBe(17);
});

it('settles all prefetched reads and closes their descriptors before rejecting an audit', async () => {
  const { root, entry } = await sealed(), original = fs.open.bind(fs);
  for (let index = 0; index < 16; index++) await fs.writeFile(path.join(root, 'files', `extra-${index}`), 'other');
  let active = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args), close = handle.close.bind(handle);
    active++;
    vi.spyOn(handle, 'close').mockImplementation(async () => { try { await close(); } finally { active--; } });
    if (args[0] === entry) vi.spyOn(handle, 'read').mockRejectedValue(new Error('injected read failure'));
    return handle;
  });
  await expect(runtimeArtifactDigest(root)).rejects.toThrow('injected read failure');
  expect(active).toBe(0);
});

const changes: Record<string, (root: string) => Promise<unknown>> = {
  addition: root => fs.writeFile(path.join(root, 'files/new'), 'added'),
  deletion: root => fs.unlink(path.join(root, 'files/b')),
  'same-size write with restored mtime': async root => {
    const file = path.join(root, 'files/a'), before = await fs.stat(file);
    await fs.writeFile(file, 'wrong'); await fs.utimes(file, before.atime, before.mtime);
  },
  'restored original bytes': async root => {
    const file = path.join(root, 'files/a');
    await fs.writeFile(file, 'wrong'); await fs.writeFile(file, 'first');
  },
  'internal symlink replacement': async root => {
    const file = path.join(root, 'linked');
    await fs.unlink(file); await fs.symlink('files/b', file);
  },
  'external symlink replacement': async root => {
    const file = path.join(root, 'linked');
    await fs.unlink(file); await fs.symlink(os.tmpdir(), file);
  },
  'executable permission change': root => fs.chmod(path.join(root, 'files/a'), 0o700),
  'world-writable permission': root => fs.chmod(path.join(root, 'files/a'), 0o666),
  'directory permission': root => fs.chmod(path.join(root, 'files'), 0o777),
  'manifest rewrite': root => fs.appendFile(path.join(root, 'RUNTIME.json'), ' '),
};
for (const [name, change] of Object.entries(changes)) {
  it('invalidates the operation after ' + name, async () => {
    const { root } = await sealed(), proof = await inspectRuntimeArtifact(root);
    await change(root);
    await expect(proof.assertUnchanged()).rejects.toThrow(/Runtime/);
    await expect(proof.assertUnchanged()).rejects.toThrow('invalidated');
  });
}

for (const name of ['external symlink replacement', 'world-writable permission', 'directory permission']) {
  it('refuses unsafe producer input before publication: ' + name, async () => {
    const { root } = await sealed();
    await fs.unlink(path.join(root, 'RUNTIME.json'));
    await changes[name]!(root);
    await expect(sealRuntimeArtifact(root, 1)).rejects.toThrow(/escapes|writable/);
    await expect(verifyRuntimeArtifact(root)).rejects.toThrow();
  });
}

it('checks real ownership at every reuse', async () => {
  const { root } = await sealed(), proof = await inspectRuntimeArtifact(root);
  vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
  await expect(proof.assertUnchanged()).rejects.toThrow('belongs to another user');
});

it('pins physical root identity even when the replacement contains identical bytes', async () => {
  const { root } = await sealed(), proof = await inspectRuntimeArtifact(root);
  const original = root + '-original'; roots.push(original);
  await fs.rename(root, original); await fs.cp(original, root, { recursive: true, verbatimSymlinks: true });
  await expect(proof.assertUnchanged()).rejects.toThrow('changed after verification');
});

it('preserves the process-birth boundary and rejects a later rewrite', async () => {
  const { root, entry, sha256 } = await sealed(), birth = Date.now() + 10;
  const proof = await inspectRuntimeArtifact(root, sha256, birth);
  await proof.assertUnchanged();
  await new Promise(resolve => setTimeout(resolve, 15));
  await fs.writeFile(entry, 'first');
  await expect(proof.assertUnchanged()).rejects.toThrow('changed after process startup');
  await expect(verifyRuntimeArtifact(root, sha256, birth)).rejects.toThrow('changed after process startup');
});


it('rejects a change to an earlier file while hashing later entries', async () => {
  const { root, entry } = await sealed(), open = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === path.join(root, 'files/b')) await fs.writeFile(entry, 'wrong');
    return handle;
  });
  // Concurrent reads can detect the mutation while reading, before the final snapshot check.
  await expect(inspectRuntimeArtifact(root)).rejects.toThrow(/Runtime entry changed (after|during|while)/);
});
