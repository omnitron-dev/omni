import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GatewayHandoff, type GatewayGeneration, type GatewayWitness } from '../../src/infrastructure/gateway-handoff.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { selectDirectGatewayBuild } from '../../src/infrastructure/gateway-static-selector.js';

const scope = { project: 'sample', stack: 'public' };
const live = 'live-sample-public', current = 'current-sample-public';
const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { force: true, recursive: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'routes-')));
  roots.push(root);
  await chmod(root, 0o755);
  async function slot(letter: 'a' | 'b'): Promise<GatewayGeneration> {
    const build = letter.repeat(16);
    const dir = join(root, build);
    await mkdir(dir);
    await chmod(dir, 0o755);
    await writeFile(join(dir, 'index.html'), letter);
    return { slot: letter, manifestSha256: letter.repeat(64), build, tree: await releaseTreeDigest(dir, true),
      inventory: '1'.repeat(64), owner: 'node-1', listeners: { api: randomUUID(), stream: randomUUID() } };
  }
  const a = await slot('a'), b = await slot('b');
  const gateway = new GatewayHandoff(root, scope);
  await symlink(a.build, join(root, current));
  const seen: string[] = [];
  const witness: GatewayWitness = async ({ generation }, phase) => { seen.push(phase + '-' + generation.slot); };
  const before = await gateway.adopt(a, witness);
  const read = async () => Promise.all([readFile(join(root, current, 'index.html'), 'utf8'),
    readlink(join(root, live, 'api.sock')), readlink(join(root, live, 'stream.sock'))]);
  return { root, a, b, gateway, before, witness, seen, read };
}

it('publishes the entire verified gateway in one rename and joins a lost reply', async () => {
  const { root, a, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  expect(old).toEqual(['a', '/run/omnitron/upstreams/api.sock', '/run/omnitron/upstreams/stream.sock']);
  const next = await gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'standby') expect(await read()).toEqual(old);
    return witness(selection, phase);
  });
  expect(await gateway.preservationId(join(root, b.build), b.tree)).toBe(next.id);
  await expect(selectDirectGatewayBuild(root, current, a.build)).rejects.toThrow(/reserved/);
  await expect(gateway.preservationId(join(root, a.build), a.tree)).rejects.toThrow(/changed/);
  expect(await read()).toEqual(['b', '/run/omnitron/upstreams/b/api.sock', '/run/omnitron/upstreams/b/stream.sock']);
  expect(await new GatewayHandoff(root, scope).switch(before.id, b, witness)).toEqual(next);
  await expect(gateway.switch(before.id, a, witness)).rejects.toThrow(/Incompatible/);
  expect(await gateway.switch(next.id, a, witness)).toEqual(before);
  expect(await gateway.switch(next.id, a, witness)).toEqual(before);
  await expect(gateway.switch(before.id, b, witness)).rejects.toThrow(/rolled back/);
  expect(await read()).toEqual(old);
});

it('returns both listeners and the portal after rejection, then blocks that failed operation', async () => {
  const { root, b, gateway, before, witness, read, seen } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    await witness(selection, phase);
    if (phase === 'serving' && selection.generation.slot === 'b') {
      expect((await read())[0]).toBe('b');
      throw Error('failed confirmation');
    }
  })).rejects.toThrow('failed confirmation');
  expect(seen.slice(-4)).toEqual(['standby-b', 'serving-b', 'return-a', 'serving-a']);
  expect(await read()).toEqual(old);
  await expect(new GatewayHandoff(root, scope).switch(before.id, b, witness)).rejects.toThrow(/already rolled back/);
});

it('restores a known good route even when the failed candidate lost its descriptor', async () => {
  const { root, gateway, before, b, read } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'serving' && selection.generation.slot === 'b')
      await unlink(join(root, 'routes-sample-public', selection.id, 'generation.json'));
  })).rejects.toThrow(/ENOENT/);
  expect(await gateway.selected()).toEqual(before);
  expect(await read()).toEqual(old);
});

it('retains the pending receipt on an unverified return and reconciles after restart', async () => {
  const { root, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  await expect(gateway.switch(before.id, b, async (selection, phase) => {
    if (phase === 'return' || (selection.generation.slot === 'b' && phase === 'serving')) throw Error('owner unavailable');
  })).rejects.toThrow(/requires reconciliation/);
  const reloaded = new GatewayHandoff(root, scope);
  await expect(reloaded.preservationId(join(root, b.build), b.tree)).rejects.toThrow(/reconciliation/);
  expect(await reloaded.recover(witness)).toEqual(before);
  expect(await reloaded.recover(witness)).toEqual(before);
  expect(await read()).toEqual(old);
});

it('rejects drift, a changed route or missing standby health without exposing any new generation', async () => {
  const { root, a, b, gateway, before, witness, read } = await fixture();
  const old = await read();
  for (const override of [{ inventory: '2'.repeat(64) }, { owner: 'node-2' }, { slot: a.slot },
    { tree: a.tree }, { listeners: a.listeners }, { listeners: { api: 'new' } }, { build: '..' }]) {
    await expect(gateway.switch(before.id, { ...b, ...override }, witness)).rejects.toThrow();
  }
  await expect(gateway.switch(before.id, b, async (candidate, phase) => {
    if (phase === 'standby') {
      const route = join(root, 'routes-sample-public', candidate.id, 'api.sock');
      await unlink(route);
      await symlink('/tmp/unverified.sock', route);
    }
  })).rejects.toThrow(/binding changed/);
  expect(await read()).toEqual(old);
});

it('recovers one selector without exposing a different project or mixed slot', async () => {
  const { root, gateway, a, before } = await fixture();
  const check = vi.fn(async () => {});
  expect(() => new GatewayHandoff(root, { project: '../other', stack: 'public' })).toThrow(/scope/);
  await unlink(join(root, current));
  await symlink(a.build, join(root, current));
  await expect(gateway.preservationId(join(root, a.build), a.tree)).rejects.toThrow(/selector/);
  expect(await gateway.adopt(a, check)).toEqual(before);
  expect(check).toHaveBeenCalledOnce();
});

it('binds the review to the listener generation even when the public files do not change', async () => {
  const { root, gateway, a, b, before, witness } = await fixture();
  const path = join(root, a.build);
  expect(await gateway.preservationId(path, a.tree)).toBe(before.id);
  const next = await gateway.switch(before.id, { ...b, build: a.build, tree: a.tree }, witness);
  expect(await gateway.preservationId(path, a.tree)).toBe(next.id);
  expect(next.id).not.toBe(before.id);
});
