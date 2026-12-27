import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gatewayUploadPath, inspectGatewayRefusal } from '../../src/infrastructure/gateway-static-selector.js';

// The test user cannot create a root-owned archive. Model only the enrollment
// UID/GID on this one inode, including fstat. All reads, links, hashes and
// changes to the selector go through the actual filesystem.
const admin = vi.hoisted(() => new Set<bigint>());
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  const observed = <T extends { ino: bigint | number }>(st: T) =>
    typeof st.ino === 'bigint' && admin.has(st.ino) ? Object.assign(st, { uid: 0n, gid: 0n }) : st;
  return { ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => observed(await fs.lstat(...args)),
    open: async (...args: Parameters<typeof fs.open>) => {
      const fd = await fs.open(...args);
      const stat = fd.stat.bind(fd);
      return Object.assign(fd, { stat: async (...opts: Parameters<typeof stat>) => observed(await stat(...opts)) });
    },
  };
});

const link = 'current-sample-test', active = 'f'.repeat(16);
const content = Buffer.from('original upload');
const archive = createHash('sha256').update(content).digest('hex');
let root: string, file: string;
const window = () => ({ startedAt: new Date(Date.now() - 10_000).toISOString(), finishedAt: new Date(Date.now() + 1000).toISOString() });
const inspect = () => inspectGatewayRefusal(root, link, archive, content.length, window());

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'static-refusal-')));
  chmodSync(root, 0o755);
  mkdirSync(join(root, '.gateway-locks'), { mode: 0o700 });
  mkdirSync(join(root, active));
  symlinkSync(active, join(root, link));
  file = gatewayUploadPath(root, randomUUID());
  writeFileSync(file, content);
  chmodSync(file, 0o644);
  admin.add(lstatSync(file, { bigint: true }).ino);
});
afterEach(() => {
  admin.clear();
  rmSync(root, { force: true, recursive: true });
});

describe('gateway publication review', () => {
  it('measures the old admin upload without consuming it and detects a selector changed back to the same build', async () => {
    const before = lstatSync(file, { bigint: true });
    const proof = await inspect();
    expect(proof).toMatch(/^[a-f0-9]{64}$/);
    expect(await inspect()).toBe(proof);
    symlinkSync(active, join(root, 'next'));
    renameSync(join(root, 'next'), join(root, link));
    expect(await inspect()).not.toBe(proof);
    expect(readFileSync(file)).toEqual(content);
    expect(lstatSync(file, { bigint: true })).toMatchObject({ ino: before.ino, ctimeNs: before.ctimeNs, mode: before.mode });
  });

  it('requires the original interval and bytes', async () => {
    const old = { startedAt: new Date(1).toISOString(), finishedAt: new Date(2).toISOString() };
    await expect(inspectGatewayRefusal(root, link, archive, content.length, old)).rejects.toThrow(/Missing/);
    writeFileSync(file, Buffer.alloc(content.length));
    await expect(inspect()).rejects.toThrow(/differs/);
  });

  it.each(['owner', 'link', 'alias', 'mode', 'multiple', 'published', 'partial', 'missing'])('rejects %s', async change => {
    if (change === 'owner') admin.clear();
    if (change === 'link') linkSync(file, join(root, 'other'));
    if (change === 'alias') { renameSync(file, join(root, 'other')); symlinkSync(join(root, 'other'), file); }
    if (change === 'mode') chmodSync(file, 0o666);
    if (change === 'multiple') copyFileSync(file, gatewayUploadPath(root, randomUUID()));
    if (change === 'published') mkdirSync(join(root, archive.slice(0, 16)));
    if (change === 'partial') writeFileSync(join(root, archive.slice(0, 16) + '.delivered'), 'incomplete');
    if (change === 'missing') unlinkSync(file);
    await expect(inspect()).rejects.toThrow(/gateway|Gateway/);
  });

  it('requires an absent target even for a receiver-confirmed rejection with no archive left', async () => {
    unlinkSync(file);
    const verified = () => inspectGatewayRefusal(root, link, archive, content.length);
    expect(await verified()).toMatch(/^[a-f0-9]{64}$/);
    mkdirSync(join(root, archive.slice(0, 16)));
    await expect(verified()).rejects.toThrow(/partially published/);
  });
});
