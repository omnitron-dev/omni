import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readConfigDirectory, type ConfigFile } from '../../src/infrastructure/config-payload.js';
import { gatewayDelta, gatewayFiles, gatewayMount, luaFingerprint } from '../../src/infrastructure/gateway-lua.js';
import { reverseLuaPair, validLuaPair } from '../../src/infrastructure/gateway-lua-pair.js';
import type { GatewayLuaPair } from '../../src/shared/dto/project.js';
import { mountedConfigDigest, resolveGateway } from '../../src/infrastructure/service-resolver.js';

const file = (name: string, content: string, mode = '0644'): ConfigFile => ({ path: name, content, mode });
const rule = 'lua/rule.lua';
const previous = [
  file('nginx.conf', 'http { server { listen 80; } }\n'),
  file('maintenance.html', '<p>Обновление сервиса</p>\n'),
  file('docker-entrypoint.sh', '#!/bin/sh\nexec openresty\n', '0755'),
  file('lua/log.lua', 'return {}\n'),
  file(rule, 'return "старая версия"\n'),
  file('test/smoke.sh', 'exit 0\n', '0755'),
];
const replace = (files: ConfigFile[], item: ConfigFile) => files.map(f => f.path === item.path ? item : f);
const next = replace(previous, file(rule, 'return "новая версия"\n'));

it('matches the resolver byte for byte before and after a change, excluding unmounted tests', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-lua-'));
  const write = async (item: ConfigFile) => {
    const target = path.join(root, item.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, item.content);
    await fs.chmod(target, Number.parseInt(item.mode, 8));
  };
  const snapshot = async () => {
    const { files, skipped } = await readConfigDirectory(root, {
      readdir: dir => fs.readdir(dir, { withFileTypes: true }),
      readFile: name => fs.readFile(name, 'utf8'),
      stat: name => fs.lstat(name),
    });
    expect(skipped).toEqual([]);
    const spec = resolveGateway({ port: 8080, configDir: '.' }, { host: 'cache', port: 6379, db: 1 }, root);
    const digest = mountedConfigDigest(root + '/.', spec.volumes);
    expect(digest).toBeDefined();
    expect(gatewayMount(files)).toBe(digest);
    expect(spec.configDigest).toBe(digest);
    return { files, digest };
  };
  try {
    for (const item of previous) await write(item);
    const original = await snapshot();
    await write(file('test/smoke.sh', 'exit 1\n', '0755'));
    await write(file('test/extra-check.lua', 'return true\n'));
    const tests = await snapshot();
    expect(tests.digest).toBe(original.digest);
    expect(() => gatewayDelta(original.files, tests.files)).toThrow();
    await write(next.find(item => item.path === rule)!);
    const changed = await snapshot();
    expect(changed.digest).not.toBe(original.digest);
    const forward = gatewayDelta(original.files, changed.files);
    const back = gatewayDelta(changed.files, original.files);
    expect(forward).toMatchObject({ file: rule, before: original.digest, after: changed.digest });
    expect(forward.paths.sort()).toEqual([rule, 'test/extra-check.lua', 'test/smoke.sh']);
    expect(back).toMatchObject({ file: rule, before: changed.digest, after: original.digest, from: forward.to, to: forward.from });
    expect(gatewayDelta(tests.files, changed.files).from).not.toBe(forward.from);
    await fs.chmod(path.join(root, rule), 0o755);
    const mode = await snapshot();
    expect(mode.digest).not.toBe(changed.digest);
    expect(() => gatewayDelta(original.files, mode.files)).toThrow();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('allows independent input ordering without changing the review', () => {
  expect(gatewayDelta([...previous].reverse(), [...next].reverse())).toEqual(gatewayDelta(previous, next));
});

for (const [name, candidate] of Object.entries({
  'no change': previous,
  'blank replacement': replace(next, file(rule, '\n ')),
  'different module permissions': replace(next, file(rule, 'return true', '0755')),
  'owner-only access': replace(next, file(rule, 'return true', '0600')),
  'additional module': [...next, file('lua/extra.lua', 'return true')],
  'removed module': next.filter(item => item.path !== 'lua/log.lua'),
  'changed second module': replace(next, file('lua/log.lua', 'return true')),
  'changed nginx template': replace(next, file('nginx.conf', 'http {}')),
  'changed entrypoint permissions': replace(next, file('docker-entrypoint.sh', '#!/bin/sh\nexec openresty\n')),
  'changed maintenance page': replace(next, file('maintenance.html', '<p>Service</p>')),
  'unexpected test payload': [...next, file('test/extra.conf', 'http {}')],
  'duplicate path': [...next, file(rule, 'return true')],
  'unsafe path': [...next, file('test/../other.lua', 'return true')],
  'embedded null': replace(next, file(rule, 'return "x\0"')),
})) {
  it('rejects ' + name + ' in either direction', () => {
    expect(() => gatewayDelta(previous, candidate)).toThrow();
    expect(() => gatewayDelta(candidate, previous)).toThrow();
  });
}

it('binds a return to the same module, native container and swapped inputs with a fresh generation', () => {
  const { from, to } = gatewayDelta(previous, next);
  expect(from).toBe(luaFingerprint(gatewayFiles(previous)));
  const outbound: GatewayLuaPair = {
    file: rule, from, to, native: luaFingerprint('native'), container: luaFingerprint('gateway'),
    generation: luaFingerprint('first'), previousInfrastructure: luaFingerprint('old'), infrastructure: luaFingerprint('new'),
  };
  const inbound: GatewayLuaPair = {
    ...outbound, from: to, to: from, generation: luaFingerprint('second'),
    previousInfrastructure: outbound.infrastructure, infrastructure: outbound.previousInfrastructure,
  };
  for (const name of ['lua/1rule.lua', 'lua/two-words.lua', 'lua/' + 'x'.repeat(129) + '.lua']) {
    expect(validLuaPair({ ...outbound, file: name })).toBe(false);
    expect(() => gatewayDelta([file(name, 'return 0')], [file(name, 'return 1')]))
      .toThrow(/Only one existing read-only gateway Lua module/);
  }
  expect(validLuaPair({ ...outbound, file: 'lua/' + 'x'.repeat(128) + '.lua' })).toBe(true);
  expect(reverseLuaPair()).toBe(true);
  expect(reverseLuaPair(outbound)).toBe(false);
  expect(reverseLuaPair(undefined, inbound)).toBe(false);
  expect(reverseLuaPair(outbound, inbound)).toBe(true);
  expect(reverseLuaPair(inbound, outbound)).toBe(true);
  for (const key of ['container', 'native', 'file', 'from', 'to', 'previousInfrastructure', 'infrastructure'] as const) {
    const drift = { ...inbound, [key]: key === 'file' ? 'lua/other.lua' : luaFingerprint('different') };
    expect(validLuaPair(drift)).toBe(true);
    expect(reverseLuaPair(outbound, drift)).toBe(false);
    expect(reverseLuaPair(drift, outbound)).toBe(false);
  }
  expect(reverseLuaPair(outbound, { ...inbound, generation: outbound.generation })).toBe(false);
  expect(validLuaPair({ ...outbound, file: 'lua/../bad.lua' })).toBe(false);
  expect(validLuaPair({ ...outbound, native: 'partial' })).toBe(false);
  expect(validLuaPair({ ...outbound, to: from })).toBe(false);
  expect(validLuaPair({ ...outbound, infrastructure: outbound.previousInfrastructure })).toBe(false);
  const extra = { ...outbound, content: 'unexpected' };
  expect(validLuaPair(extra)).toBe(false);
  expect(reverseLuaPair(extra, inbound)).toBe(false);
  const { file: inheritedFile, ...withoutFile } = extra;
  expect(validLuaPair(Object.assign(Object.create({ file: inheritedFile }), withoutFile))).toBe(false);
});
