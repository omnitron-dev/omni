import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { afterEach, describe, expect, it } from 'vitest';

import { gatewayUploadPath, selectDirectGatewayBuild, stageGatewayBuild, type DirectGatewayOptions } from '../../src/infrastructure/gateway-static-selector.js';
import { sha256File, writePortableArchive } from '../../src/release/portable-archive.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';

const roots: string[] = [];
const link = 'current-example-staging';
const previous = '1'.repeat(16), targetBuild = '2'.repeat(16), third = '3'.repeat(16);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function prepare(linked = false) {
  const { root, path, pair } = await setup();
  const dir = join(root, targetBuild);
  if (linked) symlinkSync('assets/app.js', join(dir, 'alias.js'));
  const packed = join(root, 'local.tar.gz');
  await writePortableArchive(dir, packed);
  const archive = await sha256File(packed);
  const digest = archive.slice(0, 16);
  const destination = join(root, digest);
  const request = (upload?: string) => stageGatewayBuild(root, archive, pair.targetTree, upload);
  const result = await request();
  if (!('upload' in result) || !result.upload) throw Error('Expected a new upload');
  const input = gatewayUploadPath(root, result.upload);
  copyFileSync(packed, input);
  return { root, path, pair, archive, digest, destination, request, input, receive: () => request(result.upload) };
}

describe('passive gateway staging', () => {
  it('unpacks a verified build once, keeps the old builds and does not change the link or merge assets', async () => {
    const { root, path, pair, archive, digest, destination, request, input, receive } = await prepare();
    const prior = lstatSync(path, { bigint: true });
    writeFileSync(join(root, previous, 'assets', 'old.js'), 'old');
    const ready = { ready: true, digest, archive, tree: pair.targetTree };
    await expect(receive()).resolves.toEqual(ready);
    expect(existsSync(input)).toBe(false);
    expect(readFileSync(destination + '.delivered', 'utf8')).toBe(digest);
    expect(existsSync(join(destination, 'assets', 'old.js'))).toBe(false);
    const staged = lstatSync(destination, { bigint: true });
    await expect(request()).resolves.toEqual(ready);
    expect(lstatSync(destination, { bigint: true }).ino).toBe(staged.ino);
    expect(readlinkSync(path)).toBe(previous);
    expect(lstatSync(path, { bigint: true }).ino).toBe(prior.ino);
    expect(readFileSync(join(root, previous, 'assets', 'old.js'), 'utf8')).toBe('old');
    expect(existsSync(join(root, third))).toBe(true);
    writeFileSync(join(destination, 'assets', 'app.js'), 'drift');
    await expect(request()).rejects.toThrow(/tree differs/);
    expect(readFileSync(join(destination, 'assets', 'app.js'), 'utf8')).toBe('drift');
  });

  it('rejects corrupt input and foreign paths before publishing', async () => {
    const { root, input, destination, request, receive } = await prepare();
    await expect(request('../other')).rejects.toThrow(/Invalid gateway upload/);
    writeFileSync(input, 'wrong archive');
    await expect(receive()).rejects.toThrow(/digest changed/);
    expect(existsSync(input)).toBe(false);
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(destination + '.delivered')).toBe(false);
    expect(readlinkSync(join(root, link))).toBe(previous);
  });

  it('refuses to overwrite even an empty prior build or a stranded marker', async () => {
    const { destination, request, receive } = await prepare();
    mkdirSync(destination);
    const original = lstatSync(destination, { bigint: true });
    await expect(receive()).rejects.toThrow(/incomplete/);
    expect(lstatSync(destination, { bigint: true }).ino).toBe(original.ino);
    renameSync(destination, destination + '.reserved');
    writeFileSync(destination + '.delivered', 'old');
    await expect(request()).rejects.toThrow(/incomplete/);
    expect(readFileSync(destination + '.delivered', 'utf8')).toBe('old');
  });

  it('refuses a linked payload even inside a correctly hashed archive', async () => {
    const { destination, receive } = await prepare(true);
    await expect(receive()).rejects.toThrow(/link|binding/);
    expect(existsSync(destination)).toBe(false);
  });
});

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gateway-pair-')));
  roots.push(root);
  chmodSync(root, 0o755);
  const path = join(root, link);
  for (const id of [previous, targetBuild, third]) {
    mkdirSync(join(root, id, 'assets'), { recursive: true });
    writeFileSync(join(root, id, 'index.html'), 'example');
    // A second build with the very same bits must not prove the previous selection.
    writeFileSync(join(root, id, 'assets', 'app.js'), id === third ? previous : id);
    for (const dir of ['', 'assets']) chmodSync(join(root, id, dir), 0o755);
    for (const file of ['index.html', 'assets/app.js']) chmodSync(join(root, id, file), 0o644);
  }
  symlinkSync(previous, path);
  const sourceTree = await releaseTreeDigest(join(root, previous), true);
  const targetTree = await releaseTreeDigest(join(root, targetBuild), true);
  const pair = { sourceTree, targetTree, targetBuild };
  const select = (opts: DirectGatewayOptions) => selectDirectGatewayBuild(root, link, undefined, opts);
  const check = () => select({ ...pair, check: true });
  const review = await check();
  if (!('sourceGeneration' in review) || typeof review.sourceGeneration !== 'string') throw Error('Expected reviewed source generation');
  const sourceGeneration = review.sourceGeneration;
  return { root, path, pair, select, check, sourceGeneration, apply: () => select({ ...pair, previous, sourceGeneration }) };
}

describe('direct gateway pair', () => {
  it('reviews without writes, publishes once, confirms the same pair and restores with the inverse review', async () => {
    const { root, path, pair, check, apply, select, sourceGeneration } = await setup();
    const { sourceTree, targetTree } = pair;
    const result = { mode: 'direct', link, previous, digest: targetBuild, sourceTree, targetTree, sourceGeneration };
    expect(sourceGeneration).toMatch(/^[a-f0-9]{64}$/);
    await expect(check()).resolves.toEqual(result);
    expect(readlinkSync(path)).toBe(previous);
    expect(existsSync(join(root, '.gateway-locks'))).toBe(false);
    await expect(apply()).resolves.toEqual(result);
    expect(readlinkSync(path)).toBe(targetBuild);
    const selected = lstatSync(path, { bigint: true });
    await expect(apply()).resolves.toEqual(result);
    expect(lstatSync(path, { bigint: true }).ino).toBe(selected.ino);
    const undo = { targetBuild: previous, sourceTree: targetTree, targetTree: sourceTree };
    const inverse = await select({ ...undo, check: true });
    if (!('sourceGeneration' in inverse) || typeof inverse.sourceGeneration !== 'string') throw Error('Expected reviewed return generation');
    await expect(select({ ...undo, previous: targetBuild, sourceGeneration: inverse.sourceGeneration }))
      .resolves.toMatchObject({ previous: targetBuild, digest: previous });
    await expect(apply()).rejects.toThrow(/generation differs/);
    expect(readlinkSync(path)).toBe(previous);
  });

  it('rejects incomplete or mixed selectors before mutation', async () => {
    const { root, path, pair, select, sourceGeneration } = await setup();
    for (const invalid of [pair, { previous }, { ...pair, previous }, { ...pair, check: true, sourceGeneration },
      { ...pair, previous, sourceGeneration: 'invalid' }, { ...pair, previous, check: true }, { targetBuild, sourceTree: pair.sourceTree, previous },
      { ...pair, sourceTree: 'invalid', check: true }, { ...pair, previous: '../bad' }, { ...pair, previous: targetBuild },
      { ...pair, previous, targetBuild: '../target' }, { ...pair, previous, sourceTree: pair.targetTree }]) {
      await expect(select(invalid)).rejects.toThrow();
    }
    await expect(selectDirectGatewayBuild(root, link, targetBuild, { ...pair, previous })).rejects.toThrow();
    await expect(selectDirectGatewayBuild(root, link, targetBuild, { check: true })).rejects.toThrow();
    await expect(select({})).rejects.toThrow();
    expect(readlinkSync(path)).toBe(previous);
    expect(existsSync(join(root, '.gateway-locks'))).toBe(false);
  });

  it.each([previous, targetBuild])('rechecks every file in %s before applying and when reconciling', async id => {
    const { root, path, check, apply } = await setup();
    const asset = join(root, id, 'assets', 'app.js');
    await check();
    writeFileSync(asset, 'changed');
    await expect(apply()).rejects.toThrow(/tree differs/);
    expect(readlinkSync(path)).toBe(previous);
    writeFileSync(asset, id);
    await apply();
    writeFileSync(asset, 'changed');
    await expect(apply()).rejects.toThrow(/tree differs/);
    expect(readlinkSync(path)).toBe(targetBuild);
  });

  it('rejects a stale previous build, a different pair and an independently published target', async () => {
    const { root, path, pair, apply, select, sourceGeneration } = await setup();
    await expect(select({ ...pair, previous: third, sourceGeneration })).rejects.toThrow(/source selection/);
    await apply();
    await expect(select({ ...pair, previous: third, sourceGeneration })).rejects.toThrow(/receipt/);
    await expect(select({ ...pair, previous, sourceGeneration: '4'.repeat(64) })).rejects.toThrow(/receipt/);
    await selectDirectGatewayBuild(root, link, third);
    await selectDirectGatewayBuild(root, link, targetBuild);
    await expect(apply()).rejects.toThrow(/receipt/);
    expect(readlinkSync(path)).toBe(targetBuild);
  });

  it('refuses a symlink in place of a build directory and a missing source', async () => {
    const { root, path, check, apply } = await setup();
    renameSync(join(root, targetBuild), join(root, 'alias'));
    symlinkSync('alias', join(root, targetBuild));
    await expect(check()).rejects.toThrow(/Unsafe/);
    await expect(apply()).rejects.toThrow(/Unsafe/);
    unlinkSync(path);
    await expect(check()).rejects.toThrow(/source selection/);
    await expect(apply()).rejects.toThrow(/source selection/);
    expect(existsSync(path)).toBe(false);
  });

  it('rejects lost read permissions without modifying files in a delivered tree', async () => {
    const { root, path, check, apply } = await setup();
    const asset = join(root, targetBuild, 'assets', 'app.js');
    chmodSync(asset, 0o600);
    await expect(check()).rejects.toThrow(/readable/);
    await expect(apply()).rejects.toThrow(/readable/);
    expect(lstatSync(asset).mode & 0o777).toBe(0o600);
    expect(readlinkSync(path)).toBe(previous);
  });

  it.each(['live-example-staging', 'routes-example-staging', '.live-example-staging.json'])
    ('refuses a queued publication after adoption of %s', async marker => {
    const { root, path, check, apply } = await setup();
    await check();
    const locks = join(root, '.gateway-locks');
    mkdirSync(locks, { mode: 0o700 });
    let pending!: Promise<unknown>;
    await withKernelFileLock(join(locks, 'live-example-staging.lock'), async () => {
      pending = apply();
      symlinkSync('pending', join(root, marker));
    });
    await expect(pending).rejects.toThrow(/handoff/);
    await expect(check()).rejects.toThrow(/handoff/);
    expect(readlinkSync(path)).toBe(previous);
  });
});
