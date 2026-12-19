import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { type FileHandle } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writePortableArchive } from '../../src/release/portable-archive.js';
import { FILE_LIMITS, FileNode } from '../../src/files/file-node.js';
import { FilesRpcService, verifiedReleasePublication } from '../../src/files/files.rpc-service.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { MemoryFileStore } from '../helpers/memory-file-store.js';
import type { FileArchiveStatus, FileEntry, FileUpload, FileChunk, FileTransfer } from '../../src/shared/dto/files.js';
let base: string, sourceRoot: string, targetRoot: string, source: FileNode, target: FileNode, store: MemoryFileStore;
const actor = 'alice';
async function wait<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let count = 0; count < 1000; count++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Operation did not finish');
}
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(tmpdir(), 'file-archives-'));
  sourceRoot = path.join(base, 'source');
  targetRoot = path.join(base, 'target');
  await fs.mkdir(sourceRoot);
  await fs.mkdir(targetRoot);
  await fs.mkdir(path.join(sourceRoot, 'project'));
  await fs.mkdir(path.join(sourceRoot, 'project/empty'));
  await fs.writeFile(path.join(sourceRoot, 'project/data.txt'), 'archive contents');
  source = new FileNode(
    [{ id: 'work', label: 'Source', path: sourceRoot }],
    new MemoryFileStore(),
    path.join(base, 'cache')
  );
  store = new MemoryFileStore();
  target = new FileNode([{ id: 'work', label: 'Target', path: targetRoot }], store, path.join(base, 'target-cache'));
});
afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});
async function prepare(): Promise<FileArchiveStatus> {
  const entry = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry,
    id = randomUUID();
  await source.invoke(actor, {
    op: 'prepareArchive',
    id,
    rootId: 'work',
    path: 'project',
    version: entry.version,
    format: 'tar',
  });
  const status = await wait(
    () => source.invoke(actor, { op: 'archiveStatus', id }) as Promise<FileArchiveStatus>,
    (value) => value.state !== 'preparing'
  );
  expect(status.state, status.error).toBe('ready');
  return status;
}
async function receive(status: FileArchiveStatus, checksum?: string): Promise<string> {
  const id = randomUUID();
  await target.invoke(actor, {
    op: 'beginArchiveWrite',
    id,
    rootId: 'work',
    path: 'copy',
    size: status.file!.size,
    format: 'tar',
    manifest: status.manifest!,
    sha256: checksum ?? status.file!.version,
  });
  let offset = 0;
  while (offset < status.file!.size) {
    const chunk = (await source.invoke(actor, {
      op: 'readArchive',
      id: status.id,
      version: status.file!.version,
      offset,
    })) as FileChunk;
    const upload = (await target.invoke(actor, {
      op: 'writeChunk',
      id,
      offset,
      data: chunk.data,
      sha256: chunk.sha256,
    })) as FileUpload;
    offset = upload.offset;
  }
  return id;
}
async function commit(id: string): Promise<FileUpload> {
  await target.invoke(actor, { op: 'commitWrite', id });
  return wait(
    () => target.invoke(actor, { op: 'writeStatus', id }) as Promise<FileUpload>,
    (value) => value.state !== 'committing'
  );
}
function conflictOnPublication(id: string): void {
  const original = store.kvSetSync.bind(store);
  let injected = false;
  store.kvSetSync = (key, value) => {
    original(key, value);
    if (
      !injected &&
      key === `files:upload:${id}` &&
      (value as { archive?: { directories?: unknown } }).archive?.directories
    ) {
      injected = true;
      writeFileSync(path.join(targetRoot, 'copy/data.txt'), 'external');
    }
  };
}
describe('archive source snapshots and durable directory publication', () => {
  it('bounds file sync batches and syncs each published directory after its children', async () => {
    const count = 17;
    for (let i = 1; i < count; i++) await fs.writeFile(path.join(sourceRoot, 'project', 'part-' + i), String(i));
    const id = await receive(await prepare());
    const open = fs.open.bind(fs);
    let active = 0;
    let peak = 0;
    let files = 0;
    const rootSyncs: number[] = [];
    const privateSyncs: number[] = [];
    const published = path.join(await fs.realpath(targetRoot), 'copy');
    const opening = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const name = String(args[0]);
      if (name === published || name.includes(id + '.tree/project')) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (name === published) rootSyncs.push(files);
          else if (name.endsWith('/project') || name.endsWith('/empty')) privateSyncs.push(files);
          else files++;
          peak = Math.max(peak, ++active);
          try {
            await sync();
          } finally {
            active--;
          }
        };
      }
      return handle;
    });
    try {
      expect(await commit(id)).toMatchObject({ state: 'complete', publication: 'complete' });
    } finally {
      opening.mockRestore();
    }
    expect(active).toBe(0);
    expect(files).toBe(count * 2);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(privateSyncs).toEqual([count, count]);
    // One child directory reservation, then the final directory sync.
    expect(rootSyncs).toEqual([count, count * 2]);
  });
  it.each(['restoring', 'publishing'])('drains failed syncs while %s and replays owned links', async (phase) => {
    await fs.writeFile(path.join(sourceRoot, 'project/a.txt'), 'sibling');
    const id = await receive(await prepare());
    const open = fs.open.bind(fs);
    const handles: FileHandle[] = [];
    let attempts = 0;
    const opening = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const name = String(args[0]);
      if (name.includes(id + '.tree/project/')) {
        handles.push(handle);
        if (name.endsWith('/data.txt')) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            if (++attempts === (phase === 'restoring' ? 1 : 2)) throw new Error('injected sync failure');
            await sync();
          };
        }
      }
      return handle;
    });
    try {
      const result = await commit(id);
      expect(result).toMatchObject({ state: 'failed', error: expect.stringContaining('injected sync failure') });
      expect(result.publication).toBe(phase === 'publishing' ? 'partial' : undefined);
      expect(handles.every(handle => handle.fd === -1)).toBe(true);
    } finally {
      opening.mockRestore();
    }
    if (phase === 'restoring') {
      await expect(fs.stat(path.join(targetRoot, 'copy'))).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      // Model a crash that retained only one link before the directory was synced.
      await fs.unlink(path.join(targetRoot, 'copy/a.txt'));
    }
    target = new FileNode([{ id: 'work', label: 'Target', path: targetRoot }], store, path.join(base, 'target-cache'));
    expect(await commit(id)).toMatchObject({ state: 'complete', publication: 'complete' });
    expect(await fs.readFile(path.join(targetRoot, 'copy/a.txt'), 'utf8')).toBe('sibling');
    expect(await fs.readFile(path.join(targetRoot, 'copy/data.txt'), 'utf8')).toBe('archive contents');
  });
  it('snapshots one version, transfers checked chunks and restores empty directories', async () => {
    const prepared = await prepare();
    expect(prepared.preparedBytes).toBe(16);
    expect(prepared.manifest?.entries.map((entry) => entry.path)).toEqual([
      'project',
      'project/data.txt',
      'project/empty',
    ]);
    await fs.writeFile(path.join(sourceRoot, 'project/data.txt'), 'a newer version');
    const id = await receive(prepared);
    expect(await commit(id)).toMatchObject({
      state: 'complete',
      publication: 'complete',
      restoredBytes: 16,
      sha256: prepared.file!.version,
    });
    expect(await fs.readFile(path.join(targetRoot, 'copy/data.txt'), 'utf8')).toBe('archive contents');
    expect((await fs.stat(path.join(targetRoot, 'copy/empty'))).isDirectory()).toBe(true);
    await target.invoke(actor, { op: 'acknowledgeWrite', id });
    await source.invoke(actor, { op: 'releaseArchive', id: prepared.id });
    expect(await fs.readdir(path.join(base, 'cache'))).toEqual([]);
  });
  it('denies exported/protected roots and symlink trees', async () => {
    const root = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: '' })) as FileEntry;
    await expect(
      source.invoke(actor, {
        op: 'prepareArchive',
        id: randomUUID(),
        rootId: 'work',
        path: '',
        version: root.version,
        format: 'tar',
      })
    ).rejects.toThrow();
    const protectedNode = new FileNode(
      [{ id: 'work', label: 'Source', path: sourceRoot, protectedPaths: ['project'] }],
      new MemoryFileStore(),
      path.join(base, 'private-cache')
    );
    const project = (await protectedNode.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry;
    await expect(
      protectedNode.invoke(actor, {
        op: 'prepareArchive',
        id: randomUUID(),
        rootId: 'work',
        path: 'project',
        version: project.version,
        format: 'tar',
      })
    ).rejects.toThrow();
    await fs.symlink('/etc', path.join(sourceRoot, 'project/link'));
    const current = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry,
      id = randomUUID();
    await source.invoke(actor, {
      op: 'prepareArchive',
      id,
      rootId: 'work',
      path: 'project',
      version: current.version,
      format: 'tar',
    });
    const result = await wait(
      () => source.invoke(actor, { op: 'archiveStatus', id }) as Promise<FileArchiveStatus>,
      (value) => value.state !== 'preparing'
    );
    expect(result.state).toBe('failed');
    expect(result.error).toMatch(/links|Symbolic/);
  });
  it('binds snapshots to their actor and detects private payload mutation', async () => {
    const prepared = await prepare();
    await expect(
      source.invoke('bob', { op: 'readArchive', id: prepared.id, version: prepared.file!.version, offset: 0 })
    ).rejects.toThrow(/identity/);
    await fs.appendFile(path.join(base, 'cache', prepared.id, 'payload'), 'tamper');
    await expect(source.invoke(actor, { op: 'archiveStatus', id: prepared.id })).rejects.toThrow(/changed/);
  });
  it('rejects archive checksum mismatch before publication and permits safe cancellation', async () => {
    const id = await receive(await prepare(), '0'.repeat(64));
    expect(await commit(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('SHA-256') });
    await expect(fs.stat(path.join(targetRoot, 'copy'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await target.invoke(actor, { op: 'abortWrite', id })).toMatchObject({ state: 'aborted' });
  });
  it('never replaces a destination created after admission', async () => {
    const id = await receive(await prepare());
    await fs.mkdir(path.join(targetRoot, 'copy'));
    await fs.writeFile(path.join(targetRoot, 'copy/existing'), 'keep');
    expect((await commit(id)).state).toBe('failed');
    expect(await fs.readFile(path.join(targetRoot, 'copy/existing'), 'utf8')).toBe('keep');
    expect(await target.invoke(actor, { op: 'abortWrite', id })).toMatchObject({ state: 'aborted' });
    await expect(fs.stat(path.join(targetRoot, 'copy/data.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('retains partial receipt, refuses cancellation and resumes without overwriting conflicts', async () => {
    const id = await receive(await prepare());
    conflictOnPublication(id);
    expect(await commit(id)).toMatchObject({
      state: 'failed',
      publication: 'partial',
      error: expect.stringContaining('nothing was overwritten'),
    });
    await expect(target.invoke(actor, { op: 'abortWrite', id })).rejects.toThrow(/partial/);
    expect(await fs.readFile(path.join(targetRoot, 'copy/data.txt'), 'utf8')).toBe('external');
    await fs.unlink(path.join(targetRoot, 'copy/data.txt'));
    target = new FileNode([{ id: 'work', label: 'Target', path: targetRoot }], store, path.join(base, 'target-cache'));
    expect(await commit(id)).toMatchObject({ state: 'complete', publication: 'complete' });
    expect(await fs.readFile(path.join(targetRoot, 'copy/data.txt'), 'utf8')).toBe('archive contents');
  });
  it('rejects a substituted publication directory on resume', async () => {
    const id = await receive(await prepare());
    conflictOnPublication(id);
    expect((await commit(id)).state).toBe('failed');
    await fs.rename(path.join(targetRoot, 'copy'), path.join(targetRoot, 'prior'));
    await fs.mkdir(path.join(targetRoot, 'copy'));
    expect(await commit(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('replaced') });
    expect(await fs.readdir(path.join(targetRoot, 'copy'))).toEqual([]);
  });
  it('cancels a running source preparation and removes its private files', async () => {
    const selected = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry,
      id = randomUUID();
    await source.invoke(actor, {
      op: 'prepareArchive',
      id,
      rootId: 'work',
      path: 'project',
      version: selected.version,
      format: 'tar',
    });
    expect(await source.invoke(actor, { op: 'abortArchive', id })).toMatchObject({ state: 'cancelled' });
    await expect(fs.stat(path.join(base, 'cache', id))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('cancels a restoration before publication and keeps no destination', async () => {
    const id = await receive(await prepare());
    await target.invoke(actor, { op: 'commitWrite', id });
    expect(await target.invoke(actor, { op: 'abortWrite', id })).toMatchObject({ state: 'aborted' });
    await expect(fs.stat(path.join(targetRoot, 'copy'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('refuses a source that changes while the private snapshot is read', async () => {
    const invoke = source.invoke.bind(source);
    let modified = false;
    source.invoke = async (identity, request) => {
      const value = await invoke(identity, request);
      if (request.op === 'readChunk' && !modified) {
        modified = true;
        await fs.writeFile(path.join(sourceRoot, 'project/data.txt'), 'changed');
      }
      return value;
    };
    const selected = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry,
      id = randomUUID();
    await source.invoke(actor, {
      op: 'prepareArchive',
      id,
      rootId: 'work',
      path: 'project',
      version: selected.version,
      format: 'tar',
    });
    expect(
      await wait(
        () => source.invoke(actor, { op: 'archiveStatus', id }) as Promise<FileArchiveStatus>,
        (value) => value.state !== 'preparing'
      )
    ).toMatchObject({ state: 'failed', error: expect.stringContaining('changed') });
  });
  it('bounds archive reads and keeps ordinary uploads on the original frame limit', async () => {
    const snapshot = await prepare();
    for (const maxBytes of [0, -1, 0.5, NaN, FILE_LIMITS.archiveChunk + 1]) {
      await expect(source.invoke(actor, {
        op: 'readArchive', id: snapshot.id, version: snapshot.file!.version, offset: 0, maxBytes,
      })).rejects.toThrow('frame size');
    }
    const bytes = Buffer.alloc(FILE_LIMITS.chunk + 1);
    const upload = await target.invoke(actor, {
      op: 'beginWrite', rootId: 'work', path: 'small', size: bytes.length,
    }) as FileUpload;
    expect(upload.archiveChunkBytes).toBeUndefined();
    await expect(target.invoke(actor, {
      op: 'writeChunk', id: upload.id, offset: 0, data: bytes.toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })).rejects.toThrow(/chunk/);
  });
  it.each([false, true])('publishes exact bytes after an ambiguous first write (large frames = %s)', async large => {
    const owner = { userId: actor, roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    const payload = Buffer.alloc(2 * FILE_LIMITS.archiveChunk + 7, 'sealed data');
    const manifest = '{"id":"project"}';
    await fs.writeFile(path.join(sourceRoot, 'project/manifest.json'), manifest);
    await fs.writeFile(path.join(sourceRoot, 'project/archive.bin'), payload);
    const journal = new MemoryFileStore();
    const offsets: number[] = [];
    const commits: string[] = [];
    let statusReads = 0;
    const service = new FilesRpcService(source, async (_node, identity, request) => {
      if (request.op === 'writeChunk') offsets.push(request.offset);
      if (request.op === 'commitWrite') commits.push(request.id);
      if (request.op === 'writeStatus' && !commits.length) statusReads++;
      const receipt = await target.invoke(identity, request) as FileUpload;
      if (request.op === 'beginArchiveWrite' && !large) delete receipt.archiveChunkBytes;
      if (request.op === 'writeChunk' && request.offset === 0) throw new Error('reply lost after durable write');
      return receipt;
    }, { validateSession: async () => ({ id: actor, role: 'admin' }) } as never, { record: async () => {} }, journal);
    try {
      const selected = await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' }) as FileEntry;
      const started = await runWithAuth(owner, () => service.copy({
        sources: [{ nodeId: 'local', rootId: 'work', path: 'project', version: selected.version }],
        destination: { nodeId: 'remote', rootId: 'work', path: '' },
        archive: { format: 'tar', output: 'directory', name: 'project' },
      }));
      const result = await wait(
        async () => (await runWithAuth(owner, () => service.transfers()))[0]!,
        row => !['planning', 'running'].includes(row.state) && !row.cleanupPending
      );
      expect(result.state, result.error).toBe('completed');
      expect(statusReads).toBe(1);
      expect(commits).toHaveLength(1);
      const length = large ? FILE_LIMITS.archiveChunk : FILE_LIMITS.chunk;
      expect(offsets).toEqual(Array.from({ length: Math.ceil(result.totalBytes / length) }, (_, i) => i * length));
      expect((await fs.readFile(path.join(targetRoot, 'project/archive.bin'))).equals(payload)).toBe(true);
      const digest = createHash('sha256').update(manifest).digest('hex');
      expect(verifiedReleasePublication(journal, started.id, 'remote', '2020-01-01T00:00:00Z', 'project', digest))
        .toEqual({ nodeId: 'remote', rootId: 'work', path: 'project' });
      expect(await fs.readdir(path.join(base, 'cache'))).toEqual([]);
    } finally {
      await service.dispose();
    }
  });
  it('treats an obsolete file or symlink in the old member path as a cache miss without following it', async () => {
    const id = randomUUID(), data = Buffer.from('archived'), sha256 = createHash('sha256').update(data).digest('hex');
    await target.invoke(actor, {
      op: 'beginArchiveWrite', rootId: 'work', path: 'next', format: 'tar', id, size: 4096, sha256,
      manifest: { protocol: 1, rootName: 'next', entries: [
        { path: 'next', kind: 'directory', size: 0, mode: 0o700 },
        { path: 'next/lib', kind: 'directory', size: 0, mode: 0o700 },
        { path: 'next/lib/file', kind: 'file', size: data.length, mode: 0o600, sha256 },
      ] },
    });
    const prior = path.join(targetRoot, 'previous');
    await fs.mkdir(prior);
    await fs.writeFile(path.join(prior, 'lib'), 'previously a file');
    const copy = { op: 'reuseArchiveChunk', id, sibling: 'previous', entry: 2, sha256,
      length: data.length, sourceOffset: 0, offset: 0 } as const;
    expect(await target.invoke(actor, copy)).toBeNull();
    await fs.unlink(path.join(prior, 'lib'));
    await fs.writeFile(path.join(sourceRoot, 'file'), data);
    await fs.symlink(sourceRoot, path.join(prior, 'lib'));
    expect(await target.invoke(actor, copy)).toBeNull();
    expect(await target.invoke(actor, { op: 'writeStatus', id })).toMatchObject({ offset: 0 });
    expect(await target.invoke(actor, { op: 'writeChunk', id, offset: 0, data: data.toString('base64'), sha256 }))
      .toMatchObject({ offset: data.length });
  });
  it('reuses only matching bytes of a prior sibling, including a lost receipt and a changed dependency', async () => {
    const pkg = path.join(base, 'pkg');
    const stable = path.join(pkg, 'node_modules/.omnitron/2');
    const direct = path.join(pkg, 'node_modules/.omnitron/1');
    await fs.mkdir(stable, { recursive: true });
    await fs.mkdir(direct);
    await fs.writeFile(path.join(stable, 'large.bin'), randomBytes(6 * FILE_LIMITS.archiveChunk + 25_000));
    const owner = { userId: actor, roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    let sent = 0, lost = false, attempts = 0;
    const copied: number[] = [];
    const service = new FilesRpcService(source, async (_node, identity, request) => {
      if (request.op === 'writeChunk') sent += Buffer.byteLength(request.data, 'base64');
      if (request.op === 'reuseArchiveChunk') {
        attempts++;
        await expect(target.invoke(identity, { ...request, sibling: '../elsewhere' })).rejects.toThrow('Invalid archive');
        await expect(target.invoke('other', request)).rejects.toThrow('does not belong');
      }
      const receipt = await target.invoke(identity, request);
      if (request.op === 'reuseArchiveChunk' && receipt) copied.push(request.length);
      if (request.op === 'reuseArchiveChunk' && receipt && !lost) {
        lost = true;
        throw new Error('reply lost after local copy');
      }
      return receipt;
    }, { validateSession: async () => ({ id: actor, role: 'admin' }) } as never,
    { record: async () => {} }, new MemoryFileStore());
    const publish = async (name: string) => {
      sent = attempts = 0;
      const root = path.join(sourceRoot, name);
      await fs.mkdir(root);
      await fs.writeFile(path.join(pkg, '.omnitron-closure.json'), JSON.stringify({ name }));
      await fs.writeFile(path.join(direct, 'index.js'), name.repeat(900));
      await writePortableArchive(pkg, path.join(root, 'app.tar.gz'));
      const { version } = await source.invoke(actor, { op: 'stat', rootId: 'work', path: name }) as FileEntry;
      await runWithAuth(owner, () => service.copy({
        sources: [{ nodeId: 'local', rootId: 'work', path: name, version }],
        destination: { nodeId: 'remote', rootId: 'work', path: '' },
        archive: { format: 'tar', output: 'directory', name },
      }));
      const result = await wait(
        async () => (await runWithAuth(owner, () => service.transfers()))[0]!,
        row => !['planning', 'running'].includes(row.state) && !row.cleanupPending
      );
      expect(result.state, result.error).toBe('completed');
      expect(result.publication).toBe('complete');
      expect(sent + (result.reusedBytes ?? 0)).toBe(result.totalBytes);
      const expected = await fs.readFile(path.join(root, 'app.tar.gz'));
      expect((await fs.readFile(path.join(targetRoot, name, 'app.tar.gz'))).equals(expected)).toBe(true);
      return result;
    };
    try {
      await publish('first');
      expect(attempts).toBe(0);
      const second = await publish('a-longer-second-name');
      expect(lost).toBe(true);
      expect(second.reusedBytes).toBe(6 * FILE_LIMITS.archiveChunk);
      // The first durable reply was lost. Its bytes were accepted exactly once.
      expect(copied).toEqual([4 * FILE_LIMITS.archiveChunk, FILE_LIMITS.archiveChunk, FILE_LIMITS.archiveChunk]);
      expect(sent).toBeLessThan(100_000);
      await fs.writeFile(path.join(targetRoot, 'a-longer-second-name/app.tar.gz'), 'stale');
      const third = await publish('third');
      expect(attempts).toBe(2); // A missed range still allows a shorter matching prefix.
      expect(sent).toBe(third.totalBytes);
    } finally {
      await service.dispose();
    }
  });
  it.each(['archive', 'directory'] as const)('completes a real coordinator transfer with %s output', async (output) => {
    const journal = new MemoryFileStore(),
      owner = { userId: 'alice', roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    const auth = { validateSession: async () => ({ id: 'alice', role: 'admin' }) } as never;
    const service = new FilesRpcService(
      source,
      async (_node, identity, request) => target.invoke(identity, request),
      auth,
      { record: async () => {} },
      journal
    );
    try {
      const manifest = '{"id":"project"}';
      await fs.writeFile(path.join(sourceRoot, 'project/manifest.json'), manifest);
      const selected = (await source.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry;
      const started = await runWithAuth(owner, () =>
        service.copy({
          sources: [{ nodeId: 'local', rootId: 'work', path: 'project', version: selected.version }],
          destination: { nodeId: 'remote', rootId: 'work', path: '' },
          archive: { format: 'tar', output, name: output === 'archive' ? 'result.tar' : 'project' },
        })
      );
      const result = await wait(
        () =>
          runWithAuth(owner, async () =>
            (await service.transfers()).find((value) => value.id === started.id)!
          ) as Promise<FileTransfer>,
        (value) => !['planning', 'running'].includes(value.state) && !value.cleanupPending
      );
      expect(result.state, result.error).toBe('completed');
      expect(result.cleanupPending).not.toBe(true);
      const sha = createHash('sha256').update(manifest).digest('hex');
      const verify = (node = 'remote', at = '2020-01-01T00:00:00Z', hash = sha) =>
        verifiedReleasePublication(journal, started.id, node, at, 'project', hash);
      if (output === 'directory') {
        expect(await fs.readFile(path.join(targetRoot, 'project/data.txt'), 'utf8')).toBe('archive contents');
        expect(verify()).toEqual({ nodeId: 'remote', rootId: 'work', path: 'project' });
        expect(() => verify('another')).toThrow(); expect(() => verify('remote', '2100-01-01T00:00:00Z')).toThrow();
        expect(() => verify('remote', '2020-01-01T00:00:00Z', '0'.repeat(64))).toThrow();
        const key = 'files:plan:' + started.id, plan = journal.kvGetSync<Array<{ destination: { path: string } }>>(key)!;
        plan[0]!.destination.path = 'different/project'; journal.kvSetSync(key, plan);
        expect(verify).toThrow();
      } else {
        expect((await fs.stat(path.join(targetRoot, 'result.tar'))).size).toBeGreaterThan(16);
        expect(verify).toThrow();
      }
      expect(await fs.readdir(path.join(base, 'cache'))).toEqual([]);
    } finally {
      await service.dispose();
    }
  });
  it('drains source preparation on shutdown before a replacement provider can resume', async () => {
    const journal = new MemoryFileStore(),
      cache = path.join(base, 'shutdown-cache');
    let provider = new FileNode([{ id: 'work', label: 'Source', path: sourceRoot }], journal, cache);
    const selected = (await provider.invoke(actor, { op: 'stat', rootId: 'work', path: 'project' })) as FileEntry,
      id = randomUUID();
    const request = {
      op: 'prepareArchive' as const,
      id,
      rootId: 'work',
      path: 'project',
      version: selected.version,
      format: 'tar' as const,
    };
    await provider.invoke(actor, request);
    expect(provider.activeOperationCount()).toBe(1);
    await provider.dispose();
    expect(provider.activeOperationCount()).toBe(0);
    await expect(provider.invoke(actor, { op: 'roots' })).rejects.toThrow(/stopping/);
    expect(journal.kvGetSync<{ view: FileArchiveStatus }>(`files:archive:${id}`)?.view.state).toBe('interrupted');
    provider = new FileNode([{ id: 'work', label: 'Source', path: sourceRoot }], journal, cache);
    await provider.invoke(actor, request);
    expect(
      await wait(
        () => provider.invoke(actor, { op: 'archiveStatus', id }) as Promise<FileArchiveStatus>,
        (value) => value.state !== 'preparing'
      )
    ).toMatchObject({ state: 'ready' });
    await provider.invoke(actor, { op: 'releaseArchive', id });
    await provider.dispose();
  });
  it('preserves executable and restrictive file modes after verified restoration', async () => {
    await fs.chmod(path.join(sourceRoot, 'project/data.txt'), 0o500);
    const prepared = await prepare(),
      id = await receive(prepared);
    expect((await commit(id)).state).toBe('complete');
    expect((await fs.stat(path.join(targetRoot, 'copy/data.txt'))).mode & 0o777).toBe(0o500);
  });
  it('rejects unsafe manifests and upload key rebinding', async () => {
    const prepared = await prepare(),
      id = await receive(prepared);
    await expect(
      target.invoke(actor, {
        op: 'beginArchiveWrite',
        id,
        rootId: 'work',
        path: 'copy',
        size: prepared.file!.size,
        format: 'tar',
        manifest: prepared.manifest!,
        sha256: '0'.repeat(64),
      })
    ).rejects.toThrow(/bound/);
    await expect(
      target.invoke(actor, {
        op: 'beginArchiveWrite',
        id: randomUUID(),
        rootId: 'work',
        path: 'bad',
        size: prepared.file!.size,
        format: 'tar',
        manifest: { ...prepared.manifest!, entries: [{ path: '../escape', kind: 'directory', size: 0, mode: 0o700 }] },
        sha256: prepared.file!.version,
      })
    ).rejects.toThrow(/unsafe/);
    await target.invoke(actor, { op: 'abortWrite', id });
  });
});
