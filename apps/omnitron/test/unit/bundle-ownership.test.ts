import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateBundleWorkspace, buildBundle, clearBuildInfo } from '../../src/services/bundle-builder.js';
import { readBundleResult } from '../../src/services/bundle-worker-protocol.js';

let root: string;
let pkg: string;
let outDir: string;
const build = (include = ['dist']) => buildBundle({ workspaceRoot: root, rootPackage: '@sample/app', outDir, include });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bundle-owner-'));
  pkg = join(root, 'apps', 'app');
  outDir = join(root, 'bundle');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@sample/app', version: '1.0.0' }));
  writeFileSync(join(pkg, 'dist', 'index.js'), 'export default 1;');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('does not replace a prior result or remove another build in progress', async () => {
  for (const dir of [outDir, outDir + '.building']) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'marker'), 'keep');
  }
  await expect(build()).rejects.toThrow(/already exists/);
  for (const dir of [outDir, outDir + '.building']) {
    expect(readFileSync(join(dir, 'marker'), 'utf8')).toBe('keep');
  }
});

it('publishes exactly once for two concurrent attempts at one destination', async () => {
  const results = await Promise.allSettled([build(), build()]);
  expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(readFileSync(join(outDir, 'dist', 'index.js'), 'utf8')).toBe('export default 1;');
  expect(existsSync(join(outDir, 'BUNDLE.json'))).toBe(true);
});

it('refuses includes outside the package before copying anything', async () => {
  writeFileSync(join(root, 'apps', 'foreign'), 'keep');
  await expect(build(['../foreign'])).rejects.toThrow(/relative/);
  expect(existsSync(join(root, 'foreign'))).toBe(false);
  expect(existsSync(outDir)).toBe(false);
});

it.each(['dist', 'node_modules', 'node_modules/.tmp'])('does not clean through linked %s', part => {
  const outside = join(root, 'sibling');
  const record = join(outside, part === 'node_modules' ? '.tmp' : '', 'tsconfig.tsbuildinfo');
  mkdirSync(join(record, '..'), { recursive: true });
  writeFileSync(record, 'untouched');
  const target = join(pkg, part);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, '..'), { recursive: true });
  symlinkSync(outside, target);
  expect(() => clearBuildInfo(pkg)).toThrow(/directory/);
  expect(readFileSync(record, 'utf8')).toBe('untouched');
});

it('refuses to build with an uncleared build record', () => {
  mkdirSync(join(pkg, 'tsconfig.tsbuildinfo'));
  expect(() => clearBuildInfo(pkg)).toThrow();
});

it('keeps an unexpected replacement at the cleanup path', async () => {
  const session = allocateBundleWorkspace('preview');
  const moved = session.directory + '.moved';
  renameSync(session.directory, moved);
  try {
    symlinkSync(root, session.directory);
    await expect(session.cleanup()).rejects.toThrow(/changed/);
    expect(existsSync(session.directory)).toBe(true);
    expect(existsSync(pkg)).toBe(true);
  } finally {
    unlinkSync(session.directory);
    renameSync(moved, session.directory);
    await session.cleanup();
  }
});

it('requires a nonempty regular file at the exact reserved archive path', () => {
  const archive = join(root, 'bundle.tar.gz');
  const other = join(root, 'unrelated');
  const report = (path = archive) => 'packing\n' + JSON.stringify({ archive: path, version: '1.2.3' });
  writeFileSync(other, 'keep');
  expect(() => readBundleResult('broken', archive)).toThrow(/no result/);
  expect(() => readBundleResult(report(other), archive)).toThrow(/invalid/);
  expect(() => readBundleResult(report(), archive)).toThrow(/missing/);
  symlinkSync(other, archive);
  expect(() => readBundleResult(report(), archive)).toThrow(/linked/);
  rmSync(archive);
  writeFileSync(archive, '');
  expect(() => readBundleResult(report(), archive)).toThrow(/empty/);
  writeFileSync(archive, 'bundle');
  expect(readBundleResult(report(), archive)).toBe('1.2.3');
});
