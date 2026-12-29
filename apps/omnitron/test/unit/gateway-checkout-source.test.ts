import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readGatewayCheckout } from '../../src/infrastructure/gateway-checkout-source.js';
import { gatewayDelta } from '../../src/infrastructure/gateway-lua.js';
import { GatewayReviewRefused } from '../../src/infrastructure/existing-containers.js';
import * as gateway from '../../src/infrastructure/gateway-lua-selection.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const before = '\uFEFFreturn "первый" \r\n\n';
const after = '\uFEFFreturn "второй"\n  ';
const moduleName = 'lua/rule.lua';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'gateway-checkout-')));
  roots.push(root);
  const directory = join(root, 'infra', 'nginx'), file = join(directory, moduleName);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost',
    '-c', 'core.hooksPath=' + devNull, ...args], {
    cwd: root, encoding: 'utf8', stdio: 'pipe',
    env: { PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
  }).trim();
  const write = (path: string, bytes: string | Buffer, mode = 0o644) => {
    fs.writeFileSync(path, bytes);
    fs.chmodSync(path, mode);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  fs.chmodSync(join(root, '.git'), 0o700);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  write(join(root, '.gitignore'), '*.local\n');
  write(join(directory, 'docker-entrypoint.sh'), '#!/bin/sh\n', 0o755);
  write(file, before);
  const a = commit();
  write(file, after);
  const b = commit();
  return { root, directory, file, git, write, commit, a, b, read: () => readGatewayCheckout(root, directory, a, b) };
}

it('reads the exact committed pair in both directions only after HEAD moves, ignoring unrelated changes', async () => {
  const { root, directory, git, write, a, b, file, read } = fixture();
  write(join(root, 'outside'), 'unrelated');
  git('add', 'outside');
  git('replace', a, b);
  const index = join(root, '.git', 'index'), staged = fs.readFileSync(index);
  const forward = await read();
  expect(fs.readFileSync(index)).toEqual(staged);
  expect(git('rev-parse', 'HEAD')).toBe(b);
  const entrypoint = { path: 'docker-entrypoint.sh', mode: '0755', content: '#!/bin/sh\n' };
  expect(forward).toEqual({
    source: [entrypoint, { path: moduleName, mode: '0644', content: before }],
    target: [entrypoint, { path: moduleName, mode: '0644', content: after }],
  });
  expect(gatewayDelta(forward.source, forward.target).file).toBe(moduleName);
  await expect(readGatewayCheckout(root, directory, b, a)).rejects.toThrow(/target commit/);
  git('replace', '-d', a);
  git('checkout', '-q', '--detach', a);
  // A restrictive umask can leave a newly materialized file owner-only.
  fs.chmodSync(file, 0o644);
  await expect(readGatewayCheckout(root, directory, b, a)).resolves.toEqual({ source: forward.target, target: forward.source });
});

it('refuses a checkout that moves after the first HEAD observation', async () => {
  const { read, git, a, b } = fixture();
  const original = gateway.readGatewayTree;
  vi.spyOn(gateway, 'readGatewayTree').mockImplementationOnce(async dir => {
    const live = await original(dir);
    git('update-ref', 'HEAD', a, b);
    return live;
  });
  await expect(read()).rejects.toThrow(/target commit/);
  expect(git('rev-parse', 'HEAD')).toBe(a);
});

it('requires distinct commit IDs and a physical directory under the registered Git root', async () => {
  const { root, directory, a, b, git } = fixture();
  for (const invalid of [a.slice(0, 12), 'HEAD~', b, git('rev-parse', 'HEAD^{tree}')])
    await expect(readGatewayCheckout(root, directory, invalid, b)).rejects.toThrow();
  for (const path of [root, dirname(root), directory + '/.', 'infra/nginx'])
    await expect(readGatewayCheckout(root, path, a, b)).rejects.toThrow();
  await expect(readGatewayCheckout(dirname(directory), directory, a, b)).rejects.toThrow();
  const indirect = join(root, 'alias-root');
  fs.symlinkSync(root, indirect);
  await expect(readGatewayCheckout(indirect, join(indirect, 'infra/nginx'), a, b)).rejects.toThrow(/directory/);
  const alias = join(root, 'alias');
  fs.symlinkSync(dirname(directory), alias);
  await expect(readGatewayCheckout(root, join(alias, 'nginx'), a, b)).rejects.toThrow(/directory/);
  fs.chmodSync(dirname(directory), 0o777);
  await expect(readGatewayCheckout(root, directory, a, b)).rejects.toThrow(/directory/);
});

it('reports restrictive checkout permissions even when Git sees a clean file', async () => {
  const { git, file, read } = fixture();
  fs.chmodSync(file, 0o600);
  expect(git('status', '--porcelain')).toBe('');
  const refusal = read();
  await expect(refusal).rejects.toBeInstanceOf(GatewayReviewRefused);
  await expect(refusal).rejects.toThrow(/permissions .*umask/);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  fs.chmodSync(file, 0o644);
  await expect(read()).resolves.toHaveProperty('target');
});

it('checks staged entries independently of the mounted bytes', async () => {
  const { read, write, git, file } = fixture();
  write(file, before);
  git('add', file);
  write(file, after);
  await expect(read()).rejects.toThrow(/index/);
});

it('reads actual files regardless of index hints, filters, executable-bit settings or ignore rules', async () => {
  const { read, write, git, file, directory, root } = fixture();
  git('config', 'core.fileMode', 'false');
  git('update-index', '--assume-unchanged', file);
  write(join(root, '.git', 'info', 'attributes'), '*.lua filter=fixture\n');
  git('config', 'filter.fixture.required', 'true');
  git('config', 'filter.fixture.clean', 'exit 1');
  await expect(read()).resolves.toBeDefined();
  write(file, before);
  await expect(read()).rejects.toThrow(/files or modes/);
  write(file, after, 0o755);
  await expect(read()).rejects.toThrow(/files or modes/);
  write(file, after);
  write(join(directory, 'ignored.local'), 'other');
  await expect(read()).rejects.toThrow(/files or modes/);
});

it('rejects symbolic and hard links even with identical content', async () => {
  const { read, root, file } = fixture();
  const outside = join(root, 'other');
  fs.renameSync(file, outside);
  fs.symlinkSync(outside, file);
  await expect(read()).rejects.toThrow();
  fs.unlinkSync(file);
  fs.linkSync(outside, file);
  await expect(read()).rejects.toThrow();
});

it('rejects non-regular, non-text and oversized historical inputs independently of a clean target', async () => {
  const { root, directory, file, write, git, commit, b } = fixture();
  fs.unlinkSync(file);
  fs.symlinkSync('../docker-entrypoint.sh', file);
  const link = commit();
  fs.unlinkSync(file);
  write(file, Buffer.from([0xff]));
  const binary = commit();
  write(file, Buffer.alloc(1024 * 1024 + 1, 65));
  const large = commit();
  git('checkout', '-q', '--detach', b);
  fs.chmodSync(file, 0o644);
  for (const source of [link, large])
    await expect(readGatewayCheckout(root, directory, source, b)).rejects.toThrow(/bounded regular files/);
  await expect(readGatewayCheckout(root, directory, binary, b)).rejects.toThrow(/utf-8/i);
});
