import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readPrivateRecord } from '../../src/daemon/execution-journal.js';
import { homeDir, resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
import { nodeConfigRoot, type ConfigFile } from '../../src/infrastructure/config-payload.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';
import { gatewayFiles, luaFingerprint } from '../../src/infrastructure/gateway-lua.js';
import { reverseLuaPair } from '../../src/infrastructure/gateway-lua-pair.js';
import type { GatewayModuleInput } from '../../src/shared/dto/project.js';
import {
  attestGatewayModule, previewGatewayModule, selectGatewayModule,
} from '../../src/infrastructure/gateway-lua-selection.js';
import {
  GatewayValidationRefused, observeGateway, reloadGateway, type GatewayWorkers,
} from '../../src/infrastructure/gateway-reload.js';
import { resolveGateway } from '../../src/infrastructure/service-resolver.js';

// Only the engine boundary is simulated. The mounted tree, lock, receipt and
// declaration are the same ones the selection code uses on the receiver.
vi.mock(import('../../src/infrastructure/gateway-reload.js'), async original => ({
  ...await original(), observeGateway: vi.fn(), reloadGateway: vi.fn(),
}));

const scope = { project: 'sample', stack: 'qa' };
const member = { id: luaFingerprint('container'), fingerprint: luaFingerprint('native') };
const file = 'lua/rule.lua';
const source: ConfigFile[] = [
  { path: 'nginx.conf', content: 'http {}\n', mode: '0644' },
  { path: 'docker-entrypoint.sh', content: '#!/bin/sh\nexec openresty\n', mode: '0755' },
  { path: 'maintenance.html', content: 'Плановые работы', mode: '0644' },
  { path: file, content: 'return "до"\n', mode: '0644' },
  { path: 'test/check.sh', content: 'exit 0\n', mode: '0755' },
];
const target = source.map(entry => entry.path === file ? { ...entry, content: 'return "после"\n' } : entry)
  .concat({ path: 'test/extra.lua', content: 'return true\n', mode: '0644' });
const verify = async () => {};
let home: string, root: string, record: string, running: GatewayWorkers;
const declaration = () => resolveGateway({ port: 8080, configDir: '.' }, { host: 'cache', port: 6379, db: 0 }, root);
const digest = async () => createHash('sha256').update(await fs.readFile(path.join(root, file))).digest('hex');
const receipt = () => readPrivateRecord<{ phase: string; operation: string; group: GatewayWorkers }>(record);
const read = (name: string) => fs.readFile(path.join(root, name), 'utf8');

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-selection-')));
  setEnvOverride({ HOME: home });
  expect(homeDir()).toBe(home);
  root = nodeConfigRoot(home, scope.project, scope.stack, 'gateway');
  record = path.join(home, '.omnitron', 'gateway-reloads', member.id, 'selection.json');
  for (const entry of source) {
    const location = path.join(root, entry.path);
    await fs.mkdir(path.dirname(location), { recursive: true, mode: 0o755 });
    await fs.writeFile(location, entry.content);
    await fs.chmod(location, Number.parseInt(entry.mode, 8));
  }
  running = {
    id: member.id, file, sha256: await digest(), masterPid: 901, masterStart: '9941',
    startedAt: '2026-01-01T00:00:00Z', workers: [{ pid: 5, start: '10000' }], configSha256: luaFingerprint('rendered'),
  };
  vi.mocked(observeGateway).mockImplementation(async (id, name, sha256) => {
    expect({ id, file: name, sha256 }).toEqual({ id: running.id, file, sha256: await digest() });
    return { ...running, sha256 };
  });
  vi.mocked(reloadGateway).mockImplementation(async (id, name, sha256, before) => {
    expect(before).toEqual(running);
    expect({ id, file: name, sha256 }).toEqual({ id: running.id, file, sha256: await digest() });
    expect(await receipt()).toMatchObject({ phase: 'reloading' });
    running = { ...running, sha256, workers: [{ pid: running.workers[0]!.pid + 1, start: '11000' }] };
    return running;
  });
});

afterEach(async () => {
  resetEnvCache();
  vi.resetAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

async function review(before = source, after = target) {
  const spec = declaration();
  const { projected, ...selection } = await previewGatewayModule(scope, spec, member, before, after);
  const input: GatewayModuleInput = {
    ...scope, target: after, operation: luaFingerprint(['review', selection.generation]),
    pair: { ...selection, previousInfrastructure: luaFingerprint(spec), infrastructure: luaFingerprint(projected) },
  };
  return { input, projected, spec };
}

it('confirms the original container label, returns both receipts once and blocks a late forward replay', async () => {
  const bind = path.join(root, 'lua');
  const inode = (await fs.stat(bind)).ino;
  const firstWorkers = running;
  const { input, projected, spec } = await review();
  const label = containerSpecHash(spec);
  const attest = (config: typeof spec) => attestGatewayModule(scope, config, member.id, member.fingerprint, label);
  expect(await attest(spec)).toBe(false);
  expect(await receipt()).toBeNull();
  const result = await selectGatewayModule(input, verify);
  expect(result).toEqual({ operation: input.operation, phase: 'confirmed' });
  expect(await receipt()).toMatchObject({ ...result, source: gatewayFiles(source), target: gatewayFiles(target), group: running });
  expect((await fs.lstat(record)).mode & 0o777).toBe(0o600);
  expect((await fs.lstat(path.dirname(record))).mode & 0o777).toBe(0o700);
  expect((await fs.stat(bind)).ino).toBe(inode);
  expect(await read(file)).toBe('return "после"\n');
  expect(await read('test/extra.lua')).toBe('return true\n');
  expect(await attest(projected)).toBe(true);
  await expect(attest(spec)).rejects.toThrow();
  await expect(attestGatewayModule(scope, projected, member.id, member.fingerprint, containerSpecHash(projected))).rejects.toThrow();
  await expect(attestGatewayModule(scope, projected, member.id, luaFingerprint('different'), label)).rejects.toThrow();
  expect(await selectGatewayModule(input, verify)).toEqual(result);
  expect(reloadGateway).toHaveBeenCalledTimes(1);

  const back = await review(target, source);
  expect(reverseLuaPair(input.pair, back.input.pair)).toBe(true);
  const returned = await selectGatewayModule(back.input, verify);
  expect(returned).toEqual({ operation: back.input.operation, phase: 'confirmed' });
  expect(await selectGatewayModule(back.input, verify)).toEqual(returned);
  expect(await attest(spec)).toBe(true);
  await expect(selectGatewayModule(input, verify)).rejects.toThrow();
  // Even identical observations after returning must not revive an old
  // review: the latest operation belongs to the reverse transition.
  running = firstWorkers;
  await expect(selectGatewayModule(input, verify)).rejects.toThrow();
  expect(await receipt()).toMatchObject(returned);
  expect(reloadGateway).toHaveBeenCalledTimes(2);
  expect((await fs.stat(bind)).ino).toBe(inode);
  expect(await read(file)).toBe('return "до"\n');
  await expect(read('test/extra.lua')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('restores all original files on a validation refusal before HUP and never retries that operation', async () => {
  const { input, spec } = await review();
  vi.mocked(reloadGateway).mockImplementationOnce(async () => {
    expect(await receipt()).toMatchObject({ phase: 'reloading', group: running });
    expect(await read(file)).toBe('return "после"\n');
    throw new GatewayValidationRefused('invalid candidate');
  });
  const result = await selectGatewayModule(input, verify);
  expect(result).toEqual({ phase: 'refused', operation: input.operation });
  expect(await receipt()).toMatchObject({ ...result, group: running });
  expect(await read(file)).toBe('return "до"\n');
  await expect(read('test/extra.lua')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await selectGatewayModule(input, verify)).toEqual(result);
  expect(reloadGateway).toHaveBeenCalledTimes(1);
  expect(await attestGatewayModule(scope, spec, member.id, member.fingerprint, containerSpecHash(spec))).toBe(true);
});

it('keeps an ambiguous HUP pending without restoring bytes, retrying the signal or attesting the candidate', async () => {
  const { input, spec, projected } = await review();
  vi.mocked(reloadGateway).mockImplementationOnce(async () => {
    expect(await receipt()).toMatchObject({ phase: 'reloading', group: running });
    throw Error('lost HUP reply');
  });
  await expect(selectGatewayModule(input, verify)).rejects.toThrow('lost HUP reply');
  expect(await receipt()).toMatchObject({ phase: 'reloading', operation: input.operation });
  await expect(selectGatewayModule(input, verify)).rejects.toThrow();
  await expect(review(target, source)).rejects.toThrow();
  await expect(attestGatewayModule(scope, projected, member.id, member.fingerprint, containerSpecHash(spec))).rejects.toThrow();
  expect(await read(file)).toBe('return "после"\n');
  expect(reloadGateway).toHaveBeenCalledTimes(1);
});

it('detects foreign edits during verification before recording an intent or publishing any file', async () => {
  const { input } = await review();
  await expect(selectGatewayModule(input, async () => {
    await fs.writeFile(path.join(root, 'nginx.conf'), 'foreign edit');
  })).rejects.toThrow();
  expect(await receipt()).toBeNull();
  expect(await read('nginx.conf')).toBe('foreign edit');
  expect(await read(file)).toBe('return "до"\n');
  await expect(read('test/extra.lua')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(reloadGateway).not.toHaveBeenCalled();
});

it('rejects a changed worker group when re-reading a successful receipt', async () => {
  const { input, projected, spec } = await review();
  await selectGatewayModule(input, verify);
  running = { ...running, workers: [{ pid: 9, start: '12000' }] };
  await expect(selectGatewayModule(input, verify)).rejects.toThrow();
  await expect(attestGatewayModule(scope, projected, member.id, member.fingerprint, containerSpecHash(spec))).rejects.toThrow();
  expect(reloadGateway).toHaveBeenCalledTimes(1);
});

it('will not use a readable or writable shared journal as proof for a retry or return', async () => {
  const { input, projected, spec } = await review();
  await selectGatewayModule(input, verify);
  await fs.chmod(record, 0o644);
  await expect(selectGatewayModule(input, verify)).rejects.toThrow(/private/);
  await expect(review(target, source)).rejects.toThrow(/private/);
  await expect(attestGatewayModule(scope, projected, member.id, member.fingerprint, containerSpecHash(spec))).rejects.toThrow(/private/);
  await fs.chmod(record, 0o600);
  await fs.chmod(path.dirname(record), 0o770);
  await expect(selectGatewayModule(input, verify)).rejects.toThrow(/directory/);
  expect(reloadGateway).toHaveBeenCalledTimes(1);
});

it('refuses a redirected bind or an unreviewed file before dispatch', async () => {
  const { input, spec } = await review();
  for (const change of [{ readonly: false }, { source: root + '/test' }, { target: '/etc/nginx/other' }]) {
    const volumes = spec.volumes.map(v => v.target === '/etc/nginx/lua' ? { ...v, ...change } : v);
    await expect(previewGatewayModule(scope, { ...spec, volumes }, member, source, target)).rejects.toThrow();
  }
  const altered = target.map(item => item.path === file ? { ...item, content: 'return false' } : item);
  await expect(selectGatewayModule({ ...input, target: altered }, verify)).rejects.toThrow();
  expect(await receipt()).toBeNull();
  expect(reloadGateway).not.toHaveBeenCalled();
});

it.each([
  ['Lua directory', () => path.join(root, 'lua')],
  ['changed tests directory', () => path.join(root, 'test')],
  ['daemon home before first reload', () => path.join(home, '.omnitron')],
  ['existing journal parent', () => path.dirname(path.dirname(record))],
  ['existing private journal directory', () => path.dirname(record)],
] as const)('declines a read-only %s during review without staging files', async (_, location) => {
  const dir = location();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const previous = (await fs.stat(dir)).mode & 0o777;
  await fs.chmod(dir, 0o500);
  try {
    await expect(review()).rejects.toThrow(/writable and searchable/);
    expect(observeGateway).not.toHaveBeenCalled();
    await expect(fs.lstat(record)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(read('test/extra.lua')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read(file)).toBe('return "до"\n');
  } finally { await fs.chmod(dir, previous); }
});

it('rejects a private journal directory with no search permission before inspection', async () => {
  const dir = path.dirname(record);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o600);
  try {
    await expect(review()).rejects.toThrow(/writable and searchable/);
    expect(observeGateway).not.toHaveBeenCalled();
  } finally { await fs.chmod(dir, 0o700); }
});

it('rechecks all changed parents before recording an intent when permission changes after review', async () => {
  const { input } = await review();
  const dir = path.join(root, 'lua');
  try {
    await expect(selectGatewayModule(input, () => fs.chmod(dir, 0o555))).rejects.toThrow(/writable and searchable/);
    expect(await receipt()).toBeNull();
    await expect(read('test/extra.lua')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read(file)).toBe('return "до"\n');
    expect(reloadGateway).not.toHaveBeenCalled();
  } finally { await fs.chmod(dir, 0o755); }
});
