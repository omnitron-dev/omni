/**
 * A deployment under whoever was acting.
 *
 * A deployment stopped and started every app under the people using the
 * platform, and nothing told them: requests landed in restarts and failed as
 * an outage would, and a tester's report described the deployment instead of
 * the product. Measured on sample/test on 2026-09-29, polling through the
 * gateway once a second while release d531ab26 went out: main's API answered
 * 503 for ~3 s in the middle of it, with no warning before and nothing to say
 * why — and every other app restarted at its own moment.
 *
 * `MaintenanceLock` holds the platform at the gateway for the length of a
 * deployment, warned `noticeSeconds` ahead, renewed while the deployment
 * lives and expiring by itself when it does not, lifted only when the
 * platform answers through the gateway. These cases drive it against a node
 * that runs the same shell it is given — a Redis kept in memory, and a
 * gateway that answers `/_/maintenance` and the probe as the real Lua does
 * (sample `infra/nginx/lua/maintenance_check.lua`, proven live there).
 */

import { describe, it, expect, vi } from 'vitest';

import {
  DEPLOY_KEY,
  NOTICE_KEY,
  MaintenanceLock,
  gatewayCommand,
  readMaintenanceState,
  redisCommand,
  runningGatewaySite,
  runningGatewaySites,
  type MaintenanceTiming,
} from '../../src/services/maintenance-lock.js';

/** POSIX-ish words: single quotes, `'\''`, backslash outside quotes. */
function words(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end);
      started = true;
      i = end;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

function updateAction(script: string) {
  if (!script.includes('EVAL')) return;
  const cli = words(words(script)[5]!);
  return cli[cli.indexOf('EVAL') + 5];
}

const gateway = 'a'.repeat(64);
const generation = gateway + ' 2026-03-01T12:00:00.000Z true';
interface Node {
  run: (script: string) => Promise<string>;
  keys: Map<string, { value: string; ttl: number | null }>;
  log: string[];
  /** Whether the gateway reads the database the lock writes. */
  gatewayDb: number;
  running: boolean;
  appsAnswer: boolean;
}

function node(opts: Partial<Pick<Node, 'gatewayDb' | 'running' | 'appsAnswer'>> = {}): Node {
  const keys = new Map<string, { value: string; ttl: number | null }>();
  const log: string[] = [];
  const n: Node = {
    keys,
    log,
    gatewayDb: opts.gatewayDb ?? 15,
    running: opts.running ?? true,
    appsAnswer: opts.appsAnswer ?? true,
    run: async (script) => {
      const w = words(script);
      if (w[0] === 'docker' && w[1] === 'ps') return n.running ? 'sample-test-gateway\nsample-test-redis\n' : '';
      if (w[0] === 'docker' && w[1] === 'inspect') return n.running ? generation : '';
      if (w[0] === 'docker' && w[1] === 'exec' && w[2] === 'sample-test-redis' && w[3] === 'sh' && w[4] === '-c') {
        const inner = w[5]!;
        const cli = words(inner.slice(inner.indexOf('exec redis-cli ') + 'exec redis-cli '.length));
        const db = Number(cli[cli.indexOf('-n') + 1]);
        const [cmd, ...args] = cli.slice(cli.indexOf('-n') + 2);
        const store = db === 15 ? keys : new Map(); // only DB 15 is modelled
        if (cmd === 'EVAL') {
          const [lua, count, deploy, notice, action, prior, warning, value, ttl] = args;
          expect([count, deploy, notice]).toEqual(['2', DEPLOY_KEY, NOTICE_KEY]);
          expect(lua).toContain("redis.call('PTTL'");
          log.push(action!);
          const d = store.get(DEPLOY_KEY), a = store.get(NOTICE_KEY);
          if (action === 'release' && !d && !a) return '0';
          if ((d ? d.value !== prior || !(d.ttl > 0) : !!prior) || (a ? a.value !== warning || !(a.ttl > 0) : !!warning)) return '-1';
          if (action === 'release') {
            for (const k of [DEPLOY_KEY, NOTICE_KEY]) store.delete(k);
          } else if (action !== 'check') {
            store.set(action === 'announce' ? NOTICE_KEY : DEPLOY_KEY, { value: value!, ttl: Number(ttl) });
            if (a) store.delete(NOTICE_KEY);
          }
          return '1';
        }
        log.push(`${cmd} ${args[0]}`);
        if (cmd === 'SET') {
          const ex = args.indexOf('EX');
          store.set(args[0]!, { value: args[1]!, ttl: ex >= 0 ? Number(args[ex + 1]) : null });
          return 'OK';
        }
        if (cmd === 'DEL') {
          let removed = 0;
          for (const k of args) if (store.delete(k)) removed++;
          return String(removed);
        }
        throw new Error(`unexpected redis command ${cmd}`);
      }
      if (w[0] === 'docker' && w[1] === 'exec' && (w[2] === 'sample-test-gateway' || w[2] === gateway) && w[3] === 'wget') {
        const url = w[w.length - 1]!;
        const path = url.replace('http://127.0.0.1', '');
        const header = w.find((x) => x.startsWith('X-Maintenance-Probe: '));
        // The gateway reads ITS database; a lock written elsewhere it does not see.
        const seen = n.gatewayDb === 15 ? keys : new Map<string, { value: string }>();
        const deploy = seen.get(DEPLOY_KEY);
        if (path === '/_/maintenance') {
          return JSON.stringify(deploy ? { active: true, reason: 'deploy' } : { active: false, reason: null });
        }
        if (deploy) {
          const probe = (JSON.parse(deploy.value) as { probe: string }).probe;
          if (header !== `X-Maintenance-Probe: ${probe}`) throw new Error('wget: server returned error: HTTP/1.1 503');
        }
        if (!n.appsAnswer) throw new Error('wget: server returned error: HTTP/1.1 503');
        return path === '/api/main/health' ? '{"status":"online"}' : 'ok';
      }
      throw new Error(`unexpected script: ${script}`);
    },
  };
  return n;
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(), child: vi.fn() } as never;
const noWait = async () => undefined;
const FAST: MaintenanceTiming = {
  noticeSeconds: 60,
  etaSeconds: 180,
  ttlSeconds: 600,
  renewSeconds: 60,
  capSeconds: 1800,
  seenWithinMs: 50,
  probeWithinMs: 50,
};
const site = (n: Node) => ({ run: n.run, prefix: 'sample-test', db: 15, release: 'sample-r1' });

describe('the commands it sends', () => {
  it('writes to the gateway’s database, and reads no password onto a command line', () => {
    const cmd = redisCommand({ prefix: 'sample-test', db: 15 }, ['SET', DEPLOY_KEY, '{"a":"b\'c"}', 'EX', '600']);
    expect(cmd).toContain("docker exec 'sample-test-redis' sh -c");
    expect(cmd).toContain('-n 15');
    expect(cmd).toContain('REDISCLI_AUTH="$REDIS_PASSWORD"');
    // A value with a quote in it arrives whole.
    const inner = words(cmd)[5]!;
    expect(words(inner.slice(inner.indexOf('exec redis-cli ') + 15))).toEqual([
      '--no-auth-warning', '-n', '15', 'SET', DEPLOY_KEY, '{"a":"b\'c"}', 'EX', '600',
    ]);
  });

  it('asks the gateway from its own loopback — the probe is not honoured from the onion', () => {
    expect(gatewayCommand({ prefix: 'sample-test' }, '/api/main/health', 'tok')).toBe(
      "docker exec 'sample-test-gateway' wget -q -T 10 -O - --header 'X-Maintenance-Probe: tok' 'http://127.0.0.1/api/main/health'",
    );
  });
});

// Only container discovery and generation are synthetic. Send the actual
// EVAL arguments to private Redis and the HTTP probes to a loopback fixture.
const binary = process.env['TITAN_TEST_REDIS_BIN'];
describe.skipIf(binary === undefined)('maintenance ownership on Redis', () => {
  it('fences late claim, renewal and release even for another deployment of the same release', async () => {
    const { privateRedis } = await import('../../../../packages/titan-redis/test/fixtures/private-redis.js');
    const { RedisManager } = await import('../../../../packages/titan-redis/src/redis.manager.js');
    const { createNullLogger } = await import('@omnitron-dev/titan/module/logger');
    const { once } = await import('node:events');
    const { createServer, get } = await import('node:http');
    const http = createServer();
    const server = await privateRedis(binary);
    const manager = new RedisManager({ shutdownTimeout: 0, config: {
      path: server.socket, db: 15, lazyConnect: false, enableOfflineQueue: false,
      commandTimeout: 2_000, retryStrategy: () => null,
    } }, createNullLogger());
    try {
      await manager.init();
      const db = manager.getClient();
      const info = await db.info('server');
      expect(info).toContain('process_id:' + server.pid + '\r\n');
      expect(info).toContain('tcp_port:0\r\n');
      const n = node();
      let upstreamReady = true;
      http.on('request', (req, res) => {
        void db.mget(DEPLOY_KEY, NOTICE_KEY).then(([held, notice]) => {
          if (req.url === '/_/maintenance') {
            res.end(JSON.stringify({ active: !!held, reason: held ? 'deploy' : null, notice: notice ?? null }));
            return;
          }
          const token = req.headers['x-maintenance-probe'];
          if (held && (!token || token !== JSON.parse(held).probe)) res.statusCode = 503;
          if (req.url === '/api/main/health') {
            // A stale success body does not override an upstream 503.
            if (!upstreamReady) res.statusCode = 503;
            res.end('{"status":"online"}');
          } else res.end('<html>home</html>');
        }).catch(() => res.destroy());
      });
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      const addr = http.address();
      if (!addr || typeof addr === 'string') throw Error('Missing loopback address');
      const request = (path: string, probe?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        get({ hostname: '127.0.0.1', port: addr.port, path, agent: false, signal: AbortSignal.timeout(2_000),
          headers: probe ? { 'X-Maintenance-Probe': probe } : {} }, res => {
          let body = '';
          res.setEncoding('utf8').on('data', chunk => { body += chunk; }).once('error', reject)
            .once('end', () => resolve({ status: res.statusCode!, body }));
        }).once('error', reject);
      });
      const replies: Array<[string, number]> = [];
      let interleave = async (_step: string) => {};
      const probes: string[] = [];
      const target = {
        ...site(n),
        run: async (script: string) => {
          if (script.startsWith('docker ps ') || script.startsWith('docker inspect ')) return n.run(script);
          const args = words(script);
          const path = args.at(-1)!.replace('http://127.0.0.1', '');
          const probe = args.find(arg => arg.startsWith('X-Maintenance-Probe: '))?.slice('X-Maintenance-Probe: '.length);
          if (!['/', '/api/main/health', '/_/maintenance'].includes(path) ||
              script !== gatewayCommand(site(n), path, probe, args[2] === gateway ? gateway : undefined))
            throw Error('Unexpected gateway command');
          const response = await request(path, probe);
          if (response.status !== 200) throw Error('HTTP ' + response.status);
          if (path !== '/_/maintenance') probes.push(path);
          else if (JSON.parse(response.body).active === false) await interleave('after-inactive');
          return response.body;
        },
        guardedWrite: async (script: string) => {
          const args = words(words(script)[5]!);
          const command = args.slice(args.indexOf('EVAL'));
          expect(script).toBe(redisCommand(site(n), command));
          const [, lua, count, deploy, notice, action] = command;
          expect([count, deploy, notice]).toEqual(['2', DEPLOY_KEY, NOTICE_KEY]);
          await interleave(action!);
          const result = await db.eval(lua!, 2, ...command.slice(3));
          replies.push([action!, Number(result)]);
          return String(result);
        },
      };
      const open = async () => (await MaintenanceLock.open(target, logger, FAST, noWait))!;
      const successor = JSON.stringify({ release: target.release, owner: 'successor' });
      await expect(MaintenanceLock.open(target, logger, FAST, async () => {
        await db.set(NOTICE_KEY, successor, 'EX', 60);
      })).rejects.toThrow('ownership');
      expect(await db.get(NOTICE_KEY)).toBe(successor);
      expect(await db.get(DEPLOY_KEY)).toBeNull();
      await db.del(NOTICE_KEY);

      const partial = (await MaintenanceLock.open(target, logger, { ...FAST, probeWithinMs: 0 }, noWait))!;
      await partial.renew();
      const held = await db.get(DEPLOY_KEY);
      const before = replies.length;
      upstreamReady = false;
      try {
        expect(await partial.liftWhenAnswering(['/', '/api/main/health'])).toMatchObject({
          lifted: false, reason: 'probe-failed', failed: ['/api/main/health'],
        });
        expect(probes).toEqual(['/']);
        expect(replies.slice(before).map(([action]) => action)).not.toContain('release');
        expect(await db.get(DEPLOY_KEY)).toBe(held);
        expect(await db.pttl(DEPLOY_KEY)).toBeGreaterThan(0);
      } finally {
        upstreamReady = true;
        await db.del(DEPLOY_KEY);
      }

      for (const mode of ['renew', 'release', 'expired', 'persistent', 'normal', 'after-inactive']) {
        const lock = await open();
        const previous = (await db.get(DEPLOY_KEY))!;
        const next = JSON.stringify({ ...JSON.parse(previous), probe: 'e'.repeat(48) });
        interleave = async action => {
          // A's HTTP response was already received. B acquires the key
          // before A's final Redis confirmation, with the same release name.
          if (mode === action) await db.set(DEPLOY_KEY, next, 'EX', 60);
          if (action === 'renew' && mode === 'expired') {
            expect(await db.pexpire(DEPLOY_KEY, 1)).toBe(1);
            await vi.waitFor(async () => expect(await db.pttl(DEPLOY_KEY)).toBe(-2));
          }
          if (action === 'renew' && mode === 'persistent') expect(await db.persist(DEPLOY_KEY)).toBe(1);
        };
        try {
          if (mode !== 'release' && mode !== 'after-inactive') {
            await lock.renew();
            expect(replies.at(-1)).toEqual(['renew', mode === 'normal' ? 1 : -1]);
          }
          if (mode === 'renew' || mode === 'persistent') await lock.lift('failed');
          else if (mode === 'normal' || mode === 'after-inactive') {
            const raced = mode === 'after-inactive';
            expect((await request('/')).status).toBe(503);
            probes.length = 0;
            const result = await lock.liftWhenAnswering(['/', '/api/main/health']);
            expect(probes).toEqual(['/', '/api/main/health']);
            expect(result).toMatchObject(raced
              ? { lifted: false, reason: 'release-unconfirmed', failed: [] }
              : { lifted: true, failed: [] });
            expect(replies.slice(-2)).toEqual([['release', 1], ['check', raced ? -1 : 1]]);
            expect((await request('/')).status).toBe(raced ? 503 : 200);
            if (raced) expect(await db.pttl(DEPLOY_KEY)).toBeGreaterThan(0);
          } else expect((await lock.liftWhenAnswering(['/'])).lifted).toBe(mode !== 'release');
          const remaining = mode === 'expired' || mode === 'normal' ? null : mode === 'persistent' ? previous : next;
          expect(await db.get(DEPLOY_KEY)).toBe(remaining);
          if (remaining && mode !== 'after-inactive') expect(replies.at(-1)).toEqual(['release', -1]);
        } finally {
          await lock.lift('failed');
          await db.del(DEPLOY_KEY, NOTICE_KEY);
        }
      }
    } finally {
      if (http.listening) {
        http.closeAllConnections();
        await new Promise<void>(resolve => http.close(() => resolve()));
      }
      try { await manager.destroy(); } finally { await server.stop(); }
    }
  });
});

describe('warned, then held', () => {
  it('reads the state and the exact database in a single checked container inspection', async () => {
    const run = vi.fn(async (_command: string) => 'running "REDIS_DB=0"\n');
    await expect(runningGatewaySite(run, 'sample-test', 'by-hand')).resolves.toEqual({
      run, prefix: 'sample-test', release: 'by-hand', db: 0,
    });
    expect(run).toHaveBeenCalledTimes(1);
    const script = run.mock.calls[0]![0];
    expect(script).not.toMatch(/\||2>\/dev\/null|println/);
    const args = words(script);
    expect(args.slice(0, 5)).toEqual(['docker', 'inspect', '--type', 'container', '--format']);
    expect(args[5]).toContain('{{.State.Status}}');
    expect(args[5]).toContain('{{if eq (index (split . "=") 0) "REDIS_DB"}} {{json .}}{{end}}');
    expect(args.at(-1)).toBe('sample-test-gateway');
  });

  it('does not report an unavailable inspection as a stopped gateway or expose node diagnostics', async () => {
    const run = vi.fn(async () => { throw Error('private node detail'); });
    await expect(runningGatewaySite(run, 'sample-test', 'by-hand')).rejects.toThrow(/^Gateway inspection failed$/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['exited', 'paused', 'restarting'])('rejects an observed %s gateway even with a valid route', async status => {
    const run = vi.fn(async () => status + ' "REDIS_DB=15"');
    await expect(runningGatewaySite(run, 'sample-test', 'by-hand')).rejects.toThrow(`Gateway container state is ${status}`);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['running', 'running "REDIS_DB=-1"', 'running "REDIS_DB=1" "REDIS_DB=1"',
    'running "REDIS_DB=9007199254740992"', 'running "REDIS_DB=1"\nprivate detail', 'unknown "REDIS_DB=1"'])(
    'refuses an unconfirmed maintenance route without inferring a database (%s)', async line => {
      const run = vi.fn(async () => line);
      await expect(runningGatewaySite(run, 'sample-test', 'by-hand')).rejects.toThrow(
        /^Could not confirm the running gateway maintenance database$/);
      expect(run).toHaveBeenCalledTimes(1);
    });

  it('reads the gateway once without an enrollment, database inspection or write, and separates failures', async () => {
    await import('reflect-metadata');
    const { ProjectService } = await import('../../src/services/project.service.js');
    const { RemoteDeployer } = await import('../../src/services/remote-deployer.service.js');
    const { dataChannelRequest } = await import('../../src/execution/data-channel.js');
    const reply = (body: string, exitCode = 0) => ({
      stdout: Buffer.from(body).toString('hex'), stderr: 'private diagnostic', exitCode, duration: 1,
    });
    const ssh = vi.fn().mockResolvedValueOnce(reply('{"active":false}'))
      .mockResolvedValueOnce(reply('{"active":true,"reason":"deploy"}'))
      .mockRejectedValueOnce(Error('private node detail'))
      .mockResolvedValueOnce(reply('private body', -1))
      .mockResolvedValueOnce({ ...reply(''), stdout: 'invalid data channel' })
      .mockResolvedValueOnce(reply('{"active":false}', 125))
      .mockResolvedValueOnce(reply('private gateway body'));
    const logger = { info: vi.fn() };
    const deployer = new RemoteDeployer(logger as never, { ssh } as never);
    const lease = vi.spyOn(deployer, 'leaseRunner');
    const project = Object.assign(Object.create(ProjectService.prototype), {
      logger, deployer, loadProjectConfig: async () => ({}),
      resolveStack: () => ({ type: 'remote', nodes: [{ host: 'example.invalid' }] }),
    }) as InstanceType<typeof ProjectService>;
    const read = () => project.stackMaintenance('sample', 'test', { action: 'status' });
    await expect(read()).resolves.toMatchObject({ active: false });
    await expect(read()).resolves.toMatchObject({ active: true, reason: 'deploy' });
    await expect(read()).rejects.toThrow(/^Gateway maintenance transport failed$/);
    await expect(read()).rejects.toThrow(/^Gateway maintenance transport failed$/);
    await expect(read()).rejects.toThrow(/^Invalid gateway maintenance data channel$/);
    await expect(read()).rejects.toThrow(/^Gateway maintenance command failed \(exit 125\)$/);
    await expect(read()).rejects.toThrow(/^Invalid gateway maintenance response$/);
    expect(lease).not.toHaveBeenCalled();
    expect(ssh).toHaveBeenCalledTimes(7);
    const expected = dataChannelRequest(gatewayCommand({ prefix: 'sample-test' }, '/_/maintenance')).command;
    for (const [, command, options] of ssh.mock.calls) {
      expect(command).toBe(expected);
      expect(options).toEqual({ timeout: 30_000 });
    }
  });

  it('blocks manual writes before Redis or HTTP when the observed database is unknown', async () => {
    await import('reflect-metadata');
    const { ProjectService } = await import('../../src/services/project.service.js');
    const run = vi.fn(async (_command: string) => 'running');
    const service = {
      loadProjectConfig: async () => ({}),
      resolveStack: () => ({ type: 'remote', nodes: [{}] }),
      targetForStackNode: async () => ({ host: 'private.invalid' }),
      deployer: { leaseRunner: () => run },
    };
    for (const action of ['on', 'off'] as const) {
      run.mockClear();
      await expect(ProjectService.prototype.stackMaintenance.call(service as never, 'sample', 'test', { action }))
        .rejects.toThrow(/^Could not confirm the running gateway maintenance database$/);
      expect(run).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^docker inspect /));
    }
  });

  it.each(['{"active":false,"reason":"deploy"}', '{"active":false,"notice":"unknown"}'])(
    'does not present an ambiguous gateway response as open (%s)', async body => {
      await expect(readMaintenanceState({ read: async () => ({ code: 0, stdout: body }), prefix: 'sample-test' }))
        .rejects.toThrow(/^Invalid gateway maintenance response$/);
    });

  it('distinguishes empty discovery from a failed lookup or an unknown gateway', async () => {
    await expect(runningGatewaySites(async () => '', 'v')).resolves.toEqual([]);
    await expect(runningGatewaySites(async () => { throw Error('transport unavailable'); }, 'v')).rejects.toThrow(/transport/);
    await expect(runningGatewaySites(async () => 'unexpected', 'v')).rejects.toThrow(/gateway name/);
    await expect(runningGatewaySites(async script => script.startsWith('docker ps') ? 'sample-test-gateway' : '', 'v'))
      .rejects.toThrow(/maintenance database/);
  });

  it('announces first, then holds with an expiry, and clears the warning', async () => {
    const n = node();
    const waits: number[] = [];
    const lock = await MaintenanceLock.open(site(n), logger, FAST, async (ms) => void waits.push(ms));
    expect(lock).not.toBeNull();
    expect(n.log).toEqual(['announce', 'claim', 'check']);
    expect(n.keys.has(NOTICE_KEY)).toBe(false);
    expect(waits[0]).toBe(60_000);
    const held = n.keys.get(DEPLOY_KEY)!;
    expect(held.ttl).toBe(600);
    expect(JSON.parse(held.value)).toMatchObject({ reason: 'deploy', release: 'sample-r1' });
    expect((JSON.parse(held.value) as { probe: string }).probe).toMatch(/^[0-9a-f]{48}$/);
    await lock!.lift('deployed');
  });

  it('holds nothing where there is no gateway and Redis — a first deployment', async () => {
    const n = node({ running: false });
    expect(await MaintenanceLock.open(site(n), logger, FAST, noWait)).toBeNull();
    expect(n.log).toEqual([]);
  });

  it('does not mistake an unreachable node for an empty first deployment', async () => {
    await expect(MaintenanceLock.open({ ...site(node()), run: async () => { throw Error('transport unavailable'); } },
      logger, FAST, noWait)).rejects.toThrow('transport unavailable');
  });

  it('refuses to deploy when the gateway did not observe the hold', async () => {
    const n = node({ gatewayDb: 1 });
    await expect(MaintenanceLock.open(site(n), logger, { ...FAST, seenWithinMs: 0 }, noWait)).rejects.toThrow(/does not see/);
    expect(n.keys.has(DEPLOY_KEY)).toBe(false);
  });

  it('does not supersede or clean up an existing manual hold', async () => {
    const n = node();
    const manual = { value: '{"reason":"deploy","release":"manual"}', ttl: 123 };
    n.keys.set(DEPLOY_KEY, manual);
    for (const noticeSeconds of [0, 1]) {
      await expect(MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds }, noWait)).rejects.toThrow(/ownership/);
      expect([...n.keys]).toEqual([[DEPLOY_KEY, manual]]);
    }
  });

  it('promotes only the notice it wrote, not a later warning for the same release', async () => {
    const n = node();
    const successor = { value: '{"release":"sample-r1","owner":"other"}', ttl: 123 };
    await expect(MaintenanceLock.open(site(n), logger, FAST, async () => {
      n.keys.set(NOTICE_KEY, successor);
    })).rejects.toThrow(/ownership/);
    expect([...n.keys]).toEqual([[NOTICE_KEY, successor]]);
  });

  it('refuses a cached deploy answer after a manual override', async () => {
    const n = node();
    const run = n.run;
    const manual = { value: '{"reason":"deploy","release":"manual"}', ttl: 200 };
    n.run = async script => {
      if (script.includes('/_/maintenance')) n.keys.set(DEPLOY_KEY, manual);
      return run(script);
    };
    await expect(MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait)).rejects.toThrow(/ownership/);
    expect([...n.keys]).toEqual([[DEPLOY_KEY, manual]]);
  });

  it('does not clean up a successor after losing the reply to its first claim', async () => {
    const n = node();
    const run = n.run;
    const successor = { value: 'next', ttl: 120 };
    n.run = async script => {
      const reply = await run(script);
      if (n.log.length === 1) {
        n.keys.set(DEPLOY_KEY, successor);
        throw Error('transport lost');
      }
      return reply;
    };
    await expect(MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait)).rejects.toThrow(/transport/);
    expect([...n.keys]).toEqual([[DEPLOY_KEY, successor]]);
  });
});

describe('never longer than the deployment — or the cap', () => {
  it('each renewal rotates the probe token and keeps the expiry', async () => {
    const n = node();
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const before = (JSON.parse(n.keys.get(DEPLOY_KEY)!.value) as { probe: string }).probe;
    await lock.renew();
    const after = JSON.parse(n.keys.get(DEPLOY_KEY)!.value) as { probe: string };
    expect(after.probe).not.toBe(before);
    expect(n.keys.get(DEPLOY_KEY)!.ttl).toBe(600);
    await lock.lift('deployed');
  });

  it.each(['expired', 'replaced', 'persistent', 'lease lost'])('does not renew or delete an %s lock', async mode => {
    const n = node();
    let current = true;
    const fenced = { ...site(n), guardedWrite: async (script: string) => {
      if (!current) throw Error('lease lost');
      return n.run(script);
    } };
    const lock = (await MaintenanceLock.open(fenced, logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    if (mode === 'expired') n.keys.clear();
    if (mode === 'replaced') n.keys.set(DEPLOY_KEY, { value: 'other', ttl: 10 });
    if (mode === 'persistent') n.keys.get(DEPLOY_KEY)!.ttl = null;
    if (mode === 'lease lost') current = false;
    const before = [...n.keys];
    await lock.renew();
    await lock.lift('failed');
    expect([...n.keys]).toEqual(before);
  });

  it('rechecks the node lease before a delayed first claim even with vacant keys', async () => {
    const n = node();
    const fenced = { ...site(n), guardedWrite: async () => { throw Error('lease lost'); } };
    await expect(MaintenanceLock.open(fenced, logger, { ...FAST, noticeSeconds: 0 }, noWait)).rejects.toThrow('lease lost');
    expect([...n.keys]).toEqual([]);
  });

  it('a renewal delivered after timeout and release cannot re-close the gateway', async () => {
    const n = node();
    const run = n.run;
    let delayed = '';
    n.run = async script => {
      if (!delayed && updateAction(script) === 'renew') {
        delayed = script;
        throw Error('timeout');
      }
      return run(script);
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    await lock.renew();
    expect((await lock.liftWhenAnswering(['/'])).lifted).toBe(true);
    expect(await run(delayed)).toBe('-1');
    expect([...n.keys]).toEqual([]);
  });

  it('past the cap it lets go even while the deployment runs', async () => {
    const n = node();
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0, capSeconds: 0 }, noWait))!;
    await lock.renew();
    expect(n.keys.has(DEPLOY_KEY)).toBe(false);
  });
});

describe('lifted when the platform answers through the gateway', () => {
  it.each(['<html>home</html>', '', '{}', '{"status":"draining"}', 'null', '[]'])(
    'keeps the hold for a successful HTTP request with an invalid listener answer %j', async body => {
      const n = node();
      const run = n.run;
      n.run = async script => script.includes('/api/main/health') ? body : run(script);
      const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0, probeWithinMs: 0 }, noWait))!;
      const result = await lock.liftWhenAnswering(['/', '/api/main/health']);
      expect(result).toMatchObject({ lifted: false, reason: 'probe-failed', failed: ['/api/main/health'] });
      expect(n.log).not.toContain('release');
      expect(n.keys.get(DEPLOY_KEY)?.ttl).toBe(600);
    },
  );

  it('rechecks the entire route set under one token if a renewal intervenes', async () => {
    const n = node();
    const run = n.run;
    const requests: string[] = [];
    let lock: MaintenanceLock;
    n.run = async script => {
      const body = await run(script);
      if (script.includes('X-Maintenance-Probe:')) {
        requests.push(script);
        if (requests.length === 1) await lock.renew();
      }
      return body;
    };
    lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0, probeWithinMs: 1_000 }, noWait))!;
    const paths = ['/', '/api/main/health'];
    const result = await lock.liftWhenAnswering(paths);
    expect(result.lifted).toBe(true);
    const current = requests.slice(-2);
    expect(requests.length).toBeGreaterThan(2);
    expect(current.map(command => words(command).at(-1))).toEqual(paths.map(path => 'http://127.0.0.1' + path));
    const tokens = requests.map(command => words(command).find(arg => arg.startsWith('X-Maintenance-Probe:')));
    expect(tokens[0]).not.toBe(tokens.at(-1));
    expect(tokens.at(-1)).toBe(tokens.at(-2));
    expect(n.log.filter(action => action === 'release')).toHaveLength(1);
  });

  it('rejects pre-activation answers that span gateway generations', async () => {
    const n = node();
    const run = n.run;
    let inspected = 0;
    n.run = async script => script.startsWith('docker inspect') && ++inspected > 1
      ? generation.replace('12:00', '12:01') : run(script);
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    try {
      const paths = ['/', '/api/main/health'];
      expect(await lock.probe(paths)).toEqual(paths);
      expect(n.log).not.toContain('release');
    } finally { await lock.lift('failed'); }
  });

  it('asks with its own token, and lets go', async () => {
    const n = node();
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const result = await lock.liftWhenAnswering(['/', '/api/main/health']);
    expect(result).toMatchObject({ lifted: true, failed: [] });
    expect(n.keys.has(DEPLOY_KEY)).toBe(false);
  });

  it.each(['transport', 'error reply'])('does not report a release after a DEL %s failure', async failure => {
    const n = node();
    const run = n.run;
    let attempts = 0;
    n.run = async script => {
      if (updateAction(script) !== 'release') return run(script);
      attempts++;
      if (failure === 'transport') throw new Error('No acknowledgement');
      return 'ERR command rejected';
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const first = lock.liftWhenAnswering(['/']);
    const second = lock.liftWhenAnswering(['/']);
    for (const result of await Promise.all([first, second])) {
      expect(result).toMatchObject({ lifted: false, reason: 'release-unconfirmed', failed: [] });
    }
    await lock.renew();
    await expect(lock.lift('failed')).resolves.toEqual(expect.any(Number));
    expect(attempts).toBe(1);
    expect(n.keys.get(DEPLOY_KEY)?.ttl).toBe(600);
    expect(n.log.filter(line => line === 'claim')).toHaveLength(1);
  });

  it.each(['{"active":true}', '{}', '{"active":false,"reason":"deploy"}', '{"active":false,"notice":{}}', 'unavailable'])('requires explicit gateway confirmation after DEL, got %s', async state => {
    const n = node();
    const run = n.run;
    const query = gatewayCommand(site(n), '/_/maintenance', undefined, gateway);
    n.run = async script => {
      if (script !== query || n.keys.has(DEPLOY_KEY)) return run(script);
      if (state === 'unavailable') throw new Error('No gateway reply');
      return state;
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0, seenWithinMs: 0 }, noWait))!;
    expect(await lock.liftWhenAnswering(['/'])).toMatchObject({ lifted: false, reason: 'release-unconfirmed', failed: [] });
    expect(n.keys.has(DEPLOY_KEY)).toBe(false);
  });

  it.each([2, 3])('refuses success across a gateway restart at inspection %i', async changeAt => {
    const n = node();
    const run = n.run;
    let inspected = 0;
    n.run = async script => {
      if (script.startsWith('docker inspect') && ++inspected >= changeAt) return generation.replace('12:00', '12:01');
      return run(script);
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    expect(await lock.liftWhenAnswering(['/'])).toMatchObject({ lifted: false, reason: 'release-unconfirmed' });
    expect(n.keys.has(DEPLOY_KEY)).toBe(changeAt === 2);
  });

  it('does not reuse an earlier release confirmation for a new gateway generation', async () => {
    const n = node();
    const run = n.run;
    let current = generation;
    n.run = async script => script.startsWith('docker inspect') ? current : run(script);
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    expect((await lock.liftWhenAnswering(['/'])).lifted).toBe(true);
    current = generation.replace('12:00', '12:01');
    expect(await lock.liftWhenAnswering(['/'])).toMatchObject({ lifted: false, reason: 'release-unconfirmed' });
    expect(n.log.filter(action => action === 'release')).toHaveLength(1);
  });

  it('accepts a zero DEL count after expiry when the gateway confirms it is open', async () => {
    const n = node();
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    n.keys.delete(DEPLOY_KEY);
    expect(await lock.liftWhenAnswering(['/'])).toMatchObject({ lifted: true, failed: [] });
  });

  it('rejects release when renewal remains in flight and never issues a late DEL', async () => {
    const n = node();
    const run = n.run;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    n.run = async script => {
      if (updateAction(script) === 'renew') await hold;
      return run(script);
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const renewing = lock.renew();
    const lifting = lock.liftWhenAnswering(['/']);
    try {
      expect(await lifting).toMatchObject({ lifted: false, reason: 'release-unconfirmed' });
    } finally {
      release();
      await renewing;
    }
    expect(n.log).not.toContain('release');
  });

  it('settles an outstanding renewal before removing the lock', async () => {
    const n = node();
    const run = n.run;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    n.run = async script => {
      if (updateAction(script) === 'renew') await hold;
      return run(script);
    };
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const renewing = lock.renew();
    const lifting = lock.lift('capped');
    release();
    await Promise.all([renewing, lifting]);
    expect(n.log.slice(-2)).toEqual(['renew', 'release']);
    expect(n.keys.has(DEPLOY_KEY)).toBe(false);
  });

  it('keeps the lock when it does not — to expire by itself, not to be renewed', async () => {
    const n = node({ appsAnswer: false });
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    const result = await lock.liftWhenAnswering(['/', '/api/main/health']);
    expect(result).toMatchObject({ lifted: false, failed: ['/', '/api/main/health'] });
    expect(n.keys.get(DEPLOY_KEY)?.ttl).toBe(600);
    // No renewal after this: the key's own expiry ends it.
    n.log.length = 0;
    await new Promise((r) => setTimeout(r, 5));
    expect(n.log).toEqual([]);
  });

  it('lifting twice lets go once', async () => {
    const n = node();
    const lock = (await MaintenanceLock.open(site(n), logger, { ...FAST, noticeSeconds: 0 }, noWait))!;
    await lock.lift('deployed');
    expect(n.log.filter(l => l === 'release')).toHaveLength(1);
    await lock.lift('deployed');
    expect(n.log.filter(l => l === 'release')).toHaveLength(1);
  });
});
