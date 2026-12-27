import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutionEngine } from '@xec-sh/core';
import { describe, expect, it, vi } from 'vitest';

import { readPrivateRecord } from '../../src/daemon/execution-journal.js';
import { nodeConfigRoot, type ConfigFile } from '../../src/infrastructure/config-payload.js';
import { containerSpecHash, createContainer, disposeEngine } from '../../src/infrastructure/container-runtime.js';
import {
  existingContainerProbes, nativeFingerprint, preservationDigest, reviewExistingContainers,
} from '../../src/infrastructure/existing-containers.js';
import { applyCheckoutGateway, confirmCheckoutGateway, reviewCheckoutGateway } from '../../src/infrastructure/gateway-checkout.js';
import { luaFingerprint } from '../../src/infrastructure/gateway-lua.js';
import { reverseLuaPair } from '../../src/infrastructure/gateway-lua-pair.js';
import {
  attestGatewayModule, previewGatewayModule, selectGatewayModule,
} from '../../src/infrastructure/gateway-lua-selection.js';
import type { GatewayModuleInput } from '../../src/shared/dto/project.js';
import { observeGateway, type GatewayWorkers } from '../../src/infrastructure/gateway-reload.js';
import { selectDirectGatewayBuild } from '../../src/infrastructure/gateway-static-selector.js';
import { resolveGateway, withInfrastructureScope } from '../../src/infrastructure/service-resolver.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { homeDir, resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';

// Same Alpine OpenResty as the managed handoff qualification. Only loopback
// is reachable in the fixture. No host ports, shared network or daemon.
const image = 'openresty/openresty:alpine@sha256:d105c61207ac7568e3412aa1a0e5b4c8bb5bc818ffac21996068b282c25005b6';
const file = 'lua/rule.lua';
const conf = '/usr/local/openresty/nginx/conf';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const rule = (code: number) => 'return ' + code + ';\n';

// The same bytes are a Lua module and an internal nginx return directive.
// A code above 999 therefore reaches a real -t rejection. init_by_lua
// loads once per configuration, so swapping the file alone cannot pass.
const nginx = [
  'worker_processes 2;',
  'error_log /tmp/qa-notices.log notice;',
  'events { worker_connections 128; }',
  'http {',
  '  include mime.types;',
  '  include portal-upstream.conf;',
  '  init_by_lua_block { package.loaded.qa_rule = dofile("/etc/nginx/lua/rule.lua") }',
  '  server {',
  '    include listen-unix.conf;',
  '    include portal-frontend.conf;',
  '    location = /health { return 200 "ready"; }',
  '    location = /lua { content_by_lua_block { ngx.say(require("qa_rule")) } }',
  '    location = /validate { internal; include /etc/nginx/lua/rule.lua; }',
  '  }',
  '}',
  '',
].join('\n');
const mime = 'types { text/html html; }';
const listen = 'listen 127.0.0.1:80;';
const upstream = 'upstream qa { server 127.0.0.1:9191; }';
const entrypoint = [
  '#!/bin/sh',
  'set -eu',
  'cd ' + conf,
  'cp /etc/nginx/templates/nginx.conf nginx.conf',
  'echo "' + mime + '" > mime.types',
  'echo "' + listen + '" > listen-unix.conf',
  'echo "root $PORTAL_ROOT;" > portal-frontend.conf',
  'echo "' + upstream + '" > portal-upstream.conf',
  'exec /usr/local/openresty/bin/openresty -g "daemon off;"',
  '',
].join('\n');
const payload = (code: number): ConfigFile[] => [
  { path: 'nginx.conf', content: nginx, mode: '0644' },
  { path: 'docker-entrypoint.sh', content: entrypoint, mode: '0755' },
  { path: 'maintenance.html', content: 'maintenance\n', mode: '0644' },
  { path: file, content: rule(code), mode: '0644' },
];

async function portalBuild(portal: string, name: string, text: string) {
  const directory = path.join(portal, name);
  await fs.mkdir(directory);
  await fs.chmod(directory, 0o755);
  await fs.writeFile(path.join(directory, 'index.html'), text);
  await fs.chmod(path.join(directory, 'index.html'), 0o644);
  return { name, tree: await releaseTreeDigest(directory, true) };
}

async function checkoutFixture(engine: ExecutionEngine, repository: string, directory: string) {
  const git = async (...args: string[]) => {
    const result = await engine.execute({ adapter: 'local', command: 'git', cwd: repository, shell: false,
      args: ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'core.hooksPath=/dev/null', ...args],
      envMode: 'replace', env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' }, signal: AbortSignal.timeout(12_000), timeout: 0 });
    expect(result.exitCode).toBe(0);
    return result.stdout.trim();
  };
  const commit = async () => {
    await git('add', '--', 'infra/nginx');
    await git('commit', '-qm', 'Gateway configuration');
    const sha = await git('rev-parse', 'HEAD');
    expect(sha).toMatch(/^[a-f0-9]{40}$/);
    return sha;
  };
  const location = path.join(directory, file);
  const switchTo = async (sha: string) => {
    await git('checkout', '-q', '--detach', sha);
    await fs.chmod(location, 0o644);
  };
  // The private temporary home encloses the tree. Keep the actual bind
  // searchable and pin both public and private modes regardless of umask.
  for (const dir of [repository, path.dirname(directory), directory, path.dirname(location)])
    await fs.chmod(dir, 0o755);
  await git('init', '-q', '--object-format=sha1');
  await fs.chmod(path.join(repository, '.git'), 0o700);
  const sibling = path.join(directory, 'lua/unchanged.lua');
  await fs.writeFile(sibling, 'return true;\n');
  await fs.chmod(sibling, 0o644);
  const a = await commit();
  await fs.writeFile(location, rule(201));
  const b = await commit();
  await switchTo(a);
  return { a, b, switchTo };
}

describe.skipIf(process.env['OMNITRON_TEST_GATEWAY_LUA'] !== 'true')('Linux OpenResty', () => {
  async function exercise(origin: 'managed' | 'checkout' | 'restarted-checkout') {
    const scope = { project: 'lua-' + randomUUID(), stack: 'qa' };
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-linux-')));
    const repository = path.join(home, 'project');
    const root = origin === 'managed' ? nodeConfigRoot(home, scope.project, scope.stack, 'gateway')
      : path.join(repository, 'infra/nginx');
    const portal = path.join(home, 'portal');
    const link = 'current-' + scope.project + '-' + scope.stack;
    const configSha256 = hash(Object.entries({
      'nginx.conf': nginx, 'mime.types': mime + '\n', 'listen-unix.conf': listen + '\n',
      'portal-frontend.conf': 'root /var/www/portal/' + link + ';\n', 'portal-upstream.conf': upstream + '\n',
    }).map(([name, text]) => hash(text) + '  ' + conf + '/' + name).join('\n'));

    const engine = new ExecutionEngine({ defaultShell: false, enableEvents: false, quiet: true,
      preferLocal: false, retry: { retries: 0 } });
    const docker = async (...args: string[]) => {
      const result = await engine.execute({ adapter: 'local', command: 'docker', args,
        shell: false, signal: AbortSignal.timeout(12_000), timeout: 0 });
      expect(result.exitCode).toBe(0);
      return result.stdout.trimEnd();
    };
    let id = '';
    setEnvOverride({ HOME: home });
    try {
      expect(homeDir()).toBe(home);
      await fs.mkdir(portal);
      await fs.chmod(portal, 0o755);
      const a = await portalBuild(portal, '1'.repeat(16), 'static-A');
      const b = await portalBuild(portal, '2'.repeat(16), 'static-B');
      await fs.symlink(a.name, path.join(portal, link));
      for (const entry of payload(200)) {
        const location = path.join(root, entry.path);
        await fs.mkdir(path.dirname(location), { recursive: true, mode: 0o755 });
        await fs.writeFile(location, entry.content);
        await fs.chmod(location, Number.parseInt(entry.mode, 8));
      }
      const checkout = origin !== 'managed' ? await checkoutFixture(engine, repository, root) : undefined;
      if (checkout) await fs.mkdir(path.join(home, '.omnitron'), { recursive: true, mode: 0o700 });
      const bind = path.join(root, 'lua');
      const inode = (await fs.stat(bind)).ino;
      const declaration = () => {
        const spec = withInfrastructureScope(scope.project, scope.stack, () => resolveGateway(
          { image, configDir: checkout ? 'infra/nginx' : '.', staticLinkRoot: portal, staticLinkName: link },
          { host: '127.0.0.1', port: 6379, db: 0 }, checkout ? repository : root));
        spec.ports = [];
        spec.network = 'none';
        spec.extraHosts = [];
        spec.restart = 'no';
        spec.healthCheck = { test: ['CMD-SHELL', '/bin/busybox wget -q -O /dev/null http://127.0.0.1/health'],
          interval: '1s', timeout: '2s', retries: 5 };
        return spec;
      };
      const created = declaration();
      const label = containerSpecHash(created);
      id = await createContainer(created, { fullId: true });
      expect(id).toMatch(/^[a-f0-9]{64}$/);
      const healthy = () => expect.poll(() => docker('inspect', '--format', '{{.State.Health.Status}}', id),
        { timeout: 30_000, interval: 250 }).toBe('healthy');
      await healthy();
      const review = await reviewExistingContainers([created], undefined, scope);
      expect(review.checks.filter(check => check.state !== 'pass')).toEqual([]);
      const member = review.containers[0];
      if (!review.digest || !member || member.id !== id) throw Error('Missing preserved gateway identity');
      const restarted = origin === 'restarted-checkout';
      let activeFingerprint = member.fingerprint;
      if (checkout && restarted) {
        // Restart only this isolated fixture. B will already serve traffic.
        // Its response cannot stand in for the reviewed worker transition.
        const original = await observeGateway(id, file, hash(rule(200)));
        await checkout.switchTo(checkout.b);
        expect(await docker('restart', '--timeout', '2', id)).toBe(id);
        await healthy();
        const [native] = await existingContainerProbes.inspect([id]);
        if (!native || native['Id'] !== id) throw Error('Restart replaced the fixture');
        expect(native['State'].StartedAt).not.toEqual(original.startedAt);
        activeFingerprint = nativeFingerprint(native);
        expect(activeFingerprint).not.toBe(member.fingerprint);
      }
      const verify = async () => {
        const [native] = await existingContainerProbes.inspect([id]);
        if (!native || native['Id'] !== id) throw Error('Gateway container changed');
        if (native['State']?.Health?.Status !== 'healthy') throw Error('Gateway is not healthy');
        expect(nativeFingerprint(native), 'Gateway resource fingerprint').toBe(activeFingerprint);
      };
      const receipt = () => readPrivateRecord<{ phase: string; operation: string; group: GatewayWorkers }>(
        path.join(home, '.omnitron', 'gateway-reloads', id, 'selection.json'));
      const http = (route: string) => docker('exec', id, '/bin/busybox', 'wget', '-q', '-O', '-', 'http://127.0.0.1/' + route);
      const observe = (code: number) => observeGateway(id, file, hash(rule(code)));
      const initialCode = restarted ? 201 : 200;
      const first = await observe(initialCode);
      const check = async (code: number, text: string, signals: number, before?: GatewayWorkers) => {
        await verify();
        const group = await observe(code);
        expect(group).toMatchObject({ id, masterPid: first.masterPid, masterStart: first.masterStart,
          startedAt: first.startedAt, configSha256, sha256: hash(rule(code)) });
        expect(group.workers).toHaveLength(2);
        if (before) {
          for (const worker of before.workers) expect(group.workers).not.toContainEqual(worker);
        } else expect(group).toEqual(first);
        expect((await fs.stat(bind)).ino).toBe(inode);
        expect(await http('health')).toBe('ready');
        expect(await http('lua')).toBe(String(code));
        expect(await http('index.html')).toBe(text);
        const notices = await docker('exec', id, '/bin/cat', '/tmp/qa-notices.log');
        expect(notices.match(/\bsignal 1 \(SIGHUP\) received\b/g) ?? []).toHaveLength(signals);
        return group;
      };

      await check(initialCode, 'static-A', 0);
      if (checkout) {
        const journal = path.join(home, '.omnitron', 'gateway-reloads', id, 'checkout.json');
        const changeCheckout = async (sourceCommit: string, targetCommit: string, retained: typeof created,
          baseline: typeof review, before: GatewayWorkers, from: number, to: number, signals: number) => {
          await checkout.switchTo(targetCommit);
          const planned = declaration(), modulePath = path.join(root, file);
          const materialized = await fs.stat(modulePath);
          const strict = { root: repository, commits: { sourceCommit, targetCommit }, retained: [retained], planned: [planned], baseline };
          const renew = restarted && signals === 1;
          if (renew) await expect(reviewCheckoutGateway(strict)).rejects.toThrow(/native inventory/);
          const change = { ...strict, ...(renew && { revalidate: { digest: baseline.digest!, containers: baseline.containers } }) };
          // A restarted master may have read B. Both cases require the same
          // receipt, one reviewed signal and the complete worker transition.
          expect((await reviewExistingContainers([planned], undefined, scope)).digest).toBeNull();
          const plan = await reviewCheckoutGateway(change);
          expect(plan.operation).toBe('reload');
          expect(plan.group).toEqual({ ...before, sha256: hash(rule(to)) });
          expect(await http('lua')).toBe(String(renew ? to : from));
          const operation = luaFingerprint([change.commits, plan.generation, plan.observed.digest]);
          await applyCheckoutGateway(change, plan, operation, verify);
          await confirmCheckoutGateway({ change, plan, review: operation, verify });

          // The caller still has its old baseline after durable confirmation.
          // A stale plan must fail, and a fresh review can adopt the same workers.
          await expect(applyCheckoutGateway(change, plan, operation, verify)).rejects.toThrow('review superseded');
          const adopt = await reviewCheckoutGateway(change);
          expect(adopt.operation).toBe('adopt');
          expect(adopt.generation).not.toBe(plan.generation);
          const adoption = luaFingerprint([change.commits, adopt.generation, adopt.observed.digest]);
          await applyCheckoutGateway(change, adopt, adoption, verify);
          await confirmCheckoutGateway({ change, plan: adopt, review: adoption, verify });
          const group = await check(to, 'static-A', signals, before);
          expect(group).toEqual(adopt.group);
          expect(await readPrivateRecord(journal)).toMatchObject({ phase: 'confirmed', sourceCommit, targetCommit, operation, group });
          expect(await receipt()).toBeNull();
          expect(await fs.stat(modulePath)).toMatchObject({ ino: materialized.ino, ctimeMs: materialized.ctimeMs });
          expect(await fs.readFile(modulePath, 'utf8')).toBe(rule(to));
          expect(await attestGatewayModule(scope, planned, id, activeFingerprint, label)).toBe(true);
          const accepted = await reviewExistingContainers([planned], undefined, scope);
          expect(accepted.digest).toBeTruthy();
          expect(accepted).toEqual(plan.observed);
          return { planned, accepted, group };
        };
        const forward = await changeCheckout(checkout.a, checkout.b, created, review, first, 200, 201, 1);
        const back = await changeCheckout(checkout.b, checkout.a, forward.planned, forward.accepted, forward.group, 201, 200, 2);
        const latest = { ...review, containers: [{ ...member, fingerprint: activeFingerprint }] };
        expect(back.accepted).toEqual({ ...latest, digest: preservationDigest([created], latest) });
        return;
      }

      const preview = async (from: number, to: number) => {
        const spec = declaration();
        const target = payload(to);
        const { projected, ...selection } = await previewGatewayModule(scope, spec, member, payload(from), target);
        const input: GatewayModuleInput = {
          ...scope, target, operation: luaFingerprint([selection.generation, selection.to]),
          pair: { ...selection, previousInfrastructure: preservationDigest([spec], review),
            infrastructure: preservationDigest([projected], review) },
        };
        return { input, projected };
      };
      const transition = async (from: typeof a, to: typeof b, fromCode: number, toCode: number) => {
        const pair = { sourceTree: from.tree, targetTree: to.tree, targetBuild: to.name };
        const plan = await selectDirectGatewayBuild(portal, link, undefined, { ...pair, check: true });
        if (!('sourceGeneration' in plan) || typeof plan.sourceGeneration !== 'string')
          throw Error('Missing static generation');
        const { input, projected } = await preview(fromCode, toCode);
        const confirmed = { operation: input.operation, phase: 'confirmed' };
        expect(await selectGatewayModule(input, verify)).toEqual(confirmed);
        expect(await selectGatewayModule(input, verify)).toEqual(confirmed);
        expect(await receipt()).toMatchObject({ ...confirmed, group: await observe(toCode) });
        expect(await attestGatewayModule(scope, projected, id, member.fingerprint, label)).toBe(true);
        const apply = { ...pair, previous: from.name, sourceGeneration: plan.sourceGeneration };
        expect(await selectDirectGatewayBuild(portal, link, undefined, apply)).toMatchObject({ previous: from.name, digest: to.name });
        return input;
      };

      const invalid = await preview(200, 1000);
      const refused = { phase: 'refused', operation: invalid.input.operation };
      expect(await selectGatewayModule(invalid.input, verify)).toEqual(refused);
      expect(await selectGatewayModule(invalid.input, verify)).toEqual(refused);
      expect(await receipt()).toMatchObject({ ...refused, group: first });
      await check(200, 'static-A', 0);

      const forward = await transition(a, b, 200, 201);
      const second = await check(201, 'static-B', 1, first);
      const reverse = await transition(b, a, 201, 200);
      expect(reverseLuaPair(forward.pair, reverse.pair)).toBe(true);
      await expect(selectGatewayModule(forward, verify)).rejects.toThrow();
      const third = await check(200, 'static-A', 2, second);

      // Drop only a successful response after the real engine delivered HUP.
      // The native notice log counts actual signals independently of this fault.
      const lost = await preview(200, 201);
      const execute = ExecutionEngine.prototype.execute;
      let dropped = 0;
      const fault = vi.spyOn(ExecutionEngine.prototype, 'execute').mockImplementation(async function dropHupReply(this: ExecutionEngine, command) {
        const result = await execute.call(this, command);
        if (command.command === 'docker' && command.args?.join(' ') === 'kill --signal=HUP ' + id &&
            result.exitCode === 0 && result.stdout.trim() === id) {
          dropped++;
          throw Error('Lost Docker reply');
        }
        return result;
      });
      try {
        await expect(selectGatewayModule(lost.input, verify)).rejects.toThrow('outcome is unknown');
        await expect(selectGatewayModule(lost.input, verify)).rejects.toThrow('reconciliation');
        expect(dropped).toBe(1);
      } finally {
        fault.mockRestore();
      }
      await expect.poll(async () => {
        const group = await observe(201);
        return group.workers.length === 2 && third.workers.every(old => group.workers.every(w => w.pid !== old.pid));
      }, { timeout: 20_000, interval: 300 }).toBe(true);
      await check(201, 'static-A', 3, third);
      expect(await receipt()).toMatchObject({ operation: lost.input.operation, phase: 'reloading' });
      await expect(attestGatewayModule(scope, lost.projected, id, member.fingerprint, label)).rejects.toThrow('reconciliation');
    } finally {
      try {
        if (/^[a-f0-9]{64}$/.test(id)) await docker('rm', '--force', '--volumes', id);
      } finally {
        resetEnvCache();
        await Promise.all([engine.dispose(), disposeEngine(), fs.rm(home, { recursive: true, force: true })]);
      }
    }
  }

  it('validates, reloads and returns managed and checkout gateways without repeating a signal', async () => {
    expect(process.platform).toBe('linux');
    // Each fixture owns its own native lifetime, journal and home. Leave the
    // managed receiver's unacknowledged dispatch intact through teardown.
    await exercise('managed');
    await exercise('checkout');
    await exercise('restarted-checkout');
    // A skipped or undiscovered test must not qualify the application job.
    const evidence = process.env['OMNITRON_TEST_EVIDENCE_DIR'];
    if (evidence) {
      const commit = process.env['OMNITRON_TEST_SOURCE_COMMIT'];
      if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Missing gateway qualification commit');
      await fs.mkdir(evidence, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(evidence, 'gateway-lua-linux.sha'), commit, { flag: 'wx', mode: 0o600 });
    }
  }, 240_000);
});
