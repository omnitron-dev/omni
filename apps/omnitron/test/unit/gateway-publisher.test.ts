import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, mkdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { GatewayHandoff, gatewaySelection, type GatewayGeneration, type GatewayWitness } from '../../src/infrastructure/gateway-handoff.js';
import { GatewayPublisher, attestPublication, gatewayPublicationDigest, listenForPublication,
  reviewGatewayPublication, type GatewayPublication } from '../../src/infrastructure/gateway-publisher.js';
import { verifyGatewayRender, type GatewayRenderHost } from '../../src/infrastructure/gateway-render.js';
import { GATEWAY_STATIC_ROOT } from '../../src/services/static-carry-forward.js';
import { privateControlClient } from '../../src/daemon/private-control-client.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { initialGatewayDigest, RemoteDeployer, type InitialGatewayReview } from '../../src/services/remote-deployer.service.js';
import { managedInstallationDigest } from '../../src/project/managed-handoff.js';
import { topologyRevision } from '../../src/project/topology-plan.js';
import type { SlotReview } from '../../src/config/managed-handoff.js';

const scope = { project: 'shop', stack: 'public' };
const rootDirs: string[] = [];
const script = 'GATEWAY_LIVE_ROUTES:=auto --check-live-route link_to "$live" "routes-$scope/$generation" upstream_dir="$live" keepalive_requests 1;';
const template = 'server unix:$$;' + '$' + '{UPSTREAM_REQUEST_LIMIT}';
const sum = (text: string) => createHash('sha256').update(text).digest('hex');
const binding = { uid: 1003, container: '1'.repeat(64), volume: 'shop-public-gateway-upstreams', startedAt: new Date().toISOString(),
  entrypointSha256: sum(script), templateSha256: sum(template) };

afterEach(async () => {
  for (const root of rootDirs.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fleet-')));
  rootDirs.push(root);
  await chmod(root, 0o755);
  const generation = async (slot: 'a' | 'b'): Promise<GatewayGeneration> => {
    const build = slot.repeat(16);
    const dir = join(root, build);
    await mkdir(dir);
    await chmod(dir, 0o755);
    await writeFile(join(dir, 'index.html'), 'bundle ' + slot, { mode: 0o644 });
    await chmod(join(dir, 'index.html'), 0o644);
    return { slot, build, manifestSha256: slot.repeat(64), tree: await releaseTreeDigest(dir, true),
      inventory: '7'.repeat(64), owner: 'owner.1', listeners: { api: randomUUID(), stream: randomUUID() } };
  };
  const [a, b] = await Promise.all([generation('a'), generation('b')]);
  const current = join(root, 'current-shop-public');
  await symlink(a.build, current);
  const gateway = new GatewayHandoff(root, scope);
  const before = gatewaySelection(scope, a), after = gatewaySelection(scope, b);
  const admission = '9'.repeat(64);
  const grant: GatewayPublication = { protocol: 1, ...scope, source: a, operation: 'adopt', binding, admission,
    expiresAt: Date.now() + 150000 };
  const adoption = { operation: 'adopt' as const, source: before.id, admission };
  const publication = { operation: 'switch' as const, source: before.id, target: after.id };
  const witness = vi.fn<GatewayWitness>(async () => {});
  return { root, current, a, b, gateway, before, after, grant, adoption, publication, witness };
}

it('publishes under a scoped private Netron command and rechecks the existing static selector', async () => {
  const { root, gateway, grant, adoption, before, current, witness } = await fixture();
  const socket = join(root, 'g.sock');
  const publisher = new GatewayPublisher(gateway, grant);
  const finished = listenForPublication(socket, process.getuid!(), publisher);
  for (let i = 0; i < 200 && !await lstat(socket).catch(() => undefined); i++) await delay(10);
  const client = await privateControlClient<GatewayPublisher>(socket, 'OmnitronGatewayPublication', 5000);
  try {
    await expect(attestPublication(client.service, { ...scope, stack: 'private' }, adoption, witness, async () => {}))
      .rejects.toThrow('does not match');
    await expect(attestPublication(client.service, scope, { ...adoption, admission: 'a'.repeat(64) }, witness, async () => {}))
      .rejects.toThrow('does not match');
    expect(await readlink(current)).toBe(grant.source.build);
    await expect(attestPublication(client.service, scope, adoption, witness, async () => {})).resolves.toEqual(before);
    expect(await finished).toEqual(before);
    expect(await readlink(current)).toBe('live-shop-public/portal');
    expect(witness.mock.calls).toEqual([[before, 'serving'], [before, 'attached']]);
  } finally { await client.close(); }
});

it('refuses a stale grant, a swapped socket and a non-live entrypoint before changing the selector', async () => {
  const { grant, gateway, current, witness, adoption } = await fixture();
  expect(() => reviewGatewayPublication({ ...grant, stack: 'other' }, gatewayPublicationDigest(grant))).toThrow();
  expect(() => new GatewayPublisher(gateway, { ...grant, expiresAt: Date.now() - 500 })).toThrow();
  expect(() => new GatewayPublisher(gateway, { ...grant, binding: { ...binding, volume: 'different' } })).toThrow();
  await expect(attestPublication(new GatewayPublisher(gateway, grant), scope, adoption, witness,
    async () => { throw Error('old entrypoint'); })).rejects.toThrow('old entrypoint');
  expect(await readlink(current)).toBe(grant.source.build);
  expect(await gateway.hasSelectionState()).toBe(false);
});

it('requires the container to see the mounted links after adoption and reconciles only the incumbent', async () => {
  const { gateway, grant, adoption, witness, before, b } = await fixture();
  const stages: string[] = [];
  const attach = (visible: boolean) => attestPublication(new GatewayPublisher(gateway, grant), scope, adoption, witness,
    async (_grant, selection, stage) => {
      stages.push(stage);
      if (stage === 'attached') {
        expect(selection).toEqual(before);
        expect(await gateway.selected()).toEqual(before);
        if (!visible) throw Error('stale gateway mount');
      }
    });
  await expect(attach(false)).rejects.toThrow('stale gateway mount');
  expect(await gateway.selected()).toEqual(before);
  await expect(gateway.adopt({ ...b, slot: 'a' }, witness)).rejects.toThrow('adoption');
  await expect(attach(true)).resolves.toEqual(before);
  expect(stages).toEqual(['adopt', 'adopt', 'attached', 'adopt', 'adopt', 'attached']);
});

it.each(['missing', 'expiring'] as const)('refuses a %s drain review before touching the selector', async mode => {
  const { gateway, grant, a, b, before, publication, witness } = await fixture();
  await gateway.adopt(a, witness);
  delete grant.admission;
  if (mode === 'expiring') grant.expiresAt = Date.now() + 65_000;
  const publisher = new GatewayPublisher(gateway, { ...grant, operation: 'switch', target: b });
  const drain = vi.fn(async () => {});
  await expect(attestPublication(publisher, scope, publication, witness, async () => {},
    mode === 'missing' ? undefined : drain)).rejects.toThrow(/drain/);
  expect(drain).not.toHaveBeenCalled();
  expect(await gateway.selected()).toEqual(before);
});

it.each(['accepted', 'busy', 'lost readiness', 'render changed'])(
  'checks the new route on both sides of draining before accepting a Fleet switch, %s', async mode => {
    const { gateway, grant, a, b, before, after, publication, witness } = await fixture();
    await gateway.adopt(a, witness);
    delete grant.admission;
    const approved: GatewayPublication = { ...grant, operation: 'switch', target: b };
    const publisher = new GatewayPublisher(gateway, approved);
    const log: string[] = [];
    const result = attestPublication(publisher, scope, publication, async (selection, phase) => {
      log.push(phase + '-' + selection.generation.slot);
      if (mode === 'lost readiness' && selection.id === after.id && log.includes('drain'))
        throw Error('target readiness lost');
    }, async (_grant, selection, stage) => {
      if (stage === 'selected' && selection.id === after.id && log.includes('drain') && mode === 'render changed')
        throw Error('target render changed');
    }, async (review, from, to) => {
      expect(review).toEqual(approved);
      expect(from).toEqual(before);
      expect(to).toEqual(after);
      expect(await gateway.selected()).toEqual(to);
      log.push('drain');
      if (mode === 'busy') throw Error('busy streaming connection');
    });
    if (mode === 'accepted') {
      await expect(result).resolves.toEqual(after);
      expect(log).toEqual(['serving-a', 'standby-b', 'serving-b', 'drain', 'serving-b']);
      expect(await gateway.selected()).toEqual(after);
    } else {
      await expect(result).rejects.toThrow(/busy streaming|target readiness|target render/);
      expect(log.slice(-2)).toEqual(['return-a', 'serving-a']);
      expect(await gateway.selected()).toEqual(before);
    }
  });

it('returns an unconfirmed switch under the same lock and will not repeat it', async () => {
  const { gateway, a, b, witness, grant, publication, before } = await fixture();
  await gateway.adopt(a, witness);
  delete grant.admission;
  const publish = () => new GatewayPublisher(gateway, { ...grant, operation: 'switch', target: b });
  const broken: GatewayWitness = async (slot, phase) => {
    if (slot.generation.slot === 'b' && phase === 'serving') throw Error('listener unavailable');
  };
  const drain = vi.fn(async () => {});
  await expect(attestPublication(publish(), scope, publication, broken, async () => {}, drain)).rejects.toThrow('listener unavailable');
  expect(await gateway.selected()).toEqual(before);
  await expect(attestPublication(publish(), scope, publication, witness, async () => {}, drain)).rejects.toThrow('already rolled back');
  expect(drain).not.toHaveBeenCalled();
});

it('recovers an interrupted publication only when the reviewed journal has exactly the same endpoints', async () => {
  const { gateway, a, b, witness, grant, publication, before, root } = await fixture();
  await gateway.adopt(a, witness);
  const broken: GatewayWitness = async (slot, phase) => {
    if (phase === 'return' || (slot.generation.slot === 'b' && phase === 'serving')) throw Error('connection lost');
  };
  delete grant.admission;
  await expect(attestPublication(new GatewayPublisher(gateway, { ...grant, operation: 'switch', target: b }),
    scope, publication, broken, async () => {}, async () => {})).rejects.toThrow('connection lost');
  const rejoin = (target: GatewayGeneration) => attestPublication(
    new GatewayPublisher(new GatewayHandoff(root, scope), { ...grant, operation: 'recover', target }),
    scope, { operation: 'recover' }, witness, async () => {});
  await expect(rejoin({ ...b, listeners: { api: randomUUID(), stream: randomUUID() } })).rejects.toThrow('journal differs');
  await expect(rejoin(b)).resolves.toEqual(before);
  await expect(rejoin(b)).resolves.toEqual(before);
});

it('cannot use a closed, delegated worker assignment for a listener-only exchange', async () => {
  const { a, b, after, before, root, gateway, witness } = await fixture();
  await gateway.adopt(a, witness);
  await gateway.switch(before.id, b, witness);
  await writeFile(join(root, '.live-shop-public.json'), JSON.stringify({
    from: before.id, to: after.id, state: 'accepted', work: 'a'.repeat(64), assignment: 'b'.repeat(64),
  }));
  await expect(gateway.moveRequests(b, { ...a, build: b.build, tree: b.tree, manifestSha256: b.manifestSha256 },
    witness, async () => {})).rejects.toThrow('published request group');
  expect(await gateway.selected()).toEqual(after);
});

it('uses both the registered administrative lease and the receiver and never retries an ambiguous acknowledgement', async () => {
  const { grant } = await fixture();
  const runtime = { root: '/opt/fixture', executable: '/opt/fixture/node', commit: 'a'.repeat(40),
    execution: { mode: 'resident', protocol: 1, ownerId: 'verified', pid: 111, epoch: 111, lifetime: 'host-token' } };
  const target = { registrationId: randomUUID(), host: 'localhost', expectedHostFingerprint: 'fixture' };
  const review = { ...grant, source: { ...grant.source, owner: stackDefinitionFingerprint(runtime) } };
  const digest = gatewayPublicationDigest(review);
  const receiver = vi.fn(async () => 'checked');
  const deployer = new RemoteDeployer({} as never, {} as never);
  const administrative = vi.fn(async (_target: unknown, command: string) => {
    expect(command).toContain('omnitron --json fleet gateway-operation ');
    expect(command).toContain(digest);
    return JSON.stringify({ ok: true, data: { digest, operation: 'adopt' } });
  });
  const account = { uid: binding.uid };
  const lease = vi.fn(async (_target: unknown, _action: string, run: () => Promise<unknown>) => run());
  Object.assign(deployer, { sshExec: administrative, underLease: lease,
    inspectInstalledBundle: async () => ({ applicationRuntime: runtime, managed: { applicationAccount: account } }) });
  await expect(deployer.withGatewayPublication(target, review, digest, receiver)).resolves.toBe('checked');
  expect(lease).toHaveBeenCalledOnce();
  administrative.mockResolvedValueOnce(JSON.stringify({ ok: true, data: { digest: 'wrong' } }));
  await expect(deployer.withGatewayPublication(target, review, digest, receiver)).rejects.toThrow('was not confirmed');
  account.uid++;
  await expect(deployer.withGatewayPublication(target, review, digest, receiver)).rejects.toThrow('service account');
  await expect(deployer.withGatewayPublication({ ...target, registrationId: '' }, review, digest, receiver)).rejects.toThrow('registered');
  expect(administrative).toHaveBeenCalledTimes(2);
  expect(receiver).toHaveBeenCalledTimes(2);
});

it.each(['accepted', 'lost reply', 'lost proof', 'replaced policy'] as const)(
  'binds adoption to the registered peer and checks the resulting route exactly once (%s)', async mode => {
    const { gateway, grant, a, b, witness, current } = await fixture();
    const runtime = { root: '/opt/example', executable: '/opt/example/node', commit: 'a'.repeat(40),
      execution: { mode: 'resident', protocol: 1, ownerId: 'enrolled', pid: 407, epoch: 1, lifetime: 'birth' } };
    const target = { registrationId: randomUUID(), host: 'registered', sshPort: 2222, username: 'root',
      expectedHostFingerprint: 'pin' };
    const owner = stackDefinitionFingerprint(runtime);
    const selection = gatewaySelection(scope, { ...a, owner });
    const slot = (g: GatewayGeneration): SlotReview => ({ build: g.build, tree: g.tree,
      identity: { release: 'release-' + g.slot, prepared: g.tree, manifestSha256: g.manifestSha256 },
      apps: Object.keys(g.listeners).map(name => ({ name, directory: name + g.slot, artifactSha256: g.tree,
        file: 'dist/main.js', processes: [], operations: { http: ['status'] },
        ...(g.slot === 'b' && { requestOnly: { directory: name + '-passive', file: 'dist/passive.js',
          adapterSha256: g.tree, profile: { portOffset: 10000, processes: [] } } }) })) });
    const slots = { a: slot(a), b: slot(b) };
    const apps = Object.entries(a.listeners).map(([role, generation]) => ({ name: 'shop/deployed/' + role, generation }));
    const review: InitialGatewayReview = { ...scope, binding, membership: sum('members'), definition: sum('deployment'),
      expiresAt: grant.expiresAt, policy: { protocol: 1, owner, inventory: a.inventory, slots, nodeId: target.registrationId,
        sockets: { container: binding.container, volume: binding.volume, ports: { api: 4000, stream: 4001 }, offset: 10000 },
        initial: { route: selection.id, operationId: randomUUID(), expiresAt: grant.expiresAt,
          source: { project: scope.project, stack: 'deployed', phase: 'running', revision: 2, apps },
          listeners: apps.map(({ name: app }, index) => ({ app, pid: 700 + index, port: 4000 + index, host: '0.0.0.0',
            transport: 'http', process: 'http' })) } } };
    const { membership, definition, policy } = review;
    const digest = initialGatewayDigest(target, review);
    const admission = topologyRevision(['omnitron/initial-route/v1', scope.project, scope.stack, policy, membership]);
    const receipt = { protocol: 1, ...scope, route: selection.id };
    const proof = { ...receipt, membership, definition, installations: managedInstallationDigest(slots.b) };
    const deployer = new RemoteDeployer({} as never, {} as never);
    const ready = Promise.withResolvers<GatewayPublisher>();
    const sshExec = vi.fn(async (_target: unknown, command: string) => {
      const [, encoded, digest] = /^omnitron --json fleet gateway-operation '([A-Za-z0-9_-]+)' --review '([a-f0-9]{64})'$/.exec(command)!;
      const publication: GatewayPublication = JSON.parse(Buffer.from(encoded!, 'base64url').toString());
      const publisher = new GatewayPublisher(gateway, publication);
      ready.resolve(publisher);
      expect(publication).toEqual({ ...grant, source: selection.generation, admission });
      expect(gatewayPublicationDigest(publication)).toBe(digest);
      expect(await publisher.finish()).toEqual(selection);
      return JSON.stringify({ ok: true, data: { digest, operation: 'adopt' } });
    });
    Object.assign(deployer, { sshExec, underLease: async (_node: unknown, _step: unknown, run: () => Promise<void>) => run(),
      inspectInstalledBundle: async () => ({ applicationRuntime: runtime, managed: { applicationAccount: { uid: binding.uid } } }) });
    const rpc = vi.fn(async (method: string, payload: unknown, beforeSend?: () => Promise<void>) => {
      await beforeSend!();
      if (method === 'adoptNodeInitialRoute') {
        expect(payload).toEqual({ ...scope, digest: admission });
        await attestPublication(await ready.promise, scope, { operation: 'adopt', source: selection.id, admission },
          witness, async () => {});
        if (mode !== 'accepted') throw Error('connection lost');
        return receipt;
      }
      expect(payload).toEqual(scope);
      if (method === 'reviewNodeInitialRoute') return { ...proof, source: slots.a.identity, target: slots.b.identity,
        digest: mode === 'replaced policy' ? sum('unreviewed') : admission };
      if (method !== 'inspectNodeHandoff') throw Error('unexpected RPC');
      return { ...proof, route: (await gateway.selected()).id, runtime: 'deployed', revision: mode === 'lost proof' ? 3 : 2,
        owner, inventory: a.inventory, manifestSha256: a.manifestSha256 };
    });
    const connector = { pinnedService: vi.fn(() => rpc) };
    await expect(deployer.adoptInitialGateway({ ...target, sshPort: 2200 }, connector, review, digest)).rejects.toThrow('approval');
    expect(connector.pinnedService).not.toHaveBeenCalled();
    const result = deployer.adoptInitialGateway(target, connector, review, digest);
    if (mode === 'replaced policy') {
      await expect(result).rejects.toThrow('recipient did not confirm');
      expect(sshExec).not.toHaveBeenCalled();
      expect(await readlink(current)).toBe(a.build);
      return;
    }
    if (mode === 'lost proof') await expect(result).rejects.toThrow('unconfirmed');
    else await expect(result).resolves.toMatchObject({ ...proof, digest: admission, reconciled: mode === 'lost reply' });
    expect(connector.pinnedService).toHaveBeenCalledWith(target.host, 9700, target.registrationId,
      JSON.stringify([target.registrationId, target.host, 2222, 'root', 'pin']), 'OmnitronProject');
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'reviewNodeInitialRoute', 'adoptNodeInitialRoute', 'inspectNodeHandoff']);
    expect(sshExec).toHaveBeenCalledOnce();
    expect(witness.mock.calls).toEqual([[selection, 'serving'], [selection, 'attached']]);
  });

it('restricts the same-build return to the exact request group and checks it on each witness', async () => {
  const { gateway, a, b, witness, after, before, root } = await fixture();
  const next: GatewayGeneration = { ...b, slot: 'a', listeners: { api: randomUUID(), stream: randomUUID() } };
  await gateway.adopt(a, witness);
  await gateway.switch(before.id, b, witness);
  const verify = vi.fn(async () => {});
  await expect(gateway.switch(after.id, next, witness)).rejects.toThrow('Incompatible');
  await expect(gateway.moveRequests(b, { ...next, build: a.build }, witness, verify)).rejects.toThrow('preserve');
  await expect(gateway.moveRequests(b, next, witness, async () => { throw Error('requests gone'); })).rejects.toThrow('requests gone');
  expect(await gateway.selected()).toEqual(after);
  const accepted = await gateway.moveRequests(b, next, witness, verify);
  expect(verify).toHaveBeenCalledTimes(3);
  const restarted = new GatewayHandoff(root, scope);
  await expect(restarted.switch(accepted.id, b, witness)).rejects.toThrow('reviewed request');
  await expect(restarted.moveRequests(next, { ...b, listeners: a.listeners }, witness, verify)).rejects.toThrow('published request');
  expect(await restarted.moveRequests(next, b, witness, verify)).toEqual(after);
  expect(await restarted.moveRequests(next, b, witness, verify)).toEqual(after);
});

it('validates read-only mounts, restart inputs, rendered listeners and active links in the actual namespace', async () => {
  const { before } = await fixture();
  const dir = join(homedir(), '.omnitron/stack-config/shop/public/gateway');
  const p = '/var/www/portal', live = p + '/live-shop-public', current = p + '/current-shop-public';
  const environment = ['PORTAL_ROOT=' + current, 'GATEWAY_UPSTREAM_TRANSPORT=unix'];
  const mounts = [
    { Destination: '/docker-entrypoint.sh', Source: join(dir, 'docker-entrypoint.sh'), Type: 'bind', RW: false },
    { Destination: '/etc/nginx/templates/nginx.conf', Source: join(dir, 'nginx.conf'), Type: 'bind', RW: false },
    { Destination: p, Source: GATEWAY_STATIC_ROOT, Type: 'bind', RW: false },
    { Destination: '/run/omnitron/upstreams', Source: '/run/sockets', Type: 'volume', RW: false, Name: binding.volume },
  ];
  const frontend = ['root ' + current + ';', 'location = /generation.json { return 404; }',
    'location ~ "^/[^/]+[.]sock(?:/|$)" { return 404; }',
    'location ~ "^/(?:current|live|routes)-shop-public(?:/|$)" { return 404; }'].join('\n');
  const layout = ['upstream backend { server ${UPSTREAM_API_ENDPOINT}; ${UPSTREAM_REQUEST_LIMIT} }',
    'upstream events { server ${UPSTREAM_STREAM_ENDPOINT}; ${UPSTREAM_REQUEST_LIMIT} }',
    'server { proxy_next_upstream off; }'].join('\n');
  const nginx = layout.replace('${UPSTREAM_API_ENDPOINT}', 'unix:' + live + '/api.sock')
    .replace('${UPSTREAM_STREAM_ENDPOINT}', 'unix:' + live + '/stream.sock')
    .replaceAll('${UPSTREAM_REQUEST_LIMIT}', 'keepalive_requests 1;');
  const active = ['live-shop-public/portal', 'routes-shop-public/' + before.id];
  const host: GatewayRenderHost = {
    inspect: async () => ({ id: binding.container, name: '/shop-public-gateway', healthy: 'healthy', started: binding.startedAt,
      path: '/bin/sh', args: ['/docker-entrypoint.sh'], mounts, environment }),
    read: async path => {
      if (path === '/docker-entrypoint.sh') return script;
      if (path === '/etc/nginx/templates/nginx.conf') return layout;
      if (path.endsWith('portal-frontend.conf')) return frontend;
      if (path.endsWith('portal-upstream.conf')) return 'disable_symlinks on from=$document_root;\nautoindex off;';
      return nginx;
    },
    links: async () => active,
  };
  const check = (view = host) => verifyGatewayRender(scope, { ...binding, templateSha256: sum(layout) }, before, 'selected', view);
  await check();
  await expect(check({ ...host, links: async () => ['live-shop-public/portal', 'routes-shop-public/other'] })).rejects.toThrow('not visible');
  await expect(check({ ...host, read: async path => path === '/docker-entrypoint.sh' ? 'legacy' : host.read(path) })).rejects.toThrow('cannot retain');
  await expect(check({ ...host, read: async path => path.includes('/conf/nginx.conf') ? 'server unix:/run/legacy;' : host.read(path) }))
    .rejects.toThrow('does not render');
  environment.push('GATEWAY_LIVE_ROUTES=0');
  await expect(check()).rejects.toThrow('startup');
  environment.pop();
  mounts[2]!.RW = true;
  await expect(check()).rejects.toThrow('mounts');
});
